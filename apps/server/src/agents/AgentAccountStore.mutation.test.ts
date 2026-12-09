import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { createReleaseHost } from "../../../../scripts/release/host.mjs";
import { manifestDigest } from "../../../../scripts/release/manifest.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
} from "../../../../scripts/release/provider-state.mjs";
import { InstallationOwner, type AccountAuthorityCheckpoint } from "../../../../scripts/release/release-owner.mjs";
import { JsonStateFile } from "../jsonStateFile.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { SessionStore } from "../sessionStore.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { PathPolicy } from "../pathPolicy.js";
import { TabContextService } from "../context/TabContextService.js";

afterEach(() => vi.restoreAllMocks());

async function fixture({ bind = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-mutation-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  await fs.mkdir(data);
  const meaning = {
    principalId: "principal",
    sourceId: "source",
    dataAccess: "codex-recent-conversations" as const,
  };
  const permission = {
    purpose: "conversation-context" as const,
    decision: "allow" as const,
    revision: 1,
    meaning,
  };
  const account = {
    id: "account",
    providerId: "codex" as const,
    label: "Owned fixture",
    kind: "subscription" as const,
    isDefault: true,
    createdAt: "synthetic",
    conversationContextPermission: permission,
  };
  const file = path.join(data, "agent-accounts.json");
  await fs.writeFile(
    file,
    JSON.stringify({ version: 1, accounts: [account], importedProviders: [], credentialWriters: [] }),
  );
  const source = new AbortController();
  const snapshot = {
    accountId: account.id,
    principalId: meaning.principalId,
    sourceId: meaning.sourceId,
    meaning,
    credentialRevision: "credential",
    sourceRevision: "source-revision",
    nativePolicyRevision: "policy",
    summary: ["Owned fixture source"],
    signal: source.signal,
    assertCurrent: () => source.signal.throwIfAborted(),
  };
  const inspect = vi.fn(async () => snapshot);
  const accounts = new AgentAccountStore(
    data,
    { HOME: path.join(root, "home") },
    { conversationContextAuthority: { inspect } },
  );
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const store = new ArtifactStore({ root: path.join(root, "artifacts") });
  vi.spyOn(store, "has").mockResolvedValue(true);
  const component = {
    id: "native",
    version: "fixture",
    digest: `sha256:${"a".repeat(64)}`,
    size: 1,
    installedBytes: 1,
    inodes: 2,
    source: {
      format: "tar" as const,
      url: "https://invalid.example/never-fetched",
      provenance: "fixture",
    },
    dependencies: [],
    files: [],
  };
  const manifest = {
    schema: 3 as const,
    release: "fixture",
    platform: `${process.platform}-${process.arch}`,
    components: [component],
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 1,
      fixtureInodes: 2,
      headroomBytes: 1,
      headroomInodes: 2,
    },
    checks: [],
  };
  const runtime = {
    id: "runtime",
    provider: "codex" as const,
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: [component.id],
    components: [component.digest],
  };
  const policyDigest = `sha256:${"b".repeat(64)}`,
    configurationDigest = `sha256:${"c".repeat(64)}`;
  await journal.withTransaction((state) => {
    state.operations.fixture = {
      id: "fixture",
      attempt: "fixture",
      manifestDigest: runtime.manifestDigest,
      manifest,
      expectedGeneration: 0,
      previous: null,
      stage: "ready",
      diagnostic: null,
      receipt: null,
    };
    const providers = state as never;
    registerStateDomain(providers, {
      id: "domain",
      provider: "codex",
      roots: [{ purpose: "home", path: root }],
      origin: "new",
      ownership: {
        status: "exclusive",
        receiptDigest: `sha256:${"d".repeat(64)}`,
      },
      configurationDigest,
      accountPolicyDigest: policyDigest,
    });
    registerCoexistenceApproval(providers, {
      id: "writers",
      provider: "codex",
      runtimes: [runtime],
      configurationDigest,
      accountPolicyDigest: policyDigest,
      resumePairs: [],
      evidenceDigest: `sha256:${"e".repeat(64)}`,
    });
    admitDomainWriters(providers, {
      domainId: "domain",
      approvalId: "writers",
    });
    setProviderDefault(providers, {
      provider: "codex",
      domainId: "domain",
      runtimeId: runtime.id,
    });
  });
  const lifecycle = {
    instanceId: "00000000-0000-4000-8000-000000000001",
    generation: "generation",
  };
  const serviceRuntime = {
    identity: () => ({ ...lifecycle }),
    admit: vi.fn(async () => {}),
  };
  const binding = {
    purpose: "conversation-context" as const,
    accountId: account.id,
    permissionRevision: 1,
    principalId: meaning.principalId,
    credentialRevision: snapshot.credentialRevision,
    sourceId: meaning.sourceId,
    sourceRevision: snapshot.sourceRevision,
    nativePolicyRevision: snapshot.nativePolicyRevision,
    meaning,
  };
  const target = {
    approvalReceiptRef: "approved-target",
    domainId: "domain",
    runtime,
    policyDigest,
    configurationDigest,
  };
  const checkpoint = {
    receiptId: "initialization-checkpoint",
    binding: {
      account: binding,
      successor: { ...lifecycle },
      permissionCheckpointId: "original-permission",
      predecessor: null,
      target,
    },
    proof: { kind: "initialization" as const, receiptRef: "original-adoption" },
  };
  const checkpointSource = {
    currentAccountAuthorityCheckpoint: vi.fn(async () => checkpoint.receiptId),
    readAccountAuthorityCheckpoint: vi.fn(async (): Promise<AccountAuthorityCheckpoint> =>
      structuredClone(checkpoint),
    ),
  };
  const approvedTargetSource = {
    assertCurrentApprovedTarget: vi.fn(() => {}),
    readApprovedTargetReceipt: vi.fn(async () => ({
      receiptId: target.approvalReceiptRef,
      account: structuredClone(binding),
      target: structuredClone(target),
    })),
  };
  const makeOwner = () =>
    new InstallationOwner({
      journal,
      store,
      serviceRuntime,
      accountAuthorityCheckpointSource: checkpointSource,
      approvedTargetSource,
    });
  const owner = makeOwner();
  if (bind) accounts.bindInstallationOwner(owner);
  const change = async (decision: "allow" | "revoke", signal?: AbortSignal) => {
    const view = await accounts.conversationContextView(account.id);
    return accounts.setConversationContextPermission(
      {
        accountId: account.id,
        purpose: "conversation-context",
        decision,
        expectedView: view.viewRevision,
      },
      { signal },
    );
  };
  const record = async () =>
    (await new ReleaseJournal(journal.root).read()).handoffs[
      "account-authority:account"
    ] as {
      status: string;
      mutation?: {
        status: string;
        permission: { revision: number; decision: string };
      };
    };
  return {
    root,
    data,
    file,
    accounts,
    owner,
    journal,
    makeOwner,
    checkpointSource,
    approvedTargetSource,
    checkpoint,
    binding,
    lifecycle,
    serviceRuntime,
    snapshot,
    source,
    inspect,
    change,
    record,
  };
}

