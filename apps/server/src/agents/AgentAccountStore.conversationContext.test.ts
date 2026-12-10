import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  AgentAccount,
  ConversationContextPermissionInput,
} from "@cloudx/shared";
import { expect, it, onTestFinished, vi } from "vitest";

import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import {
  InstallationOwner,
  type ConversationContextAuthorityReference,
} from "../../../../scripts/release/release-owner.mjs";
import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { AppServerClient } from "../appServer/AppServerClient.js";
import { createConversationContextFixture } from "../appServer/ConversationContextTestFixture.js";
import {
  AgentAccountStore,
  type AgentAccountStoreOptions,
  type ConversationContextAuthoritySnapshot,
} from "./AgentAccountStore.js";

const account: AgentAccount = {
  id: "codex-selected",
  providerId: "codex",
  label: "Selected account",
  kind: "subscription",
  isDefault: true,
  createdAt: "2026-12-04T00:00:00.000Z",
};
const execution = {
  executionId: "00000000-0000-4000-8000-000000000001",
  bootId: "00000000-0000-4000-8000-000000000002",
  pidNamespace: "pid:[123]",
  owner: {
    kind: "service" as const,
    serviceId: "voice-context" as const,
    lifecycleInstanceId: "00000000-0000-4000-8000-000000000003",
    lifecycleGeneration: "1",
    taskId: "00000000-0000-4000-8000-000000000004",
    voiceRequestId: "00000000-0000-4000-8000-000000000005",
  },
};

async function fixture(extraOptions: AgentAccountStoreOptions = {}) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-context-permission-"),
  );
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  await fs.mkdir(dataDir);
  const file = path.join(dataDir, "agent-accounts.json");
  await fs.writeFile(
    file,
    JSON.stringify({ version: 1, accounts: [account], importedProviders: [], credentialWriters: [] }),
  );
  const controller = new AbortController();
  let current = true;
  let snapshot: ConversationContextAuthoritySnapshot = {
    accountId: account.id,
    principalId: "controlled-principal",
    credentialRevision: "controlled-credential-1",
    sourceId: "controlled-source",
    sourceRevision: "controlled-source-1",
    nativePolicyRevision: "controlled-policy-1",
    meaning: {
      principalId: "controlled-principal",
      sourceId: "controlled-source",
      dataAccess: "codex-recent-conversations",
    },
    summary: ["Read recent conversation metadata from the controlled source."],
    signal: controller.signal,
    assertCurrent: () => {
      controller.signal.throwIfAborted();
      if (!current) throw new Error("Original controlled authority changed.");
    },
  };
  const inspect = vi.fn(
    async (_account: AgentAccount, _signal?: AbortSignal) => snapshot,
  );
  const options = {
    conversationContextAuthority: { inspect },
    ...extraOptions,
  };
  const store = new AgentAccountStore(
    dataDir,
    { HOME: path.join(root, "home") },
    options,
  );
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([root]),
    new TabContextService(path.join(root, "context")),
  );
  onTestFinished(() => sessions.dispose());
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const release = new InstallationOwner({
    journal,
    store: new ArtifactStore({
      root: path.join(root, "artifacts"),
      allowLocalSources: true,
    }),
    serviceRuntime: {
      identity: () => ({
        instanceId: execution.owner.lifecycleInstanceId,
        generation: "1",
      }),
      admit: async () => {},
    },
  });
  store.bindInstallationOwner(release);
  vi.spyOn(release, "reserveConversationContextMutation").mockResolvedValue(
    {} as never,
  );
  vi.spyOn(release, "verifyConversationContextMutation").mockResolvedValue();
  vi.spyOn(release, "completeConversationContextMutation").mockResolvedValue();
  return {
    root,
    dataDir,
    file,
    store,
    options,
    inspect,
    sessions,
    journal,
    release,
    replaceSnapshot: (replacement: ConversationContextAuthoritySnapshot) => {
      snapshot = replacement;
    },
    snapshot: () => snapshot,
    invalidate: () => {
      current = false;
    },
    controller,
  };
}

