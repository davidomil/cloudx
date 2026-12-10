import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { renameSync, writeFileSync } from "node:fs";
import { lockActor } from "./fixtures/installation-lock-source.mjs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const retainedInstallations = [];
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const f = lockActor();
  const { OriginalInstaller, assertOriginalInstallerGrant } = await f.source(
    "original-installer.mjs",
  );
  const { ReleaseJournal } = await f.source("journal.mjs");
  const root = path.join(
    await fs.mkdtemp(path.join(os.tmpdir(), "lock-lineage-")),
    "installation",
  );
  const installed = await OriginalInstaller.allocate({
    root,
    domains: ["session"],
    hostInstanceId: "source",
    placement: await f.placement(),
  });
  retainedInstallations.push(installed);
  await assertOriginalInstallerGrant(installed.grant, {
    root,
    domains: ["session"],
    custody: installed.custody,
    consume: true,
  });
  const journal = new ReleaseJournal(root);
  journal.bindOriginalMutator(installed.custody, { epoch: 0 });
  const transfer = {
    operationId: "install",
    attempt: "attempt",
    transferId: "transfer",
  };
  const receiver = lockActor();
  receiver.actor.pid += 1000;
  const { OriginalInstallationLock } = await receiver.source(
    "installation-lock.mjs",
  );
  const { ReleaseJournal: ReceivingJournal } =
    await receiver.source("journal.mjs");
  const target = {
    ...installed.custody.identity,
    hostInstanceId: "helper",
    pid: receiver.actor.pid,
    processIdentity: `11111111-1111-1111-1111-111111111111:${receiver.actor.pid}`,
  };
  const mutator = {
    epoch: 0,
    identity: installed.custody.identity,
    transferId: "transfer",
  };
  await journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"] = {
      schema: 1,
      kind: "original-bootstrap",
      ...transfer,
      stage: "reserved",
      deadlineMs: 1000,
      helper: { stage: "placed", identity: target },
      mutator,
    };
  });
  const offer = {
    type: "cloudx-bootstrap-lock-offer",
    root,
    transfer,
    nonce: "a".repeat(64),
    source: installed.custody.identity,
    target,
  };
  const handle = new receiver.Server();
  handle.listening = true; // Public Node Unix IPC reception exposes no address.
  const messages = [];
  receiver.actor.send = (message, done) => {
    messages.push(message);
    done?.();
  };
  const receive = async (message = offer, server = handle, options = {}) => {
    const pending = OriginalInstallationLock.receive({
      timeoutMs: 100,
      ...options,
    });
    void pending.catch(() => {});
    receiver.actor.emit("message", message, server);
    return pending;
  };
  return {
    ...receiver,
    ...installed,
    originalServer: f.state.servers[0],
    root,
    journal,
    transfer,
    target,
    offer,
    handle,
    messages,
    receive,
    OriginalInstallationLock,
    ReleaseJournal: ReceivingJournal,
  };
}

async function passiveObservation(f, phase) {
  if (phase === "receive") return () => f.receive();
  const { custody } = await f.receive();
  if (phase === "acknowledge") return () => custody.acknowledge();
  await custody.acknowledge();
  const next = { epoch: 1, transferId: "transfer", identity: f.target };
  await f.journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  return () => custody.confirmDelegation(new f.ReleaseJournal(f.root), next);
}

function beforePassiveObservation(f, change) {
  const read = f.ReleaseJournal.prototype.readExisting;
  vi.spyOn(f.ReleaseJournal.prototype, "readExisting").mockImplementation(
    function (...args) {
      change();
      return read.apply(this, args);
    },
  );
}

it("reads an unchanged existing registry without ACK or listener release", async () => {
  const f = await fixture();
  const before = await fs.lstat(f.journal.file);
  let observed = false;
  beforePassiveObservation(f, () => {
    observed = true;
  });
  const { custody } = await f.receive();
  expect(observed).toBe(true);
  expect((await fs.lstat(f.journal.file)).ino).toBe(before.ino);
  expect(f.messages).toEqual([]);
  custody.assertHeld();
});