it("keeps the fresh writer registry in the purpose-mutation fixture", async () => {
  const setup = await fixture();
  const document = JSON.parse(await fs.readFile(setup.file, "utf8"));
  expect(document.credentialWriters).toEqual([]);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});

it("refuses a purpose write without the bound original installation owner", async () => {
  const f = await fixture({ bind: false });
  const before = await fs.readFile(f.file, "utf8");
  await expect(f.change("revoke")).rejects.toThrow(/installation owner/i);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
});

it("requires original initialization before persisting the first explicit allow decision", async () => {
  const f = await fixture();
  const document = JSON.parse(await fs.readFile(f.file, "utf8"));
  delete document.accounts[0].conversationContextPermission;
  await fs.writeFile(f.file, JSON.stringify(document));
  await f.change("allow");
  expect(
    f.checkpointSource.currentAccountAuthorityCheckpoint,
  ).toHaveBeenCalledOnce();
  expect(await f.record()).toMatchObject({
    status: "mutated",
    mutation: {
      status: "persisted",
      previousPermission: null,
      permission: { decision: "allow", revision: 1 },
    },
  });
  expect(
    JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
      .conversationContextPermission,
  ).toMatchObject({ decision: "allow", revision: 1 });
});

it("durably reserves before the first protected query and before account persistence", async () => {
  const f = await fixture();
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(
    async function (this: JsonStateFile, value) {
      expect(await f.record()).toMatchObject({
        status: "mutating",
        mutation: {
          status: "pending",
          permission: { decision: "revoke", revision: 2 },
        },
      });
      await f.journal.withTransaction(() => {});
      await write.call(this, value);
    },
  );
  await f.change("revoke");
  expect(
    f.checkpointSource.readAccountAuthorityCheckpoint,
  ).toHaveBeenCalledTimes(1);
  expect(await f.record()).toMatchObject({
    status: "mutated",
    mutation: { status: "persisted" },
  });
  expect(Object.keys((await f.journal.read()).leases)).toEqual([
    "provider-default:codex",
  ]);
});

