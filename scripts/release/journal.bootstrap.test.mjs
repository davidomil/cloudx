import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const retainedAllocations = [];
const fake = vi.hoisted(() => ({
  servers: [],
  namespace: "pid:[owned]",
  transactionCloseFailure: null,
}));
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  class Server extends EventEmitter {
    listening = false;
    address() {
      return this.bound;
    }
    listen(address, ready) {
      this.bound = address;
      this.listening = true;
      queueMicrotask(() => {
        this.emit("listening");
        ready?.();
      });
    }
    close(done) {
      this.listening = false;
      this.emit("close");
      done?.(
        this.bound?.startsWith("\0cloudx-release-")
          ? fake.transactionCloseFailure
          : undefined,
      );
    }
  }
  return {
    default: {
      Server,
      createServer: () => {
        const server = new Server();
        fake.servers.push(server);
        return server;
      },
    },
    Server,
  };
});
vi.mock("./process-identity.mjs", () => ({
  processIdentity: async (pid) => `11111111-1111-1111-1111-111111111111:${pid}`,
  isProcessIdentity: (value) =>
    typeof value === "string" && value.includes(":"),
}));
let OriginalInstaller, assertOriginalInstallerGrant, assertOriginalInstallerCustody, ReleaseJournal;
import { DatabaseSync } from "node:sqlite";
import { lockActor } from "./fixtures/installation-lock-source.mjs";
import { originalInstallerPlacementSource } from "./fixtures/original-installer-placement-source.mjs";

beforeEach(async () => {
  vi.resetModules();
  ({ OriginalInstaller, assertOriginalInstallerGrant, assertOriginalInstallerCustody } = await import("./original-installer.mjs"));
  ({ ReleaseJournal } = await import("./journal.mjs"));
  fake.namespace = "pid:[owned]";
  fake.servers.length = 0;
  fake.transactionCloseFailure = null;
  const readlink = fs.readlink.bind(fs);
  vi.spyOn(fs, "readlink").mockImplementation((file, ...args) =>
    /^\/proc\/\d+\/ns\/pid$/.test(String(file))
      ? Promise.resolve(fake.namespace)
      : readlink(file, ...args),
  );
});
afterEach(() => vi.restoreAllMocks());
async function originalPlacement(actor) {
  if (actor) return actor.placement();
  const { SystemdOriginalPlacement } = await import("./systemd-original-placement.mjs");
  return new SystemdOriginalPlacement({ io: originalInstallerPlacementSource({ pidNamespace: fake.namespace }).io });
}
async function installation(actor) {
  const installer = actor
    ? await actor.source("original-installer.mjs")
    : { OriginalInstaller, assertOriginalInstallerGrant };
  const { ReleaseJournal: Journal } = actor
    ? await actor.source("journal.mjs")
    : { ReleaseJournal };

  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "bootstrap-journal-"));
  const root = path.join(parent, "installation");
  const allocated = await installer.OriginalInstaller.allocate({
    root,
    domains: ["session", "broker"],
    hostInstanceId: "original-host",
    placement: await originalPlacement(actor),
  });
  const journal = new Journal(root);
  journal.bindOriginalMutator(allocated.custody, { epoch: 0 });
  const reference = {
    operationId: "install",
    attempt: "attempt",
    transferId: "transfer",
  };
  retainedAllocations.push({ ...allocated, source: installer });
  await installer.assertOriginalInstallerGrant(allocated.grant, {
    root,
    domains: ["session", "broker"],
    custody: allocated.custody,
    consume: true,
  });
  await journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"] = {
      kind: "original-bootstrap",
      schema: 1,
      ...reference,
      stage: "installer-custody",
      mutator: {
        epoch: 0,
        identity: allocated.custody.identity,
        transferId: "transfer",
      },
    };
  });
  return { ...allocated, root, journal, reference, Journal };
}

it("requires exclusive new installation and domain directory allocations instead of an empty registry", async () => {
  const f = await installation();
  const other = lockActor();
  const { OriginalInstaller: OtherInstaller } = await other.source("original-installer.mjs");
  await expect(
    OtherInstaller.allocate({
      root: f.root,
      domains: ["session", "broker"],
      hostInstanceId: "other-host",
      placement: await other.placement(),
    }),
  ).rejects.toMatchObject({ code: "EEXIST" });
  await expect(
    assertOriginalInstallerGrant(structuredClone(f.grant), {
      root: f.root,
      domains: f.grant.domains,
      custody: f.custody,
    }),
  ).rejects.toThrow("unused original installer");
  await expect(
    assertOriginalInstallerGrant(f.grant, {
      root: f.root,
      domains: f.grant.domains,
      custody: f.custody,
    }),
  ).rejects.toThrow("unused original installer");
  await expect(
    assertOriginalInstallerCustody(f.grant, {
      root: f.root,
      custody: f.custody,
    }),
  ).resolves.toBeUndefined();
});

