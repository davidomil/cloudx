import type {
  CreatePluginSessionInput,
  PluginActionDefinition,
  PluginActionContext,
  PluginSession,
  PluginSessionLaunchOptions,
  PluginSessionSnapshot,
  PluginTabControls,
  PluginVoiceContext,
  WorkspacePlugin
} from "@cloudx/plugin-api";
import { PluginSessionMissingError, PluginSessionNotStartedError, PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { AGENT_TERMINAL_PLUGIN_ID, MODEL_ID_PATTERN, CODEX_REASONING_EFFORTS, RULES_SKILLS_PLUGIN_ID, isForgeTurnCompletion, isRecord, readAgentSelection, type AgentSelection, type AgentSwitchRequest, type DirectoryOwnershipAvailability, type DirectoryOwnershipPreview, type DirectoryOwnershipReconciliation, type WorkspaceRuntimeContext, type WorkspaceTab } from "@cloudx/shared";

import { materializeCodexHomeOverlay, parseCodexSkillOverrides, readCodexSkillOverrides, resolveCodexHome, type CodexHomeOverlay, type CodexSkillOverride } from "../rulesSkills/CodexHomeOverlay.js";
import type { CodexLaunchCacheLifecycle } from "./CodexLaunchCacheLifecycle.js";
import { legacyCodexConfigKeys } from "./CodexConfigRepairService.js";
import { readCodexVersion } from "../../../../scripts/codex-updater.mjs";
import { isExactCodexVersion } from "../../../../scripts/codex-selection.mjs";
import { CodexStateSources } from "./CodexStateSources.js";
import { CodexConversationRecovery, findCodexTranscript } from "./CodexConversationRecovery.js";
import { CodexConversationForks, type CodexConversationFork, type CodexForkObservation } from "./CodexConversationForks.js";
import { codexCommandDetailsPath, readCodexCommandDetails, unavailableCommandDetails } from "./CodexCommandDetails.js";
import type { CodexCommandDetailsSnapshot } from "@cloudx/shared";
import type { CodexNativeWork, RecoverTabRequest } from "@cloudx/shared";
import { CodexNativeWorkReceipt } from "./CodexNativeWork.js";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { CLOUDX_SYSTEM_RULES, CLOUDX_SYSTEM_SKILLS, cloudxSkillFilePath, cloudxSystemSkillFilePath, type ResolvedPersonalityTemplate } from "../rulesSkills/RulesSkillsCatalogService.js";
import type { TerminalProcess, TerminalProcessFactory, TerminalProducer } from "../terminal/TerminalProcess.js";
import { TerminalScreen, type TerminalScreenSnapshot } from "../terminal/TerminalScreen.js";
import type { TerminalMirrorDiagnostics } from "@cloudx/shared";
import { buildEnforcedLoginShellLaunch, buildToolEnv, resolveAssistantCommand, type EnforcedEnv } from "../terminal/ShellLaunch.js";
import type { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { prepareAgentSwitch } from "../agents/AgentSwitch.js";
import { agentTurnReceiptPath, readAgentTurnState, type AgentTurnState } from "../agents/agentTurn.js";
import { codexResumeInput } from "../agents/resumeInput.js";
import { ClaudeTerminal } from "../agents/claude/ClaudeTerminal.js";
import type { ClaudeSettingsService } from "../agents/claude/ClaudeSettingsService.js";
import type { AgentUsageRecorder } from "../agents/usage/AgentUsageRecorder.js";
import { cooperationLaunchEnv } from "../cooperationAgent/AgentCooperationContext.js";
import { hardwareLaunchEnv } from "../hardware/AgentHardwareContext.js";
import { AgentLaunchRecords } from "../agents/AgentLaunchRecords.js";
import { preparationAgentCli, readAgentProviderStatus, type AgentCliRunner } from "../agents/agentCli.js";

// Provider services the agent terminal needs beyond the Codex state sources.
export interface AgentTerminalProviders {
  accounts: AgentAccountStore;
  claudeSettings: Pick<ClaudeSettingsService, "read">;
  usage?: AgentUsageRecorder;
}

export const DEFAULT_TERMINAL_REPLAY_BYTES = 1_048_576;
export const CODEX_SUBMIT_DELAY_MS = 25;
export const CODEX_CLOSE_ON_EXIT_GRACE_MS = 2_000;
export const CODEX_READY_QUIET_MS = 350;
export const CODEX_READY_TIMEOUT_MS = 30_000;
export const CODEX_READY_MAX_TIMEOUT_MS = 10 * 60 * 1000;
export const CODEX_READY_MAX_QUIET_MS = 10_000;
export const CLOUDX_CODEX_CONFIGURATION_ARGS = [
  "--config",
  "skills.bundled.enabled=false"
] as const;
export const CLOUDX_CODEX_DEFAULT_ARGS = ["--yolo", ...CLOUDX_CODEX_CONFIGURATION_ARGS] as const;
const MAX_OSC_SEQUENCE_CHARS = 4096;
const PAUSE_SCREEN_OUTPUT_BYTES = 256 * 1024;
const RESUME_SCREEN_OUTPUT_BYTES = 64 * 1024;
const PAUSE_SCREEN_OUTPUT_CHUNKS = 4096;
const RESUME_SCREEN_OUTPUT_CHUNKS = 1024;

export const TERMINAL_ACTIONS: PluginActionDefinition[] = terminalActions({
  enterTextDescription:
    "Type into a standard shell terminal. For voice, translate natural-language shell requests into concise shell commands before submitting."
});
export const CODEX_TERMINAL_ACTIONS: PluginActionDefinition[] = terminalActions({
  enterTextDescription:
    "Type into an interactive Codex CLI terminal. For voice, send the coding instruction Codex should receive, usually as natural language rather than a shell command.",
  enterTextHandlesUnhandledVoice: true
}).concat(codexReadinessAction(), {
  name: "command_details",
  description: "Read retained native Codex command and output details for this tab's exact execution.",
  voiceExposed: false,
  automationExposed: false,
  updatesTabState: false,
  inputSchema: { type: "object", properties: {}, additionalProperties: false }
}, {
  name: "finish",
  description: "Close an owned Codex conversation after its exact native turn completed successfully.",
  voiceExposed: false,
  automationExposed: false,
  inputSchema: {
    type: "object", properties: { threadId: { type: "string" }, turnId: { type: "string" } },
    required: ["threadId", "turnId"], additionalProperties: false
  },
  outputSchema: { type: "object", properties: { completed: { type: "boolean" } }, additionalProperties: false }
});

export class CodexTerminalPlugin implements WorkspacePlugin {
  readonly id = AGENT_TERMINAL_PLUGIN_ID;
  readonly acronym = "CDX";
  readonly displayName = "Codex Terminal";
  readonly description = "Runs an interactive Codex CLI session in a PTY-backed web terminal.";
  readonly panelKind = "terminal" as const;
  readonly creatable = true;
  readonly requiresDirectory = true;

  readonly actions = CODEX_TERMINAL_ACTIONS;

  constructor(
    private readonly factory: TerminalProcessFactory,
    private readonly replayBytes = DEFAULT_TERMINAL_REPLAY_BYTES,
    private readonly dataDir?: string,
    private readonly sources = dataDir ? new CodexStateSources(dataDir) : undefined,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly providers?: AgentTerminalProviders,
    private readonly cacheLifecycle?: CodexLaunchCacheLifecycle
  ) {
    this.claude = providers && dataDir ? new ClaudeTerminal({
      factory, dataDir, accounts: providers.accounts, settings: providers.claudeSettings, usage: providers.usage, replayBytes, env
    }) : undefined;
  }

  private readonly claude: ClaudeTerminal | undefined;

  descriptor() {
    return {
      id: this.id,
      acronym: this.acronym,
      displayName: this.displayName,
      description: this.description,
      panelKind: this.panelKind,
      creatable: this.creatable,
      requiresDirectory: this.requiresDirectory,
      configFields: [],
      actions: this.actions
    };
  }

  defaultTitleContext(input: { initialInput?: Record<string, unknown> }): string | undefined {
    const resume = codexResumeInput(input.initialInput);
    if (!resume) {
      return undefined;
    }
    if (resume.mode === "last") {
      return "Resume last";
    }
    if (resume.mode === "session") {
      return `Resume ${shortSessionLabel(resume.sessionId)}`;
    }
    return "Resume";
  }

  async createSession(input: CreatePluginSessionInput): Promise<PluginSession> {
    return this.startSession(input, false);
  }

  private async startSession(input: CreatePluginSessionInput, recovering: boolean): Promise<PluginSession> {
    return this.cacheLifecycle
      ? this.cacheLifecycle.withProfile(input.tab.id, () => this.startSessionNow(input, recovering))
      : this.startSessionNow(input, recovering);
  }

  private async startSessionNow(input: CreatePluginSessionInput, recovering: boolean): Promise<PluginSession> {
    const preparationStarted = performance.now();
    const runCli = preparationAgentCli(input);
    const agent = readAgentSelection(input.initialInput?.agent);
    if (agent?.providerId === "claude") return this.requireClaude().start(input, recovering, agent);
    if (recovering && this.sources && !input.tab.ownerPluginId) {
      let previous: Record<string, unknown> = { ...input.initialInput, codexRuntimeContext: input.runtimeContext };
      const forks = new CodexConversationForks(this.sources.viewPath(input.tab.id));
      for (const fork of forks.read(input.tab.id, previous.codexExecutionId)) {
        try { await this.openFork(input, fork, () => previous, value => { previous = value; }); }
        catch (error) { this.reportForkFailure(input, error, () => previous, value => { previous = value; }); }
      }
      input = { ...input, initialInput: previous };
    }
    const runtimeContext = !recovering && input.initialInput?.codexForkSourceTabId
      ? input.initialInput.codexRuntimeContext as WorkspaceRuntimeContext | undefined : input.runtimeContext;
    const nativeSkillOverrides = recovering && input.initialInput?.codexForkSourceTabId && this.sources
      ? await readCodexSkillOverrides(this.sources.viewPath(input.tab.id), { cwd: input.cwd, homeDir: this.env.HOME })
      : input.initialInput?.codexNativeSkillOverrides === undefined ? undefined : parseCodexSkillOverrides(input.initialInput.codexNativeSkillOverrides);
    const template = templateFromRuntimeContext(runtimeContext);
    const cooperationEnv = cooperationLaunchEnv(input.runtimeContext);
    const baseEnv = { ...this.env, ...cooperationEnv };
    let launchTemplate: MaterializedCodexTemplate;
    let initialArgs: string[];
    let authHome: string | undefined;
    let codexAgent: AgentSelection | undefined;
    try {
      ({ authHome, agent: codexAgent } = await this.codexAccount(agent));
      if (input.initialInput?.codexForkSourceTabId !== undefined && this.sources && !await this.sources.readBinding(input.tab.id)) {
        const sourceTabId = input.initialInput.codexForkSourceTabId;
        if (typeof sourceTabId !== "string") throw new Error("A fork requires its source tab identity.");
        const source = await this.sources.readBinding(sourceTabId);
        if (!source) throw new Error("The fork's Codex source binding is missing.");
        await this.sources.bind(input.tab.id, source);
      }
      initialArgs = buildCodexLaunchArgs([], input.initialInput);
      launchTemplate = await materializeCodexTemplate(template, baseEnv, {
        dataDir: this.dataDir,
        tabId: input.tab.id,
        cwd: input.cwd,
        authorizeProjectTrust: input.authorizeProjectTrust,
        sources: this.sources,
        authHome,
        nativeSkillOverrides,
        runCli: input.prepareExecution ? runCli : undefined
      });
    } catch (error) {
      if (error instanceof PluginSessionOwnershipError) throw error;
      throw new PluginSessionNotStartedError(error);
    }
    const workspaceId = recovering && typeof input.initialInput?.codexWorkspaceId === "string" ? input.initialInput.codexWorkspaceId : input.workspaceId;
    let restoredInput: Record<string, unknown> = { ...input.initialInput, ...(codexAgent ? { agent: codexAgent } : {}),
      ...(workspaceId ? { codexWorkspaceId: workspaceId } : {}), codexRuntimeContext: runtimeContext, codexRecovered: recovering,
      ...(nativeSkillOverrides ? { codexNativeSkillOverrides: nativeSkillOverrides } : {}) };
    if (input.prepareAgentSession) {
      const sessionId = await input.prepareAgentSession({
        tabId: input.tab.id,
        cwd: input.cwd,
        command: launchTemplate.command,
        configurationArgs: [...CLOUDX_CODEX_CONFIGURATION_ARGS],
        env: launchTemplate.env,
      });
      initialArgs = buildCodexLaunchArgs([], { ...input.initialInput, resume: { mode: "session", sessionId } });
      restoredInput = { ...restoredInput, resume: { mode: "session", sessionId } };
    }
    const conversation = launchTemplate.overlay ? new CodexConversationRecovery(launchTemplate.overlay.codexHome) : undefined;
    const selection = conversation ? { tabId: input.tab.id, executionId: randomUUID(), receiptPath: conversation.receiptPath } : undefined;
    const forks = selection && launchTemplate.overlay && !input.tab.ownerPluginId
      ? new CodexConversationForks(launchTemplate.overlay.codexHome) : undefined;
    const work = launchTemplate.overlay ? new CodexNativeWorkReceipt(launchTemplate.overlay.codexHome) : undefined;
    const targetedRecovery = input.initialInput?.codexNativeRecovery === true;
    delete restoredInput.codexNativeRecovery;
    const hardwareExecutionId = selection?.executionId ?? (input.runtimeContext?.pluginRuntime?.hardware ? randomUUID() : undefined);
    restoredInput = { ...restoredInput, codexExecutionId: hardwareExecutionId };
    await conversation?.reset();
    if (forks) await fs.rm(forks.receiptPath, { force: true });
    if (work) await fs.rm(work.receiptPath, { force: true });
    if (launchTemplate.overlay) await fs.rm(codexCommandDetailsPath(launchTemplate.overlay.codexHome), { force: true });
    if (launchTemplate.overlay) await fs.rm(agentTurnReceiptPath(launchTemplate.overlay.codexHome), { force: true });
    await input.controls.setRestoreInput?.(restoredInput);
    const hardwareEnv = hardwareLaunchEnv(input.runtimeContext, hardwareExecutionId);
    Object.assign(launchTemplate.env, hardwareEnv);
    const command = launchTemplate.command;
    const useBridge = Boolean(input.agentTurn || selection);
    const sessionArgs = ["--cd", input.cwd, ...initialArgs];
    const launchArgs = useBridge ? buildCodexRemoteTuiArgs(launchTemplate.args, sessionArgs) : [...launchTemplate.args, ...sessionArgs];
    const resume = codexResumeInput(restoredInput);
    const provenanceDirectory = this.dataDir ? path.join(this.dataDir, "codex-workspaces") : undefined;
    if (provenanceDirectory) {
      await fs.mkdir(provenanceDirectory, { recursive: true, mode: 0o700 });
      const stat = await fs.lstat(provenanceDirectory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Codex workspace provenance must be a real directory.");
    }
    // The tab's CODEX_HOME overlay wins over one the user's profile exports.
    const codexHome = launchTemplate.env.CODEX_HOME;
    const enforced: EnforcedEnv = { set: { ...(codexHome ? { CODEX_HOME: codexHome } : {}), ...cooperationEnv, ...hardwareEnv }, unset: [] };
    const launch = useBridge
      ? buildEnforcedLoginShellLaunch(process.execPath, [
        fileURLToPath(new URL("../../helpers/codex-worker-bridge.mjs", import.meta.url)),
        JSON.stringify({
          preparationMs: performance.now() - preparationStarted,
          ...(input.agentTurn ? { binding: { ...input.agentTurn, ...(selection ? { executionId: selection.executionId } : {}), ...(resume?.mode === "session" ? { expectedThreadId: resume.sessionId } : {}) } } : {}),
          ...(selection ? { selection } : {}),
          ...(selection && cooperationEnv.CLOUDX_COOPERATION_CONTEXT ? { cooperation: {
            contextPath: cooperationEnv.CLOUDX_COOPERATION_CONTEXT, tabId: input.tab.id, executionId: selection.executionId,
            skills: launchTemplate.overlay ? ["cooperation-board", "cooperation-feedback"].map(name => ({
              name, path: cloudxSystemSkillFilePath(launchTemplate.overlay!.rulesSkillsRoot, name)
            })) : []
          } } : {}),
          ...(forks && selection ? { forks: { ...selection, receiptPath: forks.receiptPath,
            resumeArgs: buildCodexRemoteTuiArgs(launchTemplate.args, []) } } : {}),
          ...(selection && work ? { workHealth: {
            tabId: input.tab.id, executionId: selection.executionId, receiptPath: work.receiptPath,
            ...(input.agentTurn ? { workerId: input.agentTurn.workerId, attemptId: input.agentTurn.attemptId } : {}),
            ...(targetedRecovery ? { expectedThreadId: input.tab.nativeWork!.threadId, recovery: true,
              previousError: input.tab.nativeWork?.lastError, previousGoalStatus: input.tab.nativeWork?.goalStatus } : {})
          } } : {}),
          ...(provenanceDirectory ? { workspace: { workspaceId, cwd: await fs.realpath(input.cwd), provenanceDirectory,
            owned: Boolean(input.tab.ownerPluginId), all: resume?.all ?? false, includeNonInteractive: resume?.includeNonInteractive ?? false } } : {}),
          ...(selection && launchTemplate.overlay ? { commandDetails: { tabId: input.tab.id, executionId: selection.executionId, receiptPath: codexCommandDetailsPath(launchTemplate.overlay.codexHome) } } : {}),
          ...(launchTemplate.overlay ? { activity: { receiptPath: agentTurnReceiptPath(launchTemplate.overlay.codexHome) } } : {}),
          startupPicker: resume?.mode === "picker",
          permissions: {
            yoloMode: launchTemplate.args.includes("--yolo"),
            additionalWritableRoots: [
              ...(launchTemplate.overlay ? [launchTemplate.overlay.rulesSkillsRoot] : []),
              ...(cooperationEnv.CLOUDX_COOPERATION_ASSETS ? [cooperationEnv.CLOUDX_COOPERATION_ASSETS] : [])
            ]
          },
          command,
          configurationNotice: launchTemplate.configurationNotice,
          serverArgs: [...CLOUDX_CODEX_CONFIGURATION_ARGS, "app-server", "--listen", "stdio://"],
          tuiArgs: launchArgs
        })
      ], launchTemplate.env, enforced)
      : buildEnforcedLoginShellLaunch(command, launchArgs, launchTemplate.env, enforced);
    if (this.dataDir && selection && this.sources) {
      const status = await readAgentProviderStatus("codex", launchTemplate.env, runCli);
      const source = await this.sources.readBinding(input.tab.id);
      await new AgentLaunchRecords(this.dataDir).record({
        providerId: "codex", tabId: input.tab.id, executionId: selection.executionId,
        command, version: status.version, accountId: codexAgent?.accountId,
        cwd: input.cwd, args: launchArgs, env: launchTemplate.env,
        enforcedEnvironmentKeys: Object.keys(enforced.set),
        configurationPaths: [
          path.join(launchTemplate.overlay!.codexHome, "config.toml"),
          ...(source ? [path.join(source.home, "config.toml")] : []),
          path.join(input.cwd, ".codex", "config.toml"),
        ],
      });
    }
    const execution = await input.prepareTerminalExecution?.(input.tab.id);
    const terminalProcess = await this.factory.spawn(launch.command, launch.args, {
      cwd: input.cwd,
      env: launch.env,
      cols: 100,
      rows: 30,
      ...(execution ? { execution } : {}),
      ...(!input.tab.ownerPluginId ? { sessionId: input.tab.id } : {})
    });
    return new CodexTerminalSession(input.tab, terminalProcess, input.controls, {
      closeOnExit: !input.tab.ownerPluginId && !recovering,
      closeOnExitAfterMs: CODEX_CLOSE_ON_EXIT_GRACE_MS,
      replayBytes: this.replayBytes,
      submitDelayMs: CODEX_SUBMIT_DELAY_MS,
      voiceKind: "codex-terminal",
      providerId: "codex",
      voiceSummary: launchTemplate.voiceSummary,
      templateName: launchTemplate.templateName,
      turnState: launchTemplate.overlay ? () => readAgentTurnState(agentTurnReceiptPath(launchTemplate.overlay!.codexHome)) : undefined,
      nativeTurn: input.agentTurn,
      restoreInput: () => restoredInput,
      observeForks: () => this.observeForks(input, forks, () => restoredInput, value => { restoredInput = value; }),
      initialNativeWork: targetedRecovery && selection ? {
        version: 1, tabId: input.tab.id, executionId: selection.executionId, threadId: input.tab.nativeWork!.threadId,
        updatedAt: new Date().toISOString(), goalStatus: input.tab.nativeWork?.goalStatus, lastError: input.tab.nativeWork?.lastError,
        recoveryStatus: input.tab.nativeWork?.goalStatus && input.tab.nativeWork.goalStatus !== "active" && input.tab.nativeWork.goalStatus !== "complete" ? "awaiting_goal_resume" : "awaiting_turn"
      } : undefined,
      observeNativeWork: work ? listener => work.observe(input.tab.id, restoredInput.codexExecutionId, listener) : undefined,
      commandDetails: launchTemplate.overlay ? () => readCodexCommandDetails(launchTemplate.overlay!.codexHome, input.tab.id, restoredInput.codexExecutionId) : undefined,
      onEnded: () => this.providers?.usage?.ended(input.tab.id),
      observeConversation: () => conversation?.observe(identity => {
        if (identity.selection && (identity.selection.tabId !== input.tab.id || identity.selection.executionId !== restoredInput.codexExecutionId))
          throw new Error("Codex conversation identity belongs to a different tab or execution.");
        restoredInput = { ...restoredInput, resume: { mode: "session", sessionId: identity.sessionId } };
        this.providers?.usage?.conversationStarted(input.tab, "codex", readAgentSelection(restoredInput.agent)?.accountId, identity.sessionId, input.workspaceId);
        return input.controls.setRestoreInput?.(restoredInput);
      }, error => {
        restoredInput = { ...restoredInput, codexIdentityError: error instanceof Error ? error.message : "Codex conversation identity could not be read." };
        delete restoredInput.resume;
        void Promise.resolve().then(() => input.controls.setRestoreInput?.(restoredInput)).catch(error => {
          restoredInput = { ...restoredInput, codexIdentityError: `${restoredInput.codexIdentityError} Restore-state persistence failed: ${error instanceof Error ? error.message : String(error)}` };
        });
      }),
      applyRuntimeContext: async (runtimeContext) => {
        const nextTemplate = templateFromRuntimeContext(runtimeContext);
        const nextLaunchTemplate = await materializeCodexTemplate(nextTemplate, baseEnv, {
          dataDir: this.dataDir,
          tabId: input.tab.id,
          cwd: input.cwd,
          authorizeProjectTrust: input.authorizeProjectTrust,
          resetOverlay: false,
          sources: this.sources,
          authHome
        });
        restoredInput = { ...restoredInput, codexRuntimeContext: runtimeContext };
        await input.controls.setRestoreInput?.(restoredInput);
        return {
          prompt: buildCodexRuntimeUpdatePrompt(nextTemplate, nextLaunchTemplate.overlay),
          voiceSummary: nextLaunchTemplate.voiceSummary,
          templateName: nextLaunchTemplate.templateName,
          templateId: nextTemplate?.template.id
        };
      }
    });
  }

  async restoreSession(input: CreatePluginSessionInput): Promise<PluginSession> {
    return this.cacheLifecycle
      ? this.cacheLifecycle.withProfile(input.tab.id, () => this.restoreSessionNow(input))
      : this.restoreSessionNow(input);
  }

  private async restoreSessionNow(input: CreatePluginSessionInput): Promise<PluginSession> {
    if (!this.factory.attach) throw new Error("Codex terminal reconnection is unavailable.");
    const agent = readAgentSelection(input.initialInput?.agent);
    if (agent?.providerId === "claude") return this.requireClaude().restore(input);
    const terminal = await this.factory.attach(input.tab.id);
    let restoredInput = { ...input.initialInput };
    const runtimeContext = input.initialInput?.codexForkSourceTabId
      ? input.initialInput.codexRuntimeContext as WorkspaceRuntimeContext | undefined : input.runtimeContext;
    let authHome: string | undefined;
    if (this.dataDir) {
      try {
        ({ authHome } = await this.codexAccount(agent));
        const nativeSkillOverrides = input.initialInput?.codexForkSourceTabId && this.sources
          ? await readCodexSkillOverrides(this.sources.viewPath(input.tab.id), { cwd: input.cwd, homeDir: this.env.HOME }) : undefined;
        await materializeCodexTemplate(templateFromRuntimeContext(runtimeContext), { ...this.env }, {
          dataDir: this.dataDir, tabId: input.tab.id, cwd: input.cwd, resetOverlay: false, sources: this.sources, authHome, nativeSkillOverrides
        });
        restoredInput = { ...restoredInput, codexRuntimeContext: runtimeContext,
          ...(nativeSkillOverrides ? { codexNativeSkillOverrides: nativeSkillOverrides } : {}) };
        await input.controls.setRestoreInput?.(restoredInput);
      } catch (error) {
        terminal.detach?.();
        throw error;
      }
    }
    const conversation = this.sources ? new CodexConversationRecovery(this.sources.viewPath(input.tab.id)) : undefined;
    const work = this.sources ? new CodexNativeWorkReceipt(this.sources.viewPath(input.tab.id)) : undefined;
    const forks = this.sources && !input.tab.ownerPluginId
      ? new CodexConversationForks(this.sources.viewPath(input.tab.id)) : undefined;
    let initialNativeWork: CodexNativeWork | undefined;
    try { initialNativeWork = work?.readForExecution(input.tab.id, restoredInput.codexExecutionId); }
    catch { /* An unverified receipt cannot authorize native recovery. */ }
    return new CodexTerminalSession(input.tab, terminal, input.controls, {
      closeOnExit: input.initialInput?.codexRecovered !== true,
      closeOnExitAfterMs: CODEX_CLOSE_ON_EXIT_GRACE_MS,
      replayBytes: this.replayBytes,
      submitDelayMs: CODEX_SUBMIT_DELAY_MS,
      voiceKind: "codex-terminal",
      providerId: "codex",
      voiceSummary: "Existing interactive Codex CLI session.",
      turnState: this.sources ? () => readAgentTurnState(agentTurnReceiptPath(this.sources!.viewPath(input.tab.id))) : undefined,
      restoreInput: () => restoredInput,
      observeForks: () => this.observeForks(input, forks, () => restoredInput, value => { restoredInput = value; }),
      initialNativeWork,
      observeNativeWork: work ? listener => work.observe(input.tab.id, restoredInput.codexExecutionId, listener) : undefined,
      commandDetails: this.sources ? () => readCodexCommandDetails(this.sources!.viewPath(input.tab.id), input.tab.id, restoredInput.codexExecutionId) : undefined,
      onEnded: () => this.providers?.usage?.ended(input.tab.id),
      observeConversation: () => conversation?.observe(identity => {
        if (identity.selection && (identity.selection.tabId !== input.tab.id || identity.selection.executionId !== restoredInput.codexExecutionId))
          throw new Error("Codex conversation identity belongs to a different tab or execution.");
        restoredInput = { ...restoredInput, resume: { mode: "session", sessionId: identity.sessionId } };
        this.providers?.usage?.conversationStarted(input.tab, "codex", readAgentSelection(restoredInput.agent)?.accountId, identity.sessionId, input.workspaceId);
        return input.controls.setRestoreInput?.(restoredInput);
      }, error => {
        restoredInput = { ...restoredInput, codexIdentityError: error instanceof Error ? error.message : "Codex conversation identity could not be read." };
        delete restoredInput.resume;
        void Promise.resolve().then(() => input.controls.setRestoreInput?.(restoredInput)).catch(error => {
          restoredInput = { ...restoredInput, codexIdentityError: `${restoredInput.codexIdentityError} Restore-state persistence failed: ${error instanceof Error ? error.message : String(error)}` };
        });
      }),
      applyRuntimeContext: async (runtimeContext) => {
        const template = templateFromRuntimeContext(runtimeContext);
        const launch = await materializeCodexTemplate(template, { ...this.env }, {
          dataDir: this.dataDir, tabId: input.tab.id, cwd: input.cwd, resetOverlay: false, sources: this.sources, authHome
        });
        restoredInput = { ...restoredInput, codexRuntimeContext: runtimeContext };
        await input.controls.setRestoreInput?.(restoredInput);
        return {
          prompt: buildCodexRuntimeUpdatePrompt(template, launch.overlay),
          voiceSummary: launch.voiceSummary,
          templateName: launch.templateName,
          templateId: template?.template.id
        };
      }
    });
  }

  private observeForks(input: CreatePluginSessionInput, forks: CodexConversationForks | undefined,
    current: () => Record<string, unknown>, update: (value: Record<string, unknown>) => void): CodexForkObservation | undefined {
    return forks?.observe(input.tab.id, current().codexExecutionId,
      fork => this.openFork(input, fork, current, update),
      error => this.reportForkFailure(input, error, current, update));
  }

  private async openFork(input: CreatePluginSessionInput, fork: CodexConversationFork,
    current: () => Record<string, unknown>, update: (value: Record<string, unknown>) => void): Promise<void> {
    const handled = current().codexOpenedForks;
    if (Array.isArray(handled) && handled.includes(fork.sessionId)) return;
    try {
      if (!input.controls.openSiblingTab) throw new Error("Opening a native fork requires CloudX workspace tab controls.");
      if (!this.sources) throw new Error("Opening a native fork requires a bound Codex source.");
      const nativeSkillOverrides = await readCodexSkillOverrides(this.sources.viewPath(input.tab.id), { cwd: input.cwd, homeDir: this.env.HOME });
      await input.controls.openSiblingTab({
        key: fork.sessionId, cwd: fork.cwd,
        initialInput: {
          resume: { mode: "session", sessionId: fork.sessionId },
          agent: current().agent,
          codexForkSourceTabId: input.tab.id,
          codexRuntimeContext: current().codexRuntimeContext,
          codexNativeSkillOverrides: nativeSkillOverrides
        }
      });
    } finally {
      update({ ...current(), codexOpenedForks: [...(Array.isArray(handled) ? handled : []), fork.sessionId].slice(-128) });
      await input.controls.setRestoreInput?.(current());
    }
  }

  private reportForkFailure(input: CreatePluginSessionInput, error: unknown,
    current: () => Record<string, unknown>, update: (value: Record<string, unknown>) => void): void {
    const message = `Could not open the confirmed Codex fork: ${error instanceof Error ? error.message : String(error)}`;
    update({ ...current(), codexForkError: message });
    input.controls.setTabIndicator({ color: "yellow", label: "Fork needs attention", message });
    void Promise.resolve(input.controls.setRestoreInput?.(current())).catch(() => undefined);
  }

  async describeRecovery(input: CreatePluginSessionInput): Promise<{ message: string; conversationId?: string; canResume: boolean; startupFailed?: boolean }> {
    if (readAgentSelection(input.initialInput?.agent)?.providerId === "claude")
      return this.claude?.describeRecovery(input) ?? { message: "Claude conversation recovery is unavailable.", canResume: false };
    const conversation = this.sources ? new CodexConversationRecovery(this.sources.viewPath(input.tab.id)) : undefined;
    try {
      const resume = codexResumeInput(input.initialInput);
      const identity = conversation?.readForExecution(input.tab.id, input.initialInput?.codexExecutionId);
      const conversationId = identity?.sessionId ?? (resume?.mode === "session" ? resume.sessionId : undefined);
      if (!conversationId) {
        if (input.initialInput?.codexExecutionId) return {
          message: "Codex exited before a selected conversation was confirmed. Review the retained terminal output for startup or connection errors. Check Settings → Codex or select a saved session.",
          canResume: false, startupFailed: true
        };
        return { message: "The previous Codex process ended. Its exact conversation ID was not saved. Select a saved session.", canResume: false };
      }
      await this.requireConversation(input.tab.id, conversationId);
      if (!identity?.selection)
        return { message: "The previous Codex process ended. Its current conversation cannot be confirmed from the last recorded ID. Select a saved session.", canResume: false };
      return { message: "The previous Codex process ended. Resume its saved selected conversation in this panel.", conversationId, canResume: true };
    } catch (error) {
      return { message: error instanceof Error ? error.message : "Codex conversation recovery is unavailable.", canResume: false };
    }
  }

  async recoverSession(input: CreatePluginSessionInput): Promise<PluginSession> {
    const resume = codexResumeInput(input.initialInput);
    if (readAgentSelection(input.initialInput?.agent)?.providerId === "claude") await this.requireClaude().assertRecoverable(input);
    else if (resume?.mode === "session" && resume.sessionId) await this.requireConversation(input.tab.id, resume.sessionId, true);
    else if (resume?.mode === "picker") {
      if (!this.sources) throw new Error("The Codex conversation store is unavailable. Check Codex settings before selecting a saved session.");
      const savedSource = await this.sources.readBinding(input.tab.id);
      const source = savedSource ?? await this.sources.resolve();
      await this.sources.assertCurrent(source);
      if (!savedSource) await this.sources.bind(input.tab.id, source);
    } else throw new Error("The exact Codex conversation ID is unavailable. Select a saved session.");
    const { prompt: _prompt, codexRuntimeContext, ...initialInput } = input.initialInput ?? {};
    return this.startSession({
      ...input, initialInput, prepareAgentSession: undefined,
      runtimeContext: isRecord(codexRuntimeContext) ? codexRuntimeContext as WorkspaceRuntimeContext : input.runtimeContext
    }, true);
  }

  async prepareNativeRecovery(input: CreatePluginSessionInput, request: RecoverTabRequest): Promise<CreatePluginSessionInput> {
    if (request.action !== "restart-native" || !this.sources || readAgentSelection(input.initialInput?.agent)?.providerId === "claude")
      throw new Error("Native recovery requires a bound Codex conversation.");
    const home = this.sources.viewPath(input.tab.id);
    const identity = new CodexConversationRecovery(home).readForExecution(input.tab.id, request.executionId);
    const work = new CodexNativeWorkReceipt(home).readForExecution(input.tab.id, request.executionId);
    if (!identity?.selection || !work || request.executionId !== input.initialInput?.codexExecutionId ||
        identity.sessionId !== request.sessionId || work.threadId !== identity.sessionId)
      throw new Error("The selected Codex conversation or execution changed. Refresh this tab before recovering.");
    if (identity.cwd !== input.cwd) throw new Error("The saved Codex conversation workspace differs from this tab. Select the correct workspace before recovering.");
    if (work.turnStatus === "running" || work.turnStatus !== "failed" && work.goalStatus !== "blocked")
      throw new Error("Native recovery requires a stopped failed turn or blocked goal.");
    await this.requireConversation(input.tab.id, identity.sessionId);
    await this.codexAccount(readAgentSelection(input.initialInput?.agent));
    const currentIdentity = new CodexConversationRecovery(home).readForExecution(input.tab.id, request.executionId);
    const currentWork = new CodexNativeWorkReceipt(home).readForExecution(input.tab.id, request.executionId);
    if (!currentIdentity?.selection || currentIdentity.sessionId !== identity.sessionId || currentIdentity.cwd !== identity.cwd ||
        !currentWork || currentWork.threadId !== work.threadId || currentWork.turnId !== work.turnId ||
        currentWork.turnStatus !== work.turnStatus || currentWork.goalStatus !== work.goalStatus)
      throw new Error("The native conversation changed while recovery was prepared. Refresh this tab before recovering.");
    return { ...input, tab: { ...input.tab, nativeWork: work }, initialInput: {
      ...input.initialInput, resume: { mode: "session", sessionId: identity.sessionId }, codexNativeRecovery: true
    } };
  }

  async ownershipAvailability(input: CreatePluginSessionInput): Promise<DirectoryOwnershipAvailability> {
    if (!this.sources || !this.factory.attach) return { status: "unavailable", reason: "Codex source or process inspection is unavailable." };
    try {
      const terminal = await this.factory.attach(input.tab.id);
      let ended = false;
      const unsubscribe = terminal.onExit(() => { ended = true; });
      // The broker replays its saved exit before the subscription's next microtask.
      await Promise.resolve();
      unsubscribe();
      terminal.detach?.();
      if (!ended) return { status: "unavailable", reason: "The Codex process is still active." };
    } catch (error) {
      if (!(error instanceof PluginSessionMissingError)) return { status: "unavailable", reason: "Confirm the Codex process ended before inspecting ownership." };
    }
    return this.sources.ownershipAvailability(input.tab.id);
  }

  async previewOwnership(input: CreatePluginSessionInput): Promise<DirectoryOwnershipPreview> {
    if (!this.sources) throw new Error("The Codex conversation store is unavailable. Check Codex settings before reconciling its ownership.");
    return this.sources.previewOwnership(input.tab.id);
  }

  async reconcileOwnership(input: CreatePluginSessionInput, request: DirectoryOwnershipReconciliation): Promise<void> {
    if (!this.sources) throw new Error("The Codex conversation store is unavailable. Check Codex settings before reconciling its ownership.");
    await this.sources.reconcileOwnership(input.tab.id, request);
  }

  async prepareAgentSwitch(input: CreatePluginSessionInput, request: AgentSwitchRequest): Promise<Record<string, unknown>> {
    if (!this.providers) throw new Error("Agent accounts are unavailable in this CloudX instance.");
    return prepareAgentSwitch({
      cwd: input.cwd,
      initialInput: input.initialInput,
      accounts: this.providers.accounts,
      transcriptPath: (providerId, sessionId) => providerId === "claude" ? this.requireClaude().transcriptPath(sessionId) : this.codexTranscriptPath(input.tab.id, sessionId)
    }, request);
  }

  private async codexTranscriptPath(tabId: string, sessionId: string): Promise<string> {
    if (!this.sources) throw new Error("The Codex conversation store is unavailable.");
    const source = await this.sources.readBinding(tabId) ?? await this.sources.resolve();
    return findCodexTranscript(sessionId, source.home);
  }

  private requireClaude(): ClaudeTerminal {
    if (!this.claude) throw new Error("Claude tabs need the CloudX data directory and account store.");
    return this.claude;
  }

  // Codex tabs use the selected account, else the default Codex account, else
  // the shared Codex home as before accounts existed.
  private async codexAccount(agent: AgentSelection | undefined): Promise<{ authHome?: string; agent?: AgentSelection }> {
    if (!this.providers) return {};
    if (!agent?.accountId && !await this.providers.accounts.hasAccount("codex")) return {};
    const account = await this.providers.accounts.resolve("codex", agent?.accountId);
    return { authHome: this.providers.accounts.home(account), agent: { providerId: "codex", accountId: account.id } };
  }

  private async requireConversation(tabId: string, conversationId: string, bindExplicitSelection = false): Promise<void> {
    if (!this.sources) throw new Error("The Codex conversation store is unavailable. Select a saved session after checking Codex settings.");
    const savedSource = await this.sources.readBinding(tabId);
    if (!savedSource && !bindExplicitSelection) throw new Error("The saved Codex launch context is unavailable. Select a saved session after checking Codex settings.");
    const source = savedSource ?? await this.sources.resolve();
    await this.sources.assertCurrent(source);
    await new CodexConversationRecovery(this.sources.viewPath(tabId)).requireTranscript(conversationId, source.home);
    if (!savedSource) await this.sources.bind(tabId, source);
  }
}

export function buildCodexRemoteTuiArgs(configurationArgs: readonly string[], sessionArgs: readonly string[]): string[] {
  // Permission overrides belong to the backend: the remote TUI rejects /resume when they are also passed as CLI flags.
  const args: string[] = [];
  for (let index = 0; index < configurationArgs.length; index++) {
    const argument = configurationArgs[index]!;
    if (argument === "--add-dir") { index++; continue; }
    if (argument !== "--yolo") args.push(argument);
  }
  return [...args, ...sessionArgs];
}

export function buildCodexLaunchArgs(baseArgs: string[], initialInput?: Record<string, unknown>): string[] {
  const resume = codexResumeInput(initialInput);
  const prompt = initialInput?.prompt;
  const model = initialInput?.model;
  const reasoningEffort = initialInput?.reasoningEffort;
  if (model !== undefined && (typeof model !== "string" || !MODEL_ID_PATTERN.test(model))) throw new Error("Codex model must be a nonempty model identifier of at most 128 characters.");
  if (reasoningEffort !== undefined && !CODEX_REASONING_EFFORTS.some(effort => effort === reasoningEffort)) throw new Error(`Codex reasoning effort must be one of: ${CODEX_REASONING_EFFORTS.join(", ")}.`);
  if (prompt !== undefined && (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0"))) throw new Error("Codex initial prompt must be a non-empty string without null bytes.");
  if (prompt !== undefined && resume && resume.mode !== "session") throw new Error("An initial prompt with resume requires an exact session id.");
  const args = [...baseArgs];
  if (model !== undefined) args.push("--model", model as string);
  if (reasoningEffort !== undefined) args.push("--config", `model_reasoning_effort="${reasoningEffort}"`);
  if (!resume) {
    return prompt === undefined ? args : [...args, "--", prompt as string];
  }
  args.push("resume");
  if (resume.mode === "last") {
    args.push("--last");
  }
  if (resume.mode !== "session" && resume.all) {
    args.push("--all");
  }
  if (resume.mode !== "session" && resume.includeNonInteractive) {
    args.push("--include-non-interactive");
  }
  if (resume.mode === "session") {
    args.push(resume.sessionId!);
  }
  if (prompt !== undefined) args.push("--", prompt as string);
  return args;
}

function shortSessionLabel(sessionId: string | undefined): string {
  const value = sessionId?.trim();
  if (!value) {
    return "session";
  }
  return value.length > 12 ? `${value.slice(0, 8)}...` : value;
}

export function templateFromRuntimeContext(runtimeContext: WorkspaceRuntimeContext | undefined): ResolvedPersonalityTemplate | undefined {
  const rulesSkillsRuntime = runtimeContext?.pluginRuntime?.[RULES_SKILLS_PLUGIN_ID];
  const personalityTemplate = rulesSkillsRuntime?.personalityTemplate;
  if (!isResolvedPersonalityTemplate(personalityTemplate)) {
    return undefined;
  }
  return personalityTemplate;
}

function isResolvedPersonalityTemplate(value: unknown): value is ResolvedPersonalityTemplate {
  if (!isRecord(value) || !isPersonalityTemplate(value.template) || !Array.isArray(value.rules) || !Array.isArray(value.skills)) {
    return false;
  }
  return value.rules.every(isRule) && value.skills.every(isSkill);
}

function isPersonalityTemplate(value: unknown): value is ResolvedPersonalityTemplate["template"] {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    (value.color === "green" || value.color === "yellow" || value.color === "red") &&
    Array.isArray(value.ruleIds) &&
    value.ruleIds.every((ruleId) => typeof ruleId === "string") &&
    Array.isArray(value.skillIds) &&
    value.skillIds.every((skillId) => typeof skillId === "string")
  );
}

function isRule(value: unknown): value is ResolvedPersonalityTemplate["rules"][number] {
  return isRecord(value) && typeof value.id === "string" && typeof value.description === "string" && typeof value.text === "string";
}

function isSkill(value: unknown): value is ResolvedPersonalityTemplate["skills"][number] {
  return isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && typeof value.description === "string" && (value.instructions === undefined || typeof value.instructions === "string");
}

export interface MaterializedCodexTemplate {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  overlay?: CodexHomeOverlay;
  voiceSummary: string;
  templateName?: string;
  configurationNotice?: string;
}

export interface MaterializeCodexTemplateOptions extends PluginSessionLaunchOptions {
  dataDir?: string;
  tabId?: string;
  cwd?: string;
  resetOverlay?: boolean;
  sources?: CodexStateSources;
  authHome?: string;
  nativeSkillOverrides?: CodexSkillOverride[];
  runCli?: AgentCliRunner;
}

export async function materializeCodexTemplate(
  resolved: ResolvedPersonalityTemplate | undefined,
  baseEnv: NodeJS.ProcessEnv,
  options: MaterializeCodexTemplateOptions = {}
): Promise<MaterializedCodexTemplate> {
  const env = buildToolEnv(baseEnv);
  const args: string[] = [...CLOUDX_CODEX_DEFAULT_ARGS];
  const dataDir = options.dataDir;
  if (options.authorizeProjectTrust && (!dataDir || !options.tabId)) throw new Error("Project trust requires an isolated Codex overlay.");
  const trustedProjectPath = await options.authorizeProjectTrust?.();
  const sources = options.sources ?? (dataDir ? new CodexStateSources(dataDir, baseEnv) : undefined);
  const bound = sources && options.tabId ? await sources.readBinding(options.tabId) : undefined;
  if (options.resetOverlay === false && sources && !bound) throw new Error("Codex launch source binding is missing.");
  const source = sources ? bound ?? await sources.resolve() : undefined;
  const command = resolveAssistantCommand(env, "codex");
  const sourceConfig = sources && source ? await sources.readConfig(source) : undefined;
  const legacyKeys = sourceConfig ? legacyCodexConfigKeys(sourceConfig) : [];
  const configurationNotice = legacyKeys.length
    ? `CloudX: ${path.join(source!.home, "config.toml")} contains legacy settings (${legacyKeys.join(", ")}). Selected executable: ${command}; Codex ${await (options.runCli ? readPreparedCodexVersion(command, env, options.runCli) : readCodexVersion(command, { env }))}. Review the source correction in Settings → Codex; this tab's generated config is rebuilt from that source.`
    : undefined;
  if (!env.CODEX_SQLITE_HOME?.trim()) env.CODEX_SQLITE_HOME = source?.home ?? path.resolve(resolveCodexHome(baseEnv));
  const overlay = dataDir && options.tabId
    ? await materializeCodexHomeOverlay({ dataDir, tabId: options.tabId, resolved, baseEnv: env, cwd: options.cwd, trustedProjectPath, resetCodexHome: options.resetOverlay, sources: sources!, source: source!, authHome: options.authHome, nativeSkillOverrides: options.nativeSkillOverrides })
    : undefined;
  if (overlay) {
    if (!overlay.yoloMode) args.splice(args.indexOf("--yolo"), 1);
    env.CODEX_HOME = overlay.codexHome;
    env.CLOUDX_RULES_SKILLS_DIR = overlay.rulesSkillsRoot;
    env.CLOUDX_PERSONALITY_INJECTION = "codex-home-overlay";
    env.CLOUDX_SYSTEM_RULE_IDS = overlay.systemRules.map((rule) => rule.id).join(",");
    args.push("--add-dir", overlay.rulesSkillsRoot);
    if (overlay.configProfile) args.push("--profile", overlay.configProfile);
  }
  if (resolved) {
    env.CLOUDX_PERSONALITY_TEMPLATE_ID = resolved.template.id;
    env.CLOUDX_PERSONALITY_TEMPLATE_NAME = resolved.template.name;
    env.CLOUDX_ENABLED_RULE_IDS = resolved.template.ruleIds.join(",");
    env.CLOUDX_ENABLED_SKILL_IDS = resolved.template.skillIds.join(",");
  }
  if (sources && source) await sources.assertCurrent(source);
  return {
    command,
    args,
    env,
    overlay,
    voiceSummary: resolved?.template.name ? `Interactive Codex CLI terminal using the ${resolved.template.name} template.` : "Interactive Codex CLI terminal. Send natural-language coding instructions here.",
    templateName: resolved?.template.name,
    configurationNotice,
  };
}

export function buildCodexRuntimeUpdatePrompt(resolved: ResolvedPersonalityTemplate | undefined, overlay: CodexHomeOverlay | undefined): string {
  const lines = [
    "CloudX rules/skills update for this running Codex session.",
    "",
    "Apply the following CloudX template state to all future turns in this session. This update supersedes all earlier CloudX rules/skills update messages; ignore CloudX rules or skills from earlier updates when they are not listed below. Do not restart, exit, modify files, or run commands because of this update alone."
  ];

  if (!resolved) {
    lines.push("", "No CloudX personality template is currently active for this tab.");
  } else {
    lines.push("", `Active template: ${resolved.template.name} (${resolved.template.id})`, `Template source: ${resolved.source}`, "", "Active rules:");
    if (resolved.rules.length === 0) {
      lines.push("- No CloudX rules are enabled.");
    } else {
      lines.push(...resolved.rules.map((rule) => `- ${rule.text}`));
    }

    lines.push("", "Active user skills:");
    if (resolved.skills.length === 0) {
      lines.push("- No user CloudX skills are enabled by this template.");
    } else {
      lines.push(...resolved.skills.map((skill) => `- $${skill.id}: ${skill.name} - ${skill.description}${skillPathSuffix(overlay, skill.id, false)}`));
    }
  }

  const systemRules = overlay?.systemRules ?? CLOUDX_SYSTEM_RULES;
  lines.push("", "CloudX system rules:");
  if (systemRules.length === 0) {
    lines.push("- No CloudX system rules are enabled.");
  } else {
    lines.push(...systemRules.map((rule) => `- ${rule.text}`));
  }

  lines.push("", "CloudX system skills:");
  lines.push(...(overlay?.systemSkills ?? CLOUDX_SYSTEM_SKILLS).map((skill) => `- $${skill.id}: ${skill.name} - ${skill.description}${skillPathSuffix(overlay, skill.id, true)}`));
  lines.push(
    "",
    "Documentation lookup rule: before answering any factual, research, recipe, recommendation, troubleshooting, summary, or source-grounded question, use $documentation-search and query the local CloudX documentation archive first. Only move to web or model memory after that local search is absent, stale, or insufficient.",
    "Skill loading rule: prefer using the listed CloudX skills whenever they fit the user's task. If the user invokes one with $skill-name, or if a task clearly matches a listed skill, read that skill's SKILL.md before acting. Treat the listed CloudX skills as available even if the Codex TUI skill list has not refreshed.",
    "Acknowledge this update briefly and wait for the user's next instruction."
  );

  return lines.join("\n");
}

function skillPathSuffix(overlay: CodexHomeOverlay | undefined, skillId: string, system: boolean): string {
  if (!overlay) {
    return "";
  }
  const skillPath = system ? cloudxSystemSkillFilePath(overlay.rulesSkillsRoot, skillId) : cloudxSkillFilePath(overlay.rulesSkillsRoot, skillId);
  return ` (${skillPath})`;
}

function terminalActions(options: { enterTextDescription: string; enterTextHandlesUnhandledVoice?: boolean }): PluginActionDefinition[] {
  return [
    {
      name: "enter_text",
      description: options.enterTextDescription,
      voiceExposed: true,
      automationExposed: true,
      automationSafety: "external",
      defaultForVoice: true,
      handlesUnhandledVoice: options.enterTextHandlesUnhandledVoice,
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Text to type into the terminal." },
          submit: { type: "boolean", description: "Whether to press Enter after typing.", default: false }
        },
        required: ["text"],
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          typed: { type: "number", description: "Number of characters typed." },
          submitted: { type: "boolean", description: "True when Enter was sent after typing." }
        },
        additionalProperties: false
      }
    },
    {
      name: "send_key",
      description: "Send a supported control key to the terminal.",
      voiceExposed: true,
      automationExposed: true,
      automationSafety: "write",
      inputSchema: {
        type: "object",
        properties: {
          key: { type: "string", enum: ["enter", "escape", "tab", "ctrl-c"], description: "Supported control key to send.", default: "enter" }
        },
        required: ["key"],
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          key: { type: "string", enum: ["enter", "escape", "tab", "ctrl-c"], description: "Control key that was sent." }
        },
        additionalProperties: false
      }
    },
    {
      name: "resize",
      description: "Resize the terminal PTY.",
      voiceExposed: false,
      inputSchema: {
        type: "object",
        properties: {
          cols: { type: "number" },
          rows: { type: "number" }
        },
        required: ["cols", "rows"],
        additionalProperties: false
      }
    },
    {
      name: "stop",
      description: "Stop the running terminal process.",
      voiceExposed: true,
      automationExposed: true,
      automationSafety: "destructive",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: {
          stopped: { type: "boolean", description: "True when the stop request was sent." }
        },
        additionalProperties: false
      }
    }
  ];
}

