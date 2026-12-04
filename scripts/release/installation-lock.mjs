import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { processIdentity, isProcessIdentity } from "./process-identity.mjs";

const originals = new WeakMap();
const receipts = new WeakMap();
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
      record.failure ??= error;
    });
    record.server.on("close", () => {
      record.failure ??= new Error("Original installation lock closed.");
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
      failure: null,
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
  static async receive({ message, handle, parent = process }) {
    assert(
      parent.connected &&
        typeof parent.send === "function" &&
        message?.type === "cloudx-bootstrap-lock-offer" &&
        message.target?.pid === parent.pid &&
        message.source?.pid === parent.ppid &&
        typeof message.root === "string" &&
        path.isAbsolute(message.root) &&
        handle instanceof net.Server &&
        handle.listening,
      "Original parent IPC and an already-held public installation Server are required.",
    );
    assert(
      handle.address() !== null,
      "Original public Unix installation lock identity is unavailable after IPC reception; retain the transfer and all possibly-live roots until a genuine public identity producer exists.",
    );
    assert(
      handle.address() === installationLockAddress(message.root),
      "Received public installation lock does not match the exact original installation address.",
    );
    assert(
      same(
        await identity(message.target.hostInstanceId, parent),
        message.target,
      ) &&
        (await processIdentity(parent.ppid)) ===
          message.source.processIdentity &&
        (await fs.readlink(`/proc/${parent.ppid}/ns/pid`)) ===
          message.source.pidNamespace &&
        (await fs.realpath(message.root)) === message.root &&
        parent.connected,
      "Original transfer process, namespace or installation changed before lock reception.",
    );
    const record = {
      root: message.root,
      identity: Object.freeze(structuredClone(message.target)),
      server: handle,
      failure: null,
      revoked: false,
      transferred: true,
      parent,
      requireParent: true,
      transfer: Object.freeze(structuredClone(message.transfer)),
      nonce: message.nonce,
    };
    const custody = new OriginalInstallationLock(originals, record);
    parent.once("disconnect", () => {
      if (record.requireParent)
        record.failure ??= new Error(
          "Original bootstrap custody channel disconnected before durable delegation.",
        );
    });
    await custody.assertCurrent();
    return custody;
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
    const record = originalMutatorBinding(this);
    record.assertHeld();
    assert(
      same(await identity(record.identity.hostInstanceId), record.identity) &&
        (await fs.realpath(record.root)) === record.root,
      "Original lock process, namespace or directory changed.",
    );
    record.assertHeld();
  }
  async acknowledge(parent, message) {
    const record = originals.get(this);
    assert(
      record?.transferred &&
        parent === record.parent &&
        same(message.transfer, record.transfer) &&
        message.nonce === record.nonce,
      "Lock receipt must use the original receiving channel.",
    );
    await this.assertCurrent();
    await new Promise((resolve, reject) =>
      parent.send(
        {
          type: "cloudx-bootstrap-lock-ack",
          transfer: record.transfer,
          nonce: record.nonce,
          identity: record.identity,
        },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    this.assertHeld();
  }
  async confirmDelegation(journal, mutator) {
    const record = originals.get(this);
    const { ReleaseJournal } = await import("./journal.mjs");
    assert(
      record?.transferred &&
        journal instanceof ReleaseJournal &&
        journal.root === record.root,
      "Original lock delegation requires the same installation journal.",
    );
    this.assertHeld();
    const row = (await journal.read()).handoffs["original-bootstrap"];
    assert(
      same(
        {
          operationId: row?.operationId,
          attempt: row?.attempt,
          transferId: row?.transferId,
        },
        record.transfer,
      ) &&
        same(row.mutator, mutator) &&
        same(mutator.identity, record.identity) &&
        ["helper-custody", "successor-custody"].includes(row.stage),
      "Original received custody has no matching durable sole-mutator delegation.",
    );
    this.assertHeld();
    record.requireParent = false;
  }
  async offer({
    manager,
    invocation,
    transfer,
    target,
    signal,
    timeoutMs = 10000,
  }) {
    const { SystemdCandidateManager } =
      await import("./systemd-candidate-manager.mjs");
    assert(
      manager instanceof SystemdCandidateManager,
      "The original manager placement producer is required.",
    );
    const child = invocation?.child;
    await manager.assertBootstrapInvocation(invocation);
    const assertInvocation = () =>
      manager.assertBootstrapInvocation(invocation);
    const record = originals.get(this);
    await this.assertCurrent();
    assert(
      signal &&
        Number.isSafeInteger(timeoutMs) &&
        timeoutMs > 0 &&
        timeoutMs <= 60000,
      "A bounded original transfer deadline and cancellation scope are required.",
    );
    assert(
      typeof assertInvocation === "function" &&
        (await assertInvocation()) === undefined,
      "Original manager invocation currentness must not return an authorization flag.",
    );
    signal.throwIfAborted();
    const nonce = cryptoNonce();
    const receipt = await new Promise((resolve, reject) => {
      let timer;
      const clear = () => {
        clearTimeout(timer);
        child.removeListener("message", received);
        child.removeListener("disconnect", lost);
        child.removeListener("exit", lost);
        child.removeListener("error", failed);
        signal.removeEventListener("abort", cancelled);
      };
      const failed = (error) => {
        clear();
        reject(error);
      };
      const lost = () =>
        failed(
          new Error(
            "Original bootstrap exited or lost IPC before lock custody ACK.",
          ),
        );
      const cancelled = () =>
        failed(
          signal.reason ?? new Error("Original bootstrap transfer cancelled."),
        );
      const received = (message) => {
        if (message?.type !== "cloudx-bootstrap-lock-ack") return;
        clear();
        if (
          !same(message.transfer, transfer) ||
          message.nonce !== nonce ||
          !same(message.identity, target)
        )
          reject(
            new Error(
              "Foreign or drifting original installation lock custody ACK.",
            ),
          );
        else resolve(Object.freeze(structuredClone(message)));
      };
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
        timeoutMs,
      );
      try {
        assert(
          child.connected && child.exitCode == null,
          "Original bootstrap IPC is unavailable.",
        );
        child.send(
          {
            type: "cloudx-bootstrap-lock-offer",
            root: record.root,
            transfer,
            nonce,
            source: record.identity,
            target,
          },
          record.server,
          (error) => {
            if (error) failed(error);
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
      if (record.failure) throw record.failure;
      assert(
        !record.revoked &&
          record.server.listening &&
          record.server.address() === installationLockAddress(record.root) &&
          (!record.requireParent || record.parent.connected),
        "Original installation lock custody is revoked, closed or unknown.",
      );
    },
  };
}
