import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { PluginSessionLaunchCleanupError, PluginSessionNotStartedError, PluginSessionOwnershipError, PluginSessionPreconditionError, type CreatePluginSessionInput, type PluginSession, type PluginSessionLaunchOptions, type PluginTabControls } from "@cloudx/plugin-api";
import { isForgeTurnCompletion, readAgentSelection, type ClaudeLaunchMode, type AgentSelection, type TabIndicatorUpdate } from "@cloudx/shared";

import {
  CODEX_CLOSE_ON_EXIT_GRACE_MS,
  CODEX_SUBMIT_DELAY_MS,
  CodexTerminalSession,
  templateFromRuntimeContext
} from "../../plugins/CodexTerminalPlugin.js";
import { CodexConversationRecovery } from "../../plugins/CodexConversationRecovery.js";
import { writeTextFileAtomic } from "../../jsonStateFile.js";
import type { ResolvedPersonalityTemplate } from "../../rulesSkills/RulesSkillsCatalogService.js";
import type { TerminalProcessFactory } from "../../terminal/TerminalProcess.js";
import { buildEnforcedLoginShellLaunch, buildToolEnv, resolveClaudeCommand } from "../../terminal/ShellLaunch.js";
import type { AgentAccountStore } from "../AgentAccountStore.js";
import type { AgentUsageRecorder } from "../usage/AgentUsageRecorder.js";
import { cooperationLaunchEnv } from "../../cooperationAgent/AgentCooperationContext.js";
import { hardwareLaunchEnv } from "../../hardware/AgentHardwareContext.js";
import { claudeAccountLaunch, preparationAgentCli, readAgentProviderStatus } from "../agentCli.js";
import { AgentLaunchRecords } from "../AgentLaunchRecords.js";
import { agentTurnReceiptPath, readClaudeTurnState } from "../agentTurn.js";
import { codexResumeInput } from "../resumeInput.js";
import {
  CLAUDE_FORGE_TURN_BINDING,
  claudeOverlayPath,
  claudeUserStatePath,
  materializeClaudeHomeOverlay,
  type ClaudeHomeOverlay,
  type ClaudeHomeOverlayOptions
} from "./ClaudeHomeOverlay.js";
import { buildClaudeLaunchArgs, findClaudeTranscript } from "./ClaudeLaunch.js";
import type { ClaudeLaunchPreferences, ClaudeSettingsService } from "./ClaudeSettingsService.js";
import { verifyClaudeNativeAccount } from "./ClaudeNativeSettings.js";
import { CLAUDE_MANAGED_SOURCE_ENV_KEYS } from "./ClaudeManagedPolicy.js";
import { ClaudeConversationPolicies } from "./ClaudeConversationPolicies.js";
import { pinClaudeExecutable } from "./ClaudeManagedExecutable.js";

export interface ClaudeTerminalOptions {
  factory: TerminalProcessFactory;
  dataDir: string;
  accounts: AgentAccountStore;
  settings: Pick<ClaudeSettingsService, "read">;
  usage?: AgentUsageRecorder;
  replayBytes: number;
  env?: NodeJS.ProcessEnv;
}

export interface ClaudeRecoveryDescription {
  message: string;
  conversationId?: string;
  canResume: boolean;
  startupFailed?: boolean;
}

// Starts, reconnects and recovers Claude Code inside an agent terminal tab.
// Sessions reuse the agent terminal session; this class owns everything that
// differs from Codex: the per-tab config overlay, launch flags and receipts.
export class ClaudeTerminal {
  private readonly env: NodeJS.ProcessEnv;
  private readonly conversationPolicies: ClaudeConversationPolicies;

  constructor(private readonly options: ClaudeTerminalOptions) {
    this.env = options.env ?? process.env;
    this.conversationPolicies = new ClaudeConversationPolicies(options.dataDir);
  }

  private get providerHome(): string {
    return this.options.accounts.providerHome("claude");
  }