it.each(["receive", "acknowledge", "confirm"])(
  "does not recreate a registry that disappears before %s observes its row",
  async (phase) => {
    const f = await fixture();
    const observe = await passiveObservation(f, phase);
    const messages = f.messages.length;
    const original = await fs.lstat(f.journal.file);
    let disappeared = false;
    beforePassiveObservation(f, () => {
      renameSync(f.journal.file, `${f.journal.file}.original`);
      disappeared = true;
    });
    await expect(observe()).rejects.toThrow();
    expect(disappeared).toBe(true);
    expect(f.messages).toHaveLength(messages);
    expect(f.handle.listening).toBe(true);
    await expect(fs.lstat(f.journal.file)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await fs.lstat(`${f.journal.file}.original`)).ino).toBe(
      original.ino,
    );
  },
);

it.each(["receive", "acknowledge", "confirm"])(
  "does not initialize an empty replacement before %s observes its row",
  async (phase) => {
    const f = await fixture();
    const observe = await passiveObservation(f, phase);
    const messages = f.messages.length;
    let replaced = false;
    beforePassiveObservation(f, () => {
      renameSync(f.journal.file, `${f.journal.file}.original`);
      writeFileSync(f.journal.file, "", { mode: 0o600 });
      replaced = true;
    });
    await expect(observe()).rejects.toThrow();
    expect(replaced).toBe(true);
    expect(f.messages).toHaveLength(messages);
    expect(f.handle.listening).toBe(true);
    expect((await fs.stat(f.journal.file)).size).toBe(0);
  },
);

it.each(
  ["receive", "acknowledge", "confirm"].flatMap((phase) =>
    ["metadata", "row"].flatMap((boundary) =>
      ["missing", "replaced"].map((change) => ({ phase, boundary, change })),
    ),
  ),
)(
  "refuses $change registry during $phase $boundary observation without creation",
  async ({ phase, boundary, change }) => {
    const f = await fixture();
    const observe = await passiveObservation(f, phase);
    const messages = f.messages.length;
    const prepare = DatabaseSync.prototype.prepare;
    let changed = false;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
      function (sql) {
        if (
          !changed &&
          (boundary === "metadata"
            ? sql === "SELECT id,payload FROM metadata"
            : sql.startsWith("SELECT payload FROM records"))
        ) {
          renameSync(f.journal.file, `${f.journal.file}.original`);
          if (change === "replaced")
            writeFileSync(f.journal.file, "", { mode: 0o600 });
          changed = true;
        }
        return prepare.call(this, sql);
      },
    );
    await expect(observe()).rejects.toThrow();
    expect(changed).toBe(true);
    expect(f.messages).toHaveLength(messages);
    expect(f.handle.listening).toBe(true);
    if (change === "missing")
      await expect(fs.lstat(f.journal.file)).rejects.toMatchObject({
        code: "ENOENT",
      });
    else expect((await fs.stat(f.journal.file)).size).toBe(0);
  },
);

it("consumes its imported process delivery with null address and immutable descriptions before ACK and durable delegation", async () => {
  const f = await fixture();
  const { custody, offer, reservation } = await f.receive();
  expect(f.messages).toEqual([]);
  expect(Object.isFrozen(offer.transfer)).toBe(true);
  expect(Object.isFrozen(reservation.mutator.identity)).toBe(true);
  custody.assertHeld();
  await custody.acknowledge();
  expect(f.messages[0].type).toBe("cloudx-bootstrap-lock-ack");
  const next = { epoch: 1, transferId: "transfer", identity: f.target };
  await f.journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  const helperJournal = new f.ReleaseJournal(f.root);
  await custody.confirmDelegation(helperJournal, next);
  helperJournal.bindOriginalMutator(custody, { epoch: 1 });
  f.actor.connected = false;
  f.actor.emit("disconnect");
  await helperJournal.withTransaction((state) => {
    state.bindings.helper = { accepted: true };
  });
  await expect(f.journal.withTransaction(() => {})).rejects.toThrow("revoked");
  expect(f.handle.listening).toBe(true);
  expect(f.actor.listenerCount("message")).toBe(0);
  await fs.rename(helperJournal.file, `${helperJournal.file}.original`);
  await fs.writeFile(helperJournal.file, "", { mode: 0o600 });
  await expect(helperJournal.withTransaction(() => {})).rejects.toThrow(
    /file identity/,
  );
  expect((await fs.stat(helperJournal.file)).size).toBe(0);
});

