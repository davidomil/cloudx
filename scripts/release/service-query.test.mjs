import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { create } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import { LifecycleRuntime } from "../../apps/server/src/lifecycle/LifecycleRuntime.ts";
import { AgentAccountStore } from "../../apps/server/src/agents/AgentAccountStore.ts";
import { SessionStore } from "../../apps/server/src/sessionStore.ts";
import { PluginRegistry } from "../../apps/server/src/pluginRegistry.ts";
import { PathPolicy } from "../../apps/server/src/pathPolicy.ts";
import { TabContextService } from "../../apps/server/src/context/TabContextService.ts";
import { ArtifactStore } from "./artifact-store.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { manifestDigest } from "./manifest.mjs";
import * as providerState from "./provider-state.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
} from "./provider-state.mjs";

const roots = [];
const children = [];
const digest = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const authorityIdentity = (runtime) => {
  const { instanceId, generation } = runtime.identity();
  return { instanceId, generation };
};
afterEach(async () => {
  const failures = [];
  for (const finish of children.splice(0).reverse()) {
    try {
      await finish();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0)) {
    async function writable(directory) {
      await fs.chmod(directory, 0o700);
      for (const entry of await fs.readdir(directory, { withFileTypes: true }))
        if (entry.isDirectory())
          await writable(path.join(directory, entry.name));
    }
    try {
      await writable(root);
    } catch (error) {
      failures.push(error);
    }
    try {
      await fs.rm(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length)
    throw new AggregateError(
      failures,
      "Original child finalization or fixture file cleanup failed.",
    );
});

async function fixture({ arm = true } = {}) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-service-query-"),
  );
  roots.push(root);
  const journalRoot = path.join(root, "installation");
  const journal = new ReleaseJournal(journalRoot);
  const store = new ArtifactStore({
    root: path.join(journalRoot, "artifacts"),
    allowLocalSources: true,
  });
  const components = [];
  for (const [id, dependencies] of [
    ["node", []],
    ["adapter", ["node"]],
    ["helper", []],
    ["native", ["adapter", "helper"]],
  ]) {
    const source = path.join(root, id);
    await fs.mkdir(source);
    const bytes = `${id} source fixture; never executed\n`;
    await fs.writeFile(path.join(source, "entry"), bytes);
    const archive = `${source}.tar`;
    await create(
      { file: archive, cwd: source, portable: true, noMtime: true },
      ["entry"],
    );
    const packed = await fs.readFile(archive);
    const component = {
      id,
      version: "fixture",
      digest: digest(packed),
      size: packed.length,
      installedBytes: Buffer.byteLength(bytes),
      inodes: 2,
      source: {
        format: "tar",
        url: pathToFileURL(archive).href,
        provenance: "fixture:explicit-approval",
      },
      dependencies,
      files: [
        {
          path: "entry",
          digest: digest(bytes),
          size: Buffer.byteLength(bytes),
          mode: 0o444,
        },
      ],
    };
    components.push(component);
    await store.install(component, { attempt: randomUUID() });
  }
  const manifest = {
    schema: 3,
    release: "fixture",
    platform: `${process.platform}-${process.arch}`,
    components,
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 1024,
      fixtureInodes: 8,
      headroomBytes: 4096,
      headroomInodes: 8,
    },
    checks: [],
  };
  const runtime = {
    id: "approved-native",
    provider: "codex",
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: ["native"],
    components: components.map((c) => c.digest).sort(),
  };
  const policyDigest = digest("fixture account policy; not a production grant");
  const configurationDigest = digest("fixture effective native settings");
  const domainRoot = path.join(root, "native-state");
  await fs.mkdir(domainRoot);
  await journal.withTransaction((state) => {
    state.operations.approved = {
      id: "approved",
      stage: "ready",
      manifestDigest: runtime.manifestDigest,
      manifest,
    };
    registerStateDomain(state, {
      id: "source-domain",
      provider: "codex",
      roots: [{ purpose: "home", path: domainRoot }],
      origin: "new",
      ownership: {
        status: "exclusive",
        receiptDigest: digest("fixture owner"),
      },
      configurationDigest,
      accountPolicyDigest: policyDigest,
    });
    registerCoexistenceApproval(state, {
      id: "approved-writers",
      provider: "codex",
      runtimes: [runtime],
      configurationDigest,
      accountPolicyDigest: policyDigest,
      resumePairs: [],
      evidenceDigest: digest("fixture approval"),
    });
    admitDomainWriters(state, {
      domainId: "source-domain",
      approvalId: "approved-writers",
    });
    setProviderDefault(state, {
      provider: "codex",
      domainId: "source-domain",
      runtimeId: runtime.id,
    });
  });
  const binding = {
    generation: "fixture-generation",
    manifestDigest: "a".repeat(64),
  };
  let selection = { web: binding, lifecycle: binding };
  const lifecycle = new LifecycleRuntime({
    ...binding,
    readSelection: () => selection,
    settle: async () => {},
  });
  await lifecycle.openAdmission();
  const receipts = new Map();
  const serviceLaunchAuthority = {
    readLaunchReceipt: vi.fn(async (ref) => receipts.get(ref)),
  };
  const settlementAuthority = {
    verifySettlement: vi.fn(async ({ receiptRef }) => {
      const receipt = receipts.get(receiptRef);
      if (!receipt)
        throw new Error("Original fixture authority has no receipt.");
      return receipt;
    }),
  };
  const account = {
    purpose: "conversation-context",
    accountId: "explicit-account",
    permissionRevision: 1,
    principalId: "original-principal",
    credentialRevision: "credential-1",
    sourceId: "explicit-source",
    sourceRevision: "source-1",
    nativePolicyRevision: "native-policy-1",
    meaning: {
      principalId: "original-principal",
      sourceId: "explicit-source",
      dataAccess: "codex-recent-conversations",
    },
  };
  const dataDir = path.join(root, "account-data");
  await fs.mkdir(dataDir);
  await fs.writeFile(
    path.join(dataDir, "agent-accounts.json"),
    JSON.stringify({
      version: 1,
      importedProviders: [],
      accounts: [
        {
          id: account.accountId,
          providerId: "codex",
          label: "Controlled explicit account",
          kind: "subscription",
          isDefault: true,
          createdAt: "2026-12-04T00:00:00.000Z",
          conversationContextPermission: {
            purpose: "conversation-context",
            decision: "allow",
            revision: 1,
            meaning: account.meaning,
          },
        },
      ],
    }),
  );
  const credentialOwner = new AbortController();
  const accounts = new AgentAccountStore(
    dataDir,
    {},
    {
      conversationContextAuthority: {
        async inspect() {
          return {
            accountId: account.accountId,
            principalId: account.principalId,
            credentialRevision: account.credentialRevision,
            sourceId: account.sourceId,
            sourceRevision: account.sourceRevision,
            nativePolicyRevision: account.nativePolicyRevision,
            meaning: structuredClone(account.meaning),
            summary: [
              "Read recent conversation metadata from the controlled original source.",
            ],
            signal: credentialOwner.signal,
            assertCurrent: () => credentialOwner.signal.throwIfAborted(),
          };
        },
      },
    },
  );
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([root]),
    new TabContextService(path.join(root, "context")),
  );
  const target = {
    approvalReceiptRef: "controlled-original-target",
    domainId: "source-domain",
    runtime,
    policyDigest,
    configurationDigest,
  };
  const checkpoint = {
    receiptId: "controlled-initial-checkpoint",
    binding: {
      account: structuredClone(account),
      successor: authorityIdentity(lifecycle),
      permissionCheckpointId: "controlled-permission-checkpoint",
      predecessor: null,
      target,
    },
    proof: { kind: "initialization", receiptRef: "controlled-adoption" },
  };
  // These producers exercise the source contract. They grant no production authority.
  const accountAuthorityCheckpointSource = {
    readAccountAuthorityCheckpoint: vi.fn(async (ref) =>
      ref === checkpoint.receiptId ? structuredClone(checkpoint) : undefined,
    ),
  };
  const approvedTargetSource = {
    assertCurrentApprovedTarget: () => {},
    readApprovedTargetReceipt: vi.fn(async (ref) =>
      ref === target.approvalReceiptRef
        ? {
            receiptId: ref,
            account: structuredClone(account),
            target: structuredClone(target),
          }
        : undefined,
    ),
  };
  const serviceAccountAuthority = {
    assertCurrent: vi.fn((grant, scope) =>
      accounts.assertConversationContextServiceGrant(grant, scope),
    ),
  };
  const options = {
    journal,
    store,
    serviceRuntime: lifecycle,
    serviceLaunchAuthority,
    settlementAuthority,
    accountAuthorityCheckpointSource,
    approvedTargetSource,
    serviceAccountAuthority,
  };
  const owner = new InstallationOwner(options);
  accounts.bindInstallationOwner(owner);
  const identity = lifecycle.identity();
  const input = {
    leaseId: `voice-${randomUUID()}`,
    execution: {
      executionId: randomUUID(),
      bootId: randomUUID(),
      pidNamespace: "pid:[1234]",
      owner: {
        kind: "service",
        serviceId: "voice-context",
        lifecycleInstanceId: identity.instanceId,
        lifecycleGeneration: identity.generation,
        taskId: randomUUID(),
        voiceRequestId: randomUUID(),
      },
    },
    provider: "codex",
    domainId: "source-domain",
    runtimeId: runtime.id,
    accountId: "explicit-account",
    sourceId: "explicit-source",
    policyDigest,
    configurationDigest,
    query: { method: "thread/list", cwd: await fs.realpath(root), limit: 10 },
  };
  let authorityReference;
  let accountGrant;
  if (arm) {
    let release, ready, failed;
    const lifetime = new Promise((resolve) => {
      release = resolve;
    });
    const granted = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    const originalChild = sessions.withAppServerContext(
      undefined,
      async (child) => {
        const grant = await accounts.authorizeConversationContext(
          account.accountId,
          child,
          owner,
          {
            query: input.query,
            execution: input.execution,
            checkpointRef: checkpoint.receiptId,
          },
        );
        let bound = false;
        try {
          child.bindConversationContext(accounts, grant);
          bound = true;
          ready({ grant, enter: AsyncLocalStorage.snapshot() });
          await lifetime;
        } finally {
          if (!bound) accounts.finishConversationContextGrant(grant, child);
        }
      },
    );
    void originalChild.catch(failed);
    children.push(async () => {
      release();
      try {
        await originalChild;
      } finally {
        await sessions.dispose();
      }
    });
    const { grant, enter } = await granted;
    accountGrant = grant;
    authorityReference = accountGrant.authorization;
    for (const method of ["acceptServiceQuery", "dispatchServiceQuery"]) {
      const original = owner[method].bind(owner);
      vi.spyOn(owner, method).mockImplementation((...args) =>
        enter(() => original(...args)),
      );
    }
  } else children.push(() => sessions.dispose());
  function launchReceipt(scope, ref = `launch-${randomUUID()}`) {
    receipts.set(ref, {
      receiptId: ref,
      outcome: "started",
      scope,
      processReceiptDigest: digest("original process fixture"),
      identityReceiptDigest: digest("original identity fixture"),
    });
    return ref;
  }
  function settlement(
    scope,
    ref = `settlement-${randomUUID()}`,
    outcome = "completed",
  ) {
    receipts.set(ref, {
      receiptId: ref,
      outcome,
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
      scope: {
        purpose: "execution",
        resourceId: scope.resourceId,
        revision: scope.revision,
        execution: scope.execution,
      },
    });
    return ref;
  }
  const restart = () =>
    new InstallationOwner({
      ...options,
      journal: new ReleaseJournal(journalRoot),
    });
  return {
    root,
    journal,
    store,
    owner,
    input,
    runtime,
    components,
    lifecycle,
    receipts,
    launchReceipt,
    settlement,
    restart,
    serviceLaunchAuthority,
    settlementAuthority,
    account,
    target,
    checkpoint,
    authorityReference,
    accountGrant,
    accountAuthorityCheckpointSource,
    approvedTargetSource,
    serviceAccountAuthority,
    ownerOptions: options,
    accounts,
    sessions,
    revoke: () =>
      accounts.invalidateConversationContext(
        account.accountId,
        new Error("The original controlled account grant was revoked."),
      ),
    expire: () => {
      selection = {
        web: binding,
        lifecycle: { ...binding, generation: "next-generation" },
      };
    },
  };
}

