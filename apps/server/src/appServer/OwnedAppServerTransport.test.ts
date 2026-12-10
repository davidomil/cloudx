import { randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { execFile } from "node:child_process";
import nativeFs, { constants } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { PluginSessionOwnershipError, type TerminalExecutionBinding } from "@cloudx/plugin-api";
import { withoutSqliteExperimentalWarning } from "../../../../scripts/helpers/child-probe-stderr.mjs";

import { TabContextService } from "../context/TabContextService.js";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore, type AppServerContext } from "../sessionStore.js";
import { AppServerClient } from "./AppServerClient.js";
import { OwnedAppServerTransport } from "./OwnedAppServerTransport.js";

const directories: string[] = [];
const execute = promisify(execFile);
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); syncBuiltinESMExports(); await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))); });

it.each([
  ["finish", "ephemeral"], ["terminate", "ephemeral"],
  ["finish", "durable"], ["terminate", "durable"],
] as const)("reaps detached app-server descendants before %s releases its %s writer", async (shutdown, ownership) => {
  return withTestOwner(async owner => {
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
  const transport = await OwnedAppServerTransport.create(owner, { command, configurationArgs: [], env: { ...process.env, DESCENDANT_RECEIPT: receipt }, cwd: directory, tabId: "owned-test", ...(execution ? { prepareExecution: async () => execution } : {}) });
  const client = new AppServerClient(owner, () => transport);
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
    ${childOwnerScope()}
    const failure = new Error('Execution ownership persistence failed');
    await assert.rejects(OwnedAppServerTransport.create(owner, {
      command: '/unused/codex', configurationArgs: [], env: process.env, cwd: process.cwd(), tabId: 'persist-failed',
      prepareExecution: async () => { throw failure; }
    }), error => error === failure);
    console.log(JSON.stringify({ spawns }));
      });
    await localSessions.dispose();
  `], { timeout: 5_000 });
  expect(withoutSqliteExperimentalWarning(stderr)).toBe("");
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
    ${childOwnerScope()}
    const execution = ${JSON.stringify(execution)};
    const transport = await OwnedAppServerTransport.create(owner, {
      command: ${JSON.stringify(command)}, configurationArgs: [], cwd: ${JSON.stringify(directory)}, tabId: 'restart-owned',
      env: { ...process.env, OWNER_FILE: ${JSON.stringify(path.join(directory, "owner.json"))}, COMMAND_PIDS: ${JSON.stringify(path.join(directory, "command-pids.json"))} },
      prepareExecution: async () => {
        await fs.writeFile(${JSON.stringify(path.join(directory, "owner.json"))}, JSON.stringify(execution));
        return execution;
      }
    });
    await new AppServerClient(owner, () => transport).initialize();
    process.exit(0);
      });
    await localSessions.dispose();
  `], { timeout: 5_000 });
  expect(withoutSqliteExperimentalWarning(stderr)).toBe("");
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
  return withTestOwner(async owner => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-missing-app-server-"));
  directories.push(directory);
  let transport: OwnedAppServerTransport | undefined;
  try {
    transport = await OwnedAppServerTransport.create(owner, { command: path.join(directory, "missing"), configurationArgs: [], env: process.env, cwd: directory, tabId: "missing-test" });
    const createdTransport = transport;
    const client = new AppServerClient(owner, () => createdTransport);
    await expect(client.initialize()).rejects.toThrow(/exited|closed/);
    client.close();
  } finally {
    await transport?.terminate();
  }
  });
});

it("retains the original helper spawn error and its durable ownership directory", async () => {
  return withTestOwner(async owner => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-missing-python-"));
  directories.push(directory);
  const execution = await executionBinding(directory);

  const failure = await OwnedAppServerTransport.create(owner, {
    command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "missing-python",
    env: { ...process.env, PATH: "/cloudx-test-no-executables" }, prepareExecution: async () => execution,
  }).catch(error => error);

  expect(failure.message).toContain("Python 3.9 or newer");
  expect(failure.cause).toMatchObject({ code: "ENOENT", syscall: "spawn python3", path: "python3" });
  expect(await fs.readdir(execution.directory)).toEqual([]);
  });
});

