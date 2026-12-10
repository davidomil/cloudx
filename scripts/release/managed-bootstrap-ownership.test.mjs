import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ current: null, locks: new WeakSet(), proofs: new WeakMap() }));
vi.mock("./installation-lock.mjs", () => ({
  originalMutatorBinding(custody) {
    if (!model.locks.has(custody)) throw Error("Original lock required.");
    return { root: custody.root, identity: custody.identity, assertHeld: custody.assertHeld };
  },
}));
vi.mock("./managed-installation-host.mjs", () => ({
  ManagedInstallationHost: class {
    assertOwner(custody, journal) {
      if (custody !== model.current.custody || journal !== model.current.journal) throw Error("Foreign managed owner.");
    }
    observePrepared = vi.fn(async () => {
      const proof = Object.freeze({});
      model.proofs.set(proof, canonicalJson(model.current.state));
      await model.current.duringPreparation?.();
      return proof;
    });
    assertPreparedObservation = vi.fn((state, proof) => {
      if (model.proofs.get(proof) !== canonicalJson(state) || !model.current.parentAlive)
        throw Error("Original managed preparation changed.");
    });
    observe = vi.fn(async () => {
      if (!model.current.activeService) throw Error("Final active MainPID required.");
      return structuredClone(model.current.hostObservation);
    });
    assertObservation = vi.fn();
    observeCheckpoint = vi.fn(async (observation, launches) => {
      if (launches !== model.current.launches) throw Error("Original launch registry required.");
      const proof = Object.freeze({});
      model.proofs.set(proof, canonicalJson(model.current.state));
      await model.current.duringCheckpoint?.();
      return proof;
    });
    assertCheckpoint = vi.fn((state, observation, proof) => {
      if (model.proofs.get(proof) !== canonicalJson(state) || model.current.checkpointFailure)
        throw model.current.checkpointFailure ?? Error("Original checkpoint changed.");
      return { installationId: model.current.reference.transferId, seal: null,
        localTrees: ["broker", "lifecycle", "web"].map(role => ({ controlGroup: `/${role}.scope`, device: "1", inode: "2" })) };
    });
  },
}));
vi.mock("./role-launches.mjs", () => ({
  OriginalRoleLaunches: class {
    constructor(journal) { this.journal = journal; this.hostInstanceId = "original-child"; }
    bindCredentialMutationOwner() {}
    observeForOwnership = vi.fn(async reference => {
      await model.current.duringRole?.(reference.role);
      return structuredClone(model.current.roleObservations[reference.role]);
    });
    commitCustody = vi.fn((state, reference, observation) => {
      state.handoffs[`role:${reference.role}`] = observation;
    });
  },
}));
import { InstallationOwner } from "./release-owner.mjs";
import { ManagedInstallationHost } from "./managed-installation-host.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { canonicalJson } from "./manifest.mjs";

const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

