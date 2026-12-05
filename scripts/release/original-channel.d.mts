import type { Socket } from "node:net";

/** Exact allocator-created objects in the trusted fixed-component JavaScript realm. */
export class OriginalConnectedChannel {
  private constructor();
  static allocate(options: {
    nonce: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<OriginalConnectedChannel>;
  readonly nonce: string;
  readonly first: Socket;
  readonly second: Socket;
  /** Actual listener close event and callback. May wait for remote transferred copies. */
  readonly listenerClosed: Promise<void>;
  assertCurrent(): true;
  /** Bounded local and listener settlement. Unknown resources keep their original owner. */
  close(): Promise<void>;
}