async function allow(store: AgentAccountStore) {
  const view = await store.conversationContextView(account.id);
  return store.setConversationContextPermission({
    accountId: account.id,
    purpose: "conversation-context",
    decision: "allow",
    expectedView: view.viewRevision,
  });
}

it("keeps the fresh writer registry in the purpose-permission fixture", async () => {
  const setup = await fixture();
  const document = JSON.parse(await fs.readFile(setup.file, "utf8"));
  expect(document.credentialWriters).toEqual([]);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});

it("requires one explicit account-purpose confirmation and stores only its current decision", async () => {
  const f = await fixture();
  const initial = await f.store.conversationContextView(account.id);
  expect(initial).toMatchObject({
    accountId: account.id,
    accountLabel: account.label,
    purpose: "conversation-context",
    decision: "unset",
  });
  const confirmed = await allow(f.store);
  expect(confirmed.decision).toBe("allow");
  const stored = JSON.parse(await fs.readFile(f.file, "utf8"));
  expect(stored.accounts[0].conversationContextPermission).toMatchObject({
    decision: "allow",
    purpose: "conversation-context",
    revision: 1,
    meaning: f.snapshot().meaning,
  });
  expect(stored.accounts[0].conversationContextPermission).not.toHaveProperty(
    "credentialRevision",
  );
  expect(stored.accounts[0].conversationContextPermission).not.toHaveProperty(
    "runtimeId",
  );
  const reopened = new AgentAccountStore(f.dataDir, {}, f.options);
  expect((await reopened.conversationContextView(account.id)).decision).toBe(
    "allow",
  );
  expect(
    f.inspect.mock.calls.every(([selected]) => selected.id === account.id),
  ).toBe(true);
});

it("does not import native accounts or write while inspecting the explicit account", async () => {
  const f = await fixture();
  const nativeHome = path.join(f.root, "home", ".codex");
  await fs.mkdir(nativeHome, { recursive: true });
  await fs.writeFile(
    path.join(nativeHome, "auth.json"),
    '{"auth_mode":"chatgpt","tokens":{}}',
  );
  const before = await fs.readFile(f.file, "utf8");
  await f.store.conversationContextView(account.id);
  await expect(f.store.conversationContextView("codex-home")).rejects.toThrow(
    /selected.*account|no longer exists/i,
  );
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
});

it.each(["meaning", "summary", "credential"])(
  "rejects an unseen %s change before confirmation",
  async (change) => {
    const f = await fixture();
    const view = await f.store.conversationContextView(account.id);
    const before = await fs.readFile(f.file, "utf8");
    const original = f.snapshot();
    f.replaceSnapshot(
      change === "meaning"
        ? {
            ...original,
            principalId: "other-principal",
            meaning: { ...original.meaning, principalId: "other-principal" },
          }
        : change === "summary"
          ? {
              ...original,
              summary: ["Read a different displayed access summary."],
            }
          : { ...original, credentialRevision: "controlled-credential-2" },
    );
    await expect(
      f.store.setConversationContextPermission({
        accountId: account.id,
        purpose: "conversation-context",
        decision: "allow",
        expectedView: view.viewRevision,
      }),
    ).rejects.toThrow(/changed|stale|reload/i);
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
  },
);

