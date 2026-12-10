import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, expect, it } from "vitest";
import {
  managedLockActor,
  managedLockFacts,
} from "./fixtures/managed-lock-source.mjs";

const resources = [];
afterEach(async () => {
  for (const { root, custody } of resources.splice(0).reverse()) {
    if (custody) {
      custody.revokeAfterDelegation();
      await custody.closeDelegatedCopy();
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  }
});
const lockIdentity = (facts, hostInstanceId) => ({
  hostInstanceId,
  pid: facts.pid,
  processIdentity: `${facts.bootId}:${facts.startTime}`,
  pidNamespace: facts.pidNamespace,
});

async function createFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "managed-lock-wire-"));
  resources.push({ root });
  const facts = await managedLockFacts();
  const source = facts.get(process.pid);
  const manager = facts.get(process.ppid);
  const targetFacts = facts.get(source.pid + 385);
  const child = Object.assign(new EventEmitter(), {
    pid: targetFacts.pid,
    connected: true,
    exitCode: null,
    signalCode: null,
  });
  const sender = await managedLockActor(facts, child);
  const receiver = await managedLockActor(facts);
  receiver.actor.pid = targetFacts.pid;
  receiver.actor.ppid = source.pid;
  const { OriginalInstallationLock } = await sender.source(
    "installation-lock.mjs",
  );
  const { ReleaseJournal } = await sender.source("journal.mjs");
  const { OriginalInstallationLock: ReceivingLock } = await receiver.source(
    "installation-lock.mjs",
  );
  const { ReleaseJournal: ReceivingJournal } =
    await receiver.source("journal.mjs");
  const custody = await OriginalInstallationLock.acquire({
    root,
    hostInstanceId: "A",
  });
  resources.push({ custody });
  const journal = new ReleaseJournal(root);
  journal.bindOriginalMutator(custody, { epoch: 3 });
  const transfer = {
    operationId: "install",
    attempt: "attempt",
    transferId: "managed-transfer",
  };
  const target = lockIdentity(targetFacts, "C");
  const service = {
    unit: "cloudx-managed.service",
    invocationId: "a".repeat(32),
    controlGroup: source.controlGroup,
    pid: manager.pid,
    uid: manager.uid,
    uniqueName: ":1.385",
    version: "259",
    startTime: manager.startTime,
    executable: manager.executable,
  };
  const state = {
    self: source,
    manager: Object.fromEntries(
      ["pid", "uid", "uniqueName", "version", "startTime", "executable"].map(
        (key) => [key, service[key]],
      ),
    ),
    unit: {
      id: service.unit,
      invocationId: service.invocationId,
      controlGroup: service.controlGroup,
      activeState: "activating",
      subState: "start",
      notifyAccess: "all",
      mainPID: source.pid,
    },
  };
  const { SystemdManagedHostPlacement } = await sender.source(
    "systemd-managed-host-placement.mjs",
  );
  const placement = new SystemdManagedHostPlacement({
    bridge: {
      async observeService() {
        return structuredClone(state);
      },
    },
    io: sender.io,
  });
  const coordinator = await placement.captureCoordinator();
  const { spawnOriginalChild } = await sender.source("original-child.mjs");
  spawnOriginalChild(process.execPath, ["fixture-child"], {});
  const invocation = await placement.retainHost(coordinator, {
    child,
    command: process.execPath,
    args: ["fixture-child"],
    transferId: transfer.transferId,
  });
  const row = {
    schema: 1,
    kind: "original-bootstrap",
    ...transfer,
    stage: "reserved",
    deadlineMs: 1000,
    bootstrap: {
      topology: "managed-service-child",
      bootTargetDigest: `sha256:${"b".repeat(64)}`,
      service: {
        unit: service.unit,
        invocationId: service.invocationId,
        controlGroup: service.controlGroup,
      },
    },
    helper: { stage: "placed", identity: target, manager: service },
    mutator: {
      epoch: 3,
      identity: custody.identity,
      transferId: transfer.transferId,
    },
  };
  await journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"] = row;
  });
  const offer = {
    type: "cloudx-managed-host-lock-offer",
    root,
    transfer,
    nonce: "a".repeat(64),
    source: custody.identity,
    target,
    service,
    bootTargetDigest: row.bootstrap.bootTargetDigest,
  };
  const messages = [];
  const handle = new receiver.Server();
  handle.listening = true;
  receiver.actor.send = (message, done) => {
    messages.push(message);
    child.emit("message", message);
    done?.();
  };
  const receive = (message = offer, beforeDelivery = () => {}) => {
    const promise = ReceivingLock.receive({ timeoutMs: 1000 });
    beforeDelivery();
    receiver.actor.emit("message", message, handle);
    return promise;
  };
  return {
    root,
    facts,
    child,
    sender,
    receiver,
    custody,
    journal,
    transfer,
    target,
    service,
    state,
    row,
    placement,
    invocation,
    offer,
    messages,
    handle,
    receive,
    ReceivingJournal,
  };
}