function codexReadinessAction(): PluginActionDefinition {
  return {
    name: "wait_until_ready",
    description: "Wait until an interactive Codex terminal is ready to receive the next prompt.",
    voiceExposed: false,
    automationExposed: true,
    automationSafety: "read",
    inputSchema: {
      type: "object",
      properties: {
        timeoutMs: { type: "number", description: "Maximum time to wait for Codex readiness.", default: CODEX_READY_TIMEOUT_MS },
        quietMs: { type: "number", description: "Required terminal-output quiet time before the terminal is treated as ready.", default: CODEX_READY_QUIET_MS }
      },
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      properties: {
        ready: { type: "boolean", description: "True when the target Codex terminal is ready." },
        state: { type: "string", enum: ["ready"], description: "Final readiness state." },
        reason: { type: "string", description: "Reason the terminal became ready." },
        waitedMs: { type: "number", description: "Elapsed wait time in milliseconds." }
      },
      additionalProperties: false
    }
  };
}

interface TerminalSessionOptions {
  providerId?: "codex" | "claude";
  closeOnExit: boolean;
  closeOnExitAfterMs?: number;
  replayBytes?: number;
  submitDelayMs?: number;
  readyQuietMs?: number;
  voiceKind?: "codex-terminal" | "standard-terminal" | "terminal";
  voiceSummary?: string;
  templateName?: string;
  nativeTurn?: PluginSessionLaunchOptions["agentTurn"];
  // Command that leaves the agent's TUI after a finished Forge turn, and the
  // agent name shown with its final response. Both default to Codex.
  exitCommand?: string;
  agentLabel?: string;
  // Reports whether the agent is working on a turn, from its turn receipt.
  turnState?(): AgentTurnState | undefined;
  // Called once when the agent process has ended or was stopped.
  onEnded?(): void;
  restoreInput?(): Record<string, unknown>;
  commandDetails?(): Promise<CodexCommandDetailsSnapshot>;
  observeConversation?(): (() => void) | undefined;
  observeForks?(): CodexForkObservation | undefined;
  initialNativeWork?: CodexNativeWork;
  observeNativeWork?(listener: (work: CodexNativeWork | undefined) => void): () => void;
  applyRuntimeContext?(runtimeContext?: WorkspaceRuntimeContext): Promise<CodexRuntimeContextUpdate> | CodexRuntimeContextUpdate;
}

