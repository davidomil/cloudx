import {
  MAX_FORGE_EXECUTION_FAILURE_CAUSES,
  UI_RENDERER_STATUS_DOT,
  type AgentSwitchRequest,
  type CodexNativeWork,
  type RecoverTabRequest,
  type ConfigFieldDescriptor,
  type ConfigValue,
  type DirectoryOwnershipAvailability,
  type DirectoryOwnershipPreview,
  type DirectoryOwnershipReconciliation,
  type ForgeExecutionPreconditionReason,
  type CloudxRule,
  type CloudxSkill,
  type HookDescriptor,
  type HookId,
  type HookOwner,
  type PluginActionDescriptor,
  type PluginDescriptor,
  type PluginId,
  type PluginPanelKind,
  type TabIndicatorUpdate,
  type TabRecovery,
  type TriggerDescriptor,
  type TriggerEvent,
  type TriggerId,
  type UiContributionDescriptor,
  type WorkspaceRuntimeContext,
  type WorkspaceTab
} from "@cloudx/shared";

export interface JsonSchemaLike {
  [key: string]: unknown;
  type?: string | string[];
  properties?: Record<string, JsonSchemaLike>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaLike;
  items?: JsonSchemaLike;
  enum?: unknown[];
  const?: unknown;
  description?: string;
  default?: unknown;
  "x-cloudx-connectable"?: boolean;
  "x-cloudx-option-source"?:
    | "plugins.all"
    | "plugins.creatable"
    | "workspace.tabs"
    | "workspace.windows"
    | "workspace.panes"
    | "workspace.layoutTemplates"
    | "rulesSkills.templates";
}

export interface PluginActionDefinition extends PluginActionDescriptor {
  inputSchema: JsonSchemaLike;
  outputSchema?: JsonSchemaLike;
}

export interface HookCaller {
  kind: "app" | "plugin" | "voice" | "ui" | "http" | "automation";
  pluginId?: PluginId;
  tabId?: string;
  automationGroupId?: string;
}

export interface HookCallContext {
  caller: HookCaller;
  targetTab?: WorkspaceTab;
  targetTabId?: string;
  activeTabId?: string;
  signal?: AbortSignal;
  reportProgress?: (progress: HookProgressEvent) => void;
}