it.each(["parent verification", "root creation"])(
  "allocates only captured domains when the caller changes them during %s",
  async (boundary) => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "bootstrap-domains-"));
    const root = path.join(parent, "installation");
    const domains = ["session"];
    const realpath = fs.realpath.bind(fs),
      mkdir = fs.mkdir.bind(fs);
    if (boundary === "parent verification")
      vi.spyOn(fs, "realpath").mockImplementation(async (file, ...args) => {
        const result = await realpath(file, ...args);
        if (file === parent) domains[0] = "../../escaped-domain";
        return result;
      });
    else
      vi.spyOn(fs, "mkdir").mockImplementation(async (file, ...args) => {
        const result = await mkdir(file, ...args);
        if (file === root) domains[0] = "../../escaped-domain";
        return result;
      });
    const allocated = await OriginalInstaller.allocate({
      root,
      domains,
      hostInstanceId: "original-host",
      placement: await originalPlacement(),
    });
    retainedAllocations.push({ ...allocated, OriginalInstaller });
    expect(allocated.grant.domains).toEqual(["session"]);
    expect(await fs.readdir(path.join(root, "domains"))).toEqual(["session"]);
    await expect(
      fs.lstat(path.join(parent, "escaped-domain")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await assertOriginalInstallerGrant(allocated.grant, {
      root,
      domains: ["session"],
      custody: allocated.custody,
      consume: true,
    });
    await expect(
      assertOriginalInstallerGrant(allocated.grant, {
        root,
        domains: ["session"],
        custody: allocated.custody,
      }),
    ).rejects.toThrow("unused original installer");
  },
);

it.each([
  { domains: [] },
  { domains: ["session", "session"] },
  { domains: ["../../escaped-domain"] },
  { domains: ["Session"] },
  { domains: "session" },
])(
  "refuses invalid domain identities before allocating directories: $domains",
  async ({ domains }) => {
    const parent = await fs.mkdtemp(
      path.join(os.tmpdir(), "bootstrap-invalid-domains-"),
    );
    const root = path.join(parent, "installation");
    await expect(
      OriginalInstaller.allocate({
        root,
        domains,
        hostInstanceId: "original-host",
        placement: await originalPlacement(),
      }),
    ).rejects.toThrow("explicit unique domain identities");
    expect(await fs.readdir(parent)).toEqual([]);
  },
);

it("refuses a moved original installation domain even when an empty replacement has the same name", async () => {
  const f = await installation();
  const directory = path.join(f.root, "domains", "session");
  await fs.rename(directory, `${directory}-original`);
  await fs.mkdir(directory, { mode: 0o700 });
  await expect(
    assertOriginalInstallerCustody(f.grant, {
      root: f.root,
      custody: f.custody,
    }),
  ).rejects.toThrow("directory identity");
});

it("fences reconstructed journal writers once the original durable custody anchor exists", async () => {
  const f = await installation();
  const reconstructed = new ReleaseJournal(f.root);
  await expect(
    reconstructed.withTransaction((state) => {
      state.bindings.foreign = { effect: "forbidden" };
    }),
  ).rejects.toThrow("unbound journal writer");
  expect((await f.journal.read()).bindings.foreign).toBeUndefined();
});

it("asserts the private original mutator epoch without changing the registry", async () => {
  const context = await installation();
  const before = await context.journal.read();
  const writes = structuredClone(context.journal.metrics.writes);
  expect(context.journal.readExisting(state => context.journal.assertOriginalMutator(state))).toBeUndefined();
  expect(await context.journal.read()).toEqual(before);
  expect(context.journal.metrics.writes).toEqual(writes);
});

it.each(["unbound journal", "wrong epoch", "foreign identity", "missing bootstrap", "missing mutator", "caller override"])(
  "refuses %s in the read-only original epoch assertion", async condition => {
    const context = await installation();
    const before = await context.journal.read();
    const state = { handoffs: { "original-bootstrap": structuredClone(before.handoffs["original-bootstrap"]) } };
    const journal = condition === "unbound journal" ? new ReleaseJournal(context.root) : context.journal;
    if (condition === "wrong epoch") state.handoffs["original-bootstrap"].mutator.epoch++;
    if (condition === "foreign identity") state.handoffs["original-bootstrap"].mutator.identity.hostInstanceId = "foreign";
    if (condition === "missing bootstrap") delete state.handoffs["original-bootstrap"];
    if (condition === "missing mutator") delete state.handoffs["original-bootstrap"].mutator;
    expect(() => condition === "caller override" ? journal.assertOriginalMutator(state, { epoch: 0 })
      : journal.assertOriginalMutator(state)).toThrow(/original|mutator|custody|epoch/);
    expect(await context.journal.read()).toEqual(before);
  },
);

