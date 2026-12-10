import crypto from "node:crypto";
import path from "node:path";

import type {
  ApplyWorkspaceLayoutTemplateRequest,
  CreateWorkspaceLayoutTemplateRequest,
  CreateWorkspaceWindowRequest,
  SearchWorkspaceWindowsResponse,
  TabLayoutNode,
  TabLayoutState,
  TabPaneState,
  UpdateWorkspaceLayoutTemplateRequest,
  UpdateWorkspaceWindowRequest,
  PluginMetadataMap,
  PluginMetadataPatch,
  WorkspaceLayoutInstruction,
  WorkspaceLayoutTemplate,
  WorkspaceLayoutTemplateTab,
  WorkspaceStateResponse,
  StatePersistenceStatus,
  WorkspaceTab,
  WorkspaceWindow
} from "@cloudx/shared";
import { applyWorkspaceLayoutInstructionToTabLayout, findTabLayoutPane, firstTabLayoutPaneId, isRecord, isUsableTabLayoutState, listTabLayoutPanes, removeTabFromTabLayoutPanes } from "@cloudx/shared";

import { relativeChildPath as relativePathWithin } from "../pathBoundary.js";
import { PathPolicy } from "../pathPolicy.js";
import { JsonStateFile } from "../jsonStateFile.js";
import type { ServiceLogger } from "../logs/ServiceLogger.js";
import { serializeError } from "../voice/VoiceDebugLog.js";
import { availablePersistenceStatus, degradedPersistenceStatus, initialPersistenceStatus, isCapacityStateWriteError, persistenceStatusChanged } from "../statePersistence.js";
import { WorkspacePaneConflictError, WorkspaceWindowConflictError, WorkspaceWindowNotFoundError } from "./WorkspaceErrors.js";
import type { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { ApplicationRequests } from "../lifecycle/ApplicationRequests.js";

interface StoredWorkspace {
  activeWindowId?: string;
  windows?: unknown[];
  templates?: unknown[];
}

interface WorkspacePersistenceState {
  activeWindowId: string;
  windows: WorkspaceWindow[];
  templates: WorkspaceLayoutTemplate[];
}

interface TemplateTabSource {
  tab: WorkspaceTab;
  initialInput?: Record<string, unknown>;
}

export interface PreparedWorkspaceTemplateApplication {
  template: WorkspaceLayoutTemplate;
  window: WorkspaceWindow;
  projectPath: string;
  createdWindow: boolean;
  replacedTabIds: string[];
}

export interface WorkspaceTabPlacement {
  tabId: string;
  windowId: string;
  paneId: string;
  newPane?: boolean;
  splitDirection?: "row" | "column";
}

export class WorkspaceLayoutStore {
  private static readonly writeQueues = new Map<string, Promise<void>>();
  private static readonly mutationQueues = new Map<string, Promise<void>>();

  readonly workspacePath: string;
  private readonly workspaceFile: JsonStateFile;
  private activeWindowId: string;
  private windows: WorkspaceWindow[];
  private templates: WorkspaceLayoutTemplate[];
  private readonly listeners = new Set<() => void>();
  private readonly embeddedTabIds = new Set<string>();
  private readonly persistenceListeners = new Set<(status: StatePersistenceStatus) => void>();
  private persistence: StatePersistenceStatus;
  private lifecycleAdmission?: LifecycleDomainAdmission;
  private workspaceWorkStarted = false;

  constructor(
    dataDir: string,
    private readonly pathPolicy: PathPolicy,
    private readonly logger?: Pick<ServiceLogger, "error">
  ) {
    this.workspaceFile = new JsonStateFile(dataDir, "workspace.json", "Workspace layout");
    this.workspacePath = this.workspaceFile.filePath;
    this.persistence = initialPersistenceStatus("Workspace layout", this.workspacePath);
    const loaded = this.loadStoredWorkspace();
    this.windows = loaded.windows;
    this.templates = loaded.templates;
    this.activeWindowId = loaded.activeWindowId;
  }

  setLifecycleAdmission(admission: LifecycleDomainAdmission, applications?: ApplicationRequests): void {
    if (this.lifecycleAdmission || this.workspaceWorkStarted)
      throw new Error("Workspace lifecycle admission must be bound once before workspace work starts.");
    if (admission.snapshot().domainId !== "workspace")
      throw new Error("Workspace lifecycle admission requires the workspace domain.");
    this.lifecycleAdmission = admission;
    applications?.bindWorkspace(this, admission);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onPersistenceStatusChange(listener: (status: StatePersistenceStatus) => void): () => void {
    this.persistenceListeners.add(listener);
    return () => this.persistenceListeners.delete(listener);
  }

  persistenceStatus(): StatePersistenceStatus {
    return { ...this.persistence };
  }

  async persistDurably(): Promise<void> {
    return this.mutateWorkspace(() => this.persist(true));
  }

  async state(readSessionState: () => Pick<WorkspaceStateResponse, "tabs" | "activeTabId">): Promise<WorkspaceStateResponse> {
    return this.mutateWorkspace(async () => {
      const { tabs, activeTabId } = readSessionState();
      const changed = this.reconcileTabs(tabs);
      if (changed) {
        await this.persist();
      }
      return {
        activeTabId: tabs.some((tab) => tab.id === activeTabId && tab.ownerPluginId) || this.embeddedTabIds.has(activeTabId ?? "") ? undefined : activeTabId,
        tabs,
        activeWindowId: this.activeWindowId,
        windows: this.windows,
        templates: this.templates,
        persistence: [this.persistenceStatus()]
      };
    });
  }

  registerEmbeddedTab(tabId: string): void {
    this.assertMutationAdmission();
    this.embeddedTabIds.add(tabId);
  }

  unregisterEmbeddedTab(tabId: string): void {
    // Existing session disposal removes derived references after producer admission closes.
    this.workspaceWorkStarted = true;
    this.embeddedTabIds.delete(tabId);
  }

  snapshot(): Pick<WorkspaceStateResponse, "activeWindowId" | "windows" | "templates" | "persistence"> {
    return {
      activeWindowId: this.activeWindowId,
      windows: this.windows,
      templates: this.templates,
      persistence: [this.persistenceStatus()]
    };
  }

  getActiveWindow(): WorkspaceWindow {
    return this.getWindow(this.activeWindowId);
  }

  findWindow(windowId: string): WorkspaceWindow | undefined {
    return this.windows.find((candidate) => candidate.id === windowId);
  }

  getWindow(windowId: string): WorkspaceWindow {
    const window = this.findWindow(windowId);
    if (!window) {
      throw new WorkspaceWindowNotFoundError(windowId);
    }
    return window;
  }

  requireTabPlacementTarget(windowId: string, paneId: string): WorkspaceWindow {
    const window = this.getWindow(windowId);
    if (!findTabLayoutPane(window.layout.root, paneId)) {
      throw new WorkspacePaneConflictError(windowId, paneId);
    }
    return window;
  }

  async createWindow(input: CreateWorkspaceWindowRequest = {}): Promise<WorkspaceWindow> {
    return this.mutateWorkspace(async () => {
      const now = new Date().toISOString();
      const defaultCwd = await this.resolveWindowCwd(input.defaultCwd, input.createDirectory === true);
      const window: WorkspaceWindow = {
        id: `window-${crypto.randomUUID()}`,
        name: cleanName(input.name) || defaultWindowName(this.windows.length),
        defaultCwd,
        layout: defaultLayout(),
        pluginMetadata: readPluginMetadata(input.pluginMetadata),
        createdAt: now,
        updatedAt: now
      };
      this.windows = [...this.windows, window];
      this.activeWindowId = window.id;
      await this.persistAndEmit();
      return window;
    });
  }

  async updateWindow(windowId: string, input: UpdateWorkspaceWindowRequest): Promise<WorkspaceWindow> {
    return this.mutateWorkspace(async () => {
      this.getWindow(windowId);
      const patch: Partial<WorkspaceWindow> = {};
      if (input.name !== undefined) {
        patch.name = requireNonEmpty(input.name, "Window name");
      }
      if (input.defaultCwd !== undefined) {
        patch.defaultCwd = await this.resolveWindowCwd(input.defaultCwd);
      }
      if (input.layout !== undefined) {
        if (!isUsableTabLayoutState(input.layout)) {
          throw new Error("Invalid workspace window layout.");
        }
        this.assertTopLevelLayout(input.layout);
        patch.layout = input.layout;
      }
      const current = this.getWindow(windowId);
      if (input.pluginMetadata !== undefined) {
        patch.pluginMetadata = mergePluginMetadata(current.pluginMetadata, input.pluginMetadata);
      }
      const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
      this.windows = this.windows.map((candidate) => (candidate.id === windowId ? updated : candidate));
      await this.persistAndEmit();
      return updated;
    });
  }

  async selectWindow(windowId: string): Promise<WorkspaceWindow> {
    return this.mutateWorkspace(async () => {
      const window = this.getWindow(windowId);
      this.activeWindowId = window.id;
      await this.persistAndEmit();
      return window;
    });
  }

  async applyLayoutInstruction(instruction: WorkspaceLayoutInstruction): Promise<void> {
    return this.mutateWorkspace(async () => {
      if ("tabId" in instruction) this.assertTopLevelTab(instruction.tabId);
      if (instruction.type === "select_window") {
        const window = instruction.windowId ? this.findWindow(instruction.windowId) : undefined;
        if (window) {
          this.activeWindowId = window.id;
          await this.persistAndEmit();
        }
        return;
      }
      const window = this.windowForLayoutInstruction(instruction);
      if (!window) {
        return;
      }
      const now = new Date().toISOString();
      let duplicateTabRemoved = false;
      const tabPlacement = isTabPlacementInstruction(instruction);
      const windowsWithoutDuplicateTab = tabPlacement
        ? this.windows.map((candidate) => {
            if (candidate.id === window.id) {
              return candidate;
            }
            const layout = removeTabFromTabLayoutPanes(candidate.layout, instruction.tabId);
            if (layout === candidate.layout) {
              return candidate;
            }
            duplicateTabRemoved = true;
            return { ...candidate, layout, updatedAt: now };
          })
        : this.windows;
      const currentWindow = windowsWithoutDuplicateTab.find((candidate) => candidate.id === window.id) ?? window;
      const result = applyWorkspaceLayoutInstructionToTabLayout(currentWindow.layout, instruction, {
        createPaneId: () => `pane-${crypto.randomUUID()}`,
        createSplitId: () => `split-${crypto.randomUUID()}`
      });
      if (!result.applied && !duplicateTabRemoved) {
        return;
      }
      const updated = { ...currentWindow, layout: result.layout, updatedAt: now };
      this.windows = windowsWithoutDuplicateTab.map((candidate) => (candidate.id === updated.id ? updated : candidate));
      this.activeWindowId = updated.id;
      await this.persistAndEmit();
    });
  }

  async placeTabAndPublish<T>(input: WorkspaceTabPlacement, publish: () => T): Promise<{ published: T; window: WorkspaceWindow }> {
    return this.mutateWorkspace(async () => {
      this.assertTopLevelTab(input.tabId);
      this.requireTabPlacementTarget(input.windowId, input.paneId);

      const now = new Date().toISOString();
      const windowsWithoutTab = this.windows.map((candidate) => {
        const layout = removeTabFromTabLayoutPanes(candidate.layout, input.tabId);
        return layout === candidate.layout ? candidate : { ...candidate, layout, updatedAt: now };
      });
      const currentWindow = windowsWithoutTab.find((candidate) => candidate.id === input.windowId)!;
      const result = applyWorkspaceLayoutInstructionToTabLayout(
        currentWindow.layout,
        {
          type: input.newPane ? "open_tab_in_new_pane" : "add_tab_to_active_pane",
          tabId: input.tabId,
          windowId: input.windowId,
          paneId: input.paneId,
          splitDirection: input.splitDirection ?? "row"
        },
        {
          createPaneId: () => `pane-${crypto.randomUUID()}`,
          createSplitId: () => `split-${crypto.randomUUID()}`
        }
      );
      if (!result.applied) {
        throw new Error(`Unable to place tab ${input.tabId} in pane ${input.paneId}.`);
      }

      const updatedWindow = { ...currentWindow, layout: result.layout, updatedAt: now };
      const windows = windowsWithoutTab.map((candidate) => (candidate.id === input.windowId ? updatedWindow : candidate));
      const published = await this.commitWorkspaceAndPublish({ activeWindowId: input.windowId, windows, templates: this.templates }, publish);
      return { published, window: updatedWindow };
    });
  }

  notifyChange(): void {
    this.assertMutationAdmission();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.logger?.error({ err: serializeError(error) }, "Workspace change listener failed.");
      }
    }
  }

  async deleteWindow(windowId: string): Promise<WorkspaceWindow> {
    return this.mutateWorkspace(async () => {
      const deleted = this.getWindow(windowId);
      this.windows = this.windows.filter((candidate) => candidate.id !== windowId);
      if (this.windows.length === 0) {
        this.windows = [await this.createDefaultWindow()];
      }
      if (this.activeWindowId === windowId || !this.windows.some((candidate) => candidate.id === this.activeWindowId)) {
        this.activeWindowId = this.windows[0]!.id;
      }
      await this.persistAndEmit();
      return deleted;
    });
  }

  tabIdsForWindow(windowId: string): string[] {
    return uniqueStrings(listPanes(this.getWindow(windowId).layout.root).flatMap((pane) => pane.tabIds));
  }

  findWindowForTab(tabId: string): WorkspaceWindow | undefined {
    return this.windows.find((window) => this.tabIdsForWindow(window.id).includes(tabId));
  }

  async createTemplate(input: CreateWorkspaceLayoutTemplateRequest, sources: TemplateTabSource[]): Promise<WorkspaceLayoutTemplate> {
    return this.mutateWorkspace(async () => {
      const windowId = input.windowId ?? this.activeWindowId;
      this.getWindow(windowId);
      const name = requireNonEmpty(input.name, "Template name");
      const basePath = await this.pathPolicy.ensureDirectory(input.basePath, false);
      const window = this.getWindow(windowId);
      const sourcesById = new Map(sources.map((source) => [source.tab.id, source]));
      const tabs = uniqueStrings(listPanes(window.layout.root).flatMap((pane) => pane.tabIds))
        .map((tabId) => {
          const source = sourcesById.get(tabId);
          return source ? templateTabFromSource(source, basePath) : undefined;
        })
        .filter((tab): tab is WorkspaceLayoutTemplateTab => Boolean(tab));
      const now = new Date().toISOString();
      const template: WorkspaceLayoutTemplate = {
        id: `template-${crypto.randomUUID()}`,
        name,
        basePath,
        layout: window.layout,
        tabs,
        createdAt: now,
        updatedAt: now
      };
      this.templates = [...this.templates, template];
      await this.persistAndEmit();
      return template;
    });
  }

  getTemplate(templateId: string): WorkspaceLayoutTemplate {
    const template = this.templates.find((candidate) => candidate.id === templateId);
    if (!template) {
      throw new Error(`Unknown layout template: ${templateId}`);
    }
    return template;
  }

  async updateTemplate(templateId: string, input: UpdateWorkspaceLayoutTemplateRequest): Promise<WorkspaceLayoutTemplate> {
    return this.mutateWorkspace(async () => {
      const current = this.getTemplate(templateId);
      const updated: WorkspaceLayoutTemplate = {
        ...current,
        name: input.name === undefined ? current.name : requireNonEmpty(input.name, "Template name"),
        updatedAt: new Date().toISOString()
      };
      this.templates = this.templates.map((candidate) => (candidate.id === templateId ? updated : candidate));
      await this.persistAndEmit();
      return updated;
    });
  }

  async deleteTemplate(templateId: string): Promise<WorkspaceLayoutTemplate> {
    return this.mutateWorkspace(async () => {
      const deleted = this.getTemplate(templateId);
      this.templates = this.templates.filter((candidate) => candidate.id !== templateId);
      await this.persistAndEmit();
      return deleted;
    });
  }

  async prepareTemplateApplication(templateId: string, input: ApplyWorkspaceLayoutTemplateRequest): Promise<PreparedWorkspaceTemplateApplication> {
    return this.mutateWorkspace(async () => {
      const template = this.getTemplate(templateId);
      const projectPath = await this.pathPolicy.ensureDirectory(input.projectPath, false);
      const windowId = cleanName(input.windowId);
      if (windowId) {
        const window = this.getWindow(windowId);
        return { template, window, projectPath, createdWindow: false, replacedTabIds: this.tabIdsForWindow(window.id) };
      }
      const now = new Date().toISOString();
      const window: WorkspaceWindow = {
        id: `window-${crypto.randomUUID()}`,
        name: input.name?.trim() || template.name,
        defaultCwd: projectPath,
        layout: defaultLayout(),
        pluginMetadata: {},
        createdAt: now,
        updatedAt: now
      };
      return { template, window, projectPath, createdWindow: true, replacedTabIds: [] };
    });
  }

  async commitTemplateAndPublish<T>(
    prepared: PreparedWorkspaceTemplateApplication,
    layout: TabLayoutState,
    name: string | undefined,
    publish: () => T
  ): Promise<{ published: T; window: WorkspaceWindow }> {
    return this.mutateWorkspace(async () => {
      if (!isUsableTabLayoutState(layout)) {
        throw new Error("Invalid workspace template layout.");
      }
      if (prepared.createdWindow) {
        if (this.findWindow(prepared.window.id)) {
          throw new WorkspaceWindowConflictError(prepared.window.id);
        }
      } else if (this.findWindow(prepared.window.id) !== prepared.window) {
        if (!this.findWindow(prepared.window.id)) {
          throw new WorkspaceWindowNotFoundError(prepared.window.id);
        }
        throw new WorkspaceWindowConflictError(prepared.window.id);
      }

      const updated: WorkspaceWindow = {
        ...prepared.window,
        name: name?.trim() || prepared.window.name,
        defaultCwd: prepared.projectPath,
        layout,
        updatedAt: new Date().toISOString()
      };
      const windows = prepared.createdWindow
        ? [...this.windows, updated]
        : this.windows.map((candidate) => (candidate.id === updated.id ? updated : candidate));
      const published = await this.commitWorkspaceAndPublish({ activeWindowId: updated.id, windows, templates: this.templates }, publish);
      return { published, window: updated };
    });
  }

  async search(query: string, tabs: WorkspaceTab[], sessionTextByTabId: Map<string, string>): Promise<SearchWorkspaceWindowsResponse> {
    return this.serializeWorkspaceAccess(async () => {
      const normalized = query.trim().toLowerCase();
      if (!normalized) {
        return { query, matches: this.windows.map((window) => ({ window, score: 0, reasons: [] })) };
      }
      const tabsById = new Map(tabs.map((tab) => [tab.id, tab]));
      const tokens = normalized.split(/\s+/).filter(Boolean);
      const matches = this.windows
        .map((window) => scoreWindow(window, tokens, tabsById, sessionTextByTabId))
        .filter((match) => match.score > 0)
        .sort((left, right) => right.score - left.score || left.window.name.localeCompare(right.window.name));
      return { query, matches };
    });
  }

  tabInputForTemplate(templateTab: WorkspaceLayoutTemplateTab, projectPath: string): { pluginId: string; cwd?: string; title?: string; initialInput?: Record<string, unknown> } {
    const cwd = templateTab.relativeCwd !== undefined ? resolveTemplateRelativeCwd(projectPath, templateTab.relativeCwd) : templateTab.cwd;
    return {
      pluginId: templateTab.pluginId,
      cwd,
      title: templateTab.title,
      initialInput: templateTab.initialInput
    };
  }

  remapTemplateLayout(template: WorkspaceLayoutTemplate, tabIdMap: Map<string, string>): TabLayoutState {
    const root = remapLayoutNode(template.layout.root, tabIdMap);
    return {
      root,
      activePaneId: firstTabLayoutPaneId(root) ?? defaultLayout().activePaneId
    };
  }

  private async resolveWindowCwd(candidate: string | undefined, createDirectory = false): Promise<string> {
    return this.pathPolicy.ensureDirectory(candidate?.trim() || this.pathPolicy.defaultDirectoryExpression(), createDirectory);
  }

  private loadStoredWorkspace(): { activeWindowId: string; windows: WorkspaceWindow[]; templates: WorkspaceLayoutTemplate[] } {
    const parsed = this.readStoredWorkspace();
    if (!parsed) {
      const window = this.createDefaultWindowSync();
      return { activeWindowId: window.id, windows: [window], templates: [] };
    }
    const rawWindows = Array.isArray(parsed.windows) ? parsed.windows : [];
    const rawTemplates = Array.isArray(parsed.templates) ? parsed.templates : [];
    const windows = rawWindows.map(readWindow).filter((window): window is WorkspaceWindow => Boolean(window));
    const templates = rawTemplates.map(readTemplate).filter((template): template is WorkspaceLayoutTemplate => Boolean(template));
    if (windows.length === 0) {
      const window = this.createDefaultWindowSync();
      return { activeWindowId: window.id, windows: [window], templates };
    }
    const activeWindowId = typeof parsed.activeWindowId === "string" && windows.some((window) => window.id === parsed.activeWindowId) ? parsed.activeWindowId : windows[0]!.id;
    return { activeWindowId, windows, templates };
  }

  private readStoredWorkspace(): StoredWorkspace | undefined {
    try {
      return this.workspaceFile.readSync<StoredWorkspace>();
    } catch (error) {
      if (error instanceof SyntaxError) {
        return undefined;
      }
      throw error;
    }
  }

  private createDefaultWindowSync(): WorkspaceWindow {
    const now = new Date().toISOString();
    return {
      id: `window-${crypto.randomUUID()}`,
      name: "Main",
      defaultCwd: this.pathPolicy.defaultDirectoryExpression(),
      layout: defaultLayout(),
      pluginMetadata: {},
      createdAt: now,
      updatedAt: now
    };
  }

  private async createDefaultWindow(): Promise<WorkspaceWindow> {
    const now = new Date().toISOString();
    return {
      id: `window-${crypto.randomUUID()}`,
      name: "Main",
      defaultCwd: await this.resolveWindowCwd(undefined),
      layout: defaultLayout(),
      pluginMetadata: {},
      createdAt: now,
      updatedAt: now
    };
  }

  private reconcileTabs(tabs: WorkspaceTab[]): boolean {
    const known = new Set(tabs.filter((tab) => !tab.ownerPluginId && !this.embeddedTabIds.has(tab.id)).map((tab) => tab.id));
    let changed = false;
    this.windows = this.windows.map((window) => {
      const layout = filterLayoutTabs(window.layout, known);
      if (layout !== window.layout) {
        changed = true;
        return { ...window, layout, updatedAt: new Date().toISOString() };
      }
      return window;
    });
    return changed;
  }

  private async persistAndEmit(): Promise<void> {
    await this.persist();
    this.notifyChange();
  }

  private async commitWorkspaceAndPublish<T>(state: WorkspacePersistenceState, publish: () => T): Promise<T> {
    for (const window of state.windows) this.assertTopLevelLayout(window.layout);
    const priorState = this.persistenceState();
    await this.persist(true, state);
    this.replaceState(state);
    try {
      return publish();
    } catch (publicationError) {
      try {
        await this.persist(true, priorState);
      } catch (rollbackError) {
        throw new AggregateError([publicationError, rollbackError], "Workspace publication failed and its layout rollback could not be persisted.");
      }
      this.replaceState(priorState);
      throw publicationError;
    }
  }

  private assertTopLevelTab(tabId: string): void {
    if (this.embeddedTabIds.has(tabId)) throw new Error("An embedded session cannot be placed in a workspace pane.");
  }

  private assertTopLevelLayout(layout: TabLayoutState): void {
    for (const pane of listTabLayoutPanes(layout.root)) {
      for (const tabId of pane.tabIds) this.assertTopLevelTab(tabId);
    }
  }

  private replaceState(state: WorkspacePersistenceState): void {
    this.activeWindowId = state.activeWindowId;
    this.windows = state.windows;
    this.templates = state.templates;
  }

  private assertMutationAdmission(): void {
    this.workspaceWorkStarted = true;
    this.lifecycleAdmission?.assertOpen();
  }

  private mutateWorkspace<T>(operation: () => Promise<T>): Promise<T> {
    this.workspaceWorkStarted = true;
    return this.lifecycleAdmission
      ? this.lifecycleAdmission.run(() => this.serializeWorkspaceAccess(operation))
      : this.serializeWorkspaceAccess(operation);
  }

  private serializeWorkspaceAccess<T>(operation: () => Promise<T>): Promise<T> {
    const queueKey = this.workspacePath;
    const previous = WorkspaceLayoutStore.mutationQueues.get(queueKey) ?? Promise.resolve();
    const run = previous.then(operation);
    const settled = run.then(() => undefined, () => undefined);
    WorkspaceLayoutStore.mutationQueues.set(queueKey, settled);
    void settled.then(() => {
      if (WorkspaceLayoutStore.mutationQueues.get(queueKey) === settled) {
        WorkspaceLayoutStore.mutationQueues.delete(queueKey);
      }
    });
    return run;
  }

  private windowForLayoutInstruction(instruction: WorkspaceLayoutInstruction): WorkspaceWindow | undefined {
    if ("windowId" in instruction && instruction.windowId) {
      return this.findWindow(instruction.windowId);
    }
    if ("paneId" in instruction && instruction.paneId) {
      const window = this.windows.find((candidate) => listPanes(candidate.layout.root).some((pane) => pane.id === instruction.paneId));
      if (window) {
        return window;
      }
    }
    if (isTabPlacementInstruction(instruction)) {
      const window = this.findWindowForTab(instruction.tabId);
      if (window) {
        return window;
      }
    }
    return this.getActiveWindow();
  }

  private async persist(requireDurable = false, state: WorkspacePersistenceState = this.persistenceState()): Promise<void> {
    const queueKey = this.workspacePath;
    const operation = this.writeQueue().then(async () => {
      try {
        await this.workspaceFile.write(state);
        this.setPersistenceStatus(availablePersistenceStatus(this.persistence));
      } catch (error) {
        if (!isCapacityStateWriteError(error)) {
          throw error;
        }
        this.setPersistenceStatus(degradedPersistenceStatus("Workspace layout", this.workspacePath, error));
        if (requireDurable) {
          throw error;
        }
      }
    });
    WorkspaceLayoutStore.writeQueues.set(queueKey, operation.then(() => undefined, () => undefined));
    return operation;
  }

  private writeQueue(): Promise<void> {
    return WorkspaceLayoutStore.writeQueues.get(this.workspacePath) ?? Promise.resolve();
  }

  private persistenceState(): WorkspacePersistenceState {
    return { activeWindowId: this.activeWindowId, windows: this.windows, templates: this.templates };
  }

  private setPersistenceStatus(status: StatePersistenceStatus): void {
    const previous = this.persistence;
    this.persistence = status;
    if (!persistenceStatusChanged(previous, status)) {
      return;
    }
    // Notification listeners can enqueue work on independent browser owners.
    if (this.persistenceListeners.size) ApplicationRequests.retain("browser");
    for (const listener of this.persistenceListeners) {
      listener(this.persistenceStatus());
    }
  }
}