interface CodexRuntimeContextUpdate {
  prompt: string;
  voiceSummary: string;
  templateName?: string;
  templateId?: string;
}

export interface TerminalCommandFinishEvent {
  exitCode?: number;
  sequence: 133 | 633;
}

interface CodexProgramStatusEvent {
  sequence: 7501;
  state: "idle" | "working" | "blocked" | "done" | "error";
}

type TerminalIntegrationEvent = TerminalCommandFinishEvent | CodexProgramStatusEvent;

export type TerminalReadinessState = "starting" | "busy" | "ready" | "closed";

interface TerminalReadinessSnapshot {
  state: TerminalReadinessState;
  reason: string;
  changedAt: number;
}

interface TerminalWaitUntilReadyOptions {
  timeoutMs: number;
  quietMs: number;
  signal?: AbortSignal;
}

export class TerminalIntegrationParser {
  private buffer = "";

  push(data: string): TerminalIntegrationEvent[] {
    this.buffer += data;
    const events: TerminalIntegrationEvent[] = [];

    while (true) {
      const oscStart = this.buffer.indexOf("\u001b]");
      if (oscStart === -1) {
        this.buffer = this.buffer.slice(-1);
        return events;
      }
      if (oscStart > 0) {
        this.buffer = this.buffer.slice(oscStart);
      }

      const belEnd = this.buffer.indexOf("\u0007", 2);
      const stEnd = this.buffer.indexOf("\u001b\\", 2);
      const terminator = firstTerminator(belEnd, stEnd);
      if (!terminator) {
        if (this.buffer.length > MAX_OSC_SEQUENCE_CHARS) {
          this.buffer = "";
        }
        return events;
      }

      const payload = this.buffer.slice(2, terminator.index);
      this.buffer = this.buffer.slice(terminator.index + terminator.length);
      const event = parseTerminalIntegrationPayload(payload);
      if (event) {
        events.push(event);
      }
    }
  }
}