function fixture() {
  const identity = { hostInstanceId: "original-child", pid: 701,
    processIdentity: "11111111-1111-1111-1111-111111111111:12", pidNamespace: "pid:[321]" };
  const reference = { operationId: "managed-first", attempt: "original-attempt", transferId: "original-transfer" };
  const component = `sha256:${"a".repeat(64)}`;
  const selected = { operationId: reference.operationId, generation: 1,
    manifestDigest: `sha256:${"b".repeat(64)}`, components: [component],
    runtimes: Object.fromEntries(["web", "lifecycle", "broker", "host"].map(role => [role, {
      generation: 1, manifestDigest: `sha256:${"b".repeat(64)}`, componentDigest: component,
      ...(role !== "host" ? { launchRef: { role } } : {}),
    }])) };
  const state = { active: selected, operations: { [reference.operationId]: { stage: "committed", attempt: reference.attempt } },
    handoffs: { "original-bootstrap": { kind: "original-bootstrap", schema: 1, ...reference,
      stage: "selection-committed", previous: null, mutator: { identity: structuredClone(identity) }, selected: structuredClone(selected),
      bootstrap: { topology: "managed-service-child", components: [component] },
    } },
    leases: { [`bootstrap:${reference.transferId}`]: { kind: "pending", components: [component], consumer: reference } },
  };
  const journal = { root: "/source/managed-installation", read: async () => structuredClone(state),
    withTransaction: vi.fn(async change => {
      await context.beforeTransaction?.();
      const next = structuredClone(state);
      const result = await change(next);
      Object.assign(state, next);
      return result;
    }) };
  const custody = { root: journal.root, identity, assertHeld: vi.fn(), assertCurrent: vi.fn(async () => {}) };
  model.locks.add(custody);
  const owner = new InstallationOwner({ journal, store: {} });
  owner.bindBootstrapCustody(custody);
  const launches = new OriginalRoleLaunches(journal);
  owner.bindRoleLaunches(launches);
  const host = new ManagedInstallationHost();
  const context = { state, journal, custody, owner, launches, host, reference, identity,
    parentAlive: true, activeService: false,
    roleObservations: Object.fromEntries(["web", "lifecycle", "broker"].map(role => [role, {
      ...selected.runtimes[role], hostInstanceId: identity.hostInstanceId,
    }])),
    hostObservation: { ...selected.runtimes.host, components: [component], owner: { execution: { executionId: "managed-host" } } },
    commit: () => owner.commitManagedBootstrapOwnership(reference, { helperIdentity: identity }),
    complete: () => owner.completeManagedBootstrapTransfer(reference, { newHostIdentity: identity }),
  };
  model.current = context;
  return context;
}

beforeEach(() => { model.current = null; });

it("commits prepared managed role custody without claiming an active host or completing startup", async () => {
  const context = fixture();
  context.owner.bindManagedInstallationHost(context.host);
  const ownership = await context.commit();
  expect(Object.keys(ownership.roles).sort()).toEqual(["broker", "lifecycle", "web"]);
  expect(context.host.observe).not.toHaveBeenCalled();
  expect(context.host.observePrepared).toHaveBeenCalledTimes(2);
  expect(context.host.assertPreparedObservation).toHaveBeenCalledOnce();
  expect(context.launches.commitCustody).toHaveBeenCalledTimes(3);
  expect(context.state.handoffs["original-bootstrap"].stage).toBe("ownership-committed");
  expect(context.state.operations[context.reference.operationId].stage).toBe("committed");
  expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeDefined();
});

it.each(["plain facts", "foreign owner", "already bound"])("refuses %s as managed installation authority", condition => {
  const context = fixture();
  if (condition === "foreign owner") context.custody = { ...context.custody };
  if (condition === "already bound") context.owner.bindManagedInstallationHost(context.host);
  expect(() => context.owner.bindManagedInstallationHost(condition === "plain facts" ? { ready: true } : context.host))
    .toThrow(/managed|Foreign/);
});

it.each(["unbound", "ordinary topology", "foreign helper", "not selected"])(
  "refuses %s before prepared ownership writes", async condition => {
    const context = fixture();
    if (condition !== "unbound") context.owner.bindManagedInstallationHost(context.host);
    const transfer = context.state.handoffs["original-bootstrap"];
    if (condition === "ordinary topology") transfer.bootstrap.topology = "original-host-child";
    if (condition === "foreign helper") transfer.mutator.identity.hostInstanceId = "foreign";
    if (condition === "not selected") transfer.stage = "helper-custody";
    const before = structuredClone(context.state);
    await expect(context.commit()).rejects.toThrow(/managed|helper/);
    expect(context.state).toEqual(before);
    expect(context.launches.commitCustody).not.toHaveBeenCalled();
  },
);