it("accepts one service intent and protects its complete installed closure in the real journal", async () => {
  const f = await fixture();
  const accepted = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  const state = await new ReleaseJournal(f.journal.root).read();
  expect(state.leases[f.input.leaseId]).toMatchObject({
    kind: "pending",
    components: f.runtime.components,
  });
  expect([...dependencyRoots(state)]).toEqual(
    expect.arrayContaining(f.runtime.components),
  );
  expect(Object.keys(state.bindings)).toEqual([]);
  expect(accepted.launchScope).toMatchObject({
    execution: f.input.execution,
    accountId: f.input.accountId,
    query: f.input.query,
  });
});

it("consumes a controlled original initialization checkpoint before arming account authority", async () => {
  const f = await fixture({ arm: false });
  const reference = await f.owner.armConversationContextAuthority(
    f.account,
    f.checkpoint.receiptId,
  );
  const state = await new ReleaseJournal(f.journal.root).read();
  expect(state.handoffs[`account-authority:${f.account.accountId}`]).toEqual({
    kind: "conversation-context-authority",
    status: "open",
    reference,
  });
  expect(state.consumedSettlements[f.checkpoint.receiptId]).toEqual({
    purpose: "account-authority-activation",
    activationId: reference.activationId,
    binding: reference.binding,
  });
  expect(() =>
    f.owner.assertConversationContextAuthority(reference, f.account),
  ).not.toThrow();
  expect(() =>
    f.owner.assertConversationContextAuthority(
      structuredClone(reference),
      f.account,
    ),
  ).toThrow();
  expect(() =>
    f.restart().assertConversationContextAuthority(reference, f.account),
  ).toThrow();
  expect(await f.owner.armConversationContextAuthority(f.account)).toBe(
    reference,
  );
  expect(
    f.accountAuthorityCheckpointSource.readAccountAuthorityCheckpoint,
  ).toHaveBeenCalledTimes(1);
});

