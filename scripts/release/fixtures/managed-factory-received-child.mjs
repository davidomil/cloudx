import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { runBootstrapHelper } from "../bootstrap-entry.mjs";
import { createManagedReleaseHost, ReleaseHost } from "../host.mjs";
import { ManagedStartupConfig } from "../managed-startup-config.mjs";
import { ManagedHostRuntime } from "../managed-host-runtime.mjs";
import { ManagedDistributionTrust, sourceForCatalog } from "../managed-distribution-trust.mjs";
import { ManagedHostNativeBridge } from "../managed-host-bridge.mjs";
import { ManagedInstallationHost } from "../managed-installation-host.mjs";
import { ManagedRolePlacement } from "../managed-role-placement.mjs";
import { OriginalRoleLaunches } from "../role-launches.mjs";
import { InstallationOwner } from "../release-owner.mjs";
import { CandidateSupervisor } from "../candidate-supervisor.mjs";
import { SystemdCandidateManager } from "../systemd-candidate-manager.mjs";
import { StableIngress } from "../stable-ingress.mjs";
import { assertReceivedInstallationJournal, takeReceivedInstallationJournal } from "../installation-lock.mjs";
import { observeManagedProcess } from "../managed-host-kernel-io.mjs";
import { canonicalJson } from "../manifest.mjs";

const originalSend = process.send;
const send = message => new Promise((resolve, reject) => originalSend.call(process, message, error => error ? reject(error) : resolve()));
const [directory, scenario] = process.argv.slice(2);
const root = path.join(directory, "installation");
const trustFile = "/etc/cloudx/release-trust.json";
const deviceId = value => `${((value & 0xfff00n) >> 8n) | ((value & 0xfffff00000000000n) >> 32n)}:${(value & 0xffn) | ((value & 0xffffff00000n) >> 12n)}`;

function transferChange(journal, change) {
  const database = new DatabaseSync(journal.file);
  try {
    const row = JSON.parse(database.prepare("SELECT payload FROM records WHERE collection='handoffs' AND id='original-bootstrap'").get().payload);
    change(row);
    database.prepare("UPDATE records SET payload=? WHERE collection='handoffs' AND id='original-bootstrap'").run(JSON.stringify(row));
  } finally { database.close(); }
}

function registryEvidence(journal) {
  const database = new DatabaseSync(journal.file, { readOnly: true });
  try {
    return JSON.stringify({ metadata: database.prepare("SELECT id,payload FROM metadata ORDER BY id").all(),
      records: database.prepare("SELECT collection,id,payload,stage,digest FROM records ORDER BY collection,id").all(),
      roots: database.prepare("SELECT source,id,digest FROM protection_roots ORDER BY source,id,digest").all(),
      manifests: database.prepare("SELECT digest,payload FROM manifests ORDER BY digest").all() });
  } finally { database.close(); }
}

