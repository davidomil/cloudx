import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { assert, canonicalJson, resolveComponentClosure } from "./manifest.mjs";
import { assertReceivedInstallationJournal } from "./installation-lock.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { observeOriginalEndpoint } from "./role-launches.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const checkpoint = (state) => ({ active: state.active, transfer: state.handoffs["original-bootstrap"] });

export class OriginalInstallationHost {
  #custody;
  #journal;
  #store;
  #placement;
  #endpoint;
  #observations = new WeakMap();
  constructor({ custody, journal, store, placement, endpoint }) {
    assertReceivedInstallationJournal(custody, journal);
    assert(
      store instanceof ArtifactStore && placement instanceof SystemdOriginalPlacement &&
        path.isAbsolute(endpoint),
      "Original installation host requires its actual artifact store, placement and control endpoint.",
    );
    this.#custody = custody;
    this.#journal = journal;
    this.#store = store;
    this.#placement = placement;
    this.#endpoint = endpoint;
  }
  assertOwner(custody, journal) {
    assert(custody === this.#custody && journal === this.#journal,
      "Original installation host belongs to another custody or journal.");
    assertReceivedInstallationJournal(custody, journal);
  }
  async observe(active) {
    active = structuredClone(active);
    await this.#custody.assertCurrent();
    const before = this.#journal.readExisting((state) => structuredClone(checkpoint(state)));
    const transfer = before.transfer;
    const selected = active?.runtimes?.host;
    const identity = this.#custody.identity;
    assert(
      same(before.active, active) && selected && !selected.launchRef &&
        transfer?.bootstrap.topology === "original-host-child" &&
        ["selection-committed", "ownership-committed", "complete"].includes(transfer.stage) &&
        same(transfer.mutator.identity, identity) &&
        same(transfer.helper.identity, identity) &&
        same(transfer.selected.runtimes.host, selected) && identity.pid === process.pid,
      "The actual received host must own the selected bootstrap epoch, not a host child reference.",
    );
    const manifest = this.#journal.readExisting((state) =>
      structuredClone(state.operations[transfer.operationId]?.manifest));
    const host = manifest?.entrypoints?.host;
    const bootstrap = manifest?.entrypoints?.bootstrap;
    const node = manifest?.entrypoints?.node;
    assert(host && bootstrap && node, "Original selected host closure is unavailable.");
    const components = resolveComponentClosure(manifest, [host.componentId]);
    const closure = manifest.components.filter((component) => components.includes(component.digest));
    const loadedModule = fileURLToPath(import.meta.url);
    assert(
      selected.manifestDigest === transfer.selected.manifestDigest &&
        manifest.components.find((component) => component.id === host.componentId)?.digest === selected.componentDigest &&
        closure.some((component) => component.files.some((file) =>
          path.join(this.#store.componentPath(component.digest), file.path) === loadedModule)),
      "The running installation host module must belong to the selected immutable host closure.",
    );
    for (const component of closure)
      await this.#store.verify(this.#store.componentPath(component.digest), component);
    assert(
      process.execPath === transfer.bootstrap.command &&
        process.argv[1] === transfer.bootstrap.entry &&
        process.argv[2] === transfer.bootstrap.configurationFile,
      "The selected installation host must be the original fixed interpreter and bootstrap invocation.",
    );
    const scope = await this.#placement.captureOriginalScope();
    assert(
      scope.unit === transfer.helper.manager.unit &&
        scope.invocationId === transfer.helper.manager.invocationId &&
        scope.controlGroup === transfer.helper.manager.controlGroup &&
        scope.execution.pid === identity.pid &&
        scope.execution.processIdentity === identity.processIdentity &&
        scope.execution.pidNamespace === identity.pidNamespace,
      "The actual installation host must retain its original placed scope and process identity.",
    );
    const endpointIdentity = await observeOriginalEndpoint(this.#endpoint, process.pid);
    await this.#placement.assertOriginalScope(scope);
    await this.#custody.assertCurrent();
    assert(this.#journal.readExisting((state) => same(checkpoint(state), before)),
      "Original installation host selection changed during observation.");
    const allocationDigest = `sha256:${createHash("sha256").update(canonicalJson({
      bootstrap: transfer.bootstrap, identity, scope, selected,
    })).digest("hex")}`;
    const observation = {
      ...selected,
      hostInstanceId: identity.hostInstanceId,
      allocationDigest,
      components,
      endpoint: this.#endpoint,
      endpointIdentity,
      instanceId: identity.hostInstanceId,
      executionId: transfer.transferId,
      admission: "active",
      owner: {
        pid: identity.pid,
        identity: identity.processIdentity,
        execution: {
          executionId: transfer.transferId,
          bootId: identity.processIdentity.split(":")[0],
          pidNamespace: identity.pidNamespace,
          owner: {
            kind: "installation",
            hostInstanceId: identity.hostInstanceId,
            operationId: transfer.operationId,
            attemptId: transfer.attempt,
          },
        },
      },
    };
    this.#observations.set(observation, { before, value: structuredClone(observation) });
    return observation;
  }
  assertObservation(state, observation) {
    const original = this.#observations.get(observation);
    assert(original && same(observation, original.value) && same(checkpoint(state), original.before),
      "The unchanged original installation host observation is required.");
    this.#custody.assertHeld();
    assertReceivedInstallationJournal(this.#custody, this.#journal);
  }
}
