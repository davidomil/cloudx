import { isRecord } from "@cloudx/shared";

import { AgentCliError, runAgentCli, type AgentCliOptions, type AgentCliResult } from "../agentCli.js";
import { claudeInspectionRequests, ClaudeNativeSettingsDiagnostic, type ClaudeInspectionRequest, type ClaudeInspectionFailure } from "./ClaudeNativeSettingsDiagnostic.js";
import { assertClaudeAccountPolicyVersion, type ClaudeAccountPolicy } from "./claudeAccountPolicy.js";

type Runner = (command: string, args: string[], options: AgentCliOptions) => Promise<AgentCliResult>;
export interface ClaudeNativeInspectionInput {
  command: string;
  settingsPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  configurationArgs?: string[];
  signal?: AbortSignal;
  diagnosticsDirectory?: string;
}

export interface ClaudeNativeSettings {
  version: string;
  account: Record<string, unknown>;
  effective: Record<string, unknown>;
  sources: Array<{ source: string; settings: Record<string, unknown> }>;
  hooks: Record<string, unknown>;
}

/** Isolated native fixtures only: print-mode startup executes configured SessionStart hooks.
 * The result contains private settings and must never be persisted or returned to a browser.
 */
export async function inspectClaudeNativeSettings(input: ClaudeNativeInspectionInput, run: Runner = runAgentCli): Promise<ClaudeNativeSettings> {
  const diagnostic = new ClaudeNativeSettingsDiagnostic();
  const fail = (reason: ClaudeInspectionFailure, request?: ClaudeInspectionRequest) =>
    diagnostic.fail(reason, input.diagnosticsDirectory, request);
  const maxOutputBytes = 2 * 1024 * 1024;
  let result: AgentCliResult;
  try {
    result = await run(input.command, ["--settings", input.settingsPath, ...(input.configurationArgs ?? []),
      "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"], {
      env: input.env, cwd: input.cwd, signal: input.signal, timeoutMs: 30_000, maxOutputBytes,
      closeStdinWhen: claudeInspectionReplied,
      stdin: claudeInspectionRequests.map(subtype => JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } })).join("\n") + "\n"
    });
  } catch (error) {
    return fail(error instanceof AgentCliError ? error.reason : input.signal?.aborted ? "cancelled" : "execution");
  }
  diagnostic.processCompleted = true;
  diagnostic.exitCode = result.code;
  diagnostic.stdoutBytes = Math.min(Buffer.byteLength(result.stdout), maxOutputBytes + 1);
  diagnostic.stderrBytes = Math.min(Buffer.byteLength(result.stderr), maxOutputBytes + 1);
  if (diagnostic.stdoutBytes > maxOutputBytes) return fail("output-limit");
  if (result.code !== 0) return fail("process-exit");
  const replies = new Map<ClaudeInspectionRequest, Record<string, unknown>>();
  for (const line of result.stdout.split(/\r?\n/u).filter(Boolean)) {
    diagnostic.lines++;
    let item: unknown;
    try { item = JSON.parse(line); } catch { return fail("framing"); }
    if (!isRecord(item)) return fail("response-envelope");
    if (item.type !== "control_response") continue;
    if (!isRecord(item.response)) return fail("response-envelope");
    const response = item.response;
    const request = claudeInspectionRequests.find(id => id === response.request_id);
    if (!request) return fail("response-identity");
    if (replies.has(request)) return fail("duplicate-response", request);
    if (response.subtype !== "success") return fail("response-error", request);
    if (!isRecord(response.response)) return fail("response-envelope", request);
    replies.set(request, response.response);
    diagnostic.received.push(request);
  }
  for (const request of claudeInspectionRequests) if (!replies.has(request)) return fail("missing-response", request);
  const init = replies.get("initialize")!;
  const settings = replies.get("get_settings")!;
  const hooks = replies.get("get_hooks_listing")!;
  if (typeof init.claude_code_version !== "string" || !/^\d+\.\d+\.\d+$/u.test(init.claude_code_version)
    || !isRecord(init.account)) return fail("initialize-schema", "initialize");
  if (!isRecord(settings.effective) || !Array.isArray(settings.sources)) return fail("settings-schema", "get_settings");
  if (settings.sources.some(source => !isRecord(source) || typeof source.source !== "string" || !isRecord(source.settings)))
    return fail("sources-schema", "get_settings");
  if (!Array.isArray(hooks.hooks) || !isRecord(hooks.policy)) return fail("hooks-schema", "get_hooks_listing");
  return { version: init.claude_code_version, account: init.account, effective: settings.effective,
    sources: settings.sources as ClaudeNativeSettings["sources"], hooks };
}

