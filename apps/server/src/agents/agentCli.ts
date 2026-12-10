import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, type CreatePluginSessionInput, type TerminalExecutionBinding } from "@cloudx/plugin-api";

import { TerminalSupervisor } from "../terminal/TerminalSupervisor.js";

import type { AgentProviderId, AgentProviderStatus } from "@cloudx/shared";
import { agentProviderLabel } from "@cloudx/shared";

import { buildToolEnv, resolveAssistantCommand, resolveClaudeCommand, type EnforcedEnv } from "../terminal/ShellLaunch.js";
import { CLAUDE_ACCOUNT_CREDENTIAL_KEYS, CLAUDE_ACCOUNT_ENV_KEYS, resolveClaudeAccountPolicy } from "./claude/claudeAccountPolicy.js";

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const CLOSE_JOIN_TIMEOUT_MS = 1000;

export interface AgentCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class AgentCliError extends Error {
  constructor(readonly reason: "timeout" | "cancelled" | "output-limit" | "spawn", message: string) { super(message); }
}

export interface AgentCliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdin?: string;
  /** Keep input open until the bounded stdout contains the required reply. */
  closeStdinWhen?: (stdout: string) => boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  joinClose?: true;
}

export type AgentCliRunner = (command: string, args: string[], options?: AgentCliOptions) => Promise<AgentCliResult>;

export interface SupervisedAgentCliRuntime {
  command: string;
  args: readonly ["-I", "-S", "-B"];
}

const confirmedCliFailures = new WeakMap<Error, TerminalExecutionBinding>();

export function isConfirmedAgentCliFailure(error: unknown, execution: TerminalExecutionBinding): boolean {
  return error instanceof Error && confirmedCliFailures.get(error) === execution;
}

/** Forge preparation commands receive their own durable process-tree owner. */
export function preparationAgentCli(input: Pick<CreatePluginSessionInput, "prepareExecution" | "recordExecutionNotDispatched" | "tab">): AgentCliRunner {
  const prepare = input.prepareExecution;
  return prepare ? async (command, args, options = {}) => {
    options.signal?.throwIfAborted();
    const helper = fileURLToPath(new URL("../../helpers/terminal-supervisor.py", import.meta.url));
    await fs.access(helper);
    const execution = await prepare(input.tab.id);
    return runSupervisedAgentCli(command, args, options, helper, execution, input.recordExecutionNotDispatched
      ? () => input.recordExecutionNotDispatched!(input.tab.id, execution.executionId) : undefined);
  } : runAgentCli;
}

