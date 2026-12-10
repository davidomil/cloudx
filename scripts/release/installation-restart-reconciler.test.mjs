import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { ReleaseJournal } from "./journal.mjs";
import { modeledPlacement, originalHostChild, processFacts, temporaryInstallation, releaseFixture } from "./fixtures/managed-placement-source.mjs";

const resources = [];
const bootTargetDigest = `sha256:${"d".repeat(64)}`;
const transactionSnapshot = journal => journal.readManagedEpochSnapshot((state, storageDigest) =>
  ({ state: JSON.parse(JSON.stringify(state)), storageDigest }));
afterEach(async () => {
  for (const resource of resources.splice(0)) await releaseFixture(resource);
});

async function createFixture(mode = "cold-boot") {
  const module = await import("./installation-restart-reconciler.mjs");
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  await fs.mkdir(temporary.root, { mode: 0o700 });
  const owner = await modeledPlacement();
  const original = await originalHostChild();
  const previous = await processFacts(original.child.pid);
  await releaseFixture(original);
  const host = { hostInstanceId: "previous-C", pid: previous.pid,
    processIdentity: `${mode === "cold-boot" ? randomUUID() : previous.bootId}:${previous.startTime}`,
    pidNamespace: previous.pidNamespace };
  const localTrees = [{ controlGroup: "/fixture-roles/previous.scope", device: "385", inode: "304" }];
  const checkpoint = {
    schema: 1, installationId: randomUUID(),
    machineId: (await fs.readFile("/etc/machine-id", "utf8")).trim(),
    bootId: host.processIdentity.split(":")[0], bootTargetDigest, epoch: 7, host,
    unit: { id: owner.state.unit.id, invocationId: "b".repeat(32), controlGroup: owner.state.unit.controlGroup },
    localTrees,
    seal: mode === "sealed-restart" ? { epoch: 7, hostInstanceId: host.hostInstanceId,
      invocationId: "b".repeat(32), localTrees } : null,
  };
  const journal = new ReleaseJournal(temporary.root);
  await journal.initialize();
  const seed = (collection, id, value) => {
    const db = new DatabaseSync(journal.file);
    try { db.prepare("INSERT OR REPLACE INTO records(collection,id,payload) VALUES(?,?,?)").run(collection, id, JSON.stringify(value)); }
    finally { db.close(); }
  };
  const mutator = { epoch: 7, transferId: "previous-transfer", identity: host };
  const bootstrap = { schema: 1, kind: "original-bootstrap", stage: "complete", mutator,
    bootstrap: { topology: "managed-service-child", bootTargetDigest,
      service: { unit: checkpoint.unit.id, invocationId: checkpoint.unit.invocationId, controlGroup: checkpoint.unit.controlGroup } } };
  seed("handoffs", "original-bootstrap", bootstrap);
  seed("handoffs", "managed-host", checkpoint);
  seed("leases", "unknown-effect", { id: "unknown-effect", kind: "remote-hardware-unknown", components: [], consumer: { unresolved: true } });
  seed("pendingRebinds", "unsettled-account", { stage: "unknown", hold: true });
  const { managedHostKernelIO } = await import("./managed-host-kernel-io.mjs");
  const tree = { populated: false, device: "385", inode: "304" };
  const io = { ...managedHostKernelIO, async observeLocalTree() { return { ...tree }; } };
  const reconciler = new module.InstallationRestartReconciler({ io });
  const input = { root: temporary.root, hostInstanceId: "new-A", placement: owner.placement,
    invocation: owner.invocation, bootTargetDigest };
  const acquire = async () => {
    const result = await reconciler.acquire(input);
    resources.push(result);
    return result;
  };
  return { ...module, ...owner, ...temporary, journal, checkpoint, bootstrap, mutator, tree, input, acquire, seed, reconciler };
}

