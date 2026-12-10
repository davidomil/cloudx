import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { canonicalJson } from "../manifest.mjs";
import { ManagedHostRuntime } from "../managed-host-runtime.mjs";
import { ArtifactStore } from "../artifact-store.mjs";
import { ApprovedReleaseCatalog } from "../catalog.mjs";
import { ReleaseJournal } from "../journal.mjs";
import { OriginalInstallationLock, assertReceivedInstallationJournal, takeReceivedInstallationJournal } from "../installation-lock.mjs";
import { observeManagedProcess } from "../managed-host-kernel-io.mjs";

const send = message => new Promise((resolve, reject) => process.send(message, error => error ? reject(error) : resolve()));
const delegated = new Promise(resolve => process.on("message", message => {
  if (message?.type === "fixture-delegated") resolve(message.mutator);
}));
const requested = new Promise(resolve => process.on("message", message => {
  if (message?.type === "fixture-profile") resolve();
}));
const [directory, scenario] = process.argv.slice(2);
const root = path.join(directory, "installation");
const deviceId = value => `${((value & 0xfff00n) >> 8n) | ((value & 0xfffff00000000000n) >> 32n)}:${(value & 0xffn) | ((value & 0xffffff00000n) >> 12n)}`;

function mutateRecord(journal, collection, id, change, retained) {
  const database = retained ?? new DatabaseSync(journal.file);
  try {
    database.exec("BEGIN IMMEDIATE");
    const record = JSON.parse(database.prepare("SELECT payload FROM records WHERE collection=? AND id=?").get(collection, id).payload);
    change(record);
    database.prepare("UPDATE records SET payload=?,stage=?,digest=? WHERE collection=? AND id=?")
      .run(JSON.stringify(record), record.stage ?? null, record.manifestDigest ?? null, collection, id);
    database.exec("COMMIT");
  } finally { if (!retained) database.close(); }
}

function changePendingLease(lease, scenario) {
  if (["empty-lease", "lease-after-await"].includes(scenario)) lease.components = [];
  if (scenario === "foreign-lease-consumer") lease.consumer.transferId = "foreign-transfer";
  if (scenario === "foreign-lease-execution") lease.execution.owner.attemptId = "foreign-attempt";
  if (scenario === "lease-extra-field-after-await") lease.unexpected = "Changed complete original pending lease.";
  return lease;
}

function pendingLease(journal, scenario, retained) {
  if (scenario === "missing-lease") {
    const database = new DatabaseSync(journal.file);
    try { database.prepare("DELETE FROM records WHERE collection='leases' AND id='bootstrap:seed-transfer'").run(); }
    finally { database.close(); }
    return;
  }
  mutateRecord(journal, "leases", "bootstrap:seed-transfer", lease => changePendingLease(lease, scenario), retained);
}

function retainedEvidence(journal) {
  const database = new DatabaseSync(journal.file, { readOnly: true });
  try {
    return {
      protected: database.prepare("SELECT source,id,digest FROM protection_roots ORDER BY source,id,digest").all().map(row => ({ ...row })),
      retained: database.prepare("SELECT collection,id,payload FROM records WHERE collection IN ('leases','domains','consumedSettlements') ORDER BY collection,id").all().map(row => ({ ...row })),
    };
  } finally { database.close(); }
}

