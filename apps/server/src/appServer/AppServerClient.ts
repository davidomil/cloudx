import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { AppServerContext } from "../sessionStore.js";
import {
  buildToolEnv,
  resolveAssistantCommand,
  type ProcessLaunch,
} from "../terminal/ShellLaunch.js";

const APP_SERVER_STDIO_MAX_LINE_BYTES = 1024 * 1024;
const APP_SERVER_STDIO_MAX_WRITE_BUFFER_BYTES = 1024 * 1024;

export interface AppServerTransport {
  send(message: Record<string, unknown>): void;
  onMessage(listener: (message: Record<string, unknown>) => void): void;
  onError?(listener: (error: Error) => void): void;
  close(): void;
  dispose?(): Promise<void>;
}

export class StdioAppServerTransport implements AppServerTransport {
  private readonly process: ChildProcessByStdio<Writable, Readable, null>;
  private readonly messageListeners = new Set<
    (message: Record<string, unknown>) => void
  >();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private stdoutBuffer = "";
  private terminalError: Error | undefined;
  private closed = false;
  private readonly processClosed: Promise<void>;

  constructor(
    private readonly owner: AppServerContext,
    private readonly nativeOwner?: {
      process: ChildProcessByStdio<Writable, Readable, null>;
      stop: () => void;
      reservation?: symbol;
    },
  ) {
    if (nativeOwner?.reservation) {
      if (!(owner instanceof AppServerContext))
        throw new Error(
          "App-server work requires an original SessionStore owner.",
        );
    } else assertAppServerOwner(owner);
    const reservation = nativeOwner?.reservation ?? owner.reserveTransport();
    try {
      if (nativeOwner) this.process = nativeOwner.process;
      else {
        const launch = buildCodexAppServerLaunch();
        this.process = spawn(launch.command, launch.args, {
          stdio: ["pipe", "pipe", "ignore"],
          env: buildToolEnv(process.env),
        });
      }
      owner.ownTransport(this, reservation);
      this.processClosed = new Promise((resolve) =>
        this.process.once("close", () => resolve()),
      );
      this.process.stdout.setEncoding("utf8");
      this.process.stdout.on("data", (chunk: string) =>
        this.handleStdoutChunk(chunk),
      );
      this.process.stdout.on("error", (error) => this.fail(error));
      this.process.on("error", (error) => this.fail(error));
      this.process.stdin.on("error", (error) => this.fail(error));
      this.process.on("close", (code, signal) => {
        if (!this.closed) {
          this.fail(
            new Error(
              `codex app-server exited unexpectedly${signal ? ` from ${signal}` : ` with code ${code ?? "unknown"}`}.`,
            ),
          );
        }
      });
    } catch (error) {
      owner.cancelTransportReservation(reservation);
      throw error;
    }
  }

  assertOwnedBy(owner: AppServerContext): void {
    if (!(owner instanceof AppServerContext) || owner !== this.owner)
      throw new Error(
        "App-server transport requires its original SessionStore owner.",
      );
  }