it.each([
  "missing checkpoint producer",
  "missing target producer",
  "missing checkpoint",
  "foreign account",
  "foreign successor",
  "missing original adoption",
  "foreign target approval",
  "incomplete closure",
])(
  "refuses %s without arming or changing original service ownership",
  async (difference) => {
    const f = await fixture({ arm: false });
    if (difference === "missing checkpoint producer")
      f.owner.accountAuthorityCheckpointSource = undefined;
    if (difference === "missing target producer")
      f.owner.approvedTargetSource = undefined;
    if (difference === "foreign account")
      f.checkpoint.binding.account.accountId = "foreign-account";
    if (difference === "foreign successor")
      f.checkpoint.binding.successor.instanceId = randomUUID();
    if (difference === "missing original adoption")
      f.checkpoint.proof = { kind: "initialization" };
    if (difference === "foreign target approval")
      f.approvedTargetSource.readApprovedTargetReceipt.mockResolvedValue({
        receiptId: f.target.approvalReceiptRef,
        account: f.account,
        target: { ...f.target, domainId: "foreign-domain" },
      });
    if (difference === "incomplete closure")
      f.checkpoint.binding.target.runtime.components.pop();
    const before = await f.journal.read();
    await expect(
      f.owner.armConversationContextAuthority(
        f.account,
        difference === "missing checkpoint"
          ? undefined
          : f.checkpoint.receiptId,
      ),
    ).rejects.toThrow();
    const state = await new ReleaseJournal(f.journal.root).read();
    expect(state.revision).toBe(before.revision);
    expect(Object.keys(state.handoffs)).toEqual([]);
    expect(state.consumedSettlements[f.checkpoint.receiptId]).toBeUndefined();
    expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
    expect(state.leases[f.input.leaseId]).toBeUndefined();
  },
);