  private configDir(tabId: string): string {
    return claudeOverlayPath(this.options.dataDir, tabId);
  }

  transcriptPath(sessionId: string): Promise<string> {
    return findClaudeTranscript(path.join(this.providerHome, "projects"), sessionId);
  }

  async start(input: CreatePluginSessionInput, recovering: boolean, agent: AgentSelection): Promise<PluginSession> {
    const { accounts, dataDir } = this.options;
    const runCli = preparationAgentCli(input);
    const executionId = randomUUID();
    const template = templateFromRuntimeContext(input.runtimeContext);
    const configDir = this.configDir(input.tab.id);
    let settings: Pick<ClaudeLaunchPreferences, "permissionMode" | "autoTrustWorkspace">;
    let account;
    let overlayInput: ClaudeHomeOverlayOptions;
    let overlay: ClaudeHomeOverlay;
    let env: NodeJS.ProcessEnv;
    let accountLaunch: ReturnType<typeof claudeAccountLaunch>;
    let launchInput = input.initialInput;
    let newSessionId: string | undefined;
    let mode: { mode: ClaudeLaunchMode; source: "launch" | "saved" | "default" | "conversation"; historical: boolean };
    let skillSelections: Array<{ name: string; source: "personal" | "synced"; selected: boolean; available: boolean }>;
    try {
      const current = await this.options.settings.read();
      skillSelections = current.skills.map(skill => ({ name: skill.name, source: skill.origin, selected: skill.allowed, available: skill.available }));
      // Forge workers run unattended, like Codex workers with approvals off.
      settings = { permissionMode: input.agentTurn ? "bypassPermissions" : current.permissionMode, autoTrustWorkspace: current.autoTrustWorkspace };
      if (settings.permissionMode === "bypassPermissions" && current.bypassDisabled) {
        if (input.agentTurn) throw new PluginSessionPreconditionError("claude_bypass_disabled");
        throw new Error("Your Claude settings disable bypass permissions mode. Choose another permission mode in Settings → Claude, or change the policy.");
      }
      if (input.agentTurn && !current.bypassAccepted)
        throw new PluginSessionPreconditionError("claude_bypass_consent");
      account = await accounts.resolve("claude", agent.accountId);
      accountLaunch = claudeAccountLaunch(buildToolEnv(this.env), configDir, await accounts.launchEnv(account));
      env = { ...accountLaunch.env, ...cooperationLaunchEnv(input.runtimeContext), ...hardwareLaunchEnv(input.runtimeContext, executionId) };
      ({ launchInput, newSessionId } = await this.selectConversation(input, env));
      const resume = codexResumeInput(launchInput);
      if (resume && resume.mode !== "session") throw new Error("Select an exact saved Claude conversation to preserve its launch policy. Picker/last launches cannot verify the policy before work.");
      const policySessionId = resume?.sessionId ?? (newSessionId && await this.conversationPolicies.read(newSessionId) ? newSessionId : undefined);
      mode = await this.conversationPolicies.resolve({ sessionId: policySessionId, requestedMode: input.initialInput?.claudeLaunchMode,
        savedMode: current.launchMode, accountId: account.id, cwd: input.cwd });
      if (recovering && !resume) {
        const previous = await new AgentLaunchRecords(dataDir).read(input.tab.id, "claude");
        if (previous && previous.executionId === input.initialInput?.codexExecutionId && previous.claudeLaunchPolicy) {
          if (previous.accountId !== account.id) throw new Error("Recover this Claude execution with its recorded account, or start a new conversation.");
          if (input.initialInput?.claudeLaunchMode !== undefined && input.initialInput.claudeLaunchMode !== previous.claudeLaunchPolicy.mode)
            throw new Error("Recover this Claude execution with its recorded launch mode, or start a new conversation.");
          mode = { mode: previous.claudeLaunchPolicy.mode, source: "conversation", historical: false };
        }
      }
      await pinClaudeExecutable(env, input.cwd);
      const provider = await readAgentProviderStatus("claude", env, runCli);
      overlayInput = {
        runCli: input.prepareExecution ? runCli : undefined,
        dataDir, tabId: input.tab.id, accountHome: accounts.home(account), providerHome: this.providerHome, executionId,
        resolved: template, cwd: input.cwd, userStatePath: claudeUserStatePath(this.env),
        trustProject: Boolean(await input.authorizeProjectTrust?.()) || settings.autoTrustWorkspace,
        allowedSkills: current.skills.filter(skill => skill.allowed).map(skill => skill.name),
        launchEnv: env, accountPolicy: accountLaunch.policy, launchMode: mode.mode, nativeVersion: provider.version,
        conversationPolicy: { accountId: account.id, sessionId: newSessionId ?? resume?.sessionId, historical: mode.historical }
      };
      overlay = await materializeClaudeHomeOverlay(overlayInput);
      applyTemplateEnv(env, template, overlay.rulesSkillsRoot, overlay.systemRules.map(rule => rule.id));
      await verifyClaudeNativeAccount({ command: resolveClaudeCommand(env), cwd: input.cwd, env, settingsPath: overlay.settingsPath, configurationArgs: overlay.configurationArgs }, accountLaunch.policy, runCli);
    } catch (error) {
      if (error instanceof PluginSessionOwnershipError) throw error;
      throw new PluginSessionNotStartedError(error);
    }

    let args: string[];
    try {
      await writeForgeTurnBinding(configDir, input.agentTurn, input.prepareAgentSession ? newSessionId ?? codexResumeInput(launchInput)?.sessionId : undefined);
      const cooperationMcpConfig = env.CLOUDX_COOPERATION_CONTEXT ? path.join(configDir, ".cloudx-cooperation-mcp.json") : undefined;
      if (cooperationMcpConfig) await writeTextFileAtomic(configDir, cooperationMcpConfig, `${JSON.stringify({ mcpServers: {
        "cloudx-cooperation": {
          command: process.execPath,
          args: [fileURLToPath(new URL("../../../helpers/cooperation-claude-broker.mjs", import.meta.url)), configDir, input.tab.id, executionId],
          env: { CLOUDX_COOPERATION_CONTEXT: env.CLOUDX_COOPERATION_CONTEXT, ...(input.agentTurn ? { CLOUDX_COOPERATION_OWNED: "1" } : {}) }
        }
      } })}\n`, "Claude cooperation MCP config", 0o600);
      args = buildClaudeLaunchArgs(launchInput, {
        settings, settingsPath: overlay.settingsPath, instructionsPath: overlay.instructionsPath, configurationArgs: overlay.configurationArgs,
        addDirs: [overlay.rulesSkillsRoot, ...(env.CLOUDX_COOPERATION_ASSETS ? [env.CLOUDX_COOPERATION_ASSETS] : [])],
        newSessionId, cooperationMcpConfig, deferPrompt: Boolean(input.agentTurn)
      });
    } catch (error) {
      if (error instanceof PluginSessionOwnershipError) throw error;
      throw new PluginSessionNotStartedError(error);
    }

    let restoredInput: Record<string, unknown> = {
      ...launchInput, claudeLaunchMode: mode.mode, claudeLaunchModeSource: mode.source, claudeLaunchPolicy: overlay.launchPolicy,
      ...(mode.historical ? { historicalClaudeConversation: true } : {}), agent: { providerId: "claude", accountId: account.id },
      ...(newSessionId ? { resume: { mode: "session", sessionId: newSessionId } } : {}),
      codexRuntimeContext: input.runtimeContext, codexRecovered: recovering, codexExecutionId: executionId
    };
    const conversation = new CodexConversationRecovery(configDir);
    await conversation.reset();
    await fs.rm(agentTurnReceiptPath(configDir), { force: true });
    await input.controls.setRestoreInput?.(restoredInput);
    // The selected account wins over credentials the user's profile exports.
    const enforced = { set: { ...accountLaunch.enforced.set, ...cooperationLaunchEnv(input.runtimeContext), ...hardwareLaunchEnv(input.runtimeContext, executionId) },
      unset: [...accountLaunch.enforced.unset, ...(mode.mode === "cloudx-managed" ? CLAUDE_MANAGED_SOURCE_ENV_KEYS : [])],
      rejectNonempty: ["CLAUDE_CODE_RESUME_INTERRUPTED_TURN"] };
    const launch = buildEnforcedLoginShellLaunch(resolveClaudeCommand(env), args, env, enforced);
    const provider = await readAgentProviderStatus("claude", env, runCli);
    await new AgentLaunchRecords(dataDir).record({
      providerId: "claude", tabId: input.tab.id, executionId, command: resolveClaudeCommand(env),
      version: provider.version, accountId: account.id, cwd: input.cwd, args, env,
      skillSelections, claudeLaunchPolicy: overlay.launchPolicy, claudeLaunchModeSource: mode.source,
      ...(mode.historical ? { historicalClaudeConversation: true } : {}),
      enforcedEnvironmentKeys: [...enforced.unset, ...enforced.rejectNonempty, ...Object.keys(enforced.set)],
      configurationPaths: [overlay.settingsPath, overlay.instructionsPath, path.join(this.providerHome, "settings.json"),
        path.join(input.cwd, ".claude", "settings.json"), path.join(input.cwd, ".claude", "settings.local.json")]
    });
    const execution = await input.prepareTerminalExecution?.(input.tab.id);
    const terminalProcess = await this.options.factory.spawn(launch.command, launch.args, {
      cwd: input.cwd, env: launch.env, cols: 100, rows: 30,
      ...(execution ? { execution } : {}),
      ...(!input.tab.ownerPluginId ? { sessionId: input.tab.id } : {})
    });
    const tracking = new ClaudeTrackingStatus(input.controls, input.tab.indicator);
    const session = new CodexTerminalSession(input.tab, terminalProcess, tracking.controls, {
      ...this.sessionOptions(input, () => restoredInput, next => { restoredInput = next; }, conversation, tracking),
      closeOnExit: !input.tab.ownerPluginId && !recovering,
      voiceSummary: voiceSummary(template),
      templateName: template?.template.name,
      nativeTurn: input.agentTurn,
      exitCommand: "/exit",
      agentLabel: "Claude",
      applyRuntimeContext: async () => {
        throw new Error("Claude template and source changes apply to the next launch. Start a new conversation to change this execution's recorded policy; the running session was not changed.");
      }
    });
    if (input.agentTurn) {
      try {
        const sessionId = await waitForClaudeReceipt(conversation, input.tab.id, executionId, input.cwd, () => session.hasExited(), () => session.snapshot().recentOutput ?? "", newSessionId ?? codexResumeInput(launchInput)?.sessionId);
        await this.conversationPolicies.bind(sessionId, { accountId: account.id, cwd: input.cwd, policy: overlay.launchPolicy, historical: mode.historical });
        await session.handleAction("wait_until_ready", { timeoutMs: 30_000 });
        const prompt = launchInput?.prompt;
        if (prompt !== undefined) {
          if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0")) throw new Error("Claude initial prompt must be a non-empty string without null bytes.");
          await submitClaudeForgePrompt(session, prompt);
          await waitForClaudePromptReceipt(input.agentTurn, sessionId, () => session.hasExited());
        }
      } catch (error) {
        try { await session.terminate(); } catch (cleanupError) {
          throw new PluginSessionLaunchCleanupError(error, cleanupError, "Claude launch failed and process ownership is unresolved. Local resources were preserved.");
        }
        throw new PluginSessionNotStartedError(error);
      }
    }
    return session;
  }