  send(message: Record<string, unknown>): void {
    this.owner.assertActive();
    if (this.closed) {
      throw new Error("codex app-server transport closed.");
    }
    const payload = `${JSON.stringify(message)}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf8");
    if (
      this.process.stdin.writableLength + payloadBytes >
      APP_SERVER_STDIO_MAX_WRITE_BUFFER_BYTES
    ) {
      const error = new Error("codex app-server stdin buffer limit exceeded.");
      this.fail(error);
      throw error;
    }
    this.process.stdin.write(payload);
  }

  onMessage(listener: (message: Record<string, unknown>) => void): void {
    this.messageListeners.add(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.errorListeners.add(listener);
    if (this.terminalError) {
      listener(this.terminalError);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.messageListeners.clear();
    this.process.stdin.destroy();
    if (this.nativeOwner) this.nativeOwner.stop();
    else this.process.kill();
  }

  async dispose(): Promise<void> {
    try {
      this.close();
    } finally {
      await this.processClosed;
    }
  }

  private handleStdoutChunk(chunk: string): void {
    if (this.closed) {
      return;
    }
    this.stdoutBuffer += chunk;
    while (true) {
      const lineBreak = findFirstLineBreak(this.stdoutBuffer);
      if (!lineBreak) {
        break;
      }
      const line = this.stdoutBuffer.slice(0, lineBreak.index);
      if (Buffer.byteLength(line, "utf8") > APP_SERVER_STDIO_MAX_LINE_BYTES) {
        this.fail(new Error("codex app-server stdout line limit exceeded."));
        return;
      }
      this.handleStdoutLine(line);
      this.stdoutBuffer = this.stdoutBuffer.slice(
        lineBreak.index + lineBreak.length,
      );
    }
    if (
      Buffer.byteLength(this.stdoutBuffer, "utf8") >
      APP_SERVER_STDIO_MAX_LINE_BYTES
    ) {
      this.fail(new Error("codex app-server stdout line limit exceeded."));
    }
  }

  private handleStdoutLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    const message = parseAppServerMessageLine(line);
    if (!message) {
      return;
    }
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  private fail(error: Error): void {
    if (this.closed || this.terminalError) {
      return;
    }
    this.terminalError = error;
    try {
      this.emitError(error);
    } finally {
      this.close();
    }
  }

  private emitError(error: Error): void {
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }
}

function findFirstLineBreak(
  value: string,
): { index: number; length: number } | undefined {
  const crIndex = value.indexOf("\r");
  const lfIndex = value.indexOf("\n");
  if (crIndex === -1 && lfIndex === -1) {
    return undefined;
  }
  if (crIndex !== -1 && (lfIndex === -1 || crIndex < lfIndex)) {
    return { index: crIndex, length: value[crIndex + 1] === "\n" ? 2 : 1 };
  }
  return { index: lfIndex, length: 1 };
}

export function buildCodexAppServerLaunch(
  env: NodeJS.ProcessEnv = process.env,
): ProcessLaunch {
  return {
    command: resolveAssistantCommand(env, "codex"),
    args: ["app-server", "--listen", "stdio://"],
  };
}

export class AppServerClient {
  private nextId = 1;
  private initialized = false;
  private initializePromise: Promise<void> | undefined;
  private closed = false;
  private disposePromise?: Promise<void>;
  private readonly transport: AppServerTransport;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly onAbort = () => this.failTransport(this.owner.signal.reason);

  constructor(
    private readonly owner: AppServerContext,
    createTransport?: () => AppServerTransport,
  ) {
    assertAppServerOwner(owner);
    owner.reserveClient();
    this.transport = createTransport
      ? createTransport()
      : new StdioAppServerTransport(owner);
    if (this.transport instanceof StdioAppServerTransport)
      this.transport.assertOwnedBy(owner);
    owner.ownTransport(this.transport);
    owner.ownClient(this);
    this.transport.onMessage((message) => this.handleMessage(message));
    this.transport.onError?.((error) => this.failTransport(error));
    if (!this.closed) {
      if (owner.signal.aborted) this.onAbort();
      else owner.signal.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  assertOwnedBy(owner: AppServerContext): void {
    if (!(owner instanceof AppServerContext) || owner !== this.owner)
      throw new Error(
        "App-server client requires its original SessionStore owner.",
      );
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async initialize(): Promise<void> {
    this.owner.assertActive();
    if (this.initialized) {
      return;
    }
    this.initializePromise ??= this.runInitialize().finally(() => {
      this.initializePromise = undefined;
    });
    return this.initializePromise;
  }

  private async runInitialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: {
        name: "cloudx",
        title: "Cloudx",
        version: "0.1.0",
      },
      capabilities: {},
    });
    this.owner.assertActive();
    try {
      this.transport.send({ method: "initialized", params: {} });
    } catch (error) {
      const normalized = normalizeError(error);
      this.failTransport(normalized);
      throw normalized;
    }
    this.initialized = true;
  }

  async readVoiceContext(cwd?: string): Promise<Record<string, unknown>> {
    await this.initialize();
    const threads = await this.request("thread/list", {
      limit: 10,
      cwd: cwd ? [cwd] : undefined,
      sortKey: "updated_at",
      sortDirection: "desc",
    });
    return { threads };
  }

  close(): void {
    this.failTransport(new Error("codex app-server client closed."));
  }

  dispose(): Promise<void> {
    this.disposePromise ??= (async () => {
      try {
        this.close();
      } finally {
        await this.owner.dispose();
      }
    })();
    return this.disposePromise;
  }

  request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    try {
      this.owner.assertActive();
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.closed) {
      return Promise.reject(new Error("codex app-server client closed."));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = windowlessSetTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`codex app-server request timed out: ${method}`));
        }
      }, 15_000);
      if (typeof timeout === "object" && "unref" in timeout) {
        timeout.unref();
      }
      this.pending.set(id, { resolve, reject, timeout });
      try {
        this.transport.send({ id, method, params });
      } catch (error) {
        this.failTransport(normalizeError(error));
      }
    });
  }

  private failTransport(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.owner.signal.removeEventListener("abort", this.onAbort);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
    this.transport.close();
  }

  private handleMessage(message: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if ("error" in message) {
      pending.reject(new Error(JSON.stringify(message.error)));
    } else {
      pending.resolve(message.result);
    }
  }
}

function assertAppServerOwner(owner: AppServerContext): void {
  if (!(owner instanceof AppServerContext))
    throw new Error("App-server work requires an original SessionStore owner.");
  owner.assertActive();
}

function windowlessSetTimeout(
  callback: () => void,
  ms: number,
): ReturnType<typeof setTimeout> {
  return setTimeout(callback, ms);
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function parseAppServerMessageLine(
  line: string,
): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