async function physicalModel(input, journal) {
  const original = { open: fs.open, lstat: fs.lstat, realpath: fs.realpath };
  const fixed = ["/", "/etc", "/etc/cloudx"];
  const info = (mode, inode, size = 0n) => ({ dev: 385n, ino: inode, uid: 0n, gid: 0n, mode, nlink: 1n,
    size, mtimeNs: 1n, ctimeNs: 1n, isDirectory() { return (mode & 0o170000n) === 0o040000n; },
    isFile() { return (mode & 0o170000n) === 0o100000n; } });
  const trustBytes = Buffer.from(canonicalJson({ schema: 1, keys: input.trustedKeys }) + "\n");
  const trustIdentity = info(0o100444n, 9n, BigInt(trustBytes.length));
  const parents = new Map(fixed.map((name, index) => [name, info(0o040755n, BigInt(index + 1))]));
  const storage = await original.lstat(root, { bigint: true });
  const id = deviceId(storage.dev);
  const device = `/dev/cloudx-inert-factory-${process.pid}`;
  const observed = { trustOpens: 0, trustCloses: 0, mountReads: 0, deviceStats: 0 };
  const injected = {};
  let changedDuringRead = false;
  fs.lstat = async (file, ...args) => {
    if (file === trustFile || parents.has(file)) {
      assert.deepEqual(args, [{ bigint: true }]);
      return { ...(file === trustFile ? trustIdentity : parents.get(file)) };
    }
    if (file === device) { observed.deviceStats++; return { uid: 0n, rdev: storage.dev, isBlockDevice: () => true }; }
    assert(!String(file).startsWith("/etc/") && !String(file).startsWith("/dev/"), "No unplanned trust or device observation is allowed.");
    return original.lstat(file, ...args);
  };
  fs.realpath = async (file, ...args) => {
    if (file === trustFile || parents.has(file)) return file;
    if (file === `/dev/block/${id}`) return device;
    assert(!String(file).startsWith("/etc/") && !String(file).startsWith("/dev/"), "No real trust or block path may be resolved.");
    return original.realpath(file, ...args);
  };
  fs.open = async (file, ...args) => {
    if (file === trustFile) {
      assert.deepEqual(args, [constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK]);
      observed.trustOpens++;
      const opened = { ...trustIdentity };
      return { stat: async () => ({ ...opened }),
        async read(buffer, offset, length, position) {
          const bytesRead = Math.min(length, 23, Math.max(0, trustBytes.length - position));
          trustBytes.copy(buffer, offset, position, position + bytesRead);
          if (!changedDuringRead) {
            changedDuringRead = true;
            if (scenario === "target-after-await") {
              injected.hostInstanceId = randomUUID();
              transferChange(journal, row => { row.helper.identity.hostInstanceId = injected.hostInstanceId; });
            }
            if (scenario === "trust-during-read") trustIdentity.ino++;
          }
          return { bytesRead, buffer };
        },
        async close() { observed.trustCloses++; } };
    }
    if (file === "/proc/self/mountinfo") {
      observed.mountReads++;
      const bytes = Buffer.from(`385 304 ${id} / / rw - ext4 /dev/inert-factory rw\n`);
      let position = 0;
      return { async read(buffer, offset, length) {
        const bytesRead = Math.min(length, bytes.length - position);
        bytes.copy(buffer, offset, position, position + bytesRead);
        position += bytesRead;
        return { bytesRead, buffer };
      }, async close() {} };
    }
    assert(!String(file).startsWith("/etc/") && !String(file).startsWith("/dev/"), "No real root trust or device may be opened.");
    return original.open(file, ...args);
  };
  return { observed, injected, restore() { Object.assign(fs, original); } };
}

function refuseEffects() {
  const calls = [];
  const restore = [];
  const guard = (prototype, name) => {
    const original = prototype[name];
    prototype[name] = function () { calls.push(name); throw Error(`Forbidden factory fixture effect: ${name}`); };
    restore.push(() => { prototype[name] = original; });
  };
  for (const prototype of [ManagedHostNativeBridge.prototype, SystemdCandidateManager.prototype])
    for (const name of Object.getOwnPropertyNames(prototype))
      if (name !== "constructor" && typeof prototype[name] === "function") guard(prototype, name);
  guard(net.Server.prototype, "listen");
  guard(ReleaseHost.prototype, "listen");
  guard(StableIngress.prototype, "listen");
  return { calls, restore() { for (const action of restore.reverse()) action(); } };
}