export function defaultLayout(): TabLayoutState {
  const paneId = `pane-${crypto.randomUUID()}`;
  return {
    root: { type: "pane", pane: { id: paneId, tabIds: [], activeTabId: undefined } },
    activePaneId: paneId
  };
}

export function listPanes(root: TabLayoutNode): TabPaneState[] {
  return listTabLayoutPanes(root);
}

function scoreWindow(window: WorkspaceWindow, tokens: string[], tabsById: Map<string, WorkspaceTab>, sessionTextByTabId: Map<string, string>) {
  const tabIds = uniqueStrings(listPanes(window.layout.root).flatMap((pane) => pane.tabIds));
  const fields: Array<{ label: string; text: string; weight: number }> = [
    { label: "name", text: window.name, weight: 10 },
    { label: "default directory", text: window.defaultCwd, weight: 5 }
  ];
  for (const tabId of tabIds) {
    const tab = tabsById.get(tabId);
    if (!tab) continue;
    fields.push({ label: `tab ${tab.title}`, text: `${tab.title} ${tab.cwd} ${tab.pluginId}`, weight: 4 });
    const sessionText = sessionTextByTabId.get(tabId);
    if (sessionText) {
      fields.push({ label: `context ${tab.title}`, text: sessionText, weight: 2 });
    }
  }
  let score = 0;
  const reasons = new Set<string>();
  for (const token of tokens) {
    for (const field of fields) {
      if (field.text.toLowerCase().includes(token)) {
        score += field.weight;
        reasons.add(field.label);
      }
    }
  }
  return { window, score, reasons: Array.from(reasons).slice(0, 4) };
}

