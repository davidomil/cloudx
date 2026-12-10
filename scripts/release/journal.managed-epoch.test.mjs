import fs from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseJournal } from "./journal.mjs";
import { assertManagedRestartGrant } from "./installation-restart-reconciler.mjs";
import {
  managedEpochFixture,
  releaseEpochFixture,
  logicalRows,
  epochBootTarget,
} from "./fixtures/managed-epoch-source.mjs";

const resources = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const resource of resources.splice(0).reverse())
    await releaseEpochFixture(resource);
});

it("reads state and storage in the same original SQL transaction while another writer commits", async () => {
  const fixture = await managedEpochFixture(resources);
  const writer = fixture.retainWriter();
  const before = snapshot(fixture.journal);
  const during = fixture.journal.readManagedEpochSnapshot(
    (state, storageDigest) => {
      writer.exec(
        `INSERT INTO protection_roots VALUES('concurrent','held','${epochBootTarget}')`,
      );
      expect(state.revision).toBe(before.state.revision);
      return storageDigest;
    },
  );
  expect(during).toBe(before.storageDigest);
  expect(snapshot(fixture.journal).storageDigest).not.toBe(
    before.storageDigest,
  );
});

it("refuses asynchronous readers, linked/foreign registries and missing inputs without creating a registry", async () => {
  const { journal } = await managedEpochFixture(resources);
  expect(() => journal.readManagedEpochSnapshot(async () => 1)).toThrow(
    /synchronous/,
  );
  await fs.chmod(journal.file, 0o644);
  expect(() => snapshot(journal)).toThrow(/private/);
  await fs.chmod(journal.file, 0o600);
  await fs.rename(journal.file, `${journal.file}.original`);
  await fs.symlink(`${journal.file}.original`, journal.file);
  expect(() => snapshot(journal)).toThrow();
  await fs.rm(journal.file);
  expect(() => snapshot(journal)).toThrow();
  await expect(fs.stat(journal.file)).rejects.toMatchObject({ code: "ENOENT" });
});

for (const outcome of [
  "rollback",
  "unknown committed",
  "committed cleanup failure",
])
  it(`keeps ${outcome} epoch unbound and the genuine grant consumed`, async () => {
    const fixture = await managedEpochFixture(resources);
    const allocation = await fixture.acquire();
    const before = logicalRows(fixture.journal);
    const journal = new ReleaseJournal(fixture.journal.root);
    const exec = DatabaseSync.prototype.exec;
    let committed = false;
    if (outcome === "committed cleanup failure") {
      const close = DatabaseSync.prototype.close;
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
        function (sql) {
          const result = exec.call(this, sql);
          if (sql === "COMMIT") committed = true;
          return result;
        },
      );
      vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function () {
        close.call(this);
        if (committed) throw Error("injected original SQLite close failure");
      });
    } else
      vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(
        function (sql) {
          if (sql === "COMMIT") {
            if (outcome === "unknown committed") exec.call(this, sql);
            throw Error("injected original SQLite commit failure");
          }
          return exec.call(this, sql);
        },
      );
    await expect(journal.beginManagedEpoch(allocation)).rejects.toThrow(
      /injected original SQLite/,
    );
    vi.restoreAllMocks();
    if (outcome === "rollback") expect(logicalRows(journal)).toEqual(before);
    else
      expect(
        journal.readExisting((state) => state.handoffs["managed-host"].stage),
      ).toBe("coordinator-custody");
    await expect(
      assertManagedRestartGrant(allocation.grant, {
        custody: allocation.custody,
      }),
    ).rejects.toThrow(/consumed|unused/);
    await expect(journal.beginManagedEpoch(allocation)).rejects.toThrow(/once/);
    expect(() =>
      journal.bindOriginalMutator(allocation.custody, { epoch: 8 }),
    ).toThrow(/once/);
    await expect(journal.withTransaction(() => {})).rejects.toThrow(/unbound/);
    allocation.custody.assertHeld();
  });

it("keeps a committed epoch unbound when closing the original transaction authority is unknown", async () => {
  const fixture = await managedEpochFixture(resources);
  const allocation = await fixture.acquire();
  const journal = new ReleaseJournal(fixture.journal.root);
  const close = net.Server.prototype.close;
  vi.spyOn(net.Server.prototype, "close").mockImplementation(function (done) {
    return close.call(this, (error) =>
      done(error ?? Error("injected original authority close failure")),
    );
  });
  await expect(journal.beginManagedEpoch(allocation)).rejects.toThrow(
    "injected original authority close failure",
  );
  vi.restoreAllMocks();
  expect(
    journal.readExisting((state) => state.handoffs["managed-host"].stage),
  ).toBe("coordinator-custody");
  await expect(journal.withTransaction(() => {})).rejects.toThrow(/unbound/);
  allocation.custody.assertHeld();
});