  async restore(input: CreatePluginSessionInput): Promise<PluginSession> {
    if (!this.options.factory.attach) throw new Error("Claude terminal reconnection is unavailable.");
    const terminal = await this.options.factory.attach(input.tab.id);
    let restoredInput = { ...input.initialInput };
    const tracking = new ClaudeTrackingStatus(input.controls, input.tab.indicator);
    return new CodexTerminalSession(input.tab, terminal, tracking.controls, {
      ...this.sessionOptions(input, () => restoredInput, next => { restoredInput = next; }, new CodexConversationRecovery(this.configDir(input.tab.id)), tracking),
      closeOnExit: input.initialInput?.codexRecovered !== true,
      voiceSummary: "Existing interactive Claude Code session."
    });
  }

  async describeRecovery(input: CreatePluginSessionInput): Promise<ClaudeRecoveryDescription> {
    try {
      const identity = new CodexConversationRecovery(this.configDir(input.tab.id)).readForExecution(input.tab.id, input.initialInput?.codexExecutionId);
      const resume = codexResumeInput(input.initialInput);
      const conversationId = identity?.sessionId ?? (resume?.mode === "session" ? resume.sessionId : undefined);
      if (!conversationId) return input.initialInput?.codexExecutionId
        ? { message: "Claude exited before a conversation started. Review the retained terminal output, then check Settings → Claude and Settings → Agents & accounts.", canResume: false, startupFailed: true }
        : { message: "The previous Claude process ended. Its conversation ID was not saved. Select a saved session.", canResume: false };
      await this.transcriptPath(conversationId);
      return { message: "The previous Claude process ended. Resume its conversation in this panel.", conversationId, canResume: true };
    } catch (error) {
      return { message: error instanceof Error ? error.message : "Claude conversation recovery is unavailable.", canResume: false };
    }
  }

