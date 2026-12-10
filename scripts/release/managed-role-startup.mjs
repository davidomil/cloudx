import process from "node:process";
import path from "node:path";
import { assert, canonicalJson, manifestDigest, resolveComponentClosure } from "./manifest.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ReleaseJournal, findOperationByDigest } from "./journal.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ManagedDistributionTrust } from "./managed-distribution-trust.mjs";
import { ManagedHostRuntime, ManagedReleaseSelection } from "./managed-host-runtime.mjs";
import { NativeSelfScope } from "./native-self-scope.mjs";
import { observeManagedProcess, managedHostKernelIO } from "./managed-host-kernel-io.mjs";
import { PendingBrokerCredentialPrograms } from "./original-broker-credential-programs.mjs";
import { assertRoleSelection } from "./role-launches.mjs";
import { readManagedRoleScope } from "./managed-role-placement.mjs";

const construction = Symbol("original managed role startup");
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const reference = allocation => ({ operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId });
const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field) &&
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, field), "value"));
const stableParent = value => { const result = { ...value }; delete result.parentPID; return result; };
const allocationSource = value => {
  const result = { ...value };
  for (const field of ["stage", "execution", "placement", "receipt", "admission", "endpointIdentity"]) delete result[field];
  return result;
};
const serviceBinding = value => ({ ...value.manager, unit: value.unit.id, invocationId: value.unit.invocationId, controlGroup: value.unit.controlGroup });
const validPhase = unit => unit.notifyAccess === "main" &&
  (unit.activeState === "activating" && unit.subState === "start" || unit.activeState === "active" && unit.subState === "running");