it.each([
  { accountId: "" },
  { accountId: "../foreign" },
  { purpose: "arbitrary-rpc" },
  { decision: "allowed" },
  { expectedView: "invented-view" },
  { runtimeId: "caller-target" },
  { allowed: true },
])(
  "rejects malformed or caller-invented permission fields: %j",
  async (invalid) => {
    const f = await fixture();
    const view = await f.store.conversationContextView(account.id);
    const before = await fs.readFile(f.file, "utf8");
    const input = {
      accountId: account.id,
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
      ...invalid,
    };
    await expect(
      f.store.setConversationContextPermission(
        input as ConversationContextPermissionInput,
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
  },
);

it("refuses a purpose permission when genuine credential or native-policy producers are missing", async () => {
  const f = await fixture();
  const unconfigured = new AgentAccountStore(f.dataDir, {});
  unconfigured.bindInstallationOwner(f.release);
  const view = await unconfigured.conversationContextView(account.id);
  expect(view.blockedReason).toMatch(/B1|credential|native.policy/i);
  await expect(
    unconfigured.setConversationContextPermission({
      accountId: account.id,
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
    }),
  ).rejects.toThrow(/B1|credential|native.policy/i);
  expect(
    JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0],
  ).not.toHaveProperty("conversationContextPermission");
});

it("preserves the purpose decision through the normal explicit default-account operation", async () => {
  const f = await fixture();
  await allow(f.store);
  const permission = JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
    .conversationContextPermission;
  const selected = await f.store.setDefault(account.id);
  expect(selected).not.toHaveProperty("conversationContextPermission");
  expect(await f.store.list()).toEqual([account]);
  expect(await f.store.get(account.id)).toEqual(account);
  expect(
    JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
      .conversationContextPermission,
  ).toEqual(permission);
  expect((await f.store.conversationContextView(account.id)).decision).toBe(
    "allow",
  );
});

it("refuses an absent selection before asking the original release owner to arm", async () => {
  const f = await fixture();
  await allow(f.store);
  const arm = vi.spyOn(f.release, "armConversationContextAuthority");
  await f.sessions.withAppServerContext(undefined, async (child) => {
    await expect(
      f.store.authorizeConversationContext(undefined, child, f.release, {
        execution,
        query: { method: "thread/list", cwd: f.root, limit: 10 },
      }),
    ).rejects.toThrow(/explicit|selected/i);
  });
  expect(arm).not.toHaveBeenCalled();
});

it("refuses saved allow data when the original activation and approved-target producers are missing", async () => {
  const f = await fixture();
  await allow(f.store);
  const reopened = new AgentAccountStore(f.dataDir, {}, f.options);
  reopened.bindInstallationOwner(f.release);
  await f.sessions.withAppServerContext(undefined, async (child) => {
    await expect(
      reopened.authorizeConversationContext(account.id, child, f.release, {
        execution,
        query: { method: "thread/list", cwd: f.root, limit: 10 },
      }),
    ).rejects.toThrow(/S4|S7|checkpoint|authority|target/i);
  });
  expect((await reopened.conversationContextView(account.id)).decision).toBe(
    "allow",
  );
});

it("refuses forged grants without running an external authority assertion", async () => {
  const f = await fixture();
  await f.sessions.withAppServerContext(undefined, async (child) => {
    expect(() =>
      f.store.assertConversationContextGrant(
        { signal: child.signal } as never,
        child,
      ),
    ).toThrow(/original|grant/i);
  });
  expect(f.inspect).not.toHaveBeenCalled();
});

it("refuses revoke persistence without original installation authority while retaining older allow", async () => {
  const f = await fixture();
  await allow(f.store);
  const unavailable = new AgentAccountStore(f.dataDir, {});
  const view = await unavailable.conversationContextView(account.id);
  await expect(
    unavailable.setConversationContextPermission({
      accountId: account.id,
      purpose: "conversation-context",
      decision: "revoke",
      expectedView: view.viewRevision,
    }),
  ).rejects.toThrow(/installation owner/i);
  expect(
    JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
      .conversationContextPermission,
  ).toMatchObject({ decision: "allow", revision: 1 });
});

it("rejects malformed persisted purpose metadata without rewriting the account", async () => {
  const f = await fixture();
  const malformed = JSON.stringify({
    version: 1,
    importedProviders: [],
    accounts: [
      {
        ...account,
        conversationContextPermission: {
          purpose: "conversation-context",
          decision: "allow",
          revision: -1,
          meaning: f.snapshot().meaning,
        },
      },
    ],
  });
  await fs.writeFile(f.file, malformed);
  await expect(f.store.conversationContextView(account.id)).rejects.toThrow(
    /permission|purpose|account/i,
  );
  expect(await fs.readFile(f.file, "utf8")).toBe(malformed);
});

it("does not issue a view when the original authority changes during inspection", async () => {
  const f = await fixture();
  f.inspect.mockImplementationOnce(async () => {
    f.invalidate();
    return f.snapshot();
  });
  await expect(f.store.conversationContextView(account.id)).rejects.toThrow(
    "Original controlled authority changed.",
  );
});

it("syncs the purpose file and its directory before reporting the decision", async () => {
  const syncs: string[] = [];
  const f = await fixture({
    purposeFs: {
      open: async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          syncs.push(String(args[0]));
          await sync();
        };
        return handle;
      },
    },
  });
  await allow(f.store);
  expect(syncs).toEqual([f.file, f.dataDir]);
});