it("refuses caller-provided channel, message and handle instead of adopting them", async () => {
  const f = await fixture();
  await expect(
    f.OriginalInstallationLock.receive({
      parent: f.actor,
      message: f.offer,
      handle: f.handle,
    }),
  ).rejects.toThrow(/process|caller|options/);
  expect(f.messages).toEqual([]);
});

it.each([null, {}, "closed"])(
  "refuses absent, foreign and closed event handles: %s",
  async (kind) => {
    const f = await fixture();
    const handle =
      kind === "closed"
        ? Object.assign(new f.Server(), { listening: false })
        : kind;
    await expect(f.receive(f.offer, handle)).rejects.toThrow();
    expect(f.messages).toEqual([]);
  },
);

it.each([
  "nonce",
  "source",
  "target",
  "root",
  "epoch",
  "transfer",
  "placement",
  "schema",
])("refuses drifting %s before ACK", async (field) => {
  const f = await fixture();
  if (["placement", "schema"].includes(field))
    await f.journal.withTransaction((state) => {
      const row = state.handoffs["original-bootstrap"];
      if (field === "placement") row.helper.identity.hostInstanceId = "foreign";
      if (field === "schema") row.schema = 2;
    });
  const offer = structuredClone(f.offer);
  if (field === "nonce") offer.nonce = "label";
  if (field === "source") offer.source.processIdentity = "foreign:1";
  if (field === "target") offer.target.pid++;
  if (field === "root") offer.root += "/missing";
  if (field === "transfer") offer.transfer.transferId = "foreign";
  if (field === "epoch") {
    const row = structuredClone(
      (await f.journal.read()).handoffs["original-bootstrap"],
    );
    row.mutator.epoch = -1;
    const database = new DatabaseSync(f.journal.file);
    try {
      database
        .prepare(
          "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
        )
        .run(JSON.stringify(row));
    } finally {
      database.close();
    }
  }
  await expect(f.receive(offer)).rejects.toThrow();
  expect(f.messages).toEqual([]);
});

it.each(["close", "disconnect", "error", "abort"])(
  "keeps %s sticky after capture",
  async (event) => {
    const f = await fixture();
    const controller = new AbortController();
    const { custody } = await f.receive(f.offer, f.handle, {
      signal: controller.signal,
    });
    if (event === "close") {
      f.handle.emit("close");
      f.handle.listening = true;
    }
    if (event === "disconnect") {
      f.actor.emit("disconnect");
      f.actor.connected = true;
    }
    if (event === "error") f.handle.emit("error", 0);
    if (event === "abort") controller.abort(false);
    let rejected = false;
    try {
      await custody.acknowledge();
    } catch (error) {
      rejected = true;
      if (event === "error") expect(error).toBe(0);
      if (event === "abort") expect(error).toBe(false);
    }
    expect(rejected).toBe(true);
    expect(f.messages).toEqual([]);
    expect(f.handle.listening).toBe(true);
  },
);

it("consumes reception before an await and refuses concurrent or replayed offers", async () => {
  const f = await fixture();
  const first = f.receive();
  await expect(f.OriginalInstallationLock.receive()).rejects.toThrow(
    /once|consum|original/,
  );
  const { custody } = await first;
  f.actor.emit("message", f.offer, f.handle);
  await expect(custody.acknowledge()).rejects.toThrow(/duplicate|once|offer/);
  expect(f.messages).toEqual([]);
});

