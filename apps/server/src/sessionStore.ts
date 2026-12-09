import crypto from "node:crypto";
import fs from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

import { PluginSessionLaunchCleanupError, PluginSessionMissingError, PluginSessionOwnershipError, pluginActionHookId } from "@cloudx/plugin-api";
import type { CloudxAppContext, CreatePluginSessionInput, HookCaller, PluginActionDefinition, PluginSession, PluginSessionLaunchOptions, PluginTabControls, TerminalBrokerAttachment, WorkspacePlugin } from "@cloudx/plugin-api";
import { AGENT_ACCOUNTS_PLUGIN_ID, AGENT_TERMINAL_PLUGIN_ID, isAgentTab, isRecord, listTabLayoutPanes, readAgentSelection, type AgentProviderId, type AgentSwitchRequest } from "@cloudx/shared";
import type { CodexNativeWork, ConfigValue, DirectoryOwnershipAvailability, DirectoryOwnershipPreview, DirectoryOwnershipReconciliation, RecoverTabRequest, TabRecovery, TerminalResumeIdentity } from "@cloudx/shared";
import type { HookId, PluginId, PluginMetadata, PluginMetadataMap, TabIndicator, TabIndicatorUpdate, VoiceAction, WorkspaceRuntimeContext, WorkspaceSnapshot, WorkspaceTab, WorkspaceTabsUpdate, WorkspaceWindow } from "@cloudx/shared";

