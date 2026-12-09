import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import { WorkspaceCommandService } from "../workspace/WorkspaceCommandService.js";
import { SessionStore, type SessionApplicationReceiver } from "../sessionStore.js";
import type { PluginSession } from "@cloudx/plugin-api";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import type { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { canonicalJson } from "../../../../scripts/release/manifest.mjs";
import type { InstallationState, ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertApplicationRequest, assertApplicationConsumers, isRoutineApplicationReadTarget, routineApplicationReadTarget, type ApplicationRequestBinding, type ApplicationCompletion, type ApplicationConsumerReference, type RoutineApplicationRead } from "../../../../scripts/release/application-request.mjs";
import { ApplicationDependencies, assertApplicationDependencyRequest, assertApplicationSessionDependency, type ApplicationDependencyCommand, type ApplicationDependencyRequest, type ApplicationDependencyResult, type ApplicationSessionConsumer, type ApplicationSessionDependency } from "../../../../scripts/release/application-dependencies.mjs";
import { OriginalApplicationDependencyClient } from "../../../../scripts/release/application-dependency-channel.mjs";

const applyApplicationDependencies = ApplicationDependencies.prototype.apply;
const applyOriginalApplicationDependencies = OriginalApplicationDependencyClient.prototype.apply;
const assertApplicationDependencyJournal = ApplicationDependencies.prototype.assertJournal;

interface ReadProducer {
  target: RoutineApplicationRead;
  handler: Function;
  sessions?: { bound: BoundOwner<SessionStore>; domains: Array<{ domain: LifecycleDomainAdmission; domainId: string; ownerInstanceId: string; generation: string }> };
}
interface Call { active: boolean; request: AcceptedRequest; workspace?: WorkspaceLayoutStore; producer?: SessionStore | WorkspaceCommandService; read?: ReadProducer }
type Receiver = { store: SessionStore; session: SessionApplicationReceiver } | { socket: ApplicationWebSocket; request: AcceptedRequest };
interface BoundOwner<T> { owner: T; methods: Map<string, Function>; domains: Set<LifecycleDomainAdmission> }
interface AcceptedRequest {
  original: IncomingMessage;
  binding: Readonly<ApplicationRequestBinding>;
  root: Call;
  pending: Set<Promise<unknown>>;
  observed: WeakSet<Promise<unknown>>;
  receivers: Map<object, Receiver>;
  retained: Set<string>;
  failure?: { reason: unknown };
  workspaceOwnerFault?: Error;
  ownerFault?: Error;
  components?: readonly string[];
  joined?: Promise<void>;
  completion?: Promise<void>;
  owner: ApplicationRequests;
  local: "pending" | "joined";
  unconverted?: boolean;
  workspace?: WorkspaceLayoutStore;
  produced?: boolean;
  read?: ReadProducer;
  readFinished?: boolean;
  ownershipRead?: { store: SessionStore; tabId: string };
  prepared?: boolean;
  offer?: Readonly<ApplicationCompletion>;
}

/** Original request-local work. Local completion never releases remote or writer custody. */
export class ApplicationRequests {
  private static readonly context = new AsyncLocalStorage<Call>();
  private static readonly callbacks = new AsyncLocalStorage<{ owner: ApplicationRequests; store: SessionStore; receiver: SessionApplicationReceiver }>();
  private readonly original = new WeakMap<object, AcceptedRequest>();
  private readonly accepted = new Map<string, AcceptedRequest>();
  private pending = 0;
  private sessions?: BoundOwner<SessionStore>;
  private commands?: BoundOwner<WorkspaceCommandService>;
  private readonly sockets = new WeakMap<ApplicationWebSocket, AcceptedRequest>();
  private readonly socketDependencyWrites = new WeakMap<ApplicationWebSocket, Promise<void>>();
  private readonly sessionDependencyWrites = new Map<string, Promise<unknown>>();
  private readonly sessionPreparations = new WeakMap<PluginSession, Promise<unknown>>();
  private readonly reads = new Map<RoutineApplicationRead, ReadProducer>();
  private readonly dependencies?: ApplicationDependencies | OriginalApplicationDependencyClient;
  private readonly sessionReservations = new Map<string, ApplicationSessionConsumer>();
  private readonly unresolvedReservations = new Set<string>();
  private workspace?: { owner: WorkspaceLayoutStore; path: string; domain: LifecycleDomainAdmission; persist: WorkspaceLayoutStore["persistDurably"]; readState: WorkspaceLayoutStore["state"]; readStatus: WorkspaceLayoutStore["persistenceStatus"] };

  constructor(private readonly journal: Pick<ReleaseJournal, "readExisting"> & Partial<Pick<ReleaseJournal, "withTransaction">>, dependencies?: ApplicationDependencies | OriginalApplicationDependencyClient) {
    if (dependencies !== undefined) {
      this.assertDependencyOwner(dependencies);
      if (Object.getPrototypeOf(dependencies) === ApplicationDependencies.prototype)
        assertApplicationDependencyJournal.call(dependencies as ApplicationDependencies, journal as Pick<ReleaseJournal, "withTransaction">);
      this.dependencies = dependencies;
    } else if (journal.withTransaction) this.dependencies = new ApplicationDependencies(journal as Pick<ReleaseJournal, "withTransaction">);
  }

  accept(request: IncomingMessage, web: { generation: string; manifestDigest: string }): void {
    const binding = assertApplicationRequest(this.journal, request, web);
    this.journal.readExisting(state => {
      if (state.leases[`ingress:${binding.requestId}`]?.applicationCompletion)
        throw new Error("Original application completion has already been checkpointed.");
    });
    if (this.original.has(request) || this.accepted.has(binding.requestId) || this.accepted.size >= 1024)
      throw new Error("Original application request is replayed or its retained-work budget is exhausted.");
    const accepted: AcceptedRequest = { original: request, binding, root: undefined!, pending: new Set(), observed: new WeakSet(), receivers: new Map(), retained: new Set(), owner: this, local: "pending" };
    accepted.root = { active: true, request: accepted };
    accepted.components = this.journal.readExisting(state => {
      const components = state.leases[`ingress:${binding.requestId}`]?.components;
      return Array.isArray(components) ? Object.freeze([...components]) : undefined;
    });
    this.original.set(request, accepted);
    this.accepted.set(binding.requestId, accepted);
  }

  enter(request: IncomingMessage, next: () => void): void {
    const accepted = this.requireOriginal(request);
    if (!accepted.root.active) throw new Error("Original application request context expired.");
    const caller = ApplicationRequests.context.getStore();
    if (caller?.active && caller.request !== accepted) caller.request.unconverted = true;
    ApplicationRequests.context.run(accepted.root, next);
  }

  has(request: object): boolean { return this.original.has(request); }

  static track<T>(operation: () => Promise<T>): Promise<T> {
    return this.trackOperation(operation, false);
  }

  private static trackOperation<T>(operation: () => Promise<T>, convertedRead: boolean): Promise<T> {
    const call = this.context.getStore();
    if (!call) return operation();
    const accepted = call.request;
    if (!call.active)
      return Promise.reject(new Error("Original application request context expired."));
    // The exact producer promise is reserved before its first effect microtask.
    if (accepted.owner.pending >= 1024) {
      const reason = new Error("Original application producer budget is exhausted.");
      accepted.failure ??= { reason };
      return Promise.reject(reason);
    }
    if (!convertedRead && (call.read || !call.workspace && !call.producer)) accepted.unconverted = true;
    const child = { active: true, request: accepted, workspace: call.workspace, producer: call.producer, read: call.read };
    accepted.owner.pending++;
    const result = this.context.run(child, () => Promise.resolve().then(operation));
    accepted.pending.add(result);
    accepted.observed.add(result);
    void result.then(
      () => { child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
      reason => { accepted.failure ??= { reason }; child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
    );
    return result;
  }

  /** Join the actual owner-allocated promise, including a shared output batch, once. */
  static observePromise<T>(work: Promise<T>): Promise<T> {
    const call = this.context.getStore();
    if (!call) return work;
    const accepted = call.request;
    if (accepted.observed.has(work)) return work;
    if (call.read) accepted.unconverted = true;
    if (!call.active || accepted.owner.pending >= 1024) {
      const error = new Error("Original application effect context or producer budget is unavailable.");
      accepted.failure ??= { reason: error };
      return Promise.reject(error);
    }
    accepted.observed.add(work);
    accepted.pending.add(work); accepted.owner.pending++;
    const settled = () => { accepted.pending.delete(work); accepted.owner.pending--; };
    void work.then(settled, reason => { accepted.failure ??= { reason }; settled(); });
    return work;
  }

  static trackDomains<T>(domains: readonly LifecycleDomainAdmission[], operation: () => Promise<T>): Promise<T> {
    const call = this.context.getStore();
    if (call?.producer) {
      const bound = call.producer === call.request.owner.sessions?.owner ? call.request.owner.sessions : call.request.owner.commands;
      if (!bound || domains.some(domain => !bound.domains.has(domain))) call.request.unconverted = true;
    }
    const readDomain = call?.read?.target === "/api/workspace" ? call.request.owner.workspace?.domain : undefined;
    const sessions = call?.read?.target === "/api/tabs/:tabId/ownership" ? call.read.sessions?.bound : undefined;
    const convertedRead = Boolean(domains.length === 1 && (readDomain && domains[0] === readDomain ||
      sessions && call?.producer === sessions.owner && sessions.domains.has(domains[0]!) && domains[0]!.snapshot().domainId === "sessions"));
    if (call?.read && !convertedRead) call.request.unconverted = true;
    return this.trackOperation(operation, convertedRead);
  }

  routineRead<HandlerArguments extends unknown[], T>(target: RoutineApplicationRead, handler: (...handlerArguments: HandlerArguments) => Promise<T>): (...handlerArguments: HandlerArguments) => Promise<T> {
    if (!isRoutineApplicationReadTarget(target) || this.reads.has(target) || ApplicationRequests.context.getStore())
      throw new Error("An original routine read handler must be registered once.");
    const sessions = target === "/api/tabs/:tabId/ownership" ? this.sessions : undefined;
    const producer: ReadProducer = Object.freeze({ target, handler,
      sessions: sessions ? { bound: sessions, domains: [...sessions.domains].map(domain => {
        const { domainId, ownerInstanceId, generation } = domain.snapshot();
        return { domain, domainId, ownerInstanceId, generation };
      }) } : undefined,
    });
    this.reads.set(target, producer);
    return (...handlerArguments) => {
      const call = ApplicationRequests.context.getStore();
      if (!call?.active || call.request.owner !== this || call !== call.request.root || call.request.read) {
        if (call?.request.owner === this) call.request.unconverted = true;
        throw new Error("The original routine read handler invocation is required.");
      }
      const accepted = this.requireBinding(call.request.binding);
      if (routineApplicationReadTarget(accepted.binding) !== target)
        return ApplicationRequests.track(() => handler(...handlerArguments));
      accepted.read = producer;
      return ApplicationRequests.context.run({ ...call, read: producer }, () => ApplicationRequests.trackOperation(async () => {
        this.assertReadOwner(accepted);
        const result = await handler(...handlerArguments);
        this.assertReadOwner(accepted);
        if (target === "/api/tabs/:tabId/ownership" && !accepted.ownershipRead) accepted.unconverted = true;
        else accepted.readFinished = true;
        return result;
      }, true));
    };
  }

  private assertReadOwner(accepted: AcceptedRequest): void {
    const producer = accepted.read;
    if (!producer || this.reads.get(producer.target) !== producer)
      throw new Error("The original registered routine read producer changed.");
    if (producer.target === "/api/workspace") {
      this.assertWorkspaceOwner(accepted);
      const workspace = this.workspace;
      if (!workspace || workspace.readState !== WorkspaceLayoutStore.prototype.state || workspace.owner.state !== workspace.readState ||
        workspace.readStatus !== WorkspaceLayoutStore.prototype.persistenceStatus || workspace.owner.persistenceStatus !== workspace.readStatus) {
        accepted.workspaceOwnerFault ??= new Error("Original workspace read owner changed.");
        throw accepted.workspaceOwnerFault;
      }
    }
    if (producer.target === "/api/tabs/:tabId/ownership") {
      const sessions = producer.sessions;
      if (!sessions || this.sessions !== sessions.bound || Object.getPrototypeOf(sessions.bound.owner) !== SessionStore.prototype ||
        sessions.bound.methods.get("tabOwnershipAvailability") !== SessionStore.prototype.tabOwnershipAvailability ||
        sessions.domains.some(({ domain, domainId, ownerInstanceId, generation }) => {
          const current = domain.snapshot();
          return !sessions.bound.domains.has(domain) || current.domainId !== domainId || current.ownerInstanceId !== ownerInstanceId || current.generation !== generation;
        }) || accepted.ownershipRead && (accepted.ownershipRead.store !== sessions.bound.owner ||
          accepted.binding.target !== `/api/tabs/${accepted.ownershipRead.tabId}/ownership`)) {
        accepted.ownerFault ??= new Error("Original ownership read SessionStore or lifecycle domains changed.");
        throw accepted.ownerFault;
      }
      this.assertBoundOwner(sessions.bound);
    }
  }

  static ownerScopeRequired(owner: object): boolean {
    const call = this.context.getStore();
    return Boolean(call && (call.producer !== owner || call.read && !call.active));
  }

  bindSessions(owner: SessionStore, domains: LifecycleDomainAdmission[]): void {
    if (this.sessions || Object.getPrototypeOf(owner) !== SessionStore.prototype)
      throw new Error("The original SessionStore must be bound once.");
    this.sessions = this.bindOwner(owner, SessionStore.prototype, domains);
  }

  bindCommands(owner: WorkspaceCommandService, domains: LifecycleDomainAdmission[]): void {
    if (this.commands || Object.getPrototypeOf(owner) !== WorkspaceCommandService.prototype)
      throw new Error("The original workspace command owner must be bound once.");
    this.commands = this.bindOwner(owner, WorkspaceCommandService.prototype, domains);
  }

  private bindOwner<T extends object>(owner: T, prototype: T, domains: LifecycleDomainAdmission[]): BoundOwner<T> {
    const methods = new Map(Object.getOwnPropertyNames(prototype).filter(key => key !== "constructor" && typeof (prototype as any)[key] === "function").map(key => [key, (prototype as any)[key]]));
    const snapshots = domains.map(domain => domain.snapshot());
    if (domains.length !== 2 || new Set(snapshots.map(domain => domain.domainId)).size !== 2 ||
      snapshots.some(domain => !["workspace", "sessions"].includes(domain.domainId)) ||
      snapshots[0].generation !== snapshots[1].generation)
      throw new Error("Original workspace and session domains are required.");
    return { owner, methods, domains: new Set(domains) };
  }

  runSession<T>(owner: SessionStore, method: string, args: unknown[]): Promise<T> {
    const converted = ["createTab", "prepareTab", "discardPreparedTab", "executePluginAction", "closeTab", "recoverTab", "switchAgent", "restartTab", "updateTabPluginMetadata", "refreshRuntimeIndicators", "applyRuntimeContext", "applyRuntimeContexts", "prepareApplicationSession", "attachTerminal"];
    if (!converted.includes(method) && !this.isOwnershipRead(owner, method, args)) {
      if (!["withAppServerContext", "conversationContextDirectory", "restore", "tabOwnershipAvailability", "previewTabOwnership", "reconcileTabOwnership", "withInactiveDirectory", "reconcileFailedPreparation", "withCodexConversationRetirement", "flush", "snapshot", "buildVoiceContext", "executeVoiceAction", "executePluginHook", "restartTabs", "sessionTextByTabId"].includes(method))
        return Promise.reject(new Error("The original session producer method is required."));
      const call = ApplicationRequests.context.getStore();
      if (call) call.request.unconverted = true;
    }
    return this.invokeOwner(this.sessions, owner, method, args);
  }

  runCommand<T>(owner: WorkspaceCommandService, method: string, args: unknown[]): Promise<T> {
    if (!["createTab", "applyLayoutTemplate", "updateWindow", "updateWindowMetadata", "deleteWindow"].includes(method))
      return Promise.reject(new Error("The original workspace command method is required."));
    return this.invokeOwner(this.commands, owner, method, args);
  }

  private invokeOwner<T>(bound: BoundOwner<any> | undefined, owner: object, method: string, args: unknown[]): Promise<T> {
    const call = ApplicationRequests.context.getStore();
    if (!call?.active || call.request.owner !== this || bound?.owner !== owner || !bound.methods.has(method))
      return Promise.reject(new Error("The original registered application producer is required."));
    const ownershipRead = this.isOwnershipRead(owner, method, args);
    if (call.read && !ownershipRead) call.request.unconverted = true;
    this.assertBoundOwner(bound);
    return ApplicationRequests.context.run({ ...call, producer: owner as SessionStore | WorkspaceCommandService }, () => ApplicationRequests.trackOperation(async () => {
      this.assertBoundOwner(bound);
      if (ownershipRead) this.assertReadOwner(call.request);
      const invoke = async () => {
        const value = await bound.methods.get(method)!.apply(owner, args);
        this.assertBoundOwner(bound);
        if (ownershipRead) {
          call.request.ownershipRead = { store: owner as SessionStore, tabId: args[0] as string };
          this.assertReadOwner(call.request);
        } else call.request.produced = true;
        return value;
      };
      if (method !== "tabOwnershipAvailability" && bound === this.sessions && typeof args[0] === "string") {
        const session = (owner as SessionStore).listTabs().some(tab => tab.id === args[0])
          ? ApplicationRequests.context.exit(() => (owner as SessionStore).getSession(args[0] as string)) : undefined;
        if (session) {
          if (method === "prepareApplicationSession") return this.prepareSessionReceiver(owner as SessionStore, session, invoke);
          await this.prepareSessionReceiver(owner as SessionStore, session, () => (owner as SessionStore).prepareApplicationReceiver(session));
        }
      }
      return invoke();
    }, ownershipRead));
  }

  private async prepareSessionReceiver<T>(owner: SessionStore, session: PluginSession, prepare: () => Promise<T>): Promise<T> {
    const previous = this.sessionPreparations.get(session) ?? Promise.resolve();
    const work = previous.then(async () => {
      if (this.sessions?.owner !== owner) throw new Error("Original session receiving owner changed.");
      this.assertBoundOwner(this.sessions);
      owner.assertCurrentApplicationSession(session);
      const result = await prepare();
      this.assertBoundOwner(this.sessions);
      const receiver = owner.applicationReceiver(session);
      if (!receiver) throw new Error("The original current session receiving allocation is unavailable.");
      this.journal.readExisting(state => this.assertSessionLease(receiver, receiver.components, state));
      return result;
    });
    this.sessionPreparations.set(session, work);
    try { return await work; }
    finally {
      if (this.sessionPreparations.get(session) === work) this.sessionPreparations.delete(session);
    }
  }

  private isOwnershipRead(owner: object, method: string, args: unknown[]): boolean {
    const call = ApplicationRequests.context.getStore();
    return Boolean(call?.active && call.request.owner === this && call.read?.target === "/api/tabs/:tabId/ownership" &&
      this.reads.get(call.read.target) === call.read && this.sessions?.owner === owner && method === "tabOwnershipAvailability" &&
      args.length === 1 && typeof args[0] === "string" && routineApplicationReadTarget(call.request.binding) === call.read.target &&
      call.request.binding.target === `/api/tabs/${args[0]}/ownership`);
  }

  private assertBoundOwner(bound: BoundOwner<any>): void {
    for (const [name, original] of bound.methods)
      if (bound.owner[name] !== original) {
        const accepted = ApplicationRequests.context.getStore()?.request;
        const fault = new Error("Original application producer owner changed.");
        if (accepted?.owner === this) accepted.ownerFault ??= fault;
        throw fault;
      }
  }

  async reserveSession(owner: SessionStore, tabId: string, allocationId: string): Promise<{ leaseId: string; components: string[] } | undefined> {
    const call = ApplicationRequests.context.getStore();
    if (!call) return undefined;
    if (!call.active || call.request.owner !== this || this.sessions?.owner !== owner)
      throw new Error("The original session reservation scope is required.");
    this.assertBoundOwner(this.sessions);
    const previous = this.sessionDependencyWrites.get(allocationId) ?? Promise.resolve();
    const work = previous.then(async () => {
      if (!call.active || call.request.owner !== this || this.sessions?.owner !== owner)
        throw new Error("The original session reservation scope is required.");
      this.assertBoundOwner(this.sessions);
      const accepted = this.requireBinding(call.request.binding);
      if (this.unresolvedReservations.has(allocationId)) throw new Error("Original session dependency reservation is unresolved.");
      const consumer = { ...this.sessionConsumer(owner, tabId, allocationId), leaseId: `application-session:${allocationId}` };
      this.sessionReservations.set(allocationId, consumer);
      const request = this.journal.readExisting(state => this.dependencyRequest(accepted, state));
      try {
        const result = await this.write({ kind: "reserve-session", request, receiver: consumer });
        if (!result || result.leaseId !== consumer.leaseId) throw new Error("Original session dependency reservation result changed.");
        this.requireBinding(accepted.binding);
        this.assertBoundOwner(this.sessions);
        if (!call.active || !isDeepStrictEqual(consumer, { ...this.sessionConsumer(owner, tabId, allocationId), leaseId: consumer.leaseId }))
          throw new Error("Original session receiving owner changed.");
        this.journal.readExisting(state => assertApplicationSessionDependency(state, { consumer, components: result.components }));
        return result;
      } catch (error) {
        this.unresolvedReservations.add(allocationId);
        throw error;
      }
    });
    this.sessionDependencyWrites.set(allocationId, work);
    try { return await work; }
    finally {
      if (this.sessionDependencyWrites.get(allocationId) === work) this.sessionDependencyWrites.delete(allocationId);
    }
  }

  async cancelUnstartedSession(owner: SessionStore, allocationId: string): Promise<void> {
    const call = ApplicationRequests.context.getStore();
    if (!call) {
      if (this.sessions?.owner !== owner) throw new Error("The original unstarted session owner is required.");
      this.assertBoundOwner(this.sessions);
      owner.assertUnstartedApplicationReceiver(allocationId);
      this.journal.readExisting(state => {
        if (state.leases[`application-session:${allocationId}`]) throw new Error("Original session dependency reservation remains held.");
      });
      return;
    }
    if (!call?.active || call.request.owner !== this || this.sessions?.owner !== owner)
      throw new Error("The original unstarted session owner is required.");
    this.assertBoundOwner(this.sessions);
    owner.assertUnstartedApplicationReceiver(allocationId);
    if (this.unresolvedReservations.has(allocationId)) throw new Error("Original session dependency reservation is unresolved and remains held.");
    if (this.dependencies && Object.getPrototypeOf(this.dependencies) === OriginalApplicationDependencyClient.prototype)
      throw new Error("Remote unstarted session dependency cancellation remains held without original owner effect exclusion.");
    if (!this.journal.withTransaction) throw new Error("Original application receiving writer is unavailable.");
    await this.journal.withTransaction(state => {
      this.requestLease(call.request, state);
      owner.assertUnstartedApplicationReceiver(allocationId);
      const consumer = this.sessionReservations.get(allocationId);
      if (!consumer || !isDeepStrictEqual(consumer, { ...this.sessionConsumer(owner, consumer.tabId, allocationId), leaseId: consumer.leaseId }))
        throw new Error("Original unstarted session dependency allocation changed.");
      const lease = state.leases[consumer.leaseId];
      assertApplicationSessionDependency(state, { consumer, components: lease?.components ?? [] });
      delete state.leases[consumer.leaseId];
    });
    this.assertBoundOwner(this.sessions);
    owner.assertUnstartedApplicationReceiver(allocationId);
    this.sessionReservations.delete(allocationId);
  }

  useSession(owner: SessionStore, session: PluginSession): void {
    const call = ApplicationRequests.context.getStore();
    if (!call) return;
    if (!call.active || this.sessions?.owner !== owner || call.request.owner !== this)
      throw new Error("The original current session consumer is required.");
    this.assertBoundOwner(this.sessions);
    const receiver = owner.applicationReceiver(session);
    if (!receiver) throw new Error("The original current session receiving allocation is unavailable.");
    owner.assertApplicationReceiver(receiver);
    this.journal.readExisting(state => {
      const source = this.requestLease(call.request, state);
      this.assertSessionLease(receiver, source.components, state);
    });
    this.sessionReservations.delete(receiver.allocationId);
    this.rememberReceiver(call.request, receiver, { store: owner, session: receiver });
  }

  runSessionCallback<T>(owner: SessionStore, session: PluginSession, operation: () => T | Promise<T>): Promise<T> {
    const receive = () => {
      if (this.sessions?.owner !== owner) throw new Error("The original session callback owner is required.");
      this.assertBoundOwner(this.sessions);
      owner.assertCurrentApplicationSession(session);
      const receiver = owner.applicationReceiver(session);
      if (receiver) this.journal.readExisting(state => this.assertSessionLease(receiver, receiver.components, state));
      const deliver = () => receiver
        ? ApplicationRequests.callbacks.run({ owner: this, store: owner, receiver }, operation)
        : operation();
      return Promise.resolve(ApplicationRequests.context.getStore()?.active ? deliver() : ApplicationRequests.context.exit(deliver));
    };
    const preparation = this.sessionPreparations.get(session);
    return preparation ? preparation.then(receive) : receive();
  }

  bindSocket(socket: ApplicationWebSocket, request: IncomingMessage): void {
    const accepted = this.requireOriginal(request);
    if (Object.getPrototypeOf(socket) !== ApplicationWebSocket.prototype || this.sockets.has(socket))
      throw new Error("The original browser connection owner must be bound once.");
    this.sockets.set(socket, accepted);
  }

  receiveSocket<T>(socket: ApplicationWebSocket, operation: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    const receiver = this.sockets.get(socket), sender = ApplicationRequests.context.getStore(), callback = ApplicationRequests.callbacks.getStore();
    if (!receiver || receiver.owner !== this) return Promise.reject(new Error("The original socket receiver is required."));
    socket.assertReceiving();
    if (!receiver.root.active || receiver.failure) return Promise.reject(new Error("Original application request context expired."));
    this.requireBinding(receiver.binding);
    if (sender) this.requireBinding(sender.request.binding);
    if (sender && sender.request !== receiver && this.pending > 1022) {
      const reason = new Error("Original application receiving producer budget is exhausted.");
      sender.request.failure ??= { reason };
      return Promise.reject(reason);
    }
    const assertCurrent = () => {
      socket.assertReceiving();
      if (receiver.failure) throw receiver.failure.reason;
      if (sender?.request.failure) throw sender.request.failure.reason;
      if (!receiver.root.active)
        throw new Error("Original application notification custody expired.");
      this.requireBinding(receiver.binding);
      if (sender) this.requireBinding(sender.request.binding);
      if (callback) {
        if (callback.owner !== this || this.sessions?.owner !== callback.store)
          throw new Error("Original session notification owner changed.");
        this.assertBoundOwner(this.sessions);
        callback.store.assertApplicationReceiver(callback.receiver);
      }
      this.journal.readExisting(state => {
        const target = this.requestLease(receiver, state);
        const components = sender ? this.requestLease(sender.request, state).components : callback?.receiver.components;
        if (callback) this.assertSessionLease(callback.receiver, callback.receiver.components, state);
        if (components && !components.every((root: string) => target.components.includes(root)))
          throw new Error("Original notification receiving dependencies changed.");
        if (components && (sender && sender.request !== receiver || callback))
          assertApplicationConsumers(state, [{ kind: "socket", leaseId: `ingress:${receiver.binding.requestId}`,
            ownerInstanceId: socket.connectionId, allocationId: receiver.binding.requestId }], components);
      });
    };
    const work = ApplicationRequests.context.run({ ...receiver.root }, () => ApplicationRequests.track(async () => {
      if (sender && sender.request !== receiver || callback) {
        await this.reserveSocketDependencies(socket, async () => {
          if (sender && (!sender.active || sender.request.owner !== this)) throw new Error("Original notification scope expired.");
          if (callback) {
            if (callback.owner !== this || this.sessions?.owner !== callback.store) throw new Error("Original session notification owner changed.");
            this.assertBoundOwner(this.sessions);
            callback.store.assertApplicationReceiver(callback.receiver);
          }
          const command = this.journal.readExisting(state => ({ kind: "receive-socket" as const,
            receiver: this.dependencyRequest(receiver, state),
            consumer: { kind: "socket" as const, leaseId: `ingress:${receiver.binding.requestId}`,
              ownerInstanceId: socket.connectionId, allocationId: receiver.binding.requestId },
            sender: sender ? this.dependencyRequest(sender.request, state) : null,
            session: callback ? this.sessionDependency(callback.receiver) : null,
          }));
          if (!receiver.root.active || receiver.failure) throw new Error("Original application request context expired.");
          socket.assertReceiving();
          await this.write(command);
          assertCurrent();
          if (this.sockets.get(socket) !== receiver || sender && (!sender.active || sender.request.owner !== this))
            throw new Error("Original notification receiving owner changed.");
          if (sender && sender.request !== receiver) this.rememberReceiver(sender.request, socket, { socket, request: receiver });
        });
      }
      return operation(assertCurrent);
    }));
    if (sender && sender.request !== receiver)
      ApplicationRequests.context.run(sender, () => ApplicationRequests.observePromise(work));
    return work;
  }

  private async reserveSocketDependencies(socket: ApplicationWebSocket, reserve: () => Promise<void>): Promise<void> {
    const previous = this.socketDependencyWrites.get(socket) ?? Promise.resolve();
    const work = previous.then(reserve);
    this.socketDependencyWrites.set(socket, work);
    try { await work; }
    catch (error) { socket.fail(error); throw error; }
    finally {
      if (this.socketDependencyWrites.get(socket) === work) this.socketDependencyWrites.delete(socket);
    }
  }

  private rememberReceiver(accepted: AcceptedRequest, key: object, receiver: Receiver): void {
    if (!accepted.receivers.has(key) && accepted.receivers.size >= 64)
      throw new Error("Original request receiving-consumer budget is exhausted.");
    accepted.receivers.set(key, receiver);
  }

  private requestLease(accepted: AcceptedRequest, state: InstallationState) {
    const lease = state.leases[`ingress:${accepted.binding.requestId}`];
    if (!accepted.components?.length || !accepted.components.every(root => lease?.components?.includes(root)))
      throw new Error("Original application dependency allocation changed.");
    return assertApplicationDependencyRequest(state, { binding: accepted.binding, components: lease!.components });
  }

  private dependencyRequest(accepted: AcceptedRequest, state: InstallationState): ApplicationDependencyRequest {
    return { binding: accepted.binding, components: [...this.requestLease(accepted, state).components] };
  }

  private sessionDependency(receiver: SessionApplicationReceiver): ApplicationSessionDependency {
    if (!this.sessions) throw new Error("Original session receiving owner changed.");
    return { consumer: { ...this.sessionConsumer(this.sessions.owner, receiver.tabId, receiver.allocationId), leaseId: receiver.leaseId },
      components: [...receiver.components] };
  }

  private assertSessionLease(receiver: SessionApplicationReceiver, components: readonly string[], state: InstallationState): void {
    const lease = assertApplicationSessionDependency(state, this.sessionDependency(receiver));
    if (!components.every(root => lease.components.includes(root)))
      throw new Error("Original session consumer identity or dependencies changed or are incomplete.");
  }

  private sessionConsumer(owner: SessionStore, tabId: string, allocationId: string) {
    if (this.sessions?.owner !== owner) throw new Error("Original session receiving owner changed.");
    const domains = Object.freeze([...this.sessions.domains].map(domain => {
      const { domainId, ownerInstanceId, generation } = domain.snapshot();
      return Object.freeze({ domainId, ownerInstanceId, generation });
    }));
    return { kind: "session" as const, ownerInstanceId: owner.applicationOwnerId(), allocationId, tabId, domains };
  }

  private async write(command: ApplicationDependencyCommand): Promise<ApplicationDependencyResult> {
    const owner = this.dependencies;
    if (!owner) throw new Error("Original application receiving writer is unavailable.");
    this.assertDependencyOwner(owner);
    const result = await owner.apply(command);
    if (this.dependencies !== owner) throw new Error("Original application dependency owner changed.");
    this.assertDependencyOwner(owner);
    return result;
  }

  private assertDependencyOwner(owner: ApplicationDependencies | OriginalApplicationDependencyClient): void {
    const prototype = owner && Object.getPrototypeOf(owner);
    if (prototype === ApplicationDependencies.prototype && owner.apply === applyApplicationDependencies ||
      prototype === OriginalApplicationDependencyClient.prototype && owner.apply === applyOriginalApplicationDependencies) return;
    throw new Error("The original concrete application dependency owner is required.");
  }

  bindWorkspace(owner: WorkspaceLayoutStore, domain: LifecycleDomainAdmission): void {
    if (this.workspace || Object.getPrototypeOf(owner) !== WorkspaceLayoutStore.prototype ||
      owner.persistDurably !== WorkspaceLayoutStore.prototype.persistDurably || domain.snapshot().domainId !== "workspace")
      throw new Error("The original workspace persistence owner must be bound once.");
    this.workspace = { owner, path: owner.workspacePath, domain, persist: owner.persistDurably, readState: owner.state, readStatus: owner.persistenceStatus };
  }

  /** Calls the registered real file owner; callers cannot supply a completion callback. */
  persistWorkspace(owner: WorkspaceLayoutStore): Promise<void> {
    const call = ApplicationRequests.context.getStore(), workspace = this.workspace;
    if (!call?.active || call.request.owner !== this || !workspace || workspace.owner !== owner ||
      call.request.workspace ||
      call.request.binding.method !== "POST" || call.request.binding.target !== "/api/workspace/persist")
      throw new Error("The original workspace persistence invocation is required.");
    this.assertWorkspaceOwner(call.request);
    workspace.domain.assertOpen();
    return ApplicationRequests.context.run({ ...call, workspace: owner }, () => ApplicationRequests.track(async () => {
      this.assertWorkspaceOwner(call.request);
      await workspace.persist.call(owner);
      this.assertWorkspaceOwner(call.request);
      call.request.workspace = owner;
    }));
  }

  async prepareCompletion(binding: ApplicationRequestBinding, challenge: string): Promise<Readonly<ApplicationCompletion> | null> {
    const accepted = this.requireBinding(binding);
    if (accepted.prepared) throw new Error("Original application completion cannot be offered twice.");
    accepted.prepared = true;
    await this.join(accepted);
    this.requireBinding(binding);
    this.assertWorkspaceOwner(accepted);
    this.assertOwners(accepted);
    if (accepted.read) this.assertReadOwner(accepted);
    if (accepted.failure || accepted.unconverted || accepted.retained.size)
      return null;
    if (accepted.workspace && accepted.workspace === this.workspace?.owner)
      accepted.offer = Object.freeze({ binding: accepted.binding, challenge, offerId: randomUUID(), producer: "workspace-persist" });
    else if (accepted.readFinished)
      accepted.offer = Object.freeze({ binding: accepted.binding, challenge, offerId: randomUUID(), producer: "routine-read", consumers: this.receivingConsumers(accepted) });
    else if (accepted.produced)
      accepted.offer = Object.freeze({ binding: accepted.binding, challenge, offerId: randomUUID(), producer: "ordinary-application", consumers: this.receivingConsumers(accepted) });
    else return null;
    return accepted.offer;
  }

  private assertOwners(accepted: AcceptedRequest): void {
    if (accepted.ownerFault) throw accepted.ownerFault;
    if (this.sessions) this.assertBoundOwner(this.sessions);
    if (this.commands) this.assertBoundOwner(this.commands);
  }

  private receivingConsumers(accepted: AcceptedRequest): readonly ApplicationConsumerReference[] {
    const references: ApplicationConsumerReference[] = [];
    for (const receiver of accepted.receivers.values()) {
      if ("store" in receiver) {
        if (this.sessions?.owner !== receiver.store) throw new Error("Original session receiving owner changed.");
        this.assertBoundOwner(this.sessions);
        receiver.store.assertApplicationReceiver(receiver.session);
        references.push({ ...this.sessionConsumer(receiver.store, receiver.session.tabId, receiver.session.allocationId), leaseId: receiver.session.leaseId });
      } else {
        if (this.sockets.get(receiver.socket) !== receiver.request || !receiver.request.root.active || receiver.request.failure ||
          receiver.socket.assertReceiving !== ApplicationWebSocket.prototype.assertReceiving)
          throw new Error("Original socket receiving allocation changed.");
        receiver.socket.assertReceiving();
        this.requireBinding(receiver.request.binding);
        references.push({ kind: "socket", leaseId: `ingress:${receiver.request.binding.requestId}`, ownerInstanceId: receiver.socket.connectionId, allocationId: receiver.request.binding.requestId });
      }
    }
    references.sort((left, right) => left.leaseId.localeCompare(right.leaseId));
    this.journal.readExisting(state => {
      const source = this.requestLease(accepted, state);
      assertApplicationConsumers(state, references, source.components);
    });
    return Object.freeze(references.map(reference => Object.freeze(reference)));
  }

  private assertWorkspaceOwner(accepted: AcceptedRequest): void {
    if (accepted.workspaceOwnerFault) throw accepted.workspaceOwnerFault;
    const workspace = this.workspace;
    if (workspace && (workspace.owner.workspacePath !== workspace.path || workspace.owner.persistDurably !== workspace.persist)) {
      accepted.workspaceOwnerFault = new Error("Original workspace persistence owner changed.");
      throw accepted.workspaceOwnerFault;
    }
  }

  acknowledgeCompletion(completion: ApplicationCompletion): Readonly<ApplicationCompletion> {
    const accepted = this.requireBinding(completion.binding);
    this.assertWorkspaceOwner(accepted);
    this.assertOwners(accepted);
    if (accepted.read) this.assertReadOwner(accepted);
    if (accepted.failure || !accepted.offer || !isDeepStrictEqual(accepted.offer, completion))
      throw new Error("The original application completion offer is required.");
    if (completion.producer !== "workspace-persist" && !isDeepStrictEqual(this.receivingConsumers(accepted), completion.consumers))
      throw new Error("Original application receiving custody changed before acknowledgement.");
    this.journal.readExisting(state => {
      const checkpoint = state.leases[`ingress:${completion.binding.requestId}`]?.applicationCompletion;
      if (!checkpoint || canonicalJson(checkpoint) !== canonicalJson(completion))
        throw new Error("The original ingress completion checkpoint is required.");
    });
    this.accepted.delete(completion.binding.requestId);
    return accepted.offer;
  }

  private requireBinding(binding: ApplicationRequestBinding): AcceptedRequest {
    const accepted = this.accepted.get(binding.requestId);
    if (!accepted || !isDeepStrictEqual(binding, accepted.binding))
      throw new Error("The original received application allocation is required.");
    const current = assertApplicationRequest(this.journal, accepted.original, {
      generation: String(binding.webGeneration), manifestDigest: binding.webManifestDigest.slice(7),
    });
    if (!isDeepStrictEqual(current, accepted.binding)) throw new Error("Original application allocation changed.");
    return accepted;
  }

  /** An original session/attachment producer can retain custody, never clear it by a flag. */
  static retain(kind: "session" | "browser" | "websocket" | "asr" | "upstream"): void {
    const call = this.context.getStore();
    if (!call) return;
    if (!call.active) throw new Error("Original application request context expired.");
    call.request.retained.add(kind);
  }

  cancel(request: IncomingMessage, reason: unknown): void {
    const accepted = this.original.get(request);
    if (accepted) { accepted.failure ??= { reason }; accepted.root.active = false; }
  }

  finish(request: IncomingMessage): Promise<void> {
    const accepted = this.requireOriginal(request);
    const caller = ApplicationRequests.context.getStore();
    if (caller?.active && caller.request === accepted && caller !== accepted.root)
      return Promise.reject(new Error("Cannot join an application request from its accepted producer."));
    if (accepted.completion) return accepted.completion;
    accepted.completion = (async () => {
      await this.join(accepted);
      if (accepted.failure) throw accepted.failure.reason;
    })().catch(reason => { accepted.failure ??= { reason }; throw accepted.failure.reason; });
    return accepted.completion;
  }

  private join(accepted: AcceptedRequest): Promise<void> {
    const caller = ApplicationRequests.context.getStore();
    if (caller?.active && caller.request === accepted && caller !== accepted.root)
      return Promise.reject(new Error("Cannot join an application request from its accepted producer."));
    if (accepted.joined) return accepted.joined;
    accepted.root.active = false;
    accepted.joined = (async () => {
      while (accepted.pending.size) await Promise.allSettled([...accepted.pending]);
      // Recheck the original allocation after every joined producer, not a saved row.
      const current = assertApplicationRequest(this.journal, accepted.original, {
        generation: String(accepted.binding.webGeneration),
        manifestDigest: accepted.binding.webManifestDigest.slice(7),
      });
      if (!isDeepStrictEqual(current, accepted.binding))
        throw new Error("Original application allocation changed before local completion.");
      accepted.local = "joined";
    })();
    return accepted.joined;
  }

  observe() {
    return [...this.accepted.values()].map(accepted => ({
      requestId: accepted.binding.requestId,
      operationId: accepted.binding.operationId,
      generation: accepted.binding.generation,
      local: accepted.failure ? "unknown" : accepted.local,
      application: "retained",
      retained: [...accepted.retained],
    }));
  }

  private requireOriginal(request: object): AcceptedRequest {
    const accepted = this.original.get(request);
    if (!accepted) throw new Error("The original received application request is required.");
    return accepted;
  }
}