function templateTabFromSource(source: TemplateTabSource, basePath: string): WorkspaceLayoutTemplateTab {
  const relative = relativeChildPath(basePath, source.tab.cwd);
  return {
    id: source.tab.id,
    pluginId: source.tab.pluginId,
    title: source.tab.title,
    cwd: relative === undefined ? source.tab.cwd : undefined,
    relativeCwd: relative,
    initialInput: source.initialInput
  };
}

function relativeChildPath(basePath: string, candidate: string): string | undefined {
  return relativePathWithin(basePath, candidate);
}

function remapLayoutNode(node: TabLayoutNode, tabIdMap: Map<string, string>): TabLayoutNode {
  if (node.type === "pane") {
    const tabIds = node.pane.tabIds.map((tabId) => tabIdMap.get(tabId)).filter((tabId): tabId is string => Boolean(tabId));
    return {
      type: "pane",
      pane: {
        id: `pane-${crypto.randomUUID()}`,
        tabIds,
        activeTabId: node.pane.activeTabId ? tabIdMap.get(node.pane.activeTabId) ?? tabIds[0] : tabIds[0]
      }
    };
  }
  return {
    type: "split",
    id: `split-${crypto.randomUUID()}`,
    direction: node.direction,
    sizes: node.sizes,
    children: [remapLayoutNode(node.children[0], tabIdMap), remapLayoutNode(node.children[1], tabIdMap)]
  };
}

