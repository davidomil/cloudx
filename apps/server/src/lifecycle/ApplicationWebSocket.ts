import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { ApplicationRequests } from "./ApplicationRequests.js";

interface BrowserSocket {
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (reason: unknown) => void): unknown;
}
type Disposer = () => void | Promise<void>;

/** Joins original local subscriptions/work only. Browser reconnect custody remains retained. */
export class ApplicationWebSocket {
  private readonly id = randomUUID();
  private closed = false;
  private readonly subscriptions: Array<{ dispose?: Disposer }> = [];
  private readonly registrations = new Set<Promise<void>>();
  private readonly disposals = new Set<Promise<void>>();
  private readonly pending = new Set<Promise<unknown>>();
  private controls = Promise.resolve();
  private pendingControls = 0;
  private pendingControlBytes = 0;
  private failure?: { reason: unknown };
  private completion?: Promise<void>;

  constructor(private readonly requests: ApplicationRequests | undefined, private readonly request: IncomingMessage, socket: BrowserSocket) {
    requests?.bindSocket(this, request);
    requests?.enter(request, () => {
      ApplicationRequests.retain("browser");
      ApplicationRequests.retain("websocket");
    });
    socket.on("close", () => { void this.close().catch(error => this.fail(error)); });
    socket.on("error", reason => { this.fail(reason); void this.close().catch(error => this.fail(error)); });
  }

  get connectionId(): string { return this.id; }

  assertReceiving(): void {
    if (this.closed) throw new Error("Original browser attachment is closed.");
    if (this.failure) throw this.failure.reason;
  }

  fail(reason: unknown): void {
    this.failure ??= { reason };
    this.requests?.cancel(this.request, this.failure.reason);
  }

  run<T>(operation: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Original browser attachment is closed."));
    try {
      this.assertReceiving();
      if (this.pending.size >= 1024) throw new Error("Original browser producer budget is exhausted.");
      const work = this.requests ? this.requests.receiveSocket(this, operation)
        : Promise.resolve().then(() => operation(() => this.assertReceiving()));
      this.pending.add(work);
      void work.then(() => this.pending.delete(work), reason => { this.pending.delete(work); this.fail(reason); });
      return work;
    } catch (error) { this.fail(error); return Promise.reject(error); }
  }

  enqueue(operation: () => Promise<void>, bytes: number): Promise<void> {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.pendingControls >= 256 || this.pendingControlBytes + bytes > 1024 * 1024) {
      const reason = new Error("Original browser control budget is exhausted.");
      this.fail(reason);
      return Promise.reject(reason);
    }
    this.pendingControls++;
    this.pendingControlBytes += bytes;
    const previous = this.controls;
    const work = this.run(async () => {
      await previous;
      this.assertReceiving();
      await operation();
    }).finally(() => { this.pendingControls--; this.pendingControlBytes -= bytes; });
    this.controls = work.catch(() => {});
    return work;
  }

  setup(register: () => Promise<Disposer>): Promise<void> {
    try { this.assertReceiving(); } catch (reason) { return Promise.reject(reason); }
    if (this.subscriptions.length >= 1024) return Promise.reject(new Error("Original browser subscription budget is exhausted."));
    const slot: { dispose?: Disposer } = {};
    this.subscriptions.push(slot);
    let registered!: () => void;
    const registration = new Promise<void>(resolve => { registered = resolve; });
    this.registrations.add(registration);
    return this.run(async () => {
      if (this.closed) return;
      const dispose = await register();
      if (this.closed) await this.dispose(dispose);
      else slot.dispose = dispose;
    }).catch(reason => { this.fail(reason); throw reason; }).finally(() => {
      registered(); this.registrations.delete(registration);
    });
  }

  subscribe(register: () => Disposer): void {
    this.assertReceiving();
    if (this.subscriptions.length >= 1024) throw new Error("Original browser subscription budget is exhausted.");
    const slot: { dispose?: Disposer } = {};
    this.subscriptions.push(slot);
    let registered!: () => void;
    const registration = new Promise<void>(resolve => { registered = resolve; });
    this.registrations.add(registration);
    try {
      const dispose = register();
      if (this.closed) void this.dispose(dispose);
      else slot.dispose = dispose;
    }
    catch (error) {
      this.fail(error);
      void this.close().catch(() => {});
      throw error;
    }
    finally { registered(); this.registrations.delete(registration); }
  }

  private dispose(dispose: Disposer): Promise<void> {
    let result: void | Promise<void>;
    try { result = dispose(); }
    catch (reason) { this.fail(reason); return Promise.resolve(); }
    const work = Promise.resolve(result).catch(reason => { this.fail(reason); });
    this.disposals.add(work);
    void work.then(() => this.disposals.delete(work));
    return work;
  }

  close(): Promise<void> {
    if (this.completion) return this.completion;
    this.closed = true;
    let finish!: () => void, fail!: (reason: unknown) => void;
    this.completion = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    for (const { dispose } of this.subscriptions.splice(0)) {
      if (dispose) void this.dispose(dispose);
    }
    void (async () => {
      await Promise.all([...this.registrations]);
      while (this.disposals.size) await Promise.all([...this.disposals]);
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      if (this.requests) await this.requests.finish(this.request);
      if (this.failure) throw this.failure.reason;
    })().then(finish, fail);
    return this.completion;
  }
}