it("mints a new opaque cold-boot epoch grant without mutating or settling any record", async () => {
  const fixture = await createFixture();
  const before = await fs.readFile(fixture.journal.file);
  const allocation = await fixture.acquire();
  await fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody });
  const snapshot = transactionSnapshot(fixture.journal);
  const transition = fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...snapshot });
  expect(transition.mode).toBe("cold-boot");
  expect(transition.previous).toEqual(fixture.mutator);
  expect(transition.next.epoch).toBe(8);
  expect(transition.next.identity).toEqual(allocation.custody.identity);
  expect(transition.next.identity.hostInstanceId).not.toBe(fixture.checkpoint.host.hostInstanceId);
  expect(await fs.readFile(fixture.journal.file)).toEqual(before);
  expect(snapshot.state.leases["unknown-effect"].consumer.unresolved).toBe(true);
  expect(snapshot.state.pendingRebinds["unsettled-account"].hold).toBe(true);
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...snapshot })).toThrow(/once|consumed/);
});

it("requires an original same-boot seal and actual ended processes plus recursive empty scopes", async () => {
  const fixture = await createFixture("sealed-restart");
  const allocation = await fixture.acquire();
  await fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody });
  const transition = fixture.journal.readManagedEpochSnapshot((state, storageDigest) => fixture.consumeManagedRestartGrant(allocation.grant,
    { custody: allocation.custody, state, storageDigest }));
  expect(transition.mode).toBe("sealed-restart");
});

for (const [name, change] of [
  ["unsealed same-boot crash", fixture => { fixture.checkpoint.seal = null; }],
  ["surviving descendant", fixture => { fixture.tree.populated = true; }],
  ["reused scope path", fixture => { fixture.tree.inode = "305"; }],
  ["seal from another epoch", fixture => { fixture.checkpoint.seal.epoch++; }],
  ["incomplete sealed inventory", fixture => { fixture.checkpoint.seal.localTrees = []; }],
  ["old host still live", fixture => {
    fixture.checkpoint.host = { ...fixture.checkpoint.host, pid: process.pid,
      processIdentity: `${fixture.state.self.bootId}:${fixture.state.self.startTime}` };
  }],
]) it(`refuses ${name} without rewriting holds`, async () => {
  const fixture = await createFixture("sealed-restart");
  change(fixture);
  fixture.seed("handoffs", "managed-host", fixture.checkpoint);
  if (name === "old host still live") fixture.seed("handoffs", "original-bootstrap", {
    ...fixture.bootstrap, mutator: { ...fixture.mutator, identity: fixture.checkpoint.host } });
  const before = await fs.readFile(fixture.journal.file);
  await expect(fixture.acquire()).rejects.toThrow();
  expect(await fs.readFile(fixture.journal.file)).toEqual(before);
});

for (const [name, change] of [
  ["foreign machine", checkpoint => { checkpoint.machineId = "f".repeat(32); }],
  ["wrong boot target", checkpoint => { checkpoint.bootTargetDigest = `sha256:${"e".repeat(64)}`; }],
  ["epoch disagreement", checkpoint => { checkpoint.epoch++; }],
  ["legacy checkpoint", checkpoint => { delete checkpoint.installationId; }],
  ["unknown boot", checkpoint => { checkpoint.bootId = "unknown"; }],
]) it(`refuses ${name} instead of adopting an old owner`, async () => {
  const fixture = await createFixture();
  change(fixture.checkpoint);
  fixture.seed("handoffs", "managed-host", fixture.checkpoint);
  await expect(fixture.acquire()).rejects.toThrow();
});

it("rejects copied grants, changed full snapshots, replay and concurrent acquisition", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  await expect(fixture.assertManagedRestartGrant({ ...allocation.grant }, { custody: allocation.custody })).rejects.toThrow(/original|opaque/);
  await expect(fixture.reconciler.acquire({ ...fixture.input, hostInstanceId: "competing-A" })).rejects.toThrow();
  const snapshot = transactionSnapshot(fixture.journal);
  snapshot.state.leases["unknown-effect"].consumer.unresolved = false;
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...snapshot })).toThrow(/snapshot|changed/);
});