export class CodexTerminalSession implements PluginSession {
  private screen = new TerminalScreen();
  private mirrorRecovery?: Promise<void>;
  private mirrorRebuilds = 0;
  private mirrorFailure?: string;
  private mirrorResize?: { cols: number; rows: number };
  private readonly mirrorAttachments = new Set<{
    listener: (data: string) => void;
    onScreen?: (screen: TerminalScreenSnapshot) => void;
    dispose: () => void;
    active: boolean;
  }>();
  private readonly producer?: TerminalProducer;
  private releaseScreenProgress: (() => void) | undefined;
  private outputPaused = false;
  private recentOutput = "";
  private failureOutput = "";
  private bridgeFailure: string | undefined;
  private stopped = false;
  private finishing = false;
  private status: WorkspaceTab["status"];
  private statusMessage: string | undefined;
  private readiness: TerminalReadinessSnapshot = { state: "starting", reason: "Waiting for terminal output.", changedAt: Date.now() };
  private readonly replayBytes: number;
  private readonly startedAt = Date.now();
  private readonly terminalIntegrationParser = new TerminalIntegrationParser();
  private codexBusy = false;
  private readonly statusListeners = new Set<(status: WorkspaceTab["status"], message?: string) => void>();
  private readonly readinessListeners = new Set<() => void>();
  private readonly pendingSubmitTimers = new Set<ReturnType<typeof setTimeout>>();
  private readyQuietTimer: ReturnType<typeof setTimeout> | undefined;
  private lastOutputAt = 0;
  private terminalClosed = false;
  private readonly terminalSubscriptions: Array<() => void> = [];
  private stopObservingConversation: (() => void) | undefined;
  private forkObservation: CodexForkObservation | undefined;
  private stopObservingNativeWork: (() => void) | undefined;
  private nativeWorkState: CodexNativeWork | undefined;
  private readonly nativeWorkListeners = new Set<(work: CodexNativeWork | undefined) => void>();