  // A recovery either resumes an exact saved conversation or opens the picker.
  async assertRecoverable(input: CreatePluginSessionInput): Promise<void> {
    const resume = codexResumeInput(input.initialInput);
    if (resume?.mode === "session" && resume.sessionId) await this.transcriptPath(resume.sessionId);
    else if (resume?.mode !== "picker") throw new Error("The exact Claude conversation ID is unavailable. Select a saved session.");
  }

  // Forge fixes the conversation id. It resumes when Claude already saved that
  // conversation and starts a new one under that id otherwise.
  private async selectConversation(input: CreatePluginSessionInput, env: NodeJS.ProcessEnv): Promise<{ launchInput?: Record<string, unknown>; newSessionId?: string }> {
    if (!input.prepareAgentSession) return { launchInput: input.initialInput };
    const sessionId = await input.prepareAgentSession({ tabId: input.tab.id, cwd: input.cwd, command: resolveClaudeCommand(env), configurationArgs: [], env });
    const saved = await this.transcriptPath(sessionId).then(() => true, () => false);
    return saved ? { launchInput: { ...input.initialInput, resume: { mode: "session", sessionId } } } : { launchInput: input.initialInput, newSessionId: sessionId };
  }

  private sessionOptions(
    input: CreatePluginSessionInput,
    current: () => Record<string, unknown>,
    update: (next: Record<string, unknown>) => void,
    conversation: CodexConversationRecovery,
    tracking: ClaudeTrackingStatus
  ) {
    const receipt = agentTurnReceiptPath(this.configDir(input.tab.id));
    return {
      closeOnExitAfterMs: CODEX_CLOSE_ON_EXIT_GRACE_MS,
      replayBytes: this.options.replayBytes,
      submitDelayMs: CODEX_SUBMIT_DELAY_MS,
      voiceKind: "codex-terminal" as const,
      providerId: "claude" as const,
      turnState: () => readClaudeTurnState(receipt, conversation.readForExecution(input.tab.id, current().codexExecutionId)?.transcriptPath),
      onEnded: () => this.options.usage?.ended(input.tab.id),
      restoreInput: current,
      observeConversation: () => {
        const unavailable = (message: string) => {
          const next: Record<string, unknown> = { ...current(), codexIdentityError: message };
          delete next.resume;
          update(next);
          tracking.unavailable(message);
          void Promise.resolve().then(() => input.controls.setRestoreInput?.(current())).catch(() => undefined);
        };
        const timeout = setTimeout(() => unavailable("Claude has not delivered its required startup receipt. Tracking and automatic recovery are unavailable until native startup and CloudX hooks succeed. Check the trust prompt and native hook policy."), 30_000);
        timeout.unref();
        const stop = conversation.observe(async identity => {
          if (identity.selection && (identity.selection.tabId !== input.tab.id || identity.selection.executionId !== current().codexExecutionId))
            throw new Error("Conversation identity belongs to a different tab or execution.");
          const launchPolicy = await new AgentLaunchRecords(this.options.dataDir).read(input.tab.id, "claude");
          if (launchPolicy && launchPolicy.executionId === current().codexExecutionId && launchPolicy.claudeLaunchPolicy && launchPolicy.accountId)
            await this.conversationPolicies.bind(identity.sessionId, { accountId: launchPolicy.accountId, cwd: input.cwd,
              policy: launchPolicy.claudeLaunchPolicy, historical: identity.historicalClaudeConversation ?? launchPolicy.historicalClaudeConversation });
          clearTimeout(timeout);
          tracking.recovered();
          const next: Record<string, unknown> = { ...current(), resume: { mode: "session", sessionId: identity.sessionId } };
          if (identity.historicalClaudeConversation === true) next.historicalClaudeConversation = true;
          else if (identity.historicalClaudeConversation === false) delete next.historicalClaudeConversation;
          delete next.codexIdentityError;
          update(next);
          this.options.usage?.conversationStarted(input.tab, "claude", readAgentSelection(current().agent)?.accountId, identity.sessionId, input.workspaceId);
          return input.controls.setRestoreInput?.(current());
        }, error => {
          clearTimeout(timeout);
          unavailable(error instanceof Error ? error.message : "Conversation identity could not be read.");
        });
        return () => { clearTimeout(timeout); stop(); };
      }
    };
  }
}