it("captures offer scalars before validation awaits and refuses ACK replay", async () => {
  const f = await fixture();
  const pending = f.receive();
  f.offer.transfer.transferId = "changed";
  f.offer.target.hostInstanceId = "changed";
  const received = await pending;
  expect(received.offer.transfer.transferId).toBe("transfer");
  await received.custody.acknowledge();
  await expect(received.custody.acknowledge()).rejects.toThrow(
    /once|consum|ACK/,
  );
  expect(f.messages).toHaveLength(1);
});

it("requires ACK and exact saved epoch before any durable confirmation", async () => {
  const f = await fixture();
  const { custody } = await f.receive();
  await expect(
    custody.confirmDelegation(new f.ReleaseJournal(f.root), {
      epoch: 1,
      transferId: "transfer",
      identity: f.target,
    }),
  ).rejects.toThrow();
  expect(f.messages).toEqual([]);
});

it("times out missing delivery without ACK, and does not reopen reception for a late event", async () => {
  const f = await fixture();
  await expect(
    f.OriginalInstallationLock.receive({ timeoutMs: 5 }),
  ).rejects.toThrow(/deadline/);
  f.actor.emit("message", f.offer, f.handle);
  await expect(f.OriginalInstallationLock.receive()).rejects.toThrow();
  expect(f.actor.listenerCount("message")).toBe(0);
});

it("keeps acquired-origin bound-name checks", async () => {
  const f = await fixture();
  const originalName = f.originalServer.bound;
  f.originalServer.bound = "\0foreign";
  expect(() => f.custody.assertHeld()).toThrow();
  f.originalServer.bound = originalName;
  expect(() => f.custody.assertHeld()).toThrow();
});

it.each(["missing", "empty", "foreign"])(
  "does not create or repair a %s registry during reception",
  async (kind) => {
    const f = await fixture();
    const original = `${f.journal.file}.original`;
    await fs.rename(f.journal.file, original);
    if (kind === "empty")
      await fs.writeFile(f.journal.file, "", { mode: 0o600 });
    if (kind === "foreign") {
      const database = new DatabaseSync(f.journal.file);
      try {
        database.exec("CREATE TABLE foreign_schema(value)");
      } finally {
        database.close();
      }
      await fs.chmod(f.journal.file, 0o600);
    }
    await expect(f.receive()).rejects.toThrow();
    expect(f.messages).toEqual([]);
    if (kind === "missing")
      await expect(fs.lstat(f.journal.file)).rejects.toMatchObject({
        code: "ENOENT",
      });
    if (kind === "empty") expect((await fs.stat(f.journal.file)).size).toBe(0);
    expect(f.handle.listening).toBe(true);
  },
);

it.each(["namespace", "parent", "directory", "registry"])(
  "latches observed %s drift after capture",
  async (kind) => {
    const f = await fixture();
    const { custody } = await f.receive();
    if (kind === "namespace") f.state.namespace = "pid:[changed]";
    if (kind === "parent") f.actor.ppid++;
    const file = kind === "directory" ? f.root : f.journal.file;
    if (["directory", "registry"].includes(kind))
      await fs.rename(file, `${file}.original`);
    await expect(custody.assertCurrent()).rejects.toThrow();
    f.state.namespace = "pid:[source]";
    f.actor.ppid = process.pid;
    if (["directory", "registry"].includes(kind))
      await fs.rename(`${file}.original`, file);
    await expect(custody.acknowledge()).rejects.toThrow();
    expect(f.messages).toEqual([]);
  },
);

it("refuses full reserved-row drift before ACK even when transfer and identity still agree", async () => {
  const f = await fixture();
  const { custody } = await f.receive();
  await f.journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"].stopOwners = ["foreign"];
  });
  await expect(custody.acknowledge()).rejects.toThrow(/row changed/);
  expect(f.messages).toEqual([]);
});

it("checks original parent start identity on each await boundary and keeps observed drift sticky", async () => {
  const f = await fixture();
  const { custody } = await f.receive();
  f.state.identities.set(f.actor.ppid, "changed:1");
  await expect(custody.assertCurrent()).rejects.toThrow(/parent/);
  f.state.identities.delete(f.actor.ppid);
  await expect(custody.acknowledge()).rejects.toThrow(/parent/);
  expect(f.messages).toEqual([]);
});

