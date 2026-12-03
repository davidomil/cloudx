import { assert } from "./manifest.mjs";

const collections = [
  "operations",
  "leases",
  "domains",
  "bindings",
  "providerDefaults",
  "coexistenceApprovals",
  "pendingRebinds",
  "handoffs",
  "consumedSettlements",
];
const sessions = new WeakMap();
const MAX_ROW_BYTES = 8 * 1024 * 1024;
function recordKey(key) {
  assert(
    typeof key === "string" &&
      key.length > 0 &&
      key.length <= 512 &&
      !key.includes("\0"),
    "Invalid registry record key.",
  );
  return key;
}

/** Reducers see records; persistence loads and commits only the records they use. */
export class IndexedRecords {
  constructor(query, metrics, writable = false) {
    this.query = query;
    this.metrics = metrics;
    this.writable = writable;
    this.loaded = new Map();
    this.deleted = new Set();
    this.originals = new Map();
  }
  record(collection, key) {
    recordKey(key);
    const id = `${collection}\0${key}`;
    if (this.deleted.has(id)) return undefined;
    if (!this.loaded.has(id)) {
      const row = this.query((db) =>
        db
          .prepare(
            "SELECT payload FROM records WHERE collection = ? AND id = ?",
          )
          .get(collection, key),
      );
      this.metrics.reads[collection] =
        (this.metrics.reads[collection] ?? 0) + 1;
      const value = row ? JSON.parse(row.payload) : undefined;
      this.loaded.set(id, value);
      this.originals.set(id, row?.payload);
    }
    return this.loaded.get(id);
  }
  collection(name) {
    return new Proxy(
      {},
      {
        get: (_target, key) =>
          typeof key === "string" ? this.record(name, key) : undefined,
        has: (_target, key) =>
          typeof key === "string" && this.record(name, key) !== undefined,
        getOwnPropertyDescriptor: (_target, key) => {
          const value = typeof key === "string" && this.record(name, key);
          return value === undefined
            ? undefined
            : { configurable: true, enumerable: true, writable: true, value };
        },
        ownKeys: () => {
          this.metrics.enumerations[name] =
            (this.metrics.enumerations[name] ?? 0) + 1;
          const ids = new Set(
            this.query((db) =>
              db
                .prepare(
                  "SELECT id FROM records WHERE collection = ? ORDER BY id",
                )
                .all(name),
            ).map((row) => row.id),
          );
          for (const id of this.loaded.keys())
            if (id.startsWith(`${name}\0`)) ids.add(id.slice(name.length + 1));
          for (const id of this.deleted)
            if (id.startsWith(`${name}\0`))
              ids.delete(id.slice(name.length + 1));
          return [...ids];
        },
        set: (_target, key, value) => {
          assert(
            this.writable && typeof key === "string" && key.length <= 512,
            "Invalid registry write.",
          );
          const id = `${name}\0${key}`;
          this.record(name, key);
          this.loaded.set(id, value);
          this.deleted.delete(id);
          return true;
        },
        deleteProperty: (_target, key) => {
          assert(
            this.writable && typeof key === "string",
            "Registry view is read-only.",
          );
          recordKey(key);
          this.deleted.add(`${name}\0${key}`);
          return true;
        },
      },
    );
  }
  state(metadata) {
    const state = { schema: 1, ...metadata };
    for (const name of collections)
      Object.defineProperty(state, name, {
        value: this.collection(name),
        enumerable: true,
      });
    sessions.set(state, this);
    return state;
  }
  flush(db) {
    const remove = db.prepare(
      "DELETE FROM records WHERE collection = ? AND id = ?",
    );
    const save = db.prepare(
      "INSERT INTO records(collection,id,payload,stage,digest) VALUES(?,?,?,?,?) ON CONFLICT(collection,id) DO UPDATE SET payload=excluded.payload,stage=excluded.stage,digest=excluded.digest",
    );
    const clearRoots = db.prepare(
      "DELETE FROM protection_roots WHERE source = ? AND id = ?",
    );
    const addRoot = db.prepare(
      "INSERT OR IGNORE INTO protection_roots(source,id,digest) VALUES(?,?,?)",
    );
    for (const id of this.deleted) {
      const [collection, key] = id.split("\0");
      remove.run(collection, key);
      clearRoots.run(collection, key);
      this.loaded.delete(id);
      this.originals.delete(id);
    }
    this.deleted.clear();
    for (const [id, value] of this.loaded) {
      const payload = JSON.stringify(value);
      if (payload === this.originals.get(id)) continue;
      const [collection, key] = id.split("\0");
      assert(
        payload !== undefined && Buffer.byteLength(payload) <= MAX_ROW_BYTES,
        "Registry record exceeds its metadata budget.",
      );
      if (collection === "leases")
        assert(
          Array.isArray(value.components) &&
            value.components.every((item) =>
              /^sha256:[a-f0-9]{64}$/.test(item),
            ),
          "Invalid dependency lease.",
        );
      save.run(
        collection,
        key,
        payload,
        value.stage ?? null,
        value.manifestDigest ?? null,
      );
      if (collection === "leases" || collection === "operations") {
        clearRoots.run(collection, key);
        const roots =
          collection === "leases"
            ? value.components
            : ["active", "failed"].includes(value.stage)
              ? []
              : [
                  ...value.manifest.components.map(
                    (component) => component.digest,
                  ),
                  ...(value.previous?.components ?? []),
                ];
        for (const digest of roots) addRoot.run(collection, key, digest);
      }
      if (
        collection === "operations" &&
        ["ready", "committed", "active"].includes(value.stage)
      )
        db.prepare(
          "INSERT OR IGNORE INTO manifests(digest,payload) VALUES(?,?)",
        ).run(
          value.manifestDigest,
          JSON.stringify({
            manifestDigest: value.manifestDigest,
            manifest: value.manifest,
            stage: "ready",
          }),
        );
      this.originals.set(id, payload);
      this.metrics.writes[collection] =
        (this.metrics.writes[collection] ?? 0) + 1;
    }
  }
  select(sql, args = []) {
    return this.query((db) => {
      if (this.writable) this.flush(db);
      return db.prepare(sql).all(...args);
    });
  }
}

