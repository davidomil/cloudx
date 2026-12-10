import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { assert, canonicalJson, manifestDigest, resolveComponentClosure } from "./manifest.mjs";
import { assertReceivedInstallationJournal, readOriginalManagedParent, assertOriginalManagedParent } from "./installation-lock.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedHostRuntime, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { managedControlGroup, managedHostKernelIO } from "./managed-host-kernel-io.mjs";
import { OriginalRoleLaunches, observeOriginalEndpoint } from "./role-launches.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const checkpoint = state => {
  const transfer = state.handoffs["original-bootstrap"];
  return { active: state.active, transfer, manifest: state.operations[transfer?.operationId]?.manifest };
};
const serviceBinding = ({ manager, unit }) => ({ unit: unit.id, invocationId: unit.invocationId,
  controlGroup: unit.controlGroup, ...manager });
const samePreparation = (left, right) => same(left.observed, right.observed) && same(left.source, right.source) &&
  same(left.parent, right.parent);

function assertManagedBinding(transfer, identity, observed) {
  assert(identity.processIdentity === `${observed.self.bootId}:${observed.self.startTime}` &&
    identity.pidNamespace === observed.self.pidNamespace && same(transfer.helper.manager, serviceBinding(observed)) &&
    same(transfer.bootstrap.service, { unit: observed.unit.id, invocationId: observed.unit.invocationId, controlGroup: observed.unit.controlGroup }),
  "The delegated managed host, manager birth or service invocation changed.");
}

export class ManagedInstallationHost {
  #custody;
  #journal;
  #store;
  #runtime;
  #startup;
  #bridge;
  #endpoint;
  #observations = new WeakMap();
  #preparations = new WeakMap();
  #checkpoints = new WeakMap();
  #failure;

  constructor({ custody, journal, store, runtime, startup }) {
    assertReceivedInstallationJournal(custody, journal);
    assert(store instanceof ArtifactStore && Object.getPrototypeOf(runtime) === ManagedHostRuntime.prototype &&
      Reflect.ownKeys(runtime).length === 0 && Object.isFrozen(runtime) &&
      Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype && Reflect.ownKeys(startup).length === 0 &&
      Object.isFrozen(startup) && startup.configuration.host.root === custody.root &&
      journal.root === custody.root && journal.file === path.join(custody.root, "registry.sqlite") &&
      store.root === path.join(custody.root, "artifacts"),
    "The original received managed host requires its exact store, runtime, descriptor and installation root.");
    this.#custody = custody;
    this.#journal = journal;
    this.#store = store;
    this.#runtime = runtime;
    this.#startup = startup;
    this.#bridge = runtime.bridge();
    this.#endpoint = startup.configuration.host.socketPath;
  }

