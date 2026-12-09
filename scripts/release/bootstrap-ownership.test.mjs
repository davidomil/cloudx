import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
const source = vi.hoisted(() => ({
  grants: new WeakSet(),
  locks: new WeakSet(),
  receipt: null,
  wait: null,
  identity: null,
}));
vi.mock("./installation-lock.mjs", () => ({
  originalMutatorBinding(custody) {
    if (!source.locks.has(custody)) throw Error("Original live lock required");
    return {
      root: custody.root,
      identity: custody.identity,
      assertHeld: custody.assertHeld,
    };
  },
  async assertOriginalLockReceipt(receipt, { transfer, target }) {
    if (
      receipt !== source.receipt ||
      JSON.stringify(receipt.transfer) !== JSON.stringify(transfer) ||
      JSON.stringify(receipt.identity) !== JSON.stringify(target)
    )
      throw Error("Original lock receipt required");
    await source.wait;
  },
}));
vi.mock("./original-installer.mjs", () => ({
  async assertOriginalInstallerGrant(grant) {
    if (!source.grants.has(grant) || grant.used)
      throw Error("Original unused installer grant required");
    grant.used = true;
  },
  async assertOriginalInstallerCustody(grant) {
    if (!source.grants.has(grant) || !grant.used)
      throw Error("Original installer custody required");
  },
}));
vi.mock("./process-identity.mjs", async (original) => ({
  ...(await original()),
  processIdentity: async (pid) =>
    source.identity ? source.identity(pid) : null,
}));
import { InstallationOwner } from "./release-owner.mjs";
import { manifestDigest } from "./manifest.mjs";
const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
  const identity = {
    hostInstanceId: randomUUID(),
    pid: 1234,
    processIdentity: "11111111-1111-1111-1111-111111111111:12",
    pidNamespace: "pid:[321]",
  };
  const custody = {
    root: "/source/installation",
    identity,
    assertHeld: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
  };
  source.locks.add(custody);
  const grant = {
    allocationId: randomUUID(),
    root: custody.root,
    domains: ["native-original"],
  };
  source.grants.add(grant);
  const roles = ["web", "lifecycle", "broker", "host", "bootstrap", "node"];
  const manifest = {
    schema: 1,
    release: "source",
    platform: `${process.platform}-${process.arch}`,
    components: [
      {
        id: "runtime",
        version: "1",
        digest,
        size: 64,
        installedBytes: roles.length,
        inodes: 10,
        source: {
          url: "https://example.invalid/runtime",
          provenance: "source fixture",
        },
        dependencies: [],
        files: roles.map((role) => ({
          path: `${role}.mjs`,
          digest,
          size: 1,
          mode: 0o555,
        })),
      },
    ],
    entrypoints: Object.fromEntries(
      roles.map((role) => [
        role,
        { componentId: "runtime", path: `${role}.mjs` },
      ]),
    ),
    contracts: { lifecycle: 1, broker: 1, state: "source-v1" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 0,
      headroomInodes: 0,
    },
    checks: [],
  };
  const operation = {
    id: "source-update",
    attempt: randomUUID(),
    expectedGeneration: 0,
    manifest,
    manifestDigest: manifestDigest(manifest),
    stage: "ready",
    previous: null,
  };
  const state = {
    revision: 0,
    active: null,
    operations: { [operation.id]: operation },
    handoffs: {},
    leases: {},
    consumedSettlements: {},
  };
  let queue = Promise.resolve();
  const journal = {
    root: custody.root,
    read: async () => structuredClone(state),
    withTransaction(change) {
      const task = queue.then(async () => {
        const copy = structuredClone(state);
        const result = await change(copy);
        Object.assign(state, copy);
        return result;
      });
      queue = task.catch(() => {});
      return task;
    },
    async delegateOriginalMutator(next, change) {
      return this.withTransaction(change);
    },
  };
  const store = {
    componentPath: (value) => `/source/artifacts/${value.slice(7)}`,
    verify: vi.fn(async () => {}),
  };
  const owner = new InstallationOwner({ journal, store, bootstrapConfigurationFile: "/source/private-host.json" });
  owner.bindBootstrapCustody(custody);
  const selected = {
    generation: 1,
    manifestDigest: operation.manifestDigest,
    components: [digest],
    runtimes: Object.fromEntries(
      roles.slice(0, 4).map((role) => [
        role,
        {
          generation: 1,
          manifestDigest: operation.manifestDigest,
          componentDigest: digest,
        },
      ]),
    ),
    contracts: manifest.contracts,
    operationId: operation.id,
  };
  const input = {
    operationId: operation.id,
    attempt: operation.attempt,
    transferId: randomUUID(),
    previous: null,
    selected,
    bootstrap: {
      generation: 1,
      manifestDigest: operation.manifestDigest,
      components: [digest],
      execution: {
        executionId: randomUUID(),
        bootId: identity.processIdentity.split(":")[0],
        pidNamespace: identity.pidNamespace,
        owner: {
          kind: "installation",
          hostInstanceId: identity.hostInstanceId,
          operationId: operation.id,
          attemptId: operation.attempt,
        },
      },
    },
    installerGrant: grant,
    deadlineMs: 1000,
  };
  return { state, journal, store, owner, custody, grant, input, identity };
}
beforeEach(() => {
  source.receipt = null;
  source.wait = null;
  source.identity = null;
});
it("initial installer custody creates the sole-mutator anchor before preparation or transfer effects", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  expect(f.state.handoffs["original-bootstrap"]).toMatchObject({
    stage: "installer-custody",
    installer: { allocationId: f.grant.allocationId },
    mutator: { epoch: 0, identity: f.identity },
  });
  const ref = await f.owner.reserveBootstrapTransfer(f.input);
  expect(f.state.active).toBeNull();
  expect(f.state.handoffs["original-bootstrap"]).toMatchObject({
    ...ref,
    stage: "reserved",
    bootstrap: {
      command: f.store.componentPath(digest) + "/node.mjs",
      entry: f.store.componentPath(digest) + "/bootstrap.mjs",
      configurationFile: "/source/private-host.json",
      args: [f.store.componentPath(digest) + "/bootstrap.mjs", "/source/private-host.json"],
    },
  });
  expect(f.state.leases[`bootstrap:${ref.transferId}`].components).toEqual([
    digest,
  ]);
  expect(f.store.verify).toHaveBeenCalledOnce();
});

