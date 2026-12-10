import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";
import { JsonStateFile } from "../jsonStateFile.js";
import { createConversationContextFixture } from "../appServer/ConversationContextTestFixture.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { runAgentCli } from "./agentCli.js";

vi.mock("./agentCli.js", async (original) => ({
  ...(await original<typeof import("./agentCli.js")>()),
  runAgentCli: vi.fn(async () => ({
    code: 0,
    stdout: "Logged in",
    stderr: "",
  })),
}));

afterEach(() => vi.restoreAllMocks());

const meaning = {
  principalId: "fixture-principal",
  sourceId: "fixture-source",
  dataAccess: "codex-recent-conversations" as const,
};
const selected = {
  id: "codex-selected",
  providerId: "codex" as const,
  label: "Selected",
  kind: "subscription" as const,
  isDefault: true,
  createdAt: "2026-12-04T00:00:00.000Z",
  conversationContextPermission: {
    purpose: "conversation-context" as const,
    decision: "allow" as const,
    revision: 1,
    meaning,
  },
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-checkpoint-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const home = path.join(root, "home");
  await fs.mkdir(data);
  await fs.mkdir(home);
  const file = path.join(data, "agent-accounts.json");
  await fs.writeFile(
    file,
    JSON.stringify({ version: 1, accounts: [selected], importedProviders: [], credentialWriters: [] }),
    { mode: 0o600 },
  );
  const inspect = vi.fn(async () => ({
    accountId: selected.id,
    principalId: meaning.principalId,
    sourceId: meaning.sourceId,
    credentialRevision: "fixture-credential",
    sourceRevision: "fixture-source-revision",
    nativePolicyRevision: "fixture-policy",
    meaning,
    summary: ["Controlled account metadata"],
    signal: new AbortController().signal,
    assertCurrent: () => {},
  }));
  const store = new AgentAccountStore(
    data,
    { HOME: home },
    { conversationContextAuthority: { inspect } },
  );
  const installation = new InstallationOwner({
    journal: new ReleaseJournal(path.join(root, "installation")),
    store: new ArtifactStore({ root: path.join(root, "artifacts") }),
  });
  store.bindInstallationOwner(installation);
  vi.spyOn(
    installation,
    "reserveConversationContextMutation",
  ).mockResolvedValue({} as never);
  vi.spyOn(
    installation,
    "verifyConversationContextMutation",
  ).mockResolvedValue();
  vi.spyOn(
    installation,
    "completeConversationContextMutation",
  ).mockResolvedValue();
  return { root, data, home, file, store, inspect };
}

async function revoke(f: Awaited<ReturnType<typeof fixture>>) {
  const view = await f.store.conversationContextView(selected.id);
  return f.store.setConversationContextPermission({
    accountId: selected.id,
    purpose: "conversation-context",
    decision: "revoke",
    expectedView: view.viewRevision,
  });
}

it("keeps the fresh writer registry in account checkpoint fixtures", async () => {
  const setup = await fixture();
  const document = JSON.parse(await fs.readFile(setup.file, "utf8"));
  expect(document.credentialWriters).toEqual([]);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});

it("keeps the fresh writer registry in the shared conversation-context fixture", async () => {
  const context = await createConversationContextFixture();
  const document = JSON.parse(await fs.readFile(path.join(context.dataDir, "agent-accounts.json"), "utf8"));
  expect(document.credentialWriters).toEqual([]);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});

it("joins accepted verification without blocking an ordinary purpose write", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  vi.mocked(runAgentCli).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return { code: 0, stdout: "Logged in", stderr: "" };
  });
  const verification = f.store.verify(selected.id);
  await started.promise;
  await revoke(f);
  const checkpoint = f.store.closeAccountPersistence();
  let closed = false;
  void checkpoint.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  await expect(f.store.setDefault(selected.id)).rejects.toThrow(/closed/i);
  finish.resolve();
  await verification;
  const document = f.store.readAccountDocumentCheckpoint(await checkpoint);
  expect(document.accounts[0]).toMatchObject({
    loggedIn: true,
    conversationContextPermission: { decision: "revoke", revision: 2 },
  });
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual(document);
});

