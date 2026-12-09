export { terminalInputMessages } from "./terminalInput.js";
import { isUsableTabLayoutState, listTabLayoutPanes } from "./workspaceLayout.js";

export * from "./logs.js";
export * from "./forge.js";
export * from "./forgeCiAdmissionRecovery.js";
export * from "./forgeWorkers.js";
export * from "./forgeConnections.js";
export * from "./jira.js";
export * from "./documentationArchive.js";
export * from "./codexSettings.js";
export * from "./codexConfiguration.js";
export * from "./codexCommandDetails.js";
export * from "./codexNativeWork.js";
import { isCodexNativeWork, type CodexNativeWork } from "./codexNativeWork.js";
export * from "./codexUpdate.js";
export * from "./cloudxUpdate.js";
export * from "./installationUpdate.js";
export * from "./cloudxUpdateBackups.js";
export * from "./directoryOwnership.js";
export * from "./agents.js";
export * from "./voicePlannerAccount.js";
import type { AGENT_ACCOUNTS_OPTION_SOURCE, AgentProviderId } from "./agents.js";
export * from "./claudeSettings.js";
export * from "./claudeLaunchPolicy.js";
export * from "./claudeConfiguration.js";
export * from "./agentUsage.js";
export * from "./cooperation.js";
export * from "./cooperationGeometry.js";
export * from "./agentLaunchRecord.js";

export const DEFAULT_VOICE_MODEL = "gpt-5.6-luna";

export type PluginId = "codex-terminal" | "standard-terminal" | "file-browser" | "local-web" | string;

export type PluginPanelKind = "terminal" | "file-browser" | "web-viewer" | "worktree-manager" | "automation" | "placeholder";

export type TabStatus = "idle" | "starting" | "running" | "waiting_approval" | "failed" | "completed" | "stopped";

export type TabIndicatorColor = "green" | "yellow" | "red";

export type PluginMetadata = Record<string, unknown>;

export type PluginMetadataMap = Record<PluginId, PluginMetadata>;

export type PluginMetadataPatch = Record<PluginId, PluginMetadata | null>;

export const RULES_SKILLS_PLUGIN_ID = "rules-skills";

export type RulesSkillsItemScope = "user" | "system";

export interface CloudxRule {
  id: string;
  description: string;
  text: string;
  scope?: RulesSkillsItemScope;
}

export interface CloudxSkill {
  id: string;
  name: string;
  description: string;
  instructions?: string;
  scope?: RulesSkillsItemScope;
}

export interface PersonalityTemplate {
  id: string;
  name: string;
  color: TabIndicatorColor;
  ruleIds: string[];
  skillIds: string[];
}

export interface RulesSkillsStore {
  defaultTemplateId?: string;
  rules: CloudxRule[];
  systemRules: CloudxRule[];
  skills: CloudxSkill[];
  systemSkills: CloudxSkill[];
  templates: PersonalityTemplate[];
}

export interface RulesSkillsGitState {
  isRepository: boolean;
  rootPath: string;
  branch?: string;
  originUrl?: string;
  hasChanges: boolean;
  hasCommits: boolean;
}

export type PluginRuntimeContextMap = Record<PluginId, Record<string, unknown>>;

export interface WorkspaceRuntimeContext {
  activeWindowId?: string;
  windowPluginMetadata?: PluginMetadataMap;
  tabPluginMetadata?: PluginMetadataMap;
  pluginRuntime?: PluginRuntimeContextMap;
}

export interface TabIndicator {
  color: TabIndicatorColor;
  label: string;
  message?: string;
  updatedAt: string;
}

export interface TabIndicatorUpdate {
  color: TabIndicatorColor;
  label: string;
  message?: string;
}

export interface TabRecovery {
  state: "missing" | "unavailable" | "retired";
  message: string;
  conversationId?: string;
  canResume?: boolean;
  startupFailed?: boolean;
}

export interface RecoverTabRequest {
  action: "reconnect" | "new-shell" | "resume-conversation" | "select-conversation" | "restart-native";
  sessionId?: string;
  executionId?: string;
  all?: boolean;
  includeNonInteractive?: boolean;
}

export interface WorkspaceTab {
  id: string;
  pluginId: PluginId;
  ownerPluginId?: PluginId;
  title: string;
  cwd: string;
  status: TabStatus;
  indicator: TabIndicator;
  pluginMetadata?: PluginMetadataMap;
  createdAt: string;
  updatedAt: string;
  contextPath?: string;
  statusMessage?: string;
  recovery?: TabRecovery;
  nativeWork?: CodexNativeWork;
}

