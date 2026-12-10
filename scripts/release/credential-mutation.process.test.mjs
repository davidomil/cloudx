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
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Source creation deadline: ${root}: ${output}`)), 60000); }),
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
    "reserve-planner-source",
    "begin-credential-mutation", "reserve-credential-execution", "complete-credential-execution",
    "reserve-credential-execution", "complete-credential-execution", "settle-credential-mutation", "publish-planner-source",
  ]);
  expect(report.consumed).toHaveLength(1);
  expect(report.consumed[0].writer.mutation.purpose).toBe("create-api-key");
  expect(report.consumed[0].executions).toHaveLength(2);
  expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(false);
  expect(report.leases).toContain(`planner-source:${report.consumed[0].writer.mutation.mutationId}`);
  expect(report.plannerLedger.allocations[0].stage).toBe("source-retained");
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
  if (mode === "create-dropped-reply") expect(report.consumed).toHaveLength(1);
  if (mode === "create-tampered-program") expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(true);
  if (["create-checkpoint", "create-tampered-program", "create-policy-conflict", "create-foreign-receipt", "create-foreign-program-reply", "create-foreign-document-owner"].includes(mode)) expect(report.result.homeExists).toBe(false);
  if (mode === "create-foreign-program-reply") expect(report.commands.map(command => command.kind)).toEqual(["reserve-planner-source", "begin-credential-mutation"]);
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
