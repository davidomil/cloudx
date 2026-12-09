import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const unit = vi.hoisted(() => ({ custody: new WeakSet() }));

vi.mock("./installation-lock.mjs", () => ({
  originalMutatorBinding(custody) {
    if (!unit.custody.has(custody))
      throw Error("Unit custody is not registered");
    return {
      root: custody.root,
      identity: custody.identity,
      assertHeld: custody.assertHeld,
    };
  },
}));

vi.mock("./installation-host.mjs", () => ({
  OriginalInstallationHost: class InstallationHostUnitDouble {
    constructor(custody, journal, observation) {
      this.custody = custody;
      this.journal = journal;
      this.observe = vi.fn(async () => structuredClone(observation));
      this.assertObservation = vi.fn();
    }
    assertOwner(custody, journal) {
      if (custody !== this.custody || journal !== this.journal)
        throw Error("Unit host belongs to another owner");
    }
  },
}));

import { InstallationOwner } from "./release-owner.mjs";
import { OriginalInstallationHost } from "./installation-host.mjs";

const bootstrapComponent = `sha256:${"a".repeat(64)}`;
const hostComponent = `sha256:${"b".repeat(64)}`;
const unrelatedComponent = `sha256:${"c".repeat(64)}`;

function ledgerFixture() {
  const identity = {
    hostInstanceId: randomUUID(),
    pid: 1234,
    processIdentity: "11111111-1111-1111-1111-111111111111:12",
    pidNamespace: "pid:[321]",
  };
  const reference = {
    operationId: "unit-first-startup",
    attempt: randomUUID(),
    transferId: randomUUID(),
  };
  const execution = {
    executionId: randomUUID(),
    bootId: identity.processIdentity.split(":")[0],
    pidNamespace: identity.pidNamespace,
    owner: {
      kind: "installation",
      hostInstanceId: identity.hostInstanceId,
      operationId: reference.operationId,
      attemptId: reference.attempt,
    },
  };
  const selected = {
    operationId: reference.operationId,
    generation: 1,
    manifestDigest: `sha256:${"d".repeat(64)}`,
    components: [bootstrapComponent, hostComponent],
    runtimes: {
      host: {
        generation: 1,
        manifestDigest: `sha256:${"d".repeat(64)}`,
        componentDigest: hostComponent,
      },
    },
  };
  const transfer = {
    kind: "original-bootstrap",
    schema: 1,
    ...reference,
    stage: "ownership-committed",
    previous: null,
    selected: structuredClone(selected),
    bootstrap: {
      topology: "original-host-child",
      components: [bootstrapComponent, hostComponent],
      execution: structuredClone(execution),
    },
    helper: { identity: structuredClone(identity), execution },
    mutator: { epoch: 1, identity: structuredClone(identity) },
    ownership: { ownerHostInstanceId: identity.hostInstanceId },
  };
  const pendingLeaseId = `bootstrap:${reference.transferId}`;
  const hostLeaseId = `installation-host:${identity.hostInstanceId}`;
  const state = {
    revision: 0,
    active: structuredClone(selected),
    operations: {
      [reference.operationId]: {
        id: reference.operationId,
        attempt: reference.attempt,
        stage: "active",
      },
    },
    handoffs: { "original-bootstrap": transfer },
    leases: {
      [pendingLeaseId]: {
        id: pendingLeaseId,
        kind: "pending",
        consumer: { ...reference },
        components: [bootstrapComponent, hostComponent, unrelatedComponent],
      },
      unrelated: { kind: "domain", components: [unrelatedComponent] },
    },
    consumedSettlements: {},
  };
  const commits = [];
  let queue = Promise.resolve();
  const journal = {
    root: "/unit/installation-host-completion",
    read: vi.fn(async () => structuredClone(state)),
    withTransaction: vi.fn((change) => {
      const task = queue.then(async () => {
        const next = structuredClone(state);
        const result = await change(next);
        Object.assign(state, next);
        commits.push(structuredClone(next));
        return result;
      });
      queue = task.catch(() => {});
      return task;
    }),
  };
  const custody = {
    root: journal.root,
    identity,
    assertHeld: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
  };
  unit.custody.add(custody);
  const verifySettlement = vi.fn(async () => {
    throw Error("The live unit host must not be settled");
  });
  const owner = new InstallationOwner({
    journal,
    store: {},
    settlementAuthority: { verifySettlement },
  });
  owner.bindBootstrapCustody(custody);
  const observation = {
    components: [hostComponent, bootstrapComponent],
    owner: { pid: identity.pid, identity: identity.processIdentity, execution },
  };
  const host = new OriginalInstallationHost(custody, journal, observation);
  owner.bindInstallationHost(host);
  const complete = () =>
    owner.completeBootstrapTransfer(reference, { newHostIdentity: identity });
  return {
    state,
    commits,
    journal,
    custody,
    owner,
    host,
    observation,
    identity,
    reference,
    pendingLeaseId,
    hostLeaseId,
    verifySettlement,
    complete,
  };
}