it("cannot use the read-only epoch assertion during delegation or after revoked custody", async () => {
  const context = await installation();
  const before = await context.journal.read();
  const next = { epoch: 1, transferId: "next-transfer", identity: { ...context.custody.identity, hostInstanceId: "successor" } };
  const failure = Error("Controlled delegation remains unresolved.");
  await expect(context.journal.delegateOriginalMutator(next, state => {
    expect(() => context.journal.assertOriginalMutator(state)).toThrow(/delegation|mutator/);
    throw failure;
  })).rejects.toBe(failure);
  expect(() => context.journal.assertOriginalMutator(before)).toThrow(/revoked|custody/);
  expect(await context.journal.read()).toEqual(before);
});

it.each(["epoch", "transferId", "identity"])(
  "prevents ordinary callbacks from changing sole-mutator %s",
  async (field) => {
    const f = await installation();
    await expect(
      f.journal.withTransaction((state) => {
        const mutator = state.handoffs["original-bootstrap"].mutator;
        if (field === "identity")
          mutator.identity = { ...mutator.identity, hostInstanceId: "forged" };
        else mutator[field] = field === "epoch" ? 1 : "forged";
      }),
    ).rejects.toThrow(/sole-mutator|custody changes/);
    expect(
      (await f.journal.read()).handoffs["original-bootstrap"].mutator,
    ).toMatchObject({
      epoch: 0,
      transferId: "transfer",
      identity: { hostInstanceId: "original-host" },
    });
  },
);

it("rolls back a callback whose original namespace changes while its await is pending", async () => {
  const f = await installation();
  await expect(
    f.journal.withTransaction(async (state) => {
      state.bindings.pending = { effect: "forbidden" };
      await Promise.resolve();
      fake.namespace = "pid:[foreign]";
    }),
  ).rejects.toThrow("namespace");
  fake.namespace = "pid:[owned]";
  expect((await f.journal.read()).bindings.pending).toBeUndefined();
});

it("revokes old journal writes after durable delegation while the same lock remains continuously held", async () => {
  const source = lockActor();
  const f = await installation(source);
  const { OriginalInstallationLock: ReceivingLock } = await source.source(
    "installation-lock.mjs",
  );
  const parent = source.actor;
  const target = { ...f.custody.identity, hostInstanceId: "helper" };
  await f.journal.withTransaction((state) =>
    Object.assign(state.handoffs["original-bootstrap"], {
      stage: "reserved",
      deadlineMs: 1000,
      helper: { stage: "placed", identity: target },
    }),
  );
  const pending = ReceivingLock.receive();
  parent.emit(
    "message",
    {
      type: "cloudx-bootstrap-lock-offer",
      root: f.root,
      transfer: f.reference,
      nonce: "a".repeat(64),
      source: f.custody.identity,
      target,
    },
    source.state.servers[0],
  );
  const { custody: helper } = await pending;
  await helper.acknowledge();
  const next = { epoch: 1, identity: target, transferId: "transfer" };
  await f.journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].mutator = next;
    state.handoffs["original-bootstrap"].stage = "helper-custody";
  });
  expect(source.state.servers[0].listening).toBe(true);
  await expect(f.journal.withTransaction(() => {})).rejects.toThrow("revoked");
  const successor = new f.Journal(f.root);
  await helper.confirmDelegation(successor, next);
  successor.bindOriginalMutator(helper, { epoch: 1 });
  parent.connected = false;
  parent.emit("disconnect");
  await successor.withTransaction((state) => {
    state.bindings.accepted = { effect: "original helper" };
  });
  expect((await successor.read()).bindings.accepted).toEqual({
    effect: "original helper",
  });
});

it("revokes a delegation attempt after an unknown commit failure without releasing the installation lock", async () => {
  const f = await installation();
  const failure = new Error("delegation checkpoint failed");
  await expect(
    f.journal.delegateOriginalMutator(
      {
        epoch: 1,
        identity: { ...f.custody.identity, hostInstanceId: "helper" },
        transferId: "transfer",
      },
      () => {
        throw failure;
      },
    ),
  ).rejects.toBe(failure);
  await expect(f.journal.withTransaction(() => {})).rejects.toThrow("revoked");
  expect(fake.servers[0].listening).toBe(true);
});