async function storageModel({ scenario, journal, source, store }) {
  const original = { open: fs.open, realpath: fs.realpath, lstat: fs.lstat };
  const leaseDatabase = ["lease-after-await", "lease-extra-field-after-await"].includes(scenario) ? new DatabaseSync(journal.file) : undefined;
  if (leaseDatabase) {
    const revision = leaseDatabase.prepare("SELECT payload FROM metadata WHERE id='revision'").get().payload;
    leaseDatabase.prepare("UPDATE metadata SET payload=? WHERE id='revision'").run(revision);
  }
  const device = `/dev/cloudx-inert-received-${process.pid}`;
  const rootStat = await fs.lstat(root, { bigint: true });
  const id = deviceId(rootStat.dev);
  const observed = { mountReads: 0, deviceResolutions: 0, deviceStats: 0, closedMountReads: 0 };
  const transferChange = change => mutateRecord(journal, "handoffs", "original-bootstrap", change);
  const operationChange = change => mutateRecord(journal, "operations", "seed-install", change);
  const tamperRuntime = async () => {
    const component = source.manifest.components[0];
    const file = component.files[0];
    const payload = path.join(store.componentPath(component.digest), file.path);
    await fs.chmod(payload, 0o644);
    await fs.appendFile(payload, "Controlled inert installed runtime drift");
    await fs.chmod(payload, file.mode);
  };
  const duringRead = async () => {
    if (scenario === "epoch-after-await") transferChange(row => { row.mutator.epoch++; });
    if (scenario === "manifest-after-await") operationChange(operation => { operation.manifest.release += "-changed"; });
    if (scenario === "transfer-after-await") transferChange(row => { row.helper.manager.uniqueName = ":1.999"; });
    if (scenario === "runtime-after-await") await tamperRuntime();
    if (["lease-after-await", "lease-extra-field-after-await"].includes(scenario)) pendingLease(journal, scenario, leaseDatabase);
  };
  fs.open = async (file, ...args) => {
    if (file !== "/proc/self/mountinfo") return original.open(file, ...args);
    observed.mountReads++;
    assert.equal(args.length, 1);
    if (observed.mountReads === 1) await duringRead();
    const filesystem = scenario === "unsupported-filesystem" ? "overlay" : "ext4";
    const mountId = scenario === "wrong-mount-id" ? deviceId(rootStat.dev + 1n) : id;
    const mountpoint = scenario === "root-mount" ? "/" : root;
    const bytes = Buffer.from(`385 304 ${mountId} / ${mountpoint} rw - ${filesystem} /dev/inert-source rw\n`);
    let cursor = 0;
    return {
      async read(buffer, offset, length) {
        const bytesRead = Math.min(length, bytes.length - cursor);
        bytes.copy(buffer, offset, cursor, cursor + bytesRead);
        cursor += bytesRead;
        return { bytesRead, buffer };
      },
      async close() { observed.closedMountReads++; },
    };
  };
  fs.realpath = async (file, ...args) => {
    if (file === `/dev/block/${id}`) { observed.deviceResolutions++; return device; }
    assert(!String(file).startsWith("/dev/"), "No real device path may be resolved in this source fixture.");
    return original.realpath(file, ...args);
  };
  fs.lstat = async (file, ...args) => {
    if (file === device) {
      observed.deviceStats++;
      assert.equal(args[0]?.bigint, true);
      return { uid: scenario === "wrong-device-owner" ? 1n : 0n,
        rdev: scenario === "wrong-device-id" ? rootStat.dev + 1n : rootStat.dev,
        isBlockDevice: () => scenario !== "not-block-device" };
    }
    assert(!String(file).startsWith("/dev/"), "No real device may be inspected in this source fixture.");
    return original.lstat(file, ...args);
  };
  return { observed, device, id, transferChange, operationChange, tamperRuntime,
    restore() { Object.assign(fs, original); leaseDatabase?.close(); } };
}

