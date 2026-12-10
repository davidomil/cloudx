import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type RefObject } from "react";
import { AlertTriangle, Bell, BellRing, Bot, CheckCheck, ChevronDown, Columns2, GitBranch, LayoutTemplate, Maximize2, Mic, MicOff, Minimize2, Monitor, MoreHorizontal, PanelTopOpen, Pencil, Play, Plus, RefreshCw, Rows3, Save, Search, Settings, SquarePlus, Trash2, Wifi, WifiOff, Wrench, X } from "lucide-react";

import { AGENT_ACCOUNT_HOOKS, AGENT_ACCOUNTS_PLUGIN_ID, AGENT_TERMINAL_PLUGIN_ID, AGENT_USAGE_PLUGIN_ID, isAgentProviderId, type AgentAccountsState, type AgentProviderId, type AgentSelection, DEFAULT_WORKSPACE_MAX_PANES, isAgentTab, type AgentUsageReadResult, RULES_SKILLS_PLUGIN_ID, UI_RENDERER_ICON_BUTTON, UI_RENDERER_STATUS_DOT, readWorkspaceUiInstruction, type AutomationRunSummary, type CloudxConfigResponse, type CloudxConfigValues, type CloudxNotification, type CloudxRule, type CodexSessionResumeMode, type ConfigValue, type CreateTabRequest, type PersonalityTemplate, type PluginDescriptor, type PluginId, type RulesSkillsGitState, type RulesSkillsStore, type StatePersistenceStatus, type TabLayoutState, type UiContributionDescriptor, type UiContributionSlot, type VoiceExecutionResult, type PlannerAccountSelection, type WorkspaceLayoutTemplate, type WorkspaceStateResponse, type WorkspaceTab, type WorkspaceTabsUpdate, type WorkspaceUiInstruction, type WorkspaceWindow } from "@cloudx/shared";

import {
  applyLayoutTemplate,
  callHook,
  clearPluginSecret,
  closeTab,
  createTab,
  createWindow,
  deleteAllNotifications,
  deleteLayoutTemplate,
  deleteNotification,
  deleteWindow,
  emitTrigger,
  getAutomationCatalog,
  getAutomationGroups,
  getConfig,
  getHealth,
  getNotifications,
  getPlugins,
  getWorkspace,
  isWorkspaceLayoutDurable,
  persistWindowLayout,
  persistWorkspace,
  recoverTab,
  saveLayoutTemplate,
  searchWorkspaceWindows,
  selectWindow,
  setActiveTab,
  startAudioStream,
  submitTranscript,
  updateConfig,
  updateLayoutTemplate,
  updateWindow,
  voiceAudioConstraints,
  type VoiceAudioStreamSession
} from "../api.js";
import { createBrowserId } from "./browserId.js";
import { ControlButton } from "./Control.js";
import { HumanRequestAttention } from "./HumanRequests.js";
import { activeAutomationTriggerIds as triggerIdsFromAutomation, type TriggerEmitter } from "./automationTriggers.js";
import { disposeFileBrowserPanelStatesExcept } from "./fileBrowserPanelState.js";
import { disposeFileBrowserTransfersExcept } from "./fileBrowserTransfers.js";
import { disposeDocumentationIngestController, disposeDocumentationIngestControllersExcept } from "./documentationPanelQueue.js";
import { PathEntry } from "./PathEntry.js";
import { TabPanel } from "./TabPanel.js";
import { WorkspaceTabStrip } from "./WorkspaceTabStrip.js";
import { WorkspaceRecoveryPanel } from "./WorkspaceRecoveryPanel.js";
import type { RecoverTabRequest } from "@cloudx/shared";
import {
  activatePane,
  activatePaneTab,
  addTabToPane,
  defaultLayout,
  findPane,
  findPaneContainingTab,
  isPaneTabActive,
  listPanes,
  paneCount,
  placeTabInPane,
  reconcileLayout,
  removePane,
  removeTabFromPanes,
  resolveTabCreationPaneId,
  resizeSplit,
  splitPane,
  type LayoutDirection,
  type LayoutNode,
  type Pane
} from "./layout.js";
import { shouldSubmitVoiceConsoleKey } from "./keyboard.js";
import { SettingsDialog } from "./SettingsDialog.js";
import { useCloudxUpdate } from "./CloudxUpdatePanel.js";
import { clearFocusedAttention, isTabFocused, updateAttentionTabs } from "./tabAttention.js";
import { applyTerminalColorTheme, applyTerminalUiScale, disposeTerminalView, disposeTerminalViewsExcept } from "./terminalViewStore.js";
import { applyCloudxTheme, readTerminalColorTheme } from "./theme.js";
import { normalizeUiScale, uiScaleFactor } from "./uiScale.js";
import { browserNotificationPermissionState, NOTIFICATION_TOAST_MS, requestBrowserNotificationPermission, showBrowserNotification, upsertNotification, type BrowserNotificationPermissionState } from "./notifications.js";
import { noSystemTextAssistProps } from "./inputAssist.js";
import { attemptPortraitOrientationLock } from "./orientationLock.js";
import { useOutsidePointerDismiss } from "./outsidePointer.js";
import { AgentSwitchMenu, useAgentSwitchMenu } from "./AgentSwitchMenu.js";
import { VoicePlannerAccountChoice } from "./VoicePlannerAccountChoice.js";
import { startConfirmedVoiceCapture } from "./voiceCapture.js";
import { openNativeWorkDetails } from "./nativeWorkDetails.js";
import { useCooperationBoards } from "./cooperation/cooperationBoards.js";
import { agentSelection, agentTabChoices } from "./agentTabChoice.js";
import { ClaudeLaunchModeControl, claudeLaunchModeLabel } from "./ClaudeLaunchModeControl.js";
import { CLAUDE_SETTINGS_HOOKS, type ClaudeGlobalSettings, type ClaudeLaunchMode } from "@cloudx/shared";
import { UsageButton, UsageHoverCard, useAgentUsage, usageLine, useUsageHover } from "./AgentUsage.js";
import { RulesSkillsPanel, TemplateSelect, cloudxRuleFromEdit, pluginMetadataForTemplate, selectedTemplateId } from "./RulesSkillsPanel.js";
import {
  PLUGIN_WEBVIEW_RENDERER,
  PluginWebviewPanel,
  UiContributionRegistry,
  buildUiContributionHookInput,
  collectUiContributions,
  selectPluginPanelContribution,
  selectTabIndicatorContribution,
  selectTabSettingsContributions,
  type UiContributionRenderContext
} from "./uiContributions.js";

type CallUiHook = NonNullable<UiContributionRenderContext["callHook"]>;
import { applyVoiceWorkspaceResultsToWorkspace, buildClientVoiceContext, voiceConsoleValue } from "./voiceWorkspace.js";
import { WebViewerPanel } from "./WebViewerPanel.js";
import { WorktreeManagerPanel } from "./WorktreeManagerPanel.js";
import { parseWorkspaceSocketUpdate } from "./workspaceSocketUpdate.js";
import { WorkspaceWriteCoordinator } from "./workspaceWriteCoordinator.js";
import type { AutomationPanelState, AutomationPanelStateUpdater } from "./AutomationPanel.js";
import type { DocumentationPanelState, DocumentationPanelStateUpdater } from "./DocumentationPanel.js";

type ConnectionStatus = "checking" | "connected" | "disconnected";

const AUDIO_INPUT_KEY = "cloudx-audio-input-v1";
const MOBILE_ACTIONS_QUERY = "(max-width: 760px), all and (hover: none) and (pointer: coarse) and (max-width: 960px) and (max-height: 520px)";
const WORKSPACE_SOCKET_RECONNECT_BASE_MS = 500;
const WORKSPACE_SOCKET_RECONNECT_MAX_MS = 5_000;
function forgeRepositorySettingsKey(values: Record<string, ConfigValue> | undefined): string {
  return JSON.stringify([values?.provider, values?.apiUrl, values?.projectPath]);
}

const CooperationPanel = lazy(() => import("./cooperation/CooperationPanel.js").then(module => ({ default: module.CooperationPanel })));
const HardwarePanel = lazy(() => import("./hardware/HardwarePanel.js").then(module => ({ default: module.HardwarePanel })));
const AutomationPanel = lazy(() => import("./AutomationPanel.js").then((module) => ({ default: module.AutomationPanel })));
const DocumentationPanel = lazy(() => import("./DocumentationPanel.js").then((module) => ({ default: module.DocumentationPanel })));
const FileBrowserPanel = lazy(() => import("./FileBrowserPanel.js").then((module) => ({ default: module.FileBrowserPanel })));
const JiraPanel = lazy(() => import("./JiraPanel.js").then((module) => ({ default: module.JiraPanel })));
const ForgePanel = lazy(() => import("./ForgePanel.js").then((module) => ({ default: module.ForgePanel })));
const TerminalPanel = lazy(() => import("./TerminalPanel.js").then((module) => ({ default: module.TerminalPanel })));

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window === "undefined" ? false : window.matchMedia(query).matches));
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const mediaQuery = window.matchMedia(query);
    const updateMatches = () => setMatches(mediaQuery.matches);
    updateMatches();
    mediaQuery.addEventListener("change", updateMatches);
    return () => mediaQuery.removeEventListener("change", updateMatches);
  }, [query]);
  return matches;
}

function usePortraitOrientationLock() {
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const requestLock = () => {
      void attemptPortraitOrientationLock(window, document);
    };
    requestLock();
    document.addEventListener("pointerdown", requestLock, { passive: true });
    document.addEventListener("visibilitychange", requestLock);
    window.screen.orientation?.addEventListener("change", requestLock);
    return () => {
      document.removeEventListener("pointerdown", requestLock);
      document.removeEventListener("visibilitychange", requestLock);
      window.screen.orientation?.removeEventListener("change", requestLock);
    };
  }, []);
}

function useMobileZoomSuppression() {
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia("(hover: none) and (pointer: coarse)").matches) {
      return;
    }
    const preventGestureZoom = (event: Event) => event.preventDefault();
    const preventMultiTouchZoom = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        event.preventDefault();
      }
    };
    document.addEventListener("gesturestart", preventGestureZoom, { passive: false } as AddEventListenerOptions);
    document.addEventListener("gesturechange", preventGestureZoom, { passive: false } as AddEventListenerOptions);
    document.addEventListener("gestureend", preventGestureZoom, { passive: false } as AddEventListenerOptions);
    document.addEventListener("touchmove", preventMultiTouchZoom, { passive: false });
    return () => {
      document.removeEventListener("gesturestart", preventGestureZoom);
      document.removeEventListener("gesturechange", preventGestureZoom);
      document.removeEventListener("gestureend", preventGestureZoom);
      document.removeEventListener("touchmove", preventMultiTouchZoom);
    };
  }, []);
}

export function commitPaneForTabCreation(current: TabLayoutState, paneId: string, commitLayout: (layout: TabLayoutState) => void): void {
  const nextLayout = activatePane(current, paneId);
  if (nextLayout !== current) {
    commitLayout(nextLayout);
  }
}

