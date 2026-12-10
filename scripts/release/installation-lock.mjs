import fs from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import net from "node:net";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { processIdentity, isProcessIdentity } from "./process-identity.mjs";

const originals = new WeakMap();
const receipts = new WeakMap();
const managedParents = new WeakMap();
let receptionUsed = false;
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const id = (value) =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
export const installationLockAddress = (root, uid = process.getuid()) =>
  `\0cloudx-install-host-${createHash("sha256").update(`${uid}:${root}`).digest("hex")}`;

async function identity(hostInstanceId, actor = process) {
  assert(id(hostInstanceId), "An exact original host identity is required.");
  const observed = await processIdentity(actor.pid);
  assert(
    isProcessIdentity(observed),
    "The original lock process identity is unavailable.",
  );
  return Object.freeze({
    hostInstanceId,
    pid: actor.pid,
    processIdentity: observed,
    pidNamespace: await fs.readlink(`/proc/${actor.pid}/ns/pid`),
  });
}

/** One continuously held public Server. Neither a descriptor nor a PID grants custody. */
export class OriginalInstallationLock {
  constructor(secret, record) {
    assert(
      secret === originals,
      "Installation lock custody must come from original acquisition or IPC reception.",
    );
    originals.set(this, record);
    record.server.on("error", (error) => {
      failCustody(record, error);
    });
    record.server.on("close", () => {
      failCustody(record, new Error("Original installation lock closed."));
    });
    Object.freeze(this);
  }
  static async acquire({ root, hostInstanceId }) {
    assert(
      path.isAbsolute(root) && (await fs.realpath(root)) === root,
      "An exact original installation directory is required.",
    );
    const observed = await identity(hostInstanceId);
    const server = net.createServer((socket) => socket.destroy());
    const record = {
      root,
      identity: observed,
      server,
      revoked: false,
      transferred: false,
    };
    const custody = new OriginalInstallationLock(originals, record);
    await new Promise((resolve, reject) => {
      const failed = (error) => {
        server.removeListener("listening", ready);
        reject(error);
      };
      const ready = () => {
        server.removeListener("error", failed);
        resolve();
      };
      server.once("error", failed);
      server.once("listening", ready);
      server.listen(installationLockAddress(root));
    });
    await custody.assertCurrent();
    return custody;
  }
  /** Fixed trusted-component IPC lineage; this does not attest a hostile parent or JS realm. */
  static async receive(options = {}) {
    assert(
      options &&
        Object.keys(options).every((key) =>
          ["signal", "timeoutMs"].includes(key),
        ),
      "Reception options cannot supply a caller process, message or handle.",
    );
    const { signal, timeoutMs = 60000 } = options;
    boundedDeadline(timeoutMs);
    assert(
      !receptionUsed,
      "Original process reception can be consumed only once.",
    );
    receptionUsed = true;
    assert(
      process.connected && typeof process.send === "function",
      "The imported original process IPC channel is required.",
    );
    signal?.throwIfAborted();
    let record;
    let timer;
    let rejectDelivery;
    const startedAt = performance.now();
    const parentPid = process.ppid;
    const parentChannel = process.channel;
    const parentSend = process.send;
    const fail = (reason) => {
      if (record) failCustody(record, reason);
      rejectDelivery?.(reason);
    };
    const lost = () =>
      fail(
        new Error(
          "Original parent IPC disconnected before durable delegation.",
        ),
      );
    const cancelled = () => fail(signal.reason);
    const detach = () =>
      disposeAll([
        () => clearTimeout(timer),
        () => clearTimeout(record?.managedTimer),
        () => process.removeListener("message", delivered),
        () => process.removeListener("disconnect", lost),
        () => process.removeListener("error", fail),
        () => signal?.removeEventListener("abort", cancelled),
      ]);
    const delivered = (message, server) => {
      if (
        ![
          "cloudx-bootstrap-lock-offer",
          "cloudx-managed-host-lock-offer",
        ].includes(message?.type)
      )
        return;
      if (record) {
        fail(new Error("Duplicate original installation lock offer."));
        return;
      }
      try {
        const offer = lockOffer(message);
        assert(
          server instanceof net.Server && server.listening,
          "Original IPC delivery requires an already-held public Server.",
        );
        record = {
          root: offer.root,
          identity: offer.target,
          server,
          transferred: true,
          parent: process,
          parentPid,
          parentChannel,
          parentSend,
          requireParent: true,
          offer,
          signal,
          revoked: false,
          waiters: new Set(),
          detach,
          startedAt,
          expiresAt: startedAt + timeoutMs,
        };
        // Capture the event and install continuity observers before any validation await.
        const custody = new OriginalInstallationLock(originals, record);
        clearTimeout(timer);
        rejectDelivery = undefined;
        resolveDelivery({ custody, offer });
      } catch (error) {
        fail(error);
      }
    };
    let resolveDelivery;
    const delivery = new Promise((resolve, reject) => {
      resolveDelivery = resolve;
      rejectDelivery = reject;
      process.on("message", delivered);
      process.on("disconnect", lost);
      process.on("error", fail);
      signal?.addEventListener("abort", cancelled, { once: true });
      timer = setTimeout(
        () =>
          fail(
            new Error("Original lock delivery is unknown after its deadline."),
          ),
        timeoutMs,
      );
      if (!process.connected) lost();
      if (signal?.aborted) cancelled();
    });
    try {
      const received = await delivery;
      await received.custody.assertCurrent();
      record.reservation = await reservedTransfer(record);
      if (isManaged(record))
        record.managedTimer = setTimeout(
          () =>
            failCustody(
              record,
              new Error(
                "Managed custody exceeded its original finite reservation deadline.",
              ),
            ),
          remainingManaged(record),
        );
      await received.custody.assertCurrent();
      return Object.freeze({ ...received, reservation: record.reservation });
    } catch (error) {
      if (record) failCustody(record, error);
      throwErrors([error, ...detach()]);
    }
  }
  get identity() {
    return originalMutatorBinding(this).identity;
  }
  get root() {
    return originalMutatorBinding(this).root;
  }
  assertHeld() {
    originalMutatorBinding(this).assertHeld();
  }
  async assertCurrent() {
    const record = originals.get(this);
    try {
      this.assertHeld();
      assert(
        same(await identity(record.identity.hostInstanceId), record.identity) &&
          (await fs.realpath(record.root)) === record.root,
        "Original lock process, namespace or directory changed.",
      );
      if (record.transferred) {
        const directory = await fs.lstat(record.root);
        assert(
          directory.isDirectory() &&
            directory.uid === process.getuid() &&
            !(directory.mode & 0o022),
          "Original installation directory must remain private and owned.",
        );
        const observed = {
          dev: directory.dev,
          ino: directory.ino,
          uid: directory.uid,
          mode: directory.mode,
        };
        if (record.directory)
          assert(
            same(record.directory, observed),
            "Original installation directory identity changed.",
          );
        else record.directory = observed;
      }
      if (record.requireParent) {
        assert(
          process.ppid === record.parentPid &&
            (await processIdentity(record.parentPid)) ===
              record.offer.source.processIdentity &&
            (await fs.readlink(`/proc/${record.parentPid}/ns/pid`)) ===
              record.offer.source.pidNamespace,
          "Original parent process identity or namespace changed.",
        );
      }
      if (record.journalFile) await assertJournalFile(record);
      if (isManaged(record)) await assertManagedKernel(record);
      this.assertHeld();
    } catch (error) {
      if (record) failCustody(record, error);
      throw error;
    }
  }
  async acknowledge(...args) {
    const record = originals.get(this);
    assert(
      args.length === 0 && record?.transferred && !record.ackUsed,
      "The original receiving process can send its custody ACK only once.",
    );
    record.ackUsed = true;
    try {
      await this.assertCurrent();
      assert(
        same(await reservedTransfer(record), record.reservation),
        "Original reservation changed before custody ACK.",
      );
      await this.assertCurrent();
      await sendCustody(record, {
        type: isManaged(record)
          ? "cloudx-managed-host-lock-ack"
          : "cloudx-bootstrap-lock-ack",
        transfer: record.offer.transfer,
        nonce: record.offer.nonce,
        identity: record.identity,
      });
      await this.assertCurrent();
      record.acknowledged = true;
    } catch (error) {
      failCustody(record, error);
      throw error;
    }
  }
  async confirmDelegation(journal, mutator) {
    const record = originals.get(this);
    assert(
      record?.transferred && record.acknowledged && !record.confirmUsed,
      "Original durable delegation requires its one-use custody ACK.",
    );
    record.confirmUsed = true;
    try {
      const { ReleaseJournal } = await import("./journal.mjs");
      assert(
        journal instanceof ReleaseJournal && journal.root === record.root,
        "Original lock delegation requires the same installation journal.",
      );
      const expected = Object.freeze({
        epoch: record.reservation.mutator.epoch + 1,
        identity: record.identity,
        transferId: record.offer.transfer.transferId,
      });
      assert(
        same(mutator, expected),
        "Original delegation must advance the saved epoch exactly once.",
      );
      await this.assertCurrent();
      await assertJournalFile(record);
      await existingJournal(record);
      const row = journal.readExisting(
        (state) => state.handoffs["original-bootstrap"],
      );
      assert(
        same(row, {
          ...record.reservedRow,
          mutator: expected,
          stage: "helper-custody",
        }),
        "Original received custody has no matching durable sole-mutator delegation.",
      );
      await this.assertCurrent();
      record.requireParent = false;
      throwErrors(record.detach());
      // Cancellation remains sticky even after parent dependency retires.
      record.signal?.addEventListener(
        "abort",
        () => failCustody(record, record.signal.reason),
        { once: true },
      );
      if (record.signal?.aborted) failCustody(record, record.signal.reason);
      this.assertHeld();
      record.delegatedJournal = journal;
    } catch (error) {
      failCustody(record, error);
      throw error;
    }
  }
  async offer(input) {
    return this.#offer(input, false);
  }
  async offerManagedHost(input) {
    const record = originals.get(this);
    try {
      assert(
        input &&
          ["placement", "invocation", "transfer", "target", "signal"].every(
            (key) => Object.hasOwn(input, key),
          ) &&
          Object.keys(input).every((key) =>
            [
              "placement",
              "invocation",
              "transfer",
              "target",
              "signal",
              "timeoutMs",
            ].includes(key),
          ),
        "A managed lock offer requires the exact closed original invocation input.",
      );
      closedKeys(input.transfer, "attempt,operationId,transferId");
      closedKeys(
        input.target,
        "hostInstanceId,pid,pidNamespace,processIdentity",
      );
      return await this.#offer(input, true);
    } catch (error) {
      if (record) failCustody(record, error);
      throw error;
    }
  }
  async #offer(
    { placement, invocation, transfer, target, signal, timeoutMs = 10000 },
    managed,
  ) {
    const record = originals.get(this);
    assert(
      record &&
        !record.offerUsed &&
        (!record.transferred || (record.acknowledged && !record.requireParent)),
      "Original confirmed lock offer can be consumed only once.",
    );
    transfer = transferReference(transfer);
    target = lockIdentity(target);
    boundedDeadline(timeoutMs);
    assert(
      signal && typeof signal.throwIfAborted === "function",
      "An original transfer cancellation scope is required.",
    );
    const child = invocation?.child;
    record.offerUsed = true;
    let assertInvocation, managedRecord;
    if (managed) {
      const startedAt = performance.now();
      const { SystemdManagedHostPlacement } =
        await import("./systemd-managed-host-placement.mjs");
      assert(
        placement instanceof SystemdManagedHostPlacement,
        "The concrete original managed host placement producer is required.",
      );
      closedKeys(transfer, "attempt,operationId,transferId");
      closedKeys(target, "hostInstanceId,pid,pidNamespace,processIdentity");
      await placement.assertHost(invocation);
      assert(
        invocation.transferId === transfer.transferId &&
          invocation.child === child,
        "Original managed child transfer changed.",
      );
      managedRecord = {
        root: record.root,
        identity: target,
        startedAt,
        expiresAt: startedAt + timeoutMs,
      };
      const journal = await existingJournal(managedRecord);
      const row = journal.readExisting(
        (state) => state.handoffs["original-bootstrap"],
      );
      const service = managedService(row?.helper?.manager);
      managedRecord.offer = {
        type: "cloudx-managed-host-lock-offer",
        transfer,
        source: record.identity,
        target,
        service,
        bootTargetDigest: row?.bootstrap?.bootTargetDigest,
      };
      assertInvocation = async () => {
        try {
          remainingManaged(managedRecord);
          assert(
            invocation.child === child &&
              invocation.transferId === transfer.transferId,
            "Original managed host child changed.",
          );
          const observed = await placement.assertHost(invocation);
          const actual = await placement.assertHostService(invocation);
          assert(
            same(service, {
              unit: actual.unit.id,
              invocationId: actual.unit.invocationId,
              controlGroup: actual.unit.controlGroup,
              ...actual.manager,
            }) &&
              invocation.unit === service.unit &&
              invocation.invocationId === service.invocationId &&
              observed.pid === target.pid &&
              observed.parentPID === record.identity.pid,
            "Managed offer must match the full actual original manager and service.",
          );
          await reservedTransfer(managedRecord);
          await assertManagedKernel(managedRecord);
          remainingManaged(managedRecord);
        } catch (error) {
          failCustody(record, error);
          throw error;
        }
      };
    } else {
      const { SystemdOriginalPlacement } =
        await import("./systemd-original-placement.mjs");
      assert(
        placement instanceof SystemdOriginalPlacement,
        "The original manager placement producer is required.",
      );
      assertInvocation = async () => {
        assert(invocation.child === child, "Original bootstrap child changed.");
        assert(
          (await placement.assertBootstrapInvocation(invocation)) === undefined,
          "Original manager invocation currentness must not return an authorization flag.",
        );
        assert(invocation.child === child, "Original bootstrap child changed.");
      };
    }
    await assertInvocation();
    await this.assertCurrent();
    await assertInvocation();
    signal.throwIfAborted();
    this.assertHeld();
    const nonce = cryptoNonce();
    const acknowledgementType = managed
      ? "cloudx-managed-host-lock-ack"
      : "cloudx-bootstrap-lock-ack";
    const receipt = await new Promise((resolve, reject) => {
      let timer,
        settled = false,
        acknowledgement,
        sent = false;
      const cleanup = () =>
        disposeAll([
          () => clearTimeout(timer),
          () => child.removeListener("message", received),
          () => child.removeListener("disconnect", lost),
          () => child.removeListener("exit", lost),
          () => child.removeListener("error", failed),
          () => signal.removeEventListener("abort", cancelled),
        ]);
      const finish = (errors = []) => {
        if (settled) {
          if (errors.length) failCustody(record, errors[0]);
          return;
        }
        if (!errors.length && (!acknowledgement || !sent)) return;
        settled = true;
        errors.push(...cleanup());
        if (errors.length) {
          failCustody(record, errors[0]);
          try {
            throwErrors(errors);
          } catch (error) {
            reject(error);
          }
        } else resolve(acknowledgement);
      };
      const failed = (error) => finish([error]);
      const lost = () =>
        failed(
          new Error(
            "Original bootstrap exited or lost IPC before lock custody ACK.",
          ),
        );
      const cancelled = () => failed(signal.reason);
      const received = (message) => {
        if (message?.type !== acknowledgementType) return;
        try {
          if (managed) closedKeys(message, "identity,nonce,transfer,type");
          assert(
            !acknowledgement &&
              same(message.transfer, transfer) &&
              message.nonce === nonce &&
              same(message.identity, target),
            "Foreign, duplicate or drifting original installation lock custody ACK.",
          );
          acknowledgement = Object.freeze({
            type: acknowledgementType,
            transfer,
            nonce,
            identity: target,
          });
          finish();
        } catch (error) {
          failed(error);
        }
      };
      try {
        child.on("message", received);
        child.once("disconnect", lost);
        child.once("exit", lost);
        child.once("error", failed);
        signal.addEventListener("abort", cancelled, { once: true });
        timer = setTimeout(
          () =>
            failed(
              new Error(
                "Original bootstrap lock custody ACK is unknown after its deadline.",
              ),
            ),
          managed ? remainingManaged(managedRecord) : timeoutMs,
        );
        assert(
          child.connected && child.exitCode == null,
          "Original bootstrap IPC is unavailable.",
        );
        signal.throwIfAborted();
        child.send(
          {
            type: managed
              ? "cloudx-managed-host-lock-offer"
              : "cloudx-bootstrap-lock-offer",
            root: record.root,
            transfer,
            nonce,
            source: record.identity,
            target,
            ...(managed
              ? {
                  service: managedRecord.offer.service,
                  bootTargetDigest: managedRecord.offer.bootTargetDigest,
                }
              : {}),
          },
          record.server,
          (error) => {
            if (error !== undefined && error !== null) failed(error);
            else {
              sent = true;
              finish();
            }
          },
        );
      } catch (error) {
        failed(error);
      }
    });
    await this.assertCurrent();
    assert(
      (await assertInvocation()) === undefined,
      "Original manager invocation changed after lock custody ACK.",
    );
    signal.throwIfAborted();
    this.assertHeld();
    receipts.set(receipt, {
      custody: this,
      transfer: structuredClone(transfer),
      target: structuredClone(target),
      assertInvocation,
      signal,
      child,
    });
    return receipt;
  }
  revokeAfterDelegation() {
    const record = originals.get(this);
    assert(record, "Original lock custody is required.");
    record.revoked = true;
  }
  async closeDelegatedCopy() {
    const record = originals.get(this);
    assert(
      record?.revoked,
      "Do not close the original installation lock before durable sole-mutator delegation.",
    );
    await new Promise((resolve, reject) =>
      record.server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

export async function assertOriginalLockReceipt(
  receipt,
  { custody, transfer, target },
) {
  const original = receipts.get(receipt);
  assert(
    original &&
      original.custody === custody &&
      same(original.transfer, transfer) &&
      same(original.target, target) &&
      original.child.connected &&
      original.child.exitCode == null,
    "An exact original IPC lock custody receipt is required.",
  );
  original.signal.throwIfAborted();
  await custody.assertCurrent();
  assert(
    (await original.assertInvocation()) === undefined,
    "Original manager custody currentness cannot return an authorization flag.",
  );
  original.signal.throwIfAborted();
  custody.assertHeld();
}

export function assertReceivedInstallationLock(custody) {
  const record = originals.get(custody);
  assert(
    record?.transferred,
    "Original received installation custody is required; acquiring a new lock does not adopt an installation.",
  );
  custody.assertHeld();
}

export function takeReceivedInstallationJournal(custody) {
  const record = originals.get(custody);
  assert(
    record?.transferred && record.delegatedJournal && !record.requireParent,
    "Original received-host journal requires completed parent delegation.",
  );
  custody.assertHeld();
  assert(
    !record.journalClaimed,
    "Claim the original received-host journal exactly once.",
  );
  record.journalClaimed = true;
  return record.delegatedJournal;
}

export function assertReceivedInstallationJournal(custody, journal) {
  const record = originals.get(custody);
  assert(
    record?.journalClaimed && record.delegatedJournal === journal,
    "The original claimed received-host journal is required.",
  );
  custody.assertHeld();
}

function managedParentCheckpoint(record, journal) {
  const row = journal.readExisting(state => state.handoffs["original-bootstrap"]);
  assert(row?.schema === 1 && row.kind === "original-bootstrap" &&
    ["helper-custody", "selection-committed", "ownership-committed"].includes(row.stage) &&
    same(transferReference(row), record.offer.transfer) && same(row.helper?.identity, record.identity) &&
    same(row.helper.manager, record.offer.service) && row.bootstrap?.topology === "managed-service-child" &&
    row.bootstrap.bootTargetDigest === record.offer.bootTargetDigest && same(row.bootstrap.service, {
      unit: record.offer.service.unit, invocationId: record.offer.service.invocationId, controlGroup: record.offer.service.controlGroup,
    }) && row.mutator?.epoch === record.reservation.mutator.epoch + 1 &&
    row.mutator.transferId === record.offer.transfer.transferId && same(row.mutator.identity, record.identity),
  "Original managed preparation checkpoint, source and exact delegated epoch are required.");
  return canonicalJson(row);
}

function assertManagedParentChannel(record) {
  if (record.parentPreparationFailure) throw record.parentPreparationFailure.reason;
  remainingManaged(record);
  assert(record.parent === process && record.parentChannel && record.parentChannel === process.channel &&
    record.parentSend === process.send && typeof process.send === "function" && process.connected &&
    process.ppid === record.parentPid && record.parentPid === record.offer.source.pid,
  "The original managed parent channel and process must still be current for preparation.");
}

export function assertOriginalManagedParent(custody, journal, parent) {
  assert(arguments.length === 3, "Original managed parent assertions cannot accept caller authority.");
  assertReceivedInstallationJournal(custody, journal);
  const original = managedParents.get(parent);
  const record = originals.get(custody);
  assert(original && original.custody === custody && original.journal === journal && original.record === record && isManaged(record),
    "The exact original managed parent observation is required; copies and acquired custody cannot authorize preparation.");
  try {
    assertManagedParentChannel(record);
    assert(same(parent, record.offer.source) && managedParentCheckpoint(record, journal) === original.checkpoint,
      "The original managed parent or preparation checkpoint changed.");
    custody.assertHeld();
  } catch (error) { record.parentPreparationFailure ??= { reason: error }; throw record.parentPreparationFailure.reason; }
}

export async function readOriginalManagedParent(custody, journal) {
  assert(arguments.length === 2, "Read only the original managed parent; caller process facts are forbidden.");
  assertReceivedInstallationJournal(custody, journal);
  const record = originals.get(custody);
  assert(isManaged(record) && record.managedParent, "Original received managed custody is required for parent preparation.");
  try {
    assertManagedParentChannel(record);
    const checkpoint = managedParentCheckpoint(record, journal);
    const { observeManagedProcess } = await import("./managed-host-kernel-io.mjs");
    await custody.assertCurrent();
    assert(same(await observeManagedProcess(record.parentPid), record.managedParent),
      "The original managed parent birth, namespaces, executable or service placement changed.");
    await custody.assertCurrent();
    assert(same(await observeManagedProcess(record.parentPid), record.managedParent),
      "The original managed parent changed during preparation observation.");
    const parent = Object.freeze({ ...record.offer.source });
    managedParents.set(parent, { custody, journal, record, checkpoint });
    assertOriginalManagedParent(custody, journal, parent);
    return parent;
  } catch (error) { record.parentPreparationFailure ??= { reason: error }; throw record.parentPreparationFailure.reason; }
}

function cryptoNonce() {
  return randomBytes(32).toString("hex");
}

/** @internal The journal accepts only a branded original custody, never a reconstructed row. */
export function originalMutatorBinding(custody) {
  const record = originals.get(custody);
  assert(record, "An original live installation lock custody is required.");
  return {
    root: record.root,
    identity: record.identity,
    assertHeld() {
      try {
        if (record.failure) throw record.failure.reason;
        if (isManaged(record) && record.requireParent) remainingManaged(record);
        assert(
          !record.revoked &&
            record.server.listening &&
            (record.transferred
              ? Boolean(record.offer)
              : record.server.address() ===
                installationLockAddress(record.root)) &&
            (!record.requireParent || record.parent.connected),
          "Original installation lock custody is revoked, closed or unknown.",
        );
      } catch (error) {
        failCustody(record, error);
        throw error;
      }
    },
  };
}

function boundedDeadline(timeoutMs) {
  assert(
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000,
    "A bounded original IPC deadline is required.",
  );
}
function failCustody(record, reason) {
  record.failure ??= { reason };
  for (const reject of record.waiters ?? []) reject(record.failure.reason);
}
function transferReference(value) {
  assert(
    value && [value.operationId, value.attempt, value.transferId].every(id),
    "An exact bounded original transfer is required.",
  );
  return Object.freeze({
    operationId: value.operationId,
    attempt: value.attempt,
    transferId: value.transferId,
  });
}
function lockIdentity(value) {
  assert(
    value &&
      id(value.hostInstanceId) &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.processIdentity === "string" &&
      value.processIdentity.length <= 256 &&
      isProcessIdentity(value.processIdentity) &&
      typeof value.pidNamespace === "string" &&
      value.pidNamespace.length > 0 &&
      value.pidNamespace.length <= 256,
    "An exact bounded original process identity is required.",
  );
  return Object.freeze({
    hostInstanceId: value.hostInstanceId,
    pid: value.pid,
    processIdentity: value.processIdentity,
    pidNamespace: value.pidNamespace,
  });
}
function lockOffer(value) {
  const managed = value.type === "cloudx-managed-host-lock-offer";
  if (managed) {
    closedKeys(
      value,
      "bootTargetDigest,nonce,root,service,source,target,transfer,type",
    );
    closedKeys(value.transfer, "attempt,operationId,transferId");
    closedKeys(value.source, "hostInstanceId,pid,pidNamespace,processIdentity");
    closedKeys(value.target, "hostInstanceId,pid,pidNamespace,processIdentity");
    assert(
      /^sha256:[a-f0-9]{64}$/.test(value.bootTargetDigest),
      "An exact managed boot target digest is required.",
    );
  }
  assert(
    typeof value.root === "string" &&
      value.root.length <= 4096 &&
      !value.root.includes("\0") &&
      path.isAbsolute(value.root) &&
      typeof value.nonce === "string" &&
      /^[a-f0-9]{64}$/.test(value.nonce),
    "An exact bounded original lock offer and nonce are required.",
  );
  const source = lockIdentity(value.source),
    target = lockIdentity(value.target);
  assert(
    source.pid === process.ppid && target.pid === process.pid,
    "Original parent and receiving process identities must match the delivery.",
  );
  return Object.freeze({
    type: value.type,
    root: value.root,
    transfer: transferReference(value.transfer),
    nonce: value.nonce,
    source,
    target,
    ...(managed
      ? {
          service: managedService(value.service),
          bootTargetDigest: value.bootTargetDigest,
        }
      : {}),
  });
}

const isManaged = (record) =>
  record.offer?.type === "cloudx-managed-host-lock-offer";
function closedKeys(value, keys) {
  assert(
    value && Object.keys(value).sort().join() === keys,
    "Managed custody requires exact closed keys.",
  );
}
function managedService(value) {
  closedKeys(
    value,
    "controlGroup,executable,invocationId,pid,startTime,uid,uniqueName,unit,version",
  );
  assert(
    typeof value.unit === "string" &&
      value.unit.length <= 256 &&
      /^[A-Za-z0-9_.@:-]+\.service$/.test(value.unit) &&
      /^[a-f0-9]{32}$/.test(value.invocationId) &&
      !/^0+$/.test(value.invocationId) &&
      typeof value.controlGroup === "string" &&
      value.controlGroup.length <= 4096 &&
      value.controlGroup.startsWith("/") &&
      !/[\x00-\x20\x7f]/.test(value.controlGroup) &&
      path.posix.normalize(value.controlGroup) === value.controlGroup &&
      (value.controlGroup === "/" || !value.controlGroup.endsWith("/")) &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 1 &&
      value.pid <= 2147483647 &&
      Number.isSafeInteger(value.uid) &&
      value.uid >= 0 &&
      typeof value.uniqueName === "string" &&
      value.uniqueName.length <= 128 &&
      /^:\d+\.\d+$/.test(value.uniqueName) &&
      typeof value.version === "string" &&
      value.version.length <= 256 &&
      /^\d+(?:\D|$)/.test(value.version) &&
      Number.parseInt(value.version, 10) >= 259 &&
      typeof value.startTime === "string" &&
      value.startTime.length <= 32 &&
      /^[1-9]\d*$/.test(value.startTime) &&
      typeof value.executable === "string" &&
      value.executable.length <= 4096 &&
      !value.executable.includes("\0") &&
      path.isAbsolute(value.executable),
    "Managed custody requires the exact bounded original service and full manager birth.",
  );
  return Object.freeze({ ...value });
}
function remainingManaged(record) {
  const remaining = Math.ceil(record.expiresAt - performance.now());
  assert(
    remaining > 0,
    "Managed custody exceeded its original finite reservation deadline.",
  );
  return remaining;
}
async function assertManagedKernel(record) {
  if (record.requireParent !== false) remainingManaged(record);
  const { observeManagedProcess } =
    await import("./managed-host-kernel-io.mjs");
  const { service, source, target } = record.offer;
  const child = await observeManagedProcess(target.pid);
  const manager = await observeManagedProcess(service.pid);
  const matchesIdentity = (facts, expected) =>
    facts.pid === expected.pid &&
    `${facts.bootId}:${facts.startTime}` === expected.processIdentity &&
    facts.pidNamespace === expected.pidNamespace;
  assert(
    matchesIdentity(child, target) &&
      child.uid === process.getuid() &&
      child.controlGroup === service.controlGroup &&
      manager.uid === service.uid &&
      manager.uid === child.uid &&
      manager.bootId === child.bootId &&
      manager.startTime === service.startTime &&
      manager.executable === service.executable,
    "Managed source, child or manager kernel identity changed.",
  );
  const childContinuity = { ...child };
  delete childContinuity.parentPID;
  const current = { child: childContinuity, manager };
  if (record.requireParent !== false) {
    const parent = await observeManagedProcess(source.pid);
    assert(
      matchesIdentity(parent, source) &&
        child.parentPID === parent.pid &&
        parent.parentPID === manager.pid &&
        parent.uid === child.uid &&
        parent.bootId === child.bootId &&
        parent.controlGroup === service.controlGroup &&
        ["pidNamespace", "mountNamespace", "networkNamespace"].every(
          (key) => parent[key] === child[key],
        ),
      "Managed original parent, child, namespaces or exact service cgroup changed.",
    );
    if (record.managedParent)
      assert(
        same(record.managedParent, parent),
        "Managed original source identity drifted.",
      );
    record.managedParent ??= parent;
  }
  if (record.managedKernel)
    assert(
      same(record.managedKernel, current),
      "Managed child or manager birth and namespaces drifted.",
    );
  record.managedKernel ??= current;
  if (record.requireParent !== false) remainingManaged(record);
}
function fileIdentity(stat) {
  assert(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid() &&
      !(stat.mode & 0o077),
    "Original registry must remain a private owned regular file.",
  );
  return {
    dev: stat.dev,
    ino: stat.ino,
    uid: stat.uid,
    mode: stat.mode,
    nlink: stat.nlink,
  };
}
async function assertJournalFile(record) {
  const stat = await fs.lstat(path.join(record.root, "registry.sqlite"));
  assert(
    same(fileIdentity(stat), record.journalFile),
    "Original registry file identity changed.",
  );
}
async function existingJournal(record) {
  const { ReleaseJournal } = await import("./journal.mjs");
  const journal = new ReleaseJournal(record.root);
  // Do not let read() initialize a missing or empty registry on this receiving path.
  const handle = await fs.open(
    journal.file,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  const errors = [];
  try {
    const observed = fileIdentity(await handle.stat());
    if (record.journalFile)
      assert(
        same(record.journalFile, observed),
        "Original registry file identity changed.",
      );
    else record.journalFile = observed;
    let database;
    try {
      database = new DatabaseSync(journal.file, { readOnly: true });
      assert(
        database
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
          )
          .all().length > 0,
        "The original existing registry is required before custody ACK.",
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      database?.close();
    } catch (error) {
      errors.push(error);
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    await handle.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(
      errors,
      "Original registry inspection and cleanup failed.",
      { cause: errors[0] },
    );
  await assertJournalFile(record);
  return journal;
}
async function reservedTransfer(record) {
  const journal = await existingJournal(record);
  const row = journal.readExisting(
    (state) => state.handoffs["original-bootstrap"],
  );
  assert(
    row?.schema === 1 &&
      row.kind === "original-bootstrap" &&
      row.stage === "reserved" &&
      row.helper?.stage === "placed" &&
      same(row.helper.identity, record.identity) &&
      same(transferReference(row), record.offer.transfer) &&
      Number.isSafeInteger(row.mutator?.epoch) &&
      row.mutator.epoch >= 0 &&
      row.mutator.epoch < Number.MAX_SAFE_INTEGER &&
      id(row.mutator.transferId) &&
      same(row.mutator.identity, record.offer.source),
    "Original reserved journal, placement, source, target, transfer and epoch must agree before custody ACK.",
  );
  boundedDeadline(row.deadlineMs);
  if (isManaged(record)) {
    assert(
      row.bootstrap?.topology === "managed-service-child" &&
        /^sha256:[a-f0-9]{64}$/.test(row.bootstrap.bootTargetDigest) &&
        row.bootstrap.bootTargetDigest === record.offer.bootTargetDigest &&
        same(managedService(row.helper.manager), record.offer.service) &&
        same(row.bootstrap.service, {
          unit: record.offer.service.unit,
          invocationId: record.offer.service.invocationId,
          controlGroup: record.offer.service.controlGroup,
        }),
      "Managed reservation topology, boot target and full original service must agree.",
    );
    record.expiresAt = Math.min(
      record.expiresAt,
      record.startedAt + row.deadlineMs,
    );
    remainingManaged(record);
  } else
    assert(
      row.bootstrap?.topology !== "managed-service-child",
      "The ordinary lock wire cannot adopt managed service topology.",
    );
  if (record.reservedRow)
    assert(
      same(row, record.reservedRow),
      "Original reserved journal row changed before custody ACK.",
    );
  else record.reservedRow = structuredClone(row);
  await assertJournalFile(record);
  return Object.freeze({
    deadlineMs: row.deadlineMs,
    mutator: Object.freeze({
      epoch: row.mutator.epoch,
      transferId: row.mutator.transferId,
      identity: record.offer.source,
    }),
  });
}
function sendCustody(record, message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (failed, reason) => {
      if (settled) return;
      settled = true;
      const errors = failed ? [reason] : [];
      errors.push(
        ...disposeAll([
          () => clearTimeout(timer),
          () => record.waiters.delete(lost),
        ]),
      );
      if (errors.length) {
        try {
          throwErrors(errors);
        } catch (error) {
          reject(error);
        }
      } else resolve();
    };
    const lost = (reason) => finish(true, reason);
    const timer = setTimeout(
      () =>
        lost(new Error("Original custody ACK is unknown after its deadline.")),
      isManaged(record)
        ? remainingManaged(record)
        : record.reservation.deadlineMs,
    );
    record.waiters.add(lost);
    try {
      if (record.failure) throw record.failure.reason;
      record.parent.send(message, (error) =>
        finish(error !== undefined && error !== null, error),
      );
    } catch (error) {
      lost(error);
    }
  });
}

function disposeAll(disposers) {
  const errors = [];
  for (const dispose of disposers) {
    try {
      dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}
function throwErrors(errors) {
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(
      errors,
      "Original custody exchange and cleanup failed.",
      { cause: errors[0] },
    );
}