export function findPreparedManifest(state, digest) {
  const session = sessions.get(state);
  if (session) {
    const row = session.select(
      "SELECT payload FROM manifests WHERE digest = ?",
      [digest],
    )[0];
    return row && JSON.parse(row.payload);
  }
  return Object.values(state.operations).find(
    (operation) =>
      operation.manifestDigest === digest &&
      ["ready", "committed", "active"].includes(operation.stage),
  );
}
export function findOperationByDigest(state, digest) {
  return findPreparedManifest(state, digest);
}
export function unfinishedOperation(state) {
  const session = sessions.get(state);
  if (!session)
    return Object.values(state.operations).find(
      (operation) => !["active", "failed"].includes(operation.stage),
    );
  const row = session.select(
    "SELECT payload FROM records WHERE collection='operations' AND stage NOT IN ('active','failed') LIMIT 1",
  )[0];
  return row && JSON.parse(row.payload);
}
export function dependencyRoots(state) {
  const roots = new Set(state.active?.components ?? []);
  const session = sessions.get(state);
  if (session) {
    for (const row of session.select(
      "SELECT DISTINCT digest FROM protection_roots",
    ))
      roots.add(row.digest);
  } else {
    for (const lease of Object.values(state.leases))
      for (const digest of lease.components) roots.add(digest);
    for (const operation of Object.values(state.operations))
      if (!["active", "failed"].includes(operation.stage)) {
        for (const component of operation.manifest.components)
          roots.add(component.digest);
        for (const digest of operation.previous?.components ?? [])
          roots.add(digest);
      }
  }
  return roots;
}
export function operationPage(state, { after = "", limit = 100 } = {}) {
  assert(
    Number.isSafeInteger(limit) && limit > 0 && limit <= 100,
    "Invalid operation page limit.",
  );
  const session = sessions.get(state);
  if (session)
    return session
      .select(
        "SELECT payload FROM records WHERE collection='operations' AND id > ? ORDER BY id LIMIT ?",
        [after, limit],
      )
      .map((row) => JSON.parse(row.payload));
  return Object.entries(state.operations)
    .filter(([id]) => id > after)
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, limit)
    .map(([, value]) => value);
}