class ClaudeTrackingStatus {
  readonly controls: PluginTabControls;
  private missing = false;

  constructor(private readonly owner: PluginTabControls, private activity: TabIndicatorUpdate) {
    this.controls = { ...owner, setTabIndicator: indicator => {
      this.activity = indicator;
      if (!this.missing) owner.setTabIndicator(indicator);
    } };
  }

  unavailable(message: string): void {
    this.missing = true;
    this.owner.setTabIndicator({ color: "yellow", label: "Tracking unavailable", message });
  }

  recovered(): void {
    if (!this.missing) return;
    this.missing = false;
    this.owner.setTabIndicator(this.activity);
  }
}

async function waitForClaudeReceipt(conversation: CodexConversationRecovery, tabId: string, executionId: string, cwd: string, exited: () => boolean, output: () => string, expectedSessionId?: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const receipt = conversation.readForExecution(tabId, executionId);
    if (receipt?.selection?.executionId === executionId && receipt.cwd === cwd) {
      if (expectedSessionId && receipt.sessionId !== expectedSessionId) throw new Error("Claude's startup receipt belongs to a different Forge conversation. No worker prompt was submitted.");
      return receipt.sessionId;
    }
    if (exited()) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const visible = stripVTControlCharacters(output()).replace(/\s+/gu, "");
  if (visible.includes("ANTHROPIC_API_KEY") && visible.includes("DoyouwanttousethisAPIkey?"))
    throw new Error("This native Claude execution requires API-key confirmation before unattended Forge work. CloudX has not accepted that native prompt or transferred approval from another tab. No worker prompt was submitted or replayed.");
  throw new Error("Claude did not deliver its required SessionStart receipt. Native hook policy or a hook failure prevents CloudX tracking. Ask the policy owner to permit CloudX SessionStart, UserPromptSubmit, Stop and StopFailure hooks before starting Forge work. No worker prompt was submitted.");
}