/** EOF can discard a deferred native settings reply while policy limits hydrate. */
function claudeInspectionReplied(stdout: string): boolean {
  const received = new Set<ClaudeInspectionRequest>();
  for (const line of stdout.split(/\r?\n/u).slice(0, -1).filter(Boolean)) {
    let item: unknown;
    try { item = JSON.parse(line); } catch { return true; }
    if (!isRecord(item)) return true;
    if (item.type !== "control_response") continue;
    if (!isRecord(item.response)) return true;
    const response = item.response;
    const request = claudeInspectionRequests.find(id => id === response.request_id);
    if (!request || received.has(request) || response.subtype !== "success" || !isRecord(response.response)) return true;
    received.add(request);
  }
  return claudeInspectionRequests.every(request => received.has(request));
}

/** Native auth status reads merged authentication policy without executing session hooks or a model turn. */
export async function verifyClaudeNativeAccount(input: ClaudeNativeInspectionInput, policy: ClaudeAccountPolicy, run: Runner = runAgentCli): Promise<void> {
  await verifyClaudeAccountPolicyVersion(input.command, input.env, run, input.signal);
  const result = await run(input.command, ["--settings", input.settingsPath, ...(input.configurationArgs ?? []), "auth", "status", "--json"], {
    env: input.env, cwd: input.cwd, signal: input.signal, timeoutMs: 15_000
  });
  parseClaudeNativeAccountStatus(result, policy);
}

export async function verifyClaudeAccountPolicyVersion(command: string, env: NodeJS.ProcessEnv, run: Runner = runAgentCli, signal?: AbortSignal): Promise<void> {
  const result = await run(command, ["--version"], { env, signal, timeoutMs: 5_000 });
  assertClaudeAccountPolicyVersion(result.code === 0 ? result.stdout : "");
}

export function parseClaudeNativeAccountStatus(result: AgentCliResult, policy: ClaudeAccountPolicy): { loggedIn: boolean; authMethod: string } {
  let status: unknown;
  try { status = JSON.parse(result.stdout); } catch { /* Native output can contain credentials: do not include it. */ }
  assertClaudeNativeAccountStatus(status, policy);
  const value = status as Record<string, unknown>;
  if (result.code !== 0 && !(result.code === 1 && value.loggedIn === false && value.authMethod === "none"))
    throw new Error("Claude native authentication inspection did not exit normally. Check the installed Claude Code version before launching. No native output was included in this diagnostic.");
  return { loggedIn: value.loggedIn as boolean, authMethod: value.authMethod as string };
}

export function assertClaudeNativeAccountStatus(status: unknown, policy: ClaudeAccountPolicy): void {
  const fail = (field: string): never => { throw new Error(`Claude native ${field} conflicts with the selected CloudX account or cannot be verified. Check managed authentication policy and the installed Claude Code version before launching. No credential values were included in this diagnostic.`); };
  if (!isRecord(status)) fail("authentication status");
  const value = status as Record<string, unknown>;
  if (value.configDirectory !== policy.env.CLAUDE_CONFIG_DIR) fail("configDirectory");
  if (value.apiProvider !== (policy.provider === "anthropic" ? "firstParty" : policy.provider)) fail("apiProvider");
  if (typeof value.loggedIn !== "boolean" || typeof value.authMethod !== "string"
    || !["none", "claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"].includes(value.authMethod)) fail("authMethod");
  if (value.authMethod === "api_key_helper") fail("apiKeyHelper");
  if (policy.env.ANTHROPIC_API_KEY && (value.authMethod !== "api_key" || value.apiKeySource !== "ANTHROPIC_API_KEY")) fail("apiKeySource");
  if (policy.credentialSource === "selected-account" && !policy.env.ANTHROPIC_API_KEY
    && !["none", "claude.ai"].includes(value.authMethod as string)) fail("authMethod");
  if (policy.provider !== "anthropic" && value.authMethod !== "third_party") fail("authMethod");
}