it("revokes a retained grant when the actual journal or manager changes before CAS", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  fixture.seed("pendingRebinds", "late-hold", { hold: true });
  await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow(/snapshot|changed/);
  const snapshot = transactionSnapshot(fixture.journal);
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...snapshot })).toThrow();
});

it("rejects invalid requests before acquiring custody or creating a registry", async () => {
  const fixture = await createFixture();
  for (const change of [
    input => ({ ...input, bootTargetDigest: "latest" }),
    input => ({ ...input, hostInstanceId: "" }),
    input => ({ ...input, pid: 0 }),
    input => ({ ...input, invocation: { ...input.invocation } }),
  ]) await expect(fixture.reconciler.acquire(change(fixture.input))).rejects.toThrow();
  const allocation = await fixture.acquire();
  expect(allocation.custody.identity.pid).toBe(process.pid);
});

it("never initializes a missing registry in an existing unqualified root", async () => {
  const fixture = await createFixture();
  await fs.rm(fixture.journal.file);
  await expect(fixture.acquire()).rejects.toThrow();
  await expect(fs.stat(fixture.journal.file)).rejects.toMatchObject({ code: "ENOENT" });
});

for (const stage of ["reserved", "completed"]) it(`refuses prior bootstrap stage ${stage} even after a modeled kernel boot change`, async () => {
  const fixture = await createFixture();
  fixture.seed("handoffs", "original-bootstrap", { ...fixture.bootstrap, stage });
  await expect(fixture.acquire()).rejects.toThrow(/completed|partial|checkpoint/);
});

for (const [name, change] of [
  ["old complete alone", bootstrap => { delete bootstrap.bootstrap; }],
  ["old scope topology", bootstrap => { bootstrap.bootstrap.topology = "original-host-child"; }],
  ["missing service", bootstrap => { delete bootstrap.bootstrap.service; }],
  ["different service unit", bootstrap => { bootstrap.bootstrap.service.unit = "foreign.service"; }],
  ["different service invocation", bootstrap => { bootstrap.bootstrap.service.invocationId = "c".repeat(32); }],
  ["different service cgroup", bootstrap => { bootstrap.bootstrap.service.controlGroup = "/foreign.service"; }],
  ["additional service facts", bootstrap => { bootstrap.bootstrap.service.approved = true; }],
  ["different bootstrap boot target", bootstrap => { bootstrap.bootstrap.bootTargetDigest = `sha256:${"e".repeat(64)}`; }],
]) it(`refuses ${name} instead of adopting a complete label`, async () => {
  const fixture = await createFixture();
  change(fixture.bootstrap);
  fixture.seed("handoffs", "original-bootstrap", fixture.bootstrap);
  await expect(fixture.acquire()).rejects.toThrow(/checkpoint|managed|adoption/);
});

it("does not qualify a pending managed epoch as a completed host checkpoint", async () => {
  const fixture = await createFixture();
  fixture.seed("handoffs", "managed-host", { schema: 1, kind: "managed-epoch", stage: "coordinator-custody",
    reconciliationId: randomUUID(), mode: "cold-boot", previousCheckpoint: fixture.checkpoint, mutator: fixture.mutator });
  await expect(fixture.acquire()).rejects.toThrow(/checkpoint/);
});

it("protects the registry protection-root index as well as the record snapshot", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  const db = new DatabaseSync(fixture.journal.file);
  try { db.prepare("INSERT INTO protection_roots(source,id,digest) VALUES(?,?,?)").run("unknown", "held", bootTargetDigest); }
  finally { db.close(); }
  await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow(/registry|changed/);
});