function filterLayoutTabs(layout: TabLayoutState, known: Set<string>): TabLayoutState {
  let changed = false;
  const root = mapPanes(layout.root, (pane) => {
    const tabIds = pane.tabIds.filter((tabId) => known.has(tabId));
    if (tabIds.length !== pane.tabIds.length || (pane.activeTabId && !tabIds.includes(pane.activeTabId))) {
      changed = true;
      return { ...pane, tabIds, activeTabId: pane.activeTabId && tabIds.includes(pane.activeTabId) ? pane.activeTabId : tabIds[0] };
    }
    return pane;
  });
  if (!changed) {
    return layout;
  }
  const activePaneId = listPanes(root).some((pane) => pane.id === layout.activePaneId) ? layout.activePaneId : listPanes(root)[0]!.id;
  return { root, activePaneId };
}

function mapPanes(root: TabLayoutNode, mapper: (pane: TabPaneState) => TabPaneState): TabLayoutNode {
  if (root.type === "pane") {
    return { ...root, pane: mapper(root.pane) };
  }
  return { ...root, children: [mapPanes(root.children[0], mapper), mapPanes(root.children[1], mapper)] };
}

function readWindow(value: unknown): WorkspaceWindow | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string" || typeof value.defaultCwd !== "string" || !isUsableTabLayoutState(value.layout)) {
    return undefined;
  }
  return {
    id: value.id,
    name: value.name,
    defaultCwd: value.defaultCwd,
    layout: value.layout,
    pluginMetadata: readPluginMetadata(value.pluginMetadata),
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString(),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString()
  };
}