it("derives first selection and execution from the actual installer and ready approved operation", async () => {
  const context = fixture();
  await context.owner.initializeBootstrapInstaller(context.grant);
  const reference = await context.owner.reserveFirstBootstrap({ operationId: context.input.operationId, expectedGeneration: 0 });
  const row = context.state.handoffs["original-bootstrap"];
  expect(reference).toEqual({ operationId: context.input.operationId, attempt: context.input.attempt, transferId: expect.any(String) });
  expect(row.selected).toEqual(context.input.selected);
  expect(row.bootstrap.execution.owner).toEqual(context.input.bootstrap.execution.owner);
  expect(row.bootstrap.execution.bootId).toBe(context.identity.processIdentity.split(":")[0]);
  expect(row.bootstrap.execution.pidNamespace).toBe(context.identity.pidNamespace);
  expect(row.bootstrap.execution.executionId).not.toBe(context.input.bootstrap.execution.executionId);
  expect(row.bootstrap.configurationFile).toBe("/source/private-host.json");
  expect(context.state.active).toBeNull();
  expect(context.state.leases[`bootstrap:${reference.transferId}`].components).toEqual([digest]);
});

it.each([
  { operationId: "source-update", expectedGeneration: 1 },
  { operationId: "source-update", expectedGeneration: 0, selected: {} },
  { operationId: "source-update", expectedGeneration: 0, installerGrant: {} },
  { operationId: "source-update", expectedGeneration: 0, bootstrap: { command: "/caller/node" } },
])("refuses caller-supplied first-startup authority %j", async (request) => {
  const context = fixture();
  await context.owner.initializeBootstrapInstaller(context.grant);
  const before = structuredClone(context.state);
  await expect(context.owner.reserveFirstBootstrap(request)).rejects.toThrow(/only its original operation ID/);
  expect(context.state).toEqual(before);
  expect(context.store.verify).not.toHaveBeenCalled();
});

