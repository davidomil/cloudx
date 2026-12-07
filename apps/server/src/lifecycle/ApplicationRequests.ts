import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import type { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { canonicalJson } from "../../../../scripts/release/manifest.mjs";
import type { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertApplicationRequest, type ApplicationRequestBinding, type ApplicationCompletion } from "../../../../scripts/release/application-request.mjs";

interface Call { active: boolean; request: AcceptedRequest; workspace?: WorkspaceLayoutStore }
interface AcceptedRequest {
  original: IncomingMessage;
  binding: Readonly<ApplicationRequestBinding>;
  root: Call;
  pending: Set<Promise<unknown>>;
  retained: Set<string>;
  failure?: { reason: unknown };
  workspaceOwnerFault?: Error;
  joined?: Promise<void>;
  completion?: Promise<void>;
  owner: ApplicationRequests;
  local: "pending" | "joined";
  unconverted?: boolean;
  workspace?: WorkspaceLayoutStore;
  prepared?: boolean;
  offer?: Readonly<ApplicationCompletion>;
}

/** Original request-local work. Local completion never releases remote or writer custody. */
export class ApplicationRequests {
  private static readonly context = new AsyncLocalStorage<Call>();
  private readonly original = new WeakMap<object, AcceptedRequest>();
  private readonly accepted = new Map<string, AcceptedRequest>();
  private pending = 0;
  private workspace?: { owner: WorkspaceLayoutStore; path: string; domain: LifecycleDomainAdmission; persist: WorkspaceLayoutStore["persistDurably"] };

  constructor(private readonly journal: Pick<ReleaseJournal, "readExisting">) {}

  accept(request: IncomingMessage, web: { generation: string; manifestDigest: string }): void {
    const binding = assertApplicationRequest(this.journal, request, web);
    this.journal.readExisting(state => {
      if (state.leases[`ingress:${binding.requestId}`]?.applicationCompletion)
        throw new Error("Original application completion has already been checkpointed.");
    });
    if (this.original.has(request) || this.accepted.has(binding.requestId) || this.accepted.size >= 1024)
      throw new Error("Original application request is replayed or its retained-work budget is exhausted.");
    const accepted: AcceptedRequest = { original: request, binding, root: undefined!, pending: new Set(), retained: new Set(), owner: this, local: "pending" };
    accepted.root = { active: true, request: accepted };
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
    if (!call.workspace) accepted.unconverted = true;
    const child = { active: true, request: accepted, workspace: call.workspace };
    accepted.owner.pending++;
    const result = this.context.run(child, () => Promise.resolve().then(operation));
    accepted.pending.add(result);
    void result.then(
      () => { child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
      reason => { accepted.failure ??= { reason }; child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
    );
    return result;
  }

  bindWorkspace(owner: WorkspaceLayoutStore, domain: LifecycleDomainAdmission): void {
    if (this.workspace || Object.getPrototypeOf(owner) !== WorkspaceLayoutStore.prototype ||
      owner.persistDurably !== WorkspaceLayoutStore.prototype.persistDurably || domain.snapshot().domainId !== "workspace")
      throw new Error("The original workspace persistence owner must be bound once.");
    this.workspace = { owner, path: owner.workspacePath, domain, persist: owner.persistDurably };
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
    if (accepted.failure || !accepted.workspace || accepted.workspace !== this.workspace?.owner || accepted.unconverted || accepted.retained.size)
      return null;
    accepted.offer = Object.freeze({ binding: accepted.binding, challenge, offerId: randomUUID(), producer: "workspace-persist" });
    return accepted.offer;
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
    if (accepted.failure || !accepted.offer || !isDeepStrictEqual(accepted.offer, completion))
      throw new Error("The original application completion offer is required.");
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
  static retain(kind: "session" | "browser" | "websocket"): void {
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