it.each(["file", "directory"])(
  "keeps the permission gate fenced after %s sync fails",
  async (failedTarget) => {
    const failure = new Error(
      `Original controlled ${failedTarget} sync failed.`,
    );
    let fail = true;
    const f = await fixture({
      purposeFs: {
        open: async (...args: Parameters<typeof fs.open>) => {
          const handle = await fs.open(...args);
          const target = path.basename(String(args[0]));
          if (
            fail &&
            (failedTarget === "file"
              ? target === "agent-accounts.json"
              : target === "data")
          )
            handle.sync = async () => {
              throw failure;
            };
          return handle;
        },
      },
    });
    await expect(allow(f.store)).rejects.toBe(failure);
    fail = false;
    const view = await f.store.conversationContextView(account.id);
    expect(view.blockedReason).toMatch(/unresolved/);
    await expect(
      f.store.setConversationContextPermission({
        accountId: account.id,
        purpose: "conversation-context",
        decision: "allow",
        expectedView: view.viewRevision,
      }),
    ).rejects.toBe(failure);
  },
);

it("keeps exact persistence and original handle cleanup failures without closing twice", async () => {
  const primary = new Error("Original controlled file sync failed.");
  const cleanup = new Error("Original controlled file close failed.");
  const close = vi.fn();
  const f = await fixture({
    purposeFs: {
      open: async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        const originalClose = handle.close.bind(handle);
        handle.sync = async () => {
          throw primary;
        };
        handle.close = async () => {
          close();
          await originalClose();
          throw cleanup;
        };
        return handle;
      },
    },
  });
  const error = await allow(f.store).catch((error) => error);
  expect(error).toMatchObject({ launchError: primary, cleanupError: cleanup });
  expect(close).toHaveBeenCalledOnce();
  const view = await f.store.conversationContextView(account.id);
  await expect(
    f.store.setConversationContextPermission({
      accountId: account.id,
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
    }),
  ).rejects.toBe(error);
  expect(close).toHaveBeenCalledOnce();
});

it("cannot reopen an allow whose sync was overtaken by the original revoke gate", async () => {
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = true;
  const f = await fixture({
    purposeFs: {
      open: async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args);
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (hold) {
            hold = false;
            reached();
            await held;
          }
          await sync();
        };
        return handle;
      },
    },
  });
  const view = await f.store.conversationContextView(account.id);
  const confirming = f.store.setConversationContextPermission({
    accountId: account.id,
    purpose: "conversation-context",
    decision: "allow",
    expectedView: view.viewRevision,
  });
  const confirmed = confirming.catch((error) => error);
  await waiting;
  const revoking = f.store.setConversationContextPermission({
    accountId: account.id,
    purpose: "conversation-context",
    decision: "revoke",
    expectedView: view.viewRevision,
  });
  const revoked = revoking.catch((error) => error);
  release();
  await expect(confirmed).resolves.toBeInstanceOf(Error);
  await revoked;
  await f.sessions.withAppServerContext(undefined, async (child) => {
    await expect(
      f.store.authorizeConversationContext(account.id, child, f.release, {
        execution,
        query: { method: "thread/list", cwd: f.root, limit: 10 },
      }),
    ).rejects.toThrow(/revoked|permission/i);
  });
});

it("does not use a new confirmation to override unresolved original credential work", async () => {
  const f = await fixture();
  await allow(f.store);
  const reason = new Error(
    "Original credential rotation writer is unresolved.",
  );
  f.store.invalidateConversationContext(account.id, reason);
  const view = await f.store.conversationContextView(account.id);
  await expect(
    f.store.setConversationContextPermission({
      accountId: account.id,
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
    }),
  ).rejects.toBe(reason);
  await f.sessions.withAppServerContext(undefined, async (child) => {
    await expect(
      f.store.authorizeConversationContext(account.id, child, f.release, {
        execution,
        query: { method: "thread/list", cwd: f.root, limit: 10 },
      }),
    ).rejects.toBe(reason);
  });
});