it("consumes original first-startup reservation only once under competing initialization requests", async () => {
  const context = fixture();
  await context.owner.initializeBootstrapInstaller(context.grant);
  const request = { operationId: context.input.operationId, expectedGeneration: 0 };
  const results = await Promise.allSettled([
    context.owner.reserveFirstBootstrap(request), context.owner.reserveFirstBootstrap(request),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(Object.keys(context.state.leases).filter((id) => id.startsWith("bootstrap:"))).toHaveLength(1);
  expect(context.state.active).toBeNull();
});

it("does not infer first-startup authority from an empty selection without the initialized original grant", async () => {
  const context = fixture();
  await expect(context.owner.reserveFirstBootstrap({ operationId: context.input.operationId, expectedGeneration: 0 })).rejects.toThrow(/live original installer/);
  expect(context.state.handoffs).toEqual({});
  expect(context.state.leases).toEqual({});
});
it("an empty selection and a serialized fresh flag do not replace original installer custody", async () => {
  const f = fixture();
  await expect(
    f.owner.reserveBootstrapTransfer({
      ...f.input,
      installerGrant: { ...f.grant },
      fresh: true,
    }),
  ).rejects.toThrow(/original initialized installer/);
  await expect(
    f.owner.initializeBootstrapInstaller({ ...f.grant }),
  ).rejects.toThrow(/Original unused/);
  expect(f.state.handoffs).toEqual({});
});
it("reserves once and rejects concurrent or replayed transfers without releasing old or helper roots", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  const results = await Promise.allSettled([
    f.owner.reserveBootstrapTransfer(f.input),
    f.owner.reserveBootstrapTransfer(f.input),
  ]);
  expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((row) => row.status === "rejected")).toHaveLength(1);
  expect(f.state.leases[`bootstrap:${f.input.transferId}`].components).toEqual([
    digest,
  ]);
  await expect(
    f.owner.promote({
      operationId: f.input.operationId,
      expectedGeneration: 0,
    }),
  ).rejects.toThrow(/original bootstrap/);
});
it.each(["attempt", "selected", "closure"])(
  "rejects drifting %s before reserving an original transition",
  async (field) => {
    const f = fixture();
    await f.owner.initializeBootstrapInstaller(f.grant);
    if (field === "attempt") f.input.attempt = randomUUID();
    if (field === "selected") f.input.selected.runtimes.lifecycle.generation++;
    if (field === "closure") f.input.bootstrap.components = [];
    await expect(f.owner.reserveBootstrapTransfer(f.input)).rejects.toThrow();
    expect(f.state.leases).toEqual({});
    expect(f.state.active).toBeNull();
  },
);
it("rechecks the original operation after immutable artifact verification awaits", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  f.store.verify.mockImplementationOnce(async () => {
    f.state.operations[f.input.operationId].attempt = randomUUID();
  });
  await expect(f.owner.reserveBootstrapTransfer(f.input)).rejects.toThrow(
    /changed during/,
  );
  expect(f.state.active).toBeNull();
  expect(f.state.leases).toEqual({});
});
it("a shared lock descriptor or copied ACK does not authorize sole-mutator delegation", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  const ref = await f.owner.reserveBootstrapTransfer(f.input);
  const expectedMutator = f.state.handoffs["original-bootstrap"].mutator;
  const nextMutator = {
    epoch: 1,
    transferId: ref.transferId,
    identity: { ...f.identity, hostInstanceId: randomUUID(), pid: 2345 },
  };
  source.receipt = { transfer: ref, identity: nextMutator.identity };
  await expect(
    f.owner.delegateBootstrapMutator(ref, {
      expectedMutator,
      nextMutator,
      lockReceipt: { ...source.receipt },
    }),
  ).rejects.toThrow(/Original lock receipt/);
  expect(f.state.handoffs["original-bootstrap"].mutator).toEqual(
    expectedMutator,
  );
  await f.owner.delegateBootstrapMutator(ref, {
    expectedMutator,
    nextMutator,
    lockReceipt: source.receipt,
  });
  expect(f.state.handoffs["original-bootstrap"].stage).toBe("helper-custody");
  expect(f.state.active).toBeNull();
});
it("commits reserved selection only under the actual helper custody, before domain ownership", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  const ref = await f.owner.reserveBootstrapTransfer(f.input);
  await expect(
    f.owner.commitBootstrapSelection(ref, { helperIdentity: f.identity }),
  ).rejects.toThrow(/Original helper/);
  const row = f.state.handoffs["original-bootstrap"];
  row.stage = "helper-custody";
  expect(
    await f.owner.commitBootstrapSelection(ref, { helperIdentity: f.identity }),
  ).toEqual(f.input.selected);
  expect(f.state.handoffs["original-bootstrap"].stage).toBe(
    "selection-committed",
  );
  expect(f.state.handoffs["original-bootstrap"].ownership).toBeNull();
  await expect(
    f.owner.commitBootstrapOwnership(ref, { helperIdentity: f.identity }),
  ).rejects.toThrow(/original role custody/);
  expect(f.state.leases[`bootstrap:${ref.transferId}`]).toBeDefined();
});