function mergePluginMetadata(current: PluginMetadataMap | undefined, patch: PluginMetadataPatch): PluginMetadataMap {
  const next: PluginMetadataMap = { ...(current ?? {}) };
  for (const [pluginId, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[pluginId];
      continue;
    }
    const metadata = readPluginMetadataValue(value);
    if (metadata) {
      next[pluginId] = metadata;
    }
  }
  return next;
}

function readPluginMetadata(value: unknown): PluginMetadataMap {
  if (!isRecord(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([pluginId, metadata]) => [pluginId, readPluginMetadataValue(metadata)] as const)
      .filter((entry): entry is readonly [string, Record<string, unknown>] => Boolean(entry[1]))
  );
}

function readPluginMetadataValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined;
}

function readTemplate(value: unknown): WorkspaceLayoutTemplate | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string" || typeof value.basePath !== "string" || !isUsableTabLayoutState(value.layout) || !Array.isArray(value.tabs)) {
    return undefined;
  }
  const tabs = value.tabs.map(readTemplateTab).filter((tab): tab is WorkspaceLayoutTemplateTab => Boolean(tab));
  return {
    id: value.id,
    name: value.name,
    basePath: value.basePath,
    layout: value.layout,
    tabs,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date(0).toISOString(),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString()
  };
}