it("retains pending mutation and refuses older allow after failed revoke and reconstruction", async () => {
  const f = await fixture();
  const before = await fs.readFile(f.file, "utf8");
  const failure = new Error("Owned revoke rename failure");
  vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
  await expect(f.change("revoke")).rejects.toBe(failure);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  expect(await f.record()).toMatchObject({
    status: "mutating",
    mutation: { status: "pending" },
  });
  await expect(
    f
      .makeOwner()
      .armConversationContextAuthority(f.binding, f.checkpoint.receiptId),
  ).rejects.toThrow();
});

it("binds the exact host owner without starting a host or fabricating missing producers", async () => {
  const f = await fixture({ bind: false });
  const publicKey = generateKeyPairSync("ed25519").publicKey.export({
    type: "spki",
    format: "pem",
  });
  const executionProfile = {
    id: "tiny-fixture",
    rootfsComponentId: "rootfs",
    rootfsDigest: `sha256:${"a".repeat(64)}`,
    pythonPath: "/usr/bin/python3",
    runnerPath: "/runner.py",
    memoryBytes: 64 * 1024 ** 2,
    maxProcesses: 8,
    cpuQuotaPercent: 25,
    cpuTimeMs: 1000,
    wallTimeMs: 100,
    stopTimeoutMs: 10,
    fixtureBytes: 8192,
    fixtureInodes: 16,
    maxOutputBytes: 4096,
    ioReadBytes: 1024,
    ioWriteBytes: 1024,
    ioBytesPerSecond: 1024,
    ioOperationsPerSecond: 10,
    ioDevices: [{ path: "/dev/fixture", id: "8:0" }],
    pollIntervalMs: 10,
  };
  const host = createReleaseHost({
    root: path.join(f.root, "host"),
    socketPath: "/c1b-not-started.sock",
    approvalDirectory: path.join(f.root, "approvals"),
    trustedKeys: { fixture: String(publicKey) },
    executionProfile,
    accountStore: f.accounts,
  });
  await expect(f.change("revoke")).rejects.toThrow(
    /lifecycle|producers|checkpoint/i,
  );
  expect(() => f.accounts.bindInstallationOwner(f.owner)).toThrow(
    /bound|original/i,
  );
  expect(host.owner).toBeInstanceOf(InstallationOwner);
});

it.each(["initialization", "approved target", "lifecycle"] as const)(
  "refuses missing or changed %s before changing purpose JSON",
  async (kind) => {
    const f = await fixture();
    if (kind === "initialization") f.checkpoint.proof.receiptRef = "";
    if (kind === "approved target")
      f.approvedTargetSource.readApprovedTargetReceipt.mockRejectedValue(
        new Error("No exact approved target"),
      );
    if (kind === "lifecycle")
      f.serviceRuntime.admit.mockRejectedValue(new Error("Lifecycle closed"));
    const before = await fs.readFile(f.file, "utf8");
    await expect(f.change("revoke")).rejects.toThrow();
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
    expect(
      (await f.accounts.conversationContextView("account")).blockedReason,
    ).toMatch(/unresolved/i);
  },
);