it("binds writer settlement to the original installation execution outside the journal write transaction", async () => {
  const f = fixture();
  const oldManifest = structuredClone(
    f.state.operations[f.input.operationId].manifest,
  );
  oldManifest.release = "previous";
  oldManifest.components[0].digest = `sha256:${"b".repeat(64)}`;
  const oldDigest = manifestDigest(oldManifest);
  const previous = {
    generation: 1,
    manifestDigest: oldDigest,
    componentDigest: oldManifest.components[0].digest,
  };
  const originalOwner = {
    pid: 4567,
    identity: f.identity.processIdentity,
    execution: f.input.bootstrap.execution,
  };
  f.state.active = {
    ...structuredClone(f.input.selected),
    generation: 1,
    operationId: "previous",
    runtimes: { lifecycle: previous },
  };
  f.state.operations.previous = {
    id: "previous",
    stage: "active",
    manifest: oldManifest,
    manifestDigest: oldDigest,
    observation: { runtimes: { lifecycle: { owner: originalOwner } } },
  };
  const verify = vi.fn(async ({ scope }) => ({
    receiptId: "original-writer-settlement",
    scope,
    outcome: "tree-fenced",
    admissionClosed: true,
    effectsSettled: true,
    writerLeaseReleased: true,
  }));
  const owner = new InstallationOwner({
    journal: f.journal,
    store: f.store,
    settlementAuthority: { verifySettlement: verify },
  });
  const receipt = await owner.recordHandoff({
    operationId: f.input.operationId,
    role: "lifecycle",
    owner: originalOwner,
    receiptRef: "original-writer-settlement",
  });
  expect(verify).toHaveBeenCalledWith({
    receiptRef: "original-writer-settlement",
    scope: {
      purpose: "writer-handoff",
      resourceId: "lifecycle:1",
      revision: 1,
      execution: originalOwner.execution,
    },
  });
  expect(
    f.state.consumedSettlements[receipt.settlementReceiptId],
  ).toBeDefined();
  expect(f.state.handoffs[receipt.id].from).toEqual(previous);
  await expect(
    owner.recordHandoff({
      operationId: f.input.operationId,
      role: "lifecycle",
      owner: originalOwner,
      receiptRef: "original-writer-settlement",
    }),
  ).rejects.toThrow(/consumed/);
});