  assertOwner(custody, journal) {
    if (this.#failure) throw this.#failure.reason;
    assert(custody === this.#custody && journal === this.#journal, "The managed installation host belongs to another original owner.");
    assert(journal.root === custody.root && journal.file === path.join(custody.root, "registry.sqlite") &&
      this.#store.root === path.join(custody.root, "artifacts"),
    "The managed host requires the unchanged original registry path and artifact root.");
    assertReceivedInstallationJournal(custody, journal);
  }

  async #current(digest) {
    this.assertOwner(this.#custody, this.#journal);
    await this.#custody.assertCurrent();
    await this.#startup.assertCurrent();
    await this.#runtime.assertSelection(this.#store, { digest });
    const before = await managedHostKernelIO.observeProcess(process.pid);
    const observed = await this.#bridge.observeService();
    const after = await managedHostKernelIO.observeProcess(process.pid);
    const { self, manager, unit } = observed;
    assert(same(before, after) && same(self, after) && self.pid === process.pid &&
      self.parentPID === process.ppid && self.parentPID === manager.pid &&
      self.uid === process.getuid() && self.uid === process.geteuid() && manager.uid === self.uid &&
      self.executable === process.execPath && unit.controlGroup === self.controlGroup &&
      unit.mainPID === process.pid && unit.notifyAccess === "main" && unit.activeState === "active" && unit.subState === "running",
    "The managed host requires its actual adopted active MainPID, original manager and unchanged kernel identity.");
    return observed;
  }

  #selection(active) {
    this.assertOwner(this.#custody, this.#journal);
    active = structuredClone(active);
    const before = this.#journal.readExisting(state => structuredClone(checkpoint(state)));
    const transfer = before.transfer;
    const selected = active?.runtimes?.host;
    const identity = this.#custody.identity;
    assert(same(before.active, active) && selected && !selected.launchRef &&
      transfer?.bootstrap.topology === "managed-service-child" &&
      ["selection-committed", "ownership-committed", "complete"].includes(transfer.stage) &&
      Number.isSafeInteger(transfer.mutator?.epoch) && transfer.mutator.epoch > 0 &&
      same(transfer.mutator.identity, identity) && same(transfer.helper.identity, identity) &&
      same(transfer.selected.runtimes.host, selected) && identity.pid === process.pid &&
      transfer.bootstrap.bootTargetDigest === this.#startup.bootTargetDigest,
    "The selected managed host must own the exact delegated epoch, bootstrap topology and retained boot target.");
    const manifest = before.manifest;
    assert(manifest && manifestDigest(manifest) === selected.manifestDigest,
      "The original operation manifest must match the exact runtime-bound selected digest.");
    const host = manifest?.entrypoints?.host;
    const bootstrap = manifest?.entrypoints?.bootstrap;
    const node = manifest?.entrypoints?.node;
    assert(host && bootstrap && node, "The original managed host closure is unavailable.");
    const closure = managedBootstrapComponents(manifest);
    const components = closure.map(component => component.digest);
    const hostClosure = resolveComponentClosure(manifest, [host.componentId]);
    const componentPath = entry => {
      const component = closure.find(component => component.id === entry.componentId);
      assert(component, "The running managed entry must belong to the retained bootstrap closure.");
      return path.join(this.#store.componentPath(component.digest), entry.path);
    };
    assert(selected.manifestDigest === transfer.selected.manifestDigest &&
      closure.find(component => component.id === host.componentId)?.digest === selected.componentDigest &&
      closure.some(component => hostClosure.includes(component.digest) && component.files.some(file =>
        path.join(this.#store.componentPath(component.digest), file.path) === fileURLToPath(import.meta.url))) &&
      process.execPath === componentPath(node) && process.execPath === transfer.bootstrap.command &&
      process.argv[1] === componentPath(bootstrap) && process.argv[1] === transfer.bootstrap.entry &&
      process.argv[2] === this.#startup.file && process.argv[2] === transfer.bootstrap.configurationFile && process.argv.length === 3,
    "The running managed module, interpreter, bootstrap and descriptor must match the exact selected invocation.");
    return { before, transfer, selected, identity, closure, components };
  }

  async observe(active) {
    if (this.#failure) throw this.#failure.reason;
    try {
      const { before, transfer, selected, identity, closure, components } = this.#selection(active);
      const observed = await this.#current(selected.manifestDigest);
      assertManagedBinding(transfer, identity, observed);
      for (const component of closure)
        assert(await this.#store.verify(this.#store.componentPath(component.digest), component) === true,
          "The selected managed bootstrap artifact changed.");
      const endpointIdentity = await observeOriginalEndpoint(this.#endpoint, process.pid);
      assert(same(observed, await this.#current(selected.manifestDigest)) &&
        this.#journal.readExisting(state => same(checkpoint(state), before)),
      "The original managed host or selection changed during observation.");
      const allocationDigest = `sha256:${createHash("sha256").update(canonicalJson({
        bootstrap: transfer.bootstrap, identity, service: observed, selected,
      })).digest("hex")}`;
      const observation = { ...selected, hostInstanceId: identity.hostInstanceId, allocationDigest, components,
        endpoint: this.#endpoint, endpointIdentity, instanceId: identity.hostInstanceId,
        executionId: transfer.transferId, admission: "active", owner: {
          pid: identity.pid, identity: identity.processIdentity, execution: {
            executionId: transfer.transferId, bootId: observed.self.bootId, pidNamespace: identity.pidNamespace,
            owner: { kind: "installation", hostInstanceId: identity.hostInstanceId, operationId: transfer.operationId, attemptId: transfer.attempt },
          },
        } };
      this.#observations.set(observation, { before, value: structuredClone(observation), service: structuredClone(observed) });
      return observation;
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  async #currentPrepared(digest) {
    this.assertOwner(this.#custody, this.#journal);
    const source = await readOriginalManagedParent(this.#custody, this.#journal);
    assertOriginalManagedParent(this.#custody, this.#journal, source);
    await this.#startup.assertCurrent();
    await this.#runtime.assertSelection(this.#store, { digest });
    const before = await managedHostKernelIO.observeProcess(process.pid);
    const parent = await managedHostKernelIO.observeProcess(source.pid);
    const observed = await this.#bridge.observeService();
    const parentAfter = await managedHostKernelIO.observeProcess(source.pid);
    const after = await managedHostKernelIO.observeProcess(process.pid);
    const { self, manager, unit } = observed;
    assert(same(before, after) && same(self, after) && same(parent, parentAfter) &&
      self.pid === process.pid && self.parentPID === process.ppid && self.parentPID === source.pid &&
      self.uid === process.getuid() && self.uid === process.geteuid() && manager.uid === self.uid &&
      self.executable === process.execPath && unit.controlGroup === self.controlGroup &&
      parent.pid === source.pid && `${parent.bootId}:${parent.startTime}` === source.processIdentity &&
      parent.pidNamespace === source.pidNamespace && parent.parentPID === manager.pid &&
      parent.uid === self.uid && parent.bootId === self.bootId && parent.controlGroup === self.controlGroup &&
      ["pidNamespace", "mountNamespace", "networkNamespace"].every(namespace => parent[namespace] === self[namespace]) &&
      unit.mainPID === process.pid && unit.notifyAccess === "main" && unit.activeState === "activating" && unit.subState === "start",
    "Managed preparation requires the exact live original parent, child namespaces and accepted activating MainPID.");
    const currentSource = await readOriginalManagedParent(this.#custody, this.#journal);
    assertOriginalManagedParent(this.#custody, this.#journal, source);
    assertOriginalManagedParent(this.#custody, this.#journal, currentSource);
    assert(same(source, currentSource), "The original managed parent changed during preparation.");
    this.#custody.assertHeld();
    return { source: currentSource, parent, observed };
  }

  async observePrepared(active) {
    if (this.#failure) throw this.#failure.reason;
    try {
      const { before, transfer, selected, identity, closure } = this.#selection(active);
      assert(["selection-committed", "ownership-committed"].includes(transfer.stage),
        "Only the original unfinished managed selection can produce a preparation proof.");
      const prepared = await this.#currentPrepared(selected.manifestDigest);
      assertManagedBinding(transfer, identity, prepared.observed);
      for (const component of closure)
        assert(await this.#store.verify(this.#store.componentPath(component.digest), component) === true,
          "The selected managed bootstrap artifact changed.");
      await observeOriginalEndpoint(this.#endpoint, process.pid);
      const current = await this.#currentPrepared(selected.manifestDigest);
      assertOriginalManagedParent(this.#custody, this.#journal, prepared.source);
      assert(samePreparation(prepared, current) &&
        this.#journal.readExisting(state => same(checkpoint(state), before)),
      "The original managed preparation or selection changed during observation.");
      const proof = Object.freeze({});
      this.#preparations.set(proof, { before, prepared: current });
      return proof;
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  assertPreparedObservation(state, proof) {
    if (this.#failure) throw this.#failure.reason;
    try {
      this.assertOwner(this.#custody, this.#journal);
      const original = this.#preparations.get(proof);
      assert(original && same(checkpoint(state), original.before),
        "The original unchanged managed preparation proof is required before ownership commit.");
      assertOriginalManagedParent(this.#custody, this.#journal, original.prepared.source);
      assert(this.#journal.readExisting(current => same(checkpoint(current), original.before)),
        "The original managed selection changed before ownership commit.");
      this.#custody.assertHeld();
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  assertObservation(state, observation) {
    this.assertOwner(this.#custody, this.#journal);
    const original = this.#observations.get(observation);
    assert(original && same(observation, original.value) && same(checkpoint(state), original.before),
      "The unchanged original managed host observation is required; copied facts do not establish ownership.");
    this.#custody.assertHeld();
  }

  #assertLaunches(launches) {
    assert(launches instanceof OriginalRoleLaunches && Object.getPrototypeOf(launches) === OriginalRoleLaunches.prototype &&
      launches.journal === this.#journal && launches.store === this.#store &&
      launches.hostInstanceId === this.#custody.identity.hostInstanceId,
    "The original managed role registry, journal, store and host must remain bound.");
  }

  async observeCheckpoint(observation, launches) {
    if (this.#failure) throw this.#failure.reason;
    try {
      const original = this.#observations.get(observation);
      const current = () => {
        this.assertOwner(this.#custody, this.#journal);
        return this.#journal.readExisting(state => {
          this.assertObservation(state, observation);
          this.#assertLaunches(launches);
        });
      };
      current();
      const transfer = original.before.transfer;
      assert(transfer.schema === 1 && transfer.stage === "ownership-committed" && transfer.previous === null &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(transfer.transferId),
      "Only the original first managed completion can produce its live checkpoint.");
      const machineId = await managedHostKernelIO.machineId();
      current();
      assert(/^[a-f0-9]{32}$/.test(machineId) && !/^0+$/.test(machineId),
        "The live managed checkpoint requires the actual nonempty machine identity.");
      await managedHostKernelIO.assertLocalRoot(this.#custody.root);
      current();
      const trees = await OriginalRoleLaunches.prototype.observeManagedLocalTrees.call(launches, original.before.active);
      current();
      assert(same(original.service, await this.#current(observation.manifestDigest)),
        "The final managed service changed during checkpoint observation.");
      current();
      assert(await managedHostKernelIO.machineId() === machineId,
        "The machine identity changed during live checkpoint observation.");
      current();
      const localTrees = this.#journal.readExisting(state =>
        OriginalRoleLaunches.prototype.assertManagedLocalTrees.call(launches, state, trees));
      const { self, unit } = original.service;
      assert(localTrees.length === 3 && new Set(localTrees.map(tree => tree?.controlGroup)).size === 3 &&
        localTrees.every(tree => tree && Object.keys(tree).sort().join() === "controlGroup,device,inode" &&
          managedControlGroup(tree.controlGroup) && tree.controlGroup !== "/" && tree.controlGroup !== unit.controlGroup &&
          !unit.controlGroup.startsWith(`${tree.controlGroup}/`) && /^\d+$/.test(tree.device) && /^[1-9]\d*$/.test(tree.inode)),
      "The live checkpoint requires the three original independent role directory identities.");
      const value = { schema: 1, installationId: transfer.transferId, machineId, bootId: self.bootId,
        bootTargetDigest: transfer.bootstrap.bootTargetDigest, epoch: transfer.mutator.epoch,
        host: structuredClone(this.#custody.identity),
        unit: { id: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup },
        localTrees: structuredClone(localTrees), seal: null };
      const proof = Object.freeze({});
      this.#checkpoints.set(proof, { observation, launches, trees, value });
      return proof;
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  assertCheckpoint(state, observation, proof) {
    this.assertObservation(state, observation);
    this.#journal.readExisting(current => this.assertObservation(current, observation));
    const original = this.#checkpoints.get(proof);
    assert(original && original.observation === observation,
      "The original live managed checkpoint proof is required; copied facts do not authorize completion.");
    this.#assertLaunches(original.launches);
    assert(same(OriginalRoleLaunches.prototype.assertManagedLocalTrees.call(original.launches, state, original.trees), original.value.localTrees),
      "The original live role tree proof changed before checkpoint commit.");
    return structuredClone(original.value);
  }
}