it("keeps the local revoke fence when journal admission fails before persistence", async () => {
  const f = await fixture();
  const view = await f.accounts.conversationContextView("account");
  const failure = new Error("Owned journal refusal");
  vi.spyOn(f.journal, "withTransaction").mockRejectedValueOnce(failure);
  const before = await fs.readFile(f.file, "utf8");
  const pending = f.accounts.setConversationContextPermission({
    accountId: "account",
    purpose: "conversation-context",
    decision: "revoke",
    expectedView: view.viewRevision,
  });
  await expect(pending).rejects.toBe(failure);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  expect(
    (await f.accounts.conversationContextView("account")).blockedReason,
  ).toMatch(/unresolved/i);
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(failure);
});

it("retains a committed pending intent when original journal completion is ambiguous", async () => {
  const f = await fixture();
  const transaction = f.journal.withTransaction.bind(f.journal);
  const failure = new Error("After original reservation COMMIT");
  let phases = 0;
  vi.spyOn(f.journal, "withTransaction").mockImplementation(async (change) => {
    const result = await transaction(change);
    if (++phases === 2) throw failure;
    return result;
  });
  const before = await fs.readFile(f.file, "utf8");
  await expect(f.change("revoke")).rejects.toBe(failure);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  expect(await f.record()).toMatchObject({
    status: "mutating",
    mutation: { status: "pending" },
  });
  await expect(
    f
      .makeOwner()
      .armConversationContextAuthority(f.binding, f.checkpoint.receiptId),
  ).rejects.toThrow();
});

it.each(["file sync", "directory sync", "file close"] as const)(
  "retains the durable fence after %s failure",
  async (kind) => {
    const f = await fixture();
    const open = fs.open.bind(fs);
    const failure = new Error(kind);
    const write = JsonStateFile.prototype.write;
    let written = false;
    vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(
      async function (this: JsonStateFile, value) {
        await write.call(this, value);
        written = true;
      },
    );
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (
        written &&
        args[0] === (kind === "directory sync" ? f.data : f.file)
      ) {
        if (kind === "file close") {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementationOnce(async () => {
            await close();
            throw failure;
          });
        } else vi.spyOn(handle, "sync").mockRejectedValueOnce(failure);
      }
      return handle;
    });
    await expect(f.change("revoke")).rejects.toBe(failure);
    expect(await f.record()).toMatchObject({
      status: "mutating",
      mutation: { status: "pending" },
    });
  },
);

it("keeps a written permission unresolved when cancellation arrives before journal completion", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const reason = new Error("Cancelled after original purpose write");
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(
    async function (this: JsonStateFile, value) {
      await write.call(this, value);
      controller.abort(reason);
    },
  );
  await expect(f.change("revoke", controller.signal)).rejects.toBe(reason);
  expect(
    JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
      .conversationContextPermission.decision,
  ).toBe("revoke");
  expect(await f.record()).toMatchObject({
    status: "mutating",
    mutation: { status: "pending" },
  });
});

it("does not hold the account serializer during original source inspection and joins the accepted final checkpoint", async () => {
  const f = await fixture();
  const view = await f.accounts.conversationContextView("account");
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  f.inspect.mockImplementationOnce(async () => {
    entered();
    await wait;
    return f.snapshot;
  });
  const change = f.accounts.setConversationContextPermission({
    accountId: "account",
    purpose: "conversation-context",
    decision: "revoke",
    expectedView: view.viewRevision,
  });
  await started;
  await f.accounts.setDefault("account");
  const closing = f.accounts.closeAccountPersistence();
  finish();
  await change;
  expect(
    f.accounts.readAccountDocumentCheckpoint(await closing).accounts[0]!
      .conversationContextPermission,
  ).toMatchObject({ decision: "revoke", revision: 2 });
});