it("joins accepted key creation and its later verification after admission closes", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  vi.mocked(runAgentCli).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return { code: 0, stdout: "", stderr: "" };
  });
  const creation = f.store.create({
    providerId: "codex",
    label: "New",
    kind: "api-key",
    apiKey: "owned-fixture-key",
  });
  await started.promise;
  const checkpoint = f.store.closeAccountPersistence();
  finish.resolve();
  const created = await creation;
  expect(
    f.store.readAccountDocumentCheckpoint(await checkpoint).accounts,
  ).toContainEqual(expect.objectContaining({ id: created.id, loggedIn: true }));
  expect(await fs.readFile(f.file, "utf8")).not.toContain("owned-fixture-key");
});

it("serializes import, default, purpose, creation and deletion before the final document", async () => {
  const f = await fixture();
  const nativeHome = path.join(f.home, ".codex");
  await fs.mkdir(nativeHome);
  await fs.writeFile(
    path.join(nativeHome, "auth.json"),
    '{"auth_mode":"chatgpt","tokens":{}}',
  );
  const view = await f.store.conversationContextView(selected.id);
  const writes = [
    f.store.list(),
    f.store.setDefault(selected.id),
    f.store.setConversationContextPermission({
      accountId: selected.id,
      purpose: "conversation-context",
      decision: "revoke",
      expectedView: view.viewRevision,
    }),
    f.store.create({
      providerId: "codex",
      label: "Another",
      kind: "subscription",
    }),
  ];
  await Promise.all(writes);
  await f.store.delete("codex-home");
  const checkpoint = await f.store.closeAccountPersistence();
  expect(f.store.readAccountDocumentCheckpoint(checkpoint)).toMatchObject({
    version: 1,
    importedProviders: ["codex"],
    accounts: [
      {
        id: selected.id,
        isDefault: true,
        conversationContextPermission: { decision: "revoke" },
      },
      { label: "Another" },
    ],
  });
  expect(JSON.parse(await fs.readFile(f.file, "utf8"))).toEqual(
    f.store.readAccountDocumentCheckpoint(checkpoint),
  );
  expect(
    await fs.readFile(path.join(nativeHome, "auth.json"), "utf8"),
  ).toContain("chatgpt");
});

it("closes admission synchronously and returns only the original opaque account document receipt", async () => {
  const f = await fixture();
  const before = await fs.readFile(f.file, "utf8");
  const closing = f.store.closeAccountPersistence();
  expect(f.store.closeAccountPersistence()).toBe(closing);
  const checkpoint = await closing;
  const foreign = new AgentAccountStore(f.data, { HOME: f.home });
  for (const token of [
    undefined,
    true,
    {},
    { ...checkpoint },
    JSON.parse(JSON.stringify(checkpoint)),
  ])
    expect(() => f.store.readAccountDocumentCheckpoint(token)).toThrow(
      /original/i,
    );
  expect(() => foreign.readAccountDocumentCheckpoint(checkpoint)).toThrow(
    /original/i,
  );
  const copy = f.store.readAccountDocumentCheckpoint(checkpoint);
  copy.accounts[0]!.label = "Cannot mutate original";
  expect(
    f.store.readAccountDocumentCheckpoint(checkpoint).accounts[0]!.label,
  ).toBe("Selected");
  for (const action of [
    () => f.store.list(),
    () => f.store.get(selected.id),
    () => f.store.setDefault(selected.id),
    () => f.store.verify(selected.id),
    () =>
      f.store.create({
        providerId: "codex",
        label: "Late",
        kind: "subscription",
      }),
    () => f.store.delete(selected.id),
    () => revoke(f),
  ])
    await expect(action()).rejects.toThrow(/closed/i);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
});

it.each(["write", "rename"])(
  "retains an original %s failure even after a later successful write",
  async (stage) => {
    const f = await fixture();
    const failure = new Error(`Owned ${stage} failure`);
    const fault =
      stage === "write"
        ? vi.spyOn(fs, "writeFile").mockRejectedValueOnce(failure)
        : vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
    await expect(f.store.setDefault(selected.id)).rejects.toBe(failure);
    fault.mockRestore();
    await f.store.setDefault(selected.id);
    const closing = f.store.closeAccountPersistence();
    await expect(closing).rejects.toBe(failure);
    expect(f.store.closeAccountPersistence()).toBe(closing);
  },
);