try {
  assert(directory && path.isAbsolute(directory) && scenario, "The dedicated source fixture requires its temporary directory and case.");
  const source = JSON.parse(await fs.readFile(path.join(directory, "fixture-input.json"), "utf8"));
  const store = new ArtifactStore({ root: source.artifactRoot });
  const catalog = new ApprovedReleaseCatalog({ directory: path.join(root, "approvals"), trustedKeys: source.trustedKeys });
  const runtime = await ManagedHostRuntime.fromCatalog(catalog, store, { digest: source.digest });
  await runtime.assertSelection(store, { digest: source.digest });
  await assert.rejects(fs.lstat(path.join(directory, "seed-source")), { code: "ENOENT" });
  const receivedPromise = OriginalInstallationLock.receive({ timeoutMs: 7000 });
  receivedPromise.catch(() => undefined);
  const self = await observeManagedProcess(process.pid);
  await send({ type: "fixture-born", nodeVersion: process.version, manifest: source.manifest, digest: source.digest,
    offlineSeedAbsent: true, profile: source.profile, identity: { hostInstanceId: randomUUID(), pid: self.pid,
      processIdentity: `${self.bootId}:${self.startTime}`, pidNamespace: self.pidNamespace } });
  const received = await receivedPromise;
  await received.custody.acknowledge();
  const mutator = await delegated;
  const journal = new ReleaseJournal(root);
  await received.custody.confirmDelegation(journal, mutator);
  journal.bindOriginalMutator(received.custody, { epoch: mutator.epoch });
  const claimed = scenario === "unclaimed-journal" ? journal : takeReceivedInstallationJournal(received.custody);
  if (scenario !== "unclaimed-journal") {
    assertReceivedInstallationJournal(received.custody, claimed);
    claimed.readExisting(state => claimed.assertOriginalMutator(state));
  } else assert.throws(() => assertReceivedInstallationJournal(received.custody, claimed), /claimed/);
  await send({ type: "fixture-confirmed", epoch: mutator.epoch, claimed: scenario !== "unclaimed-journal",
    received: received.custody.identity, source: received.offer.source });
  await requested;
  let input = { custody: received.custody, journal: claimed };
  let foreignCustody;
  if (scenario === "copied-custody") input.custody = Object.create(received.custody);
  if (scenario === "copied-journal") input.journal = Object.create(claimed);
  if (["foreign-journal", "foreign-bound-journal"].includes(scenario)) {
    input.journal = new ReleaseJournal(root);
    if (scenario === "foreign-bound-journal") input.journal.bindOriginalMutator(received.custody, { epoch: mutator.epoch });
  }
  if (scenario === "acquired-custody") {
    const foreignRoot = path.join(directory, "foreign-installation");
    await fs.mkdir(foreignRoot, { mode: 0o700 });
    foreignCustody = await OriginalInstallationLock.acquire({ root: foreignRoot, hostInstanceId: "not-received-C" });
    input = { custody: foreignCustody, journal: new ReleaseJournal(foreignRoot) };
    input.journal.bindOriginalMutator(foreignCustody, { epoch: 0 });
  }
  if (scenario === "extra-input") input.approved = true;
  if (scenario === "hidden-input") Object.defineProperty(input, "grant", { value: {}, enumerable: false });
  const storage = await storageModel({ scenario, journal: claimed, source, store });
  const drift = {
    "wrong-schema": row => { row.schema = 2; },
    "wrong-kind": row => { row.kind = "copied-bootstrap"; },
    "old-topology": row => { row.bootstrap.topology = "original-host-child"; },
    "wrong-stage": row => { row.stage = "reserved"; },
    "wrong-attempt": row => { row.attempt = "foreign-attempt"; },
    "wrong-reference": row => { row.operationId = "foreign-install"; },
    "wrong-transfer": row => { row.transferId = "foreign-transfer"; },
    "wrong-bootstrap-digest": row => { row.bootstrap.manifestDigest = `sha256:${"0".repeat(64)}`; },
    "foreign-helper": row => { row.helper.identity.hostInstanceId = "foreign-C"; },
    "epoch-before": row => { row.mutator.epoch++; },
  };
  if (drift[scenario]) storage.transferChange(drift[scenario]);
  if (["missing-lease", "empty-lease", "foreign-lease-consumer", "foreign-lease-execution"].includes(scenario)) pendingLease(claimed, scenario);
  if (scenario === "manifest-before") storage.operationChange(operation => { operation.manifest.release += "-changed"; });
  if (scenario === "runtime-before") await storage.tamperRuntime();
  if (scenario === "allocator-grant") input.grant = { root };
  if (["selection-committed", "ownership-committed", "complete"].includes(scenario)) {
    await claimed.withTransaction(state => {
      const row = state.handoffs["original-bootstrap"];
      row.stage = scenario;
      state.operations[row.operationId].stage = scenario === "complete" ? "active" : "committed";
      state.active = structuredClone(row.selected);
    });
  }
  const before = retainedEvidence(claimed);
  const evidence = await fs.readFile(path.join(root, "unknown-evidence"), "utf8");
  let outcome = "missing-method", profile, failure;
  const methodExists = typeof ManagedHostRuntime.prototype.executionProfileForHost === "function";
  try {
    if (methodExists) {
      profile = await ManagedHostRuntime.prototype.executionProfileForHost.call(runtime, input);
      outcome = "fulfilled";
    }
  } catch (error) { outcome = "rejected"; failure = { name: error.name, message: error.message }; }
  const after = retainedEvidence(claimed);
  const expected = structuredClone(before);
  if (["lease-after-await", "lease-extra-field-after-await"].includes(scenario)) {
    const lease = expected.retained.find(row => row.collection === "leases" && row.id === "bootstrap:seed-transfer");
    lease.payload = JSON.stringify(changePendingLease(JSON.parse(lease.payload), scenario));
  }
  await received.custody.assertCurrent();
  const evidenceAfter = await fs.readFile(path.join(root, "unknown-evidence"), "utf8");
  storage.restore();
  if (foreignCustody) { foreignCustody.revokeAfterDelegation(); await foreignCustody.closeDelegatedCopy(); }
  await send({ type: "fixture-result", methodExists, outcome, profile: profile ?? null, failure: failure ?? null,
    storage: storage.observed, expectedDevice: { path: storage.device, id: storage.id },
    held: true, evidencePreserved: evidence === evidenceAfter, protectedRootsPreserved: canonicalJson(expected) === canonicalJson(after),
    protectedRootCount: before.protected.length });
} catch (error) {
  await send({ type: "fixture-error", message: error.message, stack: error.stack });
}