  constructor(
    public readonly tab: WorkspaceTab,
    private readonly terminalProcess: TerminalProcess,
    private readonly controls: PluginTabControls = noopControls,
    private readonly options: TerminalSessionOptions = { closeOnExit: false }
  ) {
    this.status = tab.status;
    this.replayBytes = options.replayBytes ?? DEFAULT_TERMINAL_REPLAY_BYTES;
    this.stopObservingConversation = options.observeConversation?.();
    this.forkObservation = options.observeForks?.();
    this.nativeWorkState = options.initialNativeWork;
    this.stopObservingNativeWork = options.observeNativeWork?.(work => {
      this.nativeWorkState = work;
      for (const listener of this.nativeWorkListeners) listener(work);
    });
    if ("pauseOutput" in terminalProcess && typeof terminalProcess.pauseOutput === "function"
      && "resumeOutput" in terminalProcess && typeof terminalProcess.resumeOutput === "function") {
      this.producer = terminalProcess as TerminalProducer;
    }
    this.installScreenProgress();
    let screenRestored = !this.terminalProcess.onScreen;
    this.terminalSubscriptions.push(this.terminalProcess.onData((data) => {
      if (screenRestored) this.writeScreen(data);
      this.lastOutputAt = Date.now();
      this.recentOutput = trimRecentOutput(`${this.recentOutput}${data}`, this.replayBytes);
      this.failureOutput += data;
      for (const failure of stripVTControlCharacters(this.failureOutput).matchAll(/CloudX native worker bridge: ([^\r\n]{1,1024})/gu)) {
        this.bridgeFailure = failure[1]?.trim();
      }
      this.failureOutput = trimRecentOutput(this.failureOutput, 4096);
      for (const event of this.terminalIntegrationParser.push(data)) {
        if (event.sequence === 7501) {
          this.codexBusy = event.state === "working" || event.state === "blocked";
          this.clearReadyQuietTimer();
          this.setReadiness(this.codexBusy ? "busy" : "ready", `Codex reported ${event.state}.`);
        } else {
          this.recordCommandFinish(event.exitCode);
          if (!this.codexBusy) {
            this.clearReadyQuietTimer();
            this.setReadiness("ready", "Shell integration reported command completion.");
          }
        }
      }
      if (this.readiness.state === "starting" || this.readiness.state === "busy") {
        this.scheduleReadyAfterQuietOutput();
      }
    }));
    const screenSubscription = this.terminalProcess.onScreen?.((screen) => {
      this.screen.restore(screen);
      screenRestored = true;
    });
    if (screenSubscription) this.terminalSubscriptions.push(screenSubscription);
    this.terminalSubscriptions.push(this.terminalProcess.onExit((event) => {
      this.stopObservingConversation?.();
      const pendingForks = this.forkObservation?.finish();
      this.stopObservingNativeWork?.();
      this.terminalClosed = true;
      this.clearPendingSubmitTimers();
      this.clearReadyQuietTimer();
      this.setReadiness("closed", "Terminal process exited.");
      const completed = event.exitCode === 0 && !event.signal && !event.reason;
      if (this.finishing && !this.stopped) {
        this.setStatus(completed ? "completed" : "failed", completed ? "Codex turn completed." : `Codex exited ${event.signal ? `from signal ${event.signal}` : `with code ${event.exitCode}`} during completion.`);
        return;
      }
      if (this.stopped) {
        this.setStatus("stopped", "Terminal was stopped.");
        return;
      }
      if (event.reason === "broker-shutdown") {
        this.setStatus("failed", "The terminal broker stopped the process. Recover this panel to continue.");
        return;
      }
      if (this.options.closeOnExit) {
        const message = completed ? "Codex exited cleanly." : this.withBridgeFailure(`Codex exited ${event.signal ? `from signal ${event.signal}` : `with code ${event.exitCode}`}.`);
        const closeAfterMs = this.options.closeOnExitAfterMs ?? 0;
        if (completed && Date.now() - this.startedAt >= closeAfterMs) {
          if (pendingForks) void pendingForks.then(() => this.controls.closeTab(message));
          else this.controls.closeTab(message);
          return;
        }
        this.setStatus(completed ? "completed" : "failed", message);
        return;
      }
      if (completed) {
        this.setStatus("completed", "Terminal exited cleanly.");
      } else {
        this.setStatus("failed", this.withBridgeFailure(`Terminal exited ${event.signal ? `from signal ${event.signal}` : `with code ${event.exitCode}`}.`));
      }
    }));
    const disconnect = this.terminalProcess.onDisconnect?.((error) => {
      this.clearPendingSubmitTimers();
      this.clearReadyQuietTimer();
      this.setReadiness("closed", error.message);
      this.setStatus("failed", error.message);
    });
    if (disconnect) this.terminalSubscriptions.push(disconnect);
  }