describe("first-startup completion ledger unit traces with custody and host doubles", () => {
  it("converts pending roots to a live host lease without settling its execution", async () => {
    const fixture = ledgerFixture();
    const before = structuredClone(fixture.state);

    const completed = await fixture.complete();

    expect(fixture.state.leases[fixture.hostLeaseId]).toEqual({
      id: fixture.hostLeaseId,
      kind: "installation-host",
      components: [bootstrapComponent, hostComponent],
      consumer: {
        type: "installation-host",
        ...fixture.reference,
        identity: fixture.identity,
      },
      execution: fixture.observation.owner.execution,
    });
    expect(fixture.state.leases[fixture.pendingLeaseId]).toBeUndefined();
    expect(completed).toEqual({
      ...before.handoffs["original-bootstrap"],
      stage: "complete",
      hostLeaseId: fixture.hostLeaseId,
    });
    expect(fixture.state.handoffs["original-bootstrap"]).toEqual(completed);
    expect(fixture.state.leases.unrelated).toEqual(before.leases.unrelated);
    expect(fixture.state.active).toEqual(before.active);
    expect(fixture.state.operations).toEqual(before.operations);
    expect(fixture.state.consumedSettlements).toEqual({});
    expect(fixture.commits).toHaveLength(1);
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
    expect(fixture.host.observe).toHaveBeenCalledExactlyOnceWith(before.active);
    expect(fixture.host.assertObservation).toHaveBeenCalledOnce();
    expect(fixture.custody.assertCurrent).toHaveBeenCalledTimes(2);
  });

  it("refuses custody lost during asynchronous host observation without committing", async () => {
    const fixture = ledgerFixture();
    const before = structuredClone(fixture.state);
    fixture.host.observe.mockImplementationOnce(async () => {
      fixture.custody.assertCurrent.mockRejectedValueOnce(
        Error("Unit custody changed while observing"),
      );
      return structuredClone(fixture.observation);
    });

    await expect(fixture.complete()).rejects.toThrow(/custody changed/);

    expect(fixture.state).toEqual(before);
    expect(fixture.commits).toEqual([]);
    expect(fixture.journal.withTransaction).not.toHaveBeenCalled();
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
  });

  it.each([
    "unregistered-custody",
    "uncommitted-ownership",
    "previous-selection",
    "different-topology",
    "different-mutator",
    "missing-ownership",
    "inactive-operation",
    "different-owner-host",
  ])("refuses %s before observing or writing", async (condition) => {
    const fixture = ledgerFixture();
    const transfer = fixture.state.handoffs["original-bootstrap"];
    if (condition === "unregistered-custody")
      unit.custody.delete(fixture.custody);
    if (condition === "uncommitted-ownership")
      transfer.stage = "selection-committed";
    if (condition === "previous-selection")
      transfer.previous = { generation: 0 };
    if (condition === "different-topology")
      transfer.bootstrap.topology = "two-hop";
    if (condition === "different-mutator")
      transfer.mutator.identity.hostInstanceId = randomUUID();
    if (condition === "missing-ownership") transfer.ownership = null;
    if (condition === "inactive-operation")
      fixture.state.operations[fixture.reference.operationId].stage =
        "committed";
    if (condition === "different-owner-host")
      transfer.ownership.ownerHostInstanceId = randomUUID();
    const before = structuredClone(fixture.state);

    await expect(fixture.complete()).rejects.toThrow(
      /not registered|one-hop installer host|before completing first startup/,
    );

    expect(fixture.state).toEqual(before);
    expect(fixture.commits).toEqual([]);
    expect(fixture.host.observe).not.toHaveBeenCalled();
    expect(fixture.journal.withTransaction).not.toHaveBeenCalled();
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
  });

  it("requires a bound received-host authority before observing or writing", async () => {
    const fixture = ledgerFixture();
    const owner = new InstallationOwner({
      journal: fixture.journal,
      store: {},
      settlementAuthority: { verifySettlement: fixture.verifySettlement },
    });
    owner.bindBootstrapCustody(fixture.custody);
    const before = structuredClone(fixture.state);

    await expect(
      owner.completeBootstrapTransfer(fixture.reference, {
        newHostIdentity: fixture.identity,
      }),
    ).rejects.toThrow(/live original installation host is required/);

    expect(fixture.state).toEqual(before);
    expect(fixture.commits).toEqual([]);
    expect(fixture.journal.withTransaction).not.toHaveBeenCalled();
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
  });

  it.each(["selection", "transfer"])(
    "refuses a changed %s after asynchronous host observation without committing",
    async (changed) => {
      const fixture = ledgerFixture();
      let changedState;
      fixture.host.observe.mockImplementationOnce(async () => {
        if (changed === "selection") fixture.state.active.generation++;
        else fixture.state.handoffs["original-bootstrap"].mutator.epoch++;
        changedState = structuredClone(fixture.state);
        return structuredClone(fixture.observation);
      });

      await expect(fixture.complete()).rejects.toThrow(/host changed/);

      expect(fixture.state).toEqual(changedState);
      expect(fixture.commits).toEqual([]);
      expect(fixture.host.assertObservation).not.toHaveBeenCalled();
      expect(fixture.verifySettlement).not.toHaveBeenCalled();
    },
  );

  it.each(["absent", "wrong-kind", "foreign-transfer", "replayed-host"])(
    "refuses %s pending-lease ownership without writing or dropping roots",
    async (condition) => {
      const fixture = ledgerFixture();
      const pending = fixture.state.leases[fixture.pendingLeaseId];
      if (condition === "absent")
        delete fixture.state.leases[fixture.pendingLeaseId];
      if (condition === "wrong-kind") pending.kind = "installation-host";
      if (condition === "foreign-transfer")
        pending.consumer.transferId = randomUUID();
      if (condition === "replayed-host")
        fixture.state.leases[fixture.hostLeaseId] = {
          id: fixture.hostLeaseId,
          kind: "installation-host",
          components: [unrelatedComponent],
        };
      const before = structuredClone(fixture.state);

      await expect(fixture.complete()).rejects.toThrow(
        /roots must remain held/,
      );

      expect(fixture.state).toEqual(before);
      expect(fixture.commits).toEqual([]);
      expect(fixture.verifySettlement).not.toHaveBeenCalled();
    },
  );

  it.each([bootstrapComponent, hostComponent])(
    "refuses an unreserved closure component %s without writing",
    async (missing) => {
      const fixture = ledgerFixture();
      fixture.state.leases[fixture.pendingLeaseId].components =
        fixture.state.leases[fixture.pendingLeaseId].components.filter(
          (component) => component !== missing,
        );
      const before = structuredClone(fixture.state);

      await expect(fixture.complete()).rejects.toThrow(
        /closure must already be reserved/,
      );

      expect(fixture.state).toEqual(before);
      expect(fixture.commits).toEqual([]);
      expect(fixture.verifySettlement).not.toHaveBeenCalled();
    },
  );

  it("refuses an observed host dependency outside the reserved closure without writing", async () => {
    const fixture = ledgerFixture();
    fixture.host.observe.mockResolvedValueOnce({
      ...fixture.observation,
      components: [hostComponent, `sha256:${"e".repeat(64)}`],
    });
    const before = structuredClone(fixture.state);

    await expect(fixture.complete()).rejects.toThrow(
      /closure must already be reserved/,
    );

    expect(fixture.state).toEqual(before);
    expect(fixture.commits).toEqual([]);
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
  });

  it("refuses replay after conversion and preserves the live host lease", async () => {
    const fixture = ledgerFixture();
    await fixture.complete();
    const beforeReplay = structuredClone(fixture.state);

    await expect(fixture.complete()).rejects.toThrow(/one-hop installer host/);

    expect(fixture.state).toEqual(beforeReplay);
    expect(fixture.commits).toHaveLength(1);
    expect(fixture.host.observe).toHaveBeenCalledOnce();
    expect(fixture.verifySettlement).not.toHaveBeenCalled();
  });
});
