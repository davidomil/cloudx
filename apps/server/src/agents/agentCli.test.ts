import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForgeExecutionRecovery } from "../forge/ForgeExecution.js";
import { TerminalSupervisor } from "../terminal/TerminalSupervisor.js";
import { preparationAgentCli, readAgentProviderStatus, runAgentCli } from "./agentCli.js";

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

async function gatedInterpreter(root: string) {
  const python = (await runAgentCli("python3", ["-c", "import os, sys; print(os.path.realpath(sys.executable))"])).stdout.trim();
  const entered = path.join(root, "interpreter-started");
  const release = path.join(root, "release-interpreter");
  await fs.writeFile(path.join(root, "python3"), `#!${python}
import os, pathlib, runpy, sys, time
pathlib.Path(os.environ["CLOUDX_CLI_INTERPRETER_STARTED"]).write_text(str(os.getpid()))
while not pathlib.Path(os.environ["CLOUDX_CLI_INTERPRETER_RELEASE"]).exists():
    time.sleep(0.001)
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name="__main__")
`, { mode: 0o700 });
  return {
    entered,
    env: { ...process.env, CLOUDX_TOOL_PATH: root, CLOUDX_CLI_INTERPRETER_STARTED: entered, CLOUDX_CLI_INTERPRETER_RELEASE: release },
    release: () => fs.writeFile(release, "continue"),
  };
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
    const marker = path.join(f.root, "active-command.json");
    const source = reason === "cancellation" ? `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, child: child.pid }));
      setInterval(() => {}, 1000);
    ` : reason === "output limit" ? "process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000)" : "setInterval(() => {}, 1000)";
    const outcome = f.run(process.execPath, ["-e", source, marker], {
      cwd: f.root, timeoutMs: reason === "timeout" ? 200 : 5_000,
      maxOutputBytes: reason === "output limit" ? 32 : undefined, signal: controller.signal,
    }).then(result => result, error => error);
    try {
      let active: { pid: number; child: number } | undefined;
      if (reason === "cancellation") {
        await vi.waitFor(async () => { active = JSON.parse(await fs.readFile(marker, "utf8")); }, { timeout: 5_000 });
        controller.abort();
      }
      expect(await outcome).toMatchObject({ message: expect.stringMatching(reason === "timeout" ? /did not finish/ : reason === "output limit" ? /more than 32/ : /cancelled/) });
      await f.recovery.assertEnded(f.executions[0]!);
      if (active) for (const pid of [active.pid, active.child]) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      controller.abort();
      await outcome;
    }
  }, 15_000);

  it("preserves cancellation before the Python supervisor installs its signal handlers", async () => {
    const f = await preparation();
    const interpreter = await gatedInterpreter(f.root);
    const controller = new AbortController();
    const outcome = f.run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: f.root, env: interpreter.env, signal: controller.signal,
    }).then(() => undefined, error => error);
    try {
      await vi.waitFor(() => fs.access(interpreter.entered), { timeout: 5_000 });
      expect(await fs.readdir(f.executions[0]!.directory)).toEqual([]);
      controller.abort();
      await interpreter.release();
      expect(await outcome).toMatchObject({ message: expect.stringMatching(/cancelled/) });
      await f.recovery.assertEnded(f.executions[0]!);
    } finally {
      controller.abort();
      await interpreter.release();
      await outcome;
    }
  }, 15_000);

  it("does not dispatch when ownership persistence fails", async () => {
    const f = await preparation();
    const marker = path.join(f.root, "unowned-command");
    const error = new Error("ownership persistence failed");
    const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, prepareExecution: async () => { throw error; } });
    await expect(run(process.execPath, ["-e", `require('node:fs').writeFileSync(process.argv[1], 'started')`, marker])).rejects.toBe(error);
    await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("records definitive no dispatch after the helper emits a spawn error without a PID", async () => {
    const f = await preparation();
    const recordExecutionNotDispatched = vi.fn(async () => undefined);
    const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, prepareExecution: f.prepareExecution, recordExecutionNotDispatched });

    await expect(run(process.execPath, ["-e", ""], { env: { ...process.env, PATH: "/cloudx-test-no-executables", CLOUDX_TOOL_PATH: "/cloudx-test-no-executables" }, cwd: f.root })).rejects.toMatchObject({ code: "ENOENT" });

    expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith("owned-tab", f.executions[0]!.executionId);
    expect(await fs.readdir(f.executions[0]!.directory)).toEqual([]);
  });

  it("records definitive no dispatch when cancellation arrives after the binding handoff", async () => {
    const f = await preparation();
    const controller = new AbortController();
    const cancellation = new Error("Cancelled after allocation and before helper dispatch.");
    const recordExecutionNotDispatched = vi.fn(async () => undefined);
    const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, recordExecutionNotDispatched,
      prepareExecution: async () => {
        const execution = await f.prepareExecution();
        controller.abort(cancellation);
        return execution;
      } });

    await expect(run(process.execPath, ["-e", ""], { signal: controller.signal })).rejects.toBe(cancellation);

    expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith("owned-tab", f.executions[0]!.executionId);
    expect(await fs.readdir(f.executions[0]!.directory)).toEqual([]);
  });

  it("preserves uncertain ownership when the consumer has no lifecycle proof callback", async () => {
    const f = await preparation();
    await expect(f.run(process.execPath, ["-e", ""], { env: { PATH: "/cloudx-test-no-executables" }, cwd: f.root })).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.recovery.assertEnded(f.executions[0]!)).rejects.toThrow("launch receipt is missing");
  });

  it("preserves the original spawn error when its no-dispatch proof cannot be saved", async () => {
    const f = await preparation();
    const proofFailure = new Error("No-dispatch proof write failed.");
    const run = preparationAgentCli({ tab: { id: "owned-tab" } as WorkspaceTab, prepareExecution: f.prepareExecution,
      recordExecutionNotDispatched: async () => { throw proofFailure; } });
    const failure = await run(process.execPath, ["-e", ""], { env: { PATH: "/cloudx-test-no-executables" }, cwd: f.root }).catch(error => error);
    expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
    expect(failure.cause.errors[0]).toMatchObject({ code: "ENOENT" });
    expect(failure.cause.errors[1]).toBe(proofFailure);
    expect(failure.launchError).toMatchObject({ code: "ENOENT" });
    expect(failure.cleanupError).toBe(proofFailure);
    await expect(f.recovery.assertEnded(f.executions[0]!)).rejects.toThrow("launch receipt is missing");
  });

  it("keeps the real command failure separate from its first failed supervisor termination", async () => {
    const f = await preparation();
    const cleanup = Object.assign(new Error("First supervisor termination failed."), { code: "EIO" });
    const terminate = TerminalSupervisor.prototype.terminate;
    const stop = vi.spyOn(TerminalSupervisor.prototype, "terminate").mockImplementationOnce(async function(this: TerminalSupervisor) {
      await terminate.call(this);
      throw cleanup;
    });
    try {
      const failure = await f.run(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000)"], {
        cwd: f.root, maxOutputBytes: 32,
      }).catch(error => error);
      expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
      expect(failure.launchError).toMatchObject({ message: expect.stringContaining("more than 32") });
      expect(failure.cleanupError).toBe(cleanup);
      await expect(f.recovery.assertEnded(f.executions[0]!)).resolves.toBeUndefined();
    } finally { stop.mockRestore(); }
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