export interface PluginActionDescriptor {
  name: string;
  description: string;
  voiceExposed: boolean;
  automationExposed?: boolean;
  automationSafety?: AutomationSafety;
  defaultForVoice?: boolean;
  handlesUnhandledVoice?: boolean;
  updatesTabState?: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export type HookId = string;

export type HookOwnerKind = "app" | "plugin";

export type HookExposure = "app" | "plugin" | "voice" | "ui" | "http" | "automation";

export interface HookOwner {
  kind: HookOwnerKind;
  pluginId?: PluginId;
}

export interface HookDescriptor {
  id: HookId;
  owner: HookOwner;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  exposures: HookExposure[];
  automationSafety?: AutomationSafety;
  defaultForVoice?: boolean;
  handlesUnhandledVoice?: boolean;
}

export interface HookCallRequest {
  input?: Record<string, unknown>;
  targetTabId?: string;
}

export interface HookCallResponse {
  result: Record<string, unknown>;
}

export type AutomationSafety = "read" | "write" | "destructive" | "external";

export const DEFAULT_AUTOMATION_ALLOWED_SAFETY: AutomationSafety[] = ["read", "write"];

export function isAutomationSafety(value: unknown): value is AutomationSafety {
  return value === "read" || value === "write" || value === "destructive" || value === "external";
}

export function automationSafetyAllowed(safety: AutomationSafety | undefined, allowedSafety: AutomationSafety[] | undefined): boolean {
  if (!safety) {
    return true;
  }
  return (allowedSafety ?? DEFAULT_AUTOMATION_ALLOWED_SAFETY).includes(safety);
}

export type TriggerId = string;

export type TriggerExposure = "plugin" | "automation" | "ui" | "http";

export interface TriggerDescriptor {
  id: TriggerId;
  owner: HookOwner;
  title: string;
  description: string;
  payloadSchema: Record<string, unknown>;
  exposures: TriggerExposure[];
}

export interface TriggerEventSource {
  kind: "app" | "plugin" | "http" | "test";
  pluginId?: PluginId;
  tabId?: string;
  automationGroupId?: string;
}

export interface TriggerEvent {
  id: string;
  triggerId: TriggerId;
  source: TriggerEventSource;
  payload: Record<string, unknown>;
  emittedAt: string;
}

export interface TriggerListResponse {
  triggers: TriggerDescriptor[];
}

export type AutomationTypeKind = "exec" | "never" | "unknown" | "null" | "boolean" | "number" | "string" | "array" | "object" | "union";

export interface AutomationType {
  kind: AutomationTypeKind;
  items?: AutomationType;
  properties?: Record<string, AutomationType>;
  required?: string[];
  options?: AutomationType[];
}

export * from "./automationType.js";

export type AutomationNodeKind = "trigger" | "function" | "primitive" | "converter";

export type AutomationPortKind = "exec" | "data";

export type AutomationPortDirection = "input" | "output";

export type AutomationDynamicOptionSource =
  | "plugins.all"
  | "plugins.creatable"
  | "workspace.tabs"
  | "workspace.windows"
  | "workspace.panes"
  | "workspace.layoutTemplates"
  | "rulesSkills.templates";

export interface AutomationPortOption {
  value: string;
  label: string;
  description?: string;
}

export interface AutomationPortOptions {
  source?: AutomationDynamicOptionSource;
  values: AutomationPortOption[];
}

export interface AutomationCodeCompletionDescriptor {
  label: string;
  type?: string;
  detail?: string;
  info?: string;
  apply?: string;
}

export interface AutomationCodeEditorDescriptor {
  language: "python" | "bash" | "json" | "text" | string;
  completions?: AutomationCodeCompletionDescriptor[];
  minHeight?: number;
}

export interface AutomationPortDescriptor {
  id: string;
  label: string;
  kind: AutomationPortKind;
  direction: AutomationPortDirection;
  type: AutomationType;
  automationRole?: "pluginTargetTab";
  description?: string;
  defaultValue?: unknown;
  options?: AutomationPortOptions;
  codeEditor?: AutomationCodeEditorDescriptor;
  required?: boolean;
  connectable?: boolean;
}

export interface AutomationNodeCatalogEntry {
  typeId: string;
  kind: AutomationNodeKind;
  title: string;
  description: string;
  pluginId?: PluginId;
  hookId?: HookId;
  triggerId?: TriggerId;
  safety?: AutomationSafety;
  inputs: AutomationPortDescriptor[];
  outputs: AutomationPortDescriptor[];
}

export const AUTOMATION_FSTRING_TYPE_ID = "primitive:string.fstring";

export function automationFStringInputNames(config?: Record<string, unknown>): string[] {
  const hasConfiguredNames = Object.prototype.hasOwnProperty.call(config ?? {}, "inputNames");
  const raw = config?.inputNames;
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,]+/)
      : hasConfiguredNames
        ? []
        : ["value"];
  const seen = new Set<string>();
  return values
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
    .filter((value) => {
      if (seen.has(value)) {
        return false;
      }
      seen.add(value);
      return true;
    });
}

export function automationFStringInputPorts(config?: Record<string, unknown>): AutomationPortDescriptor[] {
  return automationFStringInputNames(config).map((name) => ({
    id: name,
    label: automationDynamicInputLabel(name),
    kind: "data",
    direction: "input",
    type: { kind: "unknown" },
    description: `Value available to the f-string template as {${name}}.`
  }));
}