it("captures the existing source mutator transfer ID and delegates the new transfer at exactly e+1", async () => {
  const f = await fixture();
  const row = structuredClone(
    (await f.journal.read()).handoffs["original-bootstrap"],
  );
  row.mutator.transferId = "prior-transfer";
  const database = new DatabaseSync(f.journal.file);
  try {
    database
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
      )
      .run(JSON.stringify(row));
  } finally {
    database.close();
  }
  const { custody, reservation } = await f.receive();
  expect(reservation.mutator.transferId).toBe("prior-transfer");
  await custody.acknowledge();
  expect(f.messages[0].transfer.transferId).toBe("transfer");
  const next = { epoch: 1, identity: f.target, transferId: "transfer" };
  await f.journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  await custody.confirmDelegation(new f.ReleaseJournal(f.root), next);
});

it.each(["error", "disconnect", "abort", "timeout"])(
  "does not ACK when %s occurs before delivery",
  async (kind) => {
    const f = await fixture();
    const controller = new AbortController();
    const pending = f.OriginalInstallationLock.receive({
      timeoutMs: 5,
      signal: controller.signal,
    });
    const observed = pending.then(
      () => ({ accepted: true }),
      (reason) => ({ reason }),
    );
    if (kind === "error") f.actor.emit("error", false);
    if (kind === "disconnect") f.actor.emit("disconnect");
    if (kind === "abort") controller.abort(0);
    const result = await observed;
    expect(result.accepted).toBeUndefined();
    if (kind === "error") expect(result.reason).toBe(false);
    if (kind === "abort") expect(result.reason).toBe(0);
    f.actor.emit("message", f.offer, f.handle);
    expect(f.messages).toEqual([]);
    expect(f.actor.listenerCount("message")).toBe(0);
  },
);

it.each(["error", "disconnect", "abort", "timeout"])(
  "joins ACK waiting on %s without releasing its handle",
  async (kind) => {
    const f = await fixture();
    await f.journal.withTransaction((state) => {
      state.handoffs["original-bootstrap"].deadlineMs = 5;
    });
    const controller = new AbortController();
    const { custody } = await f.receive(f.offer, f.handle, {
      signal: controller.signal,
    });
    let sent;
    const sending = new Promise((resolve) => {
      sent = resolve;
    });
    f.actor.send = () => sent();
    const pending = custody.acknowledge();
    const observed = pending.then(
      () => ({ accepted: true }),
      (reason) => ({ reason }),
    );
    await sending;
    if (kind === "error") f.actor.emit("error", "original-error");
    if (kind === "disconnect") f.actor.emit("disconnect");
    if (kind === "abort") controller.abort(false);
    expect((await observed).accepted).toBeUndefined();
    expect(f.handle.listening).toBe(true);
    await expect(custody.acknowledge()).rejects.toThrow(/once/);
  },
);

it.each(["foreign commit", "disconnect", "timeout", "ready error"])(
  "joins the fixed helper on %s after lock ACK",
  async (kind) => {
    const f = await fixture();
    await f.journal.withTransaction((state) => {
      state.handoffs["original-bootstrap"].deadlineMs =
        kind === "timeout" ? 10 : 1000;
    });
    const { runBootstrapHelper } = await f.source("bootstrap-entry.mjs");
    const next = { epoch: 1, transferId: "transfer", identity: f.target };
    let delegation;
    f.actor.send = (message, done) => {
      if (message.type === "cloudx-bootstrap-mutator-ready") {
        done(0);
        return;
      }
      done();
      if (kind === "foreign commit")
        f.actor.emit("message", {
          type: "cloudx-bootstrap-mutator-commit",
          transfer: f.transfer,
          mutator: { ...next, epoch: 3 },
        });
      if (kind === "disconnect") f.actor.emit("disconnect");
      if (kind === "ready error")
        delegation = f.journal
          .delegateOriginalMutator(next, (state) => {
            state.handoffs["original-bootstrap"].stage = "helper-custody";
            state.handoffs["original-bootstrap"].mutator = next;
          })
          .then(() =>
            f.actor.emit("message", {
              type: "cloudx-bootstrap-mutator-commit",
              transfer: f.transfer,
              mutator: next,
            }),
          );
    };
    const pending = runBootstrapHelper();
    const observed = pending.then(
      () => ({ accepted: true }),
      (reason) => ({ reason }),
    );
    f.actor.emit("message", f.offer, f.handle);
    const result = await observed;
    await delegation;
    expect(result.accepted).toBeUndefined();
    if (kind === "ready error") expect(result.reason).toBe(0);
    expect(f.handle.listening).toBe(true);
    expect(f.actor.listenerCount("message")).toBe(
      kind === "ready error" ? 0 : 1,
    );
  },
);

