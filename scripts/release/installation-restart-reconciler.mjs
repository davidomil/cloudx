import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { isProcessIdentity } from "./process-identity.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { ManagedInstallationDirectories } from "./managed-installation-directories.mjs";
import { managedControlGroup, managedHostKernelIO } from "./managed-host-kernel-io.mjs";

const grants = new WeakMap();
const retained = new Map();
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const identifier = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const boot = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const processOwner = value => value && identifier(value.hostInstanceId) && Number.isSafeInteger(value.pid) && value.pid > 0 &&
  isProcessIdentity(value.processIdentity) && /^pid:\[\d+\]$/.test(value.pidNamespace);
const snapshot = journal => journal.readManagedEpochSnapshot((state, storageDigest) => {
  assert(digest(storageDigest), "Managed restart requires the authoritative complete SQL storage digest.");
  return { state: canonicalJson(state), storageDigest };
});

async function registryIdentity(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    assert(before.isFile() && before.uid === BigInt(process.getuid()) && before.nlink === 1n &&
      !(before.mode & 0o077n) && before.size > 0n && before.size <= 64n * 1024n ** 2n,
    "Managed restart requires a bounded private original registry.");
    const bytes = await handle.readFile();
    const after = await fs.lstat(file, { bigint: true });
    const identity = value => [value.dev, value.ino, value.size, value.mode, value.uid, value.mtimeNs, value.ctimeNs].map(String).join(":");
    assert(identity(before) === identity(after) && identity(before) === identity(await handle.stat({ bigint: true })),
      "Original registry changed during readonly observation.");
    return `${identity(before)}:${createHash("sha256").update(bytes).digest("hex")}`;
  } finally { await handle.close(); }
}

function checkpointFrom(state, observed, bootTargetDigest) {
  const checkpoint = state.handoffs["managed-host"];
  const bootstrap = state.handoffs["original-bootstrap"];
  const previous = bootstrap?.mutator;
  assert(checkpoint && Object.keys(checkpoint).sort().join() ===
    "bootId,bootTargetDigest,epoch,host,installationId,localTrees,machineId,schema,seal,unit" &&
    checkpoint.schema === 1 && boot(checkpoint.installationId) && boot(checkpoint.bootId) &&
    /^[a-f0-9]{32}$/.test(checkpoint.machineId) && !/^0+$/.test(checkpoint.machineId) &&
    digest(checkpoint.bootTargetDigest) && checkpoint.bootTargetDigest === bootTargetDigest &&
    Number.isSafeInteger(checkpoint.epoch) && checkpoint.epoch >= 0 && checkpoint.epoch < Number.MAX_SAFE_INTEGER &&
    processOwner(checkpoint.host) && checkpoint.host.processIdentity.split(":")[0] === checkpoint.bootId &&
    checkpoint.unit?.id === observed.unit.id && checkpoint.unit.controlGroup === observed.unit.controlGroup &&
    /^[a-f0-9]{32}$/.test(checkpoint.unit.invocationId) && !/^0+$/.test(checkpoint.unit.invocationId) &&
    checkpoint.unit.invocationId !== observed.unit.invocationId &&
    bootstrap?.schema === 1 && bootstrap.stage === "complete" &&
    bootstrap.bootstrap?.topology === "managed-service-child" &&
    bootstrap.bootstrap.bootTargetDigest === checkpoint.bootTargetDigest &&
    bootstrap.bootstrap.service && same(bootstrap.bootstrap.service, { unit: checkpoint.unit.id, invocationId: checkpoint.unit.invocationId,
      controlGroup: checkpoint.unit.controlGroup }) && previous?.epoch === checkpoint.epoch &&
    identifier(previous.transferId) && same(previous.identity, checkpoint.host),
  "Existing managed checkpoint, boot target and original mutator must agree exactly; legacy adoption is unavailable.");
  assert(Array.isArray(checkpoint.localTrees) && checkpoint.localTrees.length > 0 && checkpoint.localTrees.length <= 64 &&
    new Set(checkpoint.localTrees.map(tree => tree?.controlGroup)).size === checkpoint.localTrees.length &&
    checkpoint.localTrees.every(tree => tree && Object.keys(tree).sort().join() === "controlGroup,device,inode" &&
      managedControlGroup(tree.controlGroup) && tree.controlGroup !== "/" &&
      tree.controlGroup !== observed.unit.controlGroup && !observed.unit.controlGroup.startsWith(`${tree.controlGroup}/`) &&
      /^\d+$/.test(tree.device) && /^[1-9]\d*$/.test(tree.inode)),
  "Managed checkpoint requires the exact original independent local tree inventory.");
  return checkpoint;
}