export interface HookDefinition extends HookDescriptor {
  inputSchema: JsonSchemaLike;
  execute(input: Record<string, unknown>, context: HookCallContext): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface HookProgressEvent {
  message: string;
  progress?: number;
  stage?: string;
  status?: string;
  jobId?: string;
  detail?: string;
  position?: number;
}

export interface TriggerEmitContext {
  source: {
    kind: "app" | "plugin" | "http" | "test";
    pluginId?: PluginId;
    tabId?: string;
    automationGroupId?: string;
  };
}

export interface TriggerDefinition extends TriggerDescriptor {
  payloadSchema: JsonSchemaLike;
}

export interface PluginSessionSnapshot {
  tabId: string;
  pluginId: PluginId;
  title: string;
  cwd: string;
  status: WorkspaceTab["status"];
  statusMessage?: string;
  recentOutput?: string;
  state?: Record<string, unknown>;
  nativeWork?: CodexNativeWork;
}

export interface PluginVoiceOpenFileContext {
  path: string;
  relativePath: string;
  contentPreview: string;
  truncated: boolean;
  sizeBytes?: number;
  updatedAt?: string;
}

export interface PluginVoiceContext {
  kind: string;
  cwd: string;
  status?: WorkspaceTab["status"];
  summary: string;
  visibleText?: string;
  recentOutput?: string;
  currentPath?: string;
  currentRelativePath?: string;
  openFile?: PluginVoiceOpenFileContext;
  metadata?: Record<string, unknown>;
}

export interface PluginSession {
  tab: WorkspaceTab;
  /** Join termination on shutdown. Keep the exact original session on unresolved cleanup or recovery. */
  readonly terminateOnShutdown?: true;
  write?(data: string): void;
  resize?(cols: number, rows: number): void;
  stop?(): void;
  terminate?(): Promise<void>;
  detach?(): void;
  hasExited?(): boolean;
  /** Exact acknowledged original broker connection, when this session has one. */
  terminalAttachment?(): TerminalBrokerAttachment | undefined;
  restoreInput?(): Record<string, unknown> | undefined;
  nativeWork?(): CodexNativeWork | undefined;
  onNativeWorkChange?(listener: (state: CodexNativeWork | undefined) => void): () => void;
  applyRuntimeContext?(runtimeContext?: WorkspaceRuntimeContext): Promise<Record<string, unknown>> | Record<string, unknown>;
  snapshot(): PluginSessionSnapshot;
  voiceContext(): Promise<PluginVoiceContext> | PluginVoiceContext;
  handleAction(action: string, input: Record<string, unknown>, context?: PluginActionContext): Promise<Record<string, unknown>> | Record<string, unknown>;
  onData?(listener: (data: string) => void): () => void;
  attachTerminal?(listener: (data: string) => void): Promise<{
    screen: { data: string; cols: number; rows: number };
    dispose: () => void;
  }>;
  onStatusChange?(listener: (status: WorkspaceTab["status"], message?: string) => void): () => void;
}

export interface PluginActionContext {
  signal?: AbortSignal;
  caller?: HookCaller;
}

export interface PluginSkillContributionFile {
  path: string;
  content: string;
  executable?: boolean;
}

export type PluginSkillContribution = Omit<CloudxSkill, "scope"> & {
  scope?: "system";
  files?: PluginSkillContributionFile[];
};

export type PluginRuleContribution = Omit<CloudxRule, "scope"> & {
  scope?: "system";
};

export interface PluginSessionLaunchOptions {
  prepareLaunch?: (tabId: string) => Promise<void>;
  authorizeProjectTrust?: () => Promise<string>;
  prepareAgentSession?: (launch: PreparedTabAgentLaunch) => Promise<string>;
  prepareExecution?: (tabId: string) => Promise<TerminalExecutionBinding>;
  recordExecutionNotDispatched?: (tabId: string, executionId: string) => Promise<void>;
  prepareTerminalExecution?: (tabId: string) => Promise<TerminalExecutionBinding>;
  agentTurn?: { workerId: string; attemptId: string; receiptPath: string };
  ownerPluginId?: PluginId;
}

export interface TerminalForgeExecutionOwner {
  workerId: string;
  attemptId: string;
  tabId: string;
}

export type TerminalServiceExecutionOwner =
  | {
      kind: "service";
      serviceId: "voice-context";
      lifecycleInstanceId: string;
      lifecycleGeneration: string;
      taskId: string;
      voiceRequestId: string;
    }
  | {
      kind: "service";
      serviceId: "voice-planner";
      lifecycleInstanceId: string;
      lifecycleGeneration: string;
      taskId: string;
      voiceRequestId: string;
      attemptId: string;
    };

export type TerminalExecutionOwner = TerminalForgeExecutionOwner | TerminalServiceExecutionOwner;

export interface TerminalExecutionBinding {
  owner?: TerminalExecutionOwner;
  executionId: string;
  directory: string;
  bootId: string;
  pidNamespace: string;
}

/** A broker allocation acknowledged on the exact original client connection. */
export interface TerminalBrokerAttachment {
  brokerInstanceId: string;
  sessionId: string;
  allocationId: string;
  attachmentId: string;
  revision: number;
  clientId: string;
  requestId: string;
  nonce: string;
  execution: TerminalExecutionBinding | null;
}

interface PreparedAgentLaunchInput {
  prepareExecution?: () => Promise<TerminalExecutionBinding>;
  recordExecutionNotDispatched?: (executionId: string) => Promise<void>;
  cwd: string;
  command: string;
  configurationArgs: string[];
  env: Record<string, string | undefined>;
}

export interface PreparedTabAgentLaunch extends PreparedAgentLaunchInput {
  tabId: string;
  owner?: never;
}

export interface PreparedServiceAgentLaunch extends PreparedAgentLaunchInput {
  owner: Extract<TerminalServiceExecutionOwner, { serviceId: "voice-context" }>;
  tabId?: never;
  prepareExecution: () => Promise<TerminalExecutionBinding & { owner: Extract<TerminalServiceExecutionOwner, { serviceId: "voice-context" }> }>;
  recordExecutionNotDispatched: (executionId: string) => Promise<void>;
}

export type PreparedAgentLaunch = PreparedTabAgentLaunch | PreparedServiceAgentLaunch;

export class PluginSessionNotStartedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "Plugin session could not be started.", { cause });
    this.name = "PluginSessionNotStartedError";
  }
}

export class PluginSessionOwnershipError extends Error {}

export class PluginSessionPreconditionError extends Error {
  constructor(readonly reason: ForgeExecutionPreconditionReason) {
    super("Worker launch requires a configuration change.");
    this.name = "PluginSessionPreconditionError";
  }
}

export class PluginSessionLaunchCleanupError extends PluginSessionOwnershipError {
  readonly launchError: unknown;
  readonly cleanupError: unknown;
  readonly cleanupErrors: readonly unknown[];
  readonly cleanupErrorsTruncated: boolean;

