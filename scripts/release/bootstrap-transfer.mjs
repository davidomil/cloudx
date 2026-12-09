import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { assert, canonicalJson, resolveComponentClosure } from "./manifest.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";
export {
  OriginalInstallationLock,
  assertOriginalLockReceipt,
} from "./installation-lock.mjs";

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const reference = (row) => ({
  operationId: row.operationId,
  attempt: row.attempt,
  transferId: row.transferId,
});
function originalTransfer(state, ref) {
  const row = state.handoffs["original-bootstrap"];
  assert(
    row?.kind === "original-bootstrap" &&
      row.schema === 1 &&
      same(reference(row), ref),
    "The exact original one-use bootstrap reservation is required.",
  );
  return row;
}

/** One fixed transient helper, protected in the existing journal before any dispatch. */
export class BootstrapTransfer {
  #live = new Map();
  constructor({ journal, owner, store, placement, custody, launches }) {
    assert(
      custody instanceof OriginalInstallationLock &&
        placement instanceof SystemdOriginalPlacement &&
        launches instanceof OriginalRoleLaunches &&
        launches.journal === journal,
      "Bootstrap transfer requires original installation custody, role launches and the existing manager backend.",
    );
    this.journal = journal;
    this.owner = owner;
    this.store = store;
    this.placement = placement;
    this.custody = custody;
    this.launches = launches;
  }
  reserve(input) {
    return this.owner.reserveBootstrapTransfer(input);
  }
  async start(ref, { stopScopes, signal }) {
    assert(
      !this.#live.has(ref.transferId),
      "An original helper attempt cannot be replayed.",
    );
    const retained = {
      ref: structuredClone(ref),
      invocation: null,
      failure: null,
    };
    this.#live.set(ref.transferId, retained);
    try {
      await this.custody.assertCurrent();
      const before = await this.journal.read(),
        row = originalTransfer(before, ref);
      assert(
        row.stage === "reserved" &&
          !row.helper &&
          same(row.mutator.identity, this.custody.identity),
        "An original reserved helper and current sole-mutator custody are required.",
      );
      const stopOwners = this.#stopOwners(before, row, stopScopes);
      for (const scope of stopScopes)
        await this.placement.assertOriginalScope(scope);
      const manifest = before.operations[ref.operationId]?.manifest;
      const entry = manifest?.entrypoints?.bootstrap,
        node = manifest?.entrypoints?.node;
      assert(
        entry && node && !entry.args?.length && !node.args?.length,
        "Only the fixed approved bootstrap entry and interpreter can be dispatched.",
      );
      const components = resolveComponentClosure(manifest, [
        entry.componentId,
        node.componentId,
      ]);
      assert(
        same([...components].sort(), [...row.bootstrap.components].sort()),
        "Original bootstrap closure changed after reservation.",
      );
      const file = (point) =>
        path.join(
          this.store.componentPath(
            manifest.components.find((c) => c.id === point.componentId).digest,
          ),
          point.path,
        );
      const allocation = {
        root: this.journal.root,
        ...ref,
        command: file(node),
        entry: file(entry),
        args: [file(entry)],
        componentDirectories: components.map((digest) =>
          this.store.componentPath(digest),
        ),
        stopOwners,
      };
      for (const component of manifest.components.filter((c) =>
        components.includes(c.digest),
      ))
        assert(
          await this.store.has(component),
          "The original approved bootstrap closure is missing or changed.",
        );
      const executable = await fs.open(
        allocation.command,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const magic = Buffer.alloc(4);
        await executable.read(magic, 0, 4, 0);
        assert(
          magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])),
          "Original bootstrap requires the approved native ELF interpreter.",
        );
      } finally {
        await executable.close();
      }
      signal.throwIfAborted();
      await this.custody.assertCurrent();
      await this.journal.withTransaction((state) => {
        const current = originalTransfer(state, ref);
        assert(
          same(current, row),
          "Original bootstrap reservation changed before possible dispatch.",
        );
        current.helper = { stage: "dispatching", stopOwners };
      });
      retained.invocation = await this.placement.launchBootstrap({
        allocation,
        stopScopes,
        signal,
      });
      await this.placement.assertBootstrapInvocation(retained.invocation);
      signal.throwIfAborted();
      const observed = retained.invocation.execution;
      const identity = {
        hostInstanceId: ref.transferId,
        pid: observed.pid,
        processIdentity: observed.processIdentity,
        pidNamespace: observed.pidNamespace,
      };
      await this.journal.withTransaction((state) => {
        const current = originalTransfer(state, ref);
        assert(
          current.stage === "reserved" &&
            current.helper?.stage === "dispatching",
          "Original helper dispatch is no longer current.",
        );
        current.helper = {
          stage: "placed",
          identity,
          stopOwners,
          manager: {
            unit: retained.invocation.unit,
            ...retained.invocation.binding,
          },
        };
      });
      retained.identity = identity;
      retained.signal = signal;
      // The old writer must reserve retained role offers before delegation revokes it.
      for (const [role, selected] of Object.entries(row.selected.runtimes)) {
        const previous = row.previous?.runtimes?.[role];
        if (
          !selected.launchRef ||
          !previous ||
          !same(selected, previous)
        ) continue;
        await this.launches.reserveCustody(selected.launchRef, {
          transferId: ref.transferId,
          placement: this.placement,
          invocation: retained.invocation,
          signal,
        });
        signal.throwIfAborted();
        await this.custody.assertCurrent();
        await this.placement.assertBootstrapInvocation(retained.invocation);
      }
      return Object.freeze(structuredClone(identity));
    } catch (failure) {
      retained.failure = { reason: failure };
      const errors = [failure];
      try {
        await this.journal.withTransaction((state) => {
          const row = originalTransfer(state, ref);
          row.stage = "unknown";
          row.diagnostic = String(failure?.message ?? failure).slice(0, 4096);
        });
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 1)
        throw new AggregateError(
          errors,
          "Bootstrap transfer failed and its retained original journal outcome is also unknown.",
          { cause: failure },
        );
      throw failure;
    }
  }
  #stopOwners(state, row, stopScopes) {
    assert(
      Array.isArray(stopScopes) && stopScopes.length === 2,
      "Both exact original old and selected successor stop scopes are required.",
    );
    const original = this.custody.identity;
    const old = stopScopes[0].execution;
    assert(
      old?.pid === original.pid &&
        old.processIdentity === original.processIdentity &&
        old.pidNamespace === original.pidNamespace,
      "The original old stop scope must belong to this exact held installation custody.",
    );
    const selected = row.selected?.runtimes?.host,
      ref = selected?.launchRef;
    const successor =
      ref && state.operations[ref.operationId]?.roleLaunches?.host;
    assert(
      ref?.role === "host" &&
        successor?.allocationId === ref.allocationId &&
        successor.role === "host" &&
        ["dispatched", "live"].includes(successor.stage) &&
        successor.generation === selected.generation &&
        successor.manifestDigest === selected.manifestDigest &&
        successor.componentDigest === selected.componentDigest &&
        successor.execution,
      "The original selected passive host launch is required before its stop scope can authorize bootstrap placement.",
    );
    const next = {
      pid: successor.execution.pid,
      processIdentity: successor.execution.identity,
      pidNamespace: successor.execution.pidNamespace,
    };
    assert(
      next.pid !== original.pid &&
        stopScopes[1].execution?.pid === next.pid &&
        stopScopes[1].execution.processIdentity === next.processIdentity &&
        stopScopes[1].execution.pidNamespace === next.pidNamespace,
      "The new stop scope must belong to the exact original selected host execution.",
    );
    return {
      old: {
        pid: original.pid,
        processIdentity: original.processIdentity,
        pidNamespace: original.pidNamespace,
      },
      next,
    };
  }
  async delegate(ref) {
    const original = this.#live.get(ref.transferId);
    assert(
      original &&
        same(original.ref, ref) &&
        !original.failure &&
        original.invocation,
      "Original helper dispatch and placement are required; labels cannot reconstruct it.",
    );
    try {
      const state = await this.journal.read(),
        row = originalTransfer(state, ref);
      assert(
        row.stage === "reserved" &&
          row.helper?.stage === "placed" &&
          same(row.helper.identity, original.identity),
        "The exact original helper placement changed before lock custody.",
      );
      const expectedMutator = structuredClone(row.mutator);
      const nextMutator = {
        epoch: expectedMutator.epoch + 1,
        identity: original.identity,
        transferId: ref.transferId,
      };
      const lockReceipt = await this.custody.offer({
        placement: this.placement,
        invocation: original.invocation,
        transfer: ref,
        target: original.identity,
        signal: original.signal,
        timeoutMs: row.deadlineMs,
      });
      const result = await this.owner.delegateBootstrapMutator(ref, {
        expectedMutator,
        nextMutator,
        lockReceipt,
      });
      const exchange = waitForMutatorReady(
        original.invocation.child,
        ref,
        nextMutator,
        original.signal,
        row.deadlineMs,
      );
      void exchange.ready.catch(() => {});
      try {
        await new Promise((resolve, reject) =>
          original.invocation.child.send(
            {
              type: "cloudx-bootstrap-mutator-commit",
              transfer: ref,
              mutator: nextMutator,
            },
            (error) => (error == null ? resolve() : reject(error)),
          ),
        );
      } catch (failure) {
        exchange.cancel();
        try {
          await exchange.ready;
        } catch (error) {
          throw new AggregateError(
            [failure, error],
            "Original bootstrap commit send and durable ACK exchange failed.",
            { cause: failure },
          );
        }
        throw failure;
      }
      await exchange.ready;
      await this.placement.assertBootstrapInvocation(original.invocation);
      assert(
        same(
          originalTransfer(await this.journal.read(), ref).mutator,
          nextMutator,
        ),
        "Original helper sole-mutator custody changed after its durable ACK.",
      );
      return result;
    } catch (failure) {
      original.failure = { reason: failure };
      const errors = [failure];
      try {
        await this.journal.withTransaction((state) => {
          originalTransfer(state, ref).stage = "unknown";
        });
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 1)
        throw new AggregateError(
          errors,
          "Original bootstrap lock transfer stopped and its durable outcome remains protected and unknown.",
          { cause: failure },
        );
      throw failure;
    }
  }
}