it.each(["file-sync", "directory-sync", "file-close", "directory-close"])(
  "refuses a checkpoint on original %s failure without retrying its handle",
  async (stage) => {
    const f = await fixture();
    const original = fs.open.bind(fs);
    const failure = new Error(stage);
    let attempts = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await original(...args);
      const target = stage.startsWith("file-") ? f.file : f.data;
      if (args[0] === target) {
        if (stage.endsWith("sync"))
          vi.spyOn(handle, "sync").mockImplementation(async () => {
            attempts++;
            throw failure;
          });
        else {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementation(async () => {
            attempts++;
            await close();
            throw failure;
          });
        }
      }
      return handle;
    });
    const closing = f.store.closeAccountPersistence();
    await expect(closing).rejects.toBe(failure);
    await expect(f.store.closeAccountPersistence()).rejects.toBe(failure);
    expect(attempts).toBe(1);
  },
);

it("retains undefined primary synchronization failure together with close failure", async () => {
  const f = await fixture();
  const original = fs.open.bind(fs);
  const cleanup = new Error("Owned close failure");
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (args[0] === f.file) {
      vi.spyOn(handle, "sync").mockRejectedValueOnce(undefined);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await close();
        throw cleanup;
      });
    }
    return handle;
  });
  await expect(f.store.closeAccountPersistence()).rejects.toMatchObject({
    errors: [undefined, cleanup],
  });
});

it.each(["missing", "invalid", "oversized", "too-many"])(
  "refuses a %s final document",
  async (kind) => {
    const f = await fixture();
    if (kind === "missing") await fs.unlink(f.file);
    if (kind === "invalid") await fs.writeFile(f.file, '{"version":2}');
    if (kind === "oversized")
      await fs.writeFile(f.file, " ".repeat(1024 * 1024 + 1));
    if (kind === "too-many")
      await fs.writeFile(
        f.file,
        JSON.stringify({
          version: 1,
          importedProviders: [],
          accounts: Array.from({ length: 65 }, (_, i) => ({
            ...selected,
            id: `codex-${i}`,
          })),
        }),
      );
    await expect(f.store.closeAccountPersistence()).rejects.toBeDefined();
  },
);

it("joins accepted cancellation and preserves its undefined original rejection", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  vi.mocked(runAgentCli).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    throw undefined;
  });
  const verification = f.store.verify(selected.id);
  const observed = verification.then(
    () => ({ succeeded: true }),
    (error) => ({ error }),
  );
  await started.promise;
  const closing = f.store.closeAccountPersistence();
  const checkpointFailure = expect(closing).rejects.toBeUndefined();
  finish.resolve();
  expect(await observed).toEqual({ error: undefined });
  await checkpointFailure;
});

it("rejects checkpoint control from an admitted operation without deadlocking", async () => {
  const f = await fixture();
  f.inspect.mockImplementationOnce(async () => {
    await expect(f.store.closeAccountPersistence()).rejects.toThrow(
      /inside|reentrant/i,
    );
    return {
      accountId: selected.id,
      principalId: meaning.principalId,
      sourceId: meaning.sourceId,
      credentialRevision: "fixture-credential",
      sourceRevision: "fixture-source-revision",
      nativePolicyRevision: "fixture-policy",
      meaning,
      summary: ["Controlled account metadata"],
      signal: new AbortController().signal,
      assertCurrent: () => {},
    };
  });
  await f.store.conversationContextView(selected.id);
  expect(
    f.store.readAccountDocumentCheckpoint(
      await f.store.closeAccountPersistence(),
    ).accounts[0]!.id,
  ).toBe(selected.id);
});

it("does not convert an account-file receipt into original release activation authority", async () => {
  const f = await fixture();
  const checkpoint = await f.store.closeAccountPersistence();
  const journal = new ReleaseJournal(path.join(f.root, "installation"));
  const release = new InstallationOwner({
    journal,
    store: new ArtifactStore({ root: path.join(f.root, "artifacts") }),
    serviceRuntime: {
      identity: () => ({ instanceId: "fixture-owner", generation: "1" }),
      admit: async () => {},
    },
  });
  await expect(
    release.armConversationContextAuthority(
      {
        purpose: "conversation-context",
        accountId: selected.id,
        permissionRevision: 1,
        principalId: meaning.principalId,
        credentialRevision: "unissued",
        sourceId: meaning.sourceId,
        sourceRevision: "unissued",
        nativePolicyRevision: "unissued",
        meaning,
      },
      checkpoint as never,
    ),
  ).rejects.toThrow(/checkpoint|producers|authority/i);
  expect(() => f.store.readAccountDocumentCheckpoint(checkpoint)).not.toThrow();
});

