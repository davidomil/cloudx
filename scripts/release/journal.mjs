import fs from "node:fs/promises";
import {
  constants,
  openSync,
  fstatSync,
  lstatSync,
  realpathSync,
  closeSync,
} from "node:fs";
import path from "node:path";
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { assert, digestPattern, canonicalJson } from "./manifest.mjs";
import { originalMutatorBinding } from "./installation-lock.mjs";
import { DatabaseSync } from "node:sqlite";
import { IndexedRecords } from "./indexed-records.mjs";
export {
  dependencyRoots,
  findPreparedManifest,
  findOperationByDigest,
  unfinishedOperation,
  operationPage,
} from "./indexed-records.mjs";

const transactionQueues = new Map();
const transactionContext = new AsyncLocalStorage();
async function serializeOwnedTransactions(key, change) {
  assert(
    transactionContext.getStore() !== key,
    "Nested installation transactions are not supported.",
  );
  const previous = transactionQueues.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  transactionQueues.set(key, current);
  await previous;
  try {
    return await transactionContext.run(key, change);
  } finally {
    release();
    if (transactionQueues.get(key) === current) transactionQueues.delete(key);
  }
}

export async function trustedDirectory(directory) {
  const resolved = path.resolve(directory);
  await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
  assert(
    (await fs.realpath(resolved)) === resolved,
    "Installation paths must not contain symbolic links.",
  );
  const stat = await fs.lstat(resolved);
  assert(
    stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o022),
    "Installation directory must be owned and private to the installation user.",
  );
  return resolved;
}
function throwWriteErrors(errors) {
  const [failure] = errors;
  if (errors.length === 1) throw failure;
  throw Object.assign(
    new AggregateError(
      errors,
      `${failure?.message ?? failure}; atomic-write close or owned-temporary cleanup also failed.`,
      { cause: failure },
    ),
    { code: failure?.code },
  );
}
export async function syncDirectory(directory) {
  const handle = await fs.open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const errors = [];
  try {
    await handle.sync();
  } catch (error) {
    errors.push(error);
  }
  try {
    await handle.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throwWriteErrors(errors);
}
async function requireOwnedTemporary(temporary, identity) {
  const current = await fs.lstat(temporary, { bigint: true });
  assert(
    identity?.isFile() &&
      identity.nlink === 1n &&
      current.isFile() &&
      current.nlink === 1n &&
      current.dev === identity.dev &&
      current.ino === identity.ino &&
      current.uid === identity.uid,
    "Atomic-write temporary ownership changed or is unknown; preserve the path.",
  );
}

/** @internal Shared byte writer for private checkpoints and read-only candidate controls. */
export async function writeDurableFile(file, serialized, mode) {
  assert(mode === 0o600 || mode === 0o644, "Unsupported durable file mode.");
  const temporary = `${file}.${randomUUID()}.tmp`;
  // Failed exclusive creation gives this invocation no removal authority.
  const handle = await fs.open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    mode,
  );
  let identity,
    closeAttempted = false,
    published = false;
  try {
    identity = await handle.stat({ bigint: true });
    await handle.writeFile(serialized);
    await handle.chmod(mode);
    await handle.sync();
    closeAttempted = true;
    await handle.close();
    await requireOwnedTemporary(temporary, identity);
    await fs.rename(temporary, file);
    published = true;
    await syncDirectory(path.dirname(file));
  } catch (failure) {
    const errors = [failure];
    if (!closeAttempted) {
      try {
        await handle.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (!published) {
      try {
        // These writers use private directories and cooperating unique names.
        // lstat/unlink is not an atomic defense against hostile same-user renames.
        await requireOwnedTemporary(temporary, identity);
        await fs.unlink(temporary);
      } catch (error) {
        if (error.code !== "ENOENT") errors.push(error);
      }
    }
    throwWriteErrors(errors);
  }
}
export async function writeDurableJson(file, value) {
  await writeDurableFile(file, `${JSON.stringify(value)}\n`, 0o600);
}
const metadata = (db) => {
  const rows = db.prepare("SELECT id,payload FROM metadata").all();
  const values = Object.fromEntries(
    rows.map((row) => [row.id, JSON.parse(row.payload)]),
  );
  return { revision: values.revision ?? 0, active: values.active ?? null };
};

function managedStorageDigest(db) {
  const hash = createHash("sha256");
  for (const [table, columns, order] of [
    ["sqlite_schema", "type,name,tbl_name,sql", "type,name,tbl_name"],
    ["metadata", "id,payload", "id"],
    ["records", "collection,id,payload,stage,digest", "collection,id"],
    ["protection_roots", "source,id,digest", "source,id,digest"],
    ["manifests", "digest,payload", "digest"],
  ]) {
    hash.update(`${JSON.stringify([table, columns])}\n`);
    for (const row of db
      .prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)
      .iterate()) {
      const values = Object.values(row);
      assert(
        values.every(
          (value) =>
            value === null ||
            (typeof value === "string" &&
              Buffer.byteLength(value) <= 8 * 1024 * 1024),
        ),
        "Managed registry row exceeds its metadata budget.",
      );
      hash.update(`${JSON.stringify(values)}\n`);
    }
  }
  return `sha256:${hash.digest("hex")}`;
}

function managedMetadata(db) {
  const values = {};
  for (const row of db
    .prepare(
      "SELECT id,payload FROM metadata WHERE id IN ('revision','active') ORDER BY id",
    )
    .iterate()) {
    assert(
      Buffer.byteLength(row.payload) <= 8 * 1024 * 1024,
      "Managed registry metadata exceeds its budget.",
    );
    values[row.id] = JSON.parse(row.payload);
  }
  return { revision: values.revision ?? 0, active: values.active ?? null };
}

const managedFileIdentity = (value) =>
  [value.dev, value.ino, value.uid, value.mode, value.nlink]
    .map(String)
    .join(":");
const managedRootIdentity = (value) =>
  [value.dev, value.ino, value.uid, value.mode].map(String).join(":");

function assertManagedSchema(db) {
  const expected = {
    metadata:
      "CREATE TABLE metadata(id TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT",
    records:
      "CREATE TABLE records(collection TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,stage TEXT,digest TEXT,PRIMARY KEY(collection,id)) STRICT",
    protection_roots:
      "CREATE TABLE protection_roots(source TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(source,id,digest)) STRICT",
    manifests:
      "CREATE TABLE manifests(digest TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT",
    operation_stage:
      "CREATE INDEX operation_stage ON records(collection,stage)",
    record_digest: "CREATE INDEX record_digest ON records(collection,digest)",
    protected_digest:
      "CREATE INDEX protected_digest ON protection_roots(digest)",
  };
  const actual = Object.fromEntries(
    db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name",
      )
      .iterate()
      .map((row) => [row.name, row.sql]),
  );
  assert(
    canonicalJson(actual) === canonicalJson(expected),
    "Managed epoch requires the exact existing registry schema without foreign triggers or adoption.",
  );
}