it("records definitive no dispatch when cancellation arrives during the pre-spawn directory check", async () => {
  return withTestOwner(async owner => {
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
    await expect(OwnedAppServerTransport.create(owner, {
      command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "cancelled-before-spawn", env: process.env,
      prepareExecution: async () => execution, recordExecutionNotDispatched,
    }, controller.signal)).rejects.toBe(cancellation);
    expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith(execution.executionId);
    expect(await readdir(execution.directory)).toEqual([]);
  } finally { observe.mockRestore(); }
  });
});

it("records definitive no dispatch after Python emits a spawn error without a PID", async () => {
  return withTestOwner(async owner => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-rejected-spawn-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const recordExecutionNotDispatched = vi.fn(async () => undefined);

  await expect(OwnedAppServerTransport.create(owner, {
    command: "/unused/codex", configurationArgs: [], cwd: directory, tabId: "rejected-spawn",
    env: { ...process.env, PATH: "/cloudx-test-no-executables" }, prepareExecution: async () => execution, recordExecutionNotDispatched,
  })).rejects.toMatchObject({ cause: { code: "ENOENT" } });

  expect(recordExecutionNotDispatched).toHaveBeenCalledExactlyOnceWith(execution.executionId);
  expect(await fs.readdir(execution.directory)).toEqual([]);
  });
});

