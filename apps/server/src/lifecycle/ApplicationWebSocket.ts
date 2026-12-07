import type { IncomingMessage } from "node:http";
import { ApplicationRequests } from "./ApplicationRequests.js";

interface BrowserSocket {
  on(event: "close", listener: () => void): unknown;
}

/** Joins original local subscriptions/work only. Browser reconnect custody remains retained. */
export class ApplicationWebSocket {
  private closed = false;
  private readonly subscriptions: Array<{ dispose?: () => void }> = [];
  private readonly registrations = new Set<Promise<void>>();
  private completion?: Promise<void>;

  constructor(private readonly requests: ApplicationRequests, private readonly request: IncomingMessage, socket: BrowserSocket) {
    requests.enter(request, () => {
      ApplicationRequests.retain("browser");
      ApplicationRequests.retain("websocket");
    });
    socket.on("close", () => { void this.close().catch(error => requests.cancel(request, error)); });
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Original browser attachment is closed."));
    try {
      let work!: Promise<T>;
      this.requests.enter(this.request, () => { work = ApplicationRequests.track(operation); });
      return work;
    } catch (error) { return Promise.reject(error); }
  }

  subscribe(register: () => () => void): void {
    if (this.closed) throw new Error("Original browser attachment is closed.");
    if (this.subscriptions.length >= 1024) throw new Error("Original browser subscription budget is exhausted.");
    const slot: { dispose?: () => void } = {};
    this.subscriptions.push(slot);
    let registered!: () => void;
    const registration = new Promise<void>(resolve => { registered = resolve; });
    this.registrations.add(registration);
    try {
      const dispose = register();
      if (this.closed) dispose();
      else slot.dispose = dispose;
    }
    catch (error) {
      this.requests.cancel(this.request, error);
      void this.close().catch(() => {});
      throw error;
    }
    finally { registered(); this.registrations.delete(registration); }
  }

  close(): Promise<void> {
    if (this.completion) return this.completion;
    this.closed = true;
    let finish!: () => void, fail!: (reason: unknown) => void;
    this.completion = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    for (const { dispose } of this.subscriptions.splice(0)) {
      try { dispose?.(); } catch (error) { this.requests.cancel(this.request, error); }
    }
    void (async () => {
      await Promise.all([...this.registrations]);
      await this.requests.finish(this.request);
    })().then(finish, fail);
    return this.completion;
  }
}