async function proveEnded(record, observed) {
  const { checkpoint, io } = record;
  assert(await io.machineId() === checkpoint.machineId, "A foreign machine cannot mint a local restart epoch.");
  await io.assertLocalRoot(record.root);
  assert(record.custody.identity.hostInstanceId !== checkpoint.host.hostInstanceId &&
    record.custody.identity.processIdentity !== checkpoint.host.processIdentity,
  "New managed ownership cannot reconstruct the original host identity.");
  if (checkpoint.bootId !== observed.self.bootId) return "cold-boot";
  assert(checkpoint.host.pidNamespace === observed.self.pidNamespace && checkpoint.seal &&
    Object.keys(checkpoint.seal).sort().join() === "epoch,hostInstanceId,invocationId,localTrees" &&
    checkpoint.seal.epoch === checkpoint.epoch && checkpoint.seal.hostInstanceId === checkpoint.host.hostInstanceId &&
    checkpoint.seal.invocationId === checkpoint.unit.invocationId && same(checkpoint.seal.localTrees, checkpoint.localTrees),
  "Same-boot ownership requires the exact original sealed epoch and complete local tree inventory.");
  assert(await io.processIdentity(checkpoint.host.pid) !== checkpoint.host.processIdentity,
    "The original managed host process is still live; no new epoch is authorized.");
  for (const tree of checkpoint.localTrees) {
    const current = await io.observeLocalTree(tree.controlGroup);
    assert(current === null || (current.device === tree.device && current.inode === tree.inode && current.populated === false),
      "Original local tree is populated, reused or unknown; keep its holds and refuse ownership.");
  }
  return "sealed-restart";
}

export class InstallationRestartReconciler {
  #io;
  constructor({ io = managedHostKernelIO } = {}) { this.#io = io; }

  async acquire(input) {
    assert(input && Object.keys(input).sort().join() === "bootTargetDigest,hostInstanceId,invocation,placement,root" &&
      input.placement instanceof SystemdManagedHostPlacement && identifier(input.hostInstanceId) && digest(input.bootTargetDigest),
    "Managed restart requires exact root, new host identity, original coordinator and selected boot target.");
    const { root, hostInstanceId, placement, invocation, bootTargetDigest } = input;
    ManagedInstallationDirectories.validateRoot(root);
    await placement.assertCoordinator(invocation);
    const reconciliationId = randomUUID();
    const record = { root, placement, invocation, bootTargetDigest, io: this.#io, custody: null,
      directories: new ManagedInstallationDirectories(), journal: new ReleaseJournal(root),
      used: false, failure: null, checkpoint: null, checked: false };
    retained.set(reconciliationId, record);
    try {
      await record.directories.retain(root);
      await this.#io.assertLocalRoot(root);
      record.custody = await OriginalInstallationLock.acquire({ root, hostInstanceId });
      record.registry = await registryIdentity(record.journal.file);
      const observedSnapshot = snapshot(record.journal);
      record.snapshot = observedSnapshot.state;
      record.storageDigest = observedSnapshot.storageDigest;
      const state = JSON.parse(record.snapshot);
      record.checkpoint = checkpointFrom(state, await placement.assertCoordinator(invocation), bootTargetDigest);
      record.previous = state.handoffs["original-bootstrap"].mutator;
      record.next = { epoch: record.previous.epoch + 1, transferId: reconciliationId, identity: record.custody.identity };
      const grant = Object.freeze({ reconciliationId, root });
      grants.set(grant, record);
      await assertManagedRestartGrant(grant, { custody: record.custody });
      return Object.freeze({ grant, custody: record.custody });
    } catch (reason) { record.failure = { reason }; throw reason; }
  }
}

export async function assertManagedRestartGrant(grant, { custody }) {
  const record = grants.get(grant);
  assert(record && !record.used && record.custody === custody, "An unused opaque original managed restart grant and lock are required.");
  if (record.failure) throw record.failure.reason;
  record.checked = false;
  try {
    await custody.assertCurrent();
    await record.directories.assertCurrent();
    const observed = await record.placement.assertCoordinator(record.invocation);
    assert(custody.identity.pid === observed.self.pid && custody.identity.pidNamespace === observed.self.pidNamespace &&
      custody.identity.processIdentity === `${observed.self.bootId}:${observed.self.startTime}`,
    "New restart lock must belong to the actual original managed coordinator.");
    const mode = await proveEnded(record, observed);
    const current = snapshot(record.journal);
    assert(current.state === record.snapshot && current.storageDigest === record.storageDigest &&
      await registryIdentity(record.journal.file) === record.registry,
      "Managed restart snapshot or original registry changed; no epoch CAS is authorized.");
    await record.directories.assertCurrent();
    await record.placement.assertCoordinator(record.invocation);
    custody.assertHeld();
    assert(!record.used, "Managed restart grant was already consumed.");
    record.mode = mode;
    record.checked = true;
  } catch (reason) { record.failure = { reason }; throw reason; }
}

export function consumeManagedRestartGrant(grant, { custody, state, storageDigest }) {
  const record = grants.get(grant);
  assert(record && record.custody === custody && !record.used, "An original managed restart grant can be consumed only once.");
  if (record.failure) throw record.failure.reason;
  try {
    assert(record.checked, "Managed restart authority is revoked or not checked.");
    custody.assertHeld();
    assert(digest(storageDigest) && storageDigest === record.storageDigest && canonicalJson(state) === record.snapshot,
      "Managed restart transaction storage digest or snapshot changed before epoch CAS.");
    record.used = true;
    const freezeMutator = value => Object.freeze({ ...value, identity: Object.freeze({ ...value.identity }) });
    return Object.freeze({ mode: record.mode, previous: freezeMutator(record.previous), next: freezeMutator(record.next) });
  } catch (reason) { record.failure = { reason }; throw reason; }
}