it("refuses a forged durable next epoch after ACK and consumes confirmation once", async () => {
  const f = await fixture();
  const { custody } = await f.receive();
  await custody.acknowledge();
  const next = { epoch: 2, identity: f.target, transferId: "transfer" };
  await expect(
    custody.confirmDelegation(new f.ReleaseJournal(f.root), next),
  ).rejects.toThrow(/saved epoch/);
  await expect(
    custody.confirmDelegation(new f.ReleaseJournal(f.root), {
      ...next,
      epoch: 1,
    }),
  ).rejects.toThrow(/one-use/);
  expect(f.handle.listening).toBe(true);
});

it("retains ACK send failure and cancels and joins the helper commit waiter", async () => {
  const f = await fixture();
  const { runBootstrapHelper } = await f.source("bootstrap-entry.mjs");
  f.actor.send = (_message, done) => done(false);
  const running = runBootstrapHelper();
  f.actor.emit("message", f.offer, f.handle);
  let observed = true;
  try {
    await running;
  } catch (error) {
    observed = error;
  }
  expect(observed).toBe(false);
  expect(f.actor.listenerCount("message")).toBe(1); // Custody retains its replay observer on unknown outcome.
  expect(f.handle.listening).toBe(true);
});

it("retains independent primitive ACK and helper-waiter cleanup failures in order", async () => {
  const f = await fixture();
  const { runBootstrapHelper } = await f.source("bootstrap-entry.mjs");
  f.actor.send = (_message, done) => done(false);
  const remove = f.actor.removeListener.bind(f.actor);
  f.actor.removeListener = (name, listener) => {
    remove(name, listener);
    if (name === "message") throw undefined;
    return f.actor;
  };
  const running = runBootstrapHelper();
  f.actor.emit("message", f.offer, f.handle);
  const failure = await running.catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([false, undefined]);
  expect(failure.cause).toBe(false);
  expect(f.actor.listenerCount("message")).toBe(1);
  expect(f.handle.listening).toBe(true);
});

it("retains primary and primitive cleanup failures while attempting every receive cleanup", async () => {
  const f = await fixture();
  const remove = f.actor.removeListener.bind(f.actor);
  f.actor.removeListener = (name, listener) => {
    remove(name, listener);
    if (name === "message") throw 0;
    return f.actor;
  };
  const failure = await f
    .receive({ ...f.offer, nonce: "foreign" })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors[1]).toBe(0);
  expect(f.actor.listenerCount("message")).toBe(0);
  expect(f.actor.listenerCount("disconnect")).toBe(0);
});

