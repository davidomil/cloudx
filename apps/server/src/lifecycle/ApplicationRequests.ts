import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import type { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertApplicationRequest, type ApplicationRequestBinding } from "../../../../scripts/release/application-request.mjs";

interface Call { active: boolean; request: AcceptedRequest }
interface AcceptedRequest {
  binding: Readonly<ApplicationRequestBinding>;
  root: Call;
  pending: Set<Promise<unknown>>;
  retained: Set<string>;
  failure?: { reason: unknown };
  completion?: Promise<void>;
  owner: ApplicationRequests;
  local: "pending" | "joined";
}

/** Original request-local work. Local completion never releases remote or writer custody. */
export class ApplicationRequests {
  private static readonly context = new AsyncLocalStorage<Call>();
  private readonly original = new WeakMap<object, AcceptedRequest>();
  private readonly accepted = new Map<string, AcceptedRequest>();
  private pending = 0;

  constructor(private readonly journal: Pick<ReleaseJournal, "readExisting">) {}

  accept(request: IncomingMessage, web: { generation: string; manifestDigest: string }): void {
    const binding = assertApplicationRequest(this.journal, request, web);
    if (this.original.has(request) || this.accepted.has(binding.requestId) || this.accepted.size >= 1024)
      throw new Error("Original application request is replayed or its retained-work budget is exhausted.");
    const accepted: AcceptedRequest = { binding, root: undefined!, pending: new Set(), retained: new Set(), owner: this, local: "pending" };
    accepted.root = { active: true, request: accepted };
    this.original.set(request, accepted);
    this.accepted.set(binding.requestId, accepted);
  }

  enter(request: IncomingMessage, next: () => void): void {
    const accepted = this.requireOriginal(request);
    if (!accepted.root.active) throw new Error("Original application request context expired.");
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
    const child = { active: true, request: accepted };
    accepted.owner.pending++;
    const result = this.context.run(child, () => Promise.resolve().then(operation));
    accepted.pending.add(result);
    void result.then(
      () => { child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
      reason => { accepted.failure ??= { reason }; child.active = false; accepted.pending.delete(result); accepted.owner.pending--; },
    );
    return result;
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
    accepted.root.active = false;
    accepted.completion = (async () => {
      while (accepted.pending.size) await Promise.allSettled([...accepted.pending]);
      if (accepted.failure) throw accepted.failure.reason;
      // Recheck the original allocation after every joined producer, not a saved row.
      const current = assertApplicationRequest(this.journal, request, {
        generation: String(accepted.binding.webGeneration),
        manifestDigest: accepted.binding.webManifestDigest.slice(7),
      });
      if (!isDeepStrictEqual(current, accepted.binding))
        throw new Error("Original application allocation changed before local completion.");
      accepted.local = "joined";
    })().catch(reason => { accepted.failure ??= { reason }; throw accepted.failure.reason; });
    return accepted.completion;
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