it("keeps an open activation fenced after reconstruction despite retained older allow/checkpoint data", async () => {
  const f = await fixture();
  const before = await f.journal.read();
  const restarted = f.restart();
  await expect(
    restarted.armConversationContextAuthority(
      f.account,
      f.checkpoint.receiptId,
    ),
  ).rejects.toThrow();
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.handoffs[`account-authority:${f.account.accountId}`]).toEqual(
    before.handoffs[`account-authority:${f.account.accountId}`],
  );
  await expect(
    restarted.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
  ).rejects.toThrow();
  expect((await f.journal.read()).leases[f.input.leaseId]).toBeUndefined();
});

it.each(["same target", "exact approved target"])(
  "consumes a controlled sealed predecessor for %s without another purpose decision",
  async (selection) => {
    const f = await fixture();
    const successor = new LifecycleRuntime({
      generation: "fixture-generation",
      manifestDigest: "a".repeat(64),
      readSelection: () => ({
        web: {
          generation: "fixture-generation",
          manifestDigest: "a".repeat(64),
        },
        lifecycle: {
          generation: "fixture-generation",
          manifestDigest: "a".repeat(64),
        },
      }),
      settle: async () => {},
    });
    await successor.openAdmission();
    if (selection === "exact approved target") {
      f.target.runtime = { ...f.runtime, id: "next-exact-runtime" };
      f.target.approvalReceiptRef = "controlled-next-target";
      await f.journal.withTransaction((state) => {
        registerCoexistenceApproval(state, {
          id: "controlled-next-writers",
          provider: "codex",
          runtimes: [f.runtime, f.target.runtime],
          configurationDigest: f.input.configurationDigest,
          accountPolicyDigest: f.input.policyDigest,
          resumePairs: [],
          evidenceDigest: digest("controlled future updater approval"),
        });
        admitDomainWriters(state, {
          domainId: f.input.domainId,
          approvalId: "controlled-next-writers",
        });
        setProviderDefault(state, {
          provider: "codex",
          domainId: f.input.domainId,
          runtimeId: f.target.runtime.id,
        });
      });
    }
    f.checkpoint.receiptId = "controlled-clean-transfer";
    f.checkpoint.proof = {
      kind: "clean-transfer",
      receiptRef: "controlled-original-writer-settlement",
    };
    f.checkpoint.binding.successor = authorityIdentity(successor);
    f.checkpoint.binding.predecessor = {
      activationId: f.authorityReference.activationId,
      ...f.authorityReference.binding.successor,
    };
    const next = new InstallationOwner({
      ...f.ownerOptions,
      serviceRuntime: successor,
    });
    await expect(
      next.armConversationContextAuthority(f.account, f.checkpoint.receiptId),
    ).rejects.toThrow("open");
    // Only controlled future S4/S7 producer data seals this predecessor. No production seal producer exists.
    await f.journal.withTransaction((state) => {
      state.handoffs[`account-authority:${f.account.accountId}`].status =
        "sealed";
    });
    const reference = await next.armConversationContextAuthority(
      f.account,
      f.checkpoint.receiptId,
    );
    expect(reference.binding.account).toEqual(
      f.authorityReference.binding.account,
    );
    expect(reference.binding.successor).toEqual(authorityIdentity(successor));
    expect(reference.binding.target).toEqual(f.target);
    expect(reference.activationId).not.toBe(f.authorityReference.activationId);
    expect(() =>
      next.assertConversationContextAuthority(f.authorityReference, f.account),
    ).toThrow();
    expect(await next.armConversationContextAuthority(f.account)).toBe(
      reference,
    );
    const state = await f.journal.read();
    expect(state.consumedSettlements[f.checkpoint.receiptId].activationId).toBe(
      reference.activationId,
    );
    expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
    expect(state.leases[f.input.leaseId]).toBeUndefined();
  },
);

it.each(["missing activation", "torn consumption"])(
  "invalidates private authority when original persisted state has %s",
  async (difference) => {
    const f = await fixture();
    await f.journal.withTransaction((state) => {
      if (difference === "missing activation")
        delete state.handoffs[`account-authority:${f.account.accountId}`];
      else
        state.consumedSettlements[f.checkpoint.receiptId].activationId =
          "foreign-activation";
    });
    await expect(
      f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
    ).rejects.toThrow("missing, torn");
    expect(() =>
      f.owner.assertConversationContextAuthority(
        f.authorityReference,
        f.account,
      ),
    ).toThrow();
    expect((await f.journal.read()).leases[f.input.leaseId]).toBeUndefined();
  },
);