for (const [name, change] of [
  ["protection root", db => db.prepare("INSERT INTO protection_roots(source,id,digest) VALUES(?,?,?)").run("unknown", "wal-held", bootTargetDigest)],
  ["manifest", db => db.prepare("INSERT INTO manifests(digest,payload) VALUES(?,?)").run(bootTargetDigest, JSON.stringify({ hold: true }))],
  ["record stage index", db => db.prepare("UPDATE records SET stage=? WHERE collection=? AND id=?").run("unknown", "leases", "unknown-effect")],
  ["record digest index", db => db.prepare("UPDATE records SET digest=? WHERE collection=? AND id=?").run(bootTargetDigest, "leases", "unknown-effect")],
]) for (const boundary of ["assert", "consume"]) it(`revokes a genuine restart grant at ${boundary} for a committed ${name} retained only in WAL`, async () => {
  const fixture = await createFixture();
  const keeper = new DatabaseSync(fixture.journal.file);
  try {
    keeper.exec("PRAGMA wal_autocheckpoint=0");
    const allocation = await fixture.acquire();
    const bytes = await fs.readFile(fixture.journal.file);
    const identity = await fs.lstat(fixture.journal.file, { bigint: true });
    const state = fixture.journal.readExisting(value => JSON.stringify(value));
    const original = transactionSnapshot(fixture.journal);
    keeper.exec("BEGIN IMMEDIATE");
    expect(change(keeper).changes).toBe(1);
    keeper.exec("COMMIT");
    expect((await fs.stat(`${fixture.journal.file}-wal`)).size).toBeGreaterThan(0);
    expect(await fs.readFile(fixture.journal.file)).toEqual(bytes);
    const current = await fs.lstat(fixture.journal.file, { bigint: true });
    for (const key of ["dev", "ino", "size", "mode", "uid", "mtimeNs", "ctimeNs"]) expect(current[key]).toBe(identity[key]);
    expect(fixture.journal.readExisting(value => JSON.stringify(value))).toBe(state);
    expect(transactionSnapshot(fixture.journal).storageDigest).not.toBe(original.storageDigest);
    if (boundary === "assert") {
      await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow(/snapshot|registry|changed/);
    } else {
      expect(() => fixture.journal.readManagedEpochSnapshot((state, storageDigest) =>
        fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, state, storageDigest }))).toThrow(/snapshot|digest|changed/);
    }
    expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...original })).toThrow();
  } finally { keeper.close(); }
});

for (const storageDigest of [undefined, "", "latest", `sha256:${"0".repeat(64)}`]) it(`revokes synchronous consumption for missing or changed storage digest ${storageDigest}`, async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  const original = transactionSnapshot(fixture.journal);
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...original, storageDigest })).toThrow(/digest|snapshot/);
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...original })).toThrow();
});

it("rejects a retained grant after manager rebirth without accepting a restored label", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  fixture.state.manager.startTime = String(BigInt(fixture.state.manager.startTime) + 1n);
  await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow();
  fixture.state.manager.startTime = String(BigInt(fixture.state.manager.startTime) - 1n);
  await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow();
});

it("keeps original root handles instead of adopting a replacement at the same path", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  await fs.rename(fixture.root, `${fixture.root}-retained`);
  await fs.mkdir(fixture.root, { mode: 0o700 });
  await fs.copyFile(`${fixture.root}-retained/registry.sqlite`, `${fixture.root}/registry.sqlite`);
  await expect(fixture.assertManagedRestartGrant(allocation.grant, { custody: allocation.custody })).rejects.toThrow(/directory|identity/);
  await expect(fs.stat(`${fixture.root}-retained/registry.sqlite`)).resolves.toBeTruthy();
});

it("does not allow an uncertain CAS to be replayed with a restored snapshot", async () => {
  const fixture = await createFixture();
  const allocation = await fixture.acquire();
  const original = transactionSnapshot(fixture.journal);
  const changed = structuredClone(original);
  changed.state.revision++;
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...changed })).toThrow();
  expect(() => fixture.consumeManagedRestartGrant(allocation.grant, { custody: allocation.custody, ...original })).toThrow();
});
