import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { assert, canonicalJson, manifestDigest, resolveComponentClosure } from "./manifest.mjs";
import { assertReceivedInstallationJournal } from "./installation-lock.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedHostRuntime, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { managedHostKernelIO } from "./managed-host-kernel-io.mjs";
import { observeOriginalEndpoint } from "./role-launches.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const checkpoint = state => {
  const transfer = state.handoffs["original-bootstrap"];
  return { active: state.active, transfer, manifest: state.operations[transfer?.operationId]?.manifest };
};
const serviceBinding = ({ manager, unit }) => ({ unit: unit.id, invocationId: unit.invocationId,
  controlGroup: unit.controlGroup, ...manager });

export class ManagedInstallationHost {
  #custody;
  #journal;
  #store;
  #runtime;
  #startup;
  #bridge;
  #endpoint;
  #observations = new WeakMap();
  #failure;

  constructor({ custody, journal, store, runtime, startup }) {
    assertReceivedInstallationJournal(custody, journal);
    assert(store instanceof ArtifactStore && Object.getPrototypeOf(runtime) === ManagedHostRuntime.prototype &&
      Reflect.ownKeys(runtime).length === 0 && Object.isFrozen(runtime) &&
      Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype && Reflect.ownKeys(startup).length === 0 &&
      Object.isFrozen(startup) && startup.configuration.host.root === custody.root &&
      journal.root === custody.root && store.root === path.join(custody.root, "artifacts"),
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

  async observe(active) {
    if (this.#failure) throw this.#failure.reason;
    try {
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
      const observed = await this.#current(selected.manifestDigest);
      assert(identity.processIdentity === `${observed.self.bootId}:${observed.self.startTime}` &&
        identity.pidNamespace === observed.self.pidNamespace && same(transfer.helper.manager, serviceBinding(observed)) &&
        same(transfer.bootstrap.service, { unit: observed.unit.id, invocationId: observed.unit.invocationId, controlGroup: observed.unit.controlGroup }),
      "The delegated managed host, manager birth or service invocation changed.");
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
      this.#observations.set(observation, { before, value: structuredClone(observation) });
      return observation;
    } catch (reason) { this.#failure = { reason }; throw reason; }
  }

  assertObservation(state, observation) {
    this.assertOwner(this.#custody, this.#journal);
    const original = this.#observations.get(observation);
    assert(original && same(observation, original.value) && same(checkpoint(state), original.before),
      "The unchanged original managed host observation is required; copied facts do not establish ownership.");
    this.#custody.assertHeld();
  }
}