async function delegatedManagedFixture(beforeDelivery = () => {}) {
  const fixture = await createFixture();
  const received = await fixture.receive(fixture.offer, () => beforeDelivery(fixture));
  await received.custody.acknowledge();
  const mutator = { epoch: 4, identity: fixture.target, transferId: fixture.transfer.transferId };
  await fixture.journal.delegateOriginalMutator(mutator, state => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = mutator;
  });
  const journal = new fixture.ReceivingJournal(fixture.root);
  await received.custody.confirmDelegation(journal, mutator);
  journal.bindOriginalMutator(received.custody, { epoch: mutator.epoch });
  const source = await fixture.receiver.source("installation-lock.mjs");
  const claimed = source.takeReceivedInstallationJournal(received.custody);
  return { ...fixture, received, claimed, source };
}

it("reads only its original live managed parent after actual delegated journal claim", async () => {
  const fixture = await delegatedManagedFixture();
  const parent = await fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed);
  expect(parent).toEqual(fixture.offer.source);
  expect(Object.isFrozen(parent)).toBe(true);
  expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, parent)).not.toThrow();
  for (const copied of [{ ...parent }, Object.create(parent)])
    expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, copied)).toThrow(/original/);
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, new fixture.ReceivingJournal(fixture.root))).rejects.toThrow();
});

it("refuses acquired or copied custody and caller parent facts before reading preparation authority", async () => {
  const fixture = await delegatedManagedFixture();
  for (const custody of [fixture.custody, Object.create(fixture.received.custody), {}])
    await expect(fixture.source.readOriginalManagedParent(custody, fixture.claimed)).rejects.toThrow();
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed, fixture.offer.source)).rejects.toThrow();
});

it.each([
  ["channel loss", fixture => { fixture.receiver.actor.connected = false; }],
  ["channel replacement", fixture => { fixture.receiver.actor.channel = {}; }],
  ["send replacement", fixture => { fixture.receiver.actor.send = () => {}; }],
  ["parent replacement", fixture => { fixture.receiver.actor.ppid = fixture.service.pid; }],
  ["parent birth drift", fixture => { fixture.facts.get(fixture.offer.source.pid).startTime = "999"; }],
  ["parent namespace drift", fixture => { fixture.facts.get(fixture.offer.source.pid).mountNamespace = "mnt:[999]"; }],
])("refuses original preparation after %s without weakening delegated final custody", async (_name, change) => {
  const fixture = await delegatedManagedFixture();
  const parent = await fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed);
  change(fixture);
  if (_name !== "parent birth drift" && _name !== "parent namespace drift")
    expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, parent)).toThrow();
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed)).rejects.toThrow();
});

it("refuses a preparation proof after the original managed checkpoint changes", async () => {
  const fixture = await delegatedManagedFixture();
  const parent = await fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed);
  await fixture.claimed.withTransaction(state => { state.handoffs["original-bootstrap"].diagnostic = "changed"; });
  expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, parent)).toThrow();
});

it("refuses original parent drift during its independently repeated kernel read", async () => {
  const fixture = await delegatedManagedFixture();
  const originalGet = fixture.facts.get.bind(fixture.facts);
  let reads = 0;
  fixture.facts.get = processId => {
    const value = originalGet(processId);
    return processId === fixture.offer.source.pid && ++reads === 2 ? { ...value, startTime: "999" } : value;
  };
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed)).rejects.toThrow(/changed/);
  await expect(fixture.received.custody.assertCurrent()).resolves.toBeUndefined();
});

it("does not extend the original parent preparation deadline after delegation", async () => {
  const fixture = await delegatedManagedFixture();
  const parent = await fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed);
  await new Promise(resolve => setTimeout(resolve, 1050));
  expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, parent)).toThrow(/deadline/);
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed)).rejects.toThrow();
});

it("retains the imported channel at receive entry instead of adopting one supplied before delivery", async () => {
  const fixture = await delegatedManagedFixture(current => { current.receiver.actor.channel = {}; });
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed)).rejects.toThrow(/channel/);
});