it.each(["installation", "child"])(
  "rejects a copied %s owner before any authority effect",
  async (copied) => {
    const f = await fixture();
    await allow(f.store);
    const effect = vi.fn();
    await f.sessions.withAppServerContext(undefined, async (child) => {
      const installation =
        copied === "installation"
          ? ({ armConversationContextAuthority: effect } as never)
          : f.release;
      const originalChild =
        copied === "child"
          ? ({ assertActive: effect, signal: child.signal } as never)
          : child;
      await expect(
        f.store.authorizeConversationContext(
          account.id,
          originalChild,
          installation,
          {
            execution,
            query: { method: "thread/list", cwd: f.root, limit: 10 },
          },
        ),
      ).rejects.toThrow(/original.*owner|original.*child/i);
    });
    expect(effect).not.toHaveBeenCalled();
  },
);

it.each(["flag", "promise", "rejected promise"])(
  "rejects an original currentness method returning a %s",
  async (result) => {
    const f = await fixture();
    f.replaceSnapshot({
      ...f.snapshot(),
      assertCurrent:
        result === "flag"
          ? () => true
          : async () => {
              if (result === "rejected promise")
                throw new Error("Unsupported async authority failure.");
            },
    });
    await expect(f.store.conversationContextView(account.id)).rejects.toThrow(
      /synchronously|flag/i,
    );
  },
);

it("binds a controlled source-contract grant to the actual original child and exact service request", async () => {
  const f = await createConversationContextFixture();
  await f.withGrant(async (child, grant) => {
    const target = grant.authorization.binding.target;
    const input = {
      leaseId: "controlled-service-lease",
      execution: f.authorization.serviceExecution(child),
      provider: "codex" as const,
      domainId: target.domainId,
      runtimeId: target.runtime.id,
      accountId: f.accountId,
      sourceId: f.authority.sourceId,
      policyDigest: target.policyDigest,
      configurationDigest: target.configurationDigest,
      query: { ...grant.query },
    };
    expect(() =>
      f.accounts.assertConversationContextGrant(grant, child),
    ).not.toThrow();
    expect(() =>
      f.accounts.assertConversationContextServiceGrant(grant, input),
    ).not.toThrow();
    expect(() =>
      f.accounts.assertConversationContextServiceGrant(grant, {
        ...input,
        accountId: "foreign-account",
      }),
    ).toThrow(/differs/);
    expect(() =>
      f.accounts.assertConversationContextServiceGrant(grant, {
        ...input,
        query: { ...input.query, cwd: path.dirname(f.cwd) },
      }),
    ).toThrow(/differs/);
    expect(() =>
      f.accounts.assertConversationContextServiceGrant(grant, {
        ...input,
        execution: { ...input.execution, executionId: execution.executionId },
      }),
    ).toThrow(/differs/);
    await f.sessions.withAppServerContext(undefined, async (foreignChild) => {
      expect(() =>
        f.accounts.assertConversationContextGrant(grant, foreignChild),
      ).toThrow(/original/);
      expect(() =>
        f.accounts.finishConversationContextGrant(grant, foreignChild),
      ).toThrow(/original/);
      expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(1);
      expect(() =>
        f.accounts.assertConversationContextServiceGrant(grant, input),
      ).toThrow(/original active SessionStore child/);
    });
    f.accounts.assertConversationContextGrant(grant, child);
  });
});

it("invalidates an older grant when the durable permission revision is replaced", async () => {
  const f = await createConversationContextFixture();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const original = f.withGrant(async (child, grant) => {
    ready();
    await new Promise<void>((resolve) =>
      grant.signal.addEventListener(
        "abort",
        () => {
          expect(() =>
            f.accounts.assertConversationContextGrant(grant, child),
          ).toThrow();
          resolve();
        },
        { once: true },
      ),
    );
  });
  await started;
  await f.allow();
  await original;
});

it("refuses permission control from the original child without closing its own gate", async () => {
  const f = await createConversationContextFixture();
  await f.withGrant(async (child, grant) => {
    await expect(f.revoke()).rejects.toThrow(/outside.*original child/);
    await expect(f.allow()).rejects.toThrow(/outside.*original child/);
    expect(grant.signal.aborted).toBe(false);
    f.accounts.assertConversationContextGrant(grant, child);
  });
});

