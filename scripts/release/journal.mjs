import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { assert, digestPattern } from "./manifest.mjs";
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

export class ReleaseJournal {
  constructor(root) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, "registry.sqlite");
    this.metrics = { reads: {}, writes: {}, enumerations: {} };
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
  async withTransaction(change) {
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
      let db;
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
        const result = await change(state);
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
        if (db?.isTransaction) db.exec("ROLLBACK");
        throw error;
      } finally {
        db?.close();
        await new Promise((resolve, reject) =>
          authority.close((error) => (error ? reject(error) : resolve())),
        );
      }
    });
  }
}