it("joins a write accepted before close and refuses a later write without replay", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  const original = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(
    async function (this: JsonStateFile, value) {
      started.resolve();
      await finish.promise;
      await original.call(this, value);
    },
  );
  const accepted = f.store.setDefault(selected.id);
  await started.promise;
  const closing = f.store.closeAccountPersistence();
  await expect(f.store.delete(selected.id)).rejects.toThrow(/closed/i);
  finish.resolve();
  await accepted;
  const token = await closing;
  expect(f.store.readAccountDocumentCheckpoint(token).accounts[0]!.id).toBe(
    selected.id,
  );
  expect(JsonStateFile.prototype.write).toHaveBeenCalledTimes(1);
});

it("rejects a nested import/read inside the write chain rather than deadlocking", async () => {
  const f = await fixture();
  f.inspect.mockImplementationOnce(async () => {
    await f.store.list();
    throw new Error("Unreachable");
  });
  await expect(f.store.conversationContextView(selected.id)).rejects.toThrow(
    /reentrant/i,
  );
  await expect(f.store.closeAccountPersistence()).rejects.toThrow(/reentrant/i);
});

it("refuses an expired async operation instead of letting it write after the checkpoint", async () => {
  const f = await fixture();
  let escaped!: () => Promise<unknown>;
  vi.mocked(runAgentCli).mockImplementationOnce(async () => {
    const { AsyncResource } = await import("node:async_hooks");
    escaped = AsyncResource.bind(() => f.store.setDefault(selected.id));
    return { code: 0, stdout: "Logged in", stderr: "" };
  });
  await f.store.verify(selected.id);
  const token = await f.store.closeAccountPersistence();
  await expect(escaped()).rejects.toThrow(/ended/i);
  expect(
    f.store.readAccountDocumentCheckpoint(token).accounts[0],
  ).toMatchObject({ loggedIn: true });
});

it("joins accepted work before returning cancelled checkpoint control and never reopens admission", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  vi.mocked(runAgentCli).mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return { code: 0, stdout: "Logged in", stderr: "" };
  });
  const work = f.store.verify(selected.id);
  await started.promise;
  const controller = new AbortController();
  const failure = new Error("Cancelled final document");
  const closing = f.store.closeAccountPersistence(controller.signal);
  const observed = closing.then(
    () => ({ succeeded: true }),
    (error) => ({ error }),
  );
  controller.abort(failure);
  finish.resolve();
  await work;
  expect(await observed).toEqual({ error: failure });
  await expect(f.store.closeAccountPersistence()).rejects.toBe(failure);
  await expect(f.store.setDefault(selected.id)).rejects.toThrow(/closed/i);
});

it("refuses a document replaced while the original file is synchronized", async () => {
  const f = await fixture();
  const original = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (args[0] === f.file) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
        await sync();
        const replacement = path.join(f.data, "replacement.json");
        await fs.writeFile(
          replacement,
          JSON.stringify({ version: 1, importedProviders: [], accounts: [] }),
        );
        await fs.rename(replacement, f.file);
      });
    }
    return handle;
  });
  await expect(f.store.closeAccountPersistence()).rejects.toThrow(
    /changed|ownership/i,
  );
});

it("does not import ambient accounts while capturing the exact final document", async () => {
  const f = await fixture();
  const nativeHome = path.join(f.home, ".codex");
  await fs.mkdir(nativeHome);
  await fs.writeFile(
    path.join(nativeHome, "auth.json"),
    '{"auth_mode":"chatgpt","tokens":{}}',
  );
  const checkpoint = await f.store.closeAccountPersistence();
  expect(
    f.store
      .readAccountDocumentCheckpoint(checkpoint)
      .accounts.map((account) => account.id),
  ).toEqual([selected.id]);
  expect(
    f.store.readAccountDocumentCheckpoint(checkpoint).importedProviders,
  ).toEqual([]);
});

it("does not turn a failed revoke and retained older allow into a final checkpoint", async () => {
  const f = await fixture();
  const view = await f.store.conversationContextView(selected.id);
  const older = await fs.readFile(f.file, "utf8");
  const failure = new Error("Revoke write failed");
  vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
  await expect(
    f.store.setConversationContextPermission({
      accountId: selected.id,
      purpose: "conversation-context",
      decision: "revoke",
      expectedView: view.viewRevision,
    }),
  ).rejects.toBe(failure);
  expect(await fs.readFile(f.file, "utf8")).toBe(older);
  await expect(f.store.closeAccountPersistence()).rejects.toBe(failure);
  const reconstructed = new AgentAccountStore(f.data, { HOME: f.home });
  expect(
    (await reconstructed.conversationContextView(selected.id)).blockedReason,
  ).toContain("original credential/principal");
});