export function App() {
  const initialLayout = useMemo(() => defaultLayout(), []);
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [config, setConfig] = useState<CloudxConfigResponse | undefined>();
  const [forgeRepositoryChange, setForgeRepositoryChange] = useState({ version: 0, pending: false });
  const [hardwareOwnerRequest, setHardwareOwnerRequest] = useState<{ tabId: string; panelId: string; requestId: string }>();
  const [rulesSkillsStore, setRulesSkillsStore] = useState<RulesSkillsStore | undefined>();
  const rulesSkillsStoreRef = useRef<RulesSkillsStore | undefined>(undefined);
  const rulesSkillsQueue = useRef(Promise.resolve());
  const [rulesSkillsGit, setRulesSkillsGit] = useState<RulesSkillsGitState>();
  const [tabs, setTabs] = useState<WorkspaceTab[]>([]);
  const [windows, setWindows] = useState<WorkspaceWindow[]>([]);
  const [activeWindowId, setActiveWindowId] = useState<string | undefined>();
  const [templates, setTemplates] = useState<WorkspaceLayoutTemplate[]>([]);
  const [layout, setLayout] = useState<TabLayoutState>(initialLayout);
  const [activeTabId, setActiveTabId] = useState<string | undefined>();
  const [createOpen, setCreateOpen] = useState(false);
  const [windowMenuOpen, setWindowMenuOpen] = useState(false);
  const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  const [mobileVoiceOpen, setMobileVoiceOpen] = useState(false);
  const [maximizedPaneId, setMaximizedPaneId] = useState<string | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsCategory, setSettingsCategory] = useState("general");
  const [tabSettings, setTabSettings] = useState<{ tabId: string; sectionId?: string } | undefined>();
  const [createTargetPaneId, setCreateTargetPaneId] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [layoutPersistenceError, setLayoutPersistenceError] = useState<string | undefined>();
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("checking");
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "processing">("idle");
  const [voiceMessage, setVoiceMessage] = useState<string | undefined>();
  const [liveTranscript, setLiveTranscript] = useState<string | undefined>();
  const [manualTranscript, setManualTranscript] = useState("");
  const [voiceChoice, setVoiceChoice] = useState<{ action: "send" | "record"; controller: AbortController; run: (selection: PlannerAccountSelection, signal: AbortSignal) => Promise<void> }>();
  const voiceChoicePending = useRef(false);
  const voiceInputController = useRef<AbortController | undefined>(undefined);
  const [notifications, setNotifications] = useState<CloudxNotification[]>([]);
  const [notificationToastIds, setNotificationToastIds] = useState<Set<string>>(() => new Set());
  const [notificationCenterOpen, setNotificationCenterOpen] = useState(false);
  const [persistenceStatuses, setPersistenceStatuses] = useState<StatePersistenceStatus[]>([]);
  const [browserNotificationState, setBrowserNotificationState] = useState<BrowserNotificationPermissionState>(() => browserNotificationPermissionState());
  const [activeAutomationTriggerIds, setActiveAutomationTriggerIds] = useState<Set<string>>(() => new Set());
  const [automationRuns, setAutomationRuns] = useState<AutomationRunSummary[]>([]);
  const [attentionTabIds, setAttentionTabIds] = useState<Set<string>>(() => new Set());
  const [documentationPanelStates, setDocumentationPanelStates] = useState<Record<string, DocumentationPanelState>>({});
  const [automationPanelStates, setAutomationPanelStates] = useState<Record<string, AutomationPanelState>>({});
  const [selectedAudioInputId, setSelectedAudioInputId] = useState<string | undefined>(() => loadAudioInputId());
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [audioInputMenuOpen, setAudioInputMenuOpen] = useState(false);
  const [audioInputError, setAudioInputError] = useState<string | undefined>();
  const tabsRef = useRef<WorkspaceTab[]>([]);
  const windowsRef = useRef<WorkspaceWindow[]>([]);
  const activeWindowIdRef = useRef<string | undefined>(undefined);
  const layoutRef = useRef<TabLayoutState>(initialLayout);
  const activeTabIdRef = useRef<string | undefined>(undefined);
  const workspaceUpdateVersionRef = useRef(0);
  const createTargetPaneIdRef = useRef<string | undefined>(undefined);
  const pendingLayoutPersistWindowIdRef = useRef<string | undefined>(undefined);
  const pendingLayoutBaseRef = useRef<TabLayoutState | undefined>(undefined);
  const pendingLayoutPersistRef = useRef<TabLayoutState | undefined>(undefined);
  const layoutPersistenceErrorRef = useRef<string | undefined>(undefined);
  const workspaceWritesRef = useRef<WorkspaceWriteCoordinator | undefined>(undefined);
  workspaceWritesRef.current ??= new WorkspaceWriteCoordinator(
    async (windowId, persistedLayout) => {
      await persistWindowLayout(windowId, persistedLayout);
      if (pendingLayoutPersistWindowIdRef.current === windowId && pendingLayoutPersistRef.current === persistedLayout) {
        clearPendingLayoutPersistence();
        resolveLayoutPersistenceError();
      }
    },
    200,
    (err) => {
      const message = err instanceof Error ? err.message : String(err);
      layoutPersistenceErrorRef.current = message;
      setLayoutPersistenceError(message);
    }
  );
  const workspaceWrites = workspaceWritesRef.current;
  const saveWorkspace = useCallback(() => workspaceWrites.flushDurably(persistWorkspace), [workspaceWrites]);
  const cloudxUpdate = useCloudxUpdate(settingsOpen, saveWorkspace);
  const audioSessionRef = useRef<VoiceAudioStreamSession | undefined>(undefined);
  const notificationToastTimersRef = useRef<Map<string, number>>(new Map());
  const topbarMicControlRef = useRef<HTMLDivElement | null>(null);
  const footerMicControlRef = useRef<HTMLDivElement | null>(null);
  const mobileActionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void refresh();
    const closeWorkspaceSocket = subscribeWorkspaceUpdates(
      (update) => {
        if (update.windows && update.templates && update.activeWindowId) {
          workspaceUpdateVersionRef.current += 1;
          applyWorkspaceState({
            tabs: update.tabs,
            activeTabId: update.activeTabId,
            windows: update.windows,
            activeWindowId: update.activeWindowId,
            templates: update.templates,
            persistence: update.persistence
          }, { preservePendingLayout: true });
        } else {
          applyWorkspaceTabs(update.tabs, update.activeTabId);
        }
        setConnectionStatus("connected");
      },
      (notification) => receiveNotification(notification),
      (runs) => setAutomationRuns(runs),
      (instruction) => applyHookUiInstruction(instruction),
      () => setConnectionStatus("disconnected")
    );
    const interval = window.setInterval(() => void checkConnection(), 5000);
    return () => {
      voiceChoicePending.current = false;
      voiceInputController.current?.abort(new Error("Voice input closed."));
      audioSessionRef.current?.cancel();
      closeWorkspaceSocket();
      workspaceWritesRef.current?.dispose();
      clearNotificationToastTimers();
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    const updatePermissionState = () => setBrowserNotificationState(browserNotificationPermissionState());
    window.addEventListener("focus", updatePermissionState);
    document.addEventListener("visibilitychange", updatePermissionState);
    return () => {
      window.removeEventListener("focus", updatePermissionState);
      document.removeEventListener("visibilitychange", updatePermissionState);
    };
  }, []);

  useEffect(() => {
    void refreshAudioInputs();
    if (typeof navigator === "undefined") {
      return;
    }
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) {
      return;
    }
    const handleDeviceChange = () => void refreshAudioInputs();
    mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  }, []);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    const tabIds = new Set(tabs.map((tab) => tab.id));
    setDocumentationPanelStates((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([tabId]) => tabIds.has(tabId)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
    setAutomationPanelStates((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([tabId]) => tabIds.has(tabId)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [tabs]);

  useEffect(() => {
    windowsRef.current = windows;
  }, [windows]);

  useEffect(() => {
    activeWindowIdRef.current = activeWindowId;
  }, [activeWindowId]);

  useEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);

  useEffect(() => {
    if (!audioInputMenuOpen) {
      return;
    }
    function closeAudioInputMenuOnOutsidePointer(event: PointerEvent) {
      const target = event.target as Node;
      if (topbarMicControlRef.current?.contains(target) || footerMicControlRef.current?.contains(target)) {
        return;
      }
      setAudioInputMenuOpen(false);
    }
    document.addEventListener("pointerdown", closeAudioInputMenuOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeAudioInputMenuOnOutsidePointer);
  }, [audioInputMenuOpen]);

  useOutsidePointerDismiss(mobileActionsOpen, mobileActionsRef, () => setMobileActionsOpen(false));

  useEffect(() => {
    if (!findPane(layout.root, layout.activePaneId)) {
      updateLayout((current) => activatePane(current, listPanes(current.root)[0]?.id ?? defaultLayout().activePaneId));
    }
    if (maximizedPaneId && !findPane(layout.root, maximizedPaneId)) {
      setMaximizedPaneId(undefined);
    }
  }, [layout, maximizedPaneId]);

  useEffect(() => {
    setMaximizedPaneId(undefined);
  }, [activeWindowId]);

  useEffect(() => {
    const tabIds = new Set(tabs.map((tab) => tab.id));
    disposeTerminalViewsExcept(tabIds);
    disposeFileBrowserPanelStatesExcept(tabIds);
    disposeFileBrowserTransfersExcept(tabIds);
    disposeDocumentationIngestControllersExcept(tabIds);
  }, [tabs]);

  useEffect(() => {
    setAttentionTabIds((current) => clearFocusedAttention(current, layout));
  }, [layout]);

  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab])), [tabs]);
  const pluginById = useMemo(() => new Map(plugins.map((plugin) => [plugin.id, plugin])), [plugins]);
  const cooperationEnabled = pluginById.has("cooperation");
  const cooperation = useCooperationBoards(cooperationEnabled, tabs.map(tab => `${tab.id}:${tab.title}`).join(":"));
  const agentSwitch = useAgentSwitchMenu(pluginById.has(AGENT_ACCOUNTS_PLUGIN_ID) || cooperationEnabled);
  const usageHover = useUsageHover();
  const usageAvailable = pluginById.has(AGENT_USAGE_PLUGIN_ID);
  const panes = useMemo(() => listPanes(layout.root), [layout.root]);
  const activePaneId = layout.activePaneId;
  const splitDisabledReason = panes.length >= DEFAULT_WORKSPACE_MAX_PANES
    ? `Maximum of ${DEFAULT_WORKSPACE_MAX_PANES} panes reached. Close a pane before splitting again.`
    : findPane(layout.root, activePaneId) ? undefined : "Select a pane before splitting.";
  const canSplitWorkspace = !splitDisabledReason;
  const degradedPersistence = useMemo(() => degradedPersistenceStatuses(persistenceStatuses), [persistenceStatuses]);
  const persistenceLabel = persistenceWarningLabel(degradedPersistence);
  const persistenceTitle = persistenceWarningTitle(degradedPersistence);
  const serverLabel = window.location.host || "Cloudx";
  const activeTab = activeTabId ? tabById.get(activeTabId) : undefined;
  const activeWindow = activeWindowId ? windows.find((window) => window.id === activeWindowId) : windows[0];
  const microphoneUnavailableReason = getMicrophoneUnavailableReason();
  const { aiControlEnabled, voiceCommandsEnabled, microphoneEnabled } = voiceControlSettings(config?.values.global);
  const uiScale = normalizeUiScale(config?.values.global.uiScale);
  const voiceConsoleText = voiceConsoleValue(voiceState, manualTranscript, voiceMessage, liveTranscript);
  const uiContributions = useMemo(() => collectUiContributions(plugins), [plugins]);
  const mobileActionsEnabled = useMediaQuery(MOBILE_ACTIONS_QUERY);

  usePortraitOrientationLock();
  useMobileZoomSuppression();

  useLayoutEffect(() => {
    if (!config) {
      return;
    }
    applyCloudxTheme(config.values.global.themeId);
    applyTerminalColorTheme(readTerminalColorTheme());
  }, [config?.values.global.themeId]);

  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--ui-scale", uiScaleFactor(uiScale));
    applyTerminalUiScale(uiScale);
  }, [uiScale]);

  async function refresh() {
    const workspaceUpdateVersion = workspaceUpdateVersionRef.current;
    setConnectionStatus("checking");
    try {
      const [pluginList, workspaceState, configState, activeTriggers, notificationHistory] = await Promise.all([
        getPlugins(),
        getWorkspace(),
        getConfig(),
        loadActiveAutomationTriggerIds(),
        getNotifications(),
        loadRulesSkillsStore()
      ]);
      setPlugins(pluginList);
      setConfig(configState);
      setActiveAutomationTriggerIds(activeTriggers);
      setNotifications(notificationHistory);
      if (workspaceUpdateVersionRef.current === workspaceUpdateVersion) {
        applyWorkspaceState(workspaceState);
      }
      setConnectionStatus("connected");
      setError(undefined);
    } catch (err) {
      setConnectionStatus("disconnected");
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const callRulesSkills = useCallback(<T extends { store?: RulesSkillsStore; git?: RulesSkillsGitState } = { store: RulesSkillsStore },>(operation: string, input: Record<string, unknown> | ((store: RulesSkillsStore | undefined) => Record<string, unknown>) = {}) => {
    const request = rulesSkillsQueue.current.then(async () => {
      try {
        const result = await callHook<T>(`rules-skills.${operation}`, typeof input === "function" ? input(rulesSkillsStoreRef.current) : input);
        if (result.store) {
          rulesSkillsStoreRef.current = result.store;
          setRulesSkillsStore(result.store);
        }
        if (result.git) setRulesSkillsGit(result.git);
        return result;
      } catch (error) {
        if (operation === "git.setOrigin") setRulesSkillsGit(undefined);
        throw error;
      }
    });
    rulesSkillsQueue.current = request.then(() => undefined, () => undefined);
    return request;
  }, []);

  const loadRulesSkillsStore = useCallback(async (): Promise<RulesSkillsStore | undefined> => {
    try {
      const result = await callRulesSkills("catalog.list");
      return result.store;
    } catch {
      return undefined;
    }
  }, [callRulesSkills]);

  const handleRefreshRulesSkillsStore = useCallback(async () => {
    await callRulesSkills("catalog.list");
  }, [callRulesSkills]);

  const callRulesSkillsGit = useCallback((operation: string, input: Record<string, unknown> = {}) => {
    return callRulesSkills<{ git: RulesSkillsGitState }>(`git.${operation}`, input);
  }, [callRulesSkills]);

  const loadRulesSkillsGit = useCallback(async () => {
    const result = await callRulesSkillsGit("status");
    return result.git;
  }, [callRulesSkillsGit]);

  const setRulesSkillsGitOrigin = useCallback(async (originUrl: string) => {
    const result = await callRulesSkillsGit("setOrigin", { originUrl });
    return result.git;
  }, [callRulesSkillsGit]);

  const pullRulesSkillsGit = useCallback(async (expectedOriginUrl: string) => {
    const result = await callRulesSkillsGit("pull", { expectedOriginUrl });
    return result.git;
  }, [callRulesSkillsGit]);

  const pushRulesSkillsGit = useCallback(async (expectedOriginUrl: string) => {
    const result = await callRulesSkillsGit("push", { expectedOriginUrl });
    return result.git;
  }, [callRulesSkillsGit]);

  function applyWorkspaceState(state: WorkspaceStateResponse, options: { preservePendingLayout?: boolean } = {}) {
    let pendingMerge = options.preservePendingLayout ? workspaceStateWithPreservedLayout(state, layoutRef.current, pendingLayoutPersistWindowIdRef.current, pendingLayoutBaseRef.current, activeTabIdRef.current) : undefined;
    const incomingPendingWindow = state.windows.find((window) => window.id === pendingLayoutPersistWindowIdRef.current);
    const pendingLayout = pendingLayoutPersistRef.current;
    const durableLayout = isWorkspaceLayoutDurable(state);
    const serverPersistedPendingLayout = durableLayout && incomingPendingWindow && pendingLayout ? tabLayoutsEqual(incomingPendingWindow.layout, pendingLayout) : false;
    if (pendingMerge?.decision === "accepted-server" && (workspaceWrites.hasUnsettledLayoutWrite() || layoutPersistenceErrorRef.current !== undefined) && !serverPersistedPendingLayout) {
      pendingMerge = workspaceStateWithPreservedLayout(state, layoutRef.current, pendingLayoutPersistWindowIdRef.current, undefined, activeTabIdRef.current);
    }
    if (pendingMerge?.decision === "accepted-server" && durableLayout && (layoutPersistenceErrorRef.current === undefined || serverPersistedPendingLayout)) {
      clearPendingLayoutPersistence();
      if (serverPersistedPendingLayout) {
        resolveLayoutPersistenceError();
      }
    }
    const effectiveState = pendingMerge?.state ?? state;
    const nextLayout = effectiveState.windows.find((window) => window.id === effectiveState.activeWindowId)?.layout ?? effectiveState.windows[0]?.layout ?? defaultLayout();
    tabsRef.current = effectiveState.tabs;
    windowsRef.current = effectiveState.windows;
    activeWindowIdRef.current = effectiveState.activeWindowId;
    layoutRef.current = nextLayout;
    activeTabIdRef.current = effectiveState.activeTabId;
    setTabs(effectiveState.tabs);
    setWindows(effectiveState.windows);
    setActiveWindowId(effectiveState.activeWindowId);
    setTemplates(effectiveState.templates);
    setActiveTabId(effectiveState.activeTabId);
    setPersistenceStatuses(effectiveState.persistence ?? []);
    commitLayout(nextLayout, { persist: false });
  }

  function applyWorkspaceTabs(nextTabs: WorkspaceTab[], nextActiveTabId?: string) {
    const previousTabs = new Map(tabsRef.current.map((tab) => [tab.id, tab]));
    const nextLayout = reconcileLayout(layoutRef.current, nextTabs, nextActiveTabId);
    tabsRef.current = nextTabs;
    layoutRef.current = nextLayout;
    activeTabIdRef.current = nextActiveTabId;
    setTabs(nextTabs);
    setActiveTabId(nextActiveTabId);
    commitLayout(nextLayout);
    setAttentionTabIds((current) => updateAttentionTabs(current, previousTabs, nextTabs, nextLayout));
  }

  async function checkConnection() {
    try {
      await getHealth();
    } catch {
      setConnectionStatus("disconnected");
    }
  }

  async function loadActiveAutomationTriggerIds(): Promise<Set<string>> {
    const [catalog, groups] = await Promise.all([getAutomationCatalog(), getAutomationGroups()]);
    return triggerIdsFromAutomation(groups, catalog);
  }

  async function refreshActiveAutomationTriggerIds(): Promise<void> {
    setActiveAutomationTriggerIds(await loadActiveAutomationTriggerIds());
  }

  async function handleEmitTrigger(triggerId: string, payload: Record<string, unknown> = {}): Promise<void> {
    await emitTrigger(triggerId, payload);
    setError(undefined);
  }

  function receiveNotification(notification: CloudxNotification) {
    setNotifications((current) => upsertNotification(current, notification));
    setNotificationToastIds((current) => new Set(current).add(notification.id));
    scheduleNotificationToastCollapse(notification.id);
    showBrowserNotification(notification);
  }

  function scheduleNotificationToastCollapse(id: string) {
    const existing = notificationToastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      notificationToastTimersRef.current.delete(id);
      setNotificationToastIds((current) => notificationToastIdsAfterDismiss(current, id));
    }, NOTIFICATION_TOAST_MS);
    notificationToastTimersRef.current.set(id, timer);
  }

  function dismissNotificationToast(id: string) {
    const existing = notificationToastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      notificationToastTimersRef.current.delete(id);
    }
    setNotificationToastIds((current) => notificationToastIdsAfterDismiss(current, id));
  }

  async function dismissNotification(id: string) {
    setError(undefined);
    try {
      const nextNotifications = await deleteNotification(id);
      const existing = notificationToastTimersRef.current.get(id);
      if (existing !== undefined) {
        window.clearTimeout(existing);
        notificationToastTimersRef.current.delete(id);
      }
      setNotifications(nextNotifications);
      setNotificationToastIds((current) => notificationToastIdsAfterDismiss(current, id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function dismissAllNotifications() {
    setError(undefined);
    try {
      const nextNotifications = await deleteAllNotifications();
      clearNotificationToastTimers();
      setNotifications(nextNotifications);
      setNotificationToastIds(new Set());
      setNotificationCenterOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function clearNotificationToastTimers() {
    for (const timer of notificationToastTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    notificationToastTimersRef.current.clear();
  }

  async function handleRequestBrowserNotifications() {
    setBrowserNotificationState(await requestBrowserNotificationPermission());
  }

  function commitLayout(nextLayout: TabLayoutState, options: { persist?: boolean; windowId?: string; baseLayout?: TabLayoutState } = {}) {
    const windowId = options.windowId ?? activeWindowIdRef.current;
    const previousWindowLayout = options.baseLayout ?? (windowId ? windowsRef.current.find((window) => window.id === windowId)?.layout : undefined);
    if (!windowId || windowId === activeWindowIdRef.current) {
      layoutRef.current = nextLayout;
      setLayout(nextLayout);
    }
    if (windowId) {
      const updatedAt = options.persist === false ? undefined : new Date().toISOString();
      const withCommittedLayout = (window: WorkspaceWindow): WorkspaceWindow =>
        window.id === windowId ? { ...window, layout: nextLayout, ...(updatedAt ? { updatedAt } : {}) } : window;
      setWindows((current) => current.map(withCommittedLayout));
      windowsRef.current = windowsRef.current.map(withCommittedLayout);
    }
    if (options.persist === false || !windowId) {
      return;
    }
    if (pendingLayoutPersistWindowIdRef.current !== windowId || !pendingLayoutBaseRef.current) {
      pendingLayoutBaseRef.current = previousWindowLayout;
    }
    pendingLayoutPersistWindowIdRef.current = windowId;
    pendingLayoutPersistRef.current = nextLayout;
    workspaceWrites.scheduleLayout(windowId, nextLayout);
  }

  function clearPendingLayoutPersistence() {
    workspaceWrites.cancelPending();
    pendingLayoutPersistWindowIdRef.current = undefined;
    pendingLayoutBaseRef.current = undefined;
    pendingLayoutPersistRef.current = undefined;
  }

  function resolveLayoutPersistenceError() {
    layoutPersistenceErrorRef.current = undefined;
    setLayoutPersistenceError(undefined);
  }

  function updateLayout(updater: (current: TabLayoutState) => TabLayoutState) {
    commitLayout(updater(layoutRef.current));
  }

  async function activateTab(tabId: string, paneId = activePaneId) {
    if (activeTabIdRef.current === tabId && isPaneTabActive(layoutRef.current, paneId, tabId)) {
      return;
    }
    activeTabIdRef.current = tabId;
    setActiveTabId(tabId);
    updateLayout((current) => activatePaneTab(current, paneId, tabId));
    await setActiveTab(tabId);
  }

  function split(direction: LayoutDirection) {
    const effectiveDirection = mobileActionsEnabled ? "column" : direction;
    const current = layoutRef.current;
    if (paneCount(current.root) >= DEFAULT_WORKSPACE_MAX_PANES) {
      setError(`Maximum of ${DEFAULT_WORKSPACE_MAX_PANES} panes reached. Close a pane before splitting again.`);
      return;
    }
    if (!findPane(current.root, current.activePaneId)) {
      setError("Select a pane before splitting.");
      return;
    }
    const next = splitPane(current, effectiveDirection, () => createBrowserId("pane"), () => createBrowserId("split"));
    if (next === current) {
      setError("Select a pane before splitting.");
      return;
    }
    if (maximizedPaneId) {
      setMaximizedPaneId(undefined);
    }
    setError(undefined);
    commitLayout(next);
    scrollPaneIntoView(next.activePaneId);
  }

  function resizePane(splitId: string, deltaPixels: number, containerPixels: number, startSizes: [number, number]) {
    updateLayout((current) => resizeSplit(current, splitId, deltaPixels, containerPixels, startSizes));
  }

  function selectPaneForCreation(paneId: string) {
    createTargetPaneIdRef.current = paneId;
    setCreateTargetPaneId(paneId);
    commitPaneForTabCreation(layoutRef.current, paneId, commitLayout);
  }

  function openCreateDialogForPane(paneId: string) {
    selectPaneForCreation(paneId);
    setCreateOpen(true);
  }

  function handleDropTab(targetPaneId: string, tabId: string, beforeTabId?: string) {
    if (!tabId) return;
    updateLayout((current) => placeTabInPane(current, targetPaneId, tabId, beforeTabId));
    void activateTab(tabId, targetPaneId);
  }

  function handlePaneFocus(pane: Pane) {
    if (pane.activeTabId) {
      void activateTab(pane.activeTabId, pane.id);
      return;
    }
    if (layoutRef.current.activePaneId === pane.id) {
      return;
    }
    updateLayout((current) => activatePane(current, pane.id));
  }

  function togglePaneMaximized(pane: Pane) {
    const nextPaneId = maximizedPaneId === pane.id ? undefined : pane.id;
    if (nextPaneId && layoutRef.current.activePaneId !== pane.id) {
      updateLayout((current) => activatePane(current, pane.id));
    }
    setMaximizedPaneId(nextPaneId);
  }

  function handleClosePane(paneId: string) {
    updateLayout((current) => removePane(current, paneId));
    if (createTargetPaneIdRef.current === paneId) {
      createTargetPaneIdRef.current = undefined;
    }
    setCreateTargetPaneId((current) => (current === paneId ? undefined : current));
  }

  async function openForge() {
    setMaximizedPaneId(undefined);
    setSettingsOpen(false);
    setSettingsCategory("general");
    const candidates = [...windowsRef.current].sort((a, b) => Number(b.id === activeWindowIdRef.current) - Number(a.id === activeWindowIdRef.current));
    for (const window of candidates) {
      for (const pane of listPanes(window.layout.root)) {
        const tab = tabsRef.current.find(tab => tab.pluginId === "forge" && pane.tabIds.includes(tab.id));
        if (!tab) continue;
        if (window.id !== activeWindowIdRef.current) await handleSelectWindow(window.id);
        await activateTab(tab.id, pane.id);
        return;
      }
    }
    await handleCreate({ pluginId: "forge" });
  }

  async function openHardwareOwner(tabId: string) {
    try {
      const owner = tabsRef.current.find(tab => tab.id === tabId);
      if (!owner) throw new Error("The original Hardware owner tab is no longer available.");
      if (owner.ownerPluginId === "forge") {
        await openForge();
        const panelId = activeTabIdRef.current;
        if (!panelId || !tabsRef.current.some(tab => tab.id === panelId && tab.pluginId === "forge")) throw new Error("The Forge owner panel is unavailable.");
        setHardwareOwnerRequest({ tabId, panelId, requestId: createBrowserId("hardware-owner") });
        return;
      }
      const target = owner.ownerPluginId ? tabsRef.current.find(tab => tab.pluginId === owner.ownerPluginId && !tab.ownerPluginId) : owner;
      if (!target) throw new Error("The Hardware owner's plugin panel is unavailable.");
      for (const window of windowsRef.current) {
        const pane = findPaneContainingTab(window.layout.root, target.id);
        if (!pane) continue;
        if (window.id !== activeWindowIdRef.current) await handleSelectWindow(window.id);
        if (!tabsRef.current.some(tab => tab.id === tabId)) throw new Error("The original Hardware owner tab is no longer available.");
        const currentPane = findPaneContainingTab(layoutRef.current.root, target.id);
        if (!currentPane) throw new Error("The Hardware owner's workspace placement changed. Inspect the current tab before opening it again.");
        setMaximizedPaneId(undefined);
        await activateTab(target.id, currentPane.id);
        scrollPaneIntoView(currentPane.id);
        return;
      }
      if (owner.ownerPluginId) throw new Error("The Hardware owner's plugin panel has no workspace pane.");
      const window = windowsRef.current.find(window => window.id === activeWindowIdRef.current);
      const pane = window && findPane(window.layout.root, window.layout.activePaneId);
      if (!window || !pane) throw new Error("Select a workspace pane before opening the Hardware owner.");
      const placed = await workspaceWrites.run(() => {
        if (!tabsRef.current.some(tab => tab.id === tabId)) throw new Error("The original Hardware owner tab is no longer available.");
        const currentWindow = windowsRef.current.find(candidate => candidate.id === window.id);
        const currentLayout = activeWindowIdRef.current === window.id ? layoutRef.current : currentWindow?.layout;
        if (!currentLayout || !findPane(currentLayout.root, pane.id)) throw new Error("The destination workspace pane is no longer available.");
        return updateWindow(window.id, { layout: placeTabInPane(currentLayout, pane.id, owner.id) });
      });
      applyWorkspaceState(placed);
      if (!tabsRef.current.some(tab => tab.id === tabId)) throw new Error("The original Hardware owner tab is no longer available.");
      const currentPane = findPaneContainingTab(layoutRef.current.root, owner.id);
      if (!currentPane) throw new Error("The Hardware owner's workspace placement changed. Inspect the current tab before opening it again.");
      setMaximizedPaneId(undefined);
      await activateTab(owner.id, currentPane.id);
      scrollPaneIntoView(currentPane.id);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  }

  async function handleCreate(input: Omit<CreateTabRequest, "windowId" | "paneId">) {
    setError(undefined);
    try {
      const targetPaneId = createTargetPaneIdRef.current ?? createTargetPaneId;
      const windowId = activeWindowIdRef.current;
      if (!windowId) {
        throw new Error("Select a workspace window before creating a tab.");
      }
      const paneId = resolveTabCreationPaneId(layoutRef.current, targetPaneId);
      const { tab, window } = await workspaceWrites.run(() => createTab({ ...input, windowId, paneId }));
      const nextTabs = upsertTab(tabsRef.current, tab);
      const nextWindows = upsertWindow(windowsRef.current, window);
      tabsRef.current = nextTabs;
      windowsRef.current = nextWindows;
      layoutRef.current = window.layout;
      activeTabIdRef.current = tab.id;
      setTabs(nextTabs);
      setWindows(nextWindows);
      setLayout(window.layout);
      setActiveTabId(tab.id);
      setCreateOpen(false);
      createTargetPaneIdRef.current = undefined;
      setCreateTargetPaneId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function openBlackboard(boardId: string, title: string, newView = false) {
    if (!newView) {
      const candidates = [...windowsRef.current].sort((a, b) => Number(b.id === activeWindowIdRef.current) - Number(a.id === activeWindowIdRef.current));
      for (const window of candidates) {
        for (const pane of listPanes(window.layout.root)) {
          const tab = tabsRef.current.find(tab => tab.pluginId === "cooperation" && tab.pluginMetadata?.cooperation?.boardId === boardId && pane.tabIds.includes(tab.id));
          if (!tab) continue;
          if (window.id !== activeWindowIdRef.current) await handleSelectWindow(window.id);
          await activateTab(tab.id, pane.id);
          return;
        }
      }
    }
    await handleCreate({ pluginId: "cooperation", title, initialInput: { boardId } });
  }

  function closeCreateDialog() {
    setCreateOpen(false);
    createTargetPaneIdRef.current = undefined;
    setCreateTargetPaneId(undefined);
  }

  async function handleClose(tabId: string) {
    setError(undefined);
    try {
      await removeWorkspaceTab(tabId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function removeWorkspaceTab(tabId: string) {
    const result = await workspaceWrites.run(() => closeTab(tabId));
    setTabs((current) => current.filter((tab) => tab.id !== tabId));
    updateLayout((current) => removeTabFromPanes(current, tabId));
    activeTabIdRef.current = result.activeTabId;
    setActiveTabId(result.activeTabId);
    disposeTerminalView(tabId);
    disposeDocumentationIngestController(tabId);
    setDocumentationPanelStates((current) => omitRecordKey(current, tabId));
    setAutomationPanelStates((current) => omitRecordKey(current, tabId));
  }

  async function handleRecoverTab(tabId: string, input: RecoverTabRequest) {
    const tab = await workspaceWrites.run(() => recoverTab(tabId, input));
    setTabs(current => current.map(currentTab => currentTab.id === tabId ? tab : currentTab));
  }

  async function retireSettingsTab(tabId: string) {
    await removeWorkspaceTab(tabId);
    setSettingsCategory("codex");
    setSettingsOpen(true);
  }

  function handleTranscriptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (voiceState !== "idle") {
      event.preventDefault();
      return;
    }
    if (!shouldSubmitVoiceConsoleKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing })) {
      return;
    }
    event.preventDefault();
    void handleManualTranscript();
  }

  async function handleManualTranscript() {
    if (!manualTranscript.trim()) return;
    if (!aiControlEnabled) {
      setError("AI control is disabled in Cloudx settings.");
      return;
    }
    if (!voiceCommandsEnabled) {
      setError("Voice commands are disabled in Cloudx settings.");
      return;
    }
    const transcript = manualTranscript;
    const tabId = activeTabId;
    const clientContext = currentVoiceClientContext();
    requestPlannerChoice("send", async (selection, signal) => {
      setVoiceState("processing");
      setVoiceMessage("AI is thinking and controlling Cloudx...");
      setLiveTranscript(undefined);
      setError(undefined);
      try {
        const result = await submitTranscript(transcript, selection, tabId, clientContext, undefined, signal);
        signal.throwIfAborted();
        setManualTranscript(current => current === transcript ? "" : current);
        await refresh();
        signal.throwIfAborted();
        applyVoiceResult(result);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!signal.aborted) { setVoiceState("idle"); setVoiceMessage(undefined); }
        if (voiceInputController.current?.signal === signal) voiceInputController.current = undefined;
      }
    });
  }

  function requestPlannerChoice(action: "send" | "record", run: (selection: PlannerAccountSelection, signal: AbortSignal) => Promise<void>) {
    if (voiceState !== "idle" || voiceChoicePending.current) return;
    voiceChoicePending.current = true;
    const controller = new AbortController();
    voiceInputController.current = controller;
    setVoiceChoice({ action, controller, run });
  }

  function cancelPlannerChoice() {
    voiceChoicePending.current = false;
    voiceChoice?.controller.abort(new Error("Planner account choice canceled."));
    if (voiceInputController.current === voiceChoice?.controller) voiceInputController.current = undefined;
    setVoiceChoice(undefined);
  }

  function confirmPlannerChoice(selection: PlannerAccountSelection) {
    const request = voiceChoice;
    if (!request || !voiceChoicePending.current) return;
    if (!aiControlEnabled || !voiceCommandsEnabled || request.action === "record" && !microphoneEnabled) {
      cancelPlannerChoice();
      setError("Voice input was disabled. Start a new request after enabling it.");
      return;
    }
    voiceChoicePending.current = false;
    setVoiceChoice(undefined);
    void request.run(selection, request.controller.signal);
  }

  async function handleMic() {
    setError(undefined);
    setAudioInputMenuOpen(false);
    if (!voiceCommandsEnabled) {
      setError("Voice commands are disabled in Cloudx settings.");
      return;
    }
    if (!microphoneEnabled) {
      setError("Microphone capture is disabled in Cloudx settings.");
      return;
    }
    if (voiceState === "recording" && audioSessionRef.current) {
      const controller = voiceInputController.current;
      setVoiceState("processing");
      setVoiceMessage("Stopping recording and transcribing with local Faster Whisper.");
      try {
        const result = await audioSessionRef.current.stop();
        controller?.signal.throwIfAborted();
        audioSessionRef.current = undefined;
        await refresh();
        controller?.signal.throwIfAborted();
        applyVoiceResult(result);
      } catch (err) {
        if (!controller?.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        audioSessionRef.current = undefined;
        if (!controller?.signal.aborted) {
          setVoiceState("idle"); setVoiceMessage(undefined); setLiveTranscript(undefined);
        }
        if (voiceInputController.current === controller) voiceInputController.current = undefined;
      }
      return;
    }
    if (voiceState !== "idle") return;
    if (microphoneUnavailableReason) {
      setError(microphoneUnavailableReason);
      return;
    }
    const tabId = activeTabId;
    const clientContext = currentVoiceClientContext();
    const audioInputId = selectedAudioInputId;
    requestPlannerChoice("record", async (selection, signal) => {
      setVoiceState("recording");
      setVoiceMessage("Listening and streaming microphone audio...");
      setLiveTranscript(undefined);
      try {
        const session = await startConfirmedVoiceCapture(signal,
          () => navigator.mediaDevices.getUserMedia({ audio: voiceAudioConstraints(audioInputId) }),
          stream => startAudioStream(
            stream,
            selection,
            tabId,
            clientContext,
            (status) => {
              if (signal.aborted) return;
              setVoiceState(status.status === "recording" || status.status === "receiving" ? "recording" : "processing");
              setVoiceMessage(status.message);
            },
            (transcript) => {
              if (signal.aborted) return;
              setLiveTranscript(transcript.text);
              if (transcript.final) {
                setVoiceMessage("AI is thinking and controlling Cloudx...");
              }
            },
            undefined,
            signal
          )
        );
        signal.throwIfAborted();
        audioSessionRef.current = session;
        void refreshAudioInputs();
      } catch (err) {
        if (!signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
          setVoiceState("idle");
          setVoiceMessage(undefined);
          setLiveTranscript(undefined);
        }
        if (voiceInputController.current?.signal === signal) voiceInputController.current = undefined;
      }
    });
  }

  async function refreshAudioInputs() {
    if (typeof navigator === "undefined") {
      return;
    }
    if (!navigator.mediaDevices?.enumerateDevices) {
      setAudioInputs([]);
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setAudioInputs(devices.filter((device) => device.kind === "audioinput"));
      setAudioInputError(undefined);
    } catch (err) {
      setAudioInputError(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleAudioInputMenu() {
    if (voiceState !== "idle") {
      return;
    }
    if (!voiceCommandsEnabled) {
      return;
    }
    if (!microphoneEnabled) {
      return;
    }
    if (microphoneUnavailableReason) {
      setError(microphoneUnavailableReason);
      return;
    }
    const nextOpen = !audioInputMenuOpen;
    setAudioInputMenuOpen(nextOpen);
    if (nextOpen) {
      setAudioInputError(undefined);
      await refreshAudioInputs();
    }
  }

  function chooseAudioInput(deviceId?: string) {
    setSelectedAudioInputId(deviceId);
    persistAudioInputId(deviceId);
    setAudioInputMenuOpen(false);
  }

  function applyVoiceResult(result: Awaited<ReturnType<typeof submitTranscript>>) {
    applyWorkspaceExecutionResults(result.results);
  }

  function applyHookResult(result: Record<string, unknown>) {
    applyHookUiInstruction(result.uiInstruction);
    applyWorkspaceExecutionResults([{ actionId: "ui-hook", action: "ui-hook", status: "succeeded", result }]);
  }

  function applyHookUiInstruction(instruction: unknown) {
    const parsed = readWorkspaceUiInstruction(instruction);
    if (!parsed) {
      return;
    }
    setTabSettings({ tabId: parsed.tabId, sectionId: parsed.sectionId });
  }

  function applyWorkspaceExecutionResults(results: VoiceExecutionResult["results"]) {
    const previousWindows = windowsRef.current;
    const next = applyVoiceWorkspaceResultsToWorkspace(
      { layout: layoutRef.current, windows: previousWindows, activeWindowId: activeWindowIdRef.current, tabs: tabsRef.current, activeTabId: activeTabIdRef.current },
      {
        accepted: true,
        plan: { transcript: "", summary: "", actions: [] },
        results
      },
      {
        createPaneId: () => createBrowserId("pane"),
        createSplitId: () => createBrowserId("split")
      }
    );
    tabsRef.current = next.tabs;
    windowsRef.current = next.windows;
    activeWindowIdRef.current = next.activeWindowId;
    layoutRef.current = next.layout;
    activeTabIdRef.current = next.activeTabId;
    setTabs(next.tabs);
    setWindows(next.windows);
    setActiveWindowId(next.activeWindowId);
    if (next.changedLayoutWindowIds.length === 1) {
      const windowId = next.changedLayoutWindowIds[0]!;
      const changedWindow = next.windows.find((window) => window.id === windowId);
      if (changedWindow) {
        commitLayout(changedWindow.layout, { windowId, baseLayout: previousWindows.find((window) => window.id === windowId)?.layout });
      }
    } else if (next.changedLayoutWindowIds.length > 1) {
      clearPendingLayoutPersistence();
      for (const windowId of next.changedLayoutWindowIds) {
        const changedWindow = next.windows.find((window) => window.id === windowId);
        if (changedWindow) {
          commitLayout(changedWindow.layout, { windowId, baseLayout: previousWindows.find((window) => window.id === windowId)?.layout, persist: false });
          void workspaceWrites.run(() => updateWindow(windowId, { layout: changedWindow.layout })).catch((err) => setError(err instanceof Error ? err.message : String(err)));
        }
      }
      layoutRef.current = next.layout;
      setLayout(next.layout);
    } else {
      setLayout(next.layout);
    }
    setActiveTabId(next.activeTabId);
  }

  async function handleUiContributionHook(contribution: UiContributionDescriptor, context: UiContributionRenderContext = {}) {
    if (!contribution.hookId) {
      return;
    }
    try {
      await callUiHook(contribution.hookId, buildUiContributionHookInput(contribution, context), context.tab?.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const callUiHook = useCallback(async <T extends Record<string, unknown> = Record<string, unknown>>(hookId: string, input: Record<string, unknown> = {}, targetTabId?: string, signal?: AbortSignal): Promise<T> => {
    const result = await callHook<T>(hookId, input, targetTabId, signal);
    applyHookResult(result);
    if (hookId !== "codex-update.read" && hookId !== "codex-update.releases") setError(undefined);
    return result;
  }, []);

  function currentVoiceClientContext() {
    return buildClientVoiceContext(layoutRef.current, tabsRef.current, windowsRef.current, activeWindowIdRef.current);
  }

  async function handleSaveConfig(values: CloudxConfigValues) {
    const repositoryChanged = forgeRepositorySettingsKey(values.plugins.forge) !== forgeRepositorySettingsKey(config?.values.plugins.forge);
    if (repositoryChanged) setForgeRepositoryChange(current => ({ version: current.version + 1, pending: true }));
    try {
      const nextConfig = await updateConfig(values);
      setConfig(nextConfig);
      setSettingsOpen(false);
      setError(undefined);
      if (nextConfig.values.global.aiControlEnabled === false || nextConfig.values.global.voiceCommandsEnabled === false || nextConfig.values.global.microphoneEnabled === false) {
        setAudioInputMenuOpen(false);
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (repositoryChanged) setForgeRepositoryChange(current => ({ ...current, pending: false }));
    }
  }

  async function handleClearPluginSecret(pluginId: string, key: string) {
    const nextConfig = await clearPluginSecret(pluginId, key);
    setConfig(nextConfig);
  }

  function pluginConfig(pluginId: PluginId): Record<string, ConfigValue> {
    return config?.values.plugins[pluginId] ?? {};
  }

  function updateDocumentationPanelState(tabId: string, updater: DocumentationPanelStateUpdater) {
    setDocumentationPanelStates((current) => ({ ...current, [tabId]: updater(current[tabId]) }));
  }

  function updateAutomationPanelState(tabId: string, updater: AutomationPanelStateUpdater) {
    setAutomationPanelStates((current) => ({ ...current, [tabId]: updater(current[tabId]) }));
  }

  async function handleCreateWindow(name: string, defaultCwd: string, templateId?: string, createDirectory = false) {
    applyWorkspaceState(await workspaceWrites.run(() => createWindow({ name, defaultCwd, createDirectory, pluginMetadata: pluginMetadataForTemplate(templateId) })));
  }

  async function handleSelectWindow(windowId: string) {
    applyWorkspaceState(await workspaceWrites.run(() => selectWindow(windowId)));
    setWindowMenuOpen(false);
  }

  async function handleRenameWindow(windowId: string, name: string, defaultCwd: string, templateId?: string) {
    applyWorkspaceState(await workspaceWrites.run(() => updateWindow(windowId, { name, defaultCwd, pluginMetadata: { [RULES_SKILLS_PLUGIN_ID]: templateId ? { selectedTemplateId: templateId } : null } })));
  }

  async function handleDeleteWindow(windowId: string) {
    const target = windows.find((window) => window.id === windowId);
    if (!target) return;
    applyWorkspaceState(await workspaceWrites.run(() => deleteWindow(windowId)));
    setWindowMenuOpen(false);
  }

  const handleContextSearch = useCallback(async (query: string) => {
    return searchWorkspaceWindows(query);
  }, []);

  async function handleSaveTemplate(name: string, basePath: string) {
    const result = await workspaceWrites.run(() => saveLayoutTemplate({ name, basePath, windowId: activeWindowId }));
    applyWorkspaceState(result.workspace);
  }

  async function handleRenameTemplate(templateId: string, name: string) {
    const result = await workspaceWrites.run(() => updateLayoutTemplate(templateId, { name }));
    applyWorkspaceState(result.workspace);
  }

  async function handleDeleteTemplate(templateId: string) {
    const target = templates.find((template) => template.id === templateId);
    if (!target) return;
    if (!window.confirm(`Delete layout template ${target.name}?`)) {
      return;
    }
    const result = await workspaceWrites.run(() => deleteLayoutTemplate(templateId));
    applyWorkspaceState(result.workspace);
  }

  async function handleApplyTemplate(templateId: string, projectPath: string, name?: string) {
    const result = await workspaceWrites.run(() => applyLayoutTemplate(templateId, { projectPath, name }));
    applyWorkspaceState(result.workspace);
    setTemplateMenuOpen(false);
  }

  async function handleSavePersonalityTemplate(template: PersonalityTemplate) {
    await callRulesSkills("templates.save", { template });
  }

  async function handleDeletePersonalityTemplate(templateId: string) {
    await callRulesSkills("templates.delete", { templateId });
  }

  async function handleSetDefaultTemplate(templateId: string | undefined) {
    await callRulesSkills("templates.setDefault", templateId ? { templateId } : {});
  }

  async function handleSaveRule(rule: CloudxRule) {
    await callRulesSkills("rules.save", store => {
      const currentRule = store?.rules.find(current => current.id === rule.id);
      return { rule: currentRule ? cloudxRuleFromEdit(currentRule, rule.text) : rule };
    });
  }

  async function handleInjectRulesSkillsRuntime(): Promise<number> {
    const result = await callHook<{ tabs: WorkspaceTab[] }>("rules-skills.runtime.inject");
    return result.tabs.length;
  }

  async function handleDeleteRule(ruleId: string) {
    await callRulesSkills("rules.delete", { ruleId });
  }

  function renderMicControl(className: string, ref: RefObject<HTMLDivElement | null>, iconSize: number) {
    if (!microphoneEnabled) {
      return null;
    }
    return (
      <div className={`mic-control ${className}`} ref={ref}>
        <ControlButton className={`mic-button ${voiceState} ${microphoneUnavailableReason ? "unavailable" : ""}`} iconOnly onClick={() => void handleMic()} title={microphoneUnavailableReason ?? (voiceState === "recording" ? "Stop voice command" : "Record voice command")}>
          {voiceState === "recording" ? <MicOff size={iconSize} /> : <Mic size={iconSize} />}
        </ControlButton>
        <ControlButton
          className={`mic-source-button ${audioInputMenuOpen ? "open" : ""}`}
          iconOnly
          pressed={audioInputMenuOpen}
          onClick={() => void toggleAudioInputMenu()}
          disabled={voiceState !== "idle" || Boolean(microphoneUnavailableReason)}
          title="Select microphone"
          aria-label="Select microphone"
          aria-expanded={audioInputMenuOpen}
          aria-haspopup="menu"
        >
          <ChevronDown size={13} />
        </ControlButton>
        {audioInputMenuOpen ? (
          <div className="mic-source-menu" role="menu" aria-label="Microphone devices">
            <ControlButton type="button" className={!selectedAudioInputId ? "selected" : ""} selected={!selectedAudioInputId} onClick={() => chooseAudioInput(undefined)} role="menuitem">
              <span>Browser default</span>
              {!selectedAudioInputId ? <small>Selected</small> : null}
            </ControlButton>
            {audioInputs.map((device, index) => (
              <ControlButton
                type="button"
                className={selectedAudioInputId === device.deviceId ? "selected" : ""}
                selected={selectedAudioInputId === device.deviceId}
                onClick={() => chooseAudioInput(device.deviceId)}
                role="menuitem"
                key={device.deviceId || `audioinput-${index}`}
              >
                <span>{audioInputLabel(device, index)}</span>
                {selectedAudioInputId === device.deviceId ? <small>Selected</small> : null}
              </ControlButton>
            ))}
            {audioInputs.length === 0 ? <div className="mic-source-empty">No microphones found.</div> : null}
            {audioInputError ? <div className="mic-source-error">{audioInputError}</div> : null}
          </div>
        ) : null}
      </div>
    );
  }

  const uiContributionRegistry = new UiContributionRegistry({
    [UI_RENDERER_ICON_BUTTON]: (contribution, context) => {
      if (!contribution.hookId) {
        return null;
      }
      return (
        <ControlButton
          type="button"
          className="compact-icon-button"
          size="compact"
          iconOnly
          onClick={(event) => {
            event.stopPropagation();
            void handleUiContributionHook(contribution, context);
          }}
          title={contribution.title}
          aria-label={contribution.title}
        >
          {uiContributionIcon(contribution.icon)}
        </ControlButton>
      );
    },
    [PLUGIN_WEBVIEW_RENDERER]: (contribution, context) => <PluginWebviewPanel contribution={contribution} context={context} />,
    "cooperation.panel": (_contribution, context) => context.tab ? <Suspense fallback={<div className="empty-pane">Loading blackboard…</div>}><CooperationPanel tab={context.tab} tabs={tabs} active={context.active === true} onOpenBoard={openBlackboard} /></Suspense> : null,
    "hardware.panel": (_contribution, context) => context.tab ? <Suspense fallback={<div className="empty-pane">Loading hardware…</div>}><HardwarePanel tab={context.tab} tabs={tabs} windows={windows} onOpenOwner={tabId => { void openHardwareOwner(tabId); }} /></Suspense> : null,
    "jira.panel": (_contribution, context) => context.callHook ? (
      <Suspense fallback={<div className="empty-pane">Loading Jira...</div>}>
        <JiraPanel callHook={context.callHook} activeTriggerIds={activeAutomationTriggerIds} emitTrigger={handleEmitTrigger} />
      </Suspense>
    ) : <div className="empty-pane">Jira hooks are unavailable.</div>,
    "forge.panel": (_contribution, context) => {
      const pane = context.tab ? findPaneContainingTab(layout.root, context.tab.id) : undefined;
      if (!context.callHook || !context.tab || !activeWindowId || !pane) return <div className="empty-pane">Forge workspace is unavailable.</div>;
      return <Suspense fallback={<div className="empty-pane">Loading Forge...</div>}>
        <ForgePanel key={context.tab.id} callHook={context.callHook} tab={context.tab} windowId={activeWindowId} paneId={pane.id} workerTabs={tabs} active={context.active === true} uiScale={uiScale} repositorySettingsKey={`${forgeRepositoryChange.version}:${forgeRepositorySettingsKey(config?.values.plugins.forge)}`} repositoryChangePending={forgeRepositoryChange.pending} onOpenSettings={() => setSettingsOpen(true)} showUsage={usageAvailable} ownerRequest={hardwareOwnerRequest?.panelId === context.tab.id ? hardwareOwnerRequest : undefined} onOpenBlackboard={cooperationEnabled ? (boardId, title) => { void openBlackboard(boardId, title); } : undefined} />
      </Suspense>;
    },
    [UI_RENDERER_STATUS_DOT]: (_contribution, context) => (context.tab ? <TabIndicatorDot tab={context.tab} attention={context.attention} /> : null),
    "audio-ai.voice-control": () => renderMicControl("topbar-mic-control", topbarMicControlRef, 17),
    "audio-ai.voice-console": () => {
      if (!voiceCommandsEnabled || mobileActionsEnabled && !mobileVoiceOpen && voiceState === "idle") {
        return null;
      }
      return (
        <footer className="voice-console" id="voice-console">
          <textarea
            aria-label="Voice transcript"
            value={voiceConsoleText}
            onChange={(event) => {
              if (voiceState === "idle") {
                setManualTranscript(event.target.value);
              }
            }}
            onKeyDown={handleTranscriptKeyDown}
            placeholder={voiceState === "idle" ? "Type voice command. Enter sends, Shift+Enter newline." : "AI is thinking..."}
            rows={2}
            readOnly={voiceState !== "idle"}
            aria-busy={voiceState === "processing"}
            aria-disabled={voiceState !== "idle"}
          />
          {renderMicControl("voice-console-mic-control", footerMicControlRef, 25)}
        </footer>
      );
    },
    "rules-skills.templates-panel": (_contribution, context) => (
      <RulesSkillsPanel
        store={rulesSkillsStore}
        onSaveTemplate={handleSavePersonalityTemplate}
        onDeleteTemplate={handleDeletePersonalityTemplate}
        onSetDefault={handleSetDefaultTemplate}
        onSaveRule={handleSaveRule}
        onDeleteRule={handleDeleteRule}
        onInjectRuntime={handleInjectRulesSkillsRuntime}
        onRefreshStore={handleRefreshRulesSkillsStore}
        gitActions={{ git: rulesSkillsGit, onLoadGit: loadRulesSkillsGit, onSetGitOrigin: setRulesSkillsGitOrigin, onPullGit: pullRulesSkillsGit, onPushGit: pushRulesSkillsGit }}
      />
    ),
    "documentation.panel": (_contribution, context) => {
      const tabId = context.tab?.id;
      return (
        <Suspense fallback={<div className="empty-pane">Loading documentation...</div>}>
          <DocumentationPanel
            callHook={context.callHook}
            config={pluginConfig("documentation")}
            globalConfig={config?.values.global}
            stateKey={tabId}
            state={tabId ? documentationPanelStates[tabId] : undefined}
            onStateChange={tabId ? (updater) => updateDocumentationPanelState(tabId, updater) : undefined}
          />
        </Suspense>
      );
    },
  });

  function renderUiContributions(slot: UiContributionSlot, context: { tab?: WorkspaceTab; attention?: boolean } = {}): Array<ReactElement | null> {
    return uiContributions.filter((contribution) => contribution.slot === slot).map((contribution) => renderUiContribution(contribution, context));
  }

  function renderUiContribution(contribution: UiContributionDescriptor, context: { tab?: WorkspaceTab; attention?: boolean } = {}): ReactElement | null {
    return uiContributionRegistry.render(contribution, {
      plugins,
      config: config?.values.global,
      uiScale,
      callHook: callUiHook,
      ...context
    });
  }

  function renderTabIndicator(tab: WorkspaceTab, attention: boolean): ReactElement | null {
    const contribution = selectTabIndicatorContribution(plugins, tab);
    return contribution ? renderUiContribution(contribution, { tab, attention }) : null;
  }

  return (
    <main className="app-shell">
      {voiceChoice ? <VoicePlannerAccountChoice action={voiceChoice.action} onCancel={cancelPlannerChoice} onConfirm={confirmPlannerChoice} /> : null}
      <header className="topbar">
        <div className="brand">
          <GitBranch size={18} />
          <span className="brand-mark cyber-glitch" data-text="Cloudx">
            Cloudx
          </span>
          <span className={`connection-status ${connectionStatus}`} title={`${connectionStatus}: ${serverLabel}`} aria-label={`${connectionStatus}: ${serverLabel}`}>
            {connectionStatus === "connected" ? <Wifi size={14} /> : <WifiOff size={14} />}
          </span>
          {activeTab ? <span className="brand-active-tab" title={`Active tab: ${activeTab.title}`}>{activeTab.title}</span> : null}
          {voiceState !== "idle" ? <span className={`voice-status ${voiceState}`}>{voiceState}</span> : null}
          {persistenceLabel ? (
            <span className="persistence-status degraded" title={persistenceTitle} aria-label={persistenceTitle}>
              <AlertTriangle size={14} />
              <span>{persistenceLabel}</span>
            </span>
          ) : null}
        </div>
        <div className="topbar-actions">
          <HumanRequestAttention />
          <WindowSwitcher
            windows={windows}
            tabs={tabs}
            rulesSkillsStore={rulesSkillsStore}
            activeWindow={activeWindow}
            open={windowMenuOpen}
            onOpenChange={setWindowMenuOpen}
            onSelect={handleSelectWindow}
            onCreate={handleCreateWindow}
            onUpdate={handleRenameWindow}
            onDelete={handleDeleteWindow}
            onContextSearch={handleContextSearch}
            callHook={usageAvailable ? callUiHook : undefined}
          />
          {mobileActionsEnabled && voiceCommandsEnabled && uiContributions.some(contribution => contribution.renderer === "audio-ai.voice-console") ? <ControlButton className="icon-button mobile-voice-toggle" iconOnly aria-label="Voice input" aria-expanded={mobileVoiceOpen || voiceState !== "idle"} aria-controls="voice-console" onClick={() => setMobileVoiceOpen(open => !open)}><Mic size={18} /></ControlButton> : null}
          <div className="mobile-action-menu" ref={mobileActionsRef}>
            <ControlButton className="icon-button" iconOnly pressed={mobileActionsOpen} onClick={() => setMobileActionsOpen((open) => !open)} title="Workspace actions" aria-label="Workspace actions" aria-expanded={mobileActionsOpen} aria-haspopup="menu">
              <MoreHorizontal size={19} />
            </ControlButton>
            {mobileActionsOpen ? (
              <div className={`mobile-action-menu-popover ${templateMenuOpen ? "template-open" : ""}`} role="menu" aria-label="Workspace actions">
                <ControlButton className="icon-button" iconOnly onClick={() => window.location.reload()} title="Reload app" aria-label="Reload app" role="menuitem">
                  <RefreshCw size={17} />
                </ControlButton>
                <NotificationCenter
                  notifications={notifications}
                  open={notificationCenterOpen}
                  onOpenChange={setNotificationCenterOpen}
                  onDismiss={dismissNotification}
                  onDismissAll={dismissAllNotifications}
                />
                <ControlButton className="icon-button" iconOnly disabled={!config} onClick={() => {
                  mobileActionsRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')?.focus();
                  setSettingsOpen(true);
                  setMobileActionsOpen(false);
                }} title="Settings" aria-label="Settings" role="menuitem">
                  <Settings size={17} />
                </ControlButton>
                <ControlButton className="icon-button" iconOnly onClick={() => { split("column"); setMobileActionsOpen(false); }} disabled={!canSplitWorkspace} title={splitDisabledReason ?? "Split vertically"} aria-label="Split vertically" role="menuitem">
                  <Rows3 size={17} />
                </ControlButton>
                {mobileActionsEnabled ? (
                  <TemplateMenu
                    open={templateMenuOpen}
                    templates={templates}
                    activeWindow={activeWindow}
                    onOpenChange={setTemplateMenuOpen}
                    onSave={handleSaveTemplate}
                    onRename={handleRenameTemplate}
                    onDelete={handleDeleteTemplate}
                    onApply={handleApplyTemplate}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="topbar-action-cluster">
            <ControlButton className="icon-button" iconOnly onClick={() => window.location.reload()} title="Reload app">
              <RefreshCw size={17} />
            </ControlButton>
            <NotificationCenter
              notifications={notifications}
              open={notificationCenterOpen}
              onOpenChange={setNotificationCenterOpen}
              onDismiss={dismissNotification}
              onDismissAll={dismissAllNotifications}
            />
            <ControlButton className="icon-button" iconOnly disabled={!config} onClick={() => setSettingsOpen(true)} title="Settings">
              <Settings size={17} />
            </ControlButton>
            <ControlButton className="icon-button" iconOnly onClick={() => split("row")} disabled={!canSplitWorkspace} title={splitDisabledReason ?? "Split columns"} aria-label="Split columns">
              <Columns2 size={17} />
            </ControlButton>
            <ControlButton className="icon-button" iconOnly onClick={() => split("column")} disabled={!canSplitWorkspace} title={splitDisabledReason ?? "Split rows"} aria-label="Split rows">
              <Rows3 size={17} />
            </ControlButton>
            {!mobileActionsEnabled ? (
              <TemplateMenu
                open={templateMenuOpen}
                templates={templates}
                activeWindow={activeWindow}
                onOpenChange={setTemplateMenuOpen}
                onSave={handleSaveTemplate}
                onRename={handleRenameTemplate}
                onDelete={handleDeleteTemplate}
                onApply={handleApplyTemplate}
              />
            ) : null}
            {cooperationEnabled && cooperation.error ? <ControlButton size="compact" iconOnly aria-label="Reconnect blackboard list" title={cooperation.error} onClick={() => void cooperation.reload()}><Monitor size={15} /></ControlButton> : null}
            {renderUiContributions("app.topbar.actions")}
          </div>
        </div>
      </header>

      {layoutPersistenceError ?? error ? <div className="error-banner">{layoutPersistenceError ?? error}</div> : null}
      {notificationToastIds.size ? <NotificationStack notifications={notifications.filter((notification) => notificationToastIds.has(notification.id))} onDismiss={dismissNotificationToast} /> : null}

      <section className={`pane-root${maximizedPaneId ? " maximized" : ""}${panes.length === 1 ? " single-pane" : ""}`}>
        {renderLayoutNode(layout.root)}
      </section>

      {renderUiContributions("app.footer.actions")}

      {createOpen ? <CreateTabDialog plugins={plugins} callHook={pluginById.has(AGENT_ACCOUNTS_PLUGIN_ID) ? callUiHook : undefined} templates={rulesSkillsStore?.templates ?? []} defaultCwd={activeWindow?.defaultCwd ?? "~"} onCancel={closeCreateDialog} onCreate={handleCreate} /> : null}
      {settingsOpen && config ? (
        <SettingsDialog
          config={config}
          initialCategoryId={settingsCategory}
          onCategoryChange={setSettingsCategory}
          callHook={pluginById.has("codex-settings") ? callUiHook : undefined}
          cloudxUpdate={cloudxUpdate}
          onOpenForge={() => void openForge()}
          availablePluginIds={plugins.map(plugin => plugin.id)}
          onOpenAgentLogin={async tab => {
            setSettingsOpen(false);
            setSettingsCategory("general");
            await handleCreate({ pluginId: tab.pluginId, title: tab.title, initialInput: tab.initialInput });
          }}
          rulesSkillsStore={rulesSkillsStore}
          onCancel={() => { setSettingsOpen(false); setSettingsCategory("general"); }}
          onSave={handleSaveConfig}
          onClearPluginSecret={handleClearPluginSecret}
          onSaveDefaultTemplate={handleSetDefaultTemplate}
          browserNotificationState={browserNotificationState}
          onRequestBrowserNotifications={handleRequestBrowserNotifications}
        />
      ) : null}
      {tabSettings && tabById.has(tabSettings.tabId) ? (
        <TabSettingsDialog
          tab={tabById.get(tabSettings.tabId)!}
          plugin={pluginById.get(tabById.get(tabSettings.tabId)!.pluginId)}
          plugins={plugins}
          sectionId={tabSettings.sectionId}
          config={pluginConfig(tabById.get(tabSettings.tabId)!.pluginId)}
          uiScale={uiScale}
          uiContributionRegistry={uiContributionRegistry}
          callHook={callUiHook}
          onClose={() => setTabSettings(undefined)}
        />
      ) : null}
      {usageHover.target ? <UsageHoverCard target={usageHover.target} callHook={callUiHook} /> : null}
      {agentSwitch.position && tabById.has(agentSwitch.position.tabId) ? (
        <AgentSwitchMenu
          tab={tabById.get(agentSwitch.position.tabId)!}
          x={agentSwitch.position.x}
          y={agentSwitch.position.y}
          callHook={callUiHook}
          onSwitched={tab => setTabs(current => current.map(currentTab => currentTab.id === tab.id ? tab : currentTab))}
          onOpenAccounts={() => { setSettingsCategory("agents"); setSettingsOpen(true); }}
          onOpenNativeWork={tab => {
            const pane = panes.find(pane => pane.tabIds.includes(tab.id));
            if (pane) void activateTab(tab.id, pane.id);
            openNativeWorkDetails(tab);
          }}
          accountsEnabled={pluginById.has(AGENT_ACCOUNTS_PLUGIN_ID)}
          cooperationEnabled={cooperationEnabled}
          onOpenBoard={(boardId, title) => { void openBlackboard(boardId, title); }}
          onClose={agentSwitch.close}
        />
      ) : null}
    </main>
  );

  function renderLayoutNode(node: LayoutNode): ReactElement {
    if (node.type === "pane") {
      return renderPane(node.pane);
    }
    const firstContainsMaximizedPane = Boolean(maximizedPaneId && findPane(node.children[0], maximizedPaneId));
    const secondContainsMaximizedPane = Boolean(maximizedPaneId && findPane(node.children[1], maximizedPaneId));
    return (
      <div className={`pane-split ${node.direction}`} data-split-id={node.id}>
        <div className={paneSplitChildClass(firstContainsMaximizedPane)} style={{ flexBasis: paneSplitChildBasis(node.sizes[0], firstContainsMaximizedPane) }}>
          {renderLayoutNode(node.children[0])}
        </div>
        <ResizeHandle direction={node.direction} sizes={[node.sizes[0], node.sizes[1]]} onResize={(delta, total, startSizes) => resizePane(node.id, delta, total, startSizes)} />
        <div className={paneSplitChildClass(secondContainsMaximizedPane)} style={{ flexBasis: paneSplitChildBasis(node.sizes[1], secondContainsMaximizedPane) }}>
          {renderLayoutNode(node.children[1])}
        </div>
      </div>
    );
  }

  function paneSplitChildClass(containsMaximizedPane: boolean): string {
    if (!maximizedPaneId) {
      return "pane-split-child";
    }
    return `pane-split-child ${containsMaximizedPane ? "maximized-visible-branch" : "maximized-hidden-branch"}`;
  }

  function paneSplitChildBasis(size: number, containsMaximizedPane: boolean): string {
    if (!maximizedPaneId) {
      return `${size}%`;
    }
    return containsMaximizedPane ? "100%" : "0%";
  }

  function renderPane(pane: Pane): ReactElement {
    const paneActive = pane.id === activePaneId;
    const paneMaximized = maximizedPaneId === pane.id;
    const activePaneTabId = pane.activeTabId;
    const activePaneTab = activePaneTabId ? tabById.get(activePaneTabId) : undefined;
    // Moving an iframe resets its document, so panel order must not follow tab-strip reordering.
    const panelTabIds = [...pane.tabIds].sort();
    return (
      <div
        className={`workspace-pane ${paneActive ? "active" : ""}`}
        key={pane.id}
        data-pane-id={pane.id}
        onClick={() => handlePaneFocus(pane)}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => handleDropTab(pane.id, event.dataTransfer.getData("text/tab-id"))}
      >
        <div className="pane-tabbar">
          <WorkspaceTabStrip selection={`${activePaneTabId}:${pane.tabIds.join(",")}`}>
            {pane.tabIds.map((tabId) => {
              const tab = tabById.get(tabId);
              if (!tab) return null;
              const selected = pane.activeTabId === tabId;
              const focused = isTabFocused(layout, tabId);
              const shouldBlink = attentionTabIds.has(tabId) && !focused;
              return (
                <div
                  key={tabId}
                  draggable={!mobileActionsEnabled}
                  onPointerDownCapture={event => { event.currentTarget.draggable = event.pointerType === "mouse"; }}
                  className={`tab-button ${selected ? "selected" : ""}`}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.stopPropagation();
                    handleDropTab(pane.id, event.dataTransfer.getData("text/tab-id"), tabId);
                  }}
                  onDragStart={(event) => event.dataTransfer.setData("text/tab-id", tabId)}
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                  {...agentSwitch.tabHandlers(tab)}
                >
                  <button
                    type="button"
                    className="tab-activation"
                    aria-pressed={selected}
                    {...(usageAvailable && isAgentTab(tab) ? usageHover.handlers(tab.title, { tabIds: [tab.id] }) : {})}
                    onClick={(event) => {
                      event.stopPropagation();
                      void activateTab(tabId, pane.id);
                    }}
                  >
                    <span className="tab-title">{tab.title}</span>
                    {renderTabIndicator(tab, shouldBlink)}
                  </button>
                  <div className="tab-actions">
                    {cooperationEnabled && isAgentTab(tab) ? (() => {
                      const board = cooperation.boards.find(board => board.members.some(member => member.tabId === tab.id));
                      return board ? <button type="button" className="cooperation-tab-badge" aria-label={`Open blackboard ${board.title}${board.openQuestions ? `, ${board.openQuestions} open questions` : ""}`} title={`${board.title}${board.openQuestions ? ` · ${board.openQuestions} open questions` : ""}`} onClick={event => { event.stopPropagation(); void openBlackboard(board.boardId, board.title); }}><Monitor size={13} />{board.openQuestions ? <span>{board.openQuestions}</span> : null}</button> : null;
                    })() : null}
                    {renderUiContributions("tab.actions.trailing", { tab })}
                    <button
                      type="button"
                      className="tab-close"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleClose(tabId);
                      }}
                      aria-label={`Close ${tab.title}`}
                      title={`Close ${tab.title}`}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </WorkspaceTabStrip>
          <div className="pane-actions">
            {usageAvailable && activePaneTab && isAgentTab(activePaneTab) ? <UsageButton key={activePaneTab.id} title={activePaneTab.title} request={{ tabIds: [activePaneTab.id] }} callHook={callUiHook} /> : null}
            <ControlButton
              type="button"
              className="new-tab-inline add-tab-button"
              tone="primary"
              iconOnly
              onPointerDown={(event) => {
                event.stopPropagation();
                selectPaneForCreation(pane.id);
              }}
              onClick={(event) => {
                event.stopPropagation();
                openCreateDialogForPane(pane.id);
              }}
              title="Add tab to this pane"
              aria-label="Add tab to this pane"
            >
              <SquarePlus size={18} />
            </ControlButton>
            {panes.length > 1 ? (
              <ControlButton
                className="new-tab-inline pane-maximize-button"
                iconOnly
                onClick={(event) => {
                  event.stopPropagation();
                  togglePaneMaximized(pane);
                }}
                title={paneMaximized ? "Restore pane" : "Maximize pane"}
                aria-label={paneMaximized ? "Restore pane" : "Maximize pane"}
              >
                {paneMaximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </ControlButton>
            ) : null}
            {panes.length > 1 ? (
              <ControlButton
                className="new-tab-inline pane-close-button"
                iconOnly
                onClick={(event) => {
                  event.stopPropagation();
                  handleClosePane(pane.id);
                }}
                title="Close pane"
              >
                <X size={16} />
              </ControlButton>
            ) : null}
          </div>
        </div>
        <div className="pane-body">
          {panelTabIds.map((tabId) => {
            const tab = tabById.get(tabId);
            if (!tab) return null;
            const plugin = pluginById.get(tab.pluginId);
            const selected = tabId === activePaneTabId;
            return (
              <TabPanel key={tabId} active={selected} keepMounted={plugin?.panelKind === "web-viewer" || tab.pluginId === "cooperation"}>
                <PluginPanel
                  tab={tab}
                  plugin={plugin}
                  plugins={plugins}
                  active={paneActive && selected}
                  config={pluginConfig(tab.pluginId)}
                  uiScale={uiScale}
                  onRecover={input => handleRecoverTab(tab.id, input)}
                  onRetire={() => retireSettingsTab(tab.id)}
                  uiContributionRegistry={uiContributionRegistry}
                  callHook={callUiHook}
                  automationRuns={automationRuns}
                  automationPanelState={automationPanelStates[tabId]}
                  onAutomationPanelStateChange={(updater) => updateAutomationPanelState(tabId, updater)}
                  activeAutomationTriggerIds={activeAutomationTriggerIds}
                  emitTrigger={handleEmitTrigger}
                  onAutomationGroupsChanged={refreshActiveAutomationTriggerIds}
                />
              </TabPanel>
            );
          })}
          {!activePaneTab ? (
            <div className="empty-pane">
              <PanelTopOpen size={28} />
              <span>Drop a tab here or create a plugin tab.</span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }
}

export function WindowSwitcher({
  windows,
  tabs,
  rulesSkillsStore,
  activeWindow,
  open,
  onOpenChange,
  onSelect,
  onCreate,
  onUpdate,
  onDelete,
  onContextSearch,
  callHook
}: {
  windows: WorkspaceWindow[];
  tabs: WorkspaceTab[];
  rulesSkillsStore?: RulesSkillsStore;
  activeWindow?: WorkspaceWindow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (windowId: string) => Promise<void>;
  onCreate: (name: string, defaultCwd: string, templateId?: string, createDirectory?: boolean) => Promise<void>;
  onUpdate: (windowId: string, name: string, defaultCwd: string, templateId?: string) => Promise<void>;
  onDelete: (windowId: string) => Promise<void>;
  onContextSearch: (query: string) => Promise<{ matches: Array<{ window: WorkspaceWindow; score: number; reasons: string[] }> }>;
  // Present when agent usage is available; the list then shows each window's usage.
  callHook?: UiContributionRenderContext["callHook"];
}) {
  const [query, setQuery] = useState("");
  const [contextMode, setContextMode] = useState(false);
  const [contextBusy, setContextBusy] = useState(false);
  const [contextMatches, setContextMatches] = useState<Array<{ window: WorkspaceWindow; score: number; reasons: string[] }>>([]);
  const [draftName, setDraftName] = useState(activeWindow?.name ?? "");
  const [draftCwd, setDraftCwd] = useState(activeWindow?.defaultCwd ?? "~");
  const [draftTemplateId, setDraftTemplateId] = useState(selectedTemplateId(activeWindow));
  const [createDirectory, setCreateDirectory] = useState(false);
  const [dialogMode, setDialogMode] = useState<"create" | "edit" | undefined>();
  const [editingWindow, setEditingWindow] = useState<WorkspaceWindow | undefined>();
  const [deleteCandidate, setDeleteCandidate] = useState<WorkspaceWindow | undefined>();
  const [error, setError] = useState<string | undefined>();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const tabsById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab])), [tabs]);
  const usage = useAgentUsage(callHook, open ? { windowIds: windows.map(window => window.id) } : undefined);
  const usageHover = useUsageHover();

  useOutsidePointerDismiss(open, rootRef, () => onOpenChange(false));

  useEffect(() => {
    setDraftName(activeWindow?.name ?? "");
    setDraftCwd(activeWindow?.defaultCwd ?? "~");
    setDraftTemplateId(selectedTemplateId(activeWindow));
  }, [activeWindow?.id, activeWindow?.name, activeWindow?.defaultCwd, activeWindow?.pluginMetadata]);

  useEffect(() => {
    if (!open || !contextMode || !query.trim()) {
      setContextMatches([]);
      setContextBusy(false);
      return;
    }
    let cancelled = false;
    setContextBusy(true);
    const timer = window.setTimeout(() => {
      void onContextSearch(query)
        .then((result) => {
          if (!cancelled) {
            setContextMatches(result.matches);
            setError(undefined);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (!cancelled) {
            setContextBusy(false);
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [contextMode, onContextSearch, open, query]);

  const visibleWindows = contextMode && query.trim()
    ? contextMatches.map((match) => match.window)
    : windows.filter((window) => !query.trim() || window.name.toLowerCase().includes(query.trim().toLowerCase()));

  function openCreateDialog() {
    setDialogMode("create");
    setEditingWindow(undefined);
    setDeleteCandidate(undefined);
    setDraftName("");
    setDraftCwd(activeWindow?.defaultCwd ?? "~");
    setDraftTemplateId("");
    setCreateDirectory(false);
    setError(undefined);
  }

  function openEditDialog(window: WorkspaceWindow) {
    setDialogMode("edit");
    setEditingWindow(window);
    setDeleteCandidate(undefined);
    setDraftName(window.name);
    setDraftCwd(window.defaultCwd);
    setDraftTemplateId(selectedTemplateId(window));
    setCreateDirectory(false);
    setError(undefined);
  }

  function openDeleteWarning(window: WorkspaceWindow) {
    setDialogMode(undefined);
    setEditingWindow(undefined);
    setDeleteCandidate(window);
    setError(undefined);
  }

  async function submitWindowDialog() {
    try {
      if (dialogMode === "edit" && editingWindow) {
        await onUpdate(editingWindow.id, draftName, draftCwd, draftTemplateId || undefined);
      } else {
        await onCreate(draftName, draftCwd, draftTemplateId || undefined, createDirectory);
      }
      setDialogMode(undefined);
      setEditingWindow(undefined);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function confirmDeleteWindow() {
    if (!deleteCandidate) {
      return;
    }
    try {
      await onDelete(deleteCandidate.id);
      setDeleteCandidate(undefined);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="window-switcher" ref={rootRef}>
      <ControlButton className="window-switcher-button" pressed={open} onClick={() => onOpenChange(!open)} title="Workspace windows">
        <PanelTopOpen size={15} />
        <span>{activeWindow?.name ?? "Window"}</span>
      </ControlButton>
      {open ? (
        <div className="window-menu">
          <div className="window-search-row">
            <ControlButton type="button" className={contextMode ? "active" : ""} iconOnly pressed={contextMode} onClick={() => setContextMode((current) => !current)} title={contextMode ? "Context search" : "Name search"}>
              {contextMode ? <Bot size={15} className={contextBusy ? "spinning" : ""} /> : <Search size={15} />}
            </ControlButton>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={contextMode ? "Search by context" : "Search windows"} />
          </div>
          <div className="window-list">
            {visibleWindows.map((window) => {
              const tabCount = tabCountForWindow(window, tabsById);
              return (
                <div key={window.id} className={`window-menu-row ${window.id === activeWindow?.id ? "selected" : ""}`}>
                  <button type="button" className="window-row-main" onClick={() => void onSelect(window.id)}
                    {...(usage ? usageHover.handlers(window.name, { windowIds: [window.id] }) : {})}>
                    <span>{window.name}</span>
                    <small>{tabCount} tabs{windowUsageText(window.id, usage)} · {window.defaultCwd}</small>
                  </button>
                  <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => openEditDialog(window)} title={`Edit ${window.name}`} aria-label={`Edit ${window.name}`}>
                    <Wrench size={14} />
                  </ControlButton>
                  <ControlButton type="button" className="compact-icon-button danger" tone="danger" size="compact" iconOnly onClick={() => openDeleteWarning(window)} title={`Delete ${window.name}`} aria-label={`Delete ${window.name}`}>
                    <Trash2 size={14} />
                  </ControlButton>
                </div>
              );
            })}
            {visibleWindows.length === 0 ? <div className="window-menu-empty">No windows match.</div> : null}
          </div>
          <div className="menu-footer-actions">
            <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={openCreateDialog} title="Create window" aria-label="Create window">
              <Plus size={15} />
            </ControlButton>
          </div>
          {dialogMode ? (
            <div className="menu-form-panel">
              <strong>{dialogMode === "edit" ? "Edit window" : "Create window"}</strong>
              <input value={draftName} onChange={(event) => setDraftName(event.target.value)} placeholder="Window name" />
              <PathEntry inputId="window-default-directory" value={draftCwd} onChange={setDraftCwd} placeholder="Default directory" ariaLabel="Window default directory" />
              {dialogMode === "create" ? (
                <label className="checkbox-row">
                  <input type="checkbox" checked={createDirectory} onChange={(event) => setCreateDirectory(event.target.checked)} />
                  Create directory if needed
                </label>
              ) : null}
              {rulesSkillsStore ? (
                <TemplateSelect
                  value={draftTemplateId}
                  templates={rulesSkillsStore.templates}
                  defaultTemplateId={rulesSkillsStore.defaultTemplateId}
                  onChange={setDraftTemplateId}
                  label="Template"
                  includeInherited
                  inheritedLabel="Use default"
                />
              ) : null}
              <div className="menu-form-actions">
                <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => void submitWindowDialog()} disabled={!draftName.trim() || !draftCwd.trim()} title={dialogMode === "edit" ? "Save window" : "Create window"} aria-label={dialogMode === "edit" ? "Save window" : "Create window"}>
                  {dialogMode === "edit" ? <Save size={15} /> : <Plus size={15} />}
                </ControlButton>
                <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => setDialogMode(undefined)} title="Cancel" aria-label="Cancel">
                  <X size={15} />
                </ControlButton>
              </div>
            </div>
          ) : null}
          {deleteCandidate ? (
            <WindowDeleteWarning
              window={deleteCandidate}
              tabCount={tabCountForWindow(deleteCandidate, tabsById)}
              onCancel={() => setDeleteCandidate(undefined)}
              onConfirm={() => void confirmDeleteWindow()}
            />
          ) : null}
          {error ? <div className="window-menu-error">{error}</div> : null}
        </div>
      ) : null}
      {open && callHook && usageHover.target ? <UsageHoverCard target={usageHover.target} callHook={callHook} /> : null}
    </div>
  );
}

function windowTabIds(window: WorkspaceWindow, tabsById: Map<string, WorkspaceTab>): string[] {
  return listPanes(window.layout.root).flatMap(pane => pane.tabIds.filter(tabId => tabsById.has(tabId)));
}

function tabCountForWindow(window: WorkspaceWindow, tabsById: Map<string, WorkspaceTab>): number {
  return windowTabIds(window, tabsById).length;
}

export function windowUsageText(windowId: string, usage: AgentUsageReadResult | undefined): string {
  const total = usage?.windows[windowId];
  return total && (total.totals.requests || total.indexing) ? ` · ${usageLine(total)}` : "";
}

function WindowDeleteWarning({ window, tabCount, onCancel, onConfirm }: { window: WorkspaceWindow; tabCount: number; onCancel: () => void; onConfirm: () => void }) {
  const titleId = `delete-window-${window.id}-title`;
  const descriptionId = `delete-window-${window.id}-description`;
  return (
    <div className="menu-warning-panel" role="alertdialog" aria-labelledby={titleId} aria-describedby={descriptionId}>
      <div className="menu-warning-heading">
        <AlertTriangle size={17} />
        <strong id={titleId}>Close window</strong>
      </div>
      <p id={descriptionId}>
        {tabCount > 0 ? `${window.name} has ${tabCount} open tab${tabCount === 1 ? "" : "s"}. Closing it will close those tabs.` : `${window.name} will be removed from the workspace.`}
      </p>
      <div className="menu-form-actions">
        <ControlButton type="button" className="compact-icon-button danger" tone="danger" size="compact" iconOnly onClick={onConfirm} title="Close window" aria-label="Close window">
          <Trash2 size={15} />
        </ControlButton>
        <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={onCancel} title="Cancel" aria-label="Cancel">
          <X size={15} />
        </ControlButton>
      </div>
    </div>
  );
}

function TemplateMenu({
  open,
  templates,
  activeWindow,
  onOpenChange,
  onSave,
  onRename,
  onDelete,
  onApply
}: {
  open: boolean;
  templates: WorkspaceLayoutTemplate[];
  activeWindow?: WorkspaceWindow;
  onOpenChange: (open: boolean) => void;
  onSave: (name: string, basePath: string) => Promise<void>;
  onRename: (templateId: string, name: string) => Promise<void>;
  onDelete: (templateId: string) => Promise<void>;
  onApply: (templateId: string, projectPath: string, name?: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [projectPath, setProjectPath] = useState(activeWindow?.defaultCwd ?? "~");
  const [windowName, setWindowName] = useState("");
  const [dialog, setDialog] = useState<{ kind: "save" } | { kind: "load" | "rename"; template: WorkspaceLayoutTemplate } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const rootRef = useRef<HTMLDivElement | null>(null);

  useOutsidePointerDismiss(open, rootRef, () => onOpenChange(false));

  useEffect(() => {
    setProjectPath(activeWindow?.defaultCwd ?? "~");
  }, [activeWindow?.id, activeWindow?.defaultCwd]);

  async function submitSave() {
    try {
      await onSave(name, activeWindow?.defaultCwd ?? "~");
      setName("");
      setDialog(undefined);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function submitApply(template: WorkspaceLayoutTemplate) {
    try {
      await onApply(template.id, projectPath, windowName || undefined);
      setDialog(undefined);
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function submitRename(template: WorkspaceLayoutTemplate) {
    try {
      await onRename(template.id, name);
      setDialog(undefined);
      setName("");
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function openLoadDialog(template: WorkspaceLayoutTemplate) {
    setDialog({ kind: "load", template });
    setProjectPath(activeWindow?.defaultCwd ?? template.basePath);
    setWindowName("");
    setError(undefined);
  }

  function openRenameDialog(template: WorkspaceLayoutTemplate) {
    setDialog({ kind: "rename", template });
    setName(template.name);
    setError(undefined);
  }

  function openSaveDialog() {
    setDialog({ kind: "save" });
    setName(activeWindow?.name ? `${activeWindow.name} template` : "");
    setError(undefined);
  }

  return (
    <div className="template-menu-root" ref={rootRef}>
      <ControlButton className="icon-button" iconOnly pressed={open} onClick={() => onOpenChange(!open)} title="Layout templates">
        <LayoutTemplate size={17} />
      </ControlButton>
      {open ? (
        <div className="template-menu">
          <div className="template-list">
            {templates.map((template) => (
              <div key={template.id} className="template-menu-row">
                <button type="button" className="template-row-main" onClick={() => openLoadDialog(template)}>
                  <span>{template.name}</span>
                  <small>{template.tabs.length} tabs · {template.basePath}</small>
                </button>
                <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => openLoadDialog(template)} title={`Load ${template.name}`} aria-label={`Load ${template.name}`}>
                  <Play size={14} />
                </ControlButton>
                <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => openRenameDialog(template)} title={`Rename ${template.name}`} aria-label={`Rename ${template.name}`}>
                  <Pencil size={14} />
                </ControlButton>
                <ControlButton type="button" className="compact-icon-button danger" tone="danger" size="compact" iconOnly onClick={() => void onDelete(template.id)} title={`Delete ${template.name}`} aria-label={`Delete ${template.name}`}>
                  <Trash2 size={14} />
                </ControlButton>
              </div>
            ))}
            {templates.length === 0 ? <div className="window-menu-empty">No templates saved.</div> : null}
          </div>
          <div className="menu-footer-actions">
            <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={openSaveDialog} title="Save current layout as template" aria-label="Save current layout as template">
              <Save size={15} />
            </ControlButton>
          </div>
          {dialog ? (
            <div className="menu-form-panel">
              <strong>{dialog.kind === "save" ? "Save current layout" : dialog.kind === "rename" ? "Rename template" : "Load template"}</strong>
              {dialog.kind === "load" ? (
                <>
                  <PathEntry inputId="template-project-path" value={projectPath} onChange={setProjectPath} placeholder="Project path" ariaLabel="Template project path" />
                  <input value={windowName} onChange={(event) => setWindowName(event.target.value)} placeholder="New window name" />
                </>
              ) : (
                <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Template name" />
              )}
              <div className="menu-form-actions">
                {dialog.kind === "save" ? (
                  <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => void submitSave()} disabled={!name.trim()} title="Save template" aria-label="Save template">
                    <Save size={15} />
                  </ControlButton>
                ) : null}
                {dialog.kind === "rename" ? (
                  <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => void submitRename(dialog.template)} disabled={!name.trim()} title="Rename template" aria-label="Rename template">
                    <Save size={15} />
                  </ControlButton>
                ) : null}
                {dialog.kind === "load" ? (
                  <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => void submitApply(dialog.template)} disabled={!projectPath.trim()} title="Load template" aria-label="Load template">
                    <Play size={15} />
                  </ControlButton>
                ) : null}
                <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => setDialog(undefined)} title="Cancel" aria-label="Cancel">
                  <X size={15} />
                </ControlButton>
              </div>
            </div>
          ) : null}
          {error ? <div className="window-menu-error">{error}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function TabIndicatorDot({ tab, attention }: { tab: WorkspaceTab; attention?: boolean }) {
  const title = tab.indicator.message ? `${tab.indicator.label}: ${tab.indicator.message}` : tab.indicator.label;
  return <span className={`tab-indicator ${tab.indicator.color} ${attention ? "attention" : ""}`} title={title} aria-label={title} />;
}

function uiContributionIcon(icon?: string): ReactElement {
  switch (icon) {
    case "alert":
      return <AlertTriangle size={15} />;
    case "bot":
      return <Bot size={15} />;
    case "columns":
      return <Columns2 size={15} />;
    case "layout":
      return <LayoutTemplate size={15} />;
    case "mic":
      return <Mic size={15} />;
    case "panel":
      return <PanelTopOpen size={15} />;
    case "pencil":
      return <Pencil size={15} />;
    case "play":
      return <Play size={15} />;
    case "plus":
      return <Plus size={15} />;
    case "refresh":
      return <RefreshCw size={15} />;
    case "rows":
      return <Rows3 size={15} />;
    case "save":
      return <Save size={15} />;
    case "search":
      return <Search size={15} />;
    case "settings":
      return <Settings size={15} />;
    case "square-plus":
      return <SquarePlus size={15} />;
    case "trash":
      return <Trash2 size={15} />;
    case "wrench":
      return <Wrench size={15} />;
    case "x":
      return <X size={15} />;
    default:
      return <MoreHorizontal size={15} />;
  }
}

function PluginPanel({
  tab,
  plugin,
  plugins,
  active,
  config,
  uiScale,
  onRecover,
  onRetire,
  uiContributionRegistry,
  callHook,
  automationRuns,
  automationPanelState,
  onAutomationPanelStateChange,
  activeAutomationTriggerIds,
  emitTrigger,
  onAutomationGroupsChanged
}: {
  tab: WorkspaceTab;
  plugin: PluginDescriptor | undefined;
  plugins: PluginDescriptor[];
  active: boolean;
  config: Record<string, ConfigValue>;
  uiScale: number;
  onRecover: (input: RecoverTabRequest) => Promise<void>;
  onRetire: () => Promise<void>;
  uiContributionRegistry: UiContributionRegistry;
  callHook: UiContributionRenderContext["callHook"];
  automationRuns: AutomationRunSummary[];
  automationPanelState?: AutomationPanelState;
  onAutomationPanelStateChange?: (updater: AutomationPanelStateUpdater) => void;
  activeAutomationTriggerIds: ReadonlySet<string>;
  emitTrigger: TriggerEmitter;
  onAutomationGroupsChanged: () => Promise<void>;
}) {
  if (tab.pluginId === "codex-settings") {
    return <WorkspaceRecoveryPanel tab={tab} recovery={tab.recovery ?? { state: "retired", message: "Codex settings are now available in Settings → Codex." }} onRetire={onRetire} />;
  }
  const panelContribution = selectPluginPanelContribution(plugins, plugin);
  if (panelContribution) {
    const panel = uiContributionRegistry.render(panelContribution, { tab, plugin, plugins, active, config, uiScale, callHook });
    if (panel) {
      return panel;
    }
  }
  if (plugin?.panelKind === "file-browser") {
    return (
      <Suspense fallback={<div className="empty-pane">Loading files...</div>}>
        <FileBrowserPanel key={`${tab.id}:${tab.cwd}`} tab={tab} config={config} />
      </Suspense>
    );
  }
  if (plugin?.panelKind === "web-viewer") {
    return <WebViewerPanel key={tab.id} tab={tab} />;
  }
  if (plugin?.panelKind === "worktree-manager") {
    return <WorktreeManagerPanel key={tab.id} tab={tab} config={config} activeTriggerIds={activeAutomationTriggerIds} emitTrigger={emitTrigger} />;
  }
  if (plugin?.panelKind === "automation") {
    return (
      <Suspense fallback={<div className="empty-pane">Loading automation...</div>}>
        <AutomationPanel key={tab.id} tab={tab} liveRuns={automationRuns} onAutomationGroupsChanged={onAutomationGroupsChanged} state={automationPanelState} onStateChange={onAutomationPanelStateChange} />
      </Suspense>
    );
  }
  if (plugin?.panelKind === "terminal" || !plugin) {
    return (
      <Suspense fallback={<div className="empty-pane">Loading terminal...</div>}>
        <TerminalPanel tab={tab} active={active} uiScale={uiScale} onRecover={onRecover} />
      </Suspense>
    );
  }
  return <div className="empty-pane">No panel registered for {plugin.displayName}</div>;
}

function TabSettingsDialog({
  tab,
  plugin,
  plugins,
  sectionId,
  config,
  uiScale,
  uiContributionRegistry,
  callHook,
  onClose
}: {
  tab: WorkspaceTab;
  plugin: PluginDescriptor | undefined;
  plugins: PluginDescriptor[];
  sectionId?: string;
  config: Record<string, ConfigValue>;
  uiScale: number;
  uiContributionRegistry: UiContributionRegistry;
  callHook: UiContributionRenderContext["callHook"];
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useOutsidePointerDismiss(true, dialogRef, onClose);
  const sections = selectTabSettingsContributions(plugins, tab);
  const requestedSection = sectionId ? sections.find((section) => section.id === sectionId) : undefined;
  const orderedSections = requestedSection ? [requestedSection, ...sections.filter((section) => section.id !== requestedSection.id)] : sections;

  return (
    <div className="dialog-backdrop">
      <div className="dialog tab-settings-dialog" ref={dialogRef}>
        <h2>{tab.title}</h2>
        <p>{plugin?.displayName ?? tab.pluginId}</p>
        {orderedSections.length ? (
          orderedSections.map((contribution) => (
            <div key={contribution.id} className="tab-settings-contribution">
              {uiContributionRegistry.render(contribution, { tab, plugin, plugins, config, uiScale, callHook })}
            </div>
          ))
        ) : (
          <div className="empty-pane">No tab settings are registered for this plugin.</div>
        )}
        <div className="dialog-actions">
          <ControlButton onClick={onClose}>Close</ControlButton>
        </div>
      </div>
    </div>
  );
}

function ResizeHandle({ direction, sizes, onResize }: { direction: LayoutDirection; sizes: [number, number]; onResize: (deltaPixels: number, containerPixels: number, startSizes: [number, number]) => void }) {
  return (
    <div
      className={`resize-handle ${direction}`}
      onPointerDown={(event) => {
        event.preventDefault();
        const start = direction === "row" ? event.clientX : event.clientY;
        const handle = event.currentTarget;
        const container = handle.parentElement;
        const bounds = container?.getBoundingClientRect();
        const total = direction === "row" ? bounds?.width ?? 1 : bounds?.height ?? 1;
        const startSizes: [number, number] = [sizes[0], sizes[1]];
        handle.setPointerCapture(event.pointerId);
        const onMove = (moveEvent: PointerEvent) => {
          const current = direction === "row" ? moveEvent.clientX : moveEvent.clientY;
          onResize(current - start, total, startSizes);
        };
        const onUp = () => {
          if (handle.hasPointerCapture(event.pointerId)) {
            handle.releasePointerCapture(event.pointerId);
          }
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      }}
    />
  );
}

export function loadAudioInputId(): string | undefined {
  const storage = audioInputStorage();
  if (!storage) {
    return undefined;
  }
  try {
    return storage.getItem(AUDIO_INPUT_KEY) || undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function persistAudioInputId(deviceId: string | undefined) {
  const storage = audioInputStorage();
  if (!storage) {
    return;
  }
  try {
    if (deviceId) {
      storage.setItem(AUDIO_INPUT_KEY, deviceId);
      return;
    }
    storage.removeItem(AUDIO_INPUT_KEY);
  } catch {
    return;
  }
}

function audioInputStorage(): Storage | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function audioInputLabel(device: MediaDeviceInfo, index: number): string {
  return device.label || `Microphone ${index + 1}`;
}

export function voiceControlSettings(global: CloudxConfigResponse["values"]["global"] | undefined): {
  aiControlEnabled: boolean;
  voiceCommandsEnabled: boolean;
  microphoneEnabled: boolean;
} {
  const aiControlEnabled = global?.aiControlEnabled !== false;
  const voiceCommandsEnabled = aiControlEnabled && global?.voiceCommandsEnabled !== false;
  return {
    aiControlEnabled,
    voiceCommandsEnabled,
    microphoneEnabled: voiceCommandsEnabled && global?.microphoneEnabled !== false
  };
}

export function degradedPersistenceStatuses(statuses: StatePersistenceStatus[]): StatePersistenceStatus[] {
  return statuses.filter((status) => status.state === "degraded");
}

export function persistenceWarningLabel(degradedStatuses: StatePersistenceStatus[]): string | undefined {
  if (degradedStatuses.length === 0) {
    return undefined;
  }
  if (degradedStatuses.length === 1) {
    return `${degradedStatuses[0]!.name} not saved`;
  }
  return `${degradedStatuses.length} stores not saved`;
}

export function persistenceWarningTitle(degradedStatuses: StatePersistenceStatus[]): string | undefined {
  if (degradedStatuses.length === 0) {
    return undefined;
  }
  return degradedStatuses.map((status) => `${status.name}: ${status.code ? `${status.code}: ` : ""}${status.message ?? "State writes failed."}`).join("\n");
}

export async function requestAudioInputEnumerationAccess(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("This browser does not expose microphone capture.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((track) => track.stop());
}


function upsertTab(tabs: WorkspaceTab[], tab: WorkspaceTab): WorkspaceTab[] {
  const existingIndex = tabs.findIndex((candidate) => candidate.id === tab.id);
  if (existingIndex === -1) {
    return [...tabs, tab];
  }
  return [...tabs.slice(0, existingIndex), tab, ...tabs.slice(existingIndex + 1)];
}

function upsertWindow(windows: WorkspaceWindow[], window: WorkspaceWindow): WorkspaceWindow[] {
  const existingIndex = windows.findIndex((candidate) => candidate.id === window.id);
  if (existingIndex === -1) {
    return [...windows, window];
  }
  return [...windows.slice(0, existingIndex), window, ...windows.slice(existingIndex + 1)];
}

export type WorkspaceLayoutMergeDecision = "none" | "preserved-local" | "accepted-server";

export interface WorkspaceLayoutMergeResult {
  state: WorkspaceStateResponse;
  decision: WorkspaceLayoutMergeDecision;
}

export function workspaceStateWithPreservedLayout(
  state: WorkspaceStateResponse,
  localLayout: TabLayoutState,
  pendingWindowId: string | undefined,
  pendingBaseLayout?: TabLayoutState,
  localActiveTabId?: string
): WorkspaceLayoutMergeResult {
  if (!pendingWindowId || state.activeWindowId !== pendingWindowId) {
    return { state, decision: "none" };
  }
  const incomingWindow = state.windows.find((window) => window.id === pendingWindowId);
  if (!incomingWindow) {
    return { state, decision: "accepted-server" };
  }
  if (pendingBaseLayout && !tabLayoutsEqual(incomingWindow.layout, pendingBaseLayout)) {
    return { state, decision: "accepted-server" };
  }
  return {
    state: {
      ...state,
      activeTabId: localActiveTabId ?? state.activeTabId,
      windows: state.windows.map((window) => (window.id === pendingWindowId ? { ...window, layout: localLayout } : window))
    },
    decision: "preserved-local"
  };
}

function tabLayoutsEqual(left: TabLayoutState, right: TabLayoutState): boolean {
  return left.activePaneId === right.activePaneId && tabLayoutNodesEqual(left.root, right.root);
}

function tabLayoutNodesEqual(left: TabLayoutState["root"], right: TabLayoutState["root"]): boolean {
  if (left.type !== right.type) {
    return false;
  }
  if (left.type === "pane" && right.type === "pane") {
    return left.pane.id === right.pane.id && left.pane.activeTabId === right.pane.activeTabId && stringArraysEqual(left.pane.tabIds, right.pane.tabIds);
  }
  if (left.type === "split" && right.type === "split") {
    return left.id === right.id && left.direction === right.direction && left.sizes[0] === right.sizes[0] && left.sizes[1] === right.sizes[1] && tabLayoutNodesEqual(left.children[0], right.children[0]) && tabLayoutNodesEqual(left.children[1], right.children[1]);
  }
  return false;
}

function stringArraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function getMicrophoneUnavailableReason(): string | undefined {
  if (typeof window !== "undefined" && !window.isSecureContext) {
    return "Microphone capture requires HTTPS or localhost. Run Cloudx over https://<host>:3001 and trust the local Cloudx certificate on this device.";
  }
  if (typeof navigator === "undefined") {
    return "This browser does not expose microphone capture.";
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return "This browser does not expose microphone capture.";
  }
  if (typeof MediaRecorder === "undefined") {
    return "This browser does not support MediaRecorder microphone upload.";
  }
  return undefined;
}

function NotificationCenter({
  notifications,
  open,
  onOpenChange,
  onDismiss,
  onDismissAll
}: {
  notifications: CloudxNotification[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDismiss: (id: string) => void;
  onDismissAll: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useOutsidePointerDismiss(open, rootRef, () => onOpenChange(false));
  const count = notifications.length;

  return (
    <div className="notification-center" ref={rootRef}>
      <ControlButton
        className="icon-button notification-center-button"
        iconOnly
        pressed={open}
        onClick={() => onOpenChange(!open)}
        title={count ? `${count} notification${count === 1 ? "" : "s"}` : "Notifications"}
        aria-label={count ? `${count} notification${count === 1 ? "" : "s"}` : "Notifications"}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        {count ? <BellRing size={17} /> : <Bell size={17} />}
      </ControlButton>
      {count ? <span className="notification-count">{count > 99 ? "99+" : count}</span> : null}
      {open ? (
        <div className="notification-center-popover" role="dialog" aria-label="Notifications">
          <div className="notification-center-header">
            <strong>Notifications</strong>
            <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={onDismissAll} disabled={!count} title="Dismiss all notifications" aria-label="Dismiss all notifications">
              <CheckCheck size={15} />
            </ControlButton>
          </div>
          {count ? (
            <div className="notification-list">
              {notifications.map((notification) => (
                <article key={notification.id} className={`notification-list-item ${notification.level}`}>
                  <div>
                    <strong>{notification.title}</strong>
                    {notification.body ? <p>{notification.body}</p> : null}
                    <small>{formatNotificationTime(notification.at)}</small>
                  </div>
                  <ControlButton type="button" className="compact-icon-button" size="compact" iconOnly onClick={() => onDismiss(notification.id)} title={`Dismiss ${notification.title}`} aria-label={`Dismiss ${notification.title}`}>
                    <X size={14} />
                  </ControlButton>
                </article>
              ))}
            </div>
          ) : (
            <p className="notification-center-empty">No notifications.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function NotificationStack({ notifications, onDismiss }: { notifications: CloudxNotification[]; onDismiss: (id: string) => void }) {
  return (
    <section className="notification-stack" aria-label="Notifications" aria-live="polite">
      {notifications.map((notification) => (
        <article key={notification.id} className={`notification-toast ${notification.level}`}>
          <div>
            <strong>{notification.title}</strong>
            {notification.body ? <p>{notification.body}</p> : null}
          </div>
          <button type="button" onClick={() => onDismiss(notification.id)} aria-label={`Dismiss ${notification.title}`}>
            <X size={14} />
          </button>
        </article>
      ))}
    </section>
  );
}

export function notificationToastIdsAfterDismiss(current: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(current);
  next.delete(id);
  return next;
}

function formatNotificationTime(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return value;
  }
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

interface WorkspaceSocketSubscriptionOptions {
  createSocket?: (url: string) => WebSocket;
  reconnectDelayMs?: (attempt: number) => number;
}

export function subscribeWorkspaceUpdates(
  onUpdate: (update: WorkspaceTabsUpdate) => void,
  onNotification: (notification: CloudxNotification) => void,
  onAutomationRuns: (runs: AutomationRunSummary[]) => void,
  onUiInstruction: (instruction: WorkspaceUiInstruction) => void,
  onDisconnect: () => void,
  options: WorkspaceSocketSubscriptionOptions = {}
): () => void {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const socketUrl = `${protocol}://${window.location.host}/ws/workspace`;
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const reconnectDelayMs = options.reconnectDelayMs ?? workspaceSocketReconnectDelayMs;
  let socket: WebSocket | undefined;
  let closedByClient = false;
  let disconnectNotified = false;
  let reconnectAttempt = 0;
  let reconnectTimer: number | undefined;

  const notifyDisconnect = () => {
    if (closedByClient || disconnectNotified) {
      return;
    }
    disconnectNotified = true;
    onDisconnect();
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const scheduleReconnect = () => {
    if (closedByClient || reconnectTimer !== undefined) {
      return;
    }
    const delayMs = reconnectDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delayMs);
  };

  const markConnected = () => {
    reconnectAttempt = 0;
    disconnectNotified = false;
  };

  const connect = () => {
    if (closedByClient) {
      return;
    }
    const currentSocket = createSocket(socketUrl);
    socket = currentSocket;
    let socketFinished = false;

    const finishSocket = (reconnect: boolean) => {
      if (socketFinished || closedByClient) {
        return;
      }
      socketFinished = true;
      notifyDisconnect();
      if (reconnect) {
        scheduleReconnect();
      }
    };

    currentSocket.addEventListener("message", (event) => {
      if (closedByClient || socketFinished || socket !== currentSocket) {
        return;
      }
      const message = parseWorkspaceSocketUpdate(event.data);
      if (!message) {
        finishSocket(false);
        currentSocket.close();
        return;
      }
      if (message.type === "tabs" || message.type === "workspace") {
        markConnected();
        onUpdate(message);
        return;
      }
      if (message.type === "notification") {
        markConnected();
        onNotification(message.notification);
        return;
      }
      if (message.type === "automation-runs") {
        markConnected();
        onAutomationRuns(message.runs);
        return;
      }
      if (message.type === "ui-instruction") {
        markConnected();
        onUiInstruction(message.instruction);
      }
    });
    currentSocket.addEventListener("close", () => {
      if (socket !== currentSocket) {
        return;
      }
      finishSocket(true);
    });
    currentSocket.addEventListener("error", () => {
      if (socket !== currentSocket) {
        return;
      }
      finishSocket(true);
      currentSocket.close();
    });
  };

  connect();

  return () => {
    closedByClient = true;
    clearReconnectTimer();
    socket?.close();
  };
}

function workspaceSocketReconnectDelayMs(attempt: number): number {
  return Math.min(WORKSPACE_SOCKET_RECONNECT_BASE_MS * 2 ** attempt, WORKSPACE_SOCKET_RECONNECT_MAX_MS);
}

export function CreateTabDialog({
  plugins,
  callHook,
  templates,
  defaultCwd,
  onCancel,
  onCreate
}: {
  plugins: PluginDescriptor[];
  callHook?: CallUiHook;
  templates: PersonalityTemplate[];
  defaultCwd: string;
  onCancel: () => void;
  onCreate: (input: Omit<CreateTabRequest, "windowId" | "paneId">) => Promise<void>;
}) {
  const creatablePlugins = useMemo(() => plugins.filter((plugin) => plugin.creatable), [plugins]);
  const [pluginId, setPluginId] = useState<PluginId>(() => selectCreateTabPluginId(creatablePlugins));
  const [cwd, setCwd] = useState(defaultCwd);
  const [title, setTitle] = useState("");
  const [localWebUrl, setLocalWebUrl] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [codexResumeMode, setCodexResumeMode] = useState<CodexSessionResumeMode>("new");
  const [codexResumeSessionId, setCodexResumeSessionId] = useState("");
  const [codexResumeAll, setCodexResumeAll] = useState(false);
  const [codexResumeIncludeNonInteractive, setCodexResumeIncludeNonInteractive] = useState(false);
  const [createDirectory, setCreateDirectory] = useState(false);
  const [busy, setBusy] = useState(false);
  const [agentAccounts, setAgentAccounts] = useState<AgentAccountsState>();
  const [agentProviderId, setAgentProviderId] = useState<AgentProviderId>();
  const [agentAccountId, setAgentAccountId] = useState<string>();
  const [claudeLaunchMode, setClaudeLaunchMode] = useState<ClaudeLaunchMode | "">("");
  const [savedClaudeLaunchMode, setSavedClaudeLaunchMode] = useState<ClaudeLaunchMode | null>();
  const [claudeModeReadFailed, setClaudeModeReadFailed] = useState(false);
  const selectedPlugin = creatablePlugins.find((plugin) => plugin.id === pluginId);
  const agentChoices = useMemo(() => agentTabChoices(agentAccounts), [agentAccounts]);
  const agentChoice = agentChoices.find((choice) => choice.providerId === agentProviderId) ?? agentChoices[0];
  const isLocalWeb = selectedPlugin?.panelKind === "web-viewer";
  const isCodex = selectedPlugin?.id === AGENT_TERMINAL_PLUGIN_ID;
  const isClaude = isCodex && agentChoice?.providerId === "claude";
  const resumeMode = isClaude && (codexResumeMode === "picker" || codexResumeMode === "last") ? "new" : codexResumeMode;
  const requiresDirectory = selectedPlugin?.requiresDirectory ?? true;
  const titlePlaceholder = defaultTabTitlePlaceholder(selectedPlugin, cwd, localWebUrl);

  useEffect(() => {
    setPluginId((current) => creatablePlugins.some((plugin) => plugin.id === current)
      ? current
      : selectCreateTabPluginId(creatablePlugins));
  }, [creatablePlugins]);

  useEffect(() => {
    if (!callHook) return;
    let disposed = false;
    callHook<{ state: AgentAccountsState }>(AGENT_ACCOUNT_HOOKS.read, {})
      .then((result) => { if (!disposed) setAgentAccounts(result.state); })
      .catch(() => undefined);
    return () => { disposed = true; };
  }, [callHook]);

  useEffect(() => {
    if (!requiresDirectory) {
      setCreateDirectory(false);
    }
  }, [requiresDirectory]);

  useEffect(() => {
    if (!isClaude || !callHook) return;
    let disposed = false;
    setClaudeModeReadFailed(false);
    setSavedClaudeLaunchMode(undefined);
    callHook<{ settings: ClaudeGlobalSettings }>(CLAUDE_SETTINGS_HOOKS.read, {})
      .then(result => { if (!disposed) setSavedClaudeLaunchMode(result.settings.launchMode); })
      .catch(() => { if (!disposed) setClaudeModeReadFailed(true); });
    return () => { disposed = true; };
  }, [isClaude, callHook]);

  useEffect(() => {
    if (!isCodex) {
      setTemplateId("");
      setCodexResumeMode("new");
      setCodexResumeSessionId("");
      setCodexResumeAll(false);
      setCodexResumeIncludeNonInteractive(false);
    }
  }, [isCodex]);

  async function submit() {
    setBusy(true);
    try {
      const initialInput = isLocalWeb && localWebUrl.trim()
        ? { url: localWebUrl.trim() }
        : isCodex
          ? agentTabInitialInput(
            codexTabInitialInput(resumeMode, codexResumeSessionId, codexResumeAll && !isClaude, codexResumeIncludeNonInteractive && !isClaude),
            agentSelection(agentChoice, agentAccountId),
            isClaude ? claudeLaunchMode || undefined : undefined
          )
          : undefined;
      await onCreate({
        pluginId,
        cwd: requiresDirectory ? cwd : undefined,
        title,
        createDirectory: requiresDirectory ? createDirectory : false,
        initialInput,
        pluginMetadata: isCodex ? pluginMetadataForTemplate(templateId || undefined) : undefined
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop">
      <div className={`dialog${isClaude ? " claude-launch-dialog" : ""}`}>
        <h2>New tab</h2>
        <label>
          Plugin
          <select
            value={isCodex && agentChoice ? agentPluginOptionValue(agentChoice.providerId) : pluginId}
            onChange={(event) => {
              const [nextPluginId, providerId] = event.target.value.split(AGENT_OPTION_SEPARATOR);
              setPluginId(nextPluginId!);
              if (isAgentProviderId(providerId)) {
                setAgentProviderId(providerId);
                setAgentAccountId(undefined);
              }
            }}
            disabled={creatablePlugins.length === 0}
          >
            {creatablePlugins.flatMap((plugin) => plugin.id === AGENT_TERMINAL_PLUGIN_ID && agentChoices.length
              ? agentChoices.map((choice) => (
                <option key={choice.providerId} value={agentPluginOptionValue(choice.providerId)}>
                  {choice.label}
                </option>
              ))
              : [
                <option key={plugin.id} value={plugin.id}>
                  {plugin.displayName}
                </option>
              ])}
          </select>
        </label>
        {isCodex && agentChoice && agentChoice.accounts.length > 1 ? (
          <label>
            Account
            <select aria-label="Account" value={agentSelection(agentChoice, agentAccountId)?.accountId} onChange={(event) => setAgentAccountId(event.target.value)}>
              {agentChoice.accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.label}{account.isDefault ? " (default)" : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {creatablePlugins.length === 0 ? <div className="empty-pane">No creatable plugins are available.</div> : null}
        {requiresDirectory ? (
          <div className="field-group">
            <label htmlFor="new-tab-directory">Directory</label>
            <PathEntry inputId="new-tab-directory" value={cwd} onChange={setCwd} ariaLabel="New tab directory" />
          </div>
        ) : null}
        {isLocalWeb ? (
          <label>
            URL
            <input
              value={localWebUrl}
              onChange={(event) => setLocalWebUrl(event.target.value)}
              placeholder="http://127.0.0.1:5173?token=..."
              inputMode="url"
              autoComplete="url"
            />
          </label>
        ) : null}
        {isCodex && templates.length > 0 ? (
          <TemplateSelect value={templateId} templates={templates} onChange={setTemplateId} label="Template" includeInherited />
        ) : null}
        {isClaude ? <>
          <ClaudeLaunchModeControl value={claudeLaunchMode} inheritedLabel={savedClaudeLaunchMode === undefined
            ? "Inherit saved mode (resolved by server at launch)"
            : savedClaudeLaunchMode === null ? "Inherit · Native project (fresh CloudX default)" : `Inherit saved · ${claudeLaunchModeLabel(savedClaudeLaunchMode)}`} onChange={setClaudeLaunchMode} />
          {claudeModeReadFailed ? <small role="status">The saved mode could not be read here. Inherit still resolves on the server before launch; no mode has been changed.</small> : null}
          {resumeMode !== "new" ? <small>Resume preserves the original recorded launch policy. An incompatible mode or an unverified historical managed session is rejected before work.</small> : null}
        </> : null}
        {isCodex ? (
          <label>
            Session
            <select aria-label="Session" value={resumeMode} onChange={(event) => {
              const mode = event.target.value as CodexSessionResumeMode;
              setCodexResumeMode(mode);
              if (mode === "new") {
                setCodexResumeSessionId("");
                setCodexResumeAll(false);
                setCodexResumeIncludeNonInteractive(false);
              }
            }}>
              <option value="new">New session</option>
              {!isClaude ? <>
                <option value="picker">Resume picker</option>
                <option value="last">Resume last</option>
              </> : null}
              <option value="session">Resume ID</option>
            </select>
          </label>
        ) : null}
        {isClaude ? <small>Resume picker and Resume last cannot verify the conversation policy before launch. Use Resume ID with the exact conversation UUID, or start a new session.</small> : null}
        {isCodex && resumeMode === "session" ? (
          <label>
            Session ID
            <input value={codexResumeSessionId} onChange={(event) => setCodexResumeSessionId(event.target.value)} placeholder={isClaude ? "UUID" : "UUID or thread name"} {...noSystemTextAssistProps} />
          </label>
        ) : null}
        {isCodex && !isClaude && resumeMode !== "new" && resumeMode !== "session" ? (
          <>
            <label className="checkbox-row">
              <input type="checkbox" checked={codexResumeAll} onChange={(event) => setCodexResumeAll(event.target.checked)} />
              All directories
            </label>
            <label className="checkbox-row">
              <input type="checkbox" checked={codexResumeIncludeNonInteractive} onChange={(event) => setCodexResumeIncludeNonInteractive(event.target.checked)} />
              Include exec sessions
            </label>
          </>
        ) : null}
        <label>
          Title
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={titlePlaceholder} />
        </label>
        {requiresDirectory ? (
          <label className="checkbox-row">
            <input type="checkbox" checked={createDirectory} onChange={(event) => setCreateDirectory(event.target.checked)} />
            Create directory if needed
          </label>
        ) : null}
        <div className="dialog-actions">
          <ControlButton onClick={onCancel}>Cancel</ControlButton>
          <ControlButton className="primary-button" tone="primary" onClick={() => void submit()} disabled={!selectedPlugin || (requiresDirectory && !cwd.trim()) || (isCodex && resumeMode === "session" && !codexResumeSessionId.trim()) || busy}>
            Create
          </ControlButton>
        </div>
      </div>
    </div>
  );
}

export function selectCreateTabPluginId(plugins: PluginDescriptor[]): PluginId {
  return plugins.find((plugin) => plugin.id === "codex-terminal")?.id ?? plugins[0]?.id ?? "";
}

const AGENT_OPTION_SEPARATOR = "#";

function agentPluginOptionValue(providerId: AgentProviderId): string {
  return `${AGENT_TERMINAL_PLUGIN_ID}${AGENT_OPTION_SEPARATOR}${providerId}`;
}

export function agentTabInitialInput(
  initialInput: CreateTabRequest["initialInput"],
  agent: AgentSelection | undefined,
  claudeLaunchMode?: ClaudeLaunchMode
): CreateTabRequest["initialInput"] {
  const mode = agent?.providerId === "claude" && claudeLaunchMode ? { claudeLaunchMode } : {};
  return agent ? { ...initialInput, agent, ...mode } : initialInput;
}

export function codexTabInitialInput(
  resumeMode: CodexSessionResumeMode,
  sessionId: string,
  all: boolean,
  includeNonInteractive: boolean
): CreateTabRequest["initialInput"] {
  if (resumeMode === "new") {
    return undefined;
  }
  if (resumeMode === "session") {
    const trimmedSessionId = sessionId.trim();
    return trimmedSessionId ? { resume: { mode: "session", sessionId: trimmedSessionId } } : undefined;
  }
  return {
    resume: {
      mode: resumeMode,
      all,
      includeNonInteractive
    }
  };
}

function omitRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) {
    return record;
  }
  const { [key]: _removed, ...rest } = record;
  return rest;
}

function scrollPaneIntoView(paneId: string): void {
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      const pane = Array.from(document.querySelectorAll<HTMLElement>("[data-pane-id]")).find((element) => element.dataset.paneId === paneId);
      pane?.scrollIntoView({ block: "center", inline: "nearest" });
    });
  });
}

function defaultTabTitlePlaceholder(plugin: PluginDescriptor | undefined, cwd: string, localWebUrl: string): string {
  const acronym = plugin?.acronym ?? "TAB";
  const context = plugin?.requiresDirectory === false ? localWebTitleContext(localWebUrl) : folderNameFromPathInput(cwd);
  return `${acronym} - ${context}`;
}

function folderNameFromPathInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "folder";
  }
  const normalized = trimmed.replace(/[\\/]+$/, "");
  if (normalized === "~") {
    return "home";
  }
  if (normalized === ".") {
    return "current";
  }
  return normalized.split(/[\\/]/).filter(Boolean).pop() ?? "folder";
}

function localWebTitleContext(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "local";
  }
  try {
    return new URL(trimmed).host || "local";
  } catch {
    return "local";
  }
}