it.each(["missing", "foreign activation", "changed binding"])(
  "refuses transfer from a sealed predecessor with %s original checkpoint consumption",
  async (difference) => {
    const f = await fixture();
    const successor = new LifecycleRuntime({
      generation: "fixture-generation",
      manifestDigest: "a".repeat(64),
      readSelection: () => ({
        web: {
          generation: "fixture-generation",
          manifestDigest: "a".repeat(64),
        },
        lifecycle: {
          generation: "fixture-generation",
          manifestDigest: "a".repeat(64),
        },
      }),
      settle: async () => {},
    });
    await successor.openAdmission();
    f.checkpoint.receiptId = "controlled-successor-checkpoint";
    f.checkpoint.proof = {
      kind: "clean-transfer",
      receiptRef: "controlled-original-writer-settlement",
    };
    f.checkpoint.binding.successor = authorityIdentity(successor);
    f.checkpoint.binding.predecessor = {
      activationId: f.authorityReference.activationId,
      ...f.authorityReference.binding.successor,
    };
    // Controlled future S4/S7 producer data seals the predecessor; its original consumption must still match.
    await f.journal.withTransaction((state) => {
      state.handoffs[`account-authority:${f.account.accountId}`].status =
        "sealed";
      const originalRef = f.authorityReference.checkpointReceiptRef;
      if (difference === "missing")
        delete state.consumedSettlements[originalRef];
      else if (difference === "foreign activation")
        state.consumedSettlements[originalRef].activationId =
          "foreign-activation";
      else
        state.consumedSettlements[
          originalRef
        ].binding.account.credentialRevision = "foreign-credential";
    });
    const before = await f.journal.read();
    const next = new InstallationOwner({
      ...f.ownerOptions,
      serviceRuntime: successor,
    });
    await expect(
      next.armConversationContextAuthority(f.account, f.checkpoint.receiptId),
    ).rejects.toThrow("predecessor checkpoint");
    const state = await new ReleaseJournal(f.journal.root).read();
    expect(state.revision).toBe(before.revision);
    expect(state.handoffs[`account-authority:${f.account.accountId}`]).toEqual(
      before.handoffs[`account-authority:${f.account.accountId}`],
    );
    expect(state.consumedSettlements[f.checkpoint.receiptId]).toBeUndefined();
    expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
    expect(state.leases[f.input.leaseId]).toBeUndefined();
  },
);

it.each(["before-commit", "after-commit"])(
  "does not issue authority after %s activation persistence failure",
  async (timing) => {
    const f = await fixture({ arm: false });
    const transaction = f.journal.withTransaction.bind(f.journal);
    const failure = new Error(`${timing} activation failure`);
    vi.spyOn(f.journal, "withTransaction").mockImplementationOnce(
      async (change) => {
        if (timing === "before-commit")
          return transaction(async (state) => {
            await change(state);
            throw failure;
          });
        await transaction(change);
        throw failure;
      },
    );
    await expect(
      f.owner.armConversationContextAuthority(
        f.account,
        f.checkpoint.receiptId,
      ),
    ).rejects.toBe(failure);
    await expect(
      f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
    ).rejects.toThrow();
    const state = await f.journal.read();
    expect(state.leases[f.input.leaseId]).toBeUndefined();
    expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
    expect(
      Boolean(state.handoffs[`account-authority:${f.account.accountId}`]),
    ).toBe(timing === "after-commit");
  },
);

it("refuses a revoked original grant before admission and preserves accepted ownership after revoke", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  const before = await f.journal.read();
  f.revoke();
  await expect(
    f.owner.dispatchServiceQuery({ scope, accountGrant: f.accountGrant }),
  ).rejects.toThrow("original controlled account grant");
  await expect(
    f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
  ).rejects.toThrow("original controlled account grant");
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.leases[scope.resourceId]).toEqual(
    before.leases[scope.resourceId],
  );
  expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
    before.domains[f.input.domainId].runtimeExecutionCounts,
  );
  const receiptRef = f.settlement(scope, undefined, "not-dispatched");
  await f.owner.completeServiceQuery({ scope, receiptRef });
  expect(
    await f.restart().reconcileServiceQuery({ scope, receiptRef }),
  ).toEqual({ status: "released", receiptRef });
});

it.each([
  "missing",
  "copied",
  "authorization flag",
  "async validator",
  "rejected async validator",
])("refuses a %s account grant before service effects", async (difference) => {
  const f = await fixture();
  const before = await f.journal.read();
  let accountGrant = f.accountGrant;
  if (difference === "missing") accountGrant = undefined;
  if (difference === "copied") accountGrant = { ...f.accountGrant };
  if (difference === "authorization flag")
    f.serviceAccountAuthority.assertCurrent.mockImplementation(() => true);
  if (difference === "async validator")
    f.serviceAccountAuthority.assertCurrent.mockImplementation(async () => {});
  if (difference === "rejected async validator")
    f.serviceAccountAuthority.assertCurrent.mockImplementation(() =>
      Promise.reject(new Error("Original rejected async grant validation.")),
    );
  const inspect = vi.spyOn(f.store, "has");
  const admission = f.owner.acceptServiceQuery(f.input, { accountGrant });
  if (difference === "rejected async validator")
    await expect(admission).rejects.toThrow("must be synchronous");
  else await expect(admission).rejects.toThrow();
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.leases[f.input.leaseId]).toBeUndefined();
  expect(inspect).not.toHaveBeenCalled();
});

it("retains the open activation when a changed account revision lacks a new original checkpoint producer", async () => {
  const f = await fixture();
  const before = await f.journal.read();
  await expect(
    f.owner.armConversationContextAuthority(
      { ...f.account, permissionRevision: 2 },
      f.checkpoint.receiptId,
    ),
  ).rejects.toThrow("stale");
  expect(() =>
    f.owner.assertConversationContextAuthority(f.authorityReference, f.account),
  ).toThrow();
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.handoffs[`account-authority:${f.account.accountId}`]).toEqual(
    before.handoffs[`account-authority:${f.account.accountId}`],
  );
  expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
});

it("rechecks the original account grant after dependency inspection before accepting effects", async () => {
  const f = await fixture();
  const before = await f.journal.read();
  const inspect = f.store.has.bind(f.store);
  vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
    f.revoke();
    return inspect(component);
  });
  await expect(
    f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
  ).rejects.toThrow("original controlled account grant");
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.leases[f.input.leaseId]).toBeUndefined();
  expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual({});
});