it("preserves the spawn failure and a failed no-dispatch proof write as separate causes", async () => {
  return withTestOwner(async owner => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-proof-write-"));
  directories.push(directory);
  const execution = await executionBinding(directory);
  const proofFailure = new Error("No-dispatch proof write failed.");

  const failure = await OwnedAppServerTransport.create(owner, {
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
    ${childOwnerScope()}
    const execution = ${JSON.stringify(execution)};
    let proofs = 0;
    const recordExecutionNotDispatched = async () => { proofs++; };
    await assert.rejects(OwnedAppServerTransport.create(owner, { command: '/unused/codex', configurationArgs: [], env: process.env,
      cwd: ${JSON.stringify(directory)}, tabId: 'uncertain', prepareExecution: async () => execution, recordExecutionNotDispatched }));
    await assert.rejects(preparationAgentCli({ tab: { id: 'uncertain' }, prepareExecution: async () => execution,
      recordExecutionNotDispatched })('/unused/codex', []));
    console.log(JSON.stringify({ proofs }));
      });
    await localSessions.dispose();
  `], { timeout: 5_000 });
  expect(withoutSqliteExperimentalWarning(stderr)).toBe("");
  expect(JSON.parse(stdout)).toEqual({ proofs: 0 });
});

it.each(["durable", "ephemeral"] as const)("preserves startup abort until the %s supervisor can confirm termination", async ownership => {
  return withTestOwner(async owner => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-app-server-startup-abort-"));
  directories.push(directory);
  const interpreter = await startupInterpreter(directory);
  const controller = new AbortController();
  const cancellation = new Error("App-server preparation was cancelled before supervisor readiness.");
  const execution = ownership === "durable" ? { ...await executionBinding(directory), owner: { workerId: "startup-worker", attemptId: "startup-attempt", tabId: "startup-owned" } } : undefined;
  let unexpected: OwnedAppServerTransport | undefined;
  const outcome = OwnedAppServerTransport.create(owner, {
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
  });
}, 15_000);

it.each(["setup-error", "emitted-error", "finish-error", "tampered-completion"])("preserves receipt watcher %s diagnostics and original cleanup evidence", async mode => {
  const evidence = await receiptObserverProbe(mode);

  expect(evidence.error).toContain("Terminal receipt observation failed");
  expect(evidence.hostContinued).toBe(true);
  expect(evidence.helpers).toHaveLength(1);
  expect(evidence.living).toEqual([]);
  expect(evidence.receiptDirectories).toEqual([]);
  expect(evidence.storeCleanupError).toBeUndefined();
  if (mode === "emitted-error" || mode === "finish-error") {
    expect(evidence.commandPids).toHaveLength(2);
    expect(evidence.error).toContain("descendant cleanup was confirmed");
    expect(evidence.operationOwnershipUnresolved).toBe(false);
    expect(evidence.ownerCleanupError).toBeUndefined();
    expect(evidence.completionReceipts.length).toBeGreaterThan(0);
    expect(evidence.completionReceipts.every(receipt => receipt.pid === evidence.helpers[0] && Number.isInteger(receipt.exitCode))).toBe(true);
  } else {
    expect(evidence.error).toContain("descendant ownership is unconfirmed");
    expect(evidence.operationOwnershipUnresolved).toBe(true);
    expect(evidence.ownerCleanupError).toContain("process ownership is unresolved");
    if (mode === "setup-error") {
      expect(evidence.commandPids).toEqual([]);
      expect(evidence.completionReceipts).toEqual([]);
    } else {
      expect(evidence.commandPids).toHaveLength(2);
      expect(evidence.completionReceipts.length).toBeGreaterThan(0);
      expect(evidence.completionReceipts.every(receipt => receipt.pid !== evidence.helpers[0])).toBe(true);
    }
  }
});

it("reconciles filename-less notifications and removes receipts after detached descendants are reaped", async () => {
  const evidence = await receiptObserverProbe("null-filename");

  expect(evidence.error).toBeUndefined();
  expect(evidence.hostContinued).toBe(true);
  expect(evidence.commandPids).toHaveLength(2);
  expect(evidence.living).toEqual([]);
  expect(evidence.receiptDirectories).toEqual([]);
  expect(evidence.nullNotifications).toBeGreaterThan(0);
  expect(evidence.ownerCleanupError).toBeUndefined();
  expect(evidence.storeCleanupError).toBeUndefined();
});

async function receiptObserverProbe(mode: string): Promise<{
  error?: string; hostContinued: boolean; helpers: number[]; commandPids: number[];
  living: number[]; receiptDirectories: string[]; nullNotifications: number;
  operationOwnershipUnresolved?: boolean; ownerCleanupError?: string; storeCleanupError?: string;
  completionReceipts: { pid: number; exitCode: number }[];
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
  const interpreter = mode === "setup-error" ? await startupInterpreter(directory) : undefined;
  const { stdout, stderr } = await execute(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import nativeFs from 'node:fs';
    import fs from 'node:fs/promises';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const mode = ${JSON.stringify(mode)};
    const directory = ${JSON.stringify(directory)};
    const pidFile = directory + '/command-pids.json';
    const helpers = [], receiptDirectories = [], completionReceipts = [];
    let error, operationOwnershipUnresolved, ownerCleanupError, storeCleanupError;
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
      if (['emitted-error', 'tampered-completion'].includes(mode) && String(file).endsWith('/ready.json') && !injected) {
        const deadline = Date.now() + 3000;
        while (!nativeFs.existsSync(pidFile)) {
          assert.ok(Date.now() < deadline, 'The owned writer did not start');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        injected = true;
        watcher.emit('error', Object.assign(new Error('Injected watcher event failure'), { code: 'EIO' }));
      }
      const contents = await readFile(file, ...args);
      if (String(file).endsWith('/complete.json')) {
        const receipt = JSON.parse(contents);
        if (mode === 'tampered-completion') receipt.pid++;
        completionReceipts.push(receipt);
        return JSON.stringify(receipt);
      }
      return contents;
    };
    syncBuiltinESMExports();
    const { OwnedAppServerTransport } = await import(${JSON.stringify(new URL("./OwnedAppServerTransport.ts", import.meta.url).href)});
    const { PluginSessionOwnershipError } = await import('@cloudx/plugin-api');
    const messages = error => [error.message, ...(error.errors ?? []).map(messages), ...(error.cause ? [messages(error.cause)] : [])].flat().join('; ');
    ${childOwnerScope()}
    try {
      const transport = await OwnedAppServerTransport.create(owner, { command: ${JSON.stringify(command)}, configurationArgs: [], env: { ...process.env, ...${JSON.stringify(interpreter ? { PATH: interpreter.env.PATH, CLOUDX_APP_SERVER_INTERPRETER_STARTED: interpreter.env.CLOUDX_APP_SERVER_INTERPRETER_STARTED, CLOUDX_APP_SERVER_INTERPRETER_RELEASE: interpreter.env.CLOUDX_APP_SERVER_INTERPRETER_RELEASE } : {})}, COMMAND_PIDS: pidFile }, cwd: directory, tabId: 'observer-failure' });
      assert.ok(['null-filename', 'finish-error'].includes(mode), 'Observer failure must reject preparation');
      const deadline = Date.now() + 3000;
      while (!nativeFs.existsSync(pidFile)) {
        assert.ok(Date.now() < deadline, 'The owned writer did not start');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      if (mode === 'finish-error') watcher.emit('error', Object.assign(new Error('Injected watcher finish failure'), { code: 'EIO' }));
      await transport.finish();
    } catch (caught) { error = messages(caught); operationOwnershipUnresolved = caught instanceof PluginSessionOwnershipError; }
      }).catch(caught => {
        assert.ok(caught instanceof PluginSessionOwnershipError, 'Unexpected non-ownership teardown failure');
        ownerCleanupError = messages(caught);
      });
    try { await localSessions.dispose(); } catch (caught) { storeCleanupError = messages(caught); }
    const commandPids = nativeFs.existsSync(pidFile) ? JSON.parse(await readFile(pidFile, 'utf8')) : [];
    const living = [...helpers, ...commandPids].filter(pid => nativeFs.existsSync('/proc/' + pid));
    console.log(JSON.stringify({ error, operationOwnershipUnresolved, ownerCleanupError, storeCleanupError, completionReceipts, hostContinued: true, helpers, commandPids, living, receiptDirectories: receiptDirectories.filter(target => nativeFs.existsSync(target)), nullNotifications }));
  `], { timeout: 12_000 });
  expect(withoutSqliteExperimentalWarning(stderr)).toBe("");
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

it.each([
  undefined,
  { signal: new AbortController().signal, assertActive() {} },
])(
  "local ownership: refuses missing or forged owners before preparation effects (%s)",
  async (owner) => {
    const access = vi.spyOn(fs, "access").mockResolvedValue(undefined);
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("An unowned helper must not start.");
    });
    syncBuiltinESMExports();
    try {
      await expect(
        OwnedAppServerTransport.create(owner as never, undefined as never),
      ).rejects.toThrow();
      expect(access).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      access.mockRestore();
      spawn.mockRestore();
      syncBuiltinESMExports();
    }
  },
);

