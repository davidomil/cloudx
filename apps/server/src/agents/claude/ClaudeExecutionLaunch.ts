import { randomUUID } from "node:crypto";
import { PluginSessionLaunchCleanupError } from "@cloudx/plugin-api";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveClaudeLaunchMode, type ClaudeLaunchMode } from "@cloudx/shared";
import { AgentAccountStore } from "../AgentAccountStore.js";
import { AgentLaunchRecords } from "../AgentLaunchRecords.js";
import { agentCommand, claudeAccountLaunch, readAgentProviderStatus } from "../agentCli.js";
import type { ResolvedPersonalityTemplate } from "../../rulesSkills/RulesSkillsCatalogService.js";
import { buildToolEnv } from "../../terminal/ShellLaunch.js";
import { claudeOverlayPath, claudeUserStatePath, materializeClaudeHomeOverlay } from "./ClaudeHomeOverlay.js";
import { ClaudeSettingsService } from "./ClaudeSettingsService.js";
import { verifyClaudeNativeAccount } from "./ClaudeNativeSettings.js";
import { pinClaudeExecutable } from "./ClaudeManagedExecutable.js";
import type { PreparedPlannerExecution } from "../PlannerExecution.js";

// One-shot/automation launches share the same settings, source policy, account
// preflight and execution observations as interactive Claude tabs.
export async function prepareClaudeExecutionLaunch(accounts: AgentAccountStore, input: {
  cwd: string; claudeLaunchMode?: ClaudeLaunchMode; baseEnv?: NodeJS.ProcessEnv; signal?: AbortSignal;
  resolved?: ResolvedPersonalityTemplate;
  preparedPlanner?: PreparedPlannerExecution;
}) {
  if (input.preparedPlanner) {
    AgentAccountStore.assertPreparedPlannerExecution(input.preparedPlanner);
    if (input.resolved || input.claudeLaunchMode)
      throw new Error("The reserved voice-plan operation does not authorize personality or launch-mode overrides.");
    input = { ...input, signal: input.preparedPlanner.signal };
    await input.preparedPlanner.dispatch();
    input.preparedPlanner.assertCurrent();
  }
  const baseEnv = input.preparedPlanner?.environment ?? input.baseEnv ?? process.env;
  const executionId = randomUUID();
  const tabId = `exec-${executionId}`;
  const providerHome = input.preparedPlanner?.providerHome ?? accounts.providerHome("claude");
  const current = await new ClaudeSettingsService(accounts.dataDir, () => providerHome, baseEnv).read();
  input.preparedPlanner?.assertCurrent();
  const selection = resolveClaudeLaunchMode(input.claudeLaunchMode, current.launchMode);
  const account = input.preparedPlanner?.account ?? await accounts.resolve("claude");
  input.preparedPlanner?.assertCurrent();
  if (account.providerId !== "claude") throw new Error("The prepared planner account belongs to another provider.");
  const configDir = claudeOverlayPath(accounts.dataDir, tabId);
  const launch = claudeAccountLaunch(buildToolEnv(baseEnv), configDir, input.preparedPlanner?.accountEnvironment ?? await accounts.launchEnv(account));
  if (input.preparedPlanner) launch.env.CLOUDX_CLAUDE_BIN = input.preparedPlanner.command;
  await pinClaudeExecutable(launch.env, input.cwd);
  input.preparedPlanner?.assertCurrent();
  const command = agentCommand("claude", launch.env);
  if (input.preparedPlanner && command !== input.preparedPlanner.command)
    throw new Error("The original approved planner executable changed during preparation.");
  const provider = await readAgentProviderStatus("claude", launch.env);
  input.preparedPlanner?.assertCurrent();
  await fs.mkdir(path.dirname(configDir), { recursive: true, mode: 0o700 });
  input.preparedPlanner?.assertCurrent();
  await fs.mkdir(configDir, { mode: 0o700 });
  input.preparedPlanner?.assertCurrent();
  const owner = await fs.lstat(configDir);
  input.preparedPlanner?.assertCurrent();
  const dispose = async () => {
    const current = await fs.lstat(configDir).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!current) return;
    if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino) throw new Error("The temporary Claude execution directory changed ownership; it has been retained.");
    await fs.rm(configDir, { recursive: true });
  };
  try {
    const overlay = await materializeClaudeHomeOverlay({
      dataDir: accounts.dataDir, tabId, executionId, accountHome: input.preparedPlanner?.accountHome ?? accounts.home(account), providerHome,
      cwd: input.cwd, userStatePath: input.preparedPlanner ? input.preparedPlanner.userStatePath : claudeUserStatePath(baseEnv), resolved: input.resolved,
      trustProject: current.autoTrustWorkspace, allowedSkills: current.skills.filter(skill => skill.allowed).map(skill => skill.name),
      launchEnv: launch.env, accountPolicy: launch.policy, launchMode: selection.mode, nativeVersion: provider.version, trackPreferences: false,
      conversationPolicy: { accountId: account.id }
    });
    input.preparedPlanner?.assertCurrent();
    await verifyClaudeNativeAccount({ command, cwd: input.cwd, env: launch.env, settingsPath: overlay.settingsPath, configurationArgs: overlay.configurationArgs, signal: input.signal }, launch.policy);
    input.preparedPlanner?.assertCurrent();
    const args = ["--settings", overlay.settingsPath, "--append-system-prompt-file", overlay.instructionsPath, ...overlay.configurationArgs];
    await new AgentLaunchRecords(accounts.dataDir).record({
      providerId: "claude", tabId, executionId, command, version: provider.version, accountId: account.id,
      cwd: input.cwd, args, env: launch.env, enforcedEnvironmentKeys: [...launch.enforced.unset, ...Object.keys(launch.enforced.set)],
      configurationPaths: [overlay.settingsPath, overlay.instructionsPath],
      skillSelections: current.skills.map(skill => ({ name: skill.name, source: skill.origin, selected: skill.allowed, available: skill.available })),
      claudeLaunchPolicy: overlay.launchPolicy, claudeLaunchModeSource: selection.source
    });
    input.preparedPlanner?.assertCurrent();
    return { env: launch.env, args, executionId, launchPolicy: overlay.launchPolicy, accountId: account.id, configDir, tabId, modeSource: selection.source, dispose };
  } catch (error) {
    try { await dispose(); }
    catch (cleanup) { throw new PluginSessionLaunchCleanupError(error, cleanup, "Original Claude preparation and cleanup remain unresolved."); }
    throw error;
  }
}