it("refuses to repair a partial delegated registry when an old or unbound reader asks for a view", async () => {
  const f = await installation();
  const db = new DatabaseSync(f.journal.file);
  db.exec("DROP TABLE protection_roots");
  db.close();
  await expect(new ReleaseJournal(f.root).read()).rejects.toThrow(
    "partial or foreign",
  );
  const inspected = new DatabaseSync(f.journal.file, { readOnly: true });
  expect(
    inspected
      .prepare("SELECT name FROM sqlite_schema WHERE name='protection_roots'")
      .get(),
  ).toBeUndefined();
  inspected.close();
});

it("reads current existing WAL rows without creating or admitting a writer", async () => {
  const f = await installation();
  const writer = new DatabaseSync(f.journal.file);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer.exec("BEGIN");
    writer.prepare("SELECT id,payload FROM metadata").all();
    const reader = new ReleaseJournal(f.root);
    for (const revision of [1, 2]) {
      await f.journal.withTransaction((state) => {
        state.bindings.current = { revision };
      });
      expect((await fs.stat(`${f.journal.file}-wal`)).size).toBeGreaterThan(0);
      expect(reader.readExisting((state) => state.bindings.current)).toEqual({
        revision,
      });
    }
    expect(() =>
      reader.readExisting((state) => {
        state.bindings.forbidden = true;
      }),
    ).toThrow("Invalid registry write");
    expect(
      reader.readExisting((state) => state.bindings.forbidden),
    ).toBeUndefined();
  } finally {
    writer.close();
  }
});

it("does not create missing registry directories or files for an existing-data read", async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "existing-registry-"));
  const root = path.join(parent, "missing");
  expect(() =>
    new ReleaseJournal(root).readExisting((state) => state.active),
  ).toThrow();
  expect(await fs.readdir(parent)).toEqual([]);
});

it("does not repair a partial schema through an existing-data read", async () => {
  const f = await installation();
  const database = new DatabaseSync(f.journal.file);
  try {
    database.exec("DROP TABLE protection_roots");
  } finally {
    database.close();
  }
  expect(() =>
    new ReleaseJournal(f.root).readExisting(
      (state) => state.handoffs["original-bootstrap"],
    ),
  ).toThrow("partial or foreign");
  const inspected = new DatabaseSync(f.journal.file, { readOnly: true });
  try {
    expect(
      inspected
        .prepare("SELECT name FROM sqlite_schema WHERE name='protection_roots'")
        .get(),
    ).toBeUndefined();
  } finally {
    inspected.close();
  }
});

it("keeps the actual existing-data SQLite connection readonly", async () => {
  const f = await installation();
  const prepare = DatabaseSync.prototype.prepare;
  let attempted = false;
  const inspection = vi
    .spyOn(DatabaseSync.prototype, "prepare")
    .mockImplementation(function (sql) {
      if (sql === "SELECT id,payload FROM metadata") {
        attempted = true;
        this.exec("CREATE TABLE forbidden(value)");
      }
      return prepare.call(this, sql);
    });
  expect(() => f.journal.readExisting((state) => state.active)).toThrow(
    /readonly/,
  );
  inspection.mockRestore();
  expect(attempted).toBe(true);
  const database = new DatabaseSync(f.journal.file, { readOnly: true });
  try {
    expect(
      database
        .prepare("SELECT name FROM sqlite_schema WHERE name='forbidden'")
        .get(),
    ).toBeUndefined();
  } finally {
    database.close();
  }
});

it("preserves readonly query, rollback and close failures in encounter order", async () => {
  const f = await installation();
  const prepare = DatabaseSync.prototype.prepare;
  const exec = DatabaseSync.prototype.exec;
  const close = DatabaseSync.prototype.close;
  let closed = 0;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(
    function (sql) {
      if (sql === "SELECT id,payload FROM metadata") throw false;
      return prepare.call(this, sql);
    },
  );
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (sql) {
    const result = exec.call(this, sql);
    if (sql === "ROLLBACK") throw 0;
    return result;
  });
  vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function () {
    close.call(this);
    closed++;
    throw undefined;
  });
  let failure;
  try {
    new ReleaseJournal(f.root).readExisting(
      (state) => state.handoffs["original-bootstrap"],
    );
  } catch (error) {
    failure = error;
  }
  expect(closed).toBe(1);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([false, 0, undefined]);
  expect(failure.cause).toBe(false);
});