it("does not bind a committed epoch to a replacement root created during owned cleanup", async () => {
  const fixture = await managedEpochFixture(resources);
  const allocation = await fixture.acquire();
  const journal = new ReleaseJournal(fixture.journal.root);
  const retained = `${journal.root}.retained`;
  const close = net.Server.prototype.close;
  vi.spyOn(net.Server.prototype, "close").mockImplementation(function (done) {
    return close.call(this, (error) => {
      void fs
        .rename(journal.root, retained)
        .then(() => fs.mkdir(journal.root, { mode: 0o700 }))
        .then(() => done(error), done);
    });
  });
  await expect(journal.beginManagedEpoch(allocation)).rejects.toThrow(
    /identity changed/,
  );
  vi.restoreAllMocks();
  await expect(fs.stat(`${retained}/registry.sqlite`)).resolves.toBeTruthy();
  await expect(fs.stat(journal.file)).rejects.toMatchObject({ code: "ENOENT" });
  expect(() =>
    journal.bindOriginalMutator(allocation.custody, { epoch: 8 }),
  ).toThrow(/once/);
});

it("bounds every stored row before parsing even an unrelated malformed metadata value", async () => {
  const fixture = await managedEpochFixture(resources);
  fixture.journal.withDatabase((db) =>
    db
      .prepare("INSERT INTO metadata VALUES(?,?)")
      .run("oversized-unknown", "x".repeat(8 * 1024 * 1024 + 1)),
  );
  expect(() => snapshot(fixture.journal)).toThrow(/metadata budget/);
});

it("refuses a pending coordinator checkpoint as a new final managed checkpoint", async () => {
  const fixture = await managedEpochFixture(resources);
  fixture.journal.withDatabase((db) =>
    db
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='managed-host'",
      )
      .run(
        JSON.stringify({
          schema: 1,
          kind: "managed-epoch",
          stage: "coordinator-custody",
          reconciliationId: "interrupted",
          mode: "cold-boot",
          previousCheckpoint: fixture.checkpoint,
          mutator: fixture.mutator,
        }),
      ),
  );
  await expect(fixture.acquire()).rejects.toThrow(/checkpoint|adoption/);
});

it("refuses foreign schema mutation without executing a trigger or adopting an ordinary writer", async () => {
  const fixture = await managedEpochFixture(resources);
  fixture.journal.withDatabase((db) =>
    db.exec(
      "CREATE TRIGGER foreign_epoch AFTER UPDATE ON records BEGIN DELETE FROM protection_roots; END",
    ),
  );
  const allocation = await fixture.acquire();
  const before = logicalRows(fixture.journal);
  await expect(
    new ReleaseJournal(fixture.journal.root).beginManagedEpoch(allocation),
  ).rejects.toThrow(/schema|triggers/);
  expect(logicalRows(fixture.journal)).toEqual(before);
});

it("does not accept completed as an alternative to the one canonical complete contract", async () => {
  const fixture = await managedEpochFixture(resources);
  fixture.journal.withDatabase((db) =>
    db
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
      )
      .run(JSON.stringify({ ...fixture.bootstrap, stage: "completed" })),
  );
  await expect(fixture.acquire()).rejects.toThrow(/checkpoint|adoption/);
});

it("never adopts an old complete label without the exact new managed topology and service binding", async () => {
  const fixture = await managedEpochFixture(resources);
  const legacy = { ...fixture.bootstrap };
  delete legacy.bootstrap;
  delete legacy.helper;
  fixture.journal.withDatabase((db) =>
    db
      .prepare(
        "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
      )
      .run(JSON.stringify(legacy)),
  );
  await expect(fixture.acquire()).rejects.toThrow(
    /checkpoint|managed|topology/,
  );
});
const snapshot = (journal) =>
  journal.readManagedEpochSnapshot((state, storageDigest) => ({
    state: JSON.parse(JSON.stringify(state)),
    storageDigest,
  }));

