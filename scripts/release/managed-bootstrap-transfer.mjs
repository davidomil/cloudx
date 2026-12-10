import process from "node:process";
import path from "node:path";
import { assert, canonicalJson } from "./manifest.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { spawnOriginalChild } from "./original-child.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const transferOf = ({ operationId, attempt, transferId }) => ({ operationId, attempt, transferId });
function originalTransfer(state, reference) {
  const transfer = state.handoffs["original-bootstrap"];
  assert(transfer?.kind === "original-bootstrap" && transfer.schema === 1 &&
    same(transferOf(transfer), reference) && state.operations[reference.operationId]?.attempt === reference.attempt,
  "The exact original managed bootstrap reservation is required.");
  return transfer;
}

export class ManagedBootstrapTransfer {
  #source;
  #live;

  constructor({ journal, owner, store, placement, custody, startup, coordinator }) {
    assert(owner instanceof InstallationOwner && owner.journal === journal &&
      store instanceof ArtifactStore && store.root === path.join(journal.root, "artifacts") &&
      custody instanceof OriginalInstallationLock && custody.root === journal.root &&
      placement instanceof SystemdManagedHostPlacement && startup instanceof ManagedStartupConfig,
    "Managed bootstrap requires original installation, artifact, descriptor and coordinator owners.");
    const notifySocket = process.env.NOTIFY_SOCKET;
    assert(typeof notifySocket === "string" && /^[\/@]/.test(notifySocket) && !notifySocket.includes("\0") &&
      Buffer.byteLength(notifySocket) > 1 && Buffer.byteLength(notifySocket) <= 107,
    "Managed bootstrap requires its original bounded notification endpoint.");
    this.#source = { journal, owner, store, placement, custody, startup, coordinator, notifySocket };
  }