it("refuses reentrant account persistence without a queue or journal deadlock", async () => {
  const f = await fixture();
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(
    async () => {
      await f.accounts.setDefault("account");
    },
  );
  await expect(f.change("revoke")).rejects.toThrow(/reentrant/i);
  expect(await f.record()).toMatchObject({
    status: "mutating",
    mutation: { status: "pending" },
  });
});

it("keeps completed changes fenced and serializes later explicit decisions through the same activation", async () => {
  const f = await fixture();
  await f.change("revoke");
  await f.change("allow");
  expect(await f.record()).toMatchObject({
    status: "mutated",
    mutation: {
      status: "persisted",
      permission: { revision: 3, decision: "allow" },
    },
  });
  await expect(
    f.owner.armConversationContextAuthority(f.binding),
  ).rejects.toThrow();
  await expect(
    f
      .makeOwner()
      .armConversationContextAuthority(f.binding, f.checkpoint.receiptId),
  ).rejects.toThrow();
});

it.each([1, 2, 3])(
  "rechecks original approved-target currentness in bounded mutation phase %s",
  async (phase) => {
    const f = await fixture();
    const failure = new Error("Original target approval revoked");
    let calls = 0;
    f.approvedTargetSource.assertCurrentApprovedTarget.mockImplementation(
      () => {
        if (++calls === phase) throw failure;
      },
    );
    await expect(f.change("revoke")).rejects.toBe(failure);
    expect(await f.record()).toMatchObject(
      phase === 1
        ? { status: "open" }
        : { status: "mutating", mutation: { status: "pending" } },
    );
    expect(
      JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
        .conversationContextPermission.decision,
    ).toBe(phase === 3 ? "revoke" : "allow");
  },
);

it.each(["flag", "promise"])(
  "refuses an approved-target currentness %s",
  async (kind) => {
    const f = await fixture();
    f.approvedTargetSource.assertCurrentApprovedTarget.mockImplementation(
      (() => (kind === "flag" ? true : Promise.resolve())) as never,
    );
    await expect(f.change("revoke")).rejects.toThrow(/synchronous|flag/i);
    expect(
      JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0]
        .conversationContextPermission.decision,
    ).toBe("allow");
  },
);

it("refuses a copied mutation capability and retains the original durable pending intent", async () => {
  const f = await fixture();
  const reserve = f.owner.reserveConversationContextMutation.bind(f.owner);
  vi.spyOn(f.owner, "reserveConversationContextMutation").mockImplementation(
    async (...args) => ({ ...(await reserve(...args)) }),
  );
  await expect(f.change("revoke")).rejects.toThrow(/original.*reservation/i);
  expect(await f.record()).toMatchObject({
    status: "mutating",
    mutation: { status: "pending" },
  });
});

it("permits original account reads from the checkpoint producer outside account and journal locks", async () => {
  const f = await fixture();
  f.checkpointSource.currentAccountAuthorityCheckpoint.mockImplementation(
    async () => {
      expect(
        (await f.accounts.list()).some((account) => account.id === "account"),
      ).toBe(true);
      return f.checkpoint.receiptId;
    },
  );
  await f.change("revoke");
  expect(await f.record()).toMatchObject({
    status: "mutated",
    mutation: { status: "persisted" },
  });
});