it("retains an accepted lease when its account target is no longer the selected runtime", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  await f.journal.withTransaction((state) => {
    const replacement = { ...f.runtime, id: "different-selected-runtime" };
    registerCoexistenceApproval(state, {
      id: "controlled-selection-change",
      provider: "codex",
      runtimes: [f.runtime, replacement],
      configurationDigest: f.input.configurationDigest,
      accountPolicyDigest: f.input.policyDigest,
      resumePairs: [],
      evidenceDigest: digest("controlled changed selection"),
    });
    admitDomainWriters(state, {
      domainId: f.input.domainId,
      approvalId: "controlled-selection-change",
    });
    setProviderDefault(state, {
      provider: "codex",
      domainId: f.input.domainId,
      runtimeId: replacement.id,
    });
  });
  const before = await f.journal.read();
  await expect(
    f.owner.dispatchServiceQuery({ scope, accountGrant: f.accountGrant }),
  ).rejects.toThrow("selected provider runtime");
  const state = await f.journal.read();
  expect(state.revision).toBe(before.revision);
  expect(state.leases[scope.resourceId]).toEqual(
    before.leases[scope.resourceId],
  );
  expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
    before.domains[f.input.domainId].runtimeExecutionCounts,
  );
  const receiptRef = f.settlement(scope, undefined, "not-dispatched");
  await f.owner.completeServiceQuery({ scope, receiptRef });
  expect(
    await f.restart().reconcileServiceQuery({ scope, receiptRef }),
  ).toEqual({ status: "released", receiptRef });
});

it.each([
  "missing-owner",
  "foreign-owner",
  "wrong-generation",
  "expired-generation",
  "closed-owner",
  "missing-runtime",
  "pre-abort",
  "missing-policy",
])(
  "refuses %s before dependency inspection or durable service intent",
  async (reason) => {
    const f = await fixture();
    const input = structuredClone(f.input);
    let signal;
    if (reason === "missing-owner") delete input.execution.owner;
    if (reason === "foreign-owner")
      input.execution.owner.lifecycleInstanceId = randomUUID();
    if (reason === "wrong-generation")
      input.execution.owner.lifecycleGeneration = "other";
    if (reason === "expired-generation") f.expire();
    if (reason === "closed-owner")
      await expect(f.lifecycle.fence()).rejects.toThrow("settlement authority");
    if (reason === "missing-runtime") f.owner.serviceRuntime = undefined;
    if (reason === "pre-abort")
      signal = AbortSignal.abort(new Error("original caller cancellation"));
    if (reason === "missing-policy") delete input.policyDigest;
    const before = (await f.journal.read()).revision;
    const inspection = vi.spyOn(f.store, "has");
    await expect(
      f.owner.acceptServiceQuery(input, {
        signal,
        accountGrant: f.accountGrant,
      }),
    ).rejects.toThrow();
    expect(inspection).not.toHaveBeenCalled();
    const state = await f.journal.read();
    expect(state.revision).toBe(before);
    expect(state.leases[input.leaseId]).toBeUndefined();
  },
);

it("rolls back acceptance when a transitive artifact is missing and never substitutes a shorter closure", async () => {
  const f = await fixture();
  const node = f.components.find((c) => c.id === "node");
  await fs.chmod(f.store.componentPath(node.digest), 0o700);
  await fs.rename(
    f.store.componentPath(node.digest),
    path.join(f.root, "held-node"),
  );
  await expect(
    f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
  ).rejects.toThrow("dependency");
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId]).toBeUndefined();
  expect(state.domains["source-domain"].runtimeExecutionCounts).toEqual({});
});

it("records dispatch before accepting only the original launch proof, then releases and reconciles exactly once", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  const launch = f.launchReceipt(scope);
  await expect(
    f.owner.recordServiceQueryLaunch({ scope, receiptRef: launch }),
  ).rejects.toThrow();
  await f.owner.dispatchServiceQuery({ accountGrant: f.accountGrant, scope });
  await f.owner.recordServiceQueryLaunch({ scope, receiptRef: launch });
  expect((await f.journal.read()).leases[scope.resourceId].kind).toBe("live");
  const receiptRef = f.settlement(scope);
  await f.owner.completeServiceQuery({ scope, receiptRef });
  const restarted = f.restart();
  expect(await restarted.reconcileServiceQuery({ scope, receiptRef })).toEqual({
    status: "released",
    receiptRef,
  });
  expect((await f.journal.read()).leases[scope.resourceId]).toBeUndefined();
  await expect(
    restarted.completeServiceQuery({ scope, receiptRef }),
  ).rejects.toThrow();
  for (const wrong of [
    { scope, receiptRef: "different-ref" },
    { scope: { ...scope, revision: scope.revision + 1 }, receiptRef },
    {
      scope: { ...scope, query: { ...scope.query, cwd: "/different" } },
      receiptRef,
    },
  ])
    await expect(restarted.reconcileServiceQuery(wrong)).rejects.toThrow();
});