import { PathPolicy } from "./pathPolicy.js";
import { isSameOrChildPath } from "./pathBoundary.js";
import { WorkspaceCleanupConflictError } from "./workspace/WorkspaceErrors.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { TabContextService } from "./context/TabContextService.js";
import { WORKSPACE_CONTROL_PLUGIN_ID } from "./plugins/WorkspaceControlPlugin.js";
import type { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import type { SessionStateStore } from "./workspace/SessionStateStore.js";
import type { HookRegistry } from "./hooks/HookRegistry.js";
import type { TriggerRegistry } from "./triggers/TriggerRegistry.js";
import type { AppServerClient, AppServerTransport } from "./appServer/AppServerClient.js";
import type { AgentAccountStore, ConversationContextGrant } from "./agents/AgentAccountStore.js";
import { isTerminalBrokerAttachment, sameTerminalBrokerAttachment } from "./terminal/TerminalBrokerProtocol.js";
import { LifecycleAdmissionClosedError, LifecycleDomainAdmission } from "./lifecycle/LifecycleDomainAdmission.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";

export interface SessionRuntimeContextResolver {
  runtimeContextFor(tab: WorkspaceTab, window?: WorkspaceWindow): Promise<WorkspaceRuntimeContext> | WorkspaceRuntimeContext;
  tabIndicatorFor(tab: WorkspaceTab, window?: WorkspaceWindow): Promise<TabIndicatorUpdate | undefined> | TabIndicatorUpdate | undefined;
  prepareExecution?(tab: WorkspaceTab): Promise<void> | void;
  executionEnded?(tab: WorkspaceTab, execution: { providerId: AgentProviderId; executionId: string; logicalRunId?: string; attemptId?: string }): Promise<void> | void;
}

export interface StartTabRequest {
  pluginId: PluginId;
  cwd?: string;
  title?: string;
  createDirectory?: boolean;
  initialInput?: Record<string, unknown>;
  windowId?: string;
  pluginMetadata?: PluginMetadataMap;
}

export type SessionBackgroundErrorReporter = (error: unknown, details: { operation: string; tabId: string }) => void;

export interface SessionApplicationReceiver {
  leaseId: string;
  components: string[];
  allocationId: string;
  ownerInstanceId: string;
  tabId: string;
  session: PluginSession;
}

interface SessionAllocation {
  allocationId: string;
  tabId: string;
  preparing: boolean;
  dispatched: boolean;
  successful?: true;
  localStopCompleted?: true;
  preparingAttachments: number;
  pendingCleanup: Set<Promise<unknown>>;
  domains: Array<{ domain: LifecycleDomainAdmission; ownerInstanceId: string; generation: string }>;
  lease?: { leaseId: string; components: string[] };
  session?: PluginSession;
  receiver?: SessionApplicationReceiver;
  failure?: { reason: unknown };
}

export interface SessionTerminalSubscription {
  (): void;
  readonly sessionAllocationId: string;
  readonly attachmentId: string;
  readonly resumeIdentity: TerminalResumeIdentity | null;
}

export interface SessionTerminalAttachment {
  screen: { data: string; cols: number; rows: number };
  dispose: SessionTerminalSubscription;
  sessionAllocationId: string;
  attachmentId: string;
  resumeIdentity: TerminalResumeIdentity | null;
}

interface ActionAdmission {
  active: boolean;
  signal: AbortSignal;
  appServer?: AppServerContext;
}

/** One original SessionStore child. Local admission is not a native writer receipt. */
export class AppServerContext {
  private transport?: AppServerTransport;
  private reservation?: symbol;
  private creation?: Promise<void>;
  private created?: () => void;
  private disposal?: Promise<void>;
  private accepting = true;
  private clientReserved = false;
  private client?: AppServerClient;
  private releaseContextGrant?: () => void;
  private readonly contextAbort = new AbortController();
  private contextAccess?: {
    accounts: AgentAccountStore;
    grant: ConversationContextGrant;
    onAbort: () => void;
  };
  readonly signal: AbortSignal;

  constructor(
    private readonly sessions: SessionStore,
    signal: AbortSignal,
    private readonly completion: () => Promise<unknown>,
  ) {
    this.signal = AbortSignal.any([signal, this.contextAbort.signal]);
  }

  assertActive(): void {
    if (!this.accepting)
      throw new Error("App-server child admission has ended.");
    this.sessions.assertAppServerContext(this);
    this.signal.throwIfAborted();
    if (this.contextAccess)
      this.contextAccess.accounts.assertConversationContextGrant(
        this.contextAccess.grant,
        this,
      );
  }

  ownConversationContextGrant(release: () => void): void {
    this.assertActive();
    if (
      this.releaseContextGrant ||
      this.clientReserved ||
      this.reservation ||
      this.transport
    )
      throw new Error(
        "An AppServer child owns one original conversation context grant before effects.",
      );
    this.releaseContextGrant = release;
  }

  bindConversationContext(
    accounts: AgentAccountStore,
    grant: ConversationContextGrant,
  ): void {
    this.assertActive();
    if (
      this.contextAccess ||
      this.clientReserved ||
      this.reservation ||
      this.transport
    )
      throw new Error(
        "Conversation context permission must bind before original child effects.",
      );
    accounts.assertConversationContextGrant(grant, this);
    const onAbort = () => this.closeConversationContext(grant.signal.reason);
    this.contextAccess = { accounts, grant, onAbort };
    grant.signal.addEventListener("abort", onAbort, { once: true });
    this.assertActive();
  }

  assertConversationContextOwnership(): void {
    this.sessions.assertAppServerContextOwnership(this);
  }

  closeConversationContext(reason: unknown): void {
    this.contextAbort.abort(reason);
  }

  assertExternalConversationContextControl(): void {
    this.sessions.assertExternalAppServerContextControl(this);
  }

  async joinConversationContext(): Promise<void> {
    this.assertExternalConversationContextControl();
    const [cleanup, work] = await Promise.allSettled([
      this.dispose(),
      this.completion(),
    ]);
    if (
      work.status === "rejected" &&
      (!this.signal.aborted || work.reason !== this.signal.reason)
    ) {
      const expectedCancellation =
        this.signal.aborted &&
        work.reason instanceof PluginSessionLaunchCleanupError &&
        work.reason.launchError === this.signal.reason &&
        cleanup.status === "rejected" &&
        work.reason.cleanupErrors.includes(cleanup.reason);
      if (!expectedCancellation) throw work.reason;
    }
    if (cleanup.status === "rejected") throw cleanup.reason;
  }

  finishConversationContext(): void {
    this.sessions.assertAppServerContextOwnership(this);
    this.releaseContextGrant?.();
    this.releaseContextGrant = undefined;
    if (this.contextAccess) {
      const { grant, onAbort } = this.contextAccess;
      grant.signal.removeEventListener("abort", onAbort);
    }
  }

  assertRequest(method: unknown, params: unknown): void {
    this.assertActive();
    if (!this.contextAccess) return;
    const { query } = this.contextAccess.grant;
    const allowed =
      method === "initialize"
        ? JSON.stringify(params) ===
          JSON.stringify({
            clientInfo: { name: "cloudx", title: "Cloudx", version: "0.1.0" },
            capabilities: {},
          })
        : method === "initialized"
          ? isRecord(params) && Object.keys(params).length === 0
          : method === "thread/list" &&
            isRecord(params) &&
            Object.keys(params).length === 4 &&
            params.limit === query.limit &&
            Array.isArray(params.cwd) &&
            params.cwd.length === 1 &&
            params.cwd[0] === query.cwd &&
            params.sortKey === "updated_at" &&
            params.sortDirection === "desc";
    if (!allowed)
      throw new Error(
        "Conversation context permission allows only its exact recent-conversation query and initialization protocol.",
      );
  }

  reserveClient(): void {
    this.assertActive();
    if (this.clientReserved)
      throw new Error("An AppServer child owns one original client.");
    this.clientReserved = true;
  }

  ownClient(client: AppServerClient): void {
    this.sessions.assertAppServerContextOwnership(this);
    if (!this.clientReserved || this.client)
      throw new Error(
        "App-server client must match its original child reservation.",
      );
    client.assertOwnedBy(this);
    this.client = client;
  }

  reserveTransport(): symbol {
    this.assertActive();
    if (this.reservation || this.transport)
      throw new Error("An AppServer child owns one original transport.");
    this.reservation = Symbol("AppServer transport");
    this.creation = new Promise((resolve) => {
      this.created = resolve;
    });
    return this.reservation;
  }

  ownTransport(transport: AppServerTransport, reservation?: symbol): void {
    this.sessions.assertAppServerContextOwnership(this);
    if (this.transport === transport) return;
    if (this.transport || this.reservation !== reservation)
      throw new Error(
        "AppServer transport must match its original child reservation.",
      );
    this.transport = transport;
    this.created?.();
  }

  cancelTransportReservation(reservation: symbol): void {
    if (!this.transport && this.reservation === reservation) this.created?.();
  }

  dispose(): Promise<void> {
    this.accepting = false;
    this.disposal ??= (async () => {
      await this.creation;
      let failure: { error: unknown } | undefined;
      try {
        this.client?.close();
      } catch (error) {
        failure = { error };
      }
      try {
        if (this.transport?.dispose) await this.transport.dispose();
        else if (!this.client) this.transport?.close();
      } catch (error) {
        if (failure)
          throw new PluginSessionLaunchCleanupError(
            failure.error,
            error,
            "App-server close and original cleanup failed.",
          );
        throw error;
      }
      if (failure) throw failure.error;
    })();
    return this.disposal;
  }
}

const reportSessionBackgroundError: SessionBackgroundErrorReporter = (error, details) => {
  console.error(`Session ${details.tabId} failed to ${details.operation}.`, error);
};

export class SessionStore {
  private static readonly appServerContext = new AsyncLocalStorage<AppServerContext>();
  private readonly tabs = new Map<string, WorkspaceTab>();
  private readonly deletingDirectories = new Set<string>();
  private readonly startingDirectories = new Map<string, number>();
  private readonly sessions = new Map<string, PluginSession>();
  private readonly sessionAllocations = new Map<string, SessionAllocation>();
  private readonly sessionIdentities = new WeakMap<PluginSession, string>();
  private readonly sessionTerminals = new WeakMap<PluginSession, TerminalBrokerAttachment | null>();
  private readonly terminalAttachments = new Map<string, { tabId: string; session: PluginSession; terminal: TerminalBrokerAttachment | null }>();
  private readonly observationInstanceId = crypto.randomUUID();
  private observationRevision = 0;
  private preparingTerminalAttachments = 0;
  private terminalAttachmentFailure?: { error: unknown };
  private readonly launchOptions = new Map<string, PluginSessionLaunchOptions & { preparingLogin?: true }>();
  private readonly unpublishedTabIds = new Set<string>();
  private readonly preparedTabFailures = new Map<string, Error>();
  private readonly sessionDisposers = new Map<string, Array<() => void>>();
  private readonly tabsListeners = new Set<(update: WorkspaceTabsUpdate) => unknown>();
  private readonly tabRemovalListeners = new Set<(tab: WorkspaceTab) => void | Promise<void>>();
  private activeTabId: string | undefined;
  private hooks: HookRegistry | undefined;
  private triggers: TriggerRegistry | undefined;
  private readonly producerActions = new Set<Promise<unknown>>();
  private readonly triggerEmissions = new Set<Promise<unknown>>();
  private readonly contextWrites = new Set<Promise<void>>();
  private readonly tabClosures = new Map<string, Promise<void>>();
  private readonly tabOwnershipActions = new Map<string, Promise<unknown>>();
  private readonly tabRecoveries = new Map<string, Promise<WorkspaceTab>>();
  private readonly tabRecoveryRequests = new Map<string, RecoverTabRequest>();
  private readonly codexConversationAdmissions = new Map<string, number>();
  private readonly retiringCodexConversations = new Set<string>();
  private readonly tabRuntimeContextActions = new Map<string, Promise<unknown>>();
  private readonly restartingNativeTabs = new Set<string>();
  // Tabs whose agent is being switched. Their input and actions are refused
  // so no new turn starts while the switch is prepared.
  private readonly switchingTabs = new Set<string>();
  private readonly actionAdmission = new AsyncLocalStorage<ActionAdmission>();
  private readonly shutdownController = new AbortController();
  private disposed = false;
  private disposePromise: Promise<void> | undefined;
  private readonly initialInputs = new Map<string, Record<string, unknown> | undefined>();
  private readonly siblingOpenings = new Map<string, Promise<void>>();
  private restoring = false;
  private preservingSessions = false;
  private lifecycleAdmission?: LifecycleDomainAdmission;
  private workspaceAdmission?: LifecycleDomainAdmission;
  private sessionWorkStarted = false;
  private applicationRequests?: ApplicationRequests;

  constructor(
    private readonly plugins: PluginRegistry,
    private readonly pathPolicy: PathPolicy,
    private readonly contextService: TabContextService,
    private readonly configProvider: { getPluginConfig(pluginId: string): Record<string, ConfigValue> } = { getPluginConfig: () => ({}) },
    private readonly workspace?: WorkspaceLayoutStore,
    private readonly runtimeContextResolver?: SessionRuntimeContextResolver,
    private readonly backgroundErrorReporter: SessionBackgroundErrorReporter = reportSessionBackgroundError,
    private readonly savedSessions?: SessionStateStore
  ) {}

  setLifecycleAdmission(admission: LifecycleDomainAdmission, workspaceAdmission?: LifecycleDomainAdmission): void {
    if (this.lifecycleAdmission || this.sessionWorkStarted || this.disposed)
      throw new Error("Session lifecycle admission must be bound once before session work starts.");
    if (admission.snapshot().domainId !== "sessions")
      throw new Error("Session lifecycle admission requires the sessions domain.");
    if (this.workspace && !workspaceAdmission)
      throw new Error("Session lifecycle admission requires its workspace dependency.");
    if (workspaceAdmission) {
      const own = admission.snapshot(), workspace = workspaceAdmission.snapshot();
      if (workspace.domainId !== "workspace" || own.ownerInstanceId !== workspace.ownerInstanceId || own.generation !== workspace.generation)
        throw new Error("Session workspace admission must belong to the same lifecycle owner.");
    }
    this.lifecycleAdmission = admission;
    this.workspaceAdmission = workspaceAdmission;
  }

  setApplicationRequests(requests: ApplicationRequests): void {
    if (this.applicationRequests || !this.lifecycleAdmission || this.sessionWorkStarted || this.disposed)
      throw new Error("Original application requests must bind once after lifecycle admission and before session work.");
    requests.bindSessions(this, [this.lifecycleAdmission, ...(this.workspaceAdmission ? [this.workspaceAdmission] : [])]);
    this.applicationRequests = requests;
  }

  applicationOwnerId(): string { return this.observationInstanceId; }

  assertCurrentApplicationSession(session: PluginSession): void {
    if (this.disposed && !this.actionAdmission.getStore()?.active)
      throw new Error("Session store is disposed.");
    const allocation = this.currentSessionAllocation(session.tab.id);
    if (!allocation || allocation.session !== session || allocation.preparing || !allocation.dispatched)
      throw new Error("The original current session allocation changed.");
    for (const { domain, ownerInstanceId, generation } of allocation.domains) {
      const current = domain.snapshot();
      if (current.ownerInstanceId !== ownerInstanceId || current.generation !== generation ||
        domain !== this.lifecycleAdmission && domain !== this.workspaceAdmission)
        throw new Error("The original session lifecycle owner changed.");
    }
  }

  applicationReceiver(session: PluginSession): SessionApplicationReceiver | undefined {
    const allocationId = this.sessionIdentities.get(session);
    const allocation = allocationId ? this.sessionAllocations.get(allocationId) : undefined;
    if (!allocation?.receiver || allocation.failure || this.sessions.get(allocation.tabId) !== session) return undefined;
    this.assertApplicationReceiver(allocation.receiver);
    return allocation.receiver;
  }

  async prepareApplicationReceiver(session: PluginSession): Promise<SessionApplicationReceiver | undefined> {
    const allocationId = this.sessionIdentities.get(session);
    const allocation = allocationId ? this.sessionAllocations.get(allocationId) : undefined;
    if (this.disposed || !allocation || allocation.session !== session || this.sessions.get(allocation.tabId) !== session)
      throw new Error("Application custody requires the original current session allocation.");
    const lease = await this.applicationRequests?.reserveSession(this, allocation.tabId, allocation.allocationId);
    if (lease) allocation.lease = this.frozenSessionLease(lease, allocation.lease);
    this.bindApplicationReceiver(allocation);
    return this.applicationReceiver(session);
  }

  assertApplicationReceiver(receiver: SessionApplicationReceiver): void {
    this.assertCurrentApplicationSession(receiver.session);
    const allocation = this.sessionAllocations.get(receiver.allocationId);
    const lease = allocation?.lease;
    if (!allocation || allocation.preparing || !allocation.dispatched || allocation.receiver !== receiver ||
      allocation.failure || receiver.ownerInstanceId !== this.observationInstanceId || allocation.tabId !== receiver.tabId ||
      allocation.session !== receiver.session || this.sessions.get(receiver.tabId) !== receiver.session ||
      this.sessionIdentities.get(receiver.session) !== receiver.allocationId || !lease || lease.leaseId !== receiver.leaseId ||
      lease.components.length !== receiver.components.length || lease.components.some((root, index) => root !== receiver.components[index]))
      throw new Error("The original current session receiver changed.");
  }

  assertUnstartedApplicationReceiver(allocationId: string): void {
    const allocation = this.sessionAllocations.get(allocationId);
    if (!allocation || allocation.preparing || allocation.dispatched || allocation.session || allocation.failure)
      throw new Error("Only the original never-dispatched allocation can cancel its reservation after cleanup.");
  }

  private runApplication<T>(method: string, args: unknown[]): Promise<T> {
    if (!this.applicationRequests) return Promise.reject(new Error("The original SessionStore application owner is not bound."));
    return this.applicationRequests.runSession<T>(this, method, args);
  }

  private async reserveSessionAllocation(tabId: string): Promise<SessionAllocation> {
    if (this.sessionAllocations.size >= 512) throw new Error("Original session allocations reached their bounded admission limit.");
    const allocation: SessionAllocation = {
      allocationId: crypto.randomUUID(), tabId, preparing: true, dispatched: false, preparingAttachments: 0,
      pendingCleanup: new Set(),
      domains: [this.lifecycleAdmission, this.workspaceAdmission].filter((domain): domain is LifecycleDomainAdmission => Boolean(domain))
        .map(domain => ({ domain, ownerInstanceId: domain.snapshot().ownerInstanceId, generation: domain.snapshot().generation })),
    };
    this.sessionAllocations.set(allocation.allocationId, allocation);
    try {
      const lease = await this.applicationRequests?.reserveSession(this, tabId, allocation.allocationId);
      if (lease) allocation.lease = this.frozenSessionLease(lease);
      return allocation;
    } catch (error) {
      allocation.preparing = false;
      try { await this.cancelUnstartedAllocation(allocation); }
      catch (cleanupError) {
        allocation.failure ??= { reason: cleanupError };
        throw new AggregateError([error, cleanupError], "Session reservation failed and its original cancellation is unresolved.");
      }
      throw error;
    }
  }

  private async cancelUnstartedAllocation(allocation: SessionAllocation): Promise<void> {
    this.assertUnstartedApplicationReceiver(allocation.allocationId);
    await this.applicationRequests?.cancelUnstartedSession(this, allocation.allocationId);
    this.sessionAllocations.delete(allocation.allocationId);
  }

  private async withSessionAllocation<T>(tabId: string, operation: (allocation: SessionAllocation) => Promise<T>): Promise<T> {
    const allocation = await this.reserveSessionAllocation(tabId);
    let failure: { reason: unknown } | undefined;
    try {
      const result = await operation(allocation);
      allocation.successful = true;
      return result;
    }
    catch (reason) {
      failure = { reason };
      if (allocation.dispatched) allocation.failure ??= { reason };
      throw reason;
    }
    finally {
      allocation.preparing = false;
      if (!allocation.dispatched && !allocation.failure) {
        try { await this.cancelUnstartedAllocation(allocation); }
        catch (cleanupError) {
          allocation.failure ??= { reason: cleanupError };
          if (failure) throw new AggregateError([failure.reason, cleanupError], "Session preparation failed and original reservation cleanup is incomplete.");
          throw cleanupError;
        }
      }
    }
  }

  private async dispatchSession(allocation: SessionAllocation, factory: () => PluginSession | Promise<PluginSession>): Promise<PluginSession> {
    allocation.dispatched = true;
    const session = await factory();
    if (this.sessionIdentities.has(session)) throw new Error("A new session allocation returned an already-owned session.");
    allocation.session = session;
    allocation.preparing = false;
    this.sessionIdentities.set(session, allocation.allocationId);
    this.bindApplicationReceiver(allocation);
    return session;
  }

  private bindApplicationReceiver(allocation: SessionAllocation): void {
    if (!allocation.lease || !allocation.session || allocation.receiver) return;
    const receiver: SessionApplicationReceiver = {
      leaseId: allocation.lease.leaseId,
      get components() { return allocation.lease!.components; },
      allocationId: allocation.allocationId, ownerInstanceId: this.observationInstanceId,
      tabId: allocation.tabId, session: allocation.session,
    };
    allocation.receiver = Object.freeze(receiver);
  }

  private frozenSessionLease(lease: { leaseId: string; components: string[] }, current?: { leaseId: string; components: string[] }): { leaseId: string; components: string[] } {
    if (current && current.leaseId !== lease.leaseId) throw new Error("Original session dependency allocation changed.");
    const components = [...new Set([...(current?.components ?? []), ...lease.components])].sort();
    if (components.length > 256) throw new Error("Original session dependency budget is exhausted.");
    Object.freeze(components);
    return Object.freeze({ leaseId: lease.leaseId, components });
  }

  private currentSessionAllocation(tabId: string): SessionAllocation | undefined {
    const session = this.sessions.get(tabId), allocationId = session && this.sessionIdentities.get(session);
    return allocationId ? this.sessionAllocations.get(allocationId) : undefined;
  }

  private async completeOrdinarySessionStop(allocation: SessionAllocation | undefined, stopped: boolean, cleanup: Promise<unknown>[]): Promise<void> {
    if (!stopped || !allocation?.successful || allocation.preparing || allocation.failure ||
      allocation.domains.length || allocation.lease || this.applicationRequests) return;
    try {
      for (const work of cleanup) this.retainOrdinarySessionCleanup(allocation, work);
      await this.savedSessions?.flush();
      await this.contextService.flush();
      if (allocation.failure) return;
      allocation.localStopCompleted = true;
      this.retireOrdinarySessionAllocation(allocation);
    } catch (reason) {
      allocation.failure ??= { reason };
      throw reason;
    }
  }

  private retainOrdinarySessionCleanup(allocation: SessionAllocation, work: Promise<unknown>): void {
    if (allocation.pendingCleanup.has(work)) return;
    allocation.pendingCleanup.add(work);
    void work.then(() => {
      allocation.pendingCleanup.delete(work);
      this.retireOrdinarySessionAllocation(allocation);
    }, reason => {
      allocation.pendingCleanup.delete(work);
      allocation.failure ??= { reason };
    });
  }

  private retireOrdinarySessionAllocation(allocation: SessionAllocation): void {
    if (!allocation.successful || !allocation.localStopCompleted || !allocation.session || allocation.preparing ||
      allocation.preparingAttachments || allocation.pendingCleanup.size || allocation.failure || allocation.domains.length || allocation.lease || allocation.receiver ||
      this.applicationRequests || this.sessions.get(allocation.tabId) === allocation.session ||
      this.sessionAllocations.get(allocation.allocationId) !== allocation) return;
    for (const attachment of this.terminalAttachments.values()) {
      if (attachment.session === allocation.session) return;
    }
    this.sessionAllocations.delete(allocation.allocationId);
  }

  withAppServerContext<T>(
    signal: AbortSignal | undefined,
    operation: (owner: AppServerContext) => Promise<T>,
  ): Promise<T> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("withAppServerContext", [signal, operation]);
    let completion!: Promise<T>;
    completion = this.admitAction(signal, async (admittedSignal) => {
      const admission = this.actionAdmission.getStore()!;
      const owner = new AppServerContext(
        this,
        admittedSignal,
        () => completion,
      );
      admission.appServer = owner;
      // Register this child in producerActions before any factory or native effect.
      await Promise.resolve();
      return SessionStore.appServerContext.run(owner, async () => {
        owner.assertActive();
        let failure: { error: unknown } | undefined;
        try {
          return await operation(owner);
        } catch (error) {
          failure = { error };
          throw error;
        } finally {
          try {
            await owner.dispose();
            owner.finishConversationContext();
          } catch (cleanupError) {
            if (!failure || failure.error === cleanupError) throw cleanupError;
            if (
              failure.error instanceof PluginSessionLaunchCleanupError &&
              failure.error.cleanupErrors.includes(cleanupError)
            )
              throw failure.error;
            throw new PluginSessionLaunchCleanupError(
              failure.error,
              cleanupError,
              "App-server work failed and original cleanup is unresolved.",
            );
          }
        }
      });
    });
    return completion;
  }

  assertExternalAppServerContextControl(owner: AppServerContext): void {
    if (SessionStore.appServerContext.getStore() === owner)
      throw new Error(
        "Conversation context permission control must run outside its original child.",
      );
  }

  async conversationContextDirectory(activeTabId?: string): Promise<string> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("conversationContextDirectory", [activeTabId]);
    this.assertProducerAdmission();
    const cwd = activeTabId
      ? this.getTab(activeTabId).cwd
      : this.pathPolicy.defaultDirectoryExpression();
    return this.pathPolicy.resolve(
      await fs.realpath(await this.pathPolicy.ensureDirectory(cwd, false)),
    );
  }

  assertAppServerContextOwnership(owner: AppServerContext): void {
    const admission = this.actionAdmission.getStore();
    if (
      !admission?.active ||
      admission.appServer !== owner ||
      SessionStore.appServerContext.getStore() !== owner
    )
      throw new Error(
        "App-server work requires its original active SessionStore child.",
      );
  }

  assertAppServerContext(owner: AppServerContext): void {
    this.assertAppServerContextOwnership(owner);
    owner.signal.throwIfAborted();
    this.lifecycleAdmission?.assertOpen();
    this.workspaceAdmission?.assertOpen();
  }

  assertAppServerDomains(domains: readonly LifecycleDomainAdmission[]): void {
    const expected = [this.lifecycleAdmission, this.workspaceAdmission].filter(
      Boolean,
    );
    if (
      domains.length !== expected.length ||
      domains.some((domain) => !expected.includes(domain))
    )
      throw new Error(
        "App-server context requires this SessionStore's exact lifecycle domains.",
      );
  }

  restore(afterSetup?: Promise<unknown>): Promise<void> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("restore", [afterSetup]);
    return this.admitAction(undefined, () => this.restoreNow(afterSetup));
  }

  private async restoreNow(afterSetup?: Promise<unknown>): Promise<void> {
    if (this.tabs.size > 0) return;
    const saved = await this.savedSessions?.read();
    if (!saved) return;
    await afterSetup;
    this.restoring = true;
    try {
      for (const { tab, initialInput } of saved.sessions) {
        this.tabs.set(tab.id, { ...tab, status: "starting" });
        this.initialInputs.set(tab.id, initialInput);
      }
      this.activeTabId = saved.activeTabId;
      for (const { tab } of saved.sessions) {
        try {
          const retirement = this.plugins.get(tab.pluginId).retirementMessage;
          if (retirement) {
            this.updateTab(tab.id, { status: "stopped", statusMessage: retirement, recovery: { state: "retired", message: retirement }, indicator: indicatorForStatus("stopped", retirement) });
            continue;
          }
          this.bindSession(tab.id, await this.restoreTabSession(tab));
        } catch (error) {
          await this.recordRestoreFailure(tab, error);
        }
      }
    } finally {
      this.restoring = false;
    }
    this.emitTabsChange();
    await this.savedSessions?.flush();
  }

  private async sessionInput(tab: WorkspaceTab, allocation = this.currentSessionAllocation(tab.id)): Promise<CreatePluginSessionInput> {
    const plugin = this.plugins.get(tab.pluginId);
    const cwd = await this.pathPolicy.ensureDirectory(tab.cwd, false);
    const window = this.workspace?.findWindowForTab(tab.id);
    return {
      tab: this.getTab(tab.id), cwd, workspaceId: window?.id, initialInput: this.initialInputs.get(tab.id),
      signal: this.actionAdmission.getStore()?.signal,
      runtimeContext: await this.runtimeContextResolver?.runtimeContextFor(tab, window),
      app: this.createAppContext(plugin.id, tab.id, allocation), controls: this.createControls(tab.id, allocation),
      config: this.configProvider.getPluginConfig(plugin.id),
      getConfig: () => this.configProvider.getPluginConfig(plugin.id)
    };
  }

  private async restoreTabSession(tab: WorkspaceTab): Promise<PluginSession> {
    return this.withSessionAllocation(tab.id, allocation => this.restoreAllocatedTabSession(tab, allocation));
  }

  private async restoreAllocatedTabSession(tab: WorkspaceTab, allocation: SessionAllocation): Promise<PluginSession> {
    const plugin = this.plugins.get(tab.pluginId);
    const input = await this.sessionInput(tab, allocation);
    this.assertCodexConversationAvailable(plugin.id, input.initialInput);
    if (plugin.panelKind === "terminal" && !plugin.restoreSession) {
      throw new Error(`${plugin.displayName} does not support reconnecting an existing session.`);
    }
    const session = await this.dispatchSession(allocation, () => plugin.restoreSession ? plugin.restoreSession(input) : plugin.createSession(input));
    if (plugin.panelKind === "terminal" && session.hasExited?.() && !session.terminateOnShutdown) {
      try { await session.terminate?.(); }
      finally { session.detach?.(); }
      throw new PluginSessionMissingError("The previous terminal process ended.");
    }
    return session;
  }

  private async recordRestoreFailure(tab: WorkspaceTab, error: unknown, expectedSession?: PluginSession): Promise<void> {
    const message = `Could not restore tab: ${error instanceof Error ? error.message : String(error)}`;
    const plugin = this.plugins.values().find(plugin => plugin.id === tab.pluginId);
    let recovery: TabRecovery | undefined;
    if (plugin?.panelKind === "terminal") {
      recovery = { state: "unavailable", message: `${message} Reconnect to retry terminal ownership verification. Resolve any storage error shown in the terminal before retrying close or recovery.` };
      if (error instanceof PluginSessionMissingError) {
        recovery = { state: "missing", message: plugin.id === "standard-terminal"
          ? "The previous terminal process ended. Open a new shell in the saved directory to continue."
          : "The previous terminal process ended." };
        try {
          if (plugin.describeRecovery) Object.assign(recovery, await plugin.describeRecovery(await this.sessionInput(tab)));
        } catch (descriptionError) {
          recovery.message = descriptionError instanceof Error ? descriptionError.message : String(descriptionError);
          recovery.canResume = false;
        }
      }
    }
    if (expectedSession && this.sessions.get(tab.id) !== expectedSession) return;
    this.updateTab(tab.id, { status: "failed", statusMessage: message, recovery, indicator: indicatorForStatus("failed", message) });
  }

  recoverTab(tabId: string, request: RecoverTabRequest): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("recoverTab", [tabId, request]);
    try { this.assertProducerAdmission(); }
    catch (error) { return Promise.reject(error); }
    if (this.disposed) return Promise.reject(new Error("Session store is disposed."));
    if (this.tabClosures.has(tabId)) return Promise.reject(new Error("The tab is closing."));
    if (this.tabOwnershipActions.has(tabId)) return Promise.reject(new Error("Directory ownership recovery is in progress."));
    const pending = this.tabRecoveries.get(tabId);
    if (pending) {
      const current = this.tabRecoveryRequests.get(tabId);
      if (request.action === "restart-native" || current?.action === "restart-native") {
        if (current?.action !== request.action || current.executionId !== request.executionId || current.sessionId !== request.sessionId)
          return Promise.reject(new Error("A different recovery is in progress for this tab. Wait and inspect its current native state."));
      }
      return pending;
    }
    let releaseConversation: () => void;
    try {
      const tab = this.getTab(tabId);
      releaseConversation = this.reserveCodexConversation(tab.pluginId, this.initialInputs.get(tabId), request.sessionId ?? tab.recovery?.conversationId);
    } catch (error) { return Promise.reject(error); }
    if (request.action === "restart-native") this.restartingNativeTabs.add(tabId);
    this.tabRecoveryRequests.set(tabId, { ...request });
    const recovering = this.admitAction(undefined, () => request.action === "restart-native"
      ? this.serializeRuntimeContext(tabId, () => this.recoverTabNow(tabId, request))
      : this.recoverTabNow(tabId, request));
    this.tabRecoveries.set(tabId, recovering);
    const finished = () => {
      releaseConversation();
      this.tabRecoveries.delete(tabId);
      this.tabRecoveryRequests.delete(tabId);
      this.restartingNativeTabs.delete(tabId);
    };
    void recovering.then(finished, finished);
    return recovering;
  }

  private async recoverTabNow(tabId: string, request: RecoverTabRequest): Promise<WorkspaceTab> {
    const tab = this.getTab(tabId);
    const plugin = this.plugins.get(tab.pluginId);
    if (tab.ownerPluginId || plugin.panelKind !== "terminal") throw new Error("This tab does not support terminal recovery.");
    if (request.action === "restart-native") return this.withSessionAllocation(tabId, allocation => this.restartNativeWork(tab, plugin, request, allocation));
    const recoveringConversation = request.action === "resume-conversation" || request.action === "select-conversation";
    if (request.action === "new-shell" && plugin.id !== "standard-terminal" || recoveringConversation && plugin.id !== AGENT_TERMINAL_PLUGIN_ID) {
      throw new Error("The recovery action does not match this terminal.");
    }
    if (recoveringConversation && !plugin.recoverSession) throw new Error("Conversation recovery is unavailable.");
    const previous = this.sessions.get(tabId);
    if (previous?.terminateOnShutdown) {
      const original = await plugin.restoreSession?.(await this.sessionInput(tab));
      if (original !== previous) throw new PluginSessionOwnershipError("Login recovery requires its exact original session allocation.");
      this.disposeSessionListeners(tabId);
      this.bindSession(tabId, original);
      return this.getTab(tabId);
    }
    if (previous && !previous.hasExited?.() && !tab.recovery && tab.status === "running") return tab;
    const restoreInput = previous?.restoreInput?.();
    if (restoreInput) this.initialInputs.set(tabId, restoreInput);
    this.disposeSessionListeners(tabId);
    previous?.detach?.();
    this.sessions.delete(tabId);
    this.updateTab(tabId, { status: "starting", statusMessage: "Checking the terminal broker." });
    let attached: PluginSession | undefined;
    try {
      attached = await this.restoreTabSession(tab);
    } catch (error) {
      await this.recordRestoreFailure(tab, error);
      if (!(error instanceof PluginSessionMissingError) || request.action === "reconnect") {
        await this.savedSessions?.flush();
        return this.getTab(tabId);
      }
    }
    if (attached) {
      this.bindSession(tabId, attached);
      await this.savedSessions?.flush();
      return this.getTab(tabId);
    }
    try {
      await this.withSessionAllocation(tabId, async allocation => {
        this.updateTab(tabId, { status: "starting", statusMessage: "Recovering terminal." });
        const input = await this.sessionInput(this.getTab(tabId), allocation);
        const sessionId = request.sessionId ?? this.getTab(tabId).recovery?.conversationId;
        if (request.action === "resume-conversation") {
          if (!sessionId) throw new Error("Select an exact Codex conversation ID to resume.");
          input.initialInput = { ...input.initialInput, resume: { mode: "session", sessionId } };
        }
        if (request.action === "select-conversation") input.initialInput = { ...input.initialInput, resume: { mode: "picker", all: request.all ?? false, includeNonInteractive: request.includeNonInteractive ?? false } };
        const session = await this.dispatchSession(allocation, () => request.action === "new-shell" ? plugin.createSession(input) : plugin.recoverSession!(input));
        this.bindSession(tabId, session);
      });
    } catch (error) {
      // Spawn may have reached the broker before its acknowledgement was lost.
      // A later recovery must check the broker again before creating a process.
      const message = error instanceof Error ? error.message : String(error);
      this.updateTab(tabId, { status: "failed", statusMessage: message, recovery: { state: "unavailable", ...this.getTab(tabId).recovery, message }, indicator: indicatorForStatus("failed", message) });
      await this.savedSessions?.flush();
      throw error;
    }
    await this.savedSessions?.flush();
    return this.getTab(tabId);
  }

  private nativeWorkForRecovery(tabId: string, session: PluginSession | undefined, request: RecoverTabRequest): CodexNativeWork {
    if (!request.executionId || !request.sessionId) throw new Error("Native recovery requires an exact execution and conversation ID.");
    if (!session || session.hasExited?.() !== false) throw new Error("Reconnect the live Codex client before restarting native work.");
    const work = session.nativeWork?.();
    if (!work || work.tabId !== tabId || work.executionId !== request.executionId || work.threadId !== request.sessionId)
      throw new Error("The selected native execution or conversation changed. Refresh its state before recovery.");
    if (work.turnStatus === "running" || !(work.turnStatus === "failed" || work.goalStatus === "blocked"))
      throw new Error("Native recovery requires a stopped failed turn or blocked goal.");
    return work;
  }

  private async restartNativeWork(tab: WorkspaceTab, plugin: WorkspacePlugin, request: RecoverTabRequest, allocation: SessionAllocation): Promise<WorkspaceTab> {
    if (plugin.id !== AGENT_TERMINAL_PLUGIN_ID || !plugin.prepareNativeRecovery || !plugin.recoverSession)
      throw new Error("This tab does not support native Codex recovery.");
    const previous = this.sessions.get(tab.id);
    const before = structuredClone(this.nativeWorkForRecovery(tab.id, previous, request));
    if (!previous?.terminate) throw new Error("Native recovery requires confirmed process termination.");
    const input = await this.sessionInput(tab, allocation);
    input.initialInput = previous.restoreInput?.() ?? input.initialInput;
    const prepared = await plugin.prepareNativeRecovery(input, request);
    if (this.sessions.get(tab.id) !== previous)
      throw new Error("The native client changed while recovery was prepared. Refresh its state before recovery.");
    const work = this.nativeWorkForRecovery(tab.id, previous, request);
    if (work.turnId !== before.turnId || work.turnStatus !== before.turnStatus || work.goalStatus !== before.goalStatus)
      throw new Error("The native work changed while recovery was prepared. Refresh its state before recovery.");
    const releaseConversation = this.reserveCodexConversation(plugin.id, prepared.initialInput);
    try {
      await previous.terminate();
      if (previous.hasExited?.() !== true) throw new Error("The native client did not confirm process termination.");
      await this.notifyExecutionEnded(tab);
      this.disposeSessionListeners(tab.id);
      previous.detach?.();
      this.sessions.delete(tab.id);
      this.initialInputs.set(tab.id, structuredClone(prepared.initialInput));
      this.updateTab(tab.id, { status: "starting", statusMessage: "Restarting the selected Codex client.", recovery: undefined });
      this.bindSession(tab.id, await this.dispatchSession(allocation, () => plugin.recoverSession!(prepared)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.updateTab(tab.id, {
        nativeWork: { ...work, recoveryStatus: "failed", updatedAt: new Date().toISOString() },
        ...(this.sessions.has(tab.id) ? {} : {
          status: "failed" as const, statusMessage: message,
          recovery: { state: "unavailable" as const, message, conversationId: request.sessionId, canResume: true },
          indicator: indicatorForStatus("failed", message)
        })
      });
      await this.savedSessions?.flush();
      throw error;
    } finally { releaseConversation(); }
    await this.savedSessions?.flush();
    return this.getTab(tab.id);
  }

  // Relaunches an agent tab on another provider or account. The current run
  // must be idle or ended; the plugin decides how context carries over.
  switchAgent(tabId: string, request: AgentSwitchRequest): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("switchAgent", [tabId, request]);
    try { this.assertProducerAdmission(); }
    catch (error) { return Promise.reject(error); }
    if (this.disposed) return Promise.reject(new Error("Session store is disposed."));
    if (this.tabClosures.has(tabId)) return Promise.reject(new Error("The tab is closing."));
    if (this.tabOwnershipActions.has(tabId) || this.tabRecoveries.has(tabId))
      return Promise.reject(new Error("Wait for this tab's current operation before switching."));
    this.switchingTabs.add(tabId);
    const switching = this.admitAction(undefined, () => this.switchAgentNow(tabId, request));
    this.tabRecoveries.set(tabId, switching);
    const finished = () => { this.tabRecoveries.delete(tabId); this.switchingTabs.delete(tabId); };
    void switching.then(finished, finished);
    return switching;
  }

  private async switchAgentNow(tabId: string, request: AgentSwitchRequest): Promise<WorkspaceTab> {
    return this.withSessionAllocation(tabId, allocation => this.switchAllocatedAgent(tabId, request, allocation));
  }

  private async switchAllocatedAgent(tabId: string, request: AgentSwitchRequest, allocation: SessionAllocation): Promise<WorkspaceTab> {
    const tab = this.getTab(tabId);
    const plugin = this.plugins.get(tab.pluginId);
    if (!isAgentTab(tab) || !plugin.prepareAgentSwitch) throw new Error("Only agent terminal tabs can switch provider or account.");
    if (tab.ownerPluginId) throw new Error("This run is managed by another plugin. Change its provider in that plugin's settings.");
    const previous = this.sessions.get(tabId);
    const alive = Boolean(previous && !previous.hasExited?.());
    if (alive && !isIdleAgent(previous!))
      throw new Error("The current run is still active. Wait for the turn to finish or stop it, then switch.");
    const input = await this.sessionInput(tab);
    input.initialInput = previous?.restoreInput?.() ?? input.initialInput;
    const next = await plugin.prepareAgentSwitch(input, request);
    // Preparation awaited account and handoff work; check the run again.
    if (this.sessions.get(tabId) !== previous || (alive && !isIdleAgent(previous!)))
      throw new Error("The run changed while the switch was prepared. Switch again when it is idle.");
    const releaseConversation = this.reserveCodexConversation(plugin.id, next);
    try {
      if (previous) {
        this.disposeSessionListeners(tabId);
        if (alive) await previous.terminate?.();
        if (previous.hasExited?.() === true) await this.notifyExecutionEnded(tab);
        this.sessions.delete(tabId);
      }
      this.initialInputs.set(tabId, structuredClone(next));
      this.updateTab(tabId, { status: "starting", statusMessage: "Switching agent.", recovery: undefined });
      try {
        const input = await this.sessionInput(this.getTab(tabId), allocation);
        const session = await this.dispatchSession(allocation, () => plugin.createSession(input));
        this.bindSession(tabId, session);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.updateTab(tabId, { status: "failed", statusMessage: message, indicator: indicatorForStatus("failed", message) });
        await this.savedSessions?.flush();
        throw error;
      }
      await this.savedSessions?.flush();
      return this.getTab(tabId);
    } finally { releaseConversation(); }
  }

  async tabOwnershipAvailability(tabId: string): Promise<DirectoryOwnershipAvailability> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("tabOwnershipAvailability", [tabId]);
    const tab = this.getTab(tabId);
    const plugin = this.plugins.get(tab.pluginId);
    if (this.disposed || this.tabClosures.has(tabId) || this.tabRecoveries.has(tabId) || this.tabOwnershipActions.has(tabId) ||
        tab.ownerPluginId || tab.recovery?.state !== "missing" || !plugin.ownershipAvailability)
      return { status: "unavailable", reason: "Ownership recovery is not applicable to this tab." };
    const session = this.sessions.get(tabId);
    if (session && !session.hasExited?.()) return { status: "unavailable", reason: "The Codex process is still active." };
    return plugin.ownershipAvailability(await this.sessionInput(tab));
  }

  previewTabOwnership(tabId: string): Promise<DirectoryOwnershipPreview> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("previewTabOwnership", [tabId]);
    return this.withStoppedTab(tabId, async (plugin, input) => {
      if (!plugin.previewOwnership) throw new Error("Directory ownership recovery is unavailable for this tab.");
      return plugin.previewOwnership(input);
    });
  }

  reconcileTabOwnership(tabId: string, request: DirectoryOwnershipReconciliation): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("reconcileTabOwnership", [tabId, request]);
    return this.withStoppedTab(tabId, async (plugin, input) => {
      if (!plugin.reconcileOwnership) throw new Error("Directory ownership recovery is unavailable for this tab.");
      await plugin.reconcileOwnership(input, request);
      await this.recordRestoreFailure(input.tab, new PluginSessionMissingError("The previous terminal process ended."));
      await this.savedSessions?.flush();
      return this.getTab(tabId);
    });
  }

  private withStoppedTab<T>(tabId: string, operation: (plugin: WorkspacePlugin, input: CreatePluginSessionInput) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("Session store is disposed."));
    if (this.tabClosures.has(tabId) || this.tabRecoveries.has(tabId) || this.tabOwnershipActions.has(tabId))
      return Promise.reject(new Error("Wait for this tab's current operation before reconciling ownership."));
    const pending = this.admitAction(undefined, async () => {
      const tab = this.getTab(tabId);
      const plugin = this.plugins.get(tab.pluginId);
      if (tab.ownerPluginId || plugin.id !== AGENT_TERMINAL_PLUGIN_ID || tab.recovery?.state !== "missing")
        throw new Error("Confirm that the Codex process ended before reconciling its source ownership.");
      const previous = this.sessions.get(tabId);
      if (previous && !previous.hasExited?.()) throw new Error("The Codex process is still active.");
      // An old recovery message is insufficient: ask the broker on every request.
      let attached: PluginSession | undefined;
      try { attached = await this.restoreTabSession(tab); }
      catch (error) { if (!(error instanceof PluginSessionMissingError)) throw error; }
      if (attached) {
        this.bindSession(tabId, attached);
        throw new Error("The Codex process is still active. Stop it before reconciling ownership.");
      }
      return operation(plugin, await this.sessionInput(tab));
    });
    this.tabOwnershipActions.set(tabId, pending);
    void pending.then(() => this.tabOwnershipActions.delete(tabId), () => this.tabOwnershipActions.delete(tabId));
    return pending;
  }

  async flush(): Promise<void> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("flush", []);
    await drainPromises(this.tabClosures);
    await this.savedSessions?.flush();
  }

  setHookRegistry(hooks: HookRegistry): void {
    this.hooks = hooks;
  }

  setTriggerRegistry(triggers: TriggerRegistry): void {
    this.triggers = triggers;
  }

  async withInactiveDirectory<T>(directory: string, operation: () => Promise<T>): Promise<T> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("withInactiveDirectory", [directory, operation]);
    return this.admitAction(undefined, () => this.withInactiveDirectoryNow(directory, operation));
  }

  private async withInactiveDirectoryNow<T>(directory: string, operation: () => Promise<T>): Promise<T> {
    const resolved = path.resolve(directory);
    if ([...this.deletingDirectories].some(active => isSameOrChildPath(active, resolved) || isSameOrChildPath(resolved, active)))
      throw new WorkspaceCleanupConflictError("This workspace already has a cleanup in progress.");
    this.deletingDirectories.add(resolved);
    try {
      if ([...this.startingDirectories.keys()].some(active => isSameOrChildPath(resolved, active)))
        throw new WorkspaceCleanupConflictError("A session is starting in this workspace; cleanup was skipped.");
      for (const tab of this.tabs.values()) {
        const cwd = await fs.realpath(tab.cwd).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return path.resolve(tab.cwd);
          throw error;
        });
        if (isSameOrChildPath(resolved, cwd)) throw new WorkspaceCleanupConflictError("An open or prepared session still uses this workspace.");
      }
      return await operation();
    } finally { this.deletingDirectories.delete(resolved); }
  }

  private reserveSessionDirectory(directory: string): () => void {
    if ([...this.deletingDirectories].some(deleting => isSameOrChildPath(deleting, directory)))
      throw new Error("This workspace is being permanently deleted. Wait for cleanup to finish and select another directory.");
    this.startingDirectories.set(directory, (this.startingDirectories.get(directory) ?? 0) + 1);
    return () => {
      const remaining = (this.startingDirectories.get(directory) ?? 1) - 1;
      if (remaining) this.startingDirectories.set(directory, remaining);
      else this.startingDirectories.delete(directory);
    };
  }

  createTab(request: StartTabRequest): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("createTab", [request]);
    return this.admitAction(undefined, async () => {
      const tab = await this.prepareTab(request);
      return this.publishPreparedTab(tab.id);
    });
  }

  prepareTab(request: StartTabRequest, runtimeWindow?: WorkspaceWindow, launchOptions?: PluginSessionLaunchOptions): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("prepareTab", [request, runtimeWindow, launchOptions]);
    return this.admitAction(undefined, () => this.prepareAdmittedTab(request, runtimeWindow, launchOptions));
  }

  private async prepareAdmittedTab(request: StartTabRequest, runtimeWindow?: WorkspaceWindow, launchOptions?: PluginSessionLaunchOptions): Promise<WorkspaceTab> {
    if (this.disposed) {
      throw new Error("Session store is disposed.");
    }
    const releaseConversation = this.reserveCodexConversation(request.pluginId, request.initialInput);
    try { return await this.prepareTabNow(request, runtimeWindow, launchOptions); }
    finally { releaseConversation(); }
  }

  private async prepareTabNow(request: StartTabRequest, runtimeWindow?: WorkspaceWindow, launchOptions?: PluginSessionLaunchOptions): Promise<WorkspaceTab> {
    const id = crypto.randomUUID();
    return this.withSessionAllocation(id, allocation => this.prepareAllocatedTab(request, allocation, runtimeWindow, launchOptions));
  }

  private async prepareAllocatedTab(request: StartTabRequest, allocation: SessionAllocation, runtimeWindow?: WorkspaceWindow, launchOptions?: PluginSessionLaunchOptions): Promise<WorkspaceTab> {
    const plugin = this.plugins.get(request.pluginId);
    const ownerPluginId = launchOptions?.ownerPluginId;
    if (ownerPluginId !== undefined) this.plugins.get(ownerPluginId);
    const cwdExpression = this.createTabCwdExpression(plugin, request);
    const cwd = await this.pathPolicy.ensureDirectory(cwdExpression, plugin.requiresDirectory ? (request.createDirectory ?? false) : false);
    const now = new Date().toISOString();
    const id = allocation.tabId;
    const window = runtimeWindow ?? this.resolveRequestWindow(request);
    const tab: WorkspaceTab = {
      id,
      pluginId: plugin.id,
      ...(ownerPluginId ? { ownerPluginId } : {}),
      title: request.title?.trim() || defaultTabTitle(plugin, cwd, request.initialInput),
      cwd,
      status: "starting",
      indicator: createTabIndicator({ color: "green", label: "OK", message: "Starting tab." }, now),
      pluginMetadata: readPluginMetadata(request.pluginMetadata),
      createdAt: now,
      updatedAt: now,
      contextPath: ""
    };
    const releaseDirectory = this.reserveSessionDirectory(await fs.realpath(cwd));
    try {
      await this.pathPolicy.ensureDirectory(cwd, false);
      tab.contextPath = await this.contextService.create(tab, { ownedDirectory: Boolean(ownerPluginId) });
      this.tabs.set(id, tab);
      this.initialInputs.set(id, request.initialInput);
      if (ownerPluginId) this.workspace?.registerEmbeddedTab(id);
      if (launchOptions || plugin.id === AGENT_ACCOUNTS_PLUGIN_ID) this.launchOptions.set(id, { authorizeProjectTrust: launchOptions?.authorizeProjectTrust, prepareAgentSession: launchOptions?.prepareAgentSession, prepareExecution: launchOptions?.prepareExecution, recordExecutionNotDispatched: launchOptions?.recordExecutionNotDispatched, prepareTerminalExecution: launchOptions?.prepareTerminalExecution, agentTurn: launchOptions?.agentTurn, ...(plugin.id === AGENT_ACCOUNTS_PLUGIN_ID ? { preparingLogin: true } : {}) });
      this.unpublishedTabIds.add(id);
      await launchOptions?.prepareLaunch?.(id);
      const runtimeContext = await this.runtimeContextResolver?.runtimeContextFor(tab, window);
      const templateIndicator = await this.runtimeContextResolver?.tabIndicatorFor(tab, window);
      if (templateIndicator) {
        tab.indicator = createTabIndicator(templateIndicator, now);
      }
      this.assertCodexConversationAvailable(plugin.id, request.initialInput);
      const session = await this.dispatchSession(allocation, () => plugin.createSession({
        tab,
        cwd,
        signal: this.actionAdmission.getStore()?.signal,
        workspaceId: window?.id,
        runtimeContext,
        app: this.createAppContext(plugin.id, id, allocation),
        controls: this.createControls(id, allocation),
        initialInput: request.initialInput,
        authorizeProjectTrust: this.launchOptions.get(id)?.authorizeProjectTrust,
        prepareAgentSession: this.launchOptions.get(id)?.prepareAgentSession,
        prepareExecution: this.launchOptions.get(id)?.prepareExecution,
        recordExecutionNotDispatched: this.launchOptions.get(id)?.recordExecutionNotDispatched,
        prepareTerminalExecution: this.launchOptions.get(id)?.prepareTerminalExecution,
        agentTurn: this.launchOptions.get(id)?.agentTurn,
        config: this.configProvider.getPluginConfig(plugin.id),
        getConfig: () => this.configProvider.getPluginConfig(plugin.id)
      }));
      this.bindSession(id, session, templateIndicator);
    } catch (error) {
      if (error instanceof PluginSessionOwnershipError && this.tabs.has(id)) {
        allocation.failure ??= { reason: error };
        this.preparedTabFailures.set(id, error);
        this.updateTab(id, { status: "failed", statusMessage: error.message });
        throw error;
      }
      const preparation = this.launchOptions.get(id);
      if (preparation) delete preparation.preparingLogin;
      try {
        await this.discardPreparedTab(id);
      } catch (cleanupError) {
        allocation.failure ??= { reason: cleanupError };
        throw new AggregateError([error, cleanupError], "Plugin session creation failed and its cleanup is incomplete.");
      }
      if (error instanceof AggregateError) allocation.failure ??= { reason: error };
      throw error;
    } finally {
      const preparation = this.launchOptions.get(id);
      if (preparation) delete preparation.preparingLogin;
      releaseDirectory();
    }
    return this.getTab(id);
  }

  publishPreparedTab(tabId: string): WorkspaceTab {
    return this.publishPreparedTabs([tabId])[0]!;
  }

  publishPreparedTabs(tabIds: string[]): WorkspaceTab[] {
    this.assertProducerAdmission();
    if (new Set(tabIds).size !== tabIds.length) {
      throw new Error("Prepared tab ids must be unique.");
    }
    this.assertPreparedTabsReady(tabIds);
    for (const tabId of tabIds) {
      const session = this.sessions.get(tabId);
      if (!session) throw new Error("Prepared publication requires its original session allocation.");
      this.applicationRequests?.useSession(this, session);
    }
    const tabs = tabIds.map((tabId) => {
      return this.getTab(tabId);
    });
    for (const tabId of tabIds) {
      this.unpublishedTabIds.delete(tabId);
      this.preparedTabFailures.delete(tabId);
    }
    if (tabs.length > 0) {
      const topLevelTab = tabs.filter((tab) => !tab.ownerPluginId).at(-1);
      if (topLevelTab) this.activeTabId = topLevelTab.id;
      this.emitTabsChange();
    }
    return tabs;
  }

  assertPreparedTabsReady(tabIds: string[]): void {
    for (const tabId of tabIds) {
      if (!this.unpublishedTabIds.has(tabId)) {
        throw new Error(`Tab is not awaiting workspace placement: ${tabId}`);
      }
      const failure = this.preparedTabFailures.get(tabId);
      if (failure) {
        throw failure;
      }
      this.getTab(tabId);
    }
  }

  async discardPreparedTab(tabId: string): Promise<void> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("discardPreparedTab", [tabId]);
    return this.admitAction(undefined, () => this.discardPreparedTabNow(tabId));
  }

  private async discardPreparedTabNow(tabId: string): Promise<void> {
    this.assertLoginPreparationFinished(tabId);
    this.assertSessionOwnershipResolved(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return;
    }
    const failures: unknown[] = [];
    try {
      await this.closeTab(tabId);
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.contextService.delete(tab);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, `Failed to discard prepared tab ${tabId}.`);
    }
  }

  async reconcileFailedPreparation(tabId: string, owner: { workerId: string; attemptId: string }, confirmEnded: () => Promise<void>): Promise<boolean> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("reconcileFailedPreparation", [tabId, owner, confirmEnded]);
    return this.admitAction(undefined, () => this.reconcileFailedPreparationNow(tabId, owner, confirmEnded));
  }

  private async reconcileFailedPreparationNow(tabId: string, owner: { workerId: string; attemptId: string }, confirmEnded: () => Promise<void>): Promise<boolean> {
    const failure = this.preparedTabFailures.get(tabId);
    if (!(failure instanceof PluginSessionOwnershipError)) return false;
    const tab = this.getTab(tabId);
    const binding = this.launchOptions.get(tabId)?.agentTurn;
    if (!this.unpublishedTabIds.has(tabId) || this.sessions.has(tabId) || tab.ownerPluginId !== "forge" ||
      tab.pluginMetadata?.["forge-workers"]?.workerId !== owner.workerId || binding?.workerId !== owner.workerId || binding.attemptId !== owner.attemptId)
      throw new Error("Failed preparation does not match the exact Forge execution owner.");
    await confirmEnded();
    if (this.preparedTabFailures.get(tabId) !== failure || this.tabs.get(tabId) !== tab || this.sessions.has(tabId))
      throw new Error("Failed preparation ownership changed during recovery.");
    this.preparedTabFailures.delete(tabId);
    return true;
  }

  private createTabCwdExpression(plugin: WorkspacePlugin, request: StartTabRequest): string {
    const requestedCwd = request.cwd?.trim();
    if (requestedCwd) {
      return requestedCwd;
    }
    if (plugin.requiresDirectory) {
      throw new Error(`Directory is required for ${plugin.displayName}.`);
    }
    return this.pathPolicy.defaultDirectoryExpression();
  }

  listTabs(): WorkspaceTab[] {
    return Array.from(this.tabs.values()).filter((tab) => !this.unpublishedTabIds.has(tab.id));
  }

  referencedCodexProfiles(): Set<string> {
    const references = new Set(this.tabs.keys());
    for (const input of this.initialInputs.values()) {
      if (typeof input?.codexForkSourceTabId === "string") references.add(input.codexForkSourceTabId);
    }
    return references;
  }

  referencedCodexConversations(): Set<string> {
    const references = new Set(this.codexConversationAdmissions.keys());
    for (const tab of this.tabs.values()) {
      addCodexConversationReferences(references, tab, this.initialInputs.get(tab.id));
      const request = this.tabRecoveryRequests.get(tab.id);
      if (isAgentTab(tab) && typeof request?.sessionId === "string") references.add(request.sessionId.trim().toLowerCase());
    }
    return references;
  }

  withCodexConversationRetirement<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("withCodexConversationRetirement", [threadId, task]);
    if (this.disposed) return Promise.reject(new Error("Session store is disposed."));
    if (!threadId || threadId.length > 128 || /[\u0000-\u001f]/u.test(threadId)) return Promise.reject(new Error("An exact Codex conversation identity is required."));
    threadId = threadId.trim().toLowerCase();
    if (this.retiringCodexConversations.has(threadId)) return Promise.reject(new Error("Codex conversation retirement is already in progress."));
    if (this.referencedCodexConversations().has(threadId)) return Promise.reject(new Error("A saved, starting or recovering tab still references the Codex conversation."));
    this.retiringCodexConversations.add(threadId);
    return this.admitAction(undefined, async signal => {
      const saved = await this.savedSessions?.read();
      signal.throwIfAborted();
      const references = this.referencedCodexConversations();
      for (const { tab, initialInput } of saved?.sessions ?? []) addCodexConversationReferences(references, tab, initialInput);
      if (references.has(threadId)) throw new Error("A persisted recovery consumer still references the Codex conversation.");
      return task();
    }).finally(() => { this.retiringCodexConversations.delete(threadId); });
  }

  private assertCodexConversationAvailable(pluginId: string, input: Record<string, unknown> | undefined, selected?: string): void {
    const threadId = codexConversationForInput(pluginId, input, selected);
    if (threadId && this.retiringCodexConversations.has(threadId)) throw new Error("This Codex conversation is being retired. Select another saved conversation.");
  }

  private reserveCodexConversation(pluginId: string, input: Record<string, unknown> | undefined, selected?: string): () => void {
    this.assertCodexConversationAvailable(pluginId, input, selected);
    const threadId = codexConversationForInput(pluginId, input, selected);
    if (!threadId) return () => {};
    this.codexConversationAdmissions.set(threadId, (this.codexConversationAdmissions.get(threadId) ?? 0) + 1);
    return () => {
      const remaining = this.codexConversationAdmissions.get(threadId)! - 1;
      if (remaining) this.codexConversationAdmissions.set(threadId, remaining);
      else this.codexConversationAdmissions.delete(threadId);
    };
  }

  onTabsChange(listener: (update: WorkspaceTabsUpdate) => unknown): () => void {
    this.tabsListeners.add(listener);
    return () => this.tabsListeners.delete(listener);
  }

  onTabRemoved(listener: (tab: WorkspaceTab) => void | Promise<void>): () => void {
    this.tabRemovalListeners.add(listener);
    return () => this.tabRemovalListeners.delete(listener);
  }

  agentProvider(tabId: string): AgentProviderId | undefined {
    if (!isAgentTab(this.getTab(tabId))) return undefined;
    const input = this.initialInputs.get(tabId);
    return readAgentSelection(input?.agent)?.providerId ?? "codex";
  }

  agentLineage(tabId: string): { logicalRunId?: string; attemptId?: string; executionId?: string } {
    this.getTab(tabId);
    const turn = this.launchOptions.get(tabId)?.agentTurn;
    const input = this.initialInputs.get(tabId);
    return { ...(turn ? { logicalRunId: turn.workerId, attemptId: turn.attemptId } : {}),
      ...(typeof input?.codexExecutionId === "string" ? { executionId: input.codexExecutionId } : {}) };
  }

  getTab(tabId: string): WorkspaceTab {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new Error(`Unknown tab: ${tabId}`);
    }
    return tab;
  }

  // Terminal input is dropped while the tab's native client is being relaunched.
  acceptsInput(tabId: string): boolean {
    return !this.switchingTabs.has(tabId) && !this.restartingNativeTabs.has(tabId);
  }

  writeInput(tabId: string, data: string, expectedSession: PluginSession): void {
    this.assertProducerAdmission();
    if (this.disposed) throw new Error("Session store is disposed.");
    if (!this.acceptsInput(tabId)) return;
    const session = this.getSession(tabId);
    if (session !== expectedSession) throw new Error("Terminal input target changed. Reattach before sending input.");
    session.write?.(data);
  }

  resizeTerminal(tabId: string, cols: number, rows: number, expectedSession: PluginSession): void {
    this.assertProducerAdmission();
    if (this.disposed) throw new Error("Session store is disposed.");
    if (!this.acceptsInput(tabId)) return;
    const session = this.getSession(tabId);
    if (session !== expectedSession) throw new Error("Terminal resize target changed. Reattach before resizing.");
    session.resize?.(cols, rows);
  }

  // The session for an action that may start work in the tab.
  private actionSession(tabId: string): PluginSession {
    if (this.switchingTabs.has(tabId)) throw new Error("This tab is switching agents. Try again when the switch finishes.");
    if (this.restartingNativeTabs.has(tabId)) throw new Error("This tab is restarting its native client. Try again when recovery finishes.");
    return this.getSession(tabId);
  }

  getSession(tabId: string): PluginSession {
    const session = this.sessions.get(tabId);
    if (!session) {
      throw new Error(`No active session for tab: ${tabId}`);
    }
    if (this.applicationRequests) this.applicationRequests.useSession(this, session);
    else ApplicationRequests.retain("session");
    return session;
  }

  prepareApplicationSession(tabId: string): Promise<PluginSession> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("prepareApplicationSession", [tabId]);
    return this.admitAction(undefined, async () => {
      const session = this.sessions.get(tabId);
      if (!session) throw new Error(`No active session for tab: ${tabId}`);
      await this.prepareApplicationReceiver(session);
      if (this.sessions.get(tabId) !== session) throw new Error("The original session changed during application preparation.");
      return this.getSession(tabId);
    });
  }

  /** Facts from the original allocations. This is not a writer or activation receipt. */
  observeTerminalAttachments() {
    if (this.terminalAttachmentFailure) throw this.terminalAttachmentFailure.error;
    if (this.preparingTerminalAttachments) throw new Error("Original terminal attachments are still preparing.");
    if (this.sessions.size > 512 || this.terminalAttachments.size > 2048)
      throw new Error("Session attachment observation exceeds its metadata budget.");
    const sessionIdentity = (session: PluginSession) => {
      const identity = this.sessionIdentities.get(session);
      if (!identity) throw new Error("The original session allocation is unobservable.");
      return identity;
    };
    const domain = this.lifecycleAdmission?.snapshot();
    return {
      instanceId: this.observationInstanceId,
      revision: this.observationRevision,
      lifecycle: domain ? { domainId: domain.domainId, ownerInstanceId: domain.ownerInstanceId, generation: domain.generation } : null,
      sessions: [...this.sessions].map(([tabId, session]) => ({ tabId, sessionId: sessionIdentity(session), terminal: this.observeSessionTerminal(session) })).sort((a, b) => a.tabId.localeCompare(b.tabId)),
      attachments: [...this.terminalAttachments].map(([attachmentId, { tabId, session, terminal }]) => {
        if (this.sessions.get(tabId) !== session)
          throw new Error("An attachment retains a replaced original session.");
        const current = this.observeSessionTerminal(session);
        if (!sameOptionalAttachment(current, terminal)) throw new Error("The original session/client attachment changed.");
        return { attachmentId, tabId, sessionId: sessionIdentity(session), terminal: structuredClone(terminal) };
      }).sort((a, b) => a.attachmentId.localeCompare(b.attachmentId)),
    };
  }

  attachTerminal(tabId: string, expectedSession: PluginSession, listener: (data: string) => void): Promise<SessionTerminalAttachment> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("attachTerminal", [tabId, expectedSession, listener]);
    return this.admitAction(undefined, async () => {
      const allocation = this.assertOriginalTerminalSession(tabId, expectedSession);
      if (!expectedSession.attachTerminal) throw new Error("The original session has no terminal attachment.");
      this.assertTerminalAttachmentBudget();
      const originalTerminal = this.observeSessionTerminal(expectedSession);
      allocation.preparingAttachments++;
      this.preparingTerminalAttachments++;
      this.observationRevision++;
      try {
        let attachment;
        try { attachment = await expectedSession.attachTerminal(data => this.forwardTerminalOutput(tabId, expectedSession, data, listener)); }
        catch (error) { this.recordTerminalAttachmentFailure(error, expectedSession); throw error; }
        let dispose: SessionTerminalSubscription | undefined;
        try {
          this.assertOriginalTerminalSession(tabId, expectedSession);
          if (!sameOptionalAttachment(originalTerminal, this.observeSessionTerminal(expectedSession)))
            throw new Error("The original broker/client attachment changed during preparation.");
          dispose = this.retainTerminalAttachment(tabId, expectedSession, () => attachment.dispose());
        }
        catch (error) {
          try { if (dispose) dispose(); else attachment.dispose(); }
          catch (cleanup) {
            const failure = new AggregateError([error, cleanup], "Terminal attachment changed and original cleanup failed.");
            this.recordTerminalAttachmentFailure(failure, expectedSession);
            throw failure;
          }
          throw error;
        }
        return { screen: attachment.screen, dispose: dispose!, sessionAllocationId: dispose!.sessionAllocationId, attachmentId: dispose!.attachmentId, resumeIdentity: dispose!.resumeIdentity };
      } finally {
        allocation.preparingAttachments--;
        this.preparingTerminalAttachments--;
        this.observationRevision++;
        this.retireOrdinarySessionAllocation(allocation);
      }
    });
  }

  subscribeTerminalOutput(tabId: string, expectedSession: PluginSession, listener: (data: string) => void): SessionTerminalSubscription | undefined {
    this.assertProducerAdmission();
    this.assertOriginalTerminalSession(tabId, expectedSession);
    this.assertTerminalAttachmentBudget();
    this.observeSessionTerminal(expectedSession);
    let dispose;
    try { dispose = expectedSession.onData?.(data => this.forwardTerminalOutput(tabId, expectedSession, data, listener)); }
    catch (error) { this.recordTerminalAttachmentFailure(error, expectedSession); throw error; }
    if (!dispose) return undefined;
    try { return this.retainTerminalAttachment(tabId, expectedSession, dispose); }
    catch (error) {
      try { dispose(); }
      catch (cleanup) {
        const failure = new AggregateError([error, cleanup], "Terminal output attachment changed and original cleanup failed.");
        this.recordTerminalAttachmentFailure(failure, expectedSession); throw failure;
      }
      throw error;
    }
  }

  private assertOriginalTerminalSession(tabId: string, session: PluginSession): SessionAllocation {
    const allocation = this.currentSessionAllocation(tabId);
    if (this.disposed || this.sessions.get(tabId) !== session || !allocation || allocation.session !== session)
      throw new Error("Terminal attachment requires its original session.");
    return allocation;
  }

  private retainTerminalAttachment(tabId: string, session: PluginSession, release: () => void): SessionTerminalSubscription {
    const sessionAllocationId = this.sessionIdentities.get(session);
    if (!sessionAllocationId) throw new Error("Original terminal allocation is missing.");
    const terminal = this.observeSessionTerminal(session);
    const attachmentId = crypto.randomUUID();
    this.terminalAttachments.set(attachmentId, { tabId, session, terminal });
    this.observationRevision++;
    let disposed = false;
    let failure: { error: unknown } | undefined;
    const dispose = () => {
      if (failure) throw failure.error;
      if (disposed) return;
      disposed = true;
      try { release(); }
      catch (error) { failure = { error }; this.recordTerminalAttachmentFailure(error, session); throw error; }
      this.terminalAttachments.delete(attachmentId);
      this.observationRevision++;
      const allocation = this.sessionAllocations.get(sessionAllocationId);
      if (allocation) this.retireOrdinarySessionAllocation(allocation);
    };
    const resumeIdentity = terminal === null ? null : Object.freeze({ brokerInstanceId: terminal.brokerInstanceId, allocationId: terminal.allocationId });
    return Object.freeze(Object.assign(dispose, { sessionAllocationId, attachmentId, resumeIdentity }));
  }

  private assertTerminalAttachmentBudget(): void {
    if (this.terminalAttachments.size + this.preparingTerminalAttachments >= 2048)
      throw new Error("Original terminal attachments reached their bounded admission limit.");
  }

  private readSessionTerminal(session: PluginSession): TerminalBrokerAttachment | null {
    const attachment = session.terminalAttachment?.();
    if (attachment === undefined) return null;
    if (!isTerminalBrokerAttachment(attachment) || attachment.sessionId !== session.tab.id)
      throw new Error("The original plugin session returned an invalid or foreign broker attachment.");
    return structuredClone(attachment);
  }

  private observeSessionTerminal(session: PluginSession): TerminalBrokerAttachment | null {
    try {
      const current = this.readSessionTerminal(session);
      if (!this.sessionTerminals.has(session) || !sameOptionalAttachment(current, this.sessionTerminals.get(session)!))
        throw new Error("The original plugin session changed its broker/client attachment.");
      return current;
    } catch (error) { this.recordTerminalAttachmentFailure(error, session); throw error; }
  }

  private recordTerminalAttachmentFailure(error: unknown, session: PluginSession): void {
    const identity = this.sessionIdentities.get(session), allocation = identity && this.sessionAllocations.get(identity);
    if (allocation) allocation.failure ??= { reason: error };
    const previous = this.terminalAttachmentFailure;
    this.terminalAttachmentFailure = { error: previous && previous.error !== error && !(error instanceof AggregateError && error.errors.includes(previous.error))
      ? new AggregateError([previous.error, error], "Original terminal attachment cleanup failed.") : error };
  }

  getContextDirectory(tabId: string): { path: string; dev: string; ino: string } | undefined {
    return this.contextService.directory(this.getTab(tabId).contextPath);
  }

  setActiveTab(tabId: string): void {
    this.assertProducerAdmission();
    if (this.getTab(tabId).ownerPluginId) throw new Error("An embedded session cannot become an active workspace tab.");
    this.activeTabId = tabId;
    this.emitTabsChange();
  }

  getActiveTabId(): string | undefined {
    return this.activeTabId;
  }

  async snapshot(): Promise<WorkspaceSnapshot> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("snapshot", []);
    const workspace = this.workspace ? await this.workspace.state(() => ({ tabs: this.listTabs(), activeTabId: this.activeTabId })) : undefined;
    return {
      activeTabId: workspace ? workspace.activeTabId : this.activeTabId,
      tabs: workspace ? workspace.tabs : this.listTabs(),
      plugins: this.plugins.list(),
      activeWindowId: workspace?.activeWindowId,
      windows: workspace?.windows,
      templates: workspace?.templates,
      persistence: workspace?.persistence
    };
  }

  async buildVoiceContext(activeTabId?: string): Promise<Record<string, unknown>> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("buildVoiceContext", [activeTabId]);
    const targetActiveTabId = activeTabId ?? this.activeTabId;
    const voiceHooks = this.hooks?.list().filter((hook) => hook.exposures.includes("voice")) ?? [];
    const sessionContexts = await Promise.all(
      Array.from(this.sessions.entries()).map(async ([tabId, session]) => {
        const tab = this.getTab(tabId);
        const plugin = this.plugins.get(tab.pluginId);
        const voiceContext = await session.voiceContext();
        const historyText = await this.contextService.read(tab);
        return {
          tabId,
          pluginId: tab.pluginId,
          title: tab.title,
          cwd: tab.cwd,
          status: tab.status,
          indicator: tab.indicator,
          active: tabId === targetActiveTabId,
          context: voiceContext,
          voiceContext,
          voiceActions: plugin.actions
            .filter((action) => action.voiceExposed)
            .map((action) => ({
              name: action.name,
              description: action.description,
              defaultForVoice: action.defaultForVoice,
              handlesUnhandledVoice: action.handlesUnhandledVoice,
              inputSchema: action.inputSchema
            })),
          voiceHooks: voiceHooks.filter((hook) => hook.owner.kind === "plugin" && hook.owner.pluginId === tab.pluginId),
          history: {
            source: tab.contextPath,
            description: "Recent Cloudx tab context. Includes terminal output, plugin actions, plugin hooks, and prior voice actions for this tab.",
            text: historyText
          }
        };
      })
    );

    const workspace = this.workspace ? await this.workspace.state(() => ({ tabs: this.listTabs(), activeTabId: activeTabId ?? this.activeTabId })) : undefined;

    return {
      activeTabId: workspace ? workspace.activeTabId : targetActiveTabId,
      tabs: workspace ? workspace.tabs : this.listTabs(),
      activeWindowId: workspace?.activeWindowId,
      windows: workspace?.windows,
      templates: workspace?.templates,
      persistence: workspace?.persistence,
      plugins: this.plugins.list(),
      hooks: voiceHooks,
      paths: this.pathPolicy.voiceContext(),
      sessions: sessionContexts
    };
  }

  async executeVoiceAction(action: VoiceAction, fallbackTabId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("executeVoiceAction", [action, fallbackTabId, signal]);
    return this.admitAction(signal, (admittedSignal) => this.executeAdmittedVoiceAction(action, fallbackTabId, admittedSignal));
  }

  private async executeAdmittedVoiceAction(action: VoiceAction, fallbackTabId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (action.hookId) {
      return this.executeVoiceHook(action, fallbackTabId, signal);
    }

    if (action.pluginId === WORKSPACE_CONTROL_PLUGIN_ID) {
      const input = this.plugins.sanitizeVoiceInput(WORKSPACE_CONTROL_PLUGIN_ID, action.action, action.input);
      this.plugins.validateVoiceInput(WORKSPACE_CONTROL_PLUGIN_ID, action.action, input);
      const result = await this.executeWorkspaceControlAction(action.action, input);
      if (this.activeTabId) {
        await this.contextService.record(this.getTab(this.activeTabId), "voice-action", JSON.stringify({ action: { ...action, input }, result }, null, 2));
      }
      return result;
    }

    const targetTabId = this.resolveVoiceTargetTabId(action, fallbackTabId);
    if (!targetTabId) {
      throw new Error(`Action ${action.action} has no target tab.`);
    }

    const session = this.actionSession(targetTabId);
    const pluginId = action.pluginId ?? session.tab.pluginId;
    if (pluginId !== session.tab.pluginId) {
      throw new Error(`Action targets plugin ${pluginId}, but tab ${targetTabId} uses ${session.tab.pluginId}.`);
    }
    const input = this.plugins.sanitizeVoiceInput(pluginId, action.action, action.input);
    this.plugins.validateVoiceInput(pluginId, action.action, input);
    const result = this.plugins.validateOutput(pluginId, action.action, await session.handleAction(action.action, input, { signal, caller: { kind: "voice" } }));
    await this.contextService.record(this.getTab(targetTabId), "voice-action", JSON.stringify({ action: { ...action, input }, result }, null, 2));
    this.markTabInteractedIfActionUpdatesState(pluginId, action.action, targetTabId);
    return result;
  }

  createDefaultVoiceAction(transcript: string, activeTabId?: string): VoiceAction | undefined {
    const targetTabId = activeTabId ?? this.activeTabId;
    if (!targetTabId) {
      return undefined;
    }
    const session = this.getSession(targetTabId);
    const defaultAction = this.plugins.getDefaultVoiceAction(session.tab.pluginId);
    if (!defaultAction) {
      return undefined;
    }
    const input = defaultVoiceInput(defaultAction, transcript);
    if (!input) {
      return undefined;
    }
    return {
      id: "default-voice-action",
      dependsOn: [],
      targetTabId,
      pluginId: session.tab.pluginId,
      hookId: pluginActionHookId(session.tab.pluginId, defaultAction.name),
      action: defaultAction.name,
      input,
      reason: `Default voice action for ${session.tab.pluginId}.`
    };
  }

  createUnhandledVoiceAction(transcript: string, activeTabId?: string): VoiceAction | undefined {
    const targetTabId = activeTabId ?? this.activeTabId;
    if (!targetTabId) {
      return undefined;
    }
    const session = this.getSession(targetTabId);
    const fallbackAction = this.plugins.getUnhandledVoiceAction(session.tab.pluginId);
    if (!fallbackAction) {
      return undefined;
    }
    const input = defaultVoiceInput(fallbackAction, transcript);
    if (!input) {
      return undefined;
    }
    return {
      id: "unhandled-voice-action",
      dependsOn: [],
      targetTabId,
      pluginId: session.tab.pluginId,
      hookId: pluginActionHookId(session.tab.pluginId, fallbackAction.name),
      action: fallbackAction.name,
      input,
      reason: `Unhandled voice fallback for ${session.tab.pluginId}.`
    };
  }

  async executePluginAction(tabId: string, action: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("executePluginAction", [tabId, action, input, signal]);
    return this.admitAction(signal, async (admittedSignal) => {
      admittedSignal.throwIfAborted();
      const session = this.actionSession(tabId);
      this.plugins.validateInput(session.tab.pluginId, action, input);
      const result = this.plugins.validateOutput(session.tab.pluginId, action, await session.handleAction(action, input, { signal: admittedSignal, caller: { kind: "ui" } }));
      if (["stop", "finish"].includes(action) && session.hasExited?.() === true) await this.notifyExecutionEnded(session.tab);
      await this.contextService.record(this.getTab(tabId), "plugin-action", JSON.stringify({ action, input, result }, null, 2));
      this.markTabInteractedIfActionUpdatesState(session.tab.pluginId, action, tabId);
      return result;
    });
  }

  async executePluginHook(pluginId: string, hookId: HookId, action: string, targetTabId: string | undefined, input: Record<string, unknown>, caller: HookCaller, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("executePluginHook", [pluginId, hookId, action, targetTabId, input, caller, signal]);
    return this.admitAction(signal, async (admittedSignal) => {
      admittedSignal.throwIfAborted();
      const tabId = this.resolvePluginHookTargetTabId(pluginId, targetTabId, caller.tabId ?? this.activeTabId);
      if (!tabId) {
        throw new Error(`Hook ${hookId} requires a target tab for plugin ${pluginId}.`);
      }
      const session = this.actionSession(tabId);
      if (session.tab.pluginId !== pluginId) {
        throw new Error(`Hook ${hookId} targets plugin ${pluginId}, but tab ${tabId} uses ${session.tab.pluginId}.`);
      }
      const actionInput = caller.kind === "voice" ? this.plugins.sanitizeVoiceInput(pluginId, action, input) : input;
      if (caller.kind === "voice") {
        this.plugins.validateVoiceInput(pluginId, action, actionInput);
      } else {
        this.plugins.validateInput(pluginId, action, actionInput);
      }
      const result = this.plugins.validateOutput(pluginId, action, await session.handleAction(action, actionInput, { signal: admittedSignal, caller }));
      await this.contextService.record(this.getTab(tabId), "plugin-hook", JSON.stringify({ hookId, action, input: actionInput, caller, result }, null, 2));
      this.markTabInteractedIfActionUpdatesState(pluginId, action, tabId);
      return result;
    });
  }

  private async executeVoiceHook(action: VoiceAction, fallbackTabId?: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.hooks) {
      throw new Error("Hook registry is not available.");
    }
    const activeTabId = fallbackTabId ?? this.activeTabId;
    const targetTabId = action.targetTabId ?? activeTabId;
    const targetTab = targetTabId && this.tabs.has(targetTabId) ? this.getTab(targetTabId) : undefined;
    const result = await this.hooks.call(action.hookId!, action.input, {
      caller: { kind: "voice" },
      targetTabId,
      targetTab,
      activeTabId,
      signal
    });
    const contextTabId = targetTab?.id ?? (activeTabId && this.tabs.has(activeTabId) ? activeTabId : undefined);
    if (contextTabId) {
      await this.contextService.record(this.getTab(contextTabId), "voice-action", JSON.stringify({ action, result }, null, 2));
    }
    return result;
  }

  closeTab(tabId: string, options: { stopSession?: boolean } = {}): Promise<void> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("closeTab", [tabId, options]);
    try { this.assertProducerAdmission(); } catch (error) { return Promise.reject(error); }
    this.assertSessionOwnershipResolved(tabId);
    const pending = this.tabClosures.get(tabId);
    if (pending) return pending;
    const closing = this.admitAction(undefined, () => this.closeTabNow(tabId, options.stopSession ?? true));
    this.tabClosures.set(tabId, closing);
    void closing.then(() => this.tabClosures.delete(tabId), () => this.tabClosures.delete(tabId));
    return closing;
  }

  private async closeTabNow(tabId: string, stopSession: boolean): Promise<void> {
    this.assertLoginPreparationFinished(tabId);
    const closingTab = this.tabs.get(tabId);
    if (this.tabRecoveries.has(tabId)) await this.tabRecoveries.get(tabId)!.catch(() => {});
    if (this.tabOwnershipActions.has(tabId)) await this.tabOwnershipActions.get(tabId)!.catch(() => {});
    let session = this.sessions.get(tabId);
    let allocation = this.currentSessionAllocation(tabId), locallyStopped = false;
    try {
      const tab = this.tabs.get(tabId);
      if (!session && tab && !this.unpublishedTabIds.has(tabId) && this.plugins.get(tab.pluginId).panelKind === "terminal") {
        try {
          session = await this.restoreTabSession(tab);
          this.bindSession(tabId, session);
          allocation = this.currentSessionAllocation(tabId);
        } catch (error) {
          if (!(error instanceof PluginSessionMissingError)) throw error;
        }
      }
      if (session?.terminate) {
        await session.terminate();
        locallyStopped = true;
      } else {
        if (stopSession) session?.stop?.();
        locallyStopped = session?.hasExited?.() === true;
      }
    } catch (error) {
      if (allocation) allocation.failure ??= { reason: error };
      const message = `Could not close tab: ${error instanceof Error ? error.message : String(error)}`;
      this.updateTab(tabId, { status: "failed", statusMessage: message, indicator: indicatorForStatus("failed", message) });
      await this.savedSessions?.flush();
      throw error;
    }
    const wasPublished = !this.unpublishedTabIds.delete(tabId);
    this.preparedTabFailures.delete(tabId);
    this.disposeSessionListeners(tabId);
    this.sessions.delete(tabId);
    this.tabs.delete(tabId);
    this.launchOptions.delete(tabId);
    this.initialInputs.delete(tabId);
    this.workspace?.unregisterEmbeddedTab(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.listTabs().find((tab) => !tab.ownerPluginId)?.id;
    }
    const failures: unknown[] = [];
    const cleanup: Promise<unknown>[] = [];
    if (wasPublished) {
      cleanup.push(...this.emitTabsChange());
      try { await this.savedSessions?.flush(); } catch (error) { failures.push(error); }
    }
    if (closingTab) {
      for (const listener of this.tabRemovalListeners) {
        try { await listener(closingTab); } catch (error) { failures.push(error); }
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "The tab was removed, but its persistence or removal cleanup failed.");
    if (wasPublished) await this.completeOrdinarySessionStop(allocation, locallyStopped, cleanup);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.disposed = true;
    this.shutdownController.abort(new Error("Session store is disposed."));
    this.disposePromise = this.finishDisposal();
    return this.disposePromise;
  }

  private assertSessionOwnershipResolved(tabId: string): void {
    const failure = this.preparedTabFailures.get(tabId);
    if (failure instanceof PluginSessionOwnershipError) throw failure;
  }

  private assertLoginPreparationFinished(tabId: string): void {
    if (this.launchOptions.get(tabId)?.preparingLogin)
      throw new PluginSessionOwnershipError("The original login preparation is still admitted. Its tab and context must remain owned until preparation and cancellation cleanup join.");
  }

  private async stopSessions(): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const tabId of [...this.tabs.keys()]) {
      try {
        this.assertSessionOwnershipResolved(tabId);
        await this.closeTabNow(tabId, true);
      } catch (error) {
        errors.push(error);
      }
    }
    this.tabsListeners.clear();
    return errors;
  }

  private async finishDisposal(): Promise<void> {
    await drainPromises(this.producerActions);
    await drainPromises(this.triggerEmissions);
    await drainPromises(this.tabClosures);
    const errors: unknown[] = [];
    if (this.savedSessions) {
      this.persistSessions();
      try { await this.savedSessions.flush(); } catch (error) { errors.push(error); }
      this.preservingSessions = true;
      const retainedLogins = new Set<string>();
      for (const tab of [...this.tabs.values()]) {
        try {
          this.assertSessionOwnershipResolved(tab.id);
          const session = this.sessions.get(tab.id);
          if (session?.terminateOnShutdown) await session.terminate?.();
          else if (!tab.ownerPluginId && !this.unpublishedTabIds.has(tab.id) && session?.detach) session.detach();
          else session?.stop?.();
          this.disposeSessionListeners(tab.id);
        } catch (error) {
          errors.push(error);
          if (this.sessions.get(tab.id)?.terminateOnShutdown || this.preparedTabFailures.get(tab.id) instanceof PluginSessionOwnershipError)
            retainedLogins.add(tab.id);
        }
      }
      this.tabsListeners.clear();
      for (const tabId of [...this.tabs.keys()]) {
        if (retainedLogins.has(tabId)) continue;
        this.sessions.delete(tabId);
        this.tabs.delete(tabId);
        this.initialInputs.delete(tabId);
        this.launchOptions.delete(tabId);
      }
      if (!this.activeTabId || !retainedLogins.has(this.activeTabId)) this.activeTabId = undefined;
    } else {
      errors.push(...await this.stopSessions());
    }
    await this.contextService.flush();
    await drainPromises(this.contextWrites);
    if (errors.length > 0) {
      throw new AggregateError(errors, "One or more plugin sessions failed to stop.");
    }
  }

  private admitAction<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.sessionWorkStarted = true;
    return this.lifecycleAdmission
      ? LifecycleDomainAdmission.runAll([this.lifecycleAdmission, ...(this.workspaceAdmission ? [this.workspaceAdmission] : [])], () => this.admitLocalAction(signal, action))
      : this.admitLocalAction(signal, action);
  }

  private assertProducerAdmission(): void {
    this.sessionWorkStarted = true;
    this.lifecycleAdmission?.assertOpen();
    this.workspaceAdmission?.assertOpen();
  }

  private admitLocalAction<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed && !this.actionAdmission.getStore()?.active) {
      return Promise.reject(new Error("Session store is disposed."));
    }
    const composed = composeAbortSignals(signal, this.shutdownController.signal);
    const admission = { active: true, signal: composed.signal };
    const execution = this.actionAdmission.run(admission, () => action(composed.signal));
    this.producerActions.add(execution);
    void execution.then(
      () => {
        admission.active = false;
        composed.dispose();
        this.producerActions.delete(execution);
      },
      () => {
        admission.active = false;
        composed.dispose();
        this.producerActions.delete(execution);
      }
    );
    return execution;
  }

  restartTab(tabId: string, reason = "Restarting tab."): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("restartTab", [tabId, reason]);
    return this.admitAction(undefined, () => this.restartAdmittedTab(tabId, reason));
  }

  private async restartAdmittedTab(tabId: string, reason: string): Promise<WorkspaceTab> {
    return this.withSessionAllocation(tabId, allocation => this.restartAllocatedTab(tabId, reason, allocation));
  }

  private async restartAllocatedTab(tabId: string, reason: string, allocation: SessionAllocation): Promise<WorkspaceTab> {
    if (this.restartingNativeTabs.has(tabId)) throw new Error("Native recovery is already in progress for this tab.");
    this.assertSessionOwnershipResolved(tabId);
    const current = this.getTab(tabId);
    if (current.ownerPluginId === "forge") throw new Error("Resume the worker through Forge to start a new execution.");
    const plugin = this.plugins.get(current.pluginId);
    const oldSession = this.sessions.get(tabId);
    const oldAllocation = this.currentSessionAllocation(tabId);
    const wasPublished = !this.unpublishedTabIds.has(tabId);
    if (oldSession?.terminateOnShutdown) {
      await oldSession.terminate?.();
      throw new PluginSessionOwnershipError("The original login allocation remains unresolved. General restart cannot replace it.");
    }
    this.assertCodexConversationAvailable(plugin.id, oldSession?.restoreInput?.() ?? this.initialInputs.get(tabId));
    this.disposeSessionListeners(tabId);
    this.sessions.delete(tabId);
    let locallyStopped = false;
    if (oldSession?.terminate) {
      await oldSession.terminate();
      locallyStopped = true;
    } else {
      oldSession?.stop?.();
      locallyStopped = oldSession?.hasExited?.() === true;
    }
    if (oldSession?.hasExited?.() === true) await this.notifyExecutionEnded(current);

    const window = this.workspace?.findWindowForTab(tabId) ?? this.workspace?.getActiveWindow();
    const runtimeContext = await this.runtimeContextResolver?.runtimeContextFor(current, window);
    const templateIndicator = await this.runtimeContextResolver?.tabIndicatorFor(current, window);
    const cleanup = this.updateTab(tabId, {
      status: "starting",
      statusMessage: reason,
      indicator: templateIndicator ? createTabIndicator(templateIndicator) : createTabIndicator({ color: "yellow", label: "Restarting", message: reason })
    });

    try {
      const tab = this.getTab(tabId);
      const session = await this.dispatchSession(allocation, () => plugin.createSession({
        tab,
        cwd: tab.cwd,
        signal: this.actionAdmission.getStore()?.signal,
        workspaceId: window?.id,
        authorizeProjectTrust: this.launchOptions.get(tabId)?.authorizeProjectTrust,
        prepareAgentSession: this.launchOptions.get(tabId)?.prepareAgentSession,
        prepareExecution: this.launchOptions.get(tabId)?.prepareExecution,
        recordExecutionNotDispatched: this.launchOptions.get(tabId)?.recordExecutionNotDispatched,
        prepareTerminalExecution: this.launchOptions.get(tabId)?.prepareTerminalExecution,
        agentTurn: this.launchOptions.get(tabId)?.agentTurn,
        runtimeContext,
        app: this.createAppContext(plugin.id, tabId, allocation),
        controls: this.createControls(tabId, allocation),
        config: this.configProvider.getPluginConfig(plugin.id),
        getConfig: () => this.configProvider.getPluginConfig(plugin.id)
      }));
      cleanup.push(...this.bindSession(tabId, session, templateIndicator));
    } catch (error) {
      this.updateTab(tabId, {
        status: "failed",
        statusMessage: error instanceof Error ? error.message : String(error),
        indicator: createTabIndicator({
          color: "red",
          label: "Failed",
          message: error instanceof Error ? error.message : String(error)
        })
      });
      throw error;
    }

    if (wasPublished) await this.completeOrdinarySessionStop(oldAllocation, locallyStopped, cleanup);
    return this.getTab(tabId);
  }

  async restartTabs(predicate: (tab: WorkspaceTab) => boolean, reason = "Restarting tab."): Promise<WorkspaceTab[]> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("restartTabs", [predicate, reason]);
    return this.admitAction(undefined, () => this.restartTabsNow(predicate, reason));
  }

  private async restartTabsNow(predicate: (tab: WorkspaceTab) => boolean, reason = "Restarting tab."): Promise<WorkspaceTab[]> {
    const tabs = this.listTabs().filter((tab) => this.sessions.has(tab.id) && predicate(tab));
    const restarted: WorkspaceTab[] = [];
    for (const tab of tabs) {
      restarted.push(await this.restartTab(tab.id, reason));
    }
    return restarted;
  }

  private serializeRuntimeContext<T>(tabId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tabRuntimeContextActions.get(tabId);
    const pending = previous ? previous.then(action) : action();
    this.tabRuntimeContextActions.set(tabId, pending);
    const finished = () => {
      if (this.tabRuntimeContextActions.get(tabId) === pending) this.tabRuntimeContextActions.delete(tabId);
    };
    void pending.then(finished, finished);
    return pending;
  }

  applyRuntimeContext(tabId: string, reason = "Applying runtime context."): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("applyRuntimeContext", [tabId, reason]);
    return this.admitAction(undefined, () => this.serializeRuntimeContext(tabId, () => this.applyRuntimeContextNow(tabId, reason)));
  }

  private async applyRuntimeContextNow(tabId: string, reason: string): Promise<WorkspaceTab> {
    const tab = this.getTab(tabId);
    const session = this.sessions.get(tabId);
    if (!session?.applyRuntimeContext || !this.runtimeContextResolver) {
      return tab;
    }
    const window = this.workspace?.findWindowForTab(tabId) ?? this.workspace?.getActiveWindow();
    const runtimeContext = await this.runtimeContextResolver.runtimeContextFor(tab, window);
    const templateIndicator = await this.runtimeContextResolver.tabIndicatorFor(tab, window);
    const result = await session.applyRuntimeContext(runtimeContext);
    await this.contextService.record(tab, "runtime-context", JSON.stringify({ reason, result }, null, 2));
    if (templateIndicator) {
      this.updateTab(tabId, { indicator: createTabIndicator(templateIndicator) });
    }
    return this.getTab(tabId);
  }

  async applyRuntimeContexts(predicate: (tab: WorkspaceTab) => boolean, reason = "Applying runtime context."): Promise<WorkspaceTab[]> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("applyRuntimeContexts", [predicate, reason]);
    return this.admitAction(undefined, () => this.applyRuntimeContextsNow(predicate, reason));
  }

  private async applyRuntimeContextsNow(predicate: (tab: WorkspaceTab) => boolean, reason = "Applying runtime context."): Promise<WorkspaceTab[]> {
    const tabs = this.listTabs().filter((tab) => (this.sessions.has(tab.id) || this.restartingNativeTabs.has(tab.id)) && predicate(tab));
    return Promise.all(tabs.map(tab => this.applyRuntimeContext(tab.id, reason)));
  }

  private updateTab(tabId: string, patch: Partial<WorkspaceTab>): Promise<unknown>[] {
    const current = this.getTab(tabId);
    this.tabs.set(tabId, { ...current, ...patch, updatedAt: new Date().toISOString() });
    if (!this.unpublishedTabIds.has(tabId)) {
      return this.emitTabsChange();
    }
    return [];
  }

  private markTabInteracted(tabId: string): void {
    this.updateTab(tabId, {});
  }

  private markTabInteractedIfActionUpdatesState(pluginId: string, action: string, tabId: string): void {
    if (this.plugins.updatesTabState(pluginId, action)) {
      this.markTabInteracted(tabId);
    }
  }

  updateTabIndicator(tabId: string, indicator: TabIndicatorUpdate): WorkspaceTab {
    this.assertProducerAdmission();
    if (!this.tabs.has(tabId)) {
      throw new Error(`Unknown tab: ${tabId}`);
    }
    this.updateTab(tabId, { indicator: createTabIndicator(indicator) });
    return this.getTab(tabId);
  }

  async updateTabPluginMetadata(tabId: string, pluginId: string, metadata: PluginMetadata | null): Promise<WorkspaceTab> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("updateTabPluginMetadata", [tabId, pluginId, metadata]);
    return this.admitAction(undefined, () => this.updateTabPluginMetadataNow(tabId, pluginId, metadata));
  }

  private async updateTabPluginMetadataNow(tabId: string, pluginId: string, metadata: PluginMetadata | null): Promise<WorkspaceTab> {
    const current = this.getTab(tabId);
    const pluginMetadata = mergePluginMetadata(current.pluginMetadata, pluginId, metadata);
    const nextTab = { ...current, pluginMetadata };
    const window = this.workspace?.findWindowForTab(tabId) ?? this.workspace?.getActiveWindow();
    const templateIndicator = await this.runtimeContextResolver?.tabIndicatorFor(nextTab, window);
    this.updateTab(tabId, {
      pluginMetadata,
      ...(templateIndicator ? { indicator: createTabIndicator(templateIndicator) } : {})
    });
    await this.applyRuntimeContext(tabId, `Applying ${pluginId} metadata changes.`);
    return this.getTab(tabId);
  }

  async refreshRuntimeIndicators(windowId?: string): Promise<void> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("refreshRuntimeIndicators", [windowId]);
    return this.admitAction(undefined, () => this.refreshRuntimeIndicatorsNow(windowId));
  }

  private async refreshRuntimeIndicatorsNow(windowId?: string): Promise<void> {
    if (!this.runtimeContextResolver) {
      return;
    }
    const tabIds = windowId && this.workspace ? this.workspace.tabIdsForWindow(windowId) : this.listTabs().map((tab) => tab.id);
    for (const tabId of tabIds) {
      if (!this.tabs.has(tabId)) {
        continue;
      }
      const tab = this.getTab(tabId);
      const window = this.workspace?.findWindowForTab(tabId) ?? this.workspace?.getActiveWindow();
      const templateIndicator = await this.runtimeContextResolver.tabIndicatorFor(tab, window);
      if (templateIndicator && this.tabs.has(tabId)) {
        this.updateTab(tabId, { indicator: createTabIndicator(templateIndicator) });
      }
    }
  }

  private bindSession(tabId: string, session: PluginSession, templateIndicator?: TabIndicatorUpdate): Promise<unknown>[] {
    const allocationId = this.sessionIdentities.get(session);
    const allocation = allocationId ? this.sessionAllocations.get(allocationId) : undefined;
    if (!allocation || allocation.tabId !== tabId || allocation.session !== session || allocation.preparing)
      throw new Error("Session binding requires its original reserved allocation.");
    try { return this.bindAllocatedSession(tabId, session, templateIndicator); }
    catch (reason) {
      allocation.failure ??= { reason };
      throw reason;
    }
  }

  private bindAllocatedSession(tabId: string, session: PluginSession, templateIndicator?: TabIndicatorUpdate): Promise<unknown>[] {
    const agentInput = isAgentTab(session.tab) ? session.restoreInput?.() : undefined;
    this.assertCodexConversationAvailable(session.tab.pluginId, agentInput);
    if (agentInput) this.initialInputs.set(tabId, structuredClone(agentInput));
    this.sessions.set(tabId, session);
    if (!this.sessionTerminals.has(session)) {
      try { this.sessionTerminals.set(session, this.readSessionTerminal(session)); }
      catch (error) { this.recordTerminalAttachmentFailure(error, session); }
    }
    this.applicationRequests?.useSession(this, session);
    this.observationRevision++;
    const offersRecovery = !session.tab.ownerPluginId && this.plugins.get(session.tab.pluginId).panelKind === "terminal";
    const disposers: Array<() => void> = [];
    this.sessionDisposers.set(tabId, disposers);
    const statusDisposer = session.onStatusChange?.((status, statusMessage) => this.applySessionCallback(tabId, session, "update session status", () => {
      if (this.tabs.has(tabId) && this.sessions.get(tabId) === session) {
        const tab = this.getTab(tabId);
        if (offersRecovery && (status === "failed" || status === "completed") && session.hasExited?.()) {
          const update = this.recordRestoreFailure(tab, new PluginSessionMissingError(statusMessage ?? "The terminal process ended."), session);
          this.producerActions.add(update);
          void update.then(() => this.producerActions.delete(update), error => {
            this.producerActions.delete(update);
            this.recordSessionCallbackFailure(session, error, "describe ended terminal");
          });
          return;
        }
        const recovery = offersRecovery && (status === "failed" || status === "completed")
          ? { state: "unavailable" as const, message: statusMessage ?? "Terminal connection failed. Check the connection to recover this panel." }
          : undefined;
        this.updateTab(tabId, {
          status,
          statusMessage,
          recovery,
          indicator: indicatorForStatus(status, statusMessage)
        });
      }
    }));
    if (statusDisposer) {
      disposers.push(statusDisposer);
    }
    const nativeWorkDisposer = session.onNativeWorkChange?.(nativeWork => this.applySessionCallback(tabId, session, "update native work", () => {
      if (this.tabs.has(tabId) && this.sessions.get(tabId) === session && (!nativeWork || nativeWork.tabId === tabId)) {
        this.updateTab(tabId, { nativeWork: nativeWork ? structuredClone(nativeWork) : undefined });
      }
    }));
    if (nativeWorkDisposer) disposers.push(nativeWorkDisposer);
    const dataDisposer = session.onData?.((data) => this.applySessionCallback(tabId, session, "record terminal output", () => {
      const current = this.tabs.get(tabId);
      if (current && this.sessions.get(tabId) === session) {
        const recording = this.contextService.record(current, "terminal-output", data);
        if (!this.contextWrites.has(recording)) {
          this.contextWrites.add(recording);
          void recording.then(() => this.contextWrites.delete(recording), error => {
            this.contextWrites.delete(recording);
            this.recordSessionCallbackFailure(session, error, "record terminal output");
          });
        }
      }
    }));
    if (dataDisposer) {
      disposers.push(dataDisposer);
    }
    const current = session.snapshot();
    const nativeWork = session.nativeWork?.() ?? current.nativeWork;
    const status = current.status === "starting" ? "running" : current.status;
    const statusMessage = current.status === "starting" ? undefined : current.statusMessage;
    return this.updateTab(tabId, {
      status,
      statusMessage,
      nativeWork: nativeWork?.tabId === tabId ? structuredClone(nativeWork) : undefined,
      recovery: offersRecovery && status === "failed"
        ? { state: "unavailable", message: statusMessage ?? "Check the terminal connection to recover this panel." }
        : undefined,
      indicator: status === "running"
        ? createTabIndicator(templateIndicator ?? { color: "green", label: "OK", message: statusMessage ?? "Running." })
        : indicatorForStatus(status, statusMessage)
    });
  }

  private disposeSessionListeners(tabId: string): void {
    const failures: unknown[] = [], retained: Array<() => void> = [];
    for (const dispose of this.sessionDisposers.get(tabId) ?? []) {
      try { dispose(); }
      catch (error) { failures.push(error); retained.push(dispose); }
    }
    if (retained.length) {
      this.sessionDisposers.set(tabId, retained);
      const session = this.sessions.get(tabId), identity = session && this.sessionIdentities.get(session);
      const allocation = identity && this.sessionAllocations.get(identity);
      if (allocation) allocation.failure ??= { reason: failures[0] };
    } else this.sessionDisposers.delete(tabId);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Original session listeners failed to stop.");
  }

  private forwardTerminalOutput(tabId: string, session: PluginSession, data: string, listener: (data: string) => void): void {
    const receive = this.actionAdmission.getStore()?.active ? AsyncLocalStorage.bind(listener) : listener;
    this.applySessionCallback(tabId, session, "forward terminal output", () => receive(data));
  }

  private applySessionCallback(tabId: string, session: PluginSession, operation: string, apply: () => void): void {
    if (!this.tabs.has(tabId) || this.sessions.get(tabId) !== session) return;
    try {
      const callback = this.applicationRequests?.runSessionCallback(this, session, apply);
      if (!this.applicationRequests) apply();
      if (callback) void callback.catch(error => this.recordSessionCallbackFailure(session, error, operation));
    } catch (error) { this.recordSessionCallbackFailure(session, error, operation); }
  }

  private recordSessionCallbackFailure(session: PluginSession, reason: unknown, operation: string): void {
    const identity = this.sessionIdentities.get(session), allocation = identity && this.sessionAllocations.get(identity);
    if (allocation) allocation.failure ??= { reason };
    this.reportBackgroundError(reason, operation, session.tab.id);
  }

  private runSessionControl<T>(allocation: SessionAllocation | undefined, operation: () => T | Promise<T>): Promise<T> {
    if (this.disposed && !this.actionAdmission.getStore()?.active)
      return Promise.reject(new Error("Session store is disposed."));
    try {
      if (!allocation) throw new Error("Plugin control requires its original session allocation.");
      let result: Promise<T>;
      if (allocation.session) {
        this.assertCurrentApplicationSession(allocation.session);
        result = this.applicationRequests ? this.applicationRequests.runSessionCallback(this, allocation.session, operation) : Promise.resolve(operation());
      } else if (!allocation.preparing || !this.actionAdmission.getStore()?.active)
        throw new Error("Original plugin preparation context expired.");
      else result = Promise.resolve(operation());
      return result.catch(reason => { allocation.failure ??= { reason }; throw reason; });
    } catch (error) {
      if (allocation) allocation.failure ??= { reason: error };
      return Promise.reject(error);
    }
  }

  private applyPluginControl(tabId: string, operation: string, apply: () => void): void {
    try {
      this.assertProducerAdmission();
      apply();
    } catch (error) {
      if (!(error instanceof LifecycleAdmissionClosedError)) throw error;
      this.reportBackgroundError(error, operation, tabId);
    }
  }

  private createControls(tabId: string, allocation: SessionAllocation | undefined): PluginTabControls {
    return {
      setTabIndicator: (indicator) => {
        void this.runSessionControl(allocation, () => this.applyPluginControl(tabId, "update plugin indicator", () => { this.updateTabIndicator(tabId, indicator); }))
          .catch(error => this.reportBackgroundError(error, "update plugin indicator", tabId));
      },
      setRestoreInput: (input) => this.runSessionControl(allocation, () => this.admitAction(undefined, async () => {
        const tab = this.tabs.get(tabId);
        if (!tab) return;
        this.assertCodexConversationAvailable(tab.pluginId, input);
        const previous = this.initialInputs.get(tabId);
        this.initialInputs.set(tabId, structuredClone(input));
        this.persistSessions();
        await this.savedSessions?.flush();
        if (isAgentTab(tab) && input.codexExecutionId !== previous?.codexExecutionId)
          await this.runtimeContextResolver?.prepareExecution?.(tab);
      })),
      openSiblingTab: input => this.runSessionControl(allocation, () => this.openSiblingTab(tabId, input)),
      closeTab: (reason) => {
        void this.runSessionControl(allocation, () => {
          this.assertProducerAdmission();
          if (this.unpublishedTabIds.has(tabId)) {
            if (!this.preparedTabFailures.has(tabId)) {
              const detail = reason?.trim();
              this.preparedTabFailures.set(tabId, new Error(`Prepared tab ${tabId} closed before its workspace transaction committed${detail ? `: ${detail}` : "."}`));
            }
          } else if (this.tabs.has(tabId)) {
            return this.closeTab(tabId, { stopSession: false });
          }
        }).catch(error => this.reportBackgroundError(error, "close plugin tab", tabId));
      }
    };
  }

  private openSiblingTab(sourceTabId: string, input: { key: string; cwd: string; initialInput: Record<string, unknown> }): Promise<void> {
    const key = JSON.stringify([sourceTabId, input.key]);
    const opening = this.siblingOpenings.get(key);
    if (opening) return opening;
    const pending = this.admitAction(undefined, async () => {
      if (!input.key || input.key.length > 256) throw new Error("A bounded sibling tab identity is required.");
      for (const initialInput of this.initialInputs.values()) {
        const origin = initialInput?.cloudxSibling;
        if (isRecord(origin) && origin.sourceTabId === sourceTabId && origin.key === input.key) return;
      }
      const source = this.getTab(sourceTabId);
      if (source.ownerPluginId || this.unpublishedTabIds.has(sourceTabId)) throw new Error("Only published interactive tabs can open a sibling.");
      const window = this.workspace?.findWindowForTab(sourceTabId);
      const pane = window && listTabLayoutPanes(window.layout.root).find(pane => pane.tabIds.includes(sourceTabId));
      if (!window || !pane || !this.workspace) throw new Error("The source tab no longer has a workspace pane.");
      const tab = await this.prepareTab({
        pluginId: source.pluginId, cwd: input.cwd, windowId: window.id,
        initialInput: { ...input.initialInput, cloudxSibling: { sourceTabId, key: input.key } }
      });
      try {
        this.getTab(sourceTabId);
        await this.workspace.placeTabAndPublish({ tabId: tab.id, windowId: window.id, paneId: pane.id }, () => this.publishPreparedTab(tab.id));
      } catch (error) {
        await this.discardPreparedTab(tab.id);
        throw error;
      }
      await this.savedSessions?.flush();
      this.workspace.notifyChange();
    });
    this.siblingOpenings.set(key, pending);
    // Re-observing a receipt must neither repeat a failed launch nor reopen a closed child.
    void pending.catch(() => undefined);
    return pending;
  }

  private emitTabsChange(): Promise<unknown>[] {
    if (this.preservingSessions || this.restoring) return [];
    const cleanup: Promise<unknown>[] = [];
    const allocations = this.applicationRequests ? [] : [...this.sessions.keys()].map(tabId => this.currentSessionAllocation(tabId))
      .filter((allocation): allocation is SessionAllocation => allocation !== undefined && !allocation.domains.length);
    const retain = (work: Promise<unknown>) => {
      cleanup.push(work);
      for (const allocation of allocations) this.retainOrdinarySessionCleanup(allocation, work);
    };
    const saving = this.persistSessions();
    if (saving) retain(saving);
    const update: WorkspaceTabsUpdate = {
      type: "tabs",
      activeTabId: this.activeTabId,
      tabs: this.listTabs()
    };
    for (const listener of this.tabsListeners) {
      try {
        const work = listener(update);
        if (work instanceof Promise) {
          retain(work);
          const observed = ApplicationRequests.observePromise(work);
          if (observed !== work) void observed.catch(error => this.reportBackgroundError(error, "admit tab listener work", this.activeTabId ?? "workspace"));
          this.producerActions.add(work);
          void work.then(() => this.producerActions.delete(work), error => {
            this.producerActions.delete(work);
            this.reportBackgroundError(error, "notify tab listeners", this.activeTabId ?? "workspace");
          });
        }
      } catch (error) {
        const failure = Promise.reject(error);
        retain(failure);
        void ApplicationRequests.observePromise(failure).catch(() => {});
        void failure.catch(() => {});
        this.reportBackgroundError(error, "notify tab listeners", this.activeTabId ?? "workspace");
      }
    }
    return cleanup;
  }

  private async notifyExecutionEnded(tab: WorkspaceTab): Promise<void> {
    if (!isAgentTab(tab) || tab.ownerPluginId) return;
    const lineage = this.agentLineage(tab.id);
    const providerId = this.agentProvider(tab.id);
    if (lineage.executionId && providerId) await this.runtimeContextResolver?.executionEnded?.(tab, { ...lineage, providerId, executionId: lineage.executionId });
  }

  private persistSessions(): Promise<void> | undefined {
    if (!this.savedSessions || this.restoring || this.preservingSessions) return;
    const tabs = this.listTabs().filter(tab => !tab.ownerPluginId);
    const state = {
      version: 1 as const,
      activeTabId: tabs.some(tab => tab.id === this.activeTabId) ? this.activeTabId : undefined,
      sessions: tabs.map(tab => ({ tab, initialInput: isAgentTab(tab) ? this.initialInputs.get(tab.id) : this.sessions.get(tab.id)?.restoreInput?.() ?? this.initialInputs.get(tab.id) }))
    };
    const saving = this.savedSessions.save(state);
    void saving.catch(error => this.reportBackgroundError(error, "persist open tabs", "workspace"));
    return saving;
  }

  private reportBackgroundError(error: unknown, operation: string, tabId: string): void {
    try {
      this.backgroundErrorReporter(error, { operation, tabId });
    } catch (reporterError) {
      reportSessionBackgroundError(reporterError, { operation: `report failure to ${operation}`, tabId });
    }
  }

  private resolveRequestWindow(request: StartTabRequest): WorkspaceWindow | undefined {
    if (!this.workspace) {
      return undefined;
    }
    return request.windowId ? this.workspace.getWindow(request.windowId) : this.workspace.getActiveWindow();
  }

  private async executeWorkspaceControlAction(action: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (action === "switch_tab") {
      const tab = this.findTabForSwitch(input);
      this.setActiveTab(tab.id);
      return { activeTabId: tab.id, title: tab.title };
    }
    if (action === "create_tab") {
      if (!this.hooks) {
        throw new Error("Workspace tab creation hook is not available.");
      }
      const targetPluginId = requireString(input.targetPluginId, "targetPluginId");
      const cwd = typeof input.cwd === "string" && input.cwd.trim() ? normalizeVoiceCwd(input.cwd) : undefined;
      const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined;
      const createDirectory = typeof input.createDirectory === "boolean" ? input.createDirectory : false;
      const initialInput = typeof input.url === "string" && input.url.trim() ? { url: input.url.trim() } : undefined;
      return this.hooks.call("workspace.tabs.create", {
        pluginId: targetPluginId,
        cwd,
        title,
        createDirectory,
        initialInput,
        windowId: requireString(input.windowId, "windowId"),
        paneId: requireString(input.paneId, "paneId"),
        newPane: input.newPane === true,
        splitDirection: input.splitDirection === "column" ? "column" : "row"
      }, { caller: { kind: "voice" } });
    }
    if (action === "select_pane") {
      return {
        layoutInstruction: {
          type: "select_pane",
          paneId: requireString(input.paneId, "paneId")
        }
      };
    }
    if (action === "split_pane") {
      return {
        layoutInstruction: {
          type: "split_pane",
          paneId: typeof input.paneId === "string" && input.paneId.trim() ? input.paneId.trim() : undefined,
          splitDirection: input.splitDirection === "column" ? "column" : "row"
        }
      };
    }
    if (action === "switch_window") {
      if (!this.workspace) {
        throw new Error("Workspace windows are not available.");
      }
      const window = await this.findWindowForSwitch(input);
      await this.workspace.selectWindow(window.id);
      return {
        activeWindowId: window.id,
        window,
        layoutInstruction: {
          type: "select_window",
          windowId: window.id
        }
      };
    }
    throw new Error(`Unsupported workspace control action: ${action}`);
  }

  private async findWindowForSwitch(input: Record<string, unknown>) {
    if (!this.workspace) {
      throw new Error("Workspace windows are not available.");
    }
    const workspace = await this.workspace.state(() => ({ tabs: this.listTabs(), activeTabId: this.activeTabId }));
    const windowId = typeof input.windowId === "string" && input.windowId.trim() ? input.windowId.trim() : undefined;
    if (windowId) {
      const window = workspace.windows.find((candidate) => candidate.id === windowId);
      if (!window) {
        throw new Error(`Unknown workspace window: ${windowId}`);
      }
      return window;
    }
    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim().toLowerCase() : undefined;
    if (title) {
      const exact = workspace.windows.find((window) => window.name.toLowerCase() === title);
      if (exact) {
        return exact;
      }
      const partial = workspace.windows.filter((window) => window.name.toLowerCase().includes(title));
      if (partial.length === 1) {
        return partial[0]!;
      }
      if (partial.length > 1) {
        throw new Error(`Multiple windows match: ${title}`);
      }
    }
    const context = typeof input.context === "string" && input.context.trim() ? input.context.trim() : undefined;
    if (context) {
      const search = await this.workspace.search(context, this.listTabs(), await this.sessionTextByTabId());
      const match = search.matches[0];
      if (match) {
        return match.window;
      }
    }
    throw new Error("Window switch requires windowId, title, or context.");
  }

  async sessionTextByTabId(): Promise<Map<string, string>> {
    if (ApplicationRequests.ownerScopeRequired(this)) return this.runApplication("sessionTextByTabId", []);
    const entries = await Promise.all(
      Array.from(this.sessions.entries()).map(async ([tabId, session]) => {
        const voiceContext = await session.voiceContext();
        const tab = this.getTab(tabId);
        const history = await this.contextService.read(tab);
        return [
          tabId,
          [voiceContext.summary, voiceContext.visibleText, voiceContext.currentPath, voiceContext.recentOutput, history].filter(Boolean).join("\n")
        ] as const;
      })
    );
    return new Map(entries);
  }

  private resolvePluginHookTargetTabId(pluginId: string, targetTabId?: string, fallbackTabId?: string): string | undefined {
    if (targetTabId) {
      if (this.sessions.has(targetTabId)) {
        return targetTabId;
      }
      throw new Error(`Unknown tab for hook target: ${targetTabId}`);
    }
    if (fallbackTabId) {
      const fallbackSession = this.sessions.get(fallbackTabId);
      if (fallbackSession?.tab.pluginId === pluginId) {
        return fallbackTabId;
      }
    }
    const matchingTabs = this.listTabs().filter((tab) => tab.pluginId === pluginId);
    if (matchingTabs.length === 1) {
      return matchingTabs[0]!.id;
    }
    return undefined;
  }

  private createAppContext(pluginId: string, tabId: string, allocation: SessionAllocation | undefined): CloudxAppContext {
    return {
      callHook: <T extends Record<string, unknown> = Record<string, unknown>>(hookId: HookId, input = {}) => this.runSessionControl(allocation, () => this.admitAction(this.actionAdmission.getStore()?.signal, async (signal) => {
        if (!this.hooks) {
          throw new Error("Hook registry is not available.");
        }
        return this.hooks.call(hookId, input, {
          caller: { kind: "plugin", pluginId, tabId },
          activeTabId: this.activeTabId,
          signal
        }) as Promise<T>;
      })),
      callTabHook: <T extends Record<string, unknown> = Record<string, unknown>>(targetTabId: string, hookId: HookId, input = {}) => this.runSessionControl(allocation, () => this.admitAction(this.actionAdmission.getStore()?.signal, async (signal) => {
        if (!this.hooks) {
          throw new Error("Hook registry is not available.");
        }
        return this.hooks.call(hookId, input, {
          caller: { kind: "plugin", pluginId, tabId },
          targetTabId,
          targetTab: this.tabs.get(targetTabId),
          activeTabId: this.activeTabId,
          signal
        }) as Promise<T>;
      })),
      emitTrigger: (triggerId, payload = {}) => this.runSessionControl(allocation, () => this.admitAction(undefined, async () => {
        if (this.disposed && !this.actionAdmission.getStore()?.active) {
          throw new Error("Session store is disposed.");
        }
        if (!this.triggers) {
          throw new Error("Trigger registry is not available.");
        }
        const emission = this.triggers.emit(triggerId, payload, { kind: "plugin", pluginId, tabId });
        this.triggerEmissions.add(emission);
        try {
          return await emission;
        } finally {
          this.triggerEmissions.delete(emission);
        }
      })),
      getConfig: () => this.configProvider.getPluginConfig(pluginId),
      getTab: () => {
        if (!allocation || allocation.session && this.sessions.get(tabId) !== allocation.session ||
          !allocation.session && (!allocation.preparing || !this.actionAdmission.getStore()?.active))
          throw new Error("Plugin tab access requires its original current allocation.");
        return this.getTab(tabId);
      }
    };
  }

  private findTabForSwitch(input: Record<string, unknown>): WorkspaceTab {
    if (typeof input.tabId === "string" && input.tabId.trim()) {
      return this.getTab(input.tabId.trim());
    }
    if (typeof input.title !== "string" || !input.title.trim()) {
      throw new Error("switch_tab requires tabId or title.");
    }
    const title = input.title.trim().toLowerCase();
    const exact = this.listTabs().find((tab) => tab.title.toLowerCase() === title);
    if (exact) {
      return exact;
    }
    const partial = this.listTabs().filter((tab) => tab.title.toLowerCase().includes(title));
    if (partial.length === 1) {
      return partial[0]!;
    }
    if (partial.length > 1) {
      throw new Error(`switch_tab title is ambiguous: ${input.title}`);
    }
    throw new Error(`No tab matches title: ${input.title}`);
  }

  private resolveVoiceTargetTabId(action: VoiceAction, fallbackTabId?: string): string | undefined {
    if (action.targetTabId && this.sessions.has(action.targetTabId)) {
      return action.targetTabId;
    }
    const fallback = fallbackTabId ?? this.activeTabId;
    if (action.targetTabId) {
      const pluginId = action.targetTabId;
      if (fallback) {
        const fallbackSession = this.sessions.get(fallback);
        if (fallbackSession?.tab.pluginId === pluginId) {
          return fallback;
        }
      }
      const matchingTabs = this.listTabs().filter((tab) => tab.pluginId === pluginId);
      if (matchingTabs.length === 1) {
        return matchingTabs[0]!.id;
      }
    }
    return fallback;
  }
}