export function automationEntryWithDynamicPorts(entry: AutomationNodeCatalogEntry, config?: Record<string, unknown>): AutomationNodeCatalogEntry {
  if (entry.typeId !== AUTOMATION_FSTRING_TYPE_ID) {
    return entry;
  }
  return { ...entry, inputs: automationFStringInputPorts(config) };
}

function automationDynamicInputLabel(value: string): string {
  return value.replace(/([A-Z])/g, " $1").replace(/[_-]+/g, " ").replace(/\b\w/g, (match) => match.toUpperCase()).trim();
}

export interface AutomationCatalogResponse {
  nodes: AutomationNodeCatalogEntry[];
}

export interface AutomationNodePosition {
  x: number;
  y: number;
}

export interface AutomationNode {
  id: string;
  typeId: string;
  position: AutomationNodePosition;
  config?: Record<string, unknown>;
}

export interface AutomationEdge {
  id: string;
  kind: AutomationPortKind;
  sourceNodeId: string;
  sourcePortId: string;
  targetNodeId: string;
  targetPortId: string;
  route?: AutomationEdgeRoute;
}

export interface AutomationEdgeRoute {
  offsetX?: number;
  offsetY?: number;
}

export interface AutomationVariableDefinition {
  name: string;
  type: AutomationType;
  defaultValue?: unknown;
}

export const AUTOMATION_GRAPH_SCHEMA_VERSION = 2 as const;

export interface AutomationGraphDocument {
  schemaVersion: typeof AUTOMATION_GRAPH_SCHEMA_VERSION;
  nodes: AutomationNode[];
  edges: AutomationEdge[];
  variables?: AutomationVariableDefinition[];
  allowedSafety?: AutomationSafety[];
}

export function isAutomationGraphDocument(value: unknown): value is AutomationGraphDocument {
  return (
    isRecord(value) &&
    value.schemaVersion === AUTOMATION_GRAPH_SCHEMA_VERSION &&
    Array.isArray(value.nodes) &&
    value.nodes.every(isAutomationNode) &&
    Array.isArray(value.edges) &&
    value.edges.every(isAutomationEdge) &&
    (value.variables === undefined || Array.isArray(value.variables) && value.variables.every(isAutomationVariableDefinition)) &&
    (value.allowedSafety === undefined || Array.isArray(value.allowedSafety) && value.allowedSafety.every(isAutomationSafety))
  );
}

export function automationGraphVersionError(schemaVersion: unknown): string {
  return `Automation graph schemaVersion ${String(schemaVersion)} is unsupported; expected ${AUTOMATION_GRAPH_SCHEMA_VERSION}. Schema v1 predates the persisted workspace.tabs.create command contract. Recreate the graph with schemaVersion ${AUTOMATION_GRAPH_SCHEMA_VERSION}; no automatic migration is performed.`;
}

export function isAutomationNode(value: unknown): value is AutomationNode {
  return isRecord(value) && typeof value.id === "string" && typeof value.typeId === "string" && isAutomationNodePosition(value.position) && (value.config === undefined || isRecord(value.config));
}

export function isAutomationNodePosition(value: unknown): value is AutomationNodePosition {
  return isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

export function isAutomationEdge(value: unknown): value is AutomationEdge {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    isAutomationPortKind(value.kind) &&
    typeof value.sourceNodeId === "string" &&
    typeof value.sourcePortId === "string" &&
    typeof value.targetNodeId === "string" &&
    typeof value.targetPortId === "string" &&
    (value.route === undefined || isAutomationEdgeRoute(value.route))
  );
}

export function isAutomationEdgeRoute(value: unknown): value is AutomationEdgeRoute {
  return isRecord(value) && (value.offsetX === undefined || isFiniteNumber(value.offsetX)) && (value.offsetY === undefined || isFiniteNumber(value.offsetY));
}

export function isAutomationVariableDefinition(value: unknown): value is AutomationVariableDefinition {
  return isRecord(value) && typeof value.name === "string" && isAutomationType(value.type);
}

export function isAutomationType(value: unknown): value is AutomationType {
  return isAutomationTypeAtDepth(value, 0);
}

function isAutomationTypeAtDepth(value: unknown, depth: number): value is AutomationType {
  if (depth > 50 || !isRecord(value) || !isAutomationTypeKind(value.kind)) {
    return false;
  }
  if (value.items !== undefined && !isAutomationTypeAtDepth(value.items, depth + 1)) {
    return false;
  }
  if (value.options !== undefined && (!Array.isArray(value.options) || !value.options.every((option) => isAutomationTypeAtDepth(option, depth + 1)))) {
    return false;
  }
  if (value.properties !== undefined && (!isRecord(value.properties) || !Object.values(value.properties).every((property) => isAutomationTypeAtDepth(property, depth + 1)))) {
    return false;
  }
  return value.required === undefined || Array.isArray(value.required) && value.required.every((item) => typeof item === "string");
}