export class ReleaseJournal {
  #mutator;
  #delegation;
  #managedEpochUsed = false;
  constructor(root) {
    root = path.resolve(root);
    Object.defineProperties(this, {
      root: { value: root, enumerable: true },
      file: { value: path.join(root, "registry.sqlite"), enumerable: true },
    });
    this.metrics = { reads: {}, writes: {}, enumerations: {} };
  }
  bindOriginalMutator(custody, { epoch }) {
    assert(
      !this.#mutator &&
        !this.#managedEpochUsed &&
        Number.isSafeInteger(epoch) &&
        epoch >= 0,
      "Bind the original installation mutator exactly once at its durable epoch.",
    );
    const original = originalMutatorBinding(custody);
    assert(
      original.root === this.root,
      "Original lock custody belongs to another installation.",
    );
    original.assertHeld();
    this.#mutator = { ...original, epoch, custody };
  }
  assertOriginalMutator(state) {
    assert(arguments.length === 1 && this.#mutator && !this.#delegation &&
      state?.handoffs?.["original-bootstrap"]?.mutator,
    "One original privately bound mutator checkpoint outside delegation is required.");
    this.#assertMutator(state);
  }
  async delegateOriginalMutator(next, change) {
    assert(
      this.#mutator &&
        !this.#delegation &&
        typeof change === "function" &&
        next?.epoch === this.#mutator.epoch + 1 &&
        next.transferId &&
        next.identity &&
        canonicalJson(next.identity) !== canonicalJson(this.#mutator.identity),
      "Original sole-mutator delegation requires one exact successor epoch and identity.",
    );
    this.#delegation = structuredClone(next);
    try {
      return await this.#withTransaction(change, this.#delegation);
    } finally {
      // A failed commit can be unknown. Never authorize the old writer to replay it.
      this.#mutator.custody.revokeAfterDelegation();
      this.#delegation = undefined;
    }
  }
  #assertMutator(state, delegation, after = false) {
    const current = state.handoffs["original-bootstrap"]?.mutator;
    if (!current && !this.#mutator) return;
    this.#mutator?.assertHeld();
    assert(
      this.#mutator,
      "Durable installation custody refuses an unbound journal writer.",
    );
    const expected = after && delegation ? delegation : this.#mutator;
    if (!current && !after) return; // First reservation still requires the original held lock.
    assert(
      current &&
        current.epoch === expected.epoch &&
        canonicalJson(current.identity) === canonicalJson(expected.identity) &&
        (!delegation || !after || current.transferId === expected.transferId),
      "Original installation sole-mutator custody changed or is unknown.",
    );
  }
  async initialize() {
    await trustedDirectory(this.root);
    try {
      await fs.lstat(path.join(this.root, "journal.json"));
      throw new Error(
        "An unsupported prototype journal requires explicit adoption before creating a registry.",
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const handle = await fs.open(
      this.file,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = await handle.stat();
      assert(
        stat.isFile() &&
          stat.nlink === 1 &&
          stat.uid === process.getuid() &&
          !(stat.mode & 0o077),
        "Registry must be a private owned regular file.",
      );
    } finally {
      await handle.close();
    }
    const inspection = new DatabaseSync(this.file, { readOnly: true });
    let tables;
    try {
      tables = inspection
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((row) => row.name)
        .sort();
    } finally {
      inspection.close();
    }
    if (tables.length) {
      assert(
        canonicalJson(tables) ===
          canonicalJson([
            "manifests",
            "metadata",
            "protection_roots",
            "records",
          ]),
        "The existing registry schema is partial or foreign; explicit reconciliation is required before writes.",
      );
      return; // Existing readers never create, repair, or alter a delegated registry.
    }
    this.withDatabase((db) =>
      db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA wal_autocheckpoint=256;
      PRAGMA journal_size_limit=1048576;
      CREATE TABLE IF NOT EXISTS metadata(id TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS records(collection TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,stage TEXT,digest TEXT,PRIMARY KEY(collection,id)) STRICT;
      CREATE INDEX IF NOT EXISTS operation_stage ON records(collection,stage);
      CREATE INDEX IF NOT EXISTS record_digest ON records(collection,digest);
      CREATE TABLE IF NOT EXISTS protection_roots(source TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(source,id,digest)) STRICT;
      CREATE INDEX IF NOT EXISTS protected_digest ON protection_roots(digest);
      CREATE TABLE IF NOT EXISTS manifests(digest TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT;
    `),
    );
  }
  withDatabase(read) {
    const db = new DatabaseSync(this.file, { timeout: 0 });
    try {
      return read(db);
    } finally {
      db.close();
    }
  }
  async readActive() {
    assert(
      (await fs.realpath(this.root)) === this.root,
      "Installation paths must not contain symbolic links.",
    );
    const directory = await fs.lstat(this.root);
    assert(
      directory.isDirectory() &&
        directory.uid === process.getuid() &&
        !(directory.mode & 0o022),
      "Installation directory must be owned and private to the installation user.",
    );
    const handle = await fs.open(
      this.file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      assert(
        stat.isFile() &&
          stat.nlink === 1 &&
          stat.uid === process.getuid() &&
          !(stat.mode & 0o077),
        "Registry must be a private owned regular file.",
      );
    } finally {
      await handle.close();
    }
    const db = new DatabaseSync(this.file, { readOnly: true });
    try {
      return metadata(db).active;
    } finally {
      db.close();
    }
  }
  async read() {
    await this.initialize();
    const snapshot = this.withDatabase(metadata);
    const query = (read) =>
      this.withDatabase((db) => {
        db.exec("BEGIN");
        try {
          assert(
            metadata(db).revision === snapshot.revision,
            "Registry view changed; read a new view.",
          );
          return read(db);
        } finally {
          db.exec("ROLLBACK");
        }
      });
    return new IndexedRecords(query, this.metrics).state(snapshot);
  }
  /** Read existing data in one readonly transaction without initializing a registry. */
  readExisting(read) {
    return this.#readExisting(read, false);
  }
  readManagedEpochSnapshot(read) {
    assert(
      typeof read === "function",
      "An exact synchronous managed snapshot reader is required.",
    );
    const directory = lstatSync(this.root);
    assert(
      realpathSync(this.root) === this.root &&
        directory.isDirectory() &&
        directory.uid === process.getuid() &&
        !(directory.mode & 0o022),
      "Managed snapshots require the original private owned installation root.",
    );
    const descriptor = openSync(
      this.file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const errors = [];
    let result;
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      const identity = (value) =>
        [value.dev, value.ino, value.mode, value.uid, value.nlink]
          .map(String)
          .join(":");
      assert(
        opened.isFile() &&
          opened.nlink === 1n &&
          opened.uid === BigInt(process.getuid()) &&
          !(opened.mode & 0o077n) &&
          opened.size > 0n &&
          opened.size <= 64n * 1024n ** 2n,
        "Managed snapshots require the bounded private original existing registry.",
      );
      result = this.#readExisting(read, true);
      assert(
        identity(opened) ===
          identity(fstatSync(descriptor, { bigint: true })) &&
          identity(opened) === identity(lstatSync(this.file, { bigint: true })),
        "Original registry identity changed during managed snapshot.",
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      closeSync(descriptor);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(
        errors,
        "Managed snapshot or original file cleanup failed.",
        { cause: errors[0] },
      );
    return result;
  }
  #readExisting(read, managed) {
    const db = new DatabaseSync(this.file, { readOnly: true, timeout: 0 });
    const errors = [];
    let begun = false,
      result;
    try {
      db.exec("BEGIN");
      begun = true;
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((row) => row.name)
        .sort();
      assert(
        canonicalJson(tables) ===
          canonicalJson([
            "manifests",
            "metadata",
            "protection_roots",
            "records",
          ]),
        "The existing registry schema is partial or foreign; explicit reconciliation is required before writes.",
      );
      const storageDigest = managed ? managedStorageDigest(db) : undefined;
      const state = new IndexedRecords(
        (query) => query(db),
        this.metrics,
      ).state(managed ? managedMetadata(db) : metadata(db));
      result = managed ? read(state, storageDigest) : read(state);
      if (managed)
        assert(
          !result || typeof result.then !== "function",
          "Managed snapshot readers must finish in the original synchronous transaction.",
        );
    } catch (error) {
      errors.push(error);
    }
    if (begun) {
      try {
        db.exec("ROLLBACK");
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      db.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(
        errors,
        "Existing registry read and cleanup failed.",
        { cause: errors[0] },
      );
    return result;
  }
  async beginManagedEpoch(input) {
    assert(
      input && Object.keys(input).sort().join() === "custody,grant",
      "Managed epoch requires the exact closed grant and custody input, without a reducer.",
    );
    assert(
      !this.#mutator && !this.#managedEpochUsed,
      "A managed epoch can bind an unbound journal only once.",
    );
    this.#managedEpochUsed = true;
    const { grant, custody } = input;
    const original = originalMutatorBinding(custody);
    assert(
      original.root === this.root && grant?.root === this.root,
      "Managed epoch grant and original custody belong to another installation.",
    );
    const { assertManagedRestartGrant, consumeManagedRestartGrant } =
      await import("./installation-restart-reconciler.mjs");
    await assertManagedRestartGrant(grant, { custody });
    assert(
      process.platform === "linux" &&
        (await fs.realpath(this.root)) === this.root,
      "Managed epoch requires the exact original Linux installation root.",
    );
    const key = createHash("sha256")
      .update(`${process.getuid()}:${this.root}`)
      .digest("hex");
    const rootIdentity = managedRootIdentity(
      await fs.lstat(this.root, { bigint: true }),
    );
    let registryIdentity;
    const transition = await serializeOwnedTransactions(key, async () => {
      const authority = net.createServer((socket) => socket.destroy());
      let authorityFailure;
      authority.on("close", () => {
        authorityFailure ??= new Error(
          "Original managed transaction authority closed.",
        );
      });
      await new Promise((resolve, reject) => {
        authority.once("error", (error) => {
          authorityFailure = error;
          reject(error);
        });
        authority.listen(`\0cloudx-release-${key}`, resolve);
      });
      let db, handle, result;
      const errors = [];
      try {
        handle = await fs.open(
          this.file,
          constants.O_RDWR | constants.O_NOFOLLOW,
        );
        const opened = await handle.stat({ bigint: true });
        registryIdentity = managedFileIdentity(opened);
        assert(
          opened.isFile() &&
            opened.nlink === 1n &&
            opened.uid === BigInt(process.getuid()) &&
            !(opened.mode & 0o077n) &&
            opened.size > 0n &&
            opened.size <= 64n * 1024n ** 2n,
          "Managed epoch requires the private owned original existing registry.",
        );
        db = new DatabaseSync(this.file, { timeout: 0 });
        db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
        assertManagedSchema(db);
        const storageDigest = managedStorageDigest(db);
        const state = new IndexedRecords(
          (read) => read(db),
          this.metrics,
        ).state(managedMetadata(db));
        assert(
          Number.isSafeInteger(state.revision) &&
            state.revision >= 0 &&
            state.revision < Number.MAX_SAFE_INTEGER,
          "Managed epoch requires an exact bounded original registry revision.",
        );
        await assertManagedRestartGrant(grant, { custody });
        await custody.assertCurrent();
        assert(
          registryIdentity ===
            managedFileIdentity(await fs.lstat(this.file, { bigint: true })) &&
            registryIdentity ===
              managedFileIdentity(await handle.stat({ bigint: true })),
          "Original registry identity changed before managed epoch CAS.",
        );
        assert(
          !authorityFailure && authority.listening,
          "Original managed transaction authority changed before epoch CAS.",
        );
        const bootstrap = state.handoffs["original-bootstrap"];
        const previousCheckpoint = state.handoffs["managed-host"];
        result = consumeManagedRestartGrant(grant, {
          custody,
          state,
          storageDigest,
        });
        assert(
          canonicalJson(bootstrap.mutator) === canonicalJson(result.previous) &&
            result.next.epoch === result.previous.epoch + 1 &&
            canonicalJson(result.next.identity) ===
              canonicalJson(original.identity) &&
            result.next.transferId === grant.reconciliationId,
          "Managed epoch producer returned a different original successor.",
        );
        const pending = {
          schema: 1,
          kind: "managed-epoch",
          stage: "coordinator-custody",
          reconciliationId: grant.reconciliationId,
          mode: result.mode,
          previousCheckpoint,
          mutator: result.next,
        };
        const bootstrapPayload = JSON.stringify({
          ...bootstrap,
          mutator: result.next,
        });
        const pendingPayload = JSON.stringify(pending);
        assert(
          Buffer.byteLength(bootstrapPayload) <= 8 * 1024 * 1024 &&
            Buffer.byteLength(pendingPayload) <= 8 * 1024 * 1024,
          "Managed epoch delta exceeds its metadata budget.",
        );
        assert(
          db
            .prepare(
              "UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'",
            )
            .run(bootstrapPayload).changes === 1,
          "Original bootstrap row changed before managed epoch CAS.",
        );
        assert(
          db
            .prepare(
              "UPDATE records SET payload=?,stage=? WHERE collection='handoffs' AND id='managed-host'",
            )
            .run(pendingPayload, pending.stage).changes === 1,
          "Original managed checkpoint disappeared before epoch CAS.",
        );
        db.prepare(
          "INSERT INTO metadata(id,payload) VALUES('revision',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
        ).run(JSON.stringify(state.revision + 1));
        original.assertHeld();
        assert(
          !authorityFailure && authority.listening,
          "Original managed transaction authority changed before epoch commit.",
        );
        db.exec("COMMIT");
      } catch (error) {
        errors.push(error);
        try {
          if (db?.isTransaction) db.exec("ROLLBACK");
        } catch (rollbackError) {
          errors.push(rollbackError);
        }
      }
      try {
        db?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await handle?.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await new Promise((resolve, reject) =>
          authority.close((error) => (error ? reject(error) : resolve())),
        );
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length)
        throw new AggregateError(
          errors,
          "Managed epoch or original rollback/close failed; retain custody and all unknown evidence.",
          { cause: errors[0] },
        );
      return result;
    });
    await custody.assertCurrent();
    assert(
      rootIdentity ===
        managedRootIdentity(await fs.lstat(this.root, { bigint: true })) &&
        registryIdentity ===
          managedFileIdentity(await fs.lstat(this.file, { bigint: true })),
      "Original managed registry or root identity changed during epoch cleanup.",
    );
    original.assertHeld();
    this.#mutator = { ...original, epoch: transition.next.epoch, custody };
    return transition;
  }
  async withTransaction(change) {
    return this.#withTransaction(change);
  }
  async #withTransaction(change, delegation) {
    await this.#mutator?.custody.assertCurrent();
    assert(
      process.platform === "linux",
      "Release authority requires the supported Linux host.",
    );
    await trustedDirectory(this.root);
    const key = createHash("sha256")
      .update(`${process.getuid()}:${await fs.realpath(this.root)}`)
      .digest("hex");
    return serializeOwnedTransactions(key, async () => {
      const authority = net.createServer((socket) => socket.destroy());
      await new Promise((resolve, reject) => {
        authority.once("error", (error) =>
          reject(
            Object.assign(
              new Error("Installation authority is busy or unavailable."),
              { cause: error, code: error.code },
            ),
          ),
        );
        authority.listen(`\0cloudx-release-${key}`, resolve);
      });
      let db, failure;
      let failed = false;
      const cleanupErrors = [];
      try {
        await this.initialize();
        db = new DatabaseSync(this.file, { timeout: 0 });
        db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
        const records = new IndexedRecords(
          (read) => read(db),
          this.metrics,
          true,
        );
        const state = records.state(metadata(db));
        this.#assertMutator(state, delegation);
        const beforeMutator = canonicalJson(
          state.handoffs["original-bootstrap"]?.mutator ?? null,
        );
        const result = await change(state);
        await this.#mutator?.custody.assertCurrent();
        this.#assertMutator(state, delegation, true);
        if (!delegation && beforeMutator !== "null")
          assert(
            canonicalJson(
              state.handoffs["original-bootstrap"]?.mutator ?? null,
            ) === beforeMutator,
            "Sole-mutator custody changes require original IPC delegation.",
          );
        assert(
          state.schema === 1 &&
            Number.isSafeInteger(state.revision) &&
            state.revision >= 0,
          "Invalid installation registry.",
        );
        if (state.active)
          assert(
            Number.isSafeInteger(state.active.generation) &&
              state.active.generation > 0 &&
              digestPattern.test(state.active.manifestDigest) &&
              Array.isArray(state.active.components) &&
              state.active.components.every((digest) =>
                digestPattern.test(digest),
              ),
            "Invalid active generation.",
          );
        records.flush(db);
        const save = db.prepare(
          "INSERT INTO metadata(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
        );
        save.run("revision", JSON.stringify(state.revision + 1));
        save.run("active", JSON.stringify(state.active));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        failure = error;
        failed = true;
        try {
          if (db?.isTransaction) db.exec("ROLLBACK");
        } catch (rollbackError) {
          cleanupErrors.push(rollbackError);
        }
        throw error;
      } finally {
        try {
          db?.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
        try {
          await new Promise((resolve, reject) =>
            authority.close((error) => (error ? reject(error) : resolve())),
          );
        } catch (error) {
          cleanupErrors.push(error);
        }
        if (cleanupErrors.length) {
          if (!failed && cleanupErrors.length === 1) throw cleanupErrors[0];
          throw new AggregateError(
            failed ? [failure, ...cleanupErrors] : cleanupErrors,
            "Installation transaction or publication failed and original rollback or close also failed; retain the outcome and dependency roots.",
            { cause: failed ? failure : cleanupErrors[0] },
          );
        }
      }
    });
  }
}
