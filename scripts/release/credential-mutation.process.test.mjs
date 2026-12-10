import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writable } from "./fixtures/credential-runtime.mjs";

async function creation(mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-key-"));
  const parent = fork(new URL("./fixtures/account-deletion-parent.mjs", import.meta.url), [root, mode],
    { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(parent, "close");
  let output = "";
  for (const stream of [parent.stdout, parent.stderr]) stream.on("data", bytes => { output = (output + bytes).slice(-65536); });
  let timer;
  try {
    const report = await Promise.race([
      once(parent, "message").then(([message]) => message),
      closed.then(([code]) => { throw new Error(`Source parent exited ${code}: ${output}`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Source creation deadline: ${root}: ${output}`)), mode === "create-source-capacity" ? 180000 : 60000); }),
    ]);
    await closed;
    expect(report.type, report.message ?? output).toBe("result");
    expect(report.result.pid).not.toBe(report.parentPid);
    expect(report.result.nativeIpc).toBe(true);
    expect(JSON.stringify(report)).not.toContain("fixture-private-api-key");
    return report;
  } finally {
    clearTimeout(timer);
    if (parent.connected) parent.disconnect();
    if (parent.exitCode !== null) { await writable(root); await fs.rm(root, { recursive: true, force: true }); }
  }
}

it("settles fresh Claude key creation through the actual runtime, verified program and native IPC", async () => {
  const report = await creation("create-success");
  expect(report.result.failure).toBeUndefined();
  expect(report.result.account).toMatchObject({ providerId: "claude", kind: "api-key", loggedIn: true, authMethod: "api_key" });
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.hiddenUntilRetirement).toBe(true);
  expect(report.result.pendingHomeRefused).toBe(true);
  expect(report.result.nextWriterJoined).toBe(true);
  expect(report.result.secretInPolicy).toBe(false);
  expect(report.result.checkpointSucceeded).toBe(true);
  expect(report.commands.map(command => command.kind)).toEqual([
    "reserve-credential-mutation",
    "begin-credential-mutation", "reserve-credential-execution", "complete-credential-execution",
    "reserve-credential-execution", "complete-credential-execution", "settle-credential-mutation", "publish-planner-source", "retire-credential-mutation",
  ]);
  expect(report.consumed).toEqual([]);
  const retainedSource = report.mutationLedger.outstanding[0];
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(retainedSource.purpose).toBe("planner-source");
  expect(retainedSource.proof.originalProof.writer.mutation.purpose).toBe("create-api-key");
  expect(retainedSource.proof.originalProof.executions).toHaveLength(2);
  expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(false);
  expect(report.leases).toContain(`planner-source:${retainedSource.proof.originalProof.writer.mutation.mutationId}`);
  expect(retainedSource.stage).toBe("source-retained");
  expect(report.result.document.credentialRetirements).toEqual([]);
  expect(retainedSource.reservedBytes).toBeGreaterThan(Buffer.byteLength(JSON.stringify(retainedSource)));
}, 65000);

it.each(["create-tampered-program", "create-checkpoint", "create-dropped-reply", "create-foreign-receipt", "create-effect-checkpoint", "create-policy-conflict",
  "create-foreign-program-reply", "create-foreign-document-owner", "create-foreign-settlement-owner"])("retains private pending capacity and withholds publication after %s", async mode => {
  const report = await creation(mode);
  expect(report.result.failure).toBeTruthy();
  expect(report.result.account).toBeUndefined();
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.document.credentialWriters).toHaveLength(1);
  expect(report.result.document.credentialWriters[0].pendingAccount).toMatchObject({ providerId: "claude", kind: "api-key" });
  expect(report.result.visible).toEqual([]);
  if (mode === "create-dropped-reply") {
    expect(report.consumed).toEqual([]);
    expect(report.mutationLedger.outstanding.map(entry => entry.stage)).toEqual(["effect-settled", "reserved"]);
    expect(report.mutationLedger.outstanding[1].reservedBytes).toBe(2 * 1024 * 1024);
  }
  if (mode === "create-tampered-program") expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(true);
  if (["create-checkpoint", "create-tampered-program", "create-policy-conflict", "create-foreign-receipt", "create-foreign-program-reply", "create-foreign-document-owner"].includes(mode)) expect(report.result.homeExists).toBe(false);
  if (mode === "create-foreign-program-reply") expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation", "begin-credential-mutation"]);
  if (mode === "create-foreign-settlement-owner") {
    expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(true);
    expect(report.consumed).toEqual([]);
  }
  if (mode === "create-effect-checkpoint") {
    expect(report.result.homeExists).toBe(true);
    expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(true);
    expect(report.consumed).toEqual([]);
  }
}, 65000);

it("retains the original pending key account and continuing source charge after a lost retirement acknowledgement", async () => {
  const report = await creation("create-retire-dropped-reply");
  expect(report.result.failure).toBeTruthy();
  expect(report.result.account).toBeUndefined();
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.document.credentialRetirements).toHaveLength(1);
  expect(report.result.document.credentialRetirements[0].pendingAccount).toMatchObject({ providerId: "claude", kind: "api-key" });
  expect(report.result.visible).toEqual([]);
  expect(report.mutationLedger.outstanding).toHaveLength(1);
  expect(report.mutationLedger.outstanding[0]).toMatchObject({ purpose: "planner-source", stage: "source-retained" });
  expect(report.mutationLedger.outstanding[0].proof.originalProof.executions).toHaveLength(2);
}, 65000);

it("reserves both original key and source allowances before effects and rejects capacity without publishing a partial reservation", async () => {
  const report = await creation("create-source-capacity");
  expect(report.result.failures.slice(0, 3)).toEqual(Array(3).fill("Original pending checkpoint was withheld."));
  expect(report.result.failures.slice(3)).toEqual(Array(72).fill("Original retained mutation proof capacity is exhausted; no effect is permitted."));
  expect(report.result.localCredentialGates).toBe(3);
  expect(report.result.discarded).toBe(72);
  expect(report.result.discardReplaysRefused).toBe(72);
  expect(report.result.forgedOwnersRefused).toBe(72);
  expect(report.result.homesExist).toBe(false);
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.document.credentialWriters).toHaveLength(3);
  expect(report.mutationLedger.issuedThrough).toBe("6");
  expect(report.mutationLedger.outstanding.map(entry => entry.purpose)).toEqual(Array(3).fill(["credential-mutation", "planner-source"]).flat());
  expect(report.mutationLedger.outstanding.every(entry => entry.stage === "reserved" && entry.reservedBytes === 2 * 1024 * 1024)).toBe(true);
  expect(report.consumedCount).toBe(0);
  expect(report.commands.every(command => command.kind === "reserve-credential-mutation")).toBe(true);
}, 190000);

it("bounds unknown pre-effect fresh key intents without discarding their private gates or creating parent allocations", async () => {
  const report = await creation("create-local-intent-capacity");
  expect(report.result.failures.slice(0, 64)).toEqual(Array(64).fill("Original pre-effect account read was withheld."));
  expect(report.result.failures.slice(64)).toEqual(Array(11).fill("Original pending account intent capacity is exhausted; no effect is permitted."));
  expect(report.result.localCredentialGates).toBe(64);
  expect(report.result.homesExist).toBe(false);
  expect(report.result.document.accounts).toEqual([expect.objectContaining({ providerId: "codex", kind: "subscription", label: "Original unchanged account" })]);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.mutationLedger).toBeUndefined();
  expect(report.commands).toEqual([]);
}, 65000);

it.each(["create-retire-foreign-service", "create-retire-foreign-source"])("does not release original credential capacity or publish a key account after %s", async mode => {
  const report = await creation(mode);
  expect(report.result.failure).toBeTruthy();
  expect(report.result.account).toBeUndefined();
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.document.credentialRetirements).toHaveLength(1);
  expect(report.result.visible).toEqual([]);
  expect(report.mutationLedger.outstanding.map(entry => entry.stage)).toEqual(["effect-settled", "source-retained"]);
  expect(report.leases).toContain(`planner-source:${report.mutationLedger.outstanding[1].proof.originalProof.writer.mutation.mutationId}`);
}, 65000);