it.each([undefined, null, false, 0, ""])(
  "retains a primitive readonly close failure %s",
  async (reason) => {
    const f = await installation();
    const close = DatabaseSync.prototype.close;
    vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function () {
      close.call(this);
      throw reason;
    });
    let rejected = false;
    try {
      new ReleaseJournal(f.root).readExisting((state) => state.active);
    } catch (error) {
      rejected = true;
      expect(error).toBe(reason);
    }
    expect(rejected).toBe(true);
  },
);

it("uses actual fixed helper reception and a durable same-journal handoff before acknowledging sole custody", async () => {
  const source = lockActor();
  const f = await installation(source);
  const { runBootstrapHelper: helperEntry } = await source.source(
    "bootstrap-entry.mjs",
  );
  const target = { ...f.custody.identity, hostInstanceId: "helper" };
  await f.journal.withTransaction((state) => {
    Object.assign(state.handoffs["original-bootstrap"], {
      stage: "reserved",
      deadlineMs: 1000,
      helper: { stage: "placed", identity: target },
    });
  });
  const next = { epoch: 1, identity: target, transferId: "transfer" };
  const parent = source.actor;
  const messages = [];
  let delegation;
  parent.send = (message, done) => {
    messages.push(message.type);
    done?.();
    if (message.type === "cloudx-bootstrap-lock-ack") {
      delegation = f.journal
        .delegateOriginalMutator(next, (state) => {
          state.handoffs["original-bootstrap"].mutator = next;
          state.handoffs["original-bootstrap"].stage = "helper-custody";
        })
        .then(() =>
          parent.emit("message", {
            type: "cloudx-bootstrap-mutator-commit",
            transfer: f.reference,
            mutator: next,
          }),
        );
    }
  };
  const running = helperEntry();
  parent.emit(
    "message",
    {
      type: "cloudx-bootstrap-lock-offer",
      root: f.root,
      transfer: f.reference,
      nonce: "a".repeat(64),
      source: f.custody.identity,
      target,
    },
    source.state.servers[0],
  );
  const helper = await running;
  await delegation;
  expect(messages).toEqual([
    "cloudx-bootstrap-lock-ack",
    "cloudx-bootstrap-mutator-ready",
  ]);
  await helper.journal.withTransaction((state) => {
    state.bindings.helper = { accepted: true };
  });
  expect((await helper.journal.read()).bindings.helper).toEqual({
    accepted: true,
  });
  expect(parent.listenerCount("message")).toBe(0);
});

it("preserves an original transaction failure together with lock-close failure while retaining its dependency roots", async () => {
  const f = await installation();
  const root = `sha256:${"a".repeat(64)}`;
  await f.journal.withTransaction((state) => {
    state.leases.retained = {
      id: "retained",
      kind: "pending",
      components: [root],
      consumer: { transferId: "transfer" },
    };
  });
  const primary = new Error("original callback failed"),
    closeFailure = new Error("transaction lock close failed");
  fake.transactionCloseFailure = closeFailure;
  const failure = await f.journal
    .withTransaction((state) => {
      delete state.leases.retained;
      throw primary;
    })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([primary, closeFailure]);
  expect(failure.cause).toBe(primary);
  expect((await f.journal.read()).leases.retained.components).toEqual([root]);
  expect(fake.servers[0].listening).toBe(true);
});

it("preserves primary, rollback, and close failures in order without treating cleanup as settlement", async () => {
  const f = await installation();
  const primary = new Error("original admission failed"),
    rollback = new Error("rollback outcome unknown"),
    closeFailure = new Error("lock close failed");
  const execute = DatabaseSync.prototype.exec;
  const execSpy = vi
    .spyOn(DatabaseSync.prototype, "exec")
    .mockImplementation(function (sql) {
      const result = execute.call(this, sql);
      if (sql === "ROLLBACK") throw rollback;
      return result;
    });
  fake.transactionCloseFailure = closeFailure;
  const failure = await f.journal
    .withTransaction((state) => {
      state.bindings.uncommitted = { effect: "forbidden" };
      throw primary;
    })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([primary, rollback, closeFailure]);
  execSpy.mockRestore();
  expect((await f.journal.read()).bindings.uncommitted).toBeUndefined();
  expect(fake.servers[0].listening).toBe(true);
});

it.each([undefined, 0, false])(
  "preserves a falsey original failure %s when transaction lock close also fails",
  async (primary) => {
    const f = await installation();
    const cleanup = new Error("transaction lock close failed");
    fake.transactionCloseFailure = cleanup;
    const failure = await f.journal
      .withTransaction(() => {
        throw primary;
      })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([primary, cleanup]);
    expect(failure.cause).toBe(primary);
    expect(fake.servers[0].listening).toBe(true);
  },
);