function waitForMutatorReady(child, transfer, mutator, signal, timeoutMs) {
  let cancel;
  const ready = new Promise((resolve, reject) => {
    let timer,
      settled = false;
    const finish = (errors = []) => {
      if (settled) return;
      settled = true;
      for (const dispose of [
        () => clearTimeout(timer),
        () => child.removeListener("message", receive),
        () => child.removeListener("disconnect", lost),
        () => child.removeListener("exit", lost),
        () => child.removeListener("error", failed),
        () => signal.removeEventListener("abort", cancelled),
      ]) {
        try {
          dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 1)
        reject(
          new AggregateError(
            errors,
            "Original durable custody ACK and its cleanup failed.",
            { cause: errors[0] },
          ),
        );
      else if (errors.length) reject(errors[0]);
      else resolve();
    };
    cancel = () => finish();
    const failed = (error) => finish([error]);
    const lost = () =>
      failed(
        new Error("Original helper lost before durable mutator custody ACK."),
      );
    const cancelled = () => failed(signal.reason);
    const receive = (message) => {
      if (message?.type !== "cloudx-bootstrap-mutator-ready") return;
      if (!same(message.transfer, transfer) || !same(message.mutator, mutator))
        return failed(
          new Error("Foreign original helper durable custody ACK."),
        );
      finish();
    };
    try {
      child.on("message", receive);
      child.once("disconnect", lost);
      child.once("exit", lost);
      child.once("error", failed);
      signal.addEventListener("abort", cancelled, { once: true });
      timer = setTimeout(
        () =>
          failed(
            new Error(
              "Original helper durable custody ACK is unknown after its deadline.",
            ),
          ),
        timeoutMs,
      );
      if (signal.aborted) cancelled();
    } catch (error) {
      failed(error);
    }
  });
  return { ready, cancel };
}