  onData(listener: (data: string) => void): () => void {
    return this.terminalProcess.onData(listener);
  }

  private withBridgeFailure(exitMessage: string): string {
    return this.bridgeFailure ? `${exitMessage} ${this.bridgeFailure}` : exitMessage;
  }

  restoreInput(): Record<string, unknown> | undefined {
    return this.options.restoreInput?.();
  }

  nativeWork(): CodexNativeWork | undefined {
    return this.nativeWorkState;
  }

  onNativeWorkChange(listener: (work: CodexNativeWork | undefined) => void): () => void {
    this.nativeWorkListeners.add(listener);
    return () => this.nativeWorkListeners.delete(listener);
  }

  hasExited(): boolean {
    return this.terminalClosed;
  }

  async attachTerminal(listener: (data: string) => void, onScreen?: (screen: TerminalScreenSnapshot) => void) {
    if (this.mirrorFailure) throw new Error(this.mirrorFailure);
    const screen = this.screen;
    const attached = await screen.attach(listener);
    if (screen !== this.screen) {
      attached.dispose();
      throw new Error("The terminal mirror changed during attachment. Reconnect to load its current screen.");
    }
    const attachment = { listener, onScreen, dispose: attached.dispose, active: true };
    this.mirrorAttachments.add(attachment);
    return { screen: attached.screen, dispose: () => {
      attachment.active = false;
      attachment.dispose();
      this.mirrorAttachments.delete(attachment);
    } };
  }