function ownerFixture() {
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([os.tmpdir()]),
    new TabContextService(
      path.join(os.tmpdir(), "cloudx-local-app-server-context"),
    ),
  );
  const domain = new LifecycleDomainAdmission({
    domainId: "sessions",
    ownerInstanceId: randomUUID(),
    generation: "local-app-server",
  });
  sessions.setLifecycleAdmission(domain);
  return { sessions, domain };
}

async function withTestOwner<T>(
  operation: (owner: AppServerContext) => Promise<T>,
): Promise<T> {
  const { sessions } = ownerFixture();
  try {
    return await sessions.withAppServerContext(undefined, operation);
  } finally {
    await sessions.dispose();
  }
}

function childOwnerScope(): string {
  return `const { SessionStore } = await import(${JSON.stringify(new URL("../sessionStore.ts", import.meta.url).href)});
    const { PluginRegistry } = await import(${JSON.stringify(new URL("../pluginRegistry.ts", import.meta.url).href)});
    const { PathPolicy } = await import(${JSON.stringify(new URL("../pathPolicy.ts", import.meta.url).href)});
    const { TabContextService } = await import(${JSON.stringify(new URL("../context/TabContextService.ts", import.meta.url).href)});
    const localSessions = new SessionStore(new PluginRegistry(), new PathPolicy([process.cwd()]), new TabContextService(process.cwd() + '/unused-context'));
    await localSessions.withAppServerContext(undefined, async owner => {`;
}

