import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { PluginSessionOwnershipError, type TerminalExecutionBinding } from "@cloudx/plugin-api";

import { AppServerClient } from "./AppServerClient.js";
import { OwnedAppServerTransport } from "./OwnedAppServerTransport.js";

const directories: string[] = [];
const execute = promisify(execFile);
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))); });

it.each([
  ["finish", "ephemeral"], ["terminate", "ephemeral"],
  ["finish", "durable"], ["terminate", "durable"],
] as const)("reaps detached app-server descendants before %s releases its %s writer", async (shutdown, ownership) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-owned-app-server-"));
  directories.push(directory);
  const command = path.join(directory, "codex.mjs");
  await fs.writeFile(command, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
fs.writeFileSync(process.env.DESCENDANT_RECEIPT, String(child.pid));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id) process.stdout.write(JSON.stringify({ id: request.id, result: { ok: true } }) + '\\n');
});
process.stdin.on('end', () => process.exit(0));
`);
  await fs.chmod(command, 0o755);
  const receipt = path.join(directory, "child.pid");
  const execution = ownership === "durable" ? await executionBinding(directory) : undefined;
  const transport = await OwnedAppServerTransport.create({ command, configurationArgs: [], env: { ...process.env, DESCENDANT_RECEIPT: receipt }, cwd: directory, tabId: "owned-test", ...(execution ? { prepareExecution: async () => execution } : {}) });
  const client = new AppServerClient(transport);
  let child = 0;
  try {
    await client.initialize();
    child = Number(await fs.readFile(receipt, "utf8"));
    await fs.access(`/proc/${child}/stat`, constants.F_OK);
    await transport[shutdown]();
  } finally {
    client.close();
    await transport.terminate();
  }
  await expect(fs.access(`/proc/${child}/stat`)).rejects.toMatchObject({ code: "ENOENT" });
  if (execution) {
    const ready = JSON.parse(await fs.readFile(path.join(execution.directory, "ready.json"), "utf8"));
    expect(ready).toMatchObject({ executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace });
    expect(JSON.parse(await fs.readFile(path.join(execution.directory, "complete.json"), "utf8")))
      .toMatchObject(ready);
    expect((await fs.readdir(execution.directory)).sort()).toEqual(["complete.json", "ready.json"]);
  }
});

it("does not spawn a helper when its durable execution owner cannot be persisted", async () => {
  const { stdout, stderr } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    let spawns = 0;
    childProcess.spawn = () => { spawns++; throw new Error('An unowned helper must not start'); };
    syncBuiltinESMExports();
    const { OwnedAppServerTransport } = await import(${JSON.stringify(new URL("./OwnedAppServerTransport.ts", import.meta.url).href)});
    const failure = new Error('Execution ownership persistence failed');
    await assert.rejects(OwnedAppServerTransport.create({
      command: '/unused/codex', configurationArgs: [], env: process.env, cwd: process.cwd(), tabId: 'persist-failed',
      prepareExecution: async () => { throw failure; }
    }), error => error === failure);
    console.log(JSON.stringify({ spawns }));
  `], { timeout: 5_000 });
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({ spawns: 0 });
});