it("retires only preparation authority when A ends while preserving C's genuine delegated custody", async () => {
  const fixture = await delegatedManagedFixture();
  const parent = await fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed);
  const originalChannel = fixture.receiver.actor.channel;
  fixture.receiver.actor.connected = false;
  fixture.receiver.actor.channel = undefined;
  fixture.receiver.actor.ppid = fixture.service.pid;
  fixture.facts.get(fixture.target.pid).parentPID = fixture.service.pid;
  expect(() => fixture.source.assertOriginalManagedParent(fixture.received.custody, fixture.claimed, parent)).toThrow(/channel/);
  await expect(fixture.received.custody.assertCurrent()).resolves.toBeUndefined();
  fixture.receiver.actor.connected = true;
  fixture.receiver.actor.channel = originalChannel;
  fixture.receiver.actor.ppid = fixture.offer.source.pid;
  fixture.facts.get(fixture.target.pid).parentPID = fixture.offer.source.pid;
  await expect(fixture.source.readOriginalManagedParent(fixture.received.custody, fixture.claimed)).rejects.toThrow(/channel/);
});

it("receives, ACKs and confirms only the exact managed reservation and e+1 commit", async () => {
  const fixture = await createFixture();
  const received = await fixture.receive();
  expect(received.offer).toEqual(fixture.offer);
  await received.custody.acknowledge();
  expect(fixture.messages).toEqual([
    {
      type: "cloudx-managed-host-lock-ack",
      transfer: fixture.transfer,
      nonce: fixture.offer.nonce,
      identity: fixture.target,
    },
  ]);
  const next = {
    epoch: 4,
    identity: fixture.target,
    transferId: fixture.transfer.transferId,
  };
  await fixture.journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  await received.custody.confirmDelegation(
    new fixture.ReceivingJournal(fixture.root),
    next,
  );
  fixture.receiver.actor.connected = false;
  fixture.receiver.actor.ppid = fixture.service.pid;
  fixture.facts.get(fixture.target.pid).parentPID = fixture.service.pid;
  await received.custody.assertCurrent();
});