function originalReceiptFixture() {
  const native = Object.assign(new EventEmitter(), {
    pid: 91_000_001,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const execution: TerminalExecutionBinding = {
    executionId: "local-execution",
    directory: "/original/receipt-directory",
    bootId: "original-boot",
    pidNamespace: "original-namespace",
    owner: {
      workerId: "original-worker",
      attemptId: "original-attempt",
      tabId: "original-tab",
    },
  };
  const receipt = {
    ...execution,
    pid: native.pid,
    started: "1234",
    exitCode: 0,
  };
  const access = vi.spyOn(fs, "access").mockResolvedValue(undefined);
  const readdir = vi.spyOn(fs, "readdir").mockResolvedValue([]);
  const remove = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
  const read = vi.spyOn(fs, "readFile").mockImplementation(async (file) => {
    if (
      [
        `${execution.directory}/ready.json`,
        `${execution.directory}/complete.json`,
      ].includes(String(file))
    )
      return JSON.stringify(receipt);
    throw Object.assign(new Error("No original receipt."), { code: "ENOENT" });
  });
  vi.spyOn(nativeFs, "readFileSync").mockImplementation((file) => {
    if (file === `/proc/${native.pid}/stat`)
      return `${native.pid} (synthetic) ${"0 ".repeat(19)}1234`;
    throw Object.assign(new Error("No original process."), { code: "ENOENT" });
  });
  const spawn = vi
    .spyOn(childProcess, "spawn")
    .mockReturnValue(native as never);
  syncBuiltinESMExports();
  const prepareExecution = vi.fn(async () => execution);
  const recordExecutionNotDispatched = vi.fn(async () => undefined);
  const launch = {
    command: "/original/codex",
    configurationArgs: ["--original-configuration"],
    env: { ORIGINAL: "launch" },
    cwd: "/original/workspace",
    tabId: "original-tab",
    prepareExecution,
    recordExecutionNotDispatched,
  };
  return {
    native,
    execution,
    access,
    readdir,
    remove,
    read,
    spawn,
    launch,
    prepareExecution,
    recordExecutionNotDispatched,
  };
}

it("local ownership: refuses an expired child and another active child's owner before preparation", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  try {
    const expired = await f.sessions.withAppServerContext(
      undefined,
      async (owner) => owner,
    );
    await expect(
      OwnedAppServerTransport.create(expired, effects.launch),
    ).rejects.toThrow("App-server child admission has ended");
    await f.sessions.withAppServerContext(undefined, async (outer) => {
      await f.sessions.withAppServerContext(undefined, async () => {
        await expect(
          OwnedAppServerTransport.create(outer, effects.launch),
        ).rejects.toThrow("original active SessionStore child");
      });
    });
    expect(effects.access).not.toHaveBeenCalled();
    expect(effects.prepareExecution).not.toHaveBeenCalled();
    expect(effects.spawn).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: closed admission starts no preparation", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  f.domain.close();
  try {
    await expect(
      f.sessions.withAppServerContext(undefined, (owner) =>
        OwnedAppServerTransport.create(owner, effects.launch),
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(effects.access).not.toHaveBeenCalled();
    expect(effects.prepareExecution).not.toHaveBeenCalled();
    expect(effects.spawn).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: preserves cancellation during helper access before preparation", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture(),
    caller = new AbortController();
  const entered = localDeferred(),
    accessed = localDeferred();
  const reason = new Error("Cancel original helper access.");
  effects.access.mockImplementation(async () => {
    entered.resolve();
    await accessed.promise;
  });
  const creating = f.sessions.withAppServerContext(undefined, (owner) =>
    OwnedAppServerTransport.create(owner, effects.launch, caller.signal),
  );
  await entered.promise;
  caller.abort(reason);
  accessed.resolve();
  try {
    await expect(creating).rejects.toBe(reason);
    expect(effects.prepareExecution).not.toHaveBeenCalled();
    expect(effects.spawn).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: saves original no-dispatch proof after preparation cancellation and closure", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture(),
    caller = new AbortController();
  const entered = localDeferred(),
    prepared = localDeferred<TerminalExecutionBinding>();
  const reason = new Error("Cancel the accepted original preparation.");
  effects.prepareExecution.mockImplementation(async () => {
    entered.resolve();
    return prepared.promise;
  });
  effects.recordExecutionNotDispatched.mockImplementation(async () => {
    expect(f.domain.snapshot()).toMatchObject({
      admission: "closed",
      pending: 1,
    });
  });
  const creating = f.sessions.withAppServerContext(caller.signal, (owner) =>
    OwnedAppServerTransport.create(owner, effects.launch),
  );
  await entered.promise;
  caller.abort(reason);
  f.domain.close();
  prepared.resolve(effects.execution);
  try {
    await expect(creating).rejects.toBe(reason);
    expect(
      effects.recordExecutionNotDispatched,
    ).toHaveBeenCalledExactlyOnceWith(effects.execution.executionId);
    expect(effects.readdir).not.toHaveBeenCalled();
    expect(effects.spawn).not.toHaveBeenCalled();
    expect(effects.remove).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: binds actual client writes to the same original owner and prepared tuple", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  effects.native.stdin.on("data", (chunk) => {
    const message = JSON.parse(String(chunk));
    if (message.id)
      effects.native.stdout.write(
        JSON.stringify({ id: message.id, result: { original: true } }) + "\n",
      );
  });
  try {
    await f.sessions.withAppServerContext(undefined, async (owner) => {
      const transport = await OwnedAppServerTransport.create(
        owner,
        effects.launch,
      );
      const client = new AppServerClient(owner, () => transport);
      await expect(
        client.readVoiceContext("/original/workspace"),
      ).resolves.toMatchObject({ threads: { original: true } });
      expect(effects.spawn).toHaveBeenCalledOnce();
      const [command, args, options] = effects.spawn.mock.calls[0]!;
      expect(command).toBe("python3");
      expect(JSON.parse((args as string[])[5]!)).toEqual(effects.execution);
      expect((args as string[]).slice(6)).toEqual([
        effects.launch.command,
        ...effects.launch.configurationArgs,
        "app-server",
        "--listen",
        "stdio://",
      ]);
      expect(options).toMatchObject({
        cwd: effects.launch.cwd,
        env: effects.launch.env,
      });
      const write = vi.spyOn(effects.native.stdin, "write");
      await f.sessions.withAppServerContext(undefined, async () => {
        expect(() => transport.send({ method: "foreign-request" })).toThrow(
          "original active SessionStore child",
        );
      });
      expect(write).not.toHaveBeenCalled();
      const disposing = client.dispose();
      effects.native.emit("close", 0);
      await disposing;
    });
  } finally {
    await f.sessions.dispose();
  }
});

it.each(["finish", "terminate", "dispose"] as const)(
  "local ownership: %s waits for the original receipt after admission closes",
  async (cleanup) => {
    const f = ownerFixture(),
      effects = originalReceiptFixture(),
      entered = localDeferred(),
      closed = localDeferred();
    try {
      const operation = f.sessions.withAppServerContext(
        undefined,
        async (owner) => {
          const transport = await OwnedAppServerTransport.create(
            owner,
            effects.launch,
          );
          entered.resolve();
          await closed.promise;
          let settled = false;
          const closing = transport[cleanup]().then(() => {
            settled = true;
          });
          await Promise.resolve();
          expect(settled).toBe(false);
          expect(f.domain.snapshot()).toMatchObject({
            admission: "closed",
            pending: 1,
          });
          if (cleanup !== "finish")
            expect(effects.native.kill).toHaveBeenCalled();
          effects.native.emit("close", 0);
          await closing;
          expect(effects.read).toHaveBeenCalledWith(
            `${effects.execution.directory}/complete.json`,
            "utf8",
          );
          expect(effects.recordExecutionNotDispatched).not.toHaveBeenCalled();
          expect(effects.remove).not.toHaveBeenCalled();
        },
      );
      await entered.promise;
      f.domain.close();
      closed.resolve();
      await operation;
      expect(f.domain.snapshot().pending).toBe(0);
    } finally {
      await f.sessions.dispose();
    }
  },
);

it("local ownership: a finish timeout never settles original ownership", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  try {
    await f.sessions.withAppServerContext(undefined, async (owner) => {
      const transport = await OwnedAppServerTransport.create(
        owner,
        effects.launch,
      );
      vi.useFakeTimers();
      const finishing = expect(transport.finish()).rejects.toThrow(
        "writer did not close",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await finishing;
      expect(
        effects.read.mock.calls.filter(([file]) =>
          String(file).endsWith("/complete.json"),
        ),
      ).toEqual([]);
      let settled = false;
      const terminating = transport.terminate().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(effects.recordExecutionNotDispatched).not.toHaveBeenCalled();
      effects.native.emit("close", 0);
      await terminating;
      vi.useRealTimers();
    });
  } finally {
    vi.useRealTimers();
    await f.sessions.dispose();
  }
});

function localDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("local ownership: reserves one original transport before asynchronous preparation", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture(),
    entered = localDeferred(),
    accessed = localDeferred();
  effects.access.mockImplementation(async () => {
    entered.resolve();
    await accessed.promise;
  });
  try {
    await f.sessions.withAppServerContext(undefined, async (owner) => {
      const creating = OwnedAppServerTransport.create(owner, effects.launch);
      await entered.promise;
      await expect(
        OwnedAppServerTransport.create(owner, effects.launch),
      ).rejects.toThrow("one original transport");
      expect(effects.access).toHaveBeenCalledOnce();
      expect(effects.prepareExecution).not.toHaveBeenCalled();
      accessed.resolve();
      const transport = await creating;
      const disposing = transport.dispose();
      effects.native.emit("close", 0);
      await disposing;
    });
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: failed helper access releases its original creation wait", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  const reason = new Error("Original bundled helper is unavailable.");
  effects.access.mockRejectedValue(reason);
  try {
    await expect(
      f.sessions.withAppServerContext(undefined, (owner) =>
        OwnedAppServerTransport.create(owner, effects.launch),
      ),
    ).rejects.toBe(reason);
    expect(f.domain.snapshot().pending).toBe(0);
    expect(effects.prepareExecution).not.toHaveBeenCalled();
    expect(effects.spawn).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});

it.each(["missing", "tampered", "diagnostic-lookalike"])("local ownership: refuses %s completion evidence without retrying cleanup", async evidence => {
  const fixture = ownerFixture();
  const effects = originalReceiptFixture();
  const read = effects.read.getMockImplementation()!;
  effects.read.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith("/complete.json")) {
      if (evidence === "missing") throw Object.assign(new Error("Missing original receipt"), { code: "ENOENT" });
      if (evidence === "diagnostic-lookalike") throw new Error("Terminal receipt observation failed; descendant cleanup was confirmed.");
      return JSON.stringify({ ...JSON.parse(String(await read(...args))), pid: effects.native.pid + 1 });
    }
    return read(...args);
  });
  const operation = fixture.sessions.withAppServerContext(undefined, async owner => {
    const transport = await OwnedAppServerTransport.create(owner, effects.launch);
    const stopping = transport.terminate();
    effects.native.emit("close", 0);
    await expect(stopping).rejects.toBeInstanceOf(PluginSessionOwnershipError);
    await expect(transport.finish()).rejects.toBeInstanceOf(PluginSessionOwnershipError);
    const reads = effects.read.mock.calls.length;
    expect(transport.terminate()).toBe(stopping);
    await expect(transport.dispose()).rejects.toBeInstanceOf(PluginSessionOwnershipError);
    expect(effects.read).toHaveBeenCalledTimes(reads);
    expect(effects.remove).not.toHaveBeenCalled();
  });
  await expect(operation).rejects.toBeInstanceOf(PluginSessionOwnershipError);
  await fixture.sessions.dispose();
});

it("local ownership: retains the first original cleanup failure without retrying receipt reads", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture();
  const read = effects.read.getMockImplementation()!;
  const receiptFailure = new Error(
    "Original descendant receipt is unreadable.",
  );
  effects.read.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith("/complete.json")) throw receiptFailure;
    return read(...args);
  });
  try {
    const operation = f.sessions.withAppServerContext(
      undefined,
      async (owner) => {
        const transport = await OwnedAppServerTransport.create(
          owner,
          effects.launch,
        );
        const first = transport.terminate();
        effects.native.emit("close", 0);
        await expect(first).rejects.toMatchObject({ cause: receiptFailure });
        const reads = effects.read.mock.calls.length;
        const kills = effects.native.kill.mock.calls.length;
        expect(transport.terminate()).toBe(first);
        await expect(transport.dispose()).rejects.toMatchObject({
          cause: receiptFailure,
        });
        expect(effects.read).toHaveBeenCalledTimes(reads);
        expect(effects.native.kill).toHaveBeenCalledTimes(kills);
        expect(effects.remove).not.toHaveBeenCalled();
        expect(effects.recordExecutionNotDispatched).not.toHaveBeenCalled();
      },
    );
    await expect(operation).rejects.toMatchObject({ cause: receiptFailure });
  } finally {
    await f.sessions.dispose();
  }
});

