import { beforeEach, expect, it, vi } from "vitest";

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
      model.proofs.set(proof, JSON.stringify(model.current.state));
      await model.current.duringPreparation?.();
      return proof;
    });
    assertPreparedObservation = vi.fn((state, proof) => {
      if (model.proofs.get(proof) !== JSON.stringify(state) || !model.current.parentAlive)
        throw Error("Original managed preparation changed.");
    });
    observe = vi.fn(async () => {
      if (!model.current.activeService) throw Error("Final active MainPID required.");
      return structuredClone(model.current.hostObservation);
    });
    assertObservation = vi.fn();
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
});