try {
  const input = JSON.parse(await fs.readFile(path.join(directory, "fixture-input.json"), "utf8"));
  const startup = await ManagedStartupConfig.read(path.join(directory, "startup.json"));
  await assert.rejects(fs.lstat(path.join(directory, "offline-source")), { code: "ENOENT" });
  await assert.rejects(fs.lstat(startup.configuration.seedDirectory), { code: "ENOENT" });
  const allocationPromise = runBootstrapHelper();
  allocationPromise.catch(() => undefined);
  const requested = new Promise(resolve => process.on("message", message => { if (message?.type === "fixture-compose") resolve(); }));
  const self = await observeManagedProcess(process.pid);
  const identity = { hostInstanceId: randomUUID(), pid: self.pid,
    processIdentity: `${self.bootId}:${self.startTime}`, pidNamespace: self.pidNamespace };
  await send({ type: "fixture-born", identity, nodeVersion: process.version, bootTargetDigest: startup.bootTargetDigest });
  const allocation = await allocationPromise;
  const journal = takeReceivedInstallationJournal(allocation.custody);
  assert.equal(journal, allocation.journal);
  assertReceivedInstallationJournal(allocation.custody, journal);
  journal.readExisting(state => journal.assertOriginalMutator(state));
  await send({ type: "fixture-claimed", identity: allocation.custody.identity, reference: allocation.reference,
    tupleKeys: Reflect.ownKeys(allocation).sort() });
  await requested;
  const source = { startup, originalAllocation: allocation };
  if (scenario === "foreign-target") transferChange(journal, row => { row.helper.identity.hostInstanceId = randomUUID(); });
  if (scenario === "foreign-mutator") transferChange(journal, row => { row.mutator.identity.hostInstanceId = randomUUID(); });
  if (scenario === "foreign-reference") source.originalAllocation = { ...allocation, reference: { ...allocation.reference, transferId: randomUUID() } };
  if (scenario === "descriptor-before") await fs.appendFile(startup.file, " ");
  const model = await physicalModel(input, journal);
  const effects = refuseEffects();
  const before = registryEvidence(journal);
  const evidence = await fs.readFile(path.join(root, "unknown-evidence"), "utf8");
  if (scenario === "original-send-before") process.send = () => { throw Error("Replaced original IPC sender."); };
  let outcome, failure, composition = null, control = null;
  try {
    const { host, runtime } = await createManagedReleaseHost(source);
    assert.equal(Object.getPrototypeOf(host), ReleaseHost.prototype);
    assert.equal(Object.getPrototypeOf(runtime), ManagedHostRuntime.prototype);
    assert.equal(Object.getPrototypeOf(host.owner), InstallationOwner.prototype);
    assert.equal(Object.getPrototypeOf(host.launches), OriginalRoleLaunches.prototype);
    assert.equal(Object.getPrototypeOf(host.placement), ManagedRolePlacement.prototype);
    assert.equal(Object.getPrototypeOf(host.installationHost), ManagedInstallationHost.prototype);
    assert.equal(Object.getPrototypeOf(host.owner.preparationAuthority), CandidateSupervisor.prototype);
    assert.equal(Object.getPrototypeOf(host.owner.preparationAuthority.manager), SystemdCandidateManager.prototype);
    assert.equal(host.owner.preparationAuthority, host.owner.settlementAuthority);
    assert.equal(host.owner.journal, journal);
    assert.equal(host.launches.journal, journal);
    assert.equal(host.owner.store, host.store);
    assert.equal(host.launches.store, host.store);
    assert.equal(Object.getPrototypeOf(sourceForCatalog(host.catalog)), ManagedDistributionTrust.prototype);
    host.installationHost.assertOwner(allocation.custody, journal);
    await runtime.assertSelection(host.store, { digest: input.digest });
    let bodyReads = 0;
    const request = { headers: {}, method: "POST", url: "/v1/collect", async *[Symbol.asyncIterator]() { bodyReads++; yield Buffer.from("{}"); } };
    const response = { writeHead(code) { this.code = code; }, end(bytes) { this.body = JSON.parse(bytes); } };
    await host.handle(request, response);
    control = { statusCode: response.code, body: response.body, bodyReads };
    composition = { exactConstructors: true, sameOriginalJournal: host.journal === journal,
      sameCustody: host.custody === allocation.custody, hostInstanceId: host.hostInstanceId,
      notListening: host.server === undefined && host.ingress.server.listening === false, noOfflineSeed: true };
    outcome = "fulfilled";
  } catch (error) { outcome = "rejected"; failure = { name: error.name, message: error.message, stack: error.stack }; }
  process.send = originalSend;
  await allocation.custody.assertCurrent();
  const after = registryEvidence(journal);
  const expected = scenario === "target-after-await" ? JSON.parse(before) : null;
  if (expected) {
    const row = expected.records.find(record => record.collection === "handoffs" && record.id === "original-bootstrap");
    const transfer = JSON.parse(row.payload);
    transfer.helper.identity.hostInstanceId = model.injected.hostInstanceId;
    row.payload = JSON.stringify(transfer);
  }
  const evidenceAfter = await fs.readFile(path.join(root, "unknown-evidence"), "utf8");
  effects.restore();
  model.restore();
  await send({ type: "fixture-result", outcome, failure: failure ?? null, composition, control,
    observations: model.observed, effects: effects.calls, held: true,
    registryPreserved: (expected ? JSON.stringify(expected) : before) === after,
    evidencePreserved: evidence === evidenceAfter });
} catch (error) {
  await send({ type: "fixture-error", message: error.message, stack: error.stack });
}