  constructor(launchError: unknown, cleanupError: unknown, message: string) {
    super(message, { cause: new AggregateError([launchError, cleanupError]) });
    this.name = "PluginSessionLaunchCleanupError";
    const previous = launchError instanceof PluginSessionLaunchCleanupError ? launchError : undefined;
    this.launchError = previous ? previous.launchError : launchError;
    this.cleanupError = previous ? previous.cleanupError : cleanupError;
    const cleanups = previous ? [...previous.cleanupErrors] : [];
    if (!cleanups.includes(cleanupError)) cleanups.push(cleanupError);
    this.cleanupErrorsTruncated = (previous?.cleanupErrorsTruncated ?? false) || cleanups.length > MAX_FORGE_EXECUTION_FAILURE_CAUSES;
    this.cleanupErrors = Object.freeze(cleanups.slice(0, MAX_FORGE_EXECUTION_FAILURE_CAUSES));
  }
}

export class PluginSessionMissingError extends Error {}

export interface CreatePluginSessionInput extends PluginSessionLaunchOptions {
  signal?: AbortSignal;
  tab: WorkspaceTab;
  cwd: string;
  workspaceId?: string;
  runtimeContext?: WorkspaceRuntimeContext;
  app?: CloudxAppContext;
  controls: PluginTabControls;
  initialInput?: Record<string, unknown>;
  config?: Record<string, ConfigValue>;
  getConfig?: () => Record<string, ConfigValue>;
}

export interface CloudxAppContext {
  callHook<T extends Record<string, unknown> = Record<string, unknown>>(hookId: HookId, input?: Record<string, unknown>): Promise<T>;
  callTabHook<T extends Record<string, unknown> = Record<string, unknown>>(tabId: string, hookId: HookId, input?: Record<string, unknown>): Promise<T>;
  emitTrigger(triggerId: TriggerId, payload?: Record<string, unknown>): Promise<TriggerEvent>;
  getConfig(): Record<string, ConfigValue>;
  getTab(): WorkspaceTab;
}

export interface PluginTabControls {
  setTabIndicator(indicator: TabIndicatorUpdate): void;
  setRestoreInput?(input: Record<string, unknown>): void | Promise<void>;
  openSiblingTab?(input: { key: string; cwd: string; initialInput: Record<string, unknown> }): Promise<void>;
  closeTab(reason?: string): void;
}

export interface WorkspacePlugin {
  hardwareTypes?: HardwareTypeProvider<unknown>[];
  id: PluginId;
  acronym: string;
  displayName: string;
  description: string;
  panelKind: PluginPanelKind;
  creatable: boolean;
  requiresDirectory: boolean;
  actions: PluginActionDefinition[];
  hooks?: HookDefinition[];
  triggers?: TriggerDefinition[];
  ruleContributions?: PluginRuleContribution[];
  skillContributions?: PluginSkillContribution[];
  /**
   * User catalog rule ids from older plugin versions that should be removed
   * before writing the same ids as system rule contributions.
   */
  adoptUserRuleContributionIds?: readonly string[];
  /**
   * User catalog skill ids from older plugin versions that should be removed
   * before writing the same ids as system skill contributions.
   */
  adoptUserSkillContributionIds?: readonly string[];
  uiContributions?: UiContributionDescriptor[];
  configFields?: ConfigFieldDescriptor[];
  defaultTitleContext?(input: { cwd: string; initialInput?: Record<string, unknown> }): string | undefined;
  createSession(input: CreatePluginSessionInput): Promise<PluginSession> | PluginSession;
  restoreSession?(input: CreatePluginSessionInput): Promise<PluginSession> | PluginSession;
  recoverSession?(input: CreatePluginSessionInput): Promise<PluginSession> | PluginSession;
  prepareNativeRecovery?(input: CreatePluginSessionInput, request: RecoverTabRequest): Promise<CreatePluginSessionInput>;
  /**
   * Returns the startup input that relaunches this tab on another agent
   * provider or account. `input.initialInput` is the tab's current restore
   * input. The session store stops the current process and starts the new one.
   */
  prepareAgentSwitch?(input: CreatePluginSessionInput, request: AgentSwitchRequest): Promise<Record<string, unknown>>;
  ownershipAvailability?(input: CreatePluginSessionInput): Promise<DirectoryOwnershipAvailability>;
  previewOwnership?(input: CreatePluginSessionInput): Promise<DirectoryOwnershipPreview>;
  reconcileOwnership?(input: CreatePluginSessionInput, request: DirectoryOwnershipReconciliation): Promise<void>;
  describeRecovery?(input: CreatePluginSessionInput): Promise<Omit<TabRecovery, "state">> | Omit<TabRecovery, "state">;
  retirementMessage?: string;
  descriptor(): PluginDescriptor;
}