it.each(["parent retired", "changed transfer", "changed selection", "changed role", "foreign proof"])(
  "retains pending roots when %s invalidates preparation", async condition => {
    const context = fixture();
    context.owner.bindManagedInstallationHost(context.host);
    if (condition === "parent retired") context.beforeTransaction = () => { context.parentAlive = false; };
    if (condition === "changed transfer") context.beforeTransaction = () => { context.state.handoffs["original-bootstrap"].mutator.epoch = 2; };
    if (condition === "changed selection") context.beforeTransaction = () => { context.state.active.generation++; };
    if (condition === "changed role") context.duringRole = role => { context.roleObservations[role].componentDigest = `sha256:${"c".repeat(64)}`; };
    if (condition === "foreign proof") context.host.observePrepared.mockResolvedValue(Object.freeze({}));
    await expect(context.commit()).rejects.toThrow(/changed|custody|preparation/);
    expect(context.state.handoffs["original-bootstrap"].stage).toBe("selection-committed");
    expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeDefined();
    expect(context.launches.commitCustody).not.toHaveBeenCalled();
  },
);

it("refuses managed completion until the actual final active host is observed", async () => {
  const context = fixture();
  context.owner.bindManagedInstallationHost(context.host);
  await context.commit();
  context.state.operations[context.reference.operationId].stage = "active";
  const before = structuredClone(context.state);
  await expect(context.complete()).rejects.toThrow(/Final active MainPID/);
  expect(context.state).toEqual(before);
  expect(context.host.assertObservation).not.toHaveBeenCalled();
});

it("records the genuine final host and converts only its pending roots after active observation", async () => {
  const context = fixture();
  context.owner.bindManagedInstallationHost(context.host);
  await context.commit();
  context.parentAlive = false;
  context.activeService = true;
  context.state.operations[context.reference.operationId].stage = "active";
  const completed = await context.complete();
  expect(completed.stage).toBe("complete");
  expect(completed.ownership.roles.host).toEqual(context.hostObservation);
  expect(context.host.assertObservation).toHaveBeenCalledOnce();
  expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeUndefined();
  expect(context.state.leases[`installation-host:${context.identity.hostInstanceId}`].execution)
    .toEqual(context.hostObservation.owner.execution);
  expect(context.state.handoffs["managed-host"]).toEqual(expect.objectContaining({
    installationId: context.reference.transferId, seal: null,
  }));
  expect(context.host.observeCheckpoint).toHaveBeenCalledWith(expect.any(Object), context.launches);
  expect(context.host.assertCheckpoint).toHaveBeenCalledOnce();
});

it.each(["occupied checkpoint", "changed checkpoint proof", "failed checkpoint assertion"])(
  "retains pending startup and unknown roots after %s", async condition => {
    const context = fixture();
    context.owner.bindManagedInstallationHost(context.host);
    await context.commit();
    context.activeService = true;
    context.parentAlive = false;
    context.state.operations[context.reference.operationId].stage = "active";
    context.state.leases["remote:unknown"] = { kind: "unknown", components: ["keep"] };
    if (condition === "occupied checkpoint") context.state.handoffs["managed-host"] = { evidence: "keep" };
    if (condition === "changed checkpoint proof") context.beforeTransaction = () => {
      context.state.leases["remote:unknown"].evidence = "late observation";
    };
    if (condition === "failed checkpoint assertion") context.checkpointFailure = Error("Checkpoint write refused.");
    const before = structuredClone(context.state);
    if (condition === "changed checkpoint proof") before.leases["remote:unknown"].evidence = "late observation";
    await expect(context.complete()).rejects.toThrow();
    expect(context.state).toEqual(before);
    expect(context.state.handoffs["original-bootstrap"].stage).toBe("ownership-committed");
    expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeDefined();
    expect(context.state.leases[`installation-host:${context.identity.hostInstanceId}`]).toBeUndefined();
  },
);

