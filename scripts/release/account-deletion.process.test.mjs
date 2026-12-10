import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

async function deletion(mode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-del-"));
  const parent = fork(new URL("./fixtures/account-deletion-parent.mjs", import.meta.url), [root, mode],
    { execArgv: ["--max-old-space-size=1536"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const closed = once(parent, "close");
  let output = "";
  for (const stream of [parent.stdout, parent.stderr]) stream.on("data", bytes => { output = (output + bytes).slice(-65536); });
  let timer;
  try {
    const message = await Promise.race([
      once(parent, "message").then(([message]) => message),
      closed.then(([code]) => { throw new Error(`Source parent exited ${code}: ${output}`); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Source IPC deadline: ${root}: ${output}`)), 25000); }),
    ]);
    expect(message.type, message.message ?? output).toBe("result");
    await closed;
    expect(message.result.pid).not.toBe(message.parentPid);
    expect(message.result.parentPid).toBe(message.parentPid);
    expect(message.result.nativeIpc).toBe(true);
    expect(message.result.forgedClientRefused).toBe(true);
    expect(message.result.forgedOwnerRefused).toBe(true);
    expect(message.result.repeatedBindingRefused).toBe(true);
    expect(message.result.dataAbsentBeforeBinding).toBe(true);
    return message;
  } finally {
    clearTimeout(timer);
    if (parent.connected) parent.disconnect();
    if (parent.exitCode !== null) await fs.rm(root, { recursive: true, force: true });
  }
}

it("settles fresh never-launched deletion using native child IPC, actual runtime ownership and parent dispatch", async () => {
  const report = await deletion("success");
  expect(report.result.failure).toBeUndefined();
  expect(report.result.homeExists).toBe(false);
  expect(report.result.document).toMatchObject({ accounts: [], credentialWriters: [] });
  expect(report.result.checkpointSucceeded).toBe(true);
  expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation", "begin-credential-mutation", "settle-credential-mutation", "retire-credential-mutation"]);
  expect(report.handoff).toBeUndefined();
  expect(report.leases.some(lease => lease.startsWith("account-credential:"))).toBe(false);
  expect(report.consumed).toEqual([]);
  expect(report.mutationLedger.outstanding).toEqual([]);
}, 30000);

it.each(["exposed", "contents", "replacement", "legacy", "old-hold", "capacity", "checkpoint", "effect-checkpoint", "dropped-reply"])("retains %s uncertainty across the real native IPC path", async mode => {
  const report = await deletion(mode);
  expect(report.result.failure).toBeTruthy();
  expect(report.result.checkpointSucceeded).toBe(false);
  if (["exposed", "legacy"].includes(mode)) expect(report.commands).toEqual([]);
  if (["checkpoint", "old-hold", "capacity"].includes(mode)) expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation"]);
  if (["contents", "replacement", "old-hold", "capacity"].includes(mode)) {
    if (["contents", "replacement"].includes(mode)) {
      expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation", "begin-credential-mutation"]);
      expect(report.handoff).toHaveProperty("credentialWriter");
    }
    expect(report.result.homeExists).toBe(true);
  }
  if (mode === "effect-checkpoint") {
    expect(report.commands.map(command => command.kind)).toEqual(["reserve-credential-mutation", "begin-credential-mutation"]);
    expect(report.result.homeExists).toBe(false);
    expect(report.handoff).toHaveProperty("credentialWriter");
  }
  if (mode === "capacity") expect(report.consumedCount).toBe(1024);
  if (mode === "dropped-reply") {
    expect(report.consumed).toEqual([]);
    expect(report.mutationLedger.outstanding[0].stage).toBe("effect-settled");
    expect(report.result.document.credentialWriters).toHaveLength(1);
    expect(report.result.homeExists).toBe(false);
  }
}, 30000);