it("offers once through the actual placement brand and managed wire with the same held Server", async () => {
  const fixture = await createFixture();
  let received;
  fixture.child.send = (message, handle, done) => {
    expect(handle).toBe(fixture.sender.servers[0]);
    received = fixture.receive(message);
    void received.then((value) => value.custody.acknowledge());
    done();
  };
  const receipt = await fixture.custody.offerManagedHost({
    placement: fixture.placement,
    invocation: fixture.invocation,
    transfer: fixture.transfer,
    target: fixture.target,
    signal: new AbortController().signal,
    timeoutMs: 1000,
  });
  expect(receipt.type).toBe("cloudx-managed-host-lock-ack");
  await received;
  const { assertOriginalLockReceipt } = await fixture.sender.source(
    "installation-lock.mjs",
  );
  await assertOriginalLockReceipt(receipt, {
    custody: fixture.custody,
    transfer: fixture.transfer,
    target: fixture.target,
  });
  await expect(
    fixture.custody.offerManagedHost({
      placement: fixture.placement,
      invocation: fixture.invocation,
      transfer: fixture.transfer,
      target: fixture.target,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(/once/);
});

for (const [name, change] of [
  [
    "source birth",
    (fixture) => {
      fixture.facts.get(process.pid).startTime += "1";
    },
  ],
  [
    "target mount namespace",
    (fixture) => {
      fixture.facts.get(fixture.target.pid).mountNamespace = "mnt:[1]";
    },
  ],
  [
    "target network namespace",
    (fixture) => {
      fixture.facts.get(fixture.target.pid).networkNamespace = "net:[1]";
    },
  ],
  [
    "target cgroup",
    (fixture) => {
      fixture.facts.get(fixture.target.pid).controlGroup = "/foreign";
    },
  ],
  [
    "source cgroup",
    (fixture) => {
      fixture.facts.get(process.pid).controlGroup = "/foreign";
    },
  ],
  [
    "target UID",
    (fixture) => {
      fixture.facts.get(fixture.target.pid).uid++;
    },
  ],
  [
    "manager birth",
    (fixture) => {
      fixture.facts.get(fixture.service.pid).startTime += "1";
    },
  ],
  [
    "manager executable",
    (fixture) => {
      fixture.facts.get(fixture.service.pid).executable = "/foreign";
    },
  ],
  [
    "service InvocationID",
    (fixture) => {
      fixture.offer.service = {
        ...fixture.service,
        invocationId: "c".repeat(32),
      };
    },
  ],
  [
    "boot target",
    (fixture) => {
      fixture.offer.bootTargetDigest = `sha256:${"c".repeat(64)}`;
    },
  ],
  [
    "extra frame key",
    (fixture) => {
      fixture.offer.approved = true;
    },
  ],
  [
    "extra reference key",
    (fixture) => {
      fixture.offer.transfer = { ...fixture.transfer, approved: true };
    },
  ],
  [
    "extra manager key",
    (fixture) => {
      fixture.offer.service = { ...fixture.service, approved: true };
    },
  ],
])
  it(`refuses managed ${name} without ACK or closing the held Server`, async () => {
    const fixture = await createFixture();
    change(fixture);
    const failure = await fixture.receive().then(
      () => null,
      (error) => error,
    );
    expect(failure).not.toBeNull();
    expect(failure.message).not.toMatch(
      /delivery is unknown after its deadline/,
    );
    expect(fixture.messages).toEqual([]);
    expect(fixture.handle.listening).toBe(true);
  });

it("does not let the ordinary wire adopt the managed reservation", async () => {
  const fixture = await createFixture();
  await expect(
    fixture.receive({ ...fixture.offer, type: "cloudx-bootstrap-lock-offer" }),
  ).rejects.toThrow(/managed|topology/);
  expect(fixture.messages).toEqual([]);
});

it("rejects a copied managed invocation before dispatch and keeps failure sticky", async () => {
  const fixture = await createFixture();
  let dispatched = false;
  fixture.child.send = () => {
    dispatched = true;
  };
  await expect(
    fixture.custody.offerManagedHost({
      placement: fixture.placement,
      invocation: { ...fixture.invocation },
      transfer: fixture.transfer,
      target: fixture.target,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(/opaque|original/);
  expect(dispatched).toBe(false);
  expect(() => fixture.custody.assertHeld()).toThrow();
});

for (const [name, change] of [
  [
    "manager bus identity",
    (fixture) => {
      fixture.row.helper.manager = { ...fixture.service, uniqueName: ":1.999" };
    },
  ],
  [
    "manager version",
    (fixture) => {
      fixture.row.helper.manager = { ...fixture.service, version: "260" };
    },
  ],
  [
    "service unit",
    (fixture) => {
      fixture.row.bootstrap.service.unit = "foreign.service";
    },
  ],
  [
    "source mutator",
    (fixture) => {
      fixture.row.mutator.identity = {
        ...fixture.custody.identity,
        hostInstanceId: "foreign-A",
      };
    },
  ],
  [
    "child transfer",
    (fixture) => {
      fixture.target = { ...fixture.target, hostInstanceId: "foreign-C" };
    },
  ],
])
  it(`refuses a managed ${name} disagreement before sending a Server`, async () => {
    const fixture = await createFixture();
    change(fixture);
    fixture.journal.withDatabase((db) =>
      db
        .prepare(
          "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
        )
        .run(JSON.stringify(fixture.row)),
    );
    let dispatched = false;
    fixture.child.send = () => {
      dispatched = true;
    };
    await expect(
      fixture.custody.offerManagedHost({
        placement: fixture.placement,
        invocation: fixture.invocation,
        transfer: fixture.transfer,
        target: fixture.target,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(dispatched).toBe(false);
    expect(fixture.sender.servers[0].listening).toBe(true);
  });

for (const mode of [
  "extra ACK key",
  "duplicate ACK",
  "ACK without send completion",
  "no ACK",
])
  it(`fails sticky for ${mode} within the original reservation budget`, async () => {
    const fixture = await createFixture();
    fixture.row.deadlineMs = 100;
    await fixture.journal.withTransaction((state) => {
      state.handoffs["original-bootstrap"] = fixture.row;
    });
    fixture.child.send = (message, _handle, done) => {
      const ack = {
        type: "cloudx-managed-host-lock-ack",
        transfer: message.transfer,
        nonce: message.nonce,
        identity: message.target,
      };
      if (mode === "extra ACK key") {
        fixture.child.emit("message", { ...ack, approved: true });
        done();
      }
      if (mode === "duplicate ACK") {
        fixture.child.emit("message", ack);
        fixture.child.emit("message", ack);
        done();
      }
      if (mode === "ACK without send completion")
        fixture.child.emit("message", ack);
      if (mode === "no ACK") done();
    };
    const started = performance.now();
    await expect(
      fixture.custody.offerManagedHost({
        placement: fixture.placement,
        invocation: fixture.invocation,
        transfer: fixture.transfer,
        target: fixture.target,
        signal: new AbortController().signal,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(800);
    expect(() => fixture.custody.assertHeld()).toThrow();
    expect(fixture.sender.servers[0].listening).toBe(true);
    expect(
      fixture.journal.readExisting(
        (state) => state.handoffs["original-bootstrap"].stage,
      ),
    ).toBe("reserved");
  });

it("rechecks the full actual manager after ACK and cannot restore authorization by restoring labels", async () => {
  const fixture = await createFixture();
  fixture.child.send = (message, _handle, done) => {
    fixture.child.emit("message", {
      type: "cloudx-managed-host-lock-ack",
      transfer: message.transfer,
      nonce: message.nonce,
      identity: message.target,
    });
    fixture.state.manager.uniqueName = ":1.999";
    done();
  };
  await expect(
    fixture.custody.offerManagedHost({
      placement: fixture.placement,
      invocation: fixture.invocation,
      transfer: fixture.transfer,
      target: fixture.target,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(/manager|service/);
  fixture.state.manager.uniqueName = fixture.service.uniqueName;
  expect(() => fixture.custody.assertHeld()).toThrow();
});

it("does not refresh the receiving deadline by waiting to ACK or by replaying an offer", async () => {
  const fixture = await createFixture();
  fixture.row.deadlineMs = 75;
  await fixture.journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"] = fixture.row;
  });
  const { custody } = await fixture.receive();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await expect(custody.acknowledge()).rejects.toThrow(/deadline/);
  fixture.receiver.actor.emit("message", fixture.offer, fixture.handle);
  expect(() => custody.assertHeld()).toThrow(/deadline/);
  expect(fixture.messages).toEqual([]);
  expect(fixture.handle.listening).toBe(true);
});

it("does not release parent continuity on an ACK or an uncommitted helper-custody row", async () => {
  const fixture = await createFixture();
  const { custody } = await fixture.receive();
  await custody.acknowledge();
  const next = {
    epoch: 4,
    transferId: fixture.transfer.transferId,
    identity: fixture.target,
  };
  await expect(
    custody.confirmDelegation(new fixture.ReceivingJournal(fixture.root), next),
  ).rejects.toThrow(/matching durable/);
  fixture.receiver.actor.connected = false;
  expect(() => custody.assertHeld()).toThrow();
  expect(fixture.handle.listening).toBe(true);
});

it("rechecks the complete reserved row before ACK and keeps restored data from authorizing a retry", async () => {
  const fixture = await createFixture();
  const { custody } = await fixture.receive();
  const original = structuredClone(fixture.row);
  fixture.row.ownerHostInstanceId = "foreign-owner";
  fixture.journal.withDatabase((db) =>
    db
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
      )
      .run(JSON.stringify(fixture.row)),
  );
  await expect(custody.acknowledge()).rejects.toThrow(/row changed/);
  fixture.journal.withDatabase((db) =>
    db
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
      )
      .run(JSON.stringify(original)),
  );
  expect(() => custody.assertHeld()).toThrow(/row changed/);
  await expect(custody.acknowledge()).rejects.toThrow(/once/);
  expect(fixture.messages).toEqual([]);
});

for (const timeoutMs of [0, -1, 60001, Infinity, "100"])
  it(`refuses invalid managed deadline ${timeoutMs} without dispatch`, async () => {
    const fixture = await createFixture();
    let dispatched = false;
    fixture.child.send = () => {
      dispatched = true;
    };
    await expect(
      fixture.custody.offerManagedHost({
        placement: fixture.placement,
        invocation: fixture.invocation,
        transfer: fixture.transfer,
        target: fixture.target,
        signal: new AbortController().signal,
        timeoutMs,
      }),
    ).rejects.toThrow(/bounded/);
    expect(dispatched).toBe(false);
  });

it("refuses an aborted managed scope without dispatch or a fresh lock offer", async () => {
  const fixture = await createFixture();
  const controller = new AbortController();
  controller.abort(Error("original managed transfer cancelled"));
  let dispatched = false;
  fixture.child.send = () => {
    dispatched = true;
  };
  await expect(
    fixture.custody.offerManagedHost({
      placement: fixture.placement,
      invocation: fixture.invocation,
      transfer: fixture.transfer,
      target: fixture.target,
      signal: controller.signal,
    }),
  ).rejects.toThrow("original managed transfer cancelled");
  expect(dispatched).toBe(false);
  expect(() => fixture.custody.assertHeld()).toThrow(
    "original managed transfer cancelled",
  );
});