async function durableFixture() {
  const context = fixture();
  context.owner.bindManagedInstallationHost(context.host);
  await context.commit();
  context.state.operations[context.reference.operationId].stage = "active";
  context.state.operations[context.reference.operationId].manifestDigest = context.state.active.manifestDigest;
  context.state.operations[context.reference.operationId].manifest = { components: [] };
  context.state.handoffs["original-bootstrap"].mutator.epoch = 0;
  context.state.leases["unknown:remote"] = { kind: "unknown", components: [], consumer: { hold: true } };
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-live-checkpoint-"));
  directories.push(root);
  const journal = new ReleaseJournal(root);
  const custody = { ...context.custody, root };
  model.locks.add(custody);
  journal.bindOriginalMutator(custody, { epoch: 0 });
  await journal.withTransaction(state => {
    state.active = structuredClone(context.state.active);
    for (const collection of ["operations", "handoffs", "leases"])
      for (const [key, value] of Object.entries(context.state[collection])) state[collection][key] = structuredClone(value);
  });
  const owner = new InstallationOwner({ journal, store: {} });
  owner.bindBootstrapCustody(custody);
  const launches = new OriginalRoleLaunches(journal);
  owner.bindRoleLaunches(launches);
  Object.assign(context, { journal, custody, owner, launches, parentAlive: false, activeService: true,
    state: journal.readExisting(state => JSON.parse(canonicalJson(state))),
    complete: () => owner.completeManagedBootstrapTransfer(context.reference, { newHostIdentity: context.identity }) });
  owner.bindManagedInstallationHost(context.host);
  return context;
}

it("commits the checkpoint, complete stage and root conversion together in the actual SQLite journal", async () => {
  const context = await durableFixture();
  await context.complete();
  const state = context.journal.readExisting(current => JSON.parse(canonicalJson(current)));
  expect(state.handoffs["managed-host"].seal).toBeNull();
  expect(state.handoffs["original-bootstrap"].stage).toBe("complete");
  expect(state.leases[`installation-host:${context.identity.hostInstanceId}`]).toBeDefined();
  expect(state.leases[`bootstrap:${context.reference.transferId}`]).toBeUndefined();
  expect(state.leases["unknown:remote"]).toEqual(context.state.leases["unknown:remote"]);
});

it("rolls back completion and all root changes when actual SQLite checkpoint persistence fails", async () => {
  const context = await durableFixture();
  const database = new DatabaseSync(context.journal.file);
  try {
    database.exec(`CREATE TRIGGER refuse_checkpoint BEFORE INSERT ON records
      WHEN NEW.collection='handoffs' AND NEW.id='managed-host'
      BEGIN SELECT RAISE(ABORT, 'checkpoint persistence refused'); END`);
  } finally { database.close(); }
  const before = context.journal.readExisting(state => JSON.parse(canonicalJson(state)));
  await expect(context.complete()).rejects.toThrow(/checkpoint persistence refused/);
  expect(context.journal.readExisting(state => JSON.parse(canonicalJson(state)))).toEqual(before);
});

it.each(["before custody", "during custody", "after journal read", "after host observation", "after checkpoint observation"])(
  "refuses a substituted owner journal %s before any foreign read or transaction", async boundary => {
    const context = fixture();
    context.owner.bindManagedInstallationHost(context.host);
    await context.commit();
    context.activeService = true;
    context.parentAlive = false;
    context.state.operations[context.reference.operationId].stage = "active";
    const before = structuredClone(context.state);
    const foreign = { ...context.journal, read: vi.fn(async () => structuredClone(context.state)), withTransaction: vi.fn() };
    const change = () => { context.owner.journal = foreign; };
    if (boundary === "before custody") change();
    if (boundary === "during custody") context.custody.assertCurrent.mockImplementationOnce(async () => { change(); });
    if (boundary === "after journal read") context.journal.read = async () => { change(); return structuredClone(context.state); };
    if (boundary === "after host observation") context.host.observe.mockImplementationOnce(async () => { change(); return structuredClone(context.hostObservation); });
    if (boundary === "after checkpoint observation") context.duringCheckpoint = change;
    await expect(context.complete()).rejects.toThrow();
    expect(foreign.read).not.toHaveBeenCalled();
    expect(foreign.withTransaction).not.toHaveBeenCalled();
    expect(context.state).toEqual(before);
  },
);