it("retains matching preparation receipts after the app-server host exits", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-restart-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const command = path.join(directory, "codex.mjs");
  await fs.writeFile(command, `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const owner = JSON.parse(fs.readFileSync(process.env.OWNER_FILE, 'utf8'));
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
fs.writeFileSync(process.env.COMMAND_PIDS, JSON.stringify({ owner, pids: [process.pid, descendant.pid] }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id) process.stdout.write(JSON.stringify({ id: request.id, result: {} }) + '\\n');
});
`, { mode: 0o755 });
  const { stderr } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { OwnedAppServerTransport } from ${JSON.stringify(new URL("./OwnedAppServerTransport.ts", import.meta.url).href)};
    import { AppServerClient } from ${JSON.stringify(new URL("./AppServerClient.ts", import.meta.url).href)};
    const execution = ${JSON.stringify(execution)};
    const transport = await OwnedAppServerTransport.create({
      command: ${JSON.stringify(command)}, configurationArgs: [], cwd: ${JSON.stringify(directory)}, tabId: 'restart-owned',
      env: { ...process.env, OWNER_FILE: ${JSON.stringify(path.join(directory, "owner.json"))}, COMMAND_PIDS: ${JSON.stringify(path.join(directory, "command-pids.json"))} },
      prepareExecution: async () => {
        await fs.writeFile(${JSON.stringify(path.join(directory, "owner.json"))}, JSON.stringify(execution));
        return execution;
      }
    });
    await new AppServerClient(transport).initialize();
    process.exit(0);
  `], { timeout: 5_000 });
  expect(stderr).toBe("");
  const evidence = JSON.parse(await fs.readFile(path.join(directory, "command-pids.json"), "utf8"));
  expect(evidence.owner).toEqual(execution);
  const completionPath = path.join(execution.directory, "complete.json");
  await waitUntil(async () => fs.access(completionPath).then(() => true, () => false));
  const ready = JSON.parse(await fs.readFile(path.join(execution.directory, "ready.json"), "utf8"));
  expect(ready).toMatchObject({ executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace });
  expect(JSON.parse(await fs.readFile(completionPath, "utf8"))).toMatchObject(ready);
  await waitUntil(async () => (await Promise.all(evidence.pids.map(async (pid: number) => {
    try { return (await fs.readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1]!.startsWith("Z "); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
  }))).every(Boolean));
});

it("reports a missing configured executable and confirms no children remain", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-missing-app-server-"));
  directories.push(directory);
  let transport: OwnedAppServerTransport | undefined;
  try {
    transport = await OwnedAppServerTransport.create({ command: path.join(directory, "missing"), configurationArgs: [], env: process.env, cwd: directory, tabId: "missing-test" });
    const client = new AppServerClient(transport);
    await expect(client.initialize()).rejects.toThrow(/exited|closed/);
    client.close();
  } finally {
    await transport?.terminate();
  }
});

it("retains the original helper spawn error and its durable ownership directory", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-missing-python-"));
  directories.push(directory);
  const execution = await executionBinding(directory);

  const failure = await OwnedAppServerTransport.create({
    command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "missing-python",
    env: { ...process.env, PATH: "/cloudx-test-no-executables" }, prepareExecution: async () => execution,
  }).catch(error => error);

  expect(failure.message).toContain("Python 3.9 or newer");
  expect(failure.cause).toMatchObject({ code: "ENOENT", syscall: "spawn python3", path: "python3" });
  expect(await fs.readdir(execution.directory)).toEqual([]);
});

it("records definitive no dispatch when cancellation arrives during the pre-spawn directory check", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-no-dispatch-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const controller = new AbortController();
  const cancellation = new Error("Cancelled before app-server dispatch.");
  const recordExecutionNotDispatched = vi.fn(async () => undefined);
  const readdir = fs.readdir;
  const observe = vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
    const entries = await readdir(...args);
    if (args[0] === execution.directory) controller.abort(cancellation);
    return entries;
  });
  try {
    await expect(OwnedAppServerTransport.create({
      command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "cancelled-before-spawn", env: process.env,
      prepareExecution: async () => execution, recordExecutionNotDispatched,
    }, controller.signal)).rejects.toBe(cancellation);
    expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith(execution.executionId);
    expect(await readdir(execution.directory)).toEqual([]);
  } finally { observe.mockRestore(); }
});

it("records definitive no dispatch after Python emits a spawn error without a PID", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-rejected-spawn-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const recordExecutionNotDispatched = vi.fn(async () => undefined);

  await expect(OwnedAppServerTransport.create({
    command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "rejected-spawn",
    env: { ...process.env, PATH: "/cloudx-test-no-executables" }, prepareExecution: async () => execution, recordExecutionNotDispatched,
  })).rejects.toMatchObject({ cause: { code: "ENOENT" } });

  expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith(execution.executionId);
  expect(await fs.readdir(execution.directory)).toEqual([]);
});

it("preserves the spawn failure and a failed no-dispatch proof write as separate causes", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-proof-write-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const proofFailure = new Error("No-dispatch proof write failed.");

  const failure = await OwnedAppServerTransport.create({
    command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "proof-write-failed",
    env: { ...process.env, PATH: "/cloudx-test-no-executables" }, prepareExecution: async () => execution,
    recordExecutionNotDispatched: async () => { throw proofFailure; },
  }).catch(error => error);

  expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.cause.errors[0].cause).toMatchObject({ code: "ENOENT" });
  expect(failure.cause.errors[1]).toBe(proofFailure);
  expect(failure.launchError).toMatchObject({ cause: { code: "ENOENT" } });
  expect(failure.cleanupError).toBe(proofFailure);
  expect(await fs.readdir(execution.directory)).toEqual([]);
});

it.each(["uncertain throw", "missing error event"])("does not record no dispatch from an %s in either preparation adapter", async outcome => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-preparation-uncertain-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const { stdout, stderr } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const outcome = ${JSON.stringify(outcome)};
    const uncertain = new Error('The dispatch outcome is unknown.');
    childProcess.spawn = () => {
      if (outcome === 'uncertain throw') throw uncertain;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 125));
      return child;
    };
    syncBuiltinESMExports();
    const { OwnedAppServerTransport } = await import(${JSON.stringify(new URL("./OwnedAppServerTransport.ts", import.meta.url).href)});
    const { preparationAgentCli } = await import(${JSON.stringify(new URL("../agents/agentCli.ts", import.meta.url).href)});
    const execution = ${JSON.stringify(execution)};
    let proofs = 0;
    const recordExecutionNotDispatched = async () => { proofs++; };
    await assert.rejects(OwnedAppServerTransport.create({ command: '/unused/codex', configurationArgs: [], env: process.env,
      cwd: ${JSON.stringify(directory)}, tabId: 'uncertain', prepareExecution: async () => execution, recordExecutionNotDispatched }));
    await assert.rejects(preparationAgentCli({ tab: { id: 'uncertain' }, prepareExecution: async () => execution,
      recordExecutionNotDispatched })('/unused/codex', []));
    console.log(JSON.stringify({ proofs }));
  `], { timeout: 5_000 });
  expect(stderr).toBe("");
  expect(JSON.parse(stdout)).toEqual({ proofs: 0 });
});