function readTemplateTab(value: unknown): WorkspaceLayoutTemplateTab | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.pluginId !== "string") {
    return undefined;
  }
  const relativeCwd = readTemplateRelativeCwd(value.relativeCwd);
  return {
    id: value.id,
    pluginId: value.pluginId,
    title: typeof value.title === "string" ? value.title : undefined,
    cwd: typeof value.cwd === "string" ? value.cwd : undefined,
    relativeCwd,
    initialInput: isRecord(value.initialInput) ? value.initialInput : undefined
  };
}

function resolveTemplateRelativeCwd(projectPath: string, relativeCwd: string): string {
  const safeRelativeCwd = readTemplateRelativeCwd(relativeCwd);
  if (safeRelativeCwd === undefined) {
    throw new Error("Template tab relative cwd must stay within the project path.");
  }
  return path.join(projectPath, safeRelativeCwd);
}

function readTemplateRelativeCwd(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = path.normalize(value.trim());
  if (!normalized || normalized === ".") {
    return "";
  }
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    return undefined;
  }
  return normalized;
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  return trimmed;
}

function cleanName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function defaultWindowName(count: number): string {
  return count === 0 ? "Main" : `Window ${count + 1}`;
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

function isTabPlacementInstruction(instruction: WorkspaceLayoutInstruction): instruction is Extract<WorkspaceLayoutInstruction, { tabId: string }> {
  return instruction.type === "add_tab_to_active_pane" || instruction.type === "open_tab_in_new_pane";
}