it("refuses a foreign original installation owner before grant activation", async () => {
  const f = await fixture();
  await f.change("revoke");
  await f.change("allow");
  const foreign = await fixture();
  foreign.binding.permissionRevision = 3;
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([f.root]),
    new TabContextService(path.join(f.root, "contexts")),
  );
  try {
    await sessions.withAppServerContext(undefined, async (child) => {
      await expect(
        f.accounts.authorizeConversationContext(
          "account",
          child,
          foreign.owner,
          {
            checkpointRef: foreign.checkpoint.receiptId,
            query: { method: "thread/list", cwd: f.root, limit: 10 },
            execution: {
              executionId: randomUUID(),
              bootId: randomUUID(),
              pidNamespace: "pid:[1234]",
              owner: {
                kind: "service",
                serviceId: "voice-context",
                lifecycleInstanceId: f.lifecycle.instanceId,
                lifecycleGeneration: f.lifecycle.generation,
                taskId: randomUUID(),
                voiceRequestId: randomUUID(),
              },
            },
          },
        ),
      ).rejects.toThrow(/original|bound/i);
    });
    expect(
      foreign.checkpointSource.readAccountAuthorityCheckpoint,
    ).not.toHaveBeenCalled();
  } finally {
    await sessions.dispose();
  }
});

it.each(["sealed activation", "changed lifecycle"])(
  "refuses %s at the final journal verification before writing",
  async (kind) => {
    const f = await fixture();
    const verify = f.owner.verifyConversationContextMutation.bind(f.owner);
    vi.spyOn(
      f.owner,
      "verifyConversationContextMutation",
    ).mockImplementationOnce(async (...args) => {
      if (kind === "changed lifecycle")
        f.lifecycle.generation = "changed-generation";
      else
        await f.journal.withTransaction((state) => {
          (
            state.handoffs["account-authority:account"] as { status: string }
          ).status = "sealed";
        });
      await verify(...args);
    });
    const before = await fs.readFile(f.file, "utf8");
    await expect(f.change("revoke")).rejects.toThrow();
    expect(await fs.readFile(f.file, "utf8")).toBe(before);
  },
);

it("synchronously fences the original activation when login begins and refuses reconstructed initialization", async () => {
  const f = await fixture();
  const reference = await f.owner.armConversationContextAuthority(f.binding, f.checkpoint.receiptId);
  const fenced = f.owner.fenceAccountCredentialMutation("account", "login");
  expect(() => f.owner.assertConversationContextAuthority(reference, f.binding)).toThrow(/unavailable|stale/);
  await fenced;
  await expect(f.makeOwner().armConversationContextAuthority(f.binding, f.checkpoint.receiptId)).rejects.toThrow(/original initialization\/adoption/);
  expect(await f.record()).toMatchObject({ status: "open", credentialWriter: "unresolved-login" });
});

it("refuses a sealed predecessor with unresolved original login instead of transferring it", async () => {
  const f = await fixture();
  const reference = await f.owner.armConversationContextAuthority(f.binding, f.checkpoint.receiptId);
  await f.owner.fenceAccountCredentialMutation("account", "login");
  await f.journal.withTransaction(state => { (state.handoffs["account-authority:account"] as { status: string }).status = "sealed"; });
  const checkpoint: AccountAuthorityCheckpoint = structuredClone(f.checkpoint);
  checkpoint.receiptId = "clean-transfer-claim";
  Object.assign(checkpoint.binding, { predecessor: { activationId: reference.activationId, ...reference.binding.successor } });
  checkpoint.proof = { kind: "clean-transfer", receiptRef: "controlled-claim" };
  f.checkpointSource.readAccountAuthorityCheckpoint.mockResolvedValue(checkpoint);
  await expect(f.makeOwner().armConversationContextAuthority(f.binding, checkpoint.receiptId)).rejects.toThrow(/predecessor|unsealed/);
});

it("keeps a pending purpose reservation unresolved when login changes its original credential boundary", async () => {
  const f = await fixture();
  const permission = { purpose: "conversation-context" as const, decision: "revoke" as const, revision: 2, meaning: f.binding.meaning };
  const reservation = await f.owner.reserveConversationContextMutation(f.binding, { purpose: "conversation-context", decision: "allow", revision: 1, meaning: f.binding.meaning }, permission);
  const before = await f.record();
  await f.owner.fenceAccountCredentialMutation("account", "login");
  await expect(f.owner.completeConversationContextMutation(reservation)).rejects.toThrow(/activation/);
  expect(await f.record()).toEqual({ ...before, credentialWriter: "unresolved-login" });
});