it.each(["durable", "ephemeral"] as const)("preserves startup abort until the %s supervisor can confirm termination", async ownership => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-startup-abort-"));
  directories.push(directory);
  const interpreter = await startupInterpreter(directory);
  const controller = new AbortController();
  const cancellation = new Error("App-server preparation was cancelled before supervisor readiness.");
  const execution = ownership === "durable" ? { ...await executionBinding(directory), owner: { workerId: "startup-worker", attemptId: "startup-attempt", tabId: "startup-owned" } } : undefined;
  let unexpected: OwnedAppServerTransport | undefined;
  const outcome = OwnedAppServerTransport.create({
    command: process.execPath, configurationArgs: ["-e", "setInterval(() => {}, 1000)"],
    env: interpreter.env, cwd: directory, tabId: "startup-owned",
    ...(execution ? { prepareExecution: async () => execution } : {}),
  }, controller.signal).then(transport => { unexpected = transport; }, error => error);
  try {
    await waitUntil(() => fs.access(interpreter.entered).then(() => true, () => false));
    const starting = JSON.parse(await fs.readFile(interpreter.entered, "utf8")) as { pid: number; directory: string };
    expect(await fs.readdir(starting.directory)).toEqual([]);
    controller.abort(cancellation);
    await interpreter.release();
    expect(await outcome).toBe(cancellation);
    await expect(fs.access(`/proc/${starting.pid}/stat`)).rejects.toMatchObject({ code: "ENOENT" });
    if (execution) {
      const ready = JSON.parse(await fs.readFile(path.join(execution.directory, "ready.json"), "utf8"));
      expect(ready).toMatchObject({ pid: starting.pid, executionId: execution.executionId, owner: execution.owner, bootId: execution.bootId, pidNamespace: execution.pidNamespace });
      expect(JSON.parse(await fs.readFile(path.join(execution.directory, "complete.json"), "utf8"))).toMatchObject(ready);
      expect((await fs.readdir(execution.directory)).sort()).toEqual(["complete.json", "ready.json"]);
    } else await expect(fs.access(starting.directory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controller.abort(cancellation);
    await interpreter.release();
    await outcome;
    await unexpected?.terminate();
  }
}, 15_000);

it.each(["setup-error", "emitted-error"])("survives a receipt watcher %s through the production create consumer", async mode => {
  const evidence = await receiptObserverProbe(mode);

  expect(evidence.error).toContain("Terminal receipt observation failed");
  expect(evidence.hostContinued).toBe(true);
  expect(evidence.helpers).toHaveLength(1);
  expect(evidence.living).toEqual([]);
  expect(evidence.receiptDirectories).toEqual([]);
  if (mode === "emitted-error") {
    expect(evidence.commandPids).toHaveLength(2);
    expect(evidence.error).toContain("descendant cleanup was confirmed");
  } else expect(evidence.error).toMatch(/descendant (cleanup was confirmed|ownership is unconfirmed)/u);
});

it("reconciles filename-less notifications and removes receipts after detached descendants are reaped", async () => {
  const evidence = await receiptObserverProbe("null-filename");

  expect(evidence.error).toBeUndefined();
  expect(evidence.hostContinued).toBe(true);
  expect(evidence.commandPids).toHaveLength(2);
  expect(evidence.living).toEqual([]);
  expect(evidence.receiptDirectories).toEqual([]);
  expect(evidence.nullNotifications).toBeGreaterThan(0);
});

async function receiptObserverProbe(mode: string): Promise<{
  error?: string; hostContinued: boolean; helpers: number[]; commandPids: number[];
  living: number[]; receiptDirectories: string[]; nullNotifications: number;
}> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-receipt-observer-test-"));
  directories.push(directory);
  const command = path.join(directory, "codex.mjs");
  await fs.writeFile(command, `#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
fs.writeFileSync(process.env.COMMAND_PIDS, JSON.stringify([process.pid, child.pid]));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
`, { mode: 0o755 });
  const { stdout, stderr } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import nativeFs from 'node:fs';
    import fs from 'node:fs/promises';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const mode = ${JSON.stringify(mode)};
    const directory = ${JSON.stringify(directory)};
    const pidFile = directory + '/command-pids.json';
    const helpers = [], receiptDirectories = [];
    let watcher, injected = false, nullNotifications = 0;
    const watch = nativeFs.watch, readFile = fs.readFile, spawn = childProcess.spawn;
    childProcess.spawn = (...args) => {
      const child = spawn(...args);
      if (args[0] === 'python3') helpers.push(child.pid);
      return child;
    };
    nativeFs.watch = (target, listener) => {
      receiptDirectories.push(target);
      if (mode === 'setup-error') throw Object.assign(new Error('Injected watcher setup failure'), { code: 'ENOSPC' });
      watcher = watch(target, (event, filename) => {
        if (mode === 'null-filename') { nullNotifications++; listener(event, null); }
        else listener(event, filename);
      });
      return watcher;
    };
    fs.readFile = async (file, ...args) => {
      if (mode === 'emitted-error' && String(file).endsWith('/ready.json') && !injected) {
        const deadline = Date.now() + 3000;
        while (!nativeFs.existsSync(pidFile)) {
          assert.ok(Date.now() < deadline, 'The owned writer did not start');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        injected = true;
        watcher.emit('error', Object.assign(new Error('Injected watcher event failure'), { code: 'EIO' }));
      }
      return readFile(file, ...args);
    };
    syncBuiltinESMExports();
    const { OwnedAppServerTransport } = await import(${JSON.stringify(new URL("./OwnedAppServerTransport.ts", import.meta.url).href)});
    const messages = error => [error.message, ...(error.errors ?? []).map(messages), ...(error.cause ? [messages(error.cause)] : [])].flat().join('; ');
    let error;
    try {
      const transport = await OwnedAppServerTransport.create({ command: ${JSON.stringify(command)}, configurationArgs: [], env: { ...process.env, COMMAND_PIDS: pidFile }, cwd: directory, tabId: 'observer-failure' });
      assert.equal(mode, 'null-filename', 'Observer failure must reject preparation');
      const deadline = Date.now() + 3000;
      while (!nativeFs.existsSync(pidFile)) {
        assert.ok(Date.now() < deadline, 'The owned writer did not start');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await transport.finish();
    } catch (caught) { error = messages(caught); }
    const commandPids = nativeFs.existsSync(pidFile) ? JSON.parse(await readFile(pidFile, 'utf8')) : [];
    const living = [...helpers, ...commandPids].filter(pid => nativeFs.existsSync('/proc/' + pid));
    console.log(JSON.stringify({ error, hostContinued: true, helpers, commandPids, living, receiptDirectories: receiptDirectories.filter(target => nativeFs.existsSync(target)), nullNotifications }));
  `], { timeout: 12_000 });
  expect(stderr).toBe("");
  const evidence = JSON.parse(stdout);
  // Removing a test tree is safe only after the real owner exhausted its children.
  expect(evidence.living).toEqual([]);
  await fs.rm(directory, { recursive: true, force: true });
  await expect(fs.access(directory)).rejects.toMatchObject({ code: "ENOENT" });
  return evidence;
}

async function executionBinding(directory: string): Promise<TerminalExecutionBinding> {
  const receipts = path.join(directory, "execution-receipts");
  await fs.mkdir(receipts, { mode: 0o700 });
  return {
    executionId: "app-server-preparation", directory: receipts,
    bootId: (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    pidNamespace: await fs.readlink("/proc/self/ns/pid"),
  };
}

async function startupInterpreter(directory: string) {
  const python = (await execute("python3", ["-c", "import os, sys; print(os.path.realpath(sys.executable))"])).stdout.trim();
  const entered = path.join(directory, "interpreter-started.json");
  const release = path.join(directory, "release-interpreter");
  await fs.writeFile(path.join(directory, "python3"), `#!${python}
import json, os, pathlib, runpy, sys, time
pathlib.Path(os.environ["CLOUDX_APP_SERVER_INTERPRETER_STARTED"]).write_text(json.dumps({"pid": os.getpid(), "directory": sys.argv[4]}))
while not pathlib.Path(os.environ["CLOUDX_APP_SERVER_INTERPRETER_RELEASE"]).exists():
    time.sleep(0.001)
sys.argv = sys.argv[3:]
runpy.run_path(sys.argv[0], run_name="__main__")
`, { mode: 0o700 });
  return {
    entered,
    env: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`, CLOUDX_APP_SERVER_INTERPRETER_STARTED: entered, CLOUDX_APP_SERVER_INTERPRETER_RELEASE: release },
    release: () => fs.writeFile(release, "continue"),
  };
}

async function waitUntil(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Owned app-server did not confirm descendant cleanup before the deadline.");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