it("local ownership: startup cancellation and failed original cleanup never trigger a second cleanup", async () => {
  const f = ownerFixture(),
    effects = originalReceiptFixture(),
    caller = new AbortController();
  const read = effects.read.getMockImplementation()!;
  const entered = localDeferred(),
    ready = localDeferred();
  const cancellation = new Error("Original app-server startup was cancelled.");
  const receiptFailure = new Error(
    "Original startup descendant receipt is unreadable.",
  );
  effects.read.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith("/ready.json")) {
      entered.resolve();
      await ready.promise;
    }
    if (String(args[0]).endsWith("/complete.json")) throw receiptFailure;
    return read(...args);
  });
  effects.native.kill.mockImplementation(() => {
    effects.native.emit("close", 0);
    return true;
  });
  const creating = f.sessions.withAppServerContext(caller.signal, (owner) =>
    OwnedAppServerTransport.create(owner, effects.launch),
  );
  await entered.promise;
  caller.abort(cancellation);
  ready.resolve();
  try {
    await expect(creating).rejects.toMatchObject({
      launchError: cancellation,
      cleanupError: { cause: receiptFailure },
    });
    expect(effects.native.kill).toHaveBeenCalledOnce();
    expect(
      effects.read.mock.calls.filter(([file]) =>
        String(file).endsWith("/complete.json"),
      ),
    ).toHaveLength(1);
    expect(effects.recordExecutionNotDispatched).not.toHaveBeenCalled();
    expect(effects.remove).not.toHaveBeenCalled();
  } finally {
    await f.sessions.dispose();
  }
});