it.each(["before admission", "during the second admission"])(
  "preserves accepted ownership when dispatch is cancelled %s",
  async (timing) => {
    const f = await fixture();
    const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
      accountGrant: f.accountGrant,
    });
    const before = await f.journal.read();
    const accepted = structuredClone(before.leases[scope.resourceId]);
    const counts = structuredClone(
      before.domains[f.input.domainId].runtimeExecutionCounts,
    );
    const caller = new AbortController();
    const reason = new Error(
      "Original cancellation during lifecycle selection.",
    );
    let resume, entered;
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    const deferred = new Promise((resolve) => {
      resume = resolve;
    });
    const admit = f.lifecycle.admit.bind(f.lifecycle);
    let calls = 0;
    const admission = vi
      .spyOn(f.lifecycle, "admit")
      .mockImplementation(async () => {
        if (++calls === 2) {
          entered();
          await deferred;
        }
        await admit();
      });
    const dispatch = vi.spyOn(providerState, "recordServiceQueryDispatch");
    try {
      if (timing === "before admission") caller.abort(reason);
      const pending = f.owner.dispatchServiceQuery({
        accountGrant: f.accountGrant,
        scope,
        signal: caller.signal,
      });
      if (timing === "during the second admission") {
        await waiting;
        caller.abort(reason);
        resume();
      }
      await expect(pending).rejects.toBe(reason);
      expect(admission).toHaveBeenCalledTimes(
        timing === "before admission" ? 0 : 2,
      );
      expect(dispatch).not.toHaveBeenCalled();
      const state = await new ReleaseJournal(f.journal.root).read();
      expect(state.revision).toBe(before.revision);
      expect(state.leases[scope.resourceId]).toEqual(accepted);
      expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
        counts,
      );
      expect([...dependencyRoots(state)]).toEqual(
        expect.arrayContaining(f.runtime.components),
      );
      expect(f.settlementAuthority.verifySettlement).not.toHaveBeenCalled();
      const receiptRef = f.settlement(scope, undefined, "not-dispatched");
      await f.owner.completeServiceQuery({ scope, receiptRef });
      expect((await f.journal.read()).leases[scope.resourceId]).toBeUndefined();
      expect(
        await f.restart().reconcileServiceQuery({ scope, receiptRef }),
      ).toEqual({ status: "released", receiptRef });
    } finally {
      admission.mockRestore();
      dispatch.mockRestore();
    }
  },
);

it("holds an interrupted original execution through caller cancellation, shutdown and delayed settlement", async () => {
  const f = await fixture();
  const caller = new AbortController();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
    signal: caller.signal,
  });
  await f.owner.dispatchServiceQuery({
    accountGrant: f.accountGrant,
    scope,
    signal: caller.signal,
  });
  caller.abort(new Error("Original caller stopped waiting."));
  f.expire();
  await expect(
    f.owner.dispatchServiceQuery({ accountGrant: f.accountGrant, scope }),
  ).rejects.toThrow();
  await expect(f.lifecycle.fence()).rejects.toThrow("settlement authority");
  await f.owner.quarantineServiceQuery({
    scope,
    reason: "Caller cancelled; original finish is unresolved.",
  });
  const receiptRef = f.settlement(scope);
  let release;
  const original =
    f.settlementAuthority.verifySettlement.getMockImplementation();
  f.settlementAuthority.verifySettlement.mockImplementation(async (request) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return original(request);
  });
  const completion = f.owner.completeServiceQuery({ scope, receiptRef });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect([
    ...dependencyRoots(await new ReleaseJournal(f.journal.root).read()),
  ]).toEqual(expect.arrayContaining(f.runtime.components));
  release();
  await completion;
  expect(
    await f.restart().reconcileServiceQuery({ scope, receiptRef }),
  ).toMatchObject({ status: "released" });
});

it("requires service admission and completion instead of the generic lease path", async () => {
  const f = await fixture();
  await expect(
    f.owner.acquireLease({
      id: f.input.leaseId,
      kind: "pending",
      components: f.runtime.components,
      runtime: f.runtime,
      consumer: { execution: f.input.execution },
    }),
  ).rejects.toThrow("service");
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  await f.owner.dispatchServiceQuery({ accountGrant: f.accountGrant, scope });
  await f.owner.recordServiceQueryLaunch({
    scope,
    receiptRef: f.launchReceipt(scope),
  });
  await expect(
    f.owner.releaseLease({
      leaseId: scope.resourceId,
      receiptRef: f.settlement(scope),
    }),
  ).rejects.toThrow("service");
  expect((await f.journal.read()).leases[scope.resourceId].kind).toBe("live");
});

it("cannot retarget a generic pending lease to a service owner during dependency inspection", async () => {
  const f = await fixture();
  const lease = {
    id: "ordinary-pending",
    kind: "pending",
    components: f.runtime.components,
    runtime: f.runtime,
    consumer: { type: "ordinary-fixture" },
  };
  let resume;
  const inspect = f.store.has.bind(f.store);
  vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    return inspect(component);
  });
  const pending = f.owner.acquireLease(lease);
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  lease.consumer.type = "service-query";
  lease.consumer.execution = f.input.execution;
  resume();
  const admitted = await pending;
  expect(admitted.consumer).toEqual({ type: "ordinary-fixture" });
  expect((await f.journal.read()).leases[lease.id].consumer).toEqual(
    admitted.consumer,
  );
});

it("keeps unknown dispatch and missing writer receipts protected across restart without reissuing work", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  await f.owner.dispatchServiceQuery({ accountGrant: f.accountGrant, scope });
  await f.owner.quarantineServiceQuery({
    scope,
    reason: "Pipe closed; requested kill is not settlement.",
  });
  const restarted = f.restart();
  await expect(
    restarted.completeServiceQuery({ scope, receiptRef: "missing-original" }),
  ).rejects.toThrow("no receipt");
  const state = await new ReleaseJournal(f.journal.root).read();
  expect(state.leases[scope.resourceId]).toBeDefined();
  expect([...dependencyRoots(state)]).toEqual(
    expect.arrayContaining(f.runtime.components),
  );
  expect(f.serviceLaunchAuthority.readLaunchReceipt).not.toHaveBeenCalled();
  expect(Object.keys(state.bindings)).toEqual([]);
});