export function descriptorFromPlugin(plugin: WorkspacePlugin): PluginDescriptor {
  return {
    id: plugin.id,
    acronym: plugin.acronym,
    displayName: plugin.displayName,
    description: plugin.description,
    panelKind: plugin.panelKind,
    creatable: plugin.creatable,
    requiresDirectory: plugin.requiresDirectory,
    configFields: plugin.configFields ?? [],
    hooks: plugin.hooks?.map((hook) => descriptorFromHook(hook)) ?? plugin.actions.map((action) => descriptorFromAction(plugin.id, action)),
    triggers: plugin.triggers?.map((trigger) => descriptorFromTrigger(trigger)) ?? [],
    uiContributions: uiContributionsFromPlugin(plugin),
    actions: plugin.actions.map((action) => ({
      name: action.name,
      description: action.description,
      voiceExposed: action.voiceExposed,
      automationExposed: action.automationExposed,
      automationSafety: action.automationSafety,
      defaultForVoice: action.defaultForVoice,
      handlesUnhandledVoice: action.handlesUnhandledVoice,
      updatesTabState: action.updatesTabState,
      inputSchema: action.inputSchema,
      outputSchema: action.outputSchema
    }))
  };
}

export function uiContributionsFromPlugin(plugin: WorkspacePlugin): UiContributionDescriptor[] {
  const declared = plugin.uiContributions ?? [];
  const hasTabIndicator = declared.some(
    (contribution) =>
      contribution.slot === "tab.indicator" &&
      (contribution.targetPluginId === plugin.id || (!contribution.targetPluginId && contribution.owner.kind === "plugin" && contribution.owner.pluginId === plugin.id))
  );
  if (hasTabIndicator) {
    return declared;
  }
  return [...declared, defaultTabIndicatorContribution(plugin)];
}

export function defaultTabIndicatorContribution(plugin: WorkspacePlugin): UiContributionDescriptor {
  return {
    id: `${plugin.id}.tabIndicator`,
    owner: { kind: "plugin", pluginId: plugin.id } satisfies HookOwner,
    slot: "tab.indicator",
    renderer: UI_RENDERER_STATUS_DOT,
    title: `${plugin.displayName} status`,
    order: 0,
    targetPluginId: plugin.id
  };
}

export function descriptorFromHook(hook: HookDefinition): HookDescriptor {
  return {
    id: hook.id,
    owner: hook.owner,
    title: hook.title,
    description: hook.description,
    inputSchema: hook.inputSchema,
    outputSchema: hook.outputSchema,
    exposures: hook.exposures,
    automationSafety: hook.automationSafety,
    defaultForVoice: hook.defaultForVoice,
    handlesUnhandledVoice: hook.handlesUnhandledVoice
  };
}

export function descriptorFromAction(pluginId: PluginId, action: PluginActionDefinition): HookDescriptor {
  return {
    id: pluginActionHookId(pluginId, action.name),
    owner: { kind: "plugin", pluginId } satisfies HookOwner,
    title: displayTitleFromIdentifier(action.name),
    description: action.description,
    inputSchema: action.inputSchema,
    outputSchema: action.outputSchema,
    exposures: actionHookExposures(action),
    automationSafety: action.automationSafety,
    defaultForVoice: action.defaultForVoice,
    handlesUnhandledVoice: action.handlesUnhandledVoice
  };
}

export function descriptorFromTrigger(trigger: TriggerDefinition): TriggerDescriptor {
  return {
    id: trigger.id,
    owner: trigger.owner,
    title: trigger.title,
    description: trigger.description,
    payloadSchema: trigger.payloadSchema,
    exposures: trigger.exposures
  };
}

function actionHookExposures(action: PluginActionDefinition): HookDescriptor["exposures"] {
  const exposures: HookDescriptor["exposures"] = ["plugin", "ui", "http"];
  if (action.voiceExposed) {
    exposures.push("voice");
  }
  if (action.automationExposed) {
    exposures.push("automation");
  }
  return exposures;
}

export function pluginActionHookId(pluginId: PluginId, actionName: string): HookId {
  return `${pluginId}.${snakeToCamel(actionName)}`;
}

export function displayTitleFromIdentifier(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_./:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_match, next: string) => next.toUpperCase());
}
export type { HardwareAccessContext, HardwareConnection, HardwareConnectionCheckContext, HardwareTypeProvider } from "./hardware.js";
import type { HardwareTypeProvider } from "./hardware.js";