  #remaining(record) {
    if (record.failure) throw record.failure.reason;
    record.signal.throwIfAborted();
    const remaining = Math.ceil(record.expiresAt - performance.now());
    assert(remaining > 0, "The original managed bootstrap deadline expired; retain its roots.");
    return remaining;
  }

  async start(reference, { signal }) {
    assert(!this.#live, "The original managed bootstrap child cannot be replayed.");
    reference = structuredClone(reference);
    assert(reference && Object.keys(reference).sort().join() === "attempt,operationId,transferId" &&
      signal instanceof AbortSignal, "Managed bootstrap requires its exact reference and cancellation scope.");
    const record = { reference, signal, phase: "starting" };
    this.#live = record;
    const { journal, owner, store, placement, custody, startup, coordinator, notifySocket } = this.#source;
    try {
      signal.throwIfAborted();
      await custody.assertCurrent();
      await startup.assertCurrent();
      await placement.assertCoordinator(coordinator);
      const state = await journal.read();
      const transfer = originalTransfer(state, reference);
      record.expiresAt = performance.now() + transfer.deadlineMs;
      assert(transfer.stage === "reserved" && !transfer.helper && transfer.previous === null &&
        transfer.bootstrap.topology === "managed-service-child" &&
        same(transfer.mutator.identity, custody.identity) && owner.journal === journal &&
        Number.isSafeInteger(transfer.deadlineMs) && transfer.deadlineMs > 0 && transfer.deadlineMs <= 60000 &&
        transfer.bootstrap.configurationFile === startup.file && transfer.bootstrap.bootTargetDigest === startup.bootTargetDigest,
      "Only the original reserved managed first-startup invocation can dispatch its fixed child.");
      const manifest = state.operations[reference.operationId].manifest;
      const components = managedBootstrapComponents(manifest);
      const file = entry => {
        const component = components.find(component => component.id === entry?.componentId);
        assert(component && entry.args === undefined, "The managed interpreter and bootstrap must belong to the approved closure.");
        return path.join(store.componentPath(component.digest), entry.path);
      };
      const command = file(manifest.entrypoints.node);
      const args = [file(manifest.entrypoints.bootstrap), startup.file];
      assert(command === transfer.bootstrap.command && same(args, transfer.bootstrap.args) &&
        args[0] === transfer.bootstrap.entry && same(components.map(component => component.digest).sort(), [...transfer.bootstrap.components].sort()),
      "The original managed bootstrap command, arguments or complete closure changed.");
      for (const component of components)
        assert(await store.verify(store.componentPath(component.digest), component) === true,
          "The original managed bootstrap artifact changed before dispatch.");
      await startup.assertCurrent();
      await custody.assertCurrent();
      this.#remaining(record);
      await journal.withTransaction(current => {
        assert(same(originalTransfer(current, reference), transfer), "The original managed reservation changed before dispatch.");
        originalTransfer(current, reference).helper = { stage: "dispatching" };
      });
      this.#remaining(record);
      assert(process.env.NOTIFY_SOCKET === notifySocket, "The original managed notification endpoint changed before dispatch.");
      const runtimeDirectory = `/run/user/${process.getuid()}`;
      const child = record.child = spawnOriginalChild(command, args, {
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC", XDG_RUNTIME_DIR: runtimeDirectory,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDirectory}/bus`, NOTIFY_SOCKET: notifySocket },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
      const failed = reason => { record.failure ??= { reason }; };
      child.once("error", failed);
      child.once("exit", () => failed(Error("The original managed host child exited.")));
      child.once("disconnect", () => failed(Error("The original managed host child disconnected.")));
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(deadline);
          child.removeListener("spawn", spawned);
          child.removeListener("error", failedSpawn);
          error ? reject(error) : resolve();
        };
        const spawned = () => finish();
        const failedSpawn = error => finish(error);
        const deadline = setTimeout(() => finish(Error("The original managed host spawn timed out.")), this.#remaining(record));
        child.once("spawn", spawned);
        child.once("error", failedSpawn);
      });
      this.#remaining(record);
      record.invocation = await placement.retainHost(coordinator, { child, transferId: reference.transferId, command, args });
      const execution = await placement.assertHost(record.invocation);
      const observed = await placement.assertHostService(record.invocation);
      this.#remaining(record);
      assert(same(transfer.bootstrap.service, { unit: observed.unit.id, invocationId: observed.unit.invocationId,
        controlGroup: observed.unit.controlGroup }), "The original managed service changed during child dispatch.");
      record.identity = { hostInstanceId: reference.transferId, pid: execution.pid,
        processIdentity: `${execution.bootId}:${execution.startTime}`, pidNamespace: execution.pidNamespace };
      await journal.withTransaction(current => {
        const pending = originalTransfer(current, reference);
        assert(pending.stage === "reserved" && pending.helper?.stage === "dispatching" &&
          same(pending.bootstrap, transfer.bootstrap) && same(pending.mutator, transfer.mutator),
        "The original managed helper dispatch changed before placement commit.");
        pending.helper = { stage: "placed", identity: record.identity, manager: {
          unit: observed.unit.id, invocationId: observed.unit.invocationId, controlGroup: observed.unit.controlGroup, ...observed.manager,
        } };
      });
      record.phase = "placed";
      return Object.freeze({ ...record.identity });
    } catch (reason) {
      record.failure ??= { reason };
      throw reason;
    }
  }

  async delegate(reference) {
    reference = structuredClone(reference);
    const record = this.#live;
    assert(record?.phase === "placed" && same(record.reference, reference) && !record.failure,
      "Delegate only the exact original placed managed child once.");
    record.phase = "delegating";
    const { journal, owner, placement, custody } = this.#source;
    let exchange;
    try {
      this.#remaining(record);
      const before = await journal.read();
      const transfer = originalTransfer(before, reference);
      assert(transfer.stage === "reserved" && transfer.helper?.stage === "placed" &&
        same(transfer.helper.identity, record.identity) && same(transfer.mutator.identity, custody.identity),
      "The exact original managed helper placement or mutator changed before delegation.");
      const expectedMutator = structuredClone(transfer.mutator);
      const nextMutator = { epoch: expectedMutator.epoch + 1, identity: record.identity, transferId: reference.transferId };
      exchange = this.#prepared(record, nextMutator);
      exchange.ready.catch(() => {});
      const lockReceipt = await custody.offerManagedHost({ placement, invocation: record.invocation,
        transfer: reference, target: record.identity, signal: record.signal, timeoutMs: this.#remaining(record) });
      await owner.delegateBootstrapMutator(reference, { expectedMutator, nextMutator, lockReceipt });
      this.#remaining(record);
      record.commitDispatched = true;
      await new Promise((resolve, reject) => record.child.send({ type: "cloudx-bootstrap-mutator-commit",
        transfer: reference, mutator: nextMutator }, error => error == null ? resolve() : reject(error)));
      await exchange.ready;
      this.#remaining(record);
      const current = originalTransfer(await journal.read(), reference);
      assert(current.stage === "ownership-committed" && same(current.mutator, nextMutator) &&
        current.ownership?.ownerHostInstanceId === record.identity.hostInstanceId,
      "The original prepared managed ownership checkpoint is required before A can retire.");
      await placement.assertMainAccepted(record.invocation);
      this.#remaining(record);
      assert(same(originalTransfer(await journal.read(), reference), current),
        "The original prepared managed ownership checkpoint changed during independent MainPID acceptance.");
      this.#remaining(record);
      await custody.closeDelegatedCopy();
      record.child.channel.unref();
      record.child.unref();
      record.phase = "prepared";
      return Object.freeze({ transfer: Object.freeze({ ...reference }), phase: "prepared" });
    } catch (reason) {
      record.failure ??= { reason };
      exchange?.cancel(reason);
      if (exchange) await exchange.ready.catch(() => {});
      throw reason;
    }
  }

  #prepared(record, mutator) {
    const child = record.child;
    let cancel;
    const ready = new Promise((resolve, reject) => {
      let settled = false;
      let mutatorReady = false;
      const finish = reason => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        child.removeListener("message", receive);
        child.removeListener("error", finish);
        child.removeListener("exit", lost);
        child.removeListener("disconnect", lost);
        record.signal.removeEventListener("abort", aborted);
        reason ? reject(reason) : resolve();
      };
      cancel = finish;
      const lost = () => finish(Error("The original managed preparation source ended before its acknowledgement."));
      const aborted = () => finish(record.signal.reason);
      const receive = (message, handle) => {
        if (!["cloudx-bootstrap-mutator-ready", "cloudx-managed-host-prepared", "cloudx-bootstrap-host-ready"].includes(message?.type)) return;
        try {
          assert(record.commitDispatched === true && handle == null && Object.keys(message).sort().join() === "mutator,transfer,type" &&
            same(message.transfer, record.reference) && same(message.mutator, mutator),
          "The exact original managed prepared acknowledgement is required.");
          if (message.type === "cloudx-bootstrap-mutator-ready") {
            assert(!mutatorReady, "The original managed mutator acknowledgement was replayed.");
            mutatorReady = true;
          } else {
            assert(mutatorReady && message.type === "cloudx-managed-host-prepared",
              "Managed prepared acknowledgement is distinct from final readiness.");
            finish();
          }
        } catch (reason) { finish(reason); }
      };
      const deadline = setTimeout(() => finish(Error("The original managed prepared acknowledgement timed out.")), this.#remaining(record));
      child.on("message", receive);
      child.once("error", finish);
      child.once("exit", lost);
      child.once("disconnect", lost);
      record.signal.addEventListener("abort", aborted, { once: true });
    });
    return { ready, cancel };
  }
}
