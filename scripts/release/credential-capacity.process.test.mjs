import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

async function capacity(mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-credential-capacity-"));
  const parent = fork(new URL("./fixtures/account-deletion-parent.mjs", import.meta.url), [root, mode],
    { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(parent, "close");
  let diagnostic = "";
  for (const stream of [parent.stdout, parent.stderr]) stream.on("data", bytes => { diagnostic = (diagnostic + bytes).slice(-65536); });
  let deadline;
  try {
    const report = await Promise.race([
      once(parent, "message").then(([message]) => message),
      closed.then(([code]) => { throw new Error(`Original capacity parent exited ${code}: ${diagnostic}`); }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error(`Original capacity deadline: ${root}: ${diagnostic}`)), mode === "capacity-count" ? 900000 : 180000); }),
    ]);
    expect(report.type, report.message ?? diagnostic).toBe("result");
    await closed;
    expect(report.result.nativeIpc).toBe(true);
    expect(report.result.pid).not.toBe(report.parentPid);
    return report;
  } finally {
    clearTimeout(deadline);
    if (parent.connected) parent.disconnect();
    if (parent.exitCode !== null) await fs.rm(root, { recursive: true, force: true });
  }
}

it("returns actual original credential capacity through more than2048 sequential durable account retirements", async () => {
  const report = await capacity("capacity-sequential");
  expect(report.result.completed, report.result.failure).toBe(2050);
  expect(report.result.checkpointSucceeded).toBe(true);
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.document.credentialRetirements ?? []).toEqual([]);
  expect(report.mutationLedger.issuedThrough).toBe("2050");
  expect(report.mutationLedger.outstanding).toEqual([]);
  expect(report.consumedCount).toBe(0);
  expect(report.credentialAuthorityCount).toBe(0);
  expect(report.remainingHomes).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify(report.mutationLedger))).toBeLessThan(256);
  expect(report.leases.filter(lease => lease.startsWith("account-credential"))).toEqual([]);
}, 190000);

it("observes the actual durable local account retirement before returning original parent capacity", async () => {
  const report = await capacity("success");
  expect(report.result.failure).toBeUndefined();
  expect(report.result.checkpointSucceeded).toBe(true);
  expect(report.result.document.credentialRetirements).toEqual([]);
  expect(report.mutationLedger.issuedThrough).toBe("1");
  expect(report.mutationLedger.outstanding).toEqual([]);
  expect(report.credentialAuthorityCount).toBe(0);
  expect(report.consumed).toEqual([]);
}, 30000);

it("retains the unknown oldest original proof without pinning more than2048 completed tail allocations", async () => {
  const report = await capacity("capacity-oldest");
  expect(report.result.completed, report.result.failure).toBe(2050);
  expect(report.result.retained).toBe(1);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.document.credentialRetirements).toHaveLength(1);
  expect(report.mutationLedger.issuedThrough).toBe("2051");
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(report.mutationLedger.outstanding[0]).toMatchObject({ allocation: { sequence: "1" }, stage: "effect-settled" });
  expect(report.credentialAuthorityCount).toBe(1);
  expect(report.remainingHomes).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify(report.mutationLedger))).toBeLessThan(8192);
  expect(report.consumedCount).toBe(0);
}, 190000);

it("refuses concurrent pre-effect allocations before exhausting the reserved custody-byte budget", async () => {
  const report = await capacity("capacity-concurrent");
  expect(report.result.completed).toBe(0);
  expect(report.result.retained).toBe(7);
  expect(report.result.failure).toMatch(/capacity/);
  expect(report.mutationLedger.issuedThrough).toBe("7");
  expect(report.mutationLedger.outstanding).toHaveLength(7);
  expect(report.mutationLedger.outstanding.every(entry => entry.stage === "reserved" && entry.reservedBytes === 2 * 1024 * 1024)).toBe(true);
  expect(report.result.document.credentialWriters).toHaveLength(7);
  expect(report.result.document.accounts).toHaveLength(8);
  expect(report.consumedCount).toBe(0);
}, 30000);

it("bounds1024 genuinely outstanding original completion proofs rather than total lifetime allocations", async () => {
  const report = await capacity("capacity-count");
  expect(report.result.failure).toMatch(/outstanding mutation capacity/);
  expect(report.result.retained).toBe(1024);
  expect(report.result.document.credentialRetirements).toHaveLength(1024);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.document.accounts).toHaveLength(1);
  expect(report.mutationLedger.issuedThrough).toBe("1024");
  expect(report.mutationLedger.outstanding).toHaveLength(1024);
  expect(report.mutationLedger.outstanding.every(entry => entry.stage === "effect-settled")).toBe(true);
  expect(report.credentialAuthorityCount).toBe(1024);
  expect(report.remainingHomes).toHaveLength(1);
  expect(report.consumedCount).toBe(0);
  expect(report.roleCurrent).toBe(true);
}, 910000);