  terminalDiagnostics(): TerminalMirrorDiagnostics {
    const work = this.nativeWorkState;
    const error = work?.lastError;
    const errorState = !error ? "none" : work?.incidentResolvedByTurnId ? "resolved"
      : work?.turnStatus === "completed" || error.turnId && error.turnId !== work?.turnId ? "historical"
      : error.kind === "retry" && work?.turnStatus === "running" ? "retrying" : "unresolved";
    return { tabId: this.tab.id, recoverable: Boolean(this.terminalProcess.recoverScreen) && this.terminalProcess.canRecoverScreen?.() === true && !this.terminalClosed,
      recovering: Boolean(this.mirrorRecovery), rebuilds: this.mirrorRebuilds, screen: { ...this.screen.diagnostics(), ...(this.mirrorFailure ? { failure: this.mirrorFailure } : {}) },
      native: { turnStatus: work?.turnStatus ?? null, goalStatus: work?.goalStatus ?? null,
        errorState, errorCode: error?.code ?? null, errorKind: error?.kind ?? null } };
  }

  rebuildTerminalMirror(): Promise<void> {
    if (this.mirrorRecovery) return this.mirrorRecovery;
    if (this.terminalClosed || !this.terminalProcess.recoverScreen) return Promise.reject(new Error("This terminal has no running broker mirror to rebuild."));
    const resizeAtRequest = this.mirrorResize;
    const restored: Promise<unknown>[] = [];
    this.mirrorRecovery = this.terminalProcess.recoverScreen(snapshot => {
      if (this.terminalClosed) throw new Error("The terminal closed during mirror recovery.");
      const previous = this.screen;
      this.screen = new TerminalScreen(snapshot.cols, snapshot.rows);
      this.mirrorFailure = undefined;
      this.screen.restore(snapshot);
      if (this.mirrorResize && this.mirrorResize !== resizeAtRequest) this.screen.resize(this.mirrorResize.cols, this.mirrorResize.rows);
      this.installScreenProgress();
      previous.discard();
      this.mirrorRebuilds += 1;
      for (const attachment of this.mirrorAttachments) {
        attachment.dispose();
        restored.push(this.screen.attach(attachment.listener, current => {
          if (attachment.active) {
            if (attachment.onScreen) attachment.onScreen(current);
            else attachment.listener(`\x1bc${current.data}`);
          }
        }).then(next => {
          if (attachment.active) attachment.dispose = next.dispose;
          else next.dispose();
        }).catch(error => { attachment.active = false; this.mirrorAttachments.delete(attachment); throw error; }));
      }
      restored.push(this.screen.flush());
    }).then(() => Promise.all(restored)).then(() => undefined).finally(() => { this.mirrorRecovery = undefined; });
    return this.mirrorRecovery;
  }

  write(data: string): void {
    this.terminalProcess.write(data);
  }

  resize(cols: number, rows: number): void {
    const dimensions = [requireTerminalDimension(cols, "cols"), requireTerminalDimension(rows, "rows")] as const;
    if (!this.terminalClosed) {
      this.mirrorResize = { cols: dimensions[0], rows: dimensions[1] };
      this.screen.resize(...dimensions);
      this.terminalProcess.resize(...dimensions);
    }
  }

  stop(): void {
    this.stopObservingConversation?.();
    this.forkObservation?.stop();
    this.stopObservingNativeWork?.();
    this.stopped = true;
    this.terminalClosed = true;
    this.clearPendingSubmitTimers();
    this.clearReadyQuietTimer();
    this.terminalProcess.kill();
    this.screen.dispose();
    this.setReadiness("closed", "Terminal was stopped.");
    this.setStatus("stopped", "Terminal was stopped.");
  }

  detach(): void {
    if (!this.terminalProcess.detach) throw new Error("This terminal cannot survive server shutdown.");
    this.stopObservingConversation?.();
    this.forkObservation?.stop();
    this.stopObservingNativeWork?.();
    this.clearPendingSubmitTimers();
    this.clearReadyQuietTimer();
    for (const unsubscribe of this.terminalSubscriptions) unsubscribe();
    this.terminalProcess.detach();
    this.screen.dispose();
  }

  async terminate(): Promise<void> {
    await this.stopTerminal();
    await this.screen.dispose();
  }