it("keeps account JSON unchanged and immediately fences an original live child on a late revoke", async () => {
  const f = await createConversationContextFixture();
  const view = await f.accounts.conversationContextView(f.accountId);
  const started = deferred(),
    finish = deferred();
  let grant!: import("./AgentAccountStore.js").ConversationContextGrant;
  const child = f.withGrant(async (_owner, original) => {
    grant = original;
    started.resolve();
    await finish.promise;
  });
  await started.promise;
  try {
    const checkpoint = await f.accounts.closeAccountPersistence();
    const file = path.join(f.dataDir, "agent-accounts.json");
    const before = await fs.readFile(file, "utf8");
    const revoke = f.accounts.setConversationContextPermission({
      accountId: f.accountId,
      purpose: "conversation-context",
      decision: "revoke",
      expectedView: view.viewRevision,
    });
    expect(grant.signal.aborted).toBe(true);
    await expect(revoke).rejects.toThrow(/closed/i);
    expect(
      f.accounts.readAccountDocumentCheckpoint(checkpoint).accounts[0]!
        .conversationContextPermission!.decision,
    ).toBe("allow");
    expect(await fs.readFile(file, "utf8")).toBe(before);
  } finally {
    finish.resolve();
    await child;
  }
});

it.each(["symbolic-file", "symbolic-directory", "invalid-utf8"])(
  "refuses a final document with %s",
  async (kind) => {
    const f = await fixture();
    if (kind === "symbolic-file") {
      await fs.rename(f.file, path.join(f.root, "original.json"));
      await fs.symlink(path.join(f.root, "original.json"), f.file);
    } else if (kind === "symbolic-directory") {
      const renamed = path.join(f.root, "renamed");
      await fs.rename(f.data, renamed);
      await fs.symlink(renamed, f.data);
    } else await fs.writeFile(f.file, Buffer.from([0xff]));
    await expect(f.store.closeAccountPersistence()).rejects.toBeDefined();
  },
);

it("rejects a final document that changes after its bounded read", async () => {
  const f = await fixture();
  const original = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (args[0] === f.file) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
        await fs.appendFile(f.file, " ");
        await sync();
      });
    }
    return handle;
  });
  await expect(f.store.closeAccountPersistence()).rejects.toThrow(/changed/i);
});

it("joins an independently accepted nested verification after its caller has returned", async () => {
  const f = await fixture();
  const started = deferred(),
    finish = deferred();
  let nested!: Promise<unknown>;
  vi.mocked(runAgentCli)
    .mockImplementationOnce(async () => {
      nested = f.store.verify(selected.id);
      return { code: 0, stdout: "Logged in", stderr: "" };
    })
    .mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return { code: 1, stdout: "Not logged in", stderr: "" };
    });
  await f.store.verify(selected.id);
  await started.promise;
  const closing = f.store.closeAccountPersistence();
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  finish.resolve();
  await nested;
  expect(
    f.store.readAccountDocumentCheckpoint(await closing).accounts[0]!.loggedIn,
  ).toBe(false);
});

it("refuses rounded file inode aliases before minting the original account receipt", async () => {
  const f = await fixture();
  const originalInode = 9007199254740992n;
  const namedInode = 9007199254740993n;
  expect(Number(originalInode)).toBe(Number(namedInode));
  const originalOpen = fs.open.bind(fs);
  const originalLstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === f.file) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation(async (options) =>
        Object.assign(await stat(options), {
          ino: options?.bigint ? originalInode : Number(originalInode),
        }),
      );
    }
    return handle;
  });
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const actual = await originalLstat(...args);
    return args[0] === f.file
      ? Object.assign(actual, {
          ino: args[1]?.bigint ? namedInode : Number(namedInode),
        })
      : actual;
  });
  const closing = f.store.closeAccountPersistence();
  await expect(closing).rejects.toThrow(/ownership changed/i);
  expect(f.store.closeAccountPersistence()).toBe(closing);
  expect(() => f.store.readAccountDocumentCheckpoint({})).toThrow(/original/i);
});