it("preserves the actual channel after pre-effect capacity refusal without accepting a stale whole-document writer", async () => {
  const report = await capacity("capacity-return");
  expect(report.result.refusal).toMatch(/capacity/);
  expect(report.result.completedOriginal).toBe(false);
  expect(report.result.originalFailure).toMatch(/original account deletion document changed/);
  expect(report.result.completedNew).toBe(false);
  expect(report.roleCurrent).toBe(true);
  expect(report.mutationLedger.issuedThrough).toBe("7");
  expect(report.mutationLedger.outstanding).toHaveLength(7);
  expect(report.mutationLedger.outstanding[0].stage).toBe("active");
  expect(report.result.document.credentialWriters).toHaveLength(7);
  expect(report.result.document.credentialRetirements ?? []).toEqual([]);
  expect(report.consumedCount).toBe(0);
}, 30000);

it.each(["retire-missing-marker", "retire-changed-marker", "retire-foreign-owner", "retire-active-writer", "retire-visible-account", "retire-checkpoint", "retire-tampered-ledger"])("retains the original proof and capacity after %s", async mode => {
  const report = await capacity(mode);
  expect(report.result.failure).toBeTruthy();
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(report.mutationLedger.outstanding[0].stage).toBe("effect-settled");
  expect(report.mutationLedger.outstanding[0].proof.checkpoint).toEqual(expect.objectContaining({ documentDigest: expect.any(String), effectDigest: expect.any(String) }));
  expect(report.result.checkpointSucceeded).toBe(false);
  expect(report.consumedCount).toBe(0);
  if (mode === "retire-checkpoint") {
    expect(report.commands.some(command => command.kind === "retire-credential-mutation")).toBe(false);
    expect(report.invalidOutstandingRefused).toBe(3);
  }
  if (mode === "retire-missing-marker") expect(report.result.changedDocumentRefused).toBe(true);
}, 30000);

it("refuses even an empty inherited allocation scalar without its original private custody", async () => {
  const report = await capacity("inherited-ledger");
  expect(report.result.failure).toMatch(/inherited|custody/);
  expect(report.result.homeExists).toBe(true);
  expect(report.result.document.accounts).toHaveLength(1);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.mutationLedger.issuedThrough).toBe("0");
  expect(report.mutationLedger.outstanding).toEqual([]);
  expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation"]);
}, 30000);

it("does not begin local credential effects from a reservation reply naming another custody", async () => {
  const report = await capacity("reserve-foreign-custody-reply");
  expect(report.result.failure).toMatch(/custody|original/);
  expect(report.result.homeExists).toBe(true);
  expect(report.result.document.accounts).toHaveLength(1);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(report.mutationLedger.outstanding[0].stage).toBe("reserved");
  expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation"]);
}, 30000);

it("retains durable proof and fences the original role after a rolled-back retirement", async () => {
  const report = await capacity("retire-commit-failure");
  expect(report.result.failure).toMatch(/commit was withheld/);
  expect(report.rollbackProofRefused).toMatch(/exact admitted original lifecycle/);
  expect(report.roleCurrent).toBe(false);
  expect(report.mutationLedger.issuedThrough).toBe("1");
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(report.mutationLedger.outstanding[0]).toMatchObject({ allocation: { sequence: "1" }, stage: "effect-settled" });
  expect(report.result.document.credentialRetirements).toHaveLength(1);
  expect(report.result.document.accounts).toEqual([]);
  expect(report.credentialAuthorityCount).toBe(1);
}, 30000);

it("refuses the ended original allocation and a changed correlation nonce through the actual parent source method", async () => {
  const report = await capacity("retire-replay");
  expect(report.result.failure).toBeUndefined();
  expect(report.replayRefused).toBe(true);
  expect(report.changedAllocationRefused).toBe(true);
  expect(report.mutationLedger.issuedThrough).toBe("1");
  expect(report.mutationLedger.outstanding).toEqual([]);
}, 30000);

it("keeps the local marker and gate when the final retirement acknowledgement is lost", async () => {
  const report = await capacity("retire-dropped-reply");
  expect(report.result.failure).toBeTruthy();
  expect(report.result.document.credentialRetirements).toHaveLength(1);
  expect(report.result.checkpointSucceeded).toBe(false);
  expect(report.mutationLedger.outstanding).toEqual([]);
  expect(report.credentialAuthorityCount).toBe(0);
}, 30000);
