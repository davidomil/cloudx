import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

import { isRecord, type ClaudeLaunchMode } from "@cloudx/shared";
import { PluginSessionLaunchCleanupError } from "@cloudx/plugin-api";

import type { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { agentCommand, runAgentCli } from "./agentCli.js";
import { isClaudeModel } from "./claude/ClaudeLaunch.js";
import { prepareClaudeExecutionLaunch } from "./claude/ClaudeExecutionLaunch.js";
import type { PlannerRequest, PreparedPlannerExecution } from "./PlannerExecution.js";

const CLAUDE_EXEC_TIMEOUT_MS = 120_000;
const CLAUDE_EXEC_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface AgentExecOptions {
  claudeLaunchMode?: ClaudeLaunchMode;
  schemaPath?: string;
  timeoutMs?: number;
  imagePaths?: string[];
  signal?: AbortSignal;
  taskLabel?: string;
  outputPrefix?: string;
  maxOutputBytes?: number;
  plannerRequest?: PlannerRequest;
  preparedPlanner?: PreparedPlannerExecution;
  schemaContent?: string;
}

// Runs one structured, read-only request and returns the final message text.
export type AgentExecFn = (model: string, prompt: string, options?: AgentExecOptions) => Promise<string>;

// Voice uses an original explicitly selected service allocation. Other callers
// retain their existing contract until their own execution owners are adopted.
export function createAgentExec(accounts: AgentAccountStore | undefined, codexExec: AgentExecFn, env: NodeJS.ProcessEnv = process.env, admission?: LifecycleDomainAdmission): AgentExecFn {
  return (model, prompt, options = {}) => {
    options = { ...options };
    if (options.preparedPlanner)
      return Promise.reject(new Error("Prepared voice execution can only be supplied by the original account admission."));
    const execute = async () => {
      const run = (accepted: AgentExecOptions) => isClaudeModel(model)
        ? runClaudeExec(accounts, model, prompt, accepted, env)
        : codexExec(model, prompt, accepted);
      if (!options.plannerRequest) return run(options);
      if (!accounts || !options.schemaPath)
        throw new Error("Voice execution requires its original account owner and immutable output schema.");
      const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
      const schema = await fs.readFile(options.schemaPath, "utf8");
      return accounts.runPlannerExecution(options.plannerRequest, {
        kind: "voice-plan", model, promptDigest: digest(prompt), schemaDigest: digest(schema),
      }, prepared => run({ ...options, schemaContent: schema, preparedPlanner: prepared, signal: prepared.signal }));
    };
    return admission ? admission.run(execute) : execute();
  };
}

async function runClaudeExec(
  accounts: AgentAccountStore | undefined,
  model: string,
  prompt: string,
  options: AgentExecOptions,
  baseEnv: NodeJS.ProcessEnv = process.env
): Promise<string> {
  if (!accounts) throw new Error("Claude requests need the agent account store.");
  if (options.preparedPlanner) {
    if (options.imagePaths?.length || options.claudeLaunchMode)
      throw new Error("The reserved voice-plan operation does not authorize extra image or launch-mode inputs.");
    if (typeof options.schemaContent !== "string") throw new Error("The original reserved planner schema is required.");
    AgentAccountStore.assertPreparedPlannerExecution(options.preparedPlanner, { model, prompt, schema: options.schemaContent });
  }
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), options.outputPrefix ?? "cloudx-claude-exec-"));
  let launch: Awaited<ReturnType<typeof prepareClaudeExecutionLaunch>> | undefined;
  let failure: { error: unknown } | undefined;
  try {
    launch = await prepareClaudeExecutionLaunch(accounts, { cwd: workDir, claudeLaunchMode: options.claudeLaunchMode, baseEnv, signal: options.signal, preparedPlanner: options.preparedPlanner });
    const { env, args: policyArgs } = launch;
    const imagePaths = options.imagePaths ?? [];
    const args = [
      ...policyArgs, "-p", "--output-format", "json", "--no-session-persistence",
      "--model", model,
      "--strict-mcp-config",
      // Images are read with the Read tool; nothing else is allowed.
      "--tools", imagePaths.length ? "Read" : "",
      "--permission-mode", "dontAsk",
      ...imagePaths.flatMap(imagePath => ["--add-dir", path.dirname(imagePath)])
    ];
    if (options.schemaPath) args.push("--json-schema", options.preparedPlanner ? options.schemaContent! : await fs.readFile(options.schemaPath, "utf8"));
    const stdin = imagePaths.length
      ? `${prompt}\n\nImages to inspect with the Read tool:\n${imagePaths.map(imagePath => `- ${imagePath}`).join("\n")}\n`
      : prompt;
    options.preparedPlanner?.assertCurrent();
    const result = await runAgentCli(options.preparedPlanner?.command ?? agentCommand("claude", env), args, {
      env, cwd: workDir, stdin, signal: options.signal,
      timeoutMs: options.timeoutMs ?? CLAUDE_EXEC_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes ?? CLAUDE_EXEC_MAX_OUTPUT_BYTES
    });
    return readClaudeExecResult(result.stdout, result.code, options.taskLabel ?? "Claude request");
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    try { await launch?.dispose(); } catch (error) { cleanupErrors.push(error); }
    try { await fs.rm(workDir, { recursive: true, force: true }); } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) {
      const cleanup = cleanupErrors.length === 1 ? cleanupErrors[0] : new AggregateError(cleanupErrors, "Claude execution cleanup failed.");
      throw failure ? new PluginSessionLaunchCleanupError(failure.error, cleanup, "Original Claude execution and cleanup remain unresolved.") : cleanup;
    }
  }
}

export function readClaudeExecResult(stdout: string, code: number | null, taskLabel: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); }
  catch { throw new Error(`The ${taskLabel} did not return Claude Code JSON output${code === 0 ? "" : ` (exit ${code})`}.`); }
  if (!isRecord(parsed)) throw new Error(`The ${taskLabel} returned an unexpected Claude Code result.`);
  if (parsed.is_error === true || code !== 0) {
    const detail = typeof parsed.result === "string" ? parsed.result.slice(0, 300) : String(parsed.subtype ?? "error");
    throw new Error(`The ${taskLabel} failed in Claude Code: ${detail}`);
  }
  if (parsed.structured_output !== undefined) return JSON.stringify(parsed.structured_output);
  if (typeof parsed.result === "string") return parsed.result;
  throw new Error(`The ${taskLabel} returned no Claude Code result.`);
}