function stableHost(value) {
  const unit = { ...value.unit };
  delete unit.activeState;
  delete unit.subState;
  return { self: stableParent(value.self), manager: value.manager, unit };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function plainData(value) {
  let remaining = 16384;
  const read = (item, depth) => {
    if (--remaining < 0 || depth > 32) return false;
    if (item === null || typeof item === "boolean") return true;
    if (typeof item === "string") return Buffer.byteLength(item) <= 1024 * 1024;
    if (typeof item === "number") return Number.isFinite(item);
    if (!item || typeof item !== "object" || (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype)) return false;
    return Reflect.ownKeys(item).every(key => {
      if (Array.isArray(item) && key === "length") return true;
      const field = Object.getOwnPropertyDescriptor(item, key);
      return typeof key === "string" && field.enumerable && Object.hasOwn(field, "value") && read(field.value, depth + 1);
    });
  };
  return read(value, 0);
}

export class ManagedRoleStartup {
  #source;
  #pending;
  #place = deferred();
  #start = deferred();
  #failed = deferred();
  #listening;
  #deadline;
  #timer;
  #failure;
  #closed = false;
  #receiving = false;
  #claimed = false;
  #placedInvoked = false;
  #placedSent = false;
  #sending = new Set();
  #placeFrame;
  #startFrame;
  #startup;
  #trust;
  #journal;
  #store;
  #selection;
  #runtime;
  #scope;
  #grant;
  #checkpoint;
  #allocation;
  #execution;
  #parent;
  #self;
  #service;
  #broker;
  #receiveMessage;
  #disconnect;
  #error;

  constructor(token) {
    assert(token === construction && Object.getPrototypeOf(this) === ManagedRoleStartup.prototype,
      "Capture the actual managed role startup source.");
    this.#source = { channel: process.channel, send: process.send, pid: process.pid, parentPid: process.ppid,
      uid: process.getuid(), argv: [...process.argv], command: process.execPath };
    this.#deadline = performance.now() + 10_000;
    this.#pending = PendingBrokerCredentialPrograms.capture();
    this.#receiveMessage = (frame, handle) => {
      try {
        this.assertOriginal();
        assert(handle === undefined, "Managed role startup does not accept transferred handles.");
        if (frame?.type === "cloudx-role-place") {
          assert(plainData(frame) && !this.#placeFrame && closed(frame, ["type", "schema", "reference", "allocationDigest", "executionId"]) &&
            frame.schema === 1 && closed(frame.reference, ["operationId", "role", "allocationId"]) &&
            ["web", "lifecycle", "broker"].includes(frame.reference.role) &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(frame.reference.allocationId) &&
            typeof frame.reference.operationId === "string" && frame.reference.operationId.length > 0 &&
            /^sha256:[a-f0-9]{64}$/.test(frame.allocationDigest) && typeof frame.executionId === "string" && frame.executionId.length > 0 &&
            Buffer.byteLength(canonicalJson(frame)) <= 65536, "Managed role placement frame is duplicate, foreign or oversized.");
          this.#placeFrame = { original: frame, value: structuredClone(frame) };
          this.#place.resolve(frame);
        } else if (frame?.type === "cloudx-role-start") {
          assert(plainData(frame), "Original role-start requires closed plain data without hidden fields.");
          assert(this.#placedInvoked && !this.#startFrame && closed(frame, ["type", "allocation", "execution"]) &&
            same(reference(frame.allocation), this.#placeFrame.value.reference) && frame.allocation.allocationDigest === this.#placeFrame.value.allocationDigest &&
            frame.execution?.executionId === this.#placeFrame.value.executionId && Buffer.byteLength(canonicalJson(frame)) <= 1024 * 1024,
          "Original role-start is duplicate or arrived before the placed-send phase.");
          this.#startFrame = { original: frame, value: structuredClone(frame) };
          this.#start.resolve(frame);
        }
      } catch (reason) { this.#fail(reason); }
    };
    this.#disconnect = () => this.#fail(Error("The original managed role IPC disconnected; retain its roots."));
    this.#error = reason => this.#fail(reason);
    process.on("message", this.#receiveMessage);
    process.once("disconnect", this.#disconnect);
    process.once("error", this.#error);
    this.#timer = setTimeout(() => this.#fail(Error("Managed role startup exceeded its original10s deadline.")), 10_000);
    this.#timer.unref();
    this.#listening = this.#send({ type: "managed-role-listening", schema: 1 });
    Object.freeze(this);
  }

  static capture() {
    assert(arguments.length === 0 && process.platform === "linux" && process.connected && process.channel &&
      typeof process.send === "function" && process.ppid > 1 && process.getuid() === process.geteuid() &&
      process.argv.length === 3 && typeof process.argv[2] === "string" && path.isAbsolute(process.argv[2]),
    "Managed role capture requires actual original IPC and one fixed argv[2] descriptor, not caller source data.");
    return new ManagedRoleStartup(construction);
  }

  #fail(reason) {
    this.#failure ??= { reason };
    this.#failed.reject(this.#failure.reason);
    this.#place.reject(this.#failure.reason);
    this.#start.reject(this.#failure.reason);
    for (const response of this.#sending) response.reject(this.#failure.reason);
    this.#sending.clear();
    clearTimeout(this.#timer);
    this.#pending?.close();
    process.removeListener("message", this.#receiveMessage);
    process.removeListener("disconnect", this.#disconnect);
    process.removeListener("error", this.#error);
    return this.#failure.reason;
  }

  assertOriginal() {
    if (this.#failure) throw this.#failure.reason;
    try {
      assert(!this.#closed && process.connected && process.channel === this.#source.channel && process.send === this.#source.send &&
        process.pid === this.#source.pid && process.ppid === this.#source.parentPid && process.getuid() === this.#source.uid &&
        process.geteuid() === this.#source.uid && process.execPath === this.#source.command && same(process.argv, this.#source.argv) &&
        (this.#claimed || performance.now() < this.#deadline), "The original managed role channel, parent, invocation or deadline changed.");
      if (this.#checkpoint) this.#readCheckpoint();
      assert(!this.#placeFrame || same(this.#placeFrame.original, this.#placeFrame.value), "The exact original placement frame changed.");
    } catch (reason) { throw this.#fail(reason); }
  }

  #send(message) {
    const answer = deferred();
    this.#sending.add(answer);
    try {
      this.assertOriginal();
      process.send(message, error => {
        this.#sending.delete(answer);
        if (error != null) { answer.reject(this.#fail(error)); return; }
        try { this.assertOriginal(); answer.resolve(); } catch (reason) { answer.reject(reason); }
      });
    } catch (reason) { answer.reject(this.#fail(reason)); }
    return answer.promise;
  }

  #snapshot(state) {
    const place = this.#placeFrame.value;
    const row = state.handoffs?.["original-bootstrap"];
    const allocation = state.operations[place.reference.operationId]?.roleLaunches?.[place.reference.role];
    const lease = state.leases[`role:${place.reference.allocationId}`];
    assert(row?.bootstrap?.topology === "managed-service-child" &&
      ["selection-committed", "ownership-committed", "complete"].includes(row.stage) &&
      Number.isSafeInteger(row.mutator?.epoch) && row.mutator.epoch > 0 && row.mutator.transferId === row.transferId &&
      row.mutator.identity?.pid === this.#source.parentPid && same(row.mutator.identity, row.helper?.identity) &&
      row.bootstrap.configurationFile === this.#startup.file && row.bootstrap.bootTargetDigest === this.#startup.bootTargetDigest &&
      allocation && !allocation.custody && same(reference(allocation), place.reference) && allocation.allocationDigest === place.allocationDigest &&
      allocation.installationRoot === this.#startup.configuration.host.root && allocation.hostInstanceId === row.mutator.identity.hostInstanceId &&
      ["accepted", "dispatched", "live"].includes(allocation.stage) && allocation.execution?.executionId === place.executionId &&
      allocation.execution.pid === this.#source.pid && allocation.execution.owner?.kind === "installation" &&
      allocation.execution.owner.hostInstanceId === allocation.hostInstanceId && allocation.execution.owner.operationId === allocation.operationId &&
      allocation.execution.owner.attemptId === allocation.attempt && lease?.kind === "role-launch" && lease.hostInstanceId === allocation.hostInstanceId &&
      same(lease.consumer, place.reference) && same(lease.components, allocation.components), "The original managed C epoch, role allocation, execution or roots changed.");
    assertRoleSelection(state, allocation, allocation.hostInstanceId);
    const host = row.selected?.runtimes?.host;
    const origin = findOperationByDigest(state, allocation.manifestDigest);
    const hostOrigin = host && findOperationByDigest(state, host.manifestDigest);
    assert(origin?.manifest && hostOrigin?.manifest && manifestDigest(origin.manifest) === allocation.manifestDigest &&
      manifestDigest(hostOrigin.manifest) === host.manifestDigest, "Original C/R manifests do not match their exact selected digests.");
    return { mutator: row.mutator, helper: row.helper, bootstrap: row.bootstrap, host,
      allocation: allocationSource(allocation), execution: allocation.execution, lease,
      manifest: origin.manifest, hostManifest: hostOrigin.manifest };
  }

  #readCheckpoint() {
    return this.#journal.readExisting(state => {
      const current = this.#snapshot(state);
      assert(!this.#checkpoint || same(current, this.#checkpoint), "The original managed role source checkpoint changed.");
      return structuredClone(current);
    });
  }

  #file(manifest, entry, closure) {
    const component = manifest.components.find(value => value.id === entry?.componentId);
    assert(component && closure.includes(component.digest) && entry.args === undefined,
      "Managed role interpreter, bootstrap and entry must belong to their approved complete closure.");
    return path.join(this.#store.componentPath(component.digest), entry.path);
  }

  async #verifySelection() {
    this.#startup = await ManagedStartupConfig.read(this.#source.argv[2]);
    this.assertOriginal();
    this.#journal = new ReleaseJournal(this.#startup.configuration.host.root);
    this.#store = new ArtifactStore({ root: path.join(this.#startup.configuration.host.root, "artifacts") });
    this.#checkpoint = this.#readCheckpoint();
    this.#allocation = this.#checkpoint.allocation;
    this.#execution = this.#checkpoint.execution;
    this.#trust = await ManagedDistributionTrust.read();
    this.assertOriginal();
    const catalog = this.#trust.catalogAt(this.#startup.configuration.host.approvalDirectory);
    this.#selection = await ManagedReleaseSelection.fromCatalog(catalog, { digest: this.#checkpoint.host.manifestDigest });
    this.assertOriginal();
    assert(same(this.#selection.manifest, this.#checkpoint.hostManifest), "The approved C manifest differs from its original journal.");
    this.#runtime = await ManagedHostRuntime.fromCatalog(catalog, this.#store, { digest: this.#allocation.manifestDigest });
    this.assertOriginal();
    const manifest = this.#checkpoint.manifest;
    const closure = resolveComponentClosure(manifest, [manifest.entrypoints[this.#allocation.role].componentId]);
    assert(same([...closure].sort(), [...this.#allocation.components].sort()) && this.#allocation.componentDigest ===
      manifest.components.find(component => component.id === manifest.entrypoints[this.#allocation.role].componentId)?.digest &&
      same(this.#allocation.componentDirectories, this.#allocation.components.map(digest => this.#store.componentPath(digest))) &&
      this.#source.command === this.#file(manifest, manifest.entrypoints.node, closure) &&
      this.#source.argv[1] === this.#file(manifest, manifest.entrypoints["role-bootstrap"], closure) &&
      this.#allocation.entry === this.#file(manifest, manifest.entrypoints[this.#allocation.role], closure) &&
      this.#allocation.command === this.#source.command && same(this.#allocation.args, this.#source.argv.slice(1)),
    "The actual R interpreter, bootstrap, descriptor or entry differs from its approved allocation.");
    const hostManifest = this.#checkpoint.hostManifest;
    const hostClosure = resolveComponentClosure(hostManifest, [hostManifest.entrypoints.host.componentId]);
    const bootstrap = this.#checkpoint.bootstrap;
    assert(bootstrap.command === this.#file(hostManifest, hostManifest.entrypoints.node, hostClosure) &&
      bootstrap.entry === this.#file(hostManifest, hostManifest.entrypoints.bootstrap, hostClosure) &&
      await managedHostKernelIO.commandLine(this.#source.parentPid) === [bootstrap.command, bootstrap.entry, this.#startup.file, ""].join("\0"),
    "The actual original C interpreter/bootstrap/descriptor invocation changed.");
    this.assertOriginal();
    for (const component of [...manifest.components.filter(value => closure.includes(value.digest)), ...hostManifest.components.filter(value => hostClosure.includes(value.digest))]) {
      assert(await this.#store.verify(this.#store.componentPath(component.digest), component) === true, "Managed role component artifact verification failed.");
      this.assertOriginal();
    }
    this.#scope = new NativeSelfScope({ bridge: this.#runtime.bridge() });
  }

  async #kernel() {
    this.assertOriginal();
    const parent = await observeManagedProcess(this.#source.parentPid);
    this.assertOriginal();
    const self = await observeManagedProcess(this.#source.pid);
    this.assertOriginal();
    assert(parent.pid === this.#source.parentPid && self.pid === this.#source.pid && self.parentPID === parent.pid &&
      parent.uid === this.#source.uid && self.uid === parent.uid && parent.bootId === self.bootId &&
      `${parent.bootId}:${parent.startTime}` === this.#checkpoint.mutator.identity.processIdentity &&
      parent.pidNamespace === this.#checkpoint.mutator.identity.pidNamespace &&
      `${self.bootId}:${self.startTime}` === this.#execution.identity && self.bootId === this.#execution.bootId &&
      self.pidNamespace === this.#execution.pidNamespace && parent.executable === this.#checkpoint.bootstrap.command && self.executable === this.#source.command &&
      ["pidNamespace", "mountNamespace", "networkNamespace"].every(key => self[key] === parent[key]) &&
      (!this.#parent || same(stableParent(parent), this.#parent)) && (!this.#self || same(self, this.#self)),
    "The actual original C/R birth, parent, UID, namespace, executable or scope changed.");
    assert(await managedHostKernelIO.commandLine(this.#source.pid) === [...this.#source.argv, ""].join("\0"),
      "The original managed R command line changed.");
    this.assertOriginal();
    return { parent, self };
  }

  async #current() {
    this.assertOriginal();
    await this.#startup.assertCurrent(); this.assertOriginal();
    await this.#trust.assertCurrent(); this.assertOriginal();
    await this.#selection.assertCurrent(); this.assertOriginal();
    await this.#runtime.assertCurrent(); this.assertOriginal();
    const before = await this.#kernel();
    if (this.#grant) {
      const scope = await this.#scope.assertCurrent(this.#grant);
      this.assertOriginal();
      assert(same(scope.self, before.self) && same(scope.manager, this.#service.manager) &&
        scope.origin.parentPID === before.parent.pid && scope.origin.parentStartTime === before.parent.startTime &&
        same({ unit: scope.origin.unit, invocationId: scope.origin.invocationId, controlGroup: scope.origin.controlGroup }, this.#checkpoint.bootstrap.service),
      "The original native self-scope origin or full manager changed.");
      if (this.#startFrame) this.#assertPlacement(scope, before);
    }
    const after = await this.#kernel();
    assert(same(stableParent(before.parent), stableParent(after.parent)) && same(before.self, after.self),
      "Original C/R kernel facts changed during runtime/scope verification.");
  }

  #assertPlacement(scope, facts) {
    this.#journal.readExisting(state => {
      this.#snapshot(state);
      const stored = state.operations[this.#allocation.operationId].roleLaunches[this.#allocation.role];
      const frame = this.#startFrame.value;
      const placement = readManagedRoleScope(stored.placement);
      const observation = placement.observation;
      assert(observation.scope.unit === `cloudx-role-${this.#allocation.role}-${this.#allocation.allocationId}.scope` && validPhase(observation.host.unit) &&
        observation.host.unit.mainPID === facts.parent.pid && same(stableHost(observation.host), stableHost(this.#service)) &&
        same(stableParent(observation.host.self), stableParent(facts.parent)) && same(observation.execution, facts.self) &&
        same(observation.scope, scope.scope) && same(frame.allocation.placement, placement) &&
        ["dispatched", "live"].includes(stored.stage) && same(allocationSource(frame.allocation), this.#allocation) &&
        same(frame.execution, this.#execution) && same(this.#startFrame.original, frame),
      "The tagged independent managed placement, original start or dispatched execution changed.");
    });
  }

  async receive() {
    try {
      this.assertOriginal();
      assert(arguments.length === 0 && !this.#receiving, "Managed role startup receives its private inbox once, without caller data.");
      this.#receiving = true;
      return await Promise.race([this.#receive(), this.#failed.promise]);
    } catch (reason) { throw this.#fail(reason); }
  }

  async #receive() {
    try {
      await this.#listening; this.assertOriginal();
      await this.#place.promise; this.assertOriginal();
      assert(same(this.#placeFrame.original, this.#placeFrame.value), "Original placement frame changed after receipt.");
      await this.#verifySelection();
      await this.#current();
      const before = await this.#kernel();
      this.#parent = stableParent(before.parent);
      const observed = await this.#runtime.bridge().observeService();
      this.assertOriginal();
      assert(same(observed.self, before.self) && same(serviceBinding(observed), this.#checkpoint.helper.manager) &&
        observed.unit.mainPID === before.parent.pid && observed.unit.controlGroup === before.parent.controlGroup && validPhase(observed.unit),
      "Managed R requires the actual original C service MainPID, full manager and source cgroup.");
      this.#service = { ...structuredClone(observed), self: before.parent };
      this.#grant = await this.#scope.enter({ allocationId: this.#allocation.allocationId, role: this.#allocation.role });
      this.assertOriginal();
      this.#self = (await this.#kernel()).self;
      await this.#current();
      this.#placedInvoked = true;
      await this.#send({ ...this.#placeFrame.value, type: "cloudx-role-placed" });
      this.#placedSent = true;
      this.assertOriginal();
      await this.#start.promise;
      await this.#current();
      if (this.#allocation.role === "broker") this.#broker = await this.#pending.receive(this.#startFrame.original, this);
      else this.#pending.close();
      await this.#current();
      this.#claimed = true;
      clearTimeout(this.#timer);
      return Object.freeze({ allocation: structuredClone(this.#startFrame.value.allocation), execution: structuredClone(this.#execution) });
    } catch (reason) { throw this.#fail(reason); }
  }

  assertBrokerReception(reception, frame) {
    this.assertOriginal();
    assert(this.#allocation?.role === "broker" && reception === this.#pending && frame === this.#startFrame?.original && this.#grant &&
      this.#placedSent && same(frame, this.#startFrame.value), "The exact managed startup's original B reception/start is required.");
  }

  originalBrokerPrograms() {
    this.assertOriginal();
    assert(this.#claimed && this.#broker, "The original managed broker source has not been claimed.");
    return this.#broker;
  }

  async assertCurrent() {
    try { assert(this.#grant && this.#startFrame, "Original managed placement/start source is required."); await this.#current(); }
    catch (reason) { throw this.#fail(reason); }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#fail(Error("Original managed role startup was closed."));
    process.removeListener("message", this.#receiveMessage);
    process.removeListener("disconnect", this.#disconnect);
    process.removeListener("error", this.#error);
  }
}