it("runs the fixed helper only through its own imported process and FULL handoff", async () => {
  const f = await fixture();
  const { runBootstrapHelper } = await f.source("bootstrap-entry.mjs");
  const next = { epoch: 1, transferId: "transfer", identity: f.target };
  let delegation;
  f.actor.send = (message, done) => {
    f.messages.push(message);
    done?.();
    if (message.type === "cloudx-bootstrap-lock-ack")
      delegation = f.journal
        .delegateOriginalMutator(next, (state) => {
          state.handoffs["original-bootstrap"].stage = "helper-custody";
          state.handoffs["original-bootstrap"].mutator = next;
        })
        .then(() =>
          f.actor.emit("message", {
            type: "cloudx-bootstrap-mutator-commit",
            transfer: f.transfer,
            mutator: next,
          }),
        );
  };
  const pending = runBootstrapHelper();
  f.actor.emit("message", f.offer, f.handle);
  const helper = await pending;
  await delegation;
  expect(f.messages.map((message) => message.type)).toEqual([
    "cloudx-bootstrap-lock-ack",
    "cloudx-bootstrap-mutator-ready",
  ]);
  await helper.journal.withTransaction((state) => {
    state.bindings.helper = { accepted: true };
  });
  const { takeReceivedInstallationJournal, assertReceivedInstallationJournal } =
    await f.source("installation-lock.mjs");
  expect(takeReceivedInstallationJournal(helper.custody)).toBe(helper.journal);
  expect(() => takeReceivedInstallationJournal(helper.custody)).toThrow(/once/);
  expect(() => assertReceivedInstallationJournal(helper.custody, helper.journal)).not.toThrow();
  expect(() => assertReceivedInstallationJournal(helper.custody, new f.ReleaseJournal(f.root))).toThrow(/original.*journal/i);
  expect(f.actor.listenerCount("message")).toBe(0);
  expect(f.actor.listenerCount("disconnect")).toBe(0);
});

it("refuses received-host journal construction before the actual parent delegation", async () => {
  const f = await fixture();
  const { takeReceivedInstallationJournal } = await f.source("installation-lock.mjs");
  const { custody } = await f.receive();
  expect(() => takeReceivedInstallationJournal(custody)).toThrow(/delegation/i);
  expect(() => takeReceivedInstallationJournal({ ...custody })).toThrow(/delegation/i);
  expect(f.handle.listening).toBe(true);
});

it("rejects helper channel injection before consuming real process delivery", async () => {
  const f = await fixture();
  const { runBootstrapHelper } = await f.source("bootstrap-entry.mjs");
  await expect(runBootstrapHelper(f.actor)).rejects.toThrow(
    /argument|process|caller/,
  );
  expect(f.messages).toEqual([]);
});

it("checkpoints an executable startup dependency failure under the actual received journal writer", async () => {
  const context = await fixture();
  await context.journal.withTransaction((state) => {
    state.operations[context.transfer.operationId] = {
      id: context.transfer.operationId, diagnostic: null, stage: "ready",
      manifestDigest: `sha256:${"a".repeat(64)}`, manifest: { components: [] },
    };
  });
  context.actor.argv = ["/fixture/node", fileURLToPath(new URL("./bootstrap-entry.mjs", import.meta.url)), "/fixture/private-host.json"];
  const mutator = { epoch: 1, transferId: context.transfer.transferId, identity: context.target };
  let delegation;
  context.actor.send = (message, done) => {
    done?.();
    if (message.type === "cloudx-bootstrap-lock-ack")
      delegation = context.journal.delegateOriginalMutator(mutator, (state) => {
        state.handoffs["original-bootstrap"].stage = "helper-custody";
        state.handoffs["original-bootstrap"].mutator = mutator;
      }).then(() => context.actor.emit("message", {
        type: "cloudx-bootstrap-mutator-commit", transfer: context.transfer, mutator,
      }));
  };
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const executable = context.source("bootstrap-entry.mjs");
  await vi.waitFor(() => expect(context.actor.listenerCount("message")).toBeGreaterThan(0));
  context.actor.emit("message", context.offer, context.handle);
  await executable;
  await delegation;
  const state = await context.journal.read();
  expect(state.handoffs["original-bootstrap"].stage).toBe("helper-custody");
  expect(state.handoffs["original-bootstrap"].diagnostic).toMatch(/Unreviewed source import: .*host-entry\.mjs/);
  expect(state.operations[context.transfer.operationId].diagnostic).toBe(state.handoffs["original-bootstrap"].diagnostic);
  expect(context.actor.exitCode).toBe(1);
  expect(context.handle.listening).toBe(true);
  expect(logged).toHaveBeenCalledOnce();
});