  private async finishTerminal(threadId: string, turnId: string): Promise<void> {
    const binding = this.options.nativeTurn;
    if (!binding) throw new Error("This terminal has no owned native Codex turn.");
    const receipt = await readNativeTurnArtifact(binding.receiptPath);
    if (!isForgeTurnCompletion(receipt) || receipt.workerId !== binding.workerId || receipt.attemptId !== binding.attemptId || receipt.threadId !== threadId || receipt.turnId !== turnId || receipt.status !== "completed")
      throw new Error("The owned native Codex turn has not completed successfully.");
    if (this.stopped) throw new Error("Codex completion was cancelled.");
    this.finishing = true;
    this.clearPendingSubmitTimers();
    this.clearReadyQuietTimer();
    if (!this.terminalClosed) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { unsubscribe(); reject(new Error("Codex did not finish its visible conversation before the shutdown deadline.")); }, 5_000);
        const unsubscribe = this.terminalProcess.onExit(event => {
          clearTimeout(timer);
          unsubscribe();
          if (this.stopped) reject(new Error("Codex completion was cancelled."));
          else if (event.exitCode === 0 && !event.signal && !event.reason) resolve();
          else reject(new Error(`Codex exited ${event.signal ? `from signal ${event.signal}` : `with code ${event.exitCode}`} during completion.`));
        });
        // Leave through the native TUI before releasing its supervised process tree.
        this.terminalProcess.write(`\u0015\u001b[200~${this.options.exitCommand ?? "/quit"}\u001b[201~`);
        this.submit();
      });
    }
    await this.terminalProcess.terminate();
    const final = await readNativeTurnArtifact(`${binding.receiptPath}.final.json`);
    if (isRecord(final) && final.workerId === receipt.workerId && final.attemptId === receipt.attemptId && final.threadId === receipt.threadId && final.turnId === receipt.turnId && typeof final.text === "string") {
      const output = `\r\n${this.options.agentLabel ?? "Codex"} final response:\r\n${final.text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n/g, "\r\n")}\r\n`;
      this.recentOutput = trimRecentOutput(this.recentOutput + output, this.replayBytes);
      this.writeScreen(output);
    }
    await this.screen.flush();
    if (this.stopped) throw new Error("Codex completion was cancelled.");
    this.terminalClosed = true;
    this.stopObservingConversation?.();
    this.forkObservation?.stop();
    this.stopObservingNativeWork?.();
    this.setReadiness("closed", "Codex turn completed.");
    this.setStatus("completed", "Codex turn completed.");
  }

  private async stopTerminal(): Promise<void> {
    const wasStopped = this.stopped;
    this.stopped = true;
    this.clearPendingSubmitTimers();
    this.clearReadyQuietTimer();
    try {
      await this.terminalProcess.terminate();
    } catch (error) {
      this.stopped = wasStopped;
      throw error;
    }
    this.terminalClosed = true;
    this.stopObservingConversation?.();
    await this.forkObservation?.finish();
    this.stopObservingNativeWork?.();
    this.setReadiness("closed", "Terminal was stopped.");
    this.setStatus("stopped", "Terminal was stopped.");
  }

  async applyRuntimeContext(runtimeContext?: WorkspaceRuntimeContext): Promise<Record<string, unknown>> {
    if (!this.options.applyRuntimeContext) {
      return { applied: false };
    }
    const update = await this.options.applyRuntimeContext(runtimeContext);
    this.options.voiceSummary = update.voiceSummary;
    this.options.templateName = update.templateName;
    this.markBusy("Runtime context update submitted.");
    this.writeBracketedPasteSubmit(update.prompt);
    return {
      applied: true,
      templateId: update.templateId,
      templateName: update.templateName,
      promptChars: update.prompt.length
    };
  }

  onStatusChange(listener: (status: WorkspaceTab["status"], message?: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  snapshot(): PluginSessionSnapshot {
    return {
      tabId: this.tab.id,
      pluginId: this.tab.pluginId,
      title: this.tab.title,
      cwd: this.tab.cwd,
      status: this.status,
      statusMessage: this.statusMessage,
      recentOutput: this.recentOutput,
      state: { readiness: this.readinessSnapshot(), turn: this.options.turnState?.(), terminalCapabilities: {
        tabId: this.tab.id, providerId: this.options.providerId,
        executionId: this.options.restoreInput?.().codexExecutionId, commandCapture: Boolean(this.options.commandDetails)
      } },
      nativeWork: this.nativeWorkState
    };
  }

  voiceContext(): PluginVoiceContext {
    const recentOutput = this.recentOutput.slice(-4000);
    return {
      kind: this.options.voiceKind ?? "terminal",
      cwd: this.tab.cwd,
      status: this.status,
      summary: this.options.voiceSummary ?? "Interactive shell terminal. Translate natural-language shell requests into commands before typing.",
      visibleText: recentOutput,
      recentOutput,
      metadata: {
        outputBytes: Buffer.byteLength(this.recentOutput, "utf8"),
        replayBytes: this.replayBytes,
        templateName: this.options.templateName,
        readiness: this.readinessSnapshot()
      }
    };
  }

  handleAction(action: string, input: Record<string, unknown>, context: PluginActionContext = {}): Promise<Record<string, unknown>> | Record<string, unknown> {
    if (action === "command_details") {
      if (Object.keys(input).length) throw new Error("Command details do not accept input.");
      return Promise.resolve(this.options.commandDetails?.() ?? unavailableCommandDetails(this.tab.id)).then(snapshot => ({ ...snapshot }));
    }
    if (action === "enter_text") {
      const text = requireString(input.text, "text");
      const submit = typeof input.submit === "boolean" ? input.submit : false;
      const textToWrite = submit ? stripTrailingLineTerminators(text) : text;
      this.write(submit && this.options.voiceKind === "codex-terminal" ? `\u001b[200~${normalizeTerminalPasteText(textToWrite)}\u001b[201~` : textToWrite);
      if (submit) {
        this.markBusy("Input submitted.");
        this.submit();
      }
      return { typed: textToWrite.length, submitted: submit };
    }
    if (action === "send_key") {
      const key = requireString(input.key, "key");
      if (key === "enter" || key === "ctrl-c") {
        this.markBusy(`Control key ${key} sent.`);
      }
      this.write(keyToSequence(key));
      return { key };
    }
    if (action === "wait_until_ready") {
      const timeoutMs = optionalDurationMs(input.timeoutMs, "timeoutMs", CODEX_READY_TIMEOUT_MS, CODEX_READY_MAX_TIMEOUT_MS);
      const quietMs = optionalDurationMs(input.quietMs, "quietMs", CODEX_READY_QUIET_MS, CODEX_READY_MAX_QUIET_MS);
      const startedAt = Date.now();
      return this.waitUntilReady({ timeoutMs, quietMs, signal: context.signal }).then((readiness) => ({
        ready: true,
        state: readiness.state,
        reason: readiness.reason,
        waitedMs: Date.now() - startedAt
      }));
    }
    if (action === "resize") {
      const cols = requireTerminalDimension(input.cols, "cols");
      const rows = requireTerminalDimension(input.rows, "rows");
      this.resize(cols, rows);
      return { cols, rows };
    }
    if (action === "stop") {
      return this.stopTerminal().then(() => ({ stopped: true }));
    }
    if (action === "finish") {
      return this.finishTerminal(requireString(input.threadId, "threadId"), requireString(input.turnId, "turnId")).then(() => ({ completed: true }));
    }
    throw new Error(`Unsupported Codex terminal action: ${action}`);
  }

  private installScreenProgress(): void {
    this.releaseScreenProgress?.();
    this.releaseScreenProgress = this.screen.onProgress(({ pendingBytes, pendingChunks, failure }) => {
      if (failure) { this.failScreen(new Error(failure)); return; }
      if (this.outputPaused && !this.terminalClosed && pendingBytes <= RESUME_SCREEN_OUTPUT_BYTES && pendingChunks <= RESUME_SCREEN_OUTPUT_CHUNKS) {
        this.outputPaused = false;
        try { this.producer?.resumeOutput(); } catch (error) { this.failScreen(error); }
      }
    });
    const { pendingBytes, pendingChunks } = this.screen.diagnostics();
    if (this.outputPaused && !this.terminalClosed && pendingBytes <= RESUME_SCREEN_OUTPUT_BYTES && pendingChunks <= RESUME_SCREEN_OUTPUT_CHUNKS) {
      this.outputPaused = false;
      this.producer?.resumeOutput();
    }
  }

  private writeScreen(data: string): void {
    if (this.mirrorFailure) return;
    try {
      this.screen.write(data);
      const { pendingBytes, pendingChunks } = this.screen.diagnostics();
      if (!this.producer || this.outputPaused || pendingBytes < PAUSE_SCREEN_OUTPUT_BYTES && pendingChunks < PAUSE_SCREEN_OUTPUT_CHUNKS) return;
      this.outputPaused = true;
      this.producer.pauseOutput();
    } catch (error) { this.failScreen(error); }
  }

  private failScreen(_error: unknown): void {
    // The mirror does not own native turn, goal or process lifecycle.
    this.mirrorFailure = "Terminal mirror parsing or flow control failed. Rebuild this terminal mirror from the broker.";
    if (this.outputPaused && !this.terminalClosed) {
      this.outputPaused = false;
      try { this.producer?.resumeOutput(); } catch { /* Recovery must explicitly resume the broker stream. */ }
    }
  }

  private setStatus(status: WorkspaceTab["status"], message?: string): void {
    this.status = status;
    this.statusMessage = message;
    for (const listener of this.statusListeners) {
      listener(status, message);
    }
  }

  private readinessSnapshot(): Record<string, unknown> {
    return {
      state: this.readiness.state,
      reason: this.readiness.reason,
      changedAt: new Date(this.readiness.changedAt).toISOString(),
      quietForMs: this.lastOutputAt > 0 ? Math.max(0, Date.now() - this.lastOutputAt) : undefined
    };
  }

  private markBusy(reason: string): void {
    this.clearReadyQuietTimer();
    this.setReadiness("busy", reason);
  }

  private setReadiness(state: TerminalReadinessState, reason: string): void {
    if (this.readiness.state === state && this.readiness.reason === reason) {
      return;
    }
    const ending = state === "closed" && this.readiness.state !== "closed";
    this.readiness = { state, reason, changedAt: Date.now() };
    if (ending) this.options.onEnded?.();
    for (const listener of this.readinessListeners) {
      listener();
    }
  }

  private scheduleReadyAfterQuietOutput(): void {
    this.clearReadyQuietTimer();
    if (this.codexBusy) return;
    this.readyQuietTimer = setTimeout(() => {
      this.readyQuietTimer = undefined;
      if (!this.terminalClosed && (this.readiness.state === "starting" || this.readiness.state === "busy")) {
        this.setReadiness("ready", "Terminal output became quiet.");
      }
    }, this.options.readyQuietMs ?? CODEX_READY_QUIET_MS);
  }

  private clearReadyQuietTimer(): void {
    if (this.readyQuietTimer) {
      clearTimeout(this.readyQuietTimer);
      this.readyQuietTimer = undefined;
    }
  }

  private async waitUntilReady(options: TerminalWaitUntilReadyOptions): Promise<TerminalReadinessSnapshot> {
    const deadline = Date.now() + options.timeoutMs;
    while (true) {
      if (options.signal?.aborted) {
        throw new Error("Wait for Codex readiness was cancelled.");
      }
      if (this.readiness.state === "closed") {
        throw new Error(`Terminal closed before becoming ready: ${this.readiness.reason}`);
      }
      const quietForMs = this.lastOutputAt > 0 ? Date.now() - this.lastOutputAt : 0;
      if (this.readiness.state === "ready" && quietForMs >= options.quietMs) {
        return this.readiness;
      }
      const remainingTimeoutMs = deadline - Date.now();
      if (remainingTimeoutMs <= 0) {
        throw new Error(`Timed out waiting for Codex readiness after ${options.timeoutMs} ms. Current state: ${this.readiness.state}. ${this.readiness.reason}`);
      }
      const remainingQuietMs = this.readiness.state === "ready" ? Math.max(1, options.quietMs - quietForMs) : remainingTimeoutMs;
      await this.waitForReadinessChange(Math.min(remainingTimeoutMs, remainingQuietMs), options.signal);
    }
  }

  private waitForReadinessChange(timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.readinessListeners.delete(onReadinessChange);
        signal?.removeEventListener("abort", onAbort);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const onReadinessChange = () => finish();
      const onAbort = () => finish(new Error("Wait for Codex readiness was cancelled."));
      const timer = setTimeout(() => finish(), timeoutMs);
      this.readinessListeners.add(onReadinessChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private submit(): void {
    const delayMs = this.options.submitDelayMs ?? 0;
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.pendingSubmitTimers.delete(timer);
        if (!this.terminalClosed) {
          this.write("\r");
        }
      }, delayMs);
      this.pendingSubmitTimers.add(timer);
      return;
    }
    this.write("\r");
  }

  private clearPendingSubmitTimers(): void {
    for (const timer of this.pendingSubmitTimers) {
      clearTimeout(timer);
    }
    this.pendingSubmitTimers.clear();
  }

  private writeBracketedPasteSubmit(text: string): void {
    this.write(`\u001b[200~${normalizeTerminalPasteText(text)}\u001b[201~\r`);
  }

  private recordCommandFinish(exitCode: number | undefined): void {
    if (typeof exitCode === "number" && exitCode !== 0) {
      this.controls.setTabIndicator({
        color: "red",
        label: "Command failed",
        message: `Command failed with exit code ${exitCode}.`
      });
      return;
    }
    this.controls.setTabIndicator({
      color: "green",
      label: "Command completed",
      message: typeof exitCode === "number" ? "Command finished successfully." : "Command finished."
    });
  }
}

async function readNativeTurnArtifact(filePath: string): Promise<unknown> {
  let file;
  try { file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const stat = await file.stat();
    const limit = 2 * 1024 * 1024;
    if (!stat.isFile() || stat.size > limit) throw new Error("Native Codex turn evidence is invalid or exceeds the size limit.");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("Native Codex turn evidence exceeds the size limit.");
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } finally { await file.close(); }
}

function trimRecentOutput(output: string, maxBytes: number): string {
  if (Buffer.byteLength(output, "utf8") <= maxBytes) {
    return output;
  }
  const bytes = Buffer.from(output, "utf8");
  let start = bytes.length - maxBytes;
  while (start < bytes.length && isUtf8ContinuationByte(bytes[start]!)) {
    start += 1;
  }
  return bytes.subarray(start).toString("utf8");
}

function stripTrailingLineTerminators(text: string): string {
  return text.replace(/[\r\n]+$/u, "");
}

function normalizeTerminalPasteText(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

function firstTerminator(belEnd: number, stEnd: number): { index: number; length: number } | undefined {
  if (belEnd === -1 && stEnd === -1) {
    return undefined;
  }
  if (belEnd !== -1 && (stEnd === -1 || belEnd < stEnd)) {
    return { index: belEnd, length: 1 };
  }
  return { index: stEnd, length: 2 };
}

function parseTerminalIntegrationPayload(payload: string): TerminalIntegrationEvent | undefined {
  const status = /^7501;state=(idle|working|blocked|done|error):app=codex(?::kind=(permission|question|auth))?$/.exec(payload);
  if (status && (!status[2] || status[1] === "blocked")) {
    return { sequence: 7501, state: status[1] as CodexProgramStatusEvent["state"] };
  }
  const [identifier, marker, exitCodeText] = payload.split(";");
  if ((identifier !== "133" && identifier !== "633") || marker !== "D") {
    return undefined;
  }
  if (exitCodeText === undefined || exitCodeText === "") {
    return { sequence: identifier === "133" ? 133 : 633 };
  }
  if (!/^-?\d+$/.test(exitCodeText)) {
    return undefined;
  }
  return {
    sequence: identifier === "133" ? 133 : 633,
    exitCode: Number(exitCodeText)
  };
}

const noopControls: PluginTabControls = {
  setTabIndicator: () => undefined,
  closeTab: () => undefined
};

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }
  return value;
}

function requireTerminalDimension(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function optionalDurationMs(value: unknown, name: string, defaultValue: number, maxValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > maxValue) {
    throw new Error(`${name} must be a positive integer no greater than ${maxValue}.`);
  }
  return value;
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

function keyToSequence(key: string): string {
  switch (key) {
    case "enter":
      return "\r";
    case "escape":
      return "\u001b";
    case "tab":
      return "\t";
    case "ctrl-c":
      return "\u0003";
    default:
      throw new Error(`Unsupported key: ${key}`);
  }
}

async function readPreparedCodexVersion(command: string, env: NodeJS.ProcessEnv, run: AgentCliRunner): Promise<string> {
  const result = await run(command, ["--version"], { env });
  const version = /^codex-cli (\S+)\s*$/mu.exec(result.stdout)?.[1];
  if (result.code !== 0 || !version || !isExactCodexVersion(version))
    throw new Error("Codex --version did not report a usable version. Check the configured executable before launching.");
  return version;
}