it("reads a stable ordered logical storage digest without initialization or writes", async () => {
  const { journal } = await managedEpochFixture(resources);
  journal.initialize = () => {
    throw Error("Managed reads must not initialize");
  };
  const before = logicalRows(journal);
  const first = snapshot(journal);
  expect(first.storageDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(snapshot(journal)).toEqual(first);
  expect(first.state.revision).toBe(11);
  expect(logicalRows(journal)).toEqual(before);
  expect(() =>
    journal.readManagedEpochSnapshot(() => {
      throw Error("reader failed");
    }),
  ).toThrow("reader failed");
  expect(snapshot(journal)).toEqual(first);
});

for (const [name, sql] of [
  [
    "protection roots",
    `INSERT INTO protection_roots VALUES('late','held','${epochBootTarget}')`,
  ],
  ["manifests", `UPDATE manifests SET payload='{"changed":true}'`],
  [
    "record stage",
    "UPDATE records SET stage='different' WHERE collection='leases'",
  ],
  ["record digest", "UPDATE records SET digest=NULL WHERE collection='leases'"],
  [
    "unknown metadata",
    "UPDATE metadata SET payload='false' WHERE id='private-evidence'",
  ],
  ["logical schema", "CREATE INDEX additional_evidence ON records(stage)"],
])
  it(`includes committed WAL-only ${name} invisible to the ordinary state snapshot`, async () => {
    const fixture = await managedEpochFixture(resources);
    const writer = fixture.retainWriter();
    const before = snapshot(fixture.journal);
    const main = await fs.readFile(fixture.journal.file);
    writer.exec(sql);
    const after = snapshot(fixture.journal);
    expect(after.state).toEqual(before.state);
    expect(after.storageDigest).not.toBe(before.storageDigest);
    expect(await fs.readFile(fixture.journal.file)).toEqual(main);
  });

for (const mode of ["cold-boot", "sealed-restart"])
  it(`commits one closed ${mode} epoch delta and binds only the successful new writer`, async () => {
    const fixture = await managedEpochFixture(resources, mode);
    const allocation = await fixture.acquire();
    const before = logicalRows(fixture.journal);
    const journal = new ReleaseJournal(fixture.journal.root);
    journal.initialize = () => {
      throw Error("Epoch writes must not initialize");
    };
    const transition = await journal.beginManagedEpoch(allocation);
    expect(transition).toEqual({
      mode,
      previous: fixture.mutator,
      next: {
        epoch: 8,
        transferId: allocation.grant.reconciliationId,
        identity: allocation.custody.identity,
      },
    });
    const after = logicalRows(journal);
    const expected = structuredClone(before);
    expected.metadata.find((row) => row.id === "revision").payload = "12";
    expected.records.find(
      (row) => row.collection === "handoffs" && row.id === "original-bootstrap",
    ).payload = JSON.stringify({
      ...fixture.bootstrap,
      mutator: transition.next,
    });
    const pending = expected.records.find(
      (row) => row.collection === "handoffs" && row.id === "managed-host",
    );
    pending.payload = JSON.stringify({
      schema: 1,
      kind: "managed-epoch",
      stage: "coordinator-custody",
      reconciliationId: allocation.grant.reconciliationId,
      mode,
      previousCheckpoint: fixture.checkpoint,
      mutator: transition.next,
    });
    pending.stage = "coordinator-custody";
    expect(after).toEqual(expected);
    expect(Object.isFrozen(transition)).toBe(true);
    await expect(journal.beginManagedEpoch(allocation)).rejects.toThrow(
      /once|bound|consumed/,
    );
    await expect(
      new ReleaseJournal(journal.root).withTransaction(() => {}),
    ).rejects.toThrow(/unbound/);
    journal.initialize = ReleaseJournal.prototype.initialize;
    await journal.withTransaction((state) => {
      state.domains["new-writer"] = { epoch: 8 };
    });
    expect(
      journal.readExisting((state) => state.domains["new-writer"]),
    ).toEqual({ epoch: 8 });
  });

it("rejects a copied grant and arbitrary callback without touching any original data", async () => {
  const fixture = await managedEpochFixture(resources);
  const allocation = await fixture.acquire();
  const before = logicalRows(fixture.journal);
  await expect(
    new ReleaseJournal(fixture.journal.root).beginManagedEpoch({
      ...allocation,
      grant: { ...allocation.grant },
    }),
  ).rejects.toThrow(/opaque|original/);
  await expect(
    new ReleaseJournal(fixture.journal.root).beginManagedEpoch({
      ...allocation,
      change() {
        throw Error("must not run");
      },
    }),
  ).rejects.toThrow(/exact|closed/);
  expect(logicalRows(fixture.journal)).toEqual(before);
});

for (const [name, sql] of [
  [
    "protection root",
    `INSERT INTO protection_roots VALUES('late','held','${epochBootTarget}')`,
  ],
  ["manifest", "UPDATE manifests SET payload='false'"],
  ["record index", "UPDATE records SET stage='late' WHERE collection='leases'"],
])
  it(`refuses a genuine grant after a retained writer commits a WAL-only ${name} change`, async () => {
    const fixture = await managedEpochFixture(resources);
    const writer = fixture.retainWriter();
    const allocation = await fixture.acquire();
    const main = await fs.readFile(fixture.journal.file);
    writer.exec(sql);
    const afterDrift = logicalRows(fixture.journal);
    expect(await fs.readFile(fixture.journal.file)).toEqual(main);
    await expect(
      new ReleaseJournal(fixture.journal.root).beginManagedEpoch(allocation),
    ).rejects.toThrow(/snapshot|changed|digest/);
    expect(logicalRows(fixture.journal)).toEqual(afterDrift);
    await expect(
      assertManagedRestartGrant(allocation.grant, {
        custody: allocation.custody,
      }),
    ).rejects.toThrow();
    allocation.custody.assertHeld();
  });