it("rejects original writer observation drift across the external settlement wait and retains roots", async () => {
  const f = fixture();
  const oldManifest = structuredClone(
    f.state.operations[f.input.operationId].manifest,
  );
  oldManifest.release = "previous";
  oldManifest.components[0].digest = `sha256:${"b".repeat(64)}`;
  const oldDigest = manifestDigest(oldManifest);
  const previous = {
    generation: 1,
    manifestDigest: oldDigest,
    componentDigest: oldManifest.components[0].digest,
  };
  const originalOwner = {
    pid: 4567,
    identity: f.identity.processIdentity,
    execution: f.input.bootstrap.execution,
  };
  f.state.active = {
    ...structuredClone(f.input.selected),
    generation: 1,
    operationId: "previous",
    runtimes: { lifecycle: previous },
  };
  f.state.operations.previous = {
    id: "previous",
    stage: "active",
    manifest: oldManifest,
    manifestDigest: oldDigest,
    observation: { runtimes: { lifecycle: { owner: originalOwner } } },
  };
  f.state.leases.original = { components: [previous.componentDigest] };
  const owner = new InstallationOwner({
    journal: f.journal,
    store: f.store,
    settlementAuthority: {
      async verifySettlement({ scope }) {
        f.state.operations.previous.observation.runtimes.lifecycle.owner.pid++;
        return {
          receiptId: "original-writer-settlement",
          scope,
          outcome: "tree-fenced",
          admissionClosed: true,
          effectsSettled: true,
          writerLeaseReleased: true,
        };
      },
    },
  });
  await expect(
    owner.recordHandoff({
      operationId: f.input.operationId,
      role: "lifecycle",
      owner: originalOwner,
      receiptRef: "original-writer-settlement",
    }),
  ).rejects.toThrow(/changed while awaiting/);
  expect(f.state.handoffs).toEqual({});
  expect(f.state.consumedSettlements).toEqual({});
  expect(f.state.leases.original.components).toEqual([
    previous.componentDigest,
  ]);
});

it("captures the exact successor before original lock receipt verification awaits", async () => {
  const f = fixture();
  await f.owner.initializeBootstrapInstaller(f.grant);
  const ref = await f.owner.reserveBootstrapTransfer(f.input);
  const expectedMutator = structuredClone(
    f.state.handoffs["original-bootstrap"].mutator,
  );
  const nextMutator = {
    epoch: 1,
    transferId: ref.transferId,
    identity: {
      ...f.identity,
      hostInstanceId: "acknowledged-helper",
      pid: 2345,
    },
  };
  source.receipt = {
    transfer: structuredClone(ref),
    identity: structuredClone(nextMutator.identity),
  };
  let release;
  source.wait = new Promise((resolve) => {
    release = resolve;
  });
  const pending = f.owner.delegateBootstrapMutator(ref, {
    expectedMutator,
    nextMutator,
    lockReceipt: source.receipt,
  });
  nextMutator.identity.hostInstanceId = "unacknowledged-foreign";
  ref.operationId = "foreign-operation";
  release();
  await pending;
  expect(
    f.state.handoffs["original-bootstrap"].mutator.identity.hostInstanceId,
  ).toBe("acknowledged-helper");
});
it("captures the original writer identity before the process exit check awaits", async () => {
  const f = fixture();
  const oldManifest = structuredClone(
    f.state.operations[f.input.operationId].manifest,
  );
  oldManifest.release = "previous";
  oldManifest.components[0].digest = `sha256:${"b".repeat(64)}`;
  const oldDigest = manifestDigest(oldManifest);
  const previous = {
    generation: 1,
    manifestDigest: oldDigest,
    componentDigest: oldManifest.components[0].digest,
  };
  const originalOwner = {
    pid: 4567,
    identity: f.identity.processIdentity,
    execution: structuredClone(f.input.bootstrap.execution),
  };
  f.state.active = {
    ...structuredClone(f.input.selected),
    generation: 1,
    operationId: "previous",
    runtimes: { lifecycle: previous },
  };
  f.state.operations.previous = {
    id: "previous",
    stage: "active",
    manifest: oldManifest,
    manifestDigest: oldDigest,
    observation: {
      runtimes: { lifecycle: { owner: structuredClone(originalOwner) } },
    },
  };
  let release;
  const identity = originalOwner.identity;
  source.identity = vi.fn(
    () =>
      new Promise((resolve) => {
        release = () => resolve(identity);
      }),
  );
  const settlement = vi.fn();
  const owner = new InstallationOwner({
    journal: f.journal,
    store: f.store,
    settlementAuthority: { verifySettlement: settlement },
  });
  const pending = owner.recordHandoff({
    operationId: f.input.operationId,
    role: "lifecycle",
    owner: originalOwner,
    receiptRef: "original",
  });
  await vi.waitFor(() => expect(source.identity).toHaveBeenCalledOnce());
  originalOwner.identity = "22222222-2222-2222-2222-222222222222:45";
  release();
  await expect(pending).rejects.toThrow(/has not exited/);
  expect(settlement).not.toHaveBeenCalled();
  expect(f.state.handoffs).toEqual({});
});