export function isAutomationPortKind(value: unknown): value is AutomationPortKind {
  return value === "exec" || value === "data";
}

export function isAutomationTypeKind(value: unknown): value is AutomationTypeKind {
  return value === "exec" || value === "never" || value === "unknown" || value === "null" || value === "boolean" || value === "number" || value === "string" || value === "array" || value === "object" || value === "union";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export type AutomationDiagnosticSeverity = "error" | "warning" | "info";

export interface AutomationValidationDiagnostic {
  severity: AutomationDiagnosticSeverity;
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  portId?: string;
}

export interface AutomationValidationSummary {
  valid: boolean;
  diagnostics: AutomationValidationDiagnostic[];
}

export interface AutomationTestCaseExpected {
  status?: AutomationRunStatus;
  errorIncludes?: string;
  traceIncludes?: string[];
}

export interface AutomationTestCase {
  id: string;
  name: string;
  payload: Record<string, unknown>;
  expected?: AutomationTestCaseExpected;
}

export interface AutomationGroup {
  id: string;
  name: string;
  enabled: boolean;
  graph: AutomationGraphDocument;
  createdAt: string;
  updatedAt: string;
  lastValidation?: AutomationValidationSummary;
  testCases?: AutomationTestCase[];
}

export interface AutomationGroupsResponse {
  groups: AutomationGroup[];
}

export type AutomationRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface AutomationRunTraceEntry {
  id: string;
  nodeId?: string;
  level: "info" | "warn" | "error";
  message: string;
  at: string;
  data?: Record<string, unknown>;
}

export interface AutomationRunSummary {
  id: string;
  groupId: string;
  triggerEventId?: string;
  status: AutomationRunStatus;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  trace: AutomationRunTraceEntry[];
}

export interface AutomationRunsResponse {
  runs: AutomationRunSummary[];
}

export interface AutomationTestRunSample {
  triggerId: TriggerId;
  payload: Record<string, unknown>;
  runId: string;
  status: AutomationRunStatus;
  trace: AutomationRunTraceEntry[];
  error?: string;
  testCaseId?: string;
  testCaseName?: string;
  assertions?: AutomationTestAssertionResult[];
}

export interface AutomationTestAssertionResult {
  id: string;
  label: string;
  passed: boolean;
  message?: string;
}

export interface AutomationTestRunResponse extends AutomationRunsResponse {
  sample: AutomationTestRunSample;
}

export type UiContributionSlot =
  | "app.topbar.actions"
  | "app.footer.actions"
  | "tab.indicator"
  | "tab.actions.trailing"
  | "window.settings.sections"
  | "tab.settings.sections"
  | "plugin.panel";

export type UiContributionRenderer = string;

export const UI_RENDERER_ICON_BUTTON = "icon-button";
export const UI_RENDERER_STATUS_DOT = "status-dot";
export const UI_RENDERER_PLUGIN_WEBVIEW = "plugin.webview";

export interface UiWebviewContributionState {
  html?: string;
  url?: string;
  title?: string;
  sandbox?: string;
  allow?: string;
}

export interface UiContributionDescriptor {
  id: string;
  owner: HookOwner;
  slot: UiContributionSlot;
  renderer: UiContributionRenderer;
  title: string;
  icon?: string;
  order?: number;
  targetPluginId?: PluginId;
  targetTabId?: string;
  visibleWhen?: Record<string, unknown>;
  enabledWhen?: Record<string, unknown>;
  hookId?: HookId;
  input?: Record<string, unknown>;
  state?: Record<string, unknown>;
}

export type ConfigValue = boolean | string | number;

export type ConfigFieldType = "boolean" | "string" | "number" | "select" | "secret";

export interface ConfigFieldOption {
  label: string;
  value: ConfigValue;
  description?: string;
  nativeRequirement?: { providerId: AgentProviderId; minimumVersion: string };
}

export interface ConfigFieldDescriptor {
  key: string;
  label: string;
  type: ConfigFieldType;
  description?: string;
  visibility?: "user" | "internal";
  defaultValue: ConfigValue;
  secretConfigured?: boolean;
  optionSource?: "rulesSkills.templates" | typeof AGENT_ACCOUNTS_OPTION_SOURCE;
  options?: ConfigFieldOption[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  step?: number;
}

export interface PluginDescriptor {
  id: PluginId;
  acronym: string;
  displayName: string;
  description: string;
  panelKind: PluginPanelKind;
  creatable: boolean;
  requiresDirectory: boolean;
  actions: PluginActionDescriptor[];
  hooks?: HookDescriptor[];
  triggers?: TriggerDescriptor[];
  uiContributions?: UiContributionDescriptor[];
  configFields: ConfigFieldDescriptor[];
}

export interface PluginConfigSection {
  pluginId: PluginId;
  displayName: string;
  fields: ConfigFieldDescriptor[];
}

export interface CloudxConfigValues {
  global: Record<string, ConfigValue>;
  plugins: Record<string, Record<string, ConfigValue>>;
}

export interface CloudxConfigResponse {
  globalFields: ConfigFieldDescriptor[];
  plugins: PluginConfigSection[];
  values: CloudxConfigValues;
}

export const CLOUDX_THEME_IDS = ["cloudx-neon", "minimalist-dark"] as const;

export type CloudxThemeId = (typeof CLOUDX_THEME_IDS)[number];

export const DEFAULT_CLOUDX_THEME_ID: CloudxThemeId = "cloudx-neon";

export const CLOUDX_THEME_OPTIONS: ConfigFieldOption[] = [
  { label: "CloudX Neon", value: "cloudx-neon" },
  { label: "Minimalist Dark", value: "minimalist-dark" }
];

export function isCloudxThemeId(value: ConfigValue | undefined): value is CloudxThemeId {
  return typeof value === "string" && CLOUDX_THEME_IDS.includes(value as CloudxThemeId);
}

export interface CreateTabRequest {
  pluginId: PluginId;
  cwd?: string;
  title?: string;
  createDirectory?: boolean;
  initialInput?: Record<string, unknown>;
  windowId: string;
  paneId: string;
  newPane?: boolean;
  splitDirection?: TabLayoutDirection;
  pluginMetadata?: PluginMetadataMap;
}

export type CodexSessionResumeMode = "new" | "picker" | "last" | "session";

export const DEFAULT_CODEX_MODEL = "gpt-6.1-sol";
export const CODEX_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type CodexReasoningEffort = typeof CODEX_REASONING_EFFORTS[number];

export interface CodexTerminalInitialInput {
  prompt?: string;
  model?: string;
  reasoningEffort?: CodexReasoningEffort;
  resume?: {
    mode: Exclude<CodexSessionResumeMode, "new">;
    sessionId?: string;
    all?: boolean;
    includeNonInteractive?: boolean;
  };
}

export interface CreateTabResponse {
  tab: WorkspaceTab;
  window: WorkspaceWindow;
}

export interface PathOption {
  value: string;
  label: string;
  detail?: string;
  kind: "root" | "directory";
}

export interface PathOptionsResponse {
  options: PathOption[];
}

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "type_changed";

export interface GitSetupState {
  canInitialize: boolean;
  canClone: boolean;
  canSetOrigin: boolean;
}

export interface GitRepositoryState {
  isRepository: boolean;
  cwd: string;
  rootPath?: string;
  folderEmpty: boolean;
  currentBranch?: string;
  headRef?: string;
  upstream?: string;
  originUrl?: string;
  defaultCompareRef?: string;
  compareRefs: string[];
  setup: GitSetupState;
}

export interface GitDiffFileSummary {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  statusCode: string;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface GitDiffSummary {
  compareRef?: string;
  files: GitDiffFileSummary[];
  truncated: boolean;
}

export interface GitDiffFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  statusCode: string;
  patch?: string;
  binary?: boolean;
  tooLarge?: boolean;
  message?: string;
}

export type FileSearchMode = "all" | "filename" | "content";

export interface FileSearchMatch {
  lineNumber?: number;
  column?: number;
  text: string;
  matchText?: string;
}

export interface FileSearchFileResult {
  path: string;
  type: FileSearchMode;
  entryType?: "file" | "directory";
  matches: FileSearchMatch[];
  truncated: boolean;
}

export interface FileSearchResult {
  query: string;
  mode: FileSearchMode;
  relativePath: string;
  glob?: string;
  files: FileSearchFileResult[];
  truncated: boolean;
  searchedAt: string;
}

export type WorktreeProjectStatus = "empty" | "blocked" | "ready";

export type WorktreeProjectDetectionSource = "project_dir" | "bare_dir" | "worktree_dir";

export type WorktreeRefKind = "local" | "remote" | "tag";

export type WorktreeCreateMode = "new_branch" | "existing_branch" | "remote_branch";

export interface WorktreeProjectSetupState {
  canInitialize: boolean;
  canClone: boolean;
  blockedReason?: string;
  candidateBarePaths?: string[];
}

export interface WorktreeRef {
  name: string;
  fullName: string;
  kind: WorktreeRefKind;
  commit: string;
  upstream?: string;
}

export interface WorktreeDirtyStatus {
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
}

export interface WorktreeSummary {
  folderName: string;
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  dirty: WorktreeDirtyStatus;
  sizeBytes?: number;
  sizeError?: string;
  sizePending?: boolean;
}

export interface WorktreeProjectState {
  cwd: string;
  projectDir: string;
  barePath: string;
  bareName: string;
  detectedFrom: WorktreeProjectDetectionSource;
  status: WorktreeProjectStatus;
  folderEmpty: boolean;
  originUrl?: string;
  refs: WorktreeRef[];
  worktrees: WorktreeSummary[];
  setup: WorktreeProjectSetupState;
  message?: string;
}

export interface VoiceAction {
  id: string;
  dependsOn: string[];
  targetTabId?: string;
  pluginId?: PluginId;
  hookId?: HookId;
  action: string;
  input: Record<string, unknown>;
  reason?: string;
}

export interface VoiceActionPlan {
  transcript: string;
  summary: string;
  actions: VoiceAction[];
}

export interface VoiceExecutionResult {
  accepted: boolean;
  plan: VoiceActionPlan;
  results: Array<{
    actionId: string;
    action: string;
    targetTabId?: string;
    status: "succeeded" | "failed" | "skipped";
    message?: string;
    result?: unknown;
  }>;
}

export interface WorkspaceSnapshot {
  activeTabId?: string;
  tabs: WorkspaceTab[];
  plugins: PluginDescriptor[];
  activeWindowId?: string;
  windows?: WorkspaceWindow[];
  templates?: WorkspaceLayoutTemplate[];
  persistence?: StatePersistenceStatus[];
}

export type CloudxNotificationLevel = "info" | "success" | "warning" | "error";

export interface CloudxNotification {
  id: string;
  title: string;
  body?: string;
  level: CloudxNotificationLevel;
  at: string;
}

export interface WorkspaceTabsUpdate {
  type: "tabs" | "workspace";
  activeTabId?: string;
  tabs: WorkspaceTab[];
  activeWindowId?: string;
  windows?: WorkspaceWindow[];
  templates?: WorkspaceLayoutTemplate[];
  persistence?: StatePersistenceStatus[];
}

export interface WorkspaceNotificationUpdate {
  type: "notification";
  notification: CloudxNotification;
}

export type TabLayoutDirection = "row" | "column";

export type WorkspaceLayoutInstruction =
  | {
      type: "open_tab_in_new_pane";
      tabId: string;
      paneId?: string;
      windowId?: string;
      splitDirection?: TabLayoutDirection;
    }
  | {
      type: "add_tab_to_active_pane";
      tabId: string;
      paneId?: string;
      windowId?: string;
      splitDirection?: TabLayoutDirection;
    }
  | {
      type: "select_pane";
      paneId: string;
      windowId?: string;
    }
  | {
      type: "split_pane";
      paneId?: string;
      windowId?: string;
      splitDirection?: TabLayoutDirection;
    }
  | {
      type: "select_window";
      windowId: string;
    };

export interface WorkspaceUiInstruction {
  type: "open_tab_settings";
  tabId: string;
  sectionId?: string;
}

export interface WorkspaceUiInstructionUpdate {
  type: "ui-instruction";
  instruction: WorkspaceUiInstruction;
}

export interface WorkspaceAutomationRunsUpdate {
  type: "automation-runs";
  runs: AutomationRunSummary[];
}

export type WorkspaceUpdate = WorkspaceTabsUpdate | WorkspaceNotificationUpdate | WorkspaceUiInstructionUpdate | WorkspaceAutomationRunsUpdate;

export interface TabPaneState {
  id: string;
  tabIds: string[];
  activeTabId?: string;
}

export type TabLayoutNode =
  | {
      type: "pane";
      pane: TabPaneState;
    }
  | {
      type: "split";
      id: string;
      direction: TabLayoutDirection;
      sizes: [number, number];
      children: [TabLayoutNode, TabLayoutNode];
    };

export interface TabLayoutState {
  root: TabLayoutNode;
  activePaneId: string;
}

export * from "./workspaceLayout.js";

export interface WorkspaceWindow {
  id: string;
  name: string;
  defaultCwd: string;
  layout: TabLayoutState;
  pluginMetadata?: PluginMetadataMap;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkspaceWindowRequest {
  name?: string;
  defaultCwd?: string;
  createDirectory?: boolean;
  pluginMetadata?: PluginMetadataMap;
}

export interface UpdateWorkspaceWindowRequest {
  name?: string;
  defaultCwd?: string;
  layout?: TabLayoutState;
  pluginMetadata?: PluginMetadataPatch;
}

export interface WorkspaceLayoutTemplateTab {
  id: string;
  pluginId: PluginId;
  title?: string;
  cwd?: string;
  relativeCwd?: string;
  initialInput?: Record<string, unknown>;
}

export interface WorkspaceLayoutTemplate {
  id: string;
  name: string;
  basePath: string;
  layout: TabLayoutState;
  tabs: WorkspaceLayoutTemplateTab[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkspaceLayoutTemplateRequest {
  name: string;
  basePath: string;
  windowId?: string;
}

export interface UpdateWorkspaceLayoutTemplateRequest {
  name?: string;
}

export interface ApplyWorkspaceLayoutTemplateRequest {
  projectPath: string;
  windowId?: string;
  name?: string;
}

export interface WorkspaceWindowSearchMatch {
  window: WorkspaceWindow;
  score: number;
  reasons: string[];
}

export interface SearchWorkspaceWindowsRequest {
  query: string;
}

export interface SearchWorkspaceWindowsResponse {
  query: string;
  matches: WorkspaceWindowSearchMatch[];
}

export interface WorkspaceStateResponse {
  activeTabId?: string;
  tabs: WorkspaceTab[];
  activeWindowId: string;
  windows: WorkspaceWindow[];
  templates: WorkspaceLayoutTemplate[];
  persistence?: StatePersistenceStatus[];
}

export type StatePersistenceMode = "available" | "degraded";

export interface StatePersistenceStatus {
  name: string;
  state: StatePersistenceMode;
  path: string;
  code?: string;
  message?: string;
  failedAt?: string;
  lastSuccessfulWriteAt?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCreateTabResponse(value: unknown): CreateTabResponse {
  if (!isRecord(value)) {
    throw new Error("Create tab response must be an object.");
  }
  const tab = value.tab;
  const window = value.window;
  if (!isCompleteWorkspaceTab(tab)) {
    throw new Error("Create tab response tab must be a complete WorkspaceTab.");
  }
  if (!hasCompleteWorkspaceWindowFields(window)) {
    throw new Error("Create tab response window must be a complete WorkspaceWindow.");
  }
  if (!isUsableTabLayoutState(window.layout)) {
    throw new Error("Create tab response window layout must be usable.");
  }
  if (!listTabLayoutPanes(window.layout.root).some((pane) => pane.tabIds.includes(tab.id))) {
    throw new Error("Create tab response tab must occur in the returned window layout.");
  }

  return {
    tab,
    window: {
      id: window.id,
      name: window.name,
      defaultCwd: window.defaultCwd,
      layout: window.layout,
      ...(window.pluginMetadata === undefined ? {} : { pluginMetadata: window.pluginMetadata }),
      createdAt: window.createdAt,
      updatedAt: window.updatedAt
    }
  };
}

export function isCompleteWorkspaceTab(value: unknown): value is WorkspaceTab {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.pluginId === "string" &&
    typeof value.title === "string" &&
    typeof value.cwd === "string" &&
    isTabStatus(value.status) &&
    isTabIndicator(value.indicator) &&
    (value.pluginMetadata === undefined || isPluginMetadataMap(value.pluginMetadata)) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string" &&
    (value.contextPath === undefined || typeof value.contextPath === "string") &&
    (value.statusMessage === undefined || typeof value.statusMessage === "string") &&
    (value.recovery === undefined || isTabRecovery(value.recovery)) &&
    (value.nativeWork === undefined || isCodexNativeWork(value.nativeWork) && value.nativeWork.tabId === value.id)
  );
}

export function isTabRecovery(value: unknown): value is TabRecovery {
  return isRecord(value) && (value.state === "missing" || value.state === "unavailable" || value.state === "retired") &&
    typeof value.message === "string" &&
    (value.conversationId === undefined || typeof value.conversationId === "string") &&
    (value.canResume === undefined || typeof value.canResume === "boolean") &&
    (value.startupFailed === undefined || typeof value.startupFailed === "boolean");
}

function isTabIndicator(value: unknown): value is TabIndicator {
  return (
    isRecord(value) &&
    isTabIndicatorColor(value.color) &&
    typeof value.label === "string" &&
    (value.message === undefined || typeof value.message === "string") &&
    typeof value.updatedAt === "string"
  );
}

function hasCompleteWorkspaceWindowFields(
  value: unknown
): value is Record<string, unknown> & Pick<WorkspaceWindow, "id" | "name" | "defaultCwd" | "createdAt" | "updatedAt"> & { pluginMetadata?: PluginMetadataMap } {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.defaultCwd === "string" &&
    (value.pluginMetadata === undefined || isPluginMetadataMap(value.pluginMetadata)) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isPluginMetadataMap(value: unknown): value is PluginMetadataMap {
  return isRecord(value) && Object.values(value).every((metadata) => isRecord(metadata));
}

function isTabStatus(value: unknown): value is TabStatus {
  return value === "idle" || value === "starting" || value === "running" || value === "waiting_approval" || value === "failed" || value === "completed" || value === "stopped";
}

function isTabIndicatorColor(value: unknown): value is TabIndicatorColor {
  return value === "green" || value === "yellow" || value === "red";
}

export function parseVoiceActionPlan(value: unknown): VoiceActionPlan {
  if (!isRecord(value)) {
    throw new Error("Voice plan must be an object.");
  }

  const transcript = value.transcript;
  const summary = value.summary;
  const actions = value.actions;

  if (typeof transcript !== "string" || transcript.trim().length === 0) {
    throw new Error("Voice plan transcript must be a non-empty string.");
  }
  if (typeof summary !== "string") {
    throw new Error("Voice plan summary must be a string.");
  }
  if (!Array.isArray(actions)) {
    throw new Error("Voice plan actions must be an array.");
  }

  const parsedActions = actions.map((action, index) => parseVoiceAction(action, index));
  const seenActionIds = new Set<string>();
  for (const [index, action] of parsedActions.entries()) {
    if (seenActionIds.has(action.id)) {
      throw new Error(`Voice action ${index} id must be unique: ${action.id}`);
    }
    for (const dependencyId of action.dependsOn) {
      if (!seenActionIds.has(dependencyId)) {
        throw new Error(`Voice action ${index} dependency must reference an earlier action: ${dependencyId}`);
      }
    }
    seenActionIds.add(action.id);
  }

  return {
    transcript,
    summary,
    actions: parsedActions
  };
}

export function parseVoiceExecutionResult(value: unknown): VoiceExecutionResult {
  if (!isRecord(value)) {
    throw new Error("Voice execution result must be an object.");
  }
  if (typeof value.accepted !== "boolean") {
    throw new Error("Voice execution result accepted must be a boolean.");
  }
  const plan = parseVoiceActionPlan(value.plan);
  if (!Array.isArray(value.results)) {
    throw new Error("Voice execution results must be an array.");
  }
  const results = value.results.map((result, index) => parseVoiceActionResult(result, index));
  if (results.length !== plan.actions.length) {
    throw new Error("Voice execution result count must match plan action count.");
  }
  for (const [index, result] of results.entries()) {
    const action = plan.actions[index]!;
    if (result.actionId !== action.id) {
      throw new Error(`Voice execution result ${index} actionId must match plan action id: ${action.id}`);
    }
    if (result.action !== action.action) {
      throw new Error(`Voice execution result ${index} action must match plan action: ${action.action}`);
    }
  }
  if (value.accepted !== results.every((result) => result.status === "succeeded")) {
    throw new Error("Voice execution result accepted must match whether every result succeeded.");
  }

  return {
    accepted: value.accepted,
    plan,
    results
  };
}

function parseVoiceActionResult(value: unknown, index: number): VoiceExecutionResult["results"][number] {
  if (!isRecord(value)) {
    throw new Error(`Voice execution result ${index} must be an object.`);
  }
  if (typeof value.actionId !== "string" || value.actionId.trim().length === 0) {
    throw new Error(`Voice execution result ${index} actionId must be a non-empty string.`);
  }
  if (typeof value.action !== "string" || value.action.trim().length === 0) {
    throw new Error(`Voice execution result ${index} action must be a non-empty string.`);
  }
  if (!isVoiceActionResultStatus(value.status)) {
    throw new Error(`Voice execution result ${index} status is invalid.`);
  }
  if (value.targetTabId !== undefined && typeof value.targetTabId !== "string") {
    throw new Error(`Voice execution result ${index} targetTabId must be a string.`);
  }
  if (value.message !== undefined && typeof value.message !== "string") {
    throw new Error(`Voice execution result ${index} message must be a string.`);
  }

  return {
    actionId: value.actionId,
    action: value.action,
    ...(value.targetTabId === undefined ? {} : { targetTabId: value.targetTabId }),
    status: value.status,
    ...(value.message === undefined ? {} : { message: value.message }),
    ...("result" in value ? { result: value.result } : {})
  };
}

function isVoiceActionResultStatus(value: unknown): value is VoiceExecutionResult["results"][number]["status"] {
  return value === "succeeded" || value === "failed" || value === "skipped";
}

export function parseVoiceAction(value: unknown, index = 0): VoiceAction {
  if (!isRecord(value)) {
    throw new Error(`Voice action ${index} must be an object.`);
  }
  if (typeof value.action !== "string" || value.action.trim().length === 0) {
    throw new Error(`Voice action ${index} must include an action name.`);
  }
  if (!isRecord(value.input)) {
    throw new Error(`Voice action ${index} input must be an object.`);
  }
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    throw new Error(`Voice action ${index} must include a stable id.`);
  }
  if (!Array.isArray(value.dependsOn) || value.dependsOn.some((dependencyId) => typeof dependencyId !== "string" || !dependencyId.trim())) {
    throw new Error(`Voice action ${index} dependsOn must be an array of action ids.`);
  }
  const dependsOn = value.dependsOn.map((dependencyId) => (dependencyId as string).trim());
  if (new Set(dependsOn).size !== dependsOn.length) {
    throw new Error(`Voice action ${index} dependsOn must not contain duplicate action ids.`);
  }

  return {
    id: value.id.trim(),
    dependsOn,
    ...(typeof value.targetTabId === "string" ? { targetTabId: value.targetTabId } : {}),
    ...(typeof value.pluginId === "string" ? { pluginId: value.pluginId } : {}),
    ...(typeof value.hookId === "string" ? { hookId: value.hookId } : {}),
    action: value.action,
    input: stripNullishValues(value.input),
    ...(typeof value.reason === "string" ? { reason: value.reason } : {})
  };
}

function stripNullishValues(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => [key, isRecord(value) ? stripNullishValues(value) : value])
  );
}

export * from "./workspaceCleanup.js";
export * from "./forgeResources.js";
export * from "./forgeCheckoutEvidence.js";
export * from "./forgeGitHistory.js";
export * from "./forgeDiagnosticSnapshots.js";

export * from "./terminalCapabilities.js";
export * from "./terminalOutput.js";
export * from "./terminalMemory.js";
export * from "./hardware.js";
export * from "./codexStorage.js";

export * from "./humanRequests.js";

export * from "./forgeBatchRecovery.js";
