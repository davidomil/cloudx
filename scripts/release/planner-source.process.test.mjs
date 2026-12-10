import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writable } from "./fixtures/credential-runtime.mjs";

async function source(mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-planner-source-"));
  const parent = fork(new URL("./fixtures/account-deletion-parent.mjs", import.meta.url), [root, mode],
    { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(parent, "close");
  let diagnostic = "";
  for (const stream of [parent.stdout, parent.stderr]) stream.on("data", bytes => { diagnostic = (diagnostic + bytes).slice(-65536); });
  let deadline;
  try {
    const report = await Promise.race([
      once(parent, "message").then(([message]) => message),
      closed.then(([code]) => { throw new Error(`Original source parent exited ${code}: ${diagnostic}`); }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error(`Original source deadline: ${root}: ${diagnostic}`)), 60000); }),
    ]);
    await closed;
    expect(report.type, report.message ?? diagnostic).toBe("result");
    expect(report.result.nativeIpc).toBe(true);
    expect(report.result.pid).not.toBe(report.parentPid);
    expect(JSON.stringify(report)).not.toContain("fixture-private-api-key");
    return report;
  } finally {
    clearTimeout(deadline);
    if (parent.connected) parent.disconnect();
    if (parent.exitCode !== null) { await writable(root); await fs.rm(root, { recursive: true, force: true }); }
  }
}

it("transfers the actual fresh key generation into original source and voice-request preparation over native IPC", async () => {
  const report = await source("create-planner");
  expect(report.result.failure).toBeUndefined();
  expect(report.sourceReservedBeforeData).toBe(true);
  expect(report.result.plannerFailure).toMatch(/qualification/);
  expect(report.result.source).toMatchObject({ kind: "owned-api-key-generation", providerId: "claude" });
  expect(report.result.source.principalId).toBe(`api-key-generation:${report.mutationLedger.outstanding[0].proof.originalProof.writer.mutation.mutationId}`);
  expect(report.result.preparation.operation.kind).toBe("voice-plan");
  expect(report.result.preparation.execution.owner.serviceId).toBe("voice-planner");
  expect(report.result.forgedPlannerOwnerRefused).toBe(true);
  expect(report.result.forgedRequestOwnerRefused).toBe(true);
  expect(report.result.plannerPassiveNoIO).toBe(true);
  expect(report.result.plannerRepeatedBindingRefused).toBe(true);
  expect(report.result.forgedPreparationRefused).toBe(true);
  expect(report.result.replayedRequestRefused).toBe(true);
  expect(report.commands.slice(-3).map(command => command.kind)).toEqual(["publish-planner-source", "retire-credential-mutation", "begin-planner-preparation"]);
  expect(report.mutationLedger.outstanding.map(entry => entry.purpose)).toEqual(["planner-source", "planner-preparation"]);
  expect(report.mutationLedger.outstanding[1].reservedBytes).toBe(2 * 1024 * 1024);
  expect(report.mutationLedger.outstanding[0].proof.originalProof.executions).toHaveLength(2);
  expect(report.result.document.credentialWriters).toEqual([]);
  expect(report.result.visible).toHaveLength(1);
  expect(report.leases.some(lease => lease.startsWith("voice-plan-"))).toBe(false);
}, 65000);

it("refuses changed original secret-file identity before planner preparation admission", async () => {
  const report = await source("create-planner-drift");
  expect(report.result.plannerFailure).toMatch(/credential|source|changed/);
  expect(report.commands.some(command => command.kind === "begin-planner-preparation")).toBe(false);
  expect(report.mutationLedger.outstanding).toHaveLength(1);
}, 65000);

it("refuses a copied real voice request before sending a preparation command", async () => {
  const report = await source("create-planner-forged");
  expect(report.result.plannerFailure).toMatch(/exact original/);
  expect(report.commands.some(command => command.kind === "begin-planner-preparation")).toBe(false);
}, 65000);

it("retains durable pending account capacity when original source acknowledgement is lost", async () => {
  const report = await source("create-planner-dropped");
  expect(report.result.failure).toBeTruthy();
  expect(report.result.account).toBeUndefined();
  expect(report.result.document.credentialWriters).toHaveLength(1);
  expect(report.result.document.accounts).toEqual([]);
  expect(report.result.visible).toEqual([]);
  expect(report.mutationLedger.outstanding.map(entry => entry.stage)).toEqual(["effect-settled", "source-retained"]);
  expect(report.mutationLedger.outstanding[1].proof.originalProof.executions).toHaveLength(2);
}, 65000);