export async function runSupervisedAgentCli(command: string, args: string[], options: AgentCliOptions, helper: string, execution: TerminalExecutionBinding, recordNotDispatched?: () => Promise<void>, runtime?: SupervisedAgentCliRuntime): Promise<AgentCliResult> {
  let supervisor: TerminalSupervisor | undefined;
  let readiness: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failure: Error | undefined;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const bytes = { stdout: 0, stderr: 0 };
  const maxOutput = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  let interrupt!: (error: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => { interrupt = reject; });
  const stop = (error: Error) => { failure ??= error; interrupt(error); };
  const abort = () => stop(new AgentCliError("cancelled", "The provider command was cancelled."));
  let notDispatched = true;
  try {
    options.signal?.throwIfAborted();
    if (runtime && (!path.isAbsolute(runtime.command) || !path.isAbsolute(helper) || runtime.args.join(" ") !== "-I -S -B" ||
      !options.env || Object.keys(options.env).some(key => /^(?:LD_|DYLD_|PYTHON|MALLOC_|NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$|GCONV_PATH$|GLIBC_TUNABLES$|LOCPATH$)/u.test(key))))
      throw new PluginSessionOwnershipError("Managed supervision requires the exact absolute Python/helper invocation and an isolated loader/import environment.");
    notDispatched = false;
    const child = spawn(runtime ? runtime.command : "python3", [...(runtime ? runtime.args : ["-I", "-S"]), helper, execution.directory, String(process.pid), JSON.stringify(execution), command, ...args], {
      cwd: options.cwd, env: runtime ? options.env : buildToolEnv(options.env ?? process.env), stdio: ["pipe", "pipe", "pipe"]
    });
    child.on("error", error => { failure ??= error; });
    if (!child.pid) {
      await new Promise<void>(resolve => child.once("close", () => resolve()));
      notDispatched = failure !== undefined;
      throw failure ?? new Error("Provider command supervision requires Python 3.9 or newer on PATH.");
    }
    supervisor = new TerminalSupervisor({
      pid: child.pid, kill: signal => { child.kill(signal as NodeJS.Signals); },
      onExit: listener => {
        const exit = (code: number | null) => listener({ exitCode: code ?? 125 });
        child.once("close", exit);
        return { dispose: () => child.off("close", exit) };
      }
    }, execution.directory, execution);
    const collect = (stream: "stdout" | "stderr", chunks: Buffer[]) => (chunk: Buffer) => {
      if (bytes[stream] + chunk.length > maxOutput) {
        if (stream === "stdout") stop(new AgentCliError("output-limit", `Provider command produced more than ${maxOutput} bytes of output.`));
        return;
      }
      bytes[stream] += chunk.length;
      chunks.push(chunk);
      if (stream === "stdout" && options.closeStdinWhen && !child.stdin.writableEnded) {
        try { if (options.closeStdinWhen(Buffer.concat(stdout).toString("utf8"))) child.stdin.end(); }
        catch (error) { stop(error instanceof Error ? error : new Error("Provider output inspection failed.")); }
      }
    };
    child.stdout.on("data", collect("stdout", stdout));
    child.stderr.on("data", collect("stderr", stderr));
    child.stdin.on("error", () => undefined);
    if (options.closeStdinWhen) child.stdin.write(options.stdin ?? "");
    else child.stdin.end(options.stdin ?? "");
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    timer = setTimeout(() => stop(new AgentCliError("timeout", `Provider command did not finish within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} seconds.`)), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    readiness = supervisor.ready();
    await Promise.race([readiness, interrupted]);
    const result = await Promise.race([supervisor.completion, interrupted]);
    if (result.error) throw new PluginSessionOwnershipError("Provider preparation did not confirm descendant termination. Local resources were preserved.", { cause: result.error });
    if (failure) throw failure;
    return { code: result.event.signal ? null : result.event.exitCode, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
  } catch (error) {
    if (supervisor) {
      try {
        // Python must install its shutdown handlers before cancellation sends a signal.
        // A failed startup still requires the normal termination proof.
        await readiness?.catch(() => undefined);
        await supervisor.terminate();
      } catch (cleanupError) {
        throw new PluginSessionLaunchCleanupError(error, cleanupError, "Provider preparation failed and process ownership is unresolved. Local resources were preserved.");
      }
      if (error instanceof Error) confirmedCliFailures.set(error, execution);
    } else if (notDispatched && recordNotDispatched) {
      try { await recordNotDispatched(); } catch (cleanupError) {
        throw new PluginSessionLaunchCleanupError(error, cleanupError, "Provider preparation was not dispatched, but its durable ownership proof could not be saved.");
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function agentCommand(providerId: AgentProviderId, env: NodeJS.ProcessEnv = process.env): string {
  return providerId === "claude" ? resolveClaudeCommand(env) : resolveAssistantCommand(env);
}

// Runs a provider CLI without a shell. Output is capped and the process is
// killed on timeout or abort, so a hung CLI cannot hold a request open.
export function runAgentCli(command: string, args: string[], options: AgentCliOptions = {}): Promise<AgentCliResult> {
  const maxOutput = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.joinClose ? options.signal.reason : new AgentCliError("cancelled", "The provider command was cancelled."));
      return;
    }
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: buildToolEnv(options.env ?? process.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let closed = false;
    let leaderExited = false;
    let terminationRequested = false;
    let failure: { error: unknown } | undefined;
    let cleanupFailure: { error: unknown } | undefined;
    let closeDeadline: NodeJS.Timeout | undefined;
    const kill = () => {
      if (options.joinClose) {
        if (terminationRequested || leaderExited || closed || child.exitCode != null || child.signalCode != null) return;
        terminationRequested = true;
        try {
          if (!child.pid) throw new PluginSessionOwnershipError("The original provider child identity is unavailable for termination.");
          process.kill(-child.pid, "SIGKILL");
        } catch (error) { cleanupFailure = { error }; }
        return;
      }
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const settle = (error: unknown, code: number | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeDeadline);
      options.signal?.removeEventListener("abort", onAbort);
      if (failure && cleanupFailure) reject(new PluginSessionLaunchCleanupError(failure.error, cleanupFailure.error, "Original provider command and child cleanup failed."));
      else if (failure) reject(failure.error);
      else if (error) reject(error);
      else resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    };
    const finish = (error: unknown, code: number | null = null) => {
      if (settled) return;
      if (!options.joinClose || closed) { settle(error, code); return; }
      if (error !== undefined) failure ??= { error };
      if (failure && closeDeadline === undefined) closeDeadline = setTimeout(() => {
        const unjoined = new PluginSessionOwnershipError("Original provider child close was not observed within the cleanup deadline. Resources remain held.");
        if (cleanupFailure) failure = { error: new PluginSessionLaunchCleanupError(failure!.error, cleanupFailure.error, "Original provider command and child cleanup failed.") };
        cleanupFailure = { error: unjoined };
        settle(undefined);
      }, CLOSE_JOIN_TIMEOUT_MS);
    };
    const onAbort = () => { kill(); finish(options.joinClose ? options.signal!.reason : new AgentCliError("cancelled", "The provider command was cancelled.")); };
    const timer = setTimeout(() => { kill(); finish(new AgentCliError("timeout", `${command} did not finish within ${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} seconds.`)); },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.length > maxOutput) { kill(); finish(new AgentCliError("output-limit", `${command} produced more than ${maxOutput} bytes of output.`)); return; }
      stdoutBytes += chunk.length;
      stdout.push(chunk);
      if (options.closeStdinWhen && !child.stdin.writableEnded) {
        try { if (options.closeStdinWhen(Buffer.concat(stdout).toString("utf8"))) child.stdin.end(); }
        catch (error) {
          if (options.joinClose) failure ??= { error };
          kill();
          finish(error instanceof Error ? error : new Error("Provider output inspection failed."));
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes + chunk.length > maxOutput) return;
      stderrBytes += chunk.length;
      stderr.push(chunk);
    });
    child.on("error", (error) => {
      if (options.joinClose && failure && error !== failure.error) {
        if (cleanupFailure)
          failure = { error: new PluginSessionLaunchCleanupError(failure.error, cleanupFailure.error, "Original provider command and child cleanup failed.") };
        cleanupFailure = { error };
      }
      finish(options.joinClose ? error : new AgentCliError("spawn", (error as NodeJS.ErrnoException).code === "ENOENT" ? `${command} is not installed or not on PATH.` : error.message));
    });
    child.on("close", (code) => { closed = true; finish(undefined, code); });
    if (options.joinClose) child.on("exit", () => { leaderExited = true; });
    child.stdin.on("error", (error) => {
      if (options.joinClose) { kill(); finish(error); }
    });
    if (options.joinClose && options.signal?.aborted) onAbort();
    if (options.joinClose && (terminationRequested || failure)) child.stdin.end();
    else if (options.closeStdinWhen) {
      if (options.stdin) child.stdin.write(options.stdin);
    } else if (options.stdin) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

export async function readAgentProviderStatus(providerId: AgentProviderId, env: NodeJS.ProcessEnv = process.env, run: AgentCliRunner = runAgentCli): Promise<AgentProviderStatus> {
  const command = agentCommand(providerId, env);
  const status: AgentProviderStatus = { providerId, label: agentProviderLabel(providerId), installed: false, command };
  try {
    const result = await run(command, ["--version"], { env, timeoutMs: 5_000 });
    if (result.code !== 0) return status;
    const version = result.stdout.trim().split(/\r?\n/u)[0]?.slice(0, 120);
    return { ...status, installed: true, ...(version ? { version } : {}) };
  } catch (error) {
    if (run !== runAgentCli || error instanceof PluginSessionOwnershipError) throw error;
    return status;
  }
}

// Inherited credentials, and markers a parent Claude Code session sets for its
// own children. A CloudX server started from inside Claude Code would
// otherwise launch tabs that act as child sessions and skip their transcripts.
const CLAUDE_INHERITED_ENV = [
  ...CLAUDE_ACCOUNT_CREDENTIAL_KEYS, "CODEX_HOME",
  "CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN"
];

// Environment for a Claude launch. Credentials come only from the selected account.
export function claudeLaunchEnv(baseEnv: NodeJS.ProcessEnv, configDir: string, accountEnv: Record<string, string>): NodeJS.ProcessEnv {
  return claudeAccountLaunch(baseEnv, configDir, accountEnv).env;
}

// The same selection, re-applied after a login shell's profile has run.
export function claudeEnforcedEnv(configDir: string, accountEnv: Record<string, string>, baseEnv: NodeJS.ProcessEnv = process.env): EnforcedEnv {
  return claudeAccountLaunch(baseEnv, configDir, accountEnv).enforced;
}

export function claudeAccountLaunch(baseEnv: NodeJS.ProcessEnv, configDir: string, accountEnv: Record<string, string>) {
  const policy = resolveClaudeAccountPolicy(baseEnv, configDir, accountEnv);
  const unset = [...new Set([...CLAUDE_INHERITED_ENV, ...CLAUDE_ACCOUNT_ENV_KEYS])];
  const env = { ...baseEnv };
  for (const key of unset) delete env[key];
  Object.assign(env, policy.env);
  return { env, policy, enforced: { set: policy.env, unset } };
}