it("closes a live grant before revoke persistence and waits for original child cleanup once", async () => {
  const f = await createConversationContextFixture();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let release!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.transport.dispose = vi.fn(() => cleanup);
  const original = f.withGrant(async (child, grant) => {
    new AppServerClient(child, () => f.transport);
    ready();
    await new Promise<void>((_resolve, reject) =>
      grant.signal.addEventListener(
        "abort",
        () => reject(grant.signal.reason),
        { once: true },
      ),
    );
  });
  const outcome = original.catch((error) => error);
  await started;
  let settled = false;
  const revoking = f.revoke().then((value) => {
    settled = true;
    return value;
  });
  try {
    await vi.waitFor(() => expect(f.transport.dispose).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(f.transport.close).toHaveBeenCalledOnce();
  } finally {
    release();
    await outcome;
    await revoking;
  }
  expect(f.transport.dispose).toHaveBeenCalledOnce();
  expect((await f.accounts.conversationContextView(f.accountId)).decision).toBe(
    "revoke",
  );
});

it.each([false, true])(
  "waits for the original child callback after transport cleanup completes (already closed: %s)",
  async (alreadyClosed) => {
    const f = await createConversationContextFixture();
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let release!: () => void;
    const callback = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.withGrant(async (child) => {
      const client = new AppServerClient(child, () => f.transport);
      if (alreadyClosed) await client.dispose();
      ready();
      await callback;
    });
    await started;
    let settled = false;
    const revoking = f.revoke().then((value) => {
      settled = true;
      return value;
    });
    try {
      await vi.waitFor(() =>
        expect(f.transport.dispose).toHaveBeenCalledOnce(),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      expect(f.domain.snapshot().pending).toBe(1);
    } finally {
      release();
      await original;
      await revoking;
    }
    expect(f.domain.snapshot().pending).toBe(0);
    expect(f.transport.dispose).toHaveBeenCalledOnce();
  },
);

it("retains revocation persistence and original child cleanup failures without retrying cleanup", async () => {
  const f = await createConversationContextFixture();
  const persistence = new Error("Original controlled revocation write failed.");
  const cleanup = new Error("Original controlled child cleanup failed.");
  let ready!: () => void;
  let activation!: ConversationContextAuthorityReference;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  f.transport.dispose = vi.fn(async () => {
    throw cleanup;
  });
  const original = f.withGrant(async (child, grant) => {
    activation = grant.authorization;
    new AppServerClient(child, () => f.transport);
    ready();
    await new Promise<void>((_resolve, reject) =>
      grant.signal.addEventListener(
        "abort",
        () => reject(grant.signal.reason),
        { once: true },
      ),
    );
  });
  const outcome = original.catch((error) => error);
  await started;
  const write = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(persistence);
  let error: unknown;
  try {
    error = await f.revoke().catch((error) => error);
  } finally {
    write.mockRestore();
  }
  await outcome;
  expect(error).toMatchObject({
    launchError: persistence,
    cleanupError: cleanup,
  });
  expect(f.transport.dispose).toHaveBeenCalledOnce();
  const view = await f.accounts.conversationContextView(f.accountId);
  await expect(
    f.accounts.setConversationContextPermission({
      accountId: f.accountId,
      purpose: "conversation-context",
      decision: "allow",
      expectedView: view.viewRevision,
    }),
  ).rejects.toBe(error);
  expect(f.transport.dispose).toHaveBeenCalledOnce();
  const stored = JSON.parse(
    await fs.readFile(path.join(f.dataDir, "agent-accounts.json"), "utf8"),
  );
  expect(stored.accounts[0].conversationContextPermission.decision).toBe(
    "allow",
  );
  const reopened = new AgentAccountStore(
    f.dataDir,
    {},
    { conversationContextAuthority: { inspect: async () => f.authority } },
  );
  const originalInstallation = new InstallationOwner({
    journal: f.journal,
    store: f.installation.store,
    serviceRuntime: f.runtime,
    accountAuthorityCheckpointSource: {
      readAccountAuthorityCheckpoint: async () => ({
        receiptId: f.checkpointRef,
        binding: structuredClone(activation.binding),
        proof: {
          kind: "initialization",
          receiptRef: "controlled-initialization",
        },
      }),
    },
    approvedTargetSource: {
      readApprovedTargetReceipt: async () => ({
        receiptId: activation.binding.target.approvalReceiptRef,
        account: structuredClone(activation.binding.account),
        target: structuredClone(activation.binding.target),
      }),
    },
  });
  reopened.bindInstallationOwner(originalInstallation);
  await f.sessions.withAppServerContext(undefined, async (child) => {
    await expect(
      reopened.authorizeConversationContext(
        f.accountId,
        child,
        originalInstallation,
        {
          execution: f.authorization.serviceExecution(child),
          query: { method: "thread/list", cwd: f.cwd, limit: 10 },
          checkpointRef: f.checkpointRef,
        },
      ),
    ).rejects.toThrow(/initial.*activation|open|unsealed|consumed/i);
  });
});

it.each([undefined, null])(
  "retains a non-Error revocation sync rejection (%s) as unresolved",
  async (failure) => {
    let fail = false;
    const f = await fixture({
      purposeFs: {
        open: async (...args: Parameters<typeof fs.open>) => {
          const handle = await fs.open(...args);
          if (fail)
            handle.sync = async () => {
              throw failure;
            };
          return handle;
        },
      },
    });
    await allow(f.store);
    const view = await f.store.conversationContextView(account.id);
    fail = true;
    await expect(
      f.store.setConversationContextPermission({
        accountId: account.id,
        purpose: "conversation-context",
        decision: "revoke",
        expectedView: view.viewRevision,
      }),
    ).rejects.toBe(failure);
    fail = false;
    const unresolved = await f.store.conversationContextView(account.id);
    expect(unresolved.decision).toBe("revoke");
    expect(unresolved.blockedReason).toMatch(/unresolved/);
    await expect(
      f.store.setConversationContextPermission({
        accountId: account.id,
        purpose: "conversation-context",
        decision: "allow",
        expectedView: unresolved.viewRevision,
      }),
    ).rejects.toBe(failure);
  },
);

function allocatedContextGrants(
  accounts: AgentAccountStore,
  accountId: string,
): number {
  const owner = accounts as unknown as {
    activeContextGrants: Map<string, Set<unknown>>;
  };
  return owner.activeContextGrants.get(accountId)?.size ?? 0;
}

function authorizeFixtureContext(
  f: Awaited<ReturnType<typeof createConversationContextFixture>>,
  child: import("../sessionStore.js").AppServerContext,
  accounts = f.accounts,
) {
  return accounts.authorizeConversationContext(
    f.accountId,
    child,
    f.installation,
    {
      query: { method: "thread/list", cwd: f.cwd, limit: 10 },
      checkpointRef: f.checkpointRef,
      execution: f.authorization.serviceExecution(child),
    },
  );
}

it("F1 keeps unresolved credential fencing after the last grant finishes without a Settings view", async () => {
  const f = await createConversationContextFixture();
  const accounts = new AgentAccountStore(
    f.dataDir,
    { HOME: path.join(f.root, "fresh-home") },
    {
      conversationContextAuthority: { inspect: async () => f.authority },
    },
  );
  accounts.bindInstallationOwner(f.installation);
  const reason = new Error("Original credential transition is unresolved.");
  const arm = vi.spyOn(f.installation, "armConversationContextAuthority");
  const factory = vi.fn(
    (child) => new AppServerClient(child, () => f.transport),
  );
  await f.sessions.withAppServerContext(undefined, async (child) => {
    const grant = await authorizeFixtureContext(f, child, accounts);
    child.bindConversationContext(accounts, grant);
    accounts.invalidateConversationContext(f.accountId, reason);
    expect(grant.signal.reason).toBe(reason);
  });
  expect(allocatedContextGrants(accounts, f.accountId)).toBe(0);
  expect(
    (accounts as unknown as { contextViews: Map<string, unknown> }).contextViews
      .size,
  ).toBe(0);
  await expect(
    f.sessions.withAppServerContext(undefined, async (child) => {
      const grant = await authorizeFixtureContext(f, child, accounts);
      child.bindConversationContext(accounts, grant);
      factory(child);
    }),
  ).rejects.toBe(reason);
  expect(arm).toHaveBeenCalledOnce();
  expect(factory).not.toHaveBeenCalled();
  await accounts.delete(f.accountId);
  expect(
    (
      accounts as unknown as { contextGates: Map<string, unknown> }
    ).contextGates.has(f.accountId),
  ).toBe(false);
});

it.each(["credential", "caller"])(
  "F2 releases an allocated grant when %s cancellation wins before binding",
  async (cause) => {
    const f = await createConversationContextFixture();
    const caller = new AbortController();
    const reason = { originalCancellation: cause };
    const factory = vi.fn(
      (child) => new AppServerClient(child, () => f.transport),
    );
    const dispatch = vi.spyOn(f.installation, "dispatchServiceQuery");
    const finish = vi.spyOn(f.accounts, "finishConversationContextGrant");
    await expect(
      f.sessions.withAppServerContext(caller.signal, async (child) => {
        const grant = await authorizeFixtureContext(f, child);
        (cause === "credential" ? f.source : caller).abort(reason);
        child.bindConversationContext(f.accounts, grant);
        factory(child);
      }),
    ).rejects.toBe(reason);
    expect(f.domain.snapshot().pending).toBe(0);
    expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(0);
    expect(finish).toHaveBeenCalledOnce();
    expect(factory).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.transport.dispose).not.toHaveBeenCalled();
  },
);

it("F2 gives one original child responsibility for only one allocated grant", async () => {
  const f = await createConversationContextFixture();
  await f.sessions.withAppServerContext(undefined, async (child) => {
    const original = await authorizeFixtureContext(f, child);
    await expect(authorizeFixtureContext(f, child)).rejects.toThrow(
      /one original conversation context grant/,
    );
    expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(1);
    f.accounts.assertConversationContextGrant(original, child);
    child.bindConversationContext(f.accounts, original);
  });
  expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(0);
});

it("F2 retains an unbound allocation when original cleanup rejects without retrying it", async () => {
  const f = await createConversationContextFixture();
  const caller = new AbortController();
  const cancellation = new Error("Original unbound child cancellation.");
  const cleanup = new Error(
    "Original unbound transport cleanup is unresolved.",
  );
  f.transport.dispose = vi.fn(async () => {
    throw cleanup;
  });
  const finish = vi.spyOn(f.accounts, "finishConversationContextGrant");
  let child!: import("../sessionStore.js").AppServerContext;
  await expect(
    f.sessions.withAppServerContext(caller.signal, async (owner) => {
      child = owner;
      const grant = await authorizeFixtureContext(f, owner);
      new AppServerClient(owner, () => f.transport);
      caller.abort(cancellation);
      owner.bindConversationContext(f.accounts, grant);
    }),
  ).rejects.toMatchObject({ launchError: cancellation, cleanupError: cleanup });
  await expect(child.dispose()).rejects.toBe(cleanup);
  expect(f.transport.dispose).toHaveBeenCalledOnce();
  expect(finish).not.toHaveBeenCalled();
  expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(1);
});

it("F2 releases repeated cancelled allocations in the same account owner", async () => {
  const f = await createConversationContextFixture();
  const finish = vi.spyOn(f.accounts, "finishConversationContextGrant");
  for (let request = 0; request < 3; request++) {
    const caller = new AbortController();
    const reason = { cancelledOriginalRequest: request };
    await expect(
      f.sessions.withAppServerContext(caller.signal, async (child) => {
        const grant = await authorizeFixtureContext(f, child);
        caller.abort(reason);
        child.bindConversationContext(f.accounts, grant);
      }),
    ).rejects.toBe(reason);
    expect(allocatedContextGrants(f.accounts, f.accountId)).toBe(0);
  }
  expect(finish).toHaveBeenCalledTimes(3);
  expect(f.domain.snapshot().pending).toBe(0);
  expect(f.transport.send).not.toHaveBeenCalled();
  expect(f.transport.dispose).not.toHaveBeenCalled();
});