async function submitClaudeForgePrompt(session: CodexTerminalSession, prompt: string): Promise<void> {
  let rendered = false;
  const stop = session.onData(() => { rendered = true; });
  const deadline = Date.now() + 30_000;
  try {
    const text = prompt.replace(/[\r\n]+$/u, "").replace(/\r\n?/gu, "\n");
    session.write(`\u001b[200~${text}\u001b[201~`);
    while (!rendered) {
      if (session.hasExited()) throw new Error("Claude exited before rendering the Forge prompt. No Enter was sent and the prompt was not replayed.");
      if (Date.now() >= deadline) throw new Error("Claude did not render the Forge prompt before the submission deadline. No Enter was sent and the prompt was not replayed.");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await session.handleAction("wait_until_ready", { timeoutMs: Math.max(1, deadline - Date.now()) });
    await session.handleAction("send_key", { key: "enter" });
  } finally { stop(); }
}

async function waitForClaudePromptReceipt(binding: NonNullable<PluginSessionLaunchOptions["agentTurn"]>, sessionId: string, exited: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    let file;
    try {
      file = await fs.open(binding.receiptPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("Claude's Forge prompt receipt is invalid.");
      const buffer = Buffer.alloc(64 * 1024 + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 64 * 1024) throw new Error("Claude's Forge prompt receipt exceeds the size limit.");
      let value: unknown;
      try { value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); } catch { throw new Error("Claude's Forge prompt receipt is invalid."); }
      if (!isForgeTurnCompletion(value) || value.workerId !== binding.workerId || value.attemptId !== binding.attemptId || value.threadId !== sessionId)
        throw new Error("Claude's prompt receipt does not belong to this Forge attempt and conversation.");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally { await file?.close(); }
    if (exited()) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Claude did not acknowledge the Forge prompt through UserPromptSubmit. A native startup dialog or hook failure prevents verified receipt delivery. Review the terminal and native hook policy. CloudX stopped the session and did not replay the prompt.");
}

// Forge attempt identity for the Claude hook helper, which writes the same
// native turn receipt the Codex worker bridge writes.
async function writeForgeTurnBinding(configDir: string, turn: PluginSessionLaunchOptions["agentTurn"], expectedThreadId: string | undefined): Promise<void> {
  const target = path.join(configDir, CLAUDE_FORGE_TURN_BINDING);
  if (!turn) {
    await fs.rm(target, { force: true });
    return;
  }
  await writeTextFileAtomic(configDir, target, `${JSON.stringify({ ...turn, ...(expectedThreadId ? { expectedThreadId } : {}) })}\n`, "Forge turn binding", 0o600);
}

function applyTemplateEnv(env: NodeJS.ProcessEnv, resolved: ResolvedPersonalityTemplate | undefined, rulesSkillsRoot: string, systemRuleIds: string[]): void {
  env.CLOUDX_RULES_SKILLS_DIR = rulesSkillsRoot;
  env.CLOUDX_SYSTEM_RULE_IDS = systemRuleIds.join(",");
  if (!resolved) return;
  env.CLOUDX_PERSONALITY_TEMPLATE_ID = resolved.template.id;
  env.CLOUDX_PERSONALITY_TEMPLATE_NAME = resolved.template.name;
  env.CLOUDX_ENABLED_RULE_IDS = resolved.template.ruleIds.join(",");
  env.CLOUDX_ENABLED_SKILL_IDS = resolved.template.skillIds.join(",");
}

function voiceSummary(resolved: ResolvedPersonalityTemplate | undefined): string {
  return resolved?.template.name
    ? `Interactive Claude Code terminal using the ${resolved.template.name} template.`
    : "Interactive Claude Code terminal. Send natural-language coding instructions here.";
}