it.each(["direct", "supervised"])("keeps %s command input open until its bounded reply arrives", async mode => {
  const f = mode === "supervised" ? await preparation() : undefined;
  const run = f?.run ?? runAgentCli;
  const observed: string[] = [];
  const result = await run(process.execPath, ["-e", `
    process.stdin.once('data', () => setTimeout(() => process.stdout.write('ready\\n'), 20));
    process.stdin.on('end', () => process.stdout.write('eof\\n'));
    process.stdin.resume();
  `], { stdin: "inspect", closeStdinWhen: stdout => { observed.push(stdout); return stdout.includes("ready\n"); } });
  expect(result).toEqual({ code: 0, stdout: "ready\neof\n", stderr: "" });
  expect(observed.at(-1)).toBe("ready\n");
  if (f) await f.recovery.assertEnded(f.executions[0]!);
});

it.each(["direct", "supervised"])("terminates %s commands when reply inspection throws", async mode => {
  const f = mode === "supervised" ? await preparation() : undefined;
  const run = f?.run ?? runAgentCli;
  const error = new Error("Reply inspection failed");
  await expect(run(process.execPath, ["-e", "process.stdout.write('reply'); process.stdin.resume()"], {
    closeStdinWhen: () => { throw error; }
  })).rejects.toBe(error);
  if (f) await f.recovery.assertEnded(f.executions[0]!);
});
