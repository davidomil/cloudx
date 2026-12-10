import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assert, canonicalJson } from "./manifest.mjs";
import { runBootstrapHelper } from "./bootstrap-entry.mjs";
import { takeReceivedInstallationJournal } from "./installation-lock.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { createManagedReleaseHost } from "./host.mjs";

let started = false;

export async function runManagedBootstrapHost() {
  assert(arguments.length === 0 && !started && process.connected && process.channel && typeof process.send === "function" &&
    process.argv.length === 3 && typeof process.argv[2] === "string" && path.isAbsolute(process.argv[2]) &&
    path.normalize(process.argv[2]) === process.argv[2] && !process.argv[2].includes("\0"),
  "The fixed original managed child requires its one private startup path and original IPC, without caller arguments or replay.");
  started = true;
  const source = { channel: process.channel, send: process.send, parentPID: process.ppid, pid: process.pid,
    uid: process.getuid(), euid: process.geteuid(), executable: process.execPath, args: [...process.argv] };
  const beganAt = performance.now();
  let failure, rejectWait, expiresAt, preparedDispatched = false, disconnected = false, resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const failed = reason => { failure ??= { reason }; rejectWait?.(failure.reason); };
  const lost = () => {
    if (disconnected || !preparedDispatched) failed(Error("The original managed parent disconnected before prepared ownership."));
    disconnected = true;
    resolveClosed();
  };
  const current = () => {
    if (failure) throw failure.reason;
    assert(process.pid === source.pid && process.getuid() === source.uid && process.geteuid() === source.euid &&
      source.uid === source.euid && process.execPath === source.executable && process.send === source.send &&
      canonicalJson(process.argv) === canonicalJson(source.args) &&
      (disconnected ? !process.connected && process.channel == null :
        process.connected && process.channel === source.channel && process.ppid === source.parentPID),
    "The original managed entry process, parent channel or fixed invocation changed; retain its roots.");
    if (expiresAt !== undefined) assert(performance.now() < expiresAt, "The original managed startup deadline expired; retain its roots.");
  };
  const wait = start => new Promise((resolve, reject) => {
    let settled = false, timer;
    const finish = reason => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectWait = undefined;
      reason == null ? resolve() : reject(reason);
    };
    rejectWait = finish;
    try {
      current();
      timer = setTimeout(() => finish(Error("The original managed startup acknowledgement or channel closure timed out; retain its roots.")),
        Math.ceil(expiresAt - performance.now()));
      start(() => finish(), finish);
    } catch (reason) { finish(reason); }
  });
  process.on("error", failed);
  process.on("disconnect", lost);
  try {
    current();
    const original = await runBootstrapHelper();
    current();
    assert(takeReceivedInstallationJournal(original.custody) === original.journal,
      "The managed entry must claim the exact original received journal once.");
    const reservation = original.journal.readExisting(state => structuredClone(state.handoffs["original-bootstrap"]));
    const reference = structuredClone(original.reference);
    assert(reservation?.schema === 1 && reservation.kind === "original-bootstrap" && reservation.stage === "helper-custody" &&
      reservation.bootstrap?.topology === "managed-service-child" &&
      canonicalJson({ operationId: reservation.operationId, attempt: reservation.attempt, transferId: reservation.transferId }) === canonicalJson(reference) &&
      Number.isSafeInteger(reservation.deadlineMs) && reservation.deadlineMs > 0 && reservation.deadlineMs <= 60000,
    "The original managed entry requires its exact finite received first-startup reservation.");
    expiresAt = beganAt + reservation.deadlineMs;
    current();
    const startup = await ManagedStartupConfig.read(source.args[2]);
    current();
    const { host, runtime } = await createManagedReleaseHost({ startup, originalAllocation: original });
    current();
    const bridge = runtime.bridge();
    await bridge.claimMain();
    current();
    await bridge.restrictNotifications();
    current();
    await host.listen();
    current();
    await host.prepareManagedBootstrap(reference);
    current();
    const mutator = original.journal.readExisting(state => {
      original.journal.assertOriginalMutator(state);
      const transfer = state.handoffs["original-bootstrap"];
      assert(transfer.stage === "ownership-committed" &&
        canonicalJson({ operationId: transfer.operationId, attempt: transfer.attempt, transferId: transfer.transferId }) === canonicalJson(reference) &&
        canonicalJson(transfer.mutator.identity) === canonicalJson(original.custody.identity),
      "The exact prepared managed ownership checkpoint is required before acknowledging the original parent.");
      return structuredClone(transfer.mutator);
    });
    await wait((resolve, reject) => {
      preparedDispatched = true;
      Reflect.apply(source.send, process, [{ type: "cloudx-managed-host-prepared", transfer: reference, mutator },
        reason => reason == null ? resolve() : reject(reason)]);
    });
    current();
    await wait(resolve => { void closed.then(resolve); });
    current();
    await bridge.waitParentRetirement();
    current();
    await bridge.ready();
    current();
    await host.completeManagedBootstrap(reference);
    current();
    return host;
  } finally {
    process.removeListener("disconnect", lost);
    process.removeListener("error", failed);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const host = await runManagedBootstrapHost();
    let closing;
    const close = () => {
      closing ??= host.close().catch(error => {
        console.error("Managed host shutdown failed; retain its unsettled roots.", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  } catch (error) {
    throw new Error("Original managed startup stopped; retain its attempt and all possibly-live roots.", { cause: error });
  }
}