function composeAbortSignals(caller: AbortSignal | undefined, shutdown: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(caller?.reason);
  const abortFromShutdown = () => controller.abort(shutdown.reason);
  if (caller?.aborted) {
    abortFromCaller();
  } else if (shutdown.aborted) {
    abortFromShutdown();
  } else {
    caller?.addEventListener("abort", abortFromCaller, { once: true });
    shutdown.addEventListener("abort", abortFromShutdown, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      caller?.removeEventListener("abort", abortFromCaller);
      shutdown.removeEventListener("abort", abortFromShutdown);
    }
  };
}

async function drainPromises(promises: { size: number; values(): IterableIterator<Promise<unknown>> }): Promise<void> {
  while (promises.size > 0) {
    await Promise.allSettled(promises.values());
  }
}

function defaultVoiceInput(action: PluginActionDefinition, transcript: string): Record<string, unknown> | undefined {
  const properties = action.inputSchema.properties ?? {};
  const input: Record<string, unknown> = {};
  if (properties.text?.type === "string") {
    input.text = transcript;
  }
  if (properties.submit?.type === "boolean") {
    input.submit = true;
  }

  for (const required of action.inputSchema.required ?? []) {
    if (!(required in input)) {
      return undefined;
    }
  }
  return input;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function normalizeVoiceCwd(cwd: string): string {
  const normalized = cwd.trim().toLowerCase();
  if (normalized === "home" || normalized === "my home" || normalized === "$home") {
    return "~";
  }
  if (normalized === "current" || normalized === "current directory" || normalized === "active directory") {
    return ".";
  }
  return cwd;
}

function createTabIndicator(update: TabIndicatorUpdate, updatedAt = new Date().toISOString()): TabIndicator {
  return { ...update, updatedAt };
}

function defaultTabTitle(plugin: WorkspacePlugin, cwd: string, initialInput?: Record<string, unknown>): string {
  const context = plugin.defaultTitleContext?.({ cwd, initialInput })?.trim() || path.basename(cwd) || plugin.displayName;
  return `${plugin.acronym} - ${context}`;
}

function indicatorForStatus(status: WorkspaceTab["status"], message?: string): TabIndicator {
  if (status === "failed") {
    return createTabIndicator({ color: "red", label: "Failed", message });
  }
  if (status === "waiting_approval") {
    return createTabIndicator({ color: "yellow", label: "Needs attention", message });
  }
  if (status === "completed") {
    return createTabIndicator({ color: "yellow", label: "Completed", message });
  }
  if (status === "stopped") {
    return createTabIndicator({ color: "yellow", label: "Stopped", message });
  }
  return createTabIndicator({ color: "green", label: "OK", message });
}

function readPluginMetadata(value: unknown): PluginMetadataMap {
  if (!isPlainObject(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value)
      .map(([pluginId, metadata]) => [pluginId, isPlainObject(metadata) ? { ...metadata } : undefined] as const)
      .filter((entry): entry is readonly [string, PluginMetadata] => Boolean(entry[1]))
  );
}

function mergePluginMetadata(current: PluginMetadataMap | undefined, pluginId: string, metadata: PluginMetadata | null): PluginMetadataMap {
  const next: PluginMetadataMap = { ...(current ?? {}) };
  if (metadata === null) {
    delete next[pluginId];
    return next;
  }
  next[pluginId] = { ...metadata };
  return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codexConversationForInput(pluginId: string, input: Record<string, unknown> | undefined, selected?: string): string | undefined {
  if (pluginId !== AGENT_TERMINAL_PLUGIN_ID || readAgentSelection(input?.agent)?.providerId === "claude") return undefined;
  if (selected) return selected.trim().toLowerCase();
  const resume = input?.resume;
  return isRecord(resume) && resume.mode === "session" && typeof resume.sessionId === "string" ? resume.sessionId.trim().toLowerCase() : undefined;
}

function addCodexConversationReferences(references: Set<string>, tab: WorkspaceTab, input: Record<string, unknown> | undefined): void {
  if (!isAgentTab(tab)) return;
  for (const id of [tab.nativeWork?.threadId, tab.recovery?.conversationId, codexConversationForInput(tab.pluginId, input)]) {
    if (id) references.add(id.trim().toLowerCase());
  }
}

// The provider's turn receipt is authoritative. Without one, a terminal that
// has gone quiet after its last input counts as idle.
function isIdleAgent(session: PluginSession): boolean {
  const state = session.snapshot?.().state;
  if (state?.turn === "running") return false;
  if (state?.turn === "idle") return true;
  const readiness = state?.readiness;
  return Boolean(readiness && typeof readiness === "object" && (readiness as Record<string, unknown>).state === "ready");
}

function sameOptionalAttachment(left: TerminalBrokerAttachment | null, right: TerminalBrokerAttachment | null): boolean {
  return left === null || right === null ? left === right : sameTerminalBrokerAttachment(left, right);
}
