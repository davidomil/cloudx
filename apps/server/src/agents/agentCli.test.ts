import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForgeExecutionRecovery } from "../forge/ForgeExecution.js";
import { preparationAgentCli, readAgentProviderStatus } from "./agentCli.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

async function preparation() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-cli-owner-"));
  roots.push(root);
  const recovery = new ForgeExecutionRecovery(root);
  const executions: Awaited<ReturnType<ForgeExecutionRecovery["prepare"]>>[] = [];
  const prepareExecution = vi.fn(async () => {
    const execution = await recovery.prepare();
    executions.push(execution);
    return execution;
  });
  const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, prepareExecution });
  return { root, recovery, executions, prepareExecution, run };
}

describe("durable preparation commands", () => {
  it("records a fresh owner before each command and retains matching completion evidence", async () => {
    const f = await preparation();
    const first = await f.run(process.execPath, ["-e", "process.stdin.pipe(process.stdout); process.stderr.write('diagnostic')"], { stdin: "prepared", cwd: f.root });
    const second = await f.run(process.execPath, ["-e", "process.exit(7)"], { cwd: f.root });
    expect(first).toEqual({ code: 0, stdout: "prepared", stderr: "diagnostic" });
    expect(second.code).toBe(7);
    expect(f.prepareExecution.mock.calls).toEqual([["owned-tab"], ["owned-tab"]]);
    expect(new Set(f.executions.map(execution => execution.executionId)).size).toBe(2);
    for (const execution of f.executions) await expect(f.recovery.assertEnded(execution)).resolves.toBeUndefined();
  });

  it("reaps a detached preparation descendant before confirming completion", async () => {
    const f = await preparation();
    const marker = path.join(f.root, "descendant.pid");
    const source = `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      writeFileSync(process.argv[1], String(child.pid));
      child.unref();
    `;
    expect((await f.run(process.execPath, ["-e", source, marker], { cwd: f.root })).code).toBe(0);
    const pid = Number(await fs.readFile(marker, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    await f.recovery.assertEnded(f.executions[0]!);
  });

  it.each(["timeout", "output limit", "cancellation"])("confirms descendant termination after %s", async reason => {
    const f = await preparation();
    const controller = new AbortController();
    const command = f.run(process.execPath, ["-e", reason === "output limit" ? "process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000)" : "setInterval(() => {}, 1000)"], {
      cwd: f.root, timeoutMs: reason === "timeout" ? 200 : 5_000,
      maxOutputBytes: reason === "output limit" ? 32 : undefined, signal: controller.signal,
    });
    const rejected = expect(command).rejects.toThrow(reason === "timeout" ? /did not finish/ : reason === "output limit" ? /more than 32/ : /cancelled/);
    if (reason === "cancellation") {
      await vi.waitFor(() => expect(f.executions).toHaveLength(1));
      controller.abort();
    }
    await rejected;
    await f.recovery.assertEnded(f.executions[0]!);
  });

  it("does not dispatch when ownership persistence fails", async () => {
    const f = await preparation();
    const marker = path.join(f.root, "unowned-command");
    const error = new Error("ownership persistence failed");
    const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, prepareExecution: async () => { throw error; } });
    await expect(run(process.execPath, ["-e", `require('node:fs').writeFileSync(process.argv[1], 'started')`, marker])).rejects.toBe(error);
    await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not replace failed owned preparation with an unavailable provider status", async () => {
    const failure = new PluginSessionOwnershipError("supervisor completion is missing");
    const run = vi.fn(async () => { throw failure; });
    await expect(readAgentProviderStatus("codex", {}, run)).rejects.toBe(failure);
    const persistence = new Error("ownership persistence failed");
    run.mockRejectedValueOnce(persistence);
    await expect(readAgentProviderStatus("codex", {}, run)).rejects.toBe(persistence);
  });
});