it("freezes accepted selection before awaiting the lifecycle owner", async () => {
  const f = await fixture();
  const original = structuredClone(f.input);
  let resume;
  const admit = f.lifecycle.admit.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "admit").mockImplementationOnce(async () => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    await admit();
  });
  const accepted = f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  f.input.accountId = "substituted-account";
  f.input.execution.owner.taskId = randomUUID();
  resume();
  const { launchScope } = await accepted;
  expect(launchScope.accountId).toBe(original.accountId);
  expect(launchScope.execution).toEqual(original.execution);
});

it.each(["caller-abort", "owner-expiry"])(
  "rolls back admission after %s during dependency inspection",
  async (reason) => {
    const f = await fixture();
    const controller = new AbortController();
    const originalReason = new Error("Original caller stopped this request.");
    const inspect = f.store.has.bind(f.store);
    vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
      if (reason === "caller-abort") controller.abort(originalReason);
      else f.expire();
      return inspect(component);
    });
    const acceptance = f.owner.acceptServiceQuery(f.input, {
      accountGrant: f.accountGrant,
      signal: controller.signal,
    });
    if (reason === "caller-abort")
      await expect(acceptance).rejects.toBe(originalReason);
    else await expect(acceptance).rejects.toThrow("generation");
    expect((await f.journal.read()).leases[f.input.leaseId]).toBeUndefined();
  },
);

it("serializes installed dependency inspection and collection with service intent admission", async () => {
  const f = await fixture();
  let resume;
  const inspect = f.store.has.bind(f.store);
  vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    return inspect(component);
  });
  const acceptance = f.owner.acceptServiceQuery(f.input, {
    accountGrant: f.accountGrant,
  });
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  const collect = vi.spyOn(f.store, "collect");
  const collection = f.owner.collect();
  expect(collect).not.toHaveBeenCalled();
  resume();
  await acceptance;
  expect(await collection).toEqual([]);
  expect(collect).toHaveBeenCalledWith(expect.any(Set), expect.any(Object));
  expect((await f.journal.read()).leases[f.input.leaseId].kind).toBe("pending");
});

for (const boundary of [
  "accept",
  "dispatch",
  "launch",
  "quarantine",
  "settlement",
]) {
  it.each(["before-commit", "after-commit"])(
    `recovers original ${boundary} state after %s failure without replay`,
    async (timing) => {
      const f = await fixture();
      let scope;
      if (boundary !== "accept")
        ({ launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
          accountGrant: f.accountGrant,
        }));
      if (["launch", "quarantine", "settlement"].includes(boundary))
        await f.owner.dispatchServiceQuery({
          accountGrant: f.accountGrant,
          scope,
        });
      if (boundary === "settlement")
        await f.owner.recordServiceQueryLaunch({
          scope,
          receiptRef: f.launchReceipt(scope),
        });
      const before = await f.journal.read();
      const previousLease = JSON.parse(
        JSON.stringify(before.leases[f.input.leaseId] ?? null),
      );
      const previousCounts = JSON.parse(
        JSON.stringify(before.domains["source-domain"].runtimeExecutionCounts),
      );
      const transaction = f.journal.withTransaction.bind(f.journal);
      const failure = new Error(`${timing} fixture interruption`);
      vi.spyOn(f.journal, "withTransaction").mockImplementationOnce(
        async (change) => {
          if (timing === "before-commit")
            return transaction(async (state) => {
              await change(state);
              throw failure;
            });
          await transaction(change);
          throw failure;
        },
      );
      const receiptRef =
        boundary === "settlement" ? f.settlement(scope) : undefined;
      const perform = {
        accept: () =>
          f.owner.acceptServiceQuery(f.input, { accountGrant: f.accountGrant }),
        dispatch: () =>
          f.owner.dispatchServiceQuery({ accountGrant: f.accountGrant, scope }),
        launch: () =>
          f.owner.recordServiceQueryLaunch({
            scope,
            receiptRef: f.launchReceipt(scope),
          }),
        quarantine: () =>
          f.owner.quarantineServiceQuery({
            scope,
            reason: "Original outcome unknown.",
          }),
        settlement: () => f.owner.completeServiceQuery({ scope, receiptRef }),
      }[boundary];
      await expect(perform()).rejects.toBe(failure);
      const state = await new ReleaseJournal(f.journal.root).read();
      if (timing === "before-commit") {
        expect(state.leases[f.input.leaseId] ?? null).toEqual(previousLease);
        expect(state.domains["source-domain"].runtimeExecutionCounts).toEqual(
          previousCounts,
        );
        if (receiptRef)
          expect(state.consumedSettlements[receiptRef]).toBeUndefined();
      } else if (boundary === "settlement") {
        expect(state.leases[f.input.leaseId]).toBeUndefined();
        expect(
          await f.restart().reconcileServiceQuery({ scope, receiptRef }),
        ).toEqual({ status: "released", receiptRef });
      } else {
        expect(state.leases[f.input.leaseId].stage).toBe(
          {
            accept: "accepted",
            dispatch: "dispatched",
            launch: "live",
            quarantine: "quarantined",
          }[boundary],
        );
        expect([...dependencyRoots(state)]).toEqual(
          expect.arrayContaining(f.runtime.components),
        );
      }
      expect(Object.keys(state.bindings)).toEqual([]);
    },
  );
}
