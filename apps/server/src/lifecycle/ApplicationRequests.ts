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
import type { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertApplicationRequest, assertApplicationConsumers, isRoutineApplicationRead, type ApplicationRequestBinding, type ApplicationCompletion, type ApplicationConsumerReference, type RoutineApplicationRead } from "../../../../scripts/release/application-request.mjs";

interface ReadProducer { target: RoutineApplicationRead; handler: () => Promise<unknown> }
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
  private readonly reads = new Map<RoutineApplicationRead, ReadProducer>();
  private workspace?: { owner: WorkspaceLayoutStore; path: string; domain: LifecycleDomainAdmission; persist: WorkspaceLayoutStore["persistDurably"]; readState: WorkspaceLayoutStore["state"]; readStatus: WorkspaceLayoutStore["persistenceStatus"] };

  constructor(private readonly journal: Pick<ReleaseJournal, "readExisting"> & Partial<Pick<ReleaseJournal, "withTransaction">>) {}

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
    if (!call.workspace && !call.producer && !convertedRead) accepted.unconverted = true;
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
    const convertedRead = Boolean(readDomain && domains.length === 1 && domains[0] === readDomain);
    if (call?.read && !convertedRead) call.request.unconverted = true;
    return this.trackOperation(operation, convertedRead);
  }

  routineRead<T>(target: RoutineApplicationRead, handler: () => Promise<T>): () => Promise<T> {
    if (!isRoutineApplicationRead({ method: "GET", target, kind: "http" }) || this.reads.has(target) || ApplicationRequests.context.getStore())
      throw new Error("An original routine read handler must be registered once.");
    const producer = Object.freeze({ target, handler });
    this.reads.set(target, producer);
    return () => {
      const call = ApplicationRequests.context.getStore();
      if (!call?.active || call.request.owner !== this || call !== call.request.root || call.request.read) {
        if (call?.request.owner === this) call.request.unconverted = true;
        throw new Error("The original routine read handler invocation is required.");
      }
      const accepted = this.requireBinding(call.request.binding);
      if (!isRoutineApplicationRead(accepted.binding) || accepted.binding.target !== target)
        return ApplicationRequests.track(handler);
      accepted.read = producer;
      return ApplicationRequests.context.run({ ...call, read: producer }, () => ApplicationRequests.trackOperation(async () => {
        this.assertReadOwner(accepted);
        const result = await handler();
        this.assertReadOwner(accepted);
        accepted.readFinished = true;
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
  }

  static ownerScopeRequired(owner: object): boolean {
    const call = this.context.getStore();
    return Boolean(call && call.producer !== owner);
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
    if (!converted.includes(method)) {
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
    if (call.read) call.request.unconverted = true;
    this.assertBoundOwner(bound);
    return ApplicationRequests.context.run({ ...call, producer: owner as SessionStore | WorkspaceCommandService }, () => ApplicationRequests.track(async () => {
      this.assertBoundOwner(bound);
      if (bound === this.sessions && typeof args[0] === "string") {
        const session = (owner as SessionStore).listTabs().some(tab => tab.id === args[0])
          ? ApplicationRequests.context.exit(() => (owner as SessionStore).getSession(args[0] as string)) : undefined;
        if (session) await (owner as SessionStore).prepareApplicationReceiver(session);
      }
      const value = await bound.methods.get(method)!.apply(owner, args);
      this.assertBoundOwner(bound);
      call.request.produced = true;
      return value;
    }));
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
    const accepted = this.requireBinding(call.request.binding);
    const leaseId = `application-session:${allocationId}`;
    let components!: string[];
    await this.write(state => {
      const source = this.requestLease(accepted, state);
      const consumer = this.sessionConsumer(owner, tabId, allocationId);
      const existing = state.leases[leaseId];
      if (existing && (existing.kind !== "application-consumer" || !isDeepStrictEqual(existing.consumer, consumer)))
        throw new Error("Original session receiving allocation changed.");
      components = [...new Set([...(existing?.components ?? []), ...source.components])].sort();
      if (components.length > 256) throw new Error("Original session dependency budget is exhausted.");
      state.leases[leaseId] = { kind: "application-consumer", components, consumer };
    });
    this.requireBinding(accepted.binding);
    this.assertBoundOwner(this.sessions);
    return { leaseId, components };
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
    await this.write(state => {
      this.requestLease(call.request, state);
      owner.assertUnstartedApplicationReceiver(allocationId);
      const key = `application-session:${allocationId}`, lease = state.leases[key];
      if (lease?.kind !== "application-consumer" || lease.consumer.ownerInstanceId !== owner.applicationOwnerId() || lease.consumer.allocationId !== allocationId)
        throw new Error("Original unstarted session dependency allocation changed.");
      delete state.leases[key];
    });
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
    this.rememberReceiver(call.request, receiver, { store: owner, session: receiver });
  }

  runSessionCallback<T>(owner: SessionStore, session: PluginSession, operation: () => T | Promise<T>): Promise<T> {
    if (this.sessions?.owner !== owner) throw new Error("The original session callback owner is required.");
    this.assertBoundOwner(this.sessions);
    owner.assertCurrentApplicationSession(session);
    const receiver = owner.applicationReceiver(session);
    if (receiver) this.journal.readExisting(state => this.assertSessionLease(receiver, receiver.components, state));
    const deliver = () => receiver
      ? ApplicationRequests.callbacks.run({ owner: this, store: owner, receiver }, operation)
      : operation();
    return Promise.resolve(ApplicationRequests.context.getStore()?.active ? deliver() : ApplicationRequests.context.exit(deliver));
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
        if (sender && (!sender.active || sender.request.owner !== this)) throw new Error("Original notification scope expired.");
        if (callback) {
          if (callback.owner !== this || this.sessions?.owner !== callback.store) throw new Error("Original session notification owner changed.");
          this.assertBoundOwner(this.sessions);
          callback.store.assertApplicationReceiver(callback.receiver);
        }
        await this.write(state => {
          const components = sender ? this.requestLease(sender.request, state).components : callback!.receiver.components;
          if (callback) this.assertSessionLease(callback.receiver, callback.receiver.components, state);
          const target = this.requestLease(receiver, state);
          if (!receiver.root.active || receiver.failure) throw new Error("Original application request context expired.");
          if (callback) callback.store.assertApplicationReceiver(callback.receiver);
          socket.assertReceiving();
          target.components = [...new Set([...target.components, ...components])].sort();
          if (target.components.length > 256) throw new Error("Original socket dependency budget is exhausted.");
          target.applicationReceiver = { kind: "socket", ownerInstanceId: socket.connectionId, allocationId: receiver.binding.requestId };
        });
        socket.assertReceiving();
        this.requireBinding(receiver.binding);
        if (sender) this.requireBinding(sender.request.binding);
        if (callback) callback.store.assertApplicationReceiver(callback.receiver);
        if (sender && sender.request !== receiver) this.rememberReceiver(sender.request, socket, { socket, request: receiver });
      }
      return operation(assertCurrent);
    }));
    if (sender && sender.request !== receiver)
      ApplicationRequests.context.run(sender, () => ApplicationRequests.observePromise(work));
    return work;
  }

  private rememberReceiver(accepted: AcceptedRequest, key: object, receiver: Receiver): void {
    if (!accepted.receivers.has(key) && accepted.receivers.size >= 64)
      throw new Error("Original request receiving-consumer budget is exhausted.");
    accepted.receivers.set(key, receiver);
  }

  private requestLease(accepted: AcceptedRequest, state: any): any {
    const selected = state.operations[accepted.binding.operationId]?.ingressSelection, binding = accepted.binding;
    const lease = state.leases[`ingress:${accepted.binding.requestId}`];
    if (lease?.kind !== "ingress" || !isDeepStrictEqual(lease.consumer.application, accepted.binding) ||
      selected?.hostInstanceId !== binding.hostInstanceId || selected.instanceId !== binding.ingressInstanceId ||
      selected.operationId !== binding.operationId || selected.generation !== binding.generation || selected.manifestDigest !== binding.manifestDigest ||
      selected.web?.generation !== binding.webGeneration || selected.web.manifestDigest !== binding.webManifestDigest ||
      !isDeepStrictEqual(selected.web.launchRef, binding.launchRef) ||
      !accepted.components?.length || !accepted.components.every(root => lease.components?.includes(root)))
      throw new Error("Original application dependency allocation changed.");
    return lease;
  }

  private assertSessionLease(receiver: SessionApplicationReceiver, components: readonly string[], state: any): void {
    const lease = state.leases[receiver.leaseId];
    if (lease?.kind !== "application-consumer" || !this.sessions ||
      !isDeepStrictEqual(lease.consumer, this.sessionConsumer(this.sessions.owner, receiver.tabId, receiver.allocationId)) ||
      !isDeepStrictEqual(lease.components, receiver.components) ||
      !components.every(root => lease.components.includes(root)))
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

  private async write(reduce: (state: any) => void): Promise<void> {
    if (!this.journal.withTransaction) throw new Error("Original application receiving writer is unavailable.");
    await this.journal.withTransaction(reduce);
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
