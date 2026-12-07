import headless from "@xterm/headless";
import type { TerminalScreenDiagnostics } from "@cloudx/shared";
import type { Terminal, ITerminalAddon, IBuffer, IBufferCell } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { TerminalSequenceBoundary } from "./TerminalSequenceBoundary.js";

export interface TerminalScreenSnapshot {
  data: string;
  cols: number;
  rows: number;
}

export const MAX_TERMINAL_SCREEN_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_SCREEN_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_SCREEN_CHUNKS = 128 * 1024;
const MAX_PENDING_SCREEN_OPERATIONS = 4096;
export const TERMINAL_SCREEN_BATCH_CHARS = 32 * 1024;
export const TERMINAL_SCREEN_ATTACH_TIMEOUT_MS = 5000;
const MAX_PENDING_SCREEN_AGE_MS = 10_000;
const MAX_BATCH_FRAGMENTS = 256;

interface ScreenWrite {
  kind: "write";
  fragments: string[];
  chars: number;
  bytes: number;
  chunks: number;
  queuedAt: number;
}

interface ScreenBarrier {
  kind: "barrier";
  run: () => void;
  reject: (error: Error) => void;
  cancelled: boolean;
}

type ScreenOperation = ScreenWrite | ScreenBarrier;
export interface TerminalScreenAttachOptions { signal?: AbortSignal; timeoutMs?: number }
const MAX_TERMINAL_SCREEN_CELLS = 1024 * 1024;
const TERMINAL_SCROLLBACK_ROWS = 1000;

/** Keeps screen contents and input modes independently of the raw output tail. */
export class TerminalScreen {
  private readonly terminal: Terminal;
  private readonly serializer = new SerializeAddon();
  private readonly sequences: TerminalSequenceBoundary;
  private readonly listeners = new Set<(data: string) => void>();
  private readonly queue: ScreenOperation[] = [];
  private readonly progressListeners = new Set<(diagnostics: TerminalScreenDiagnostics) => void>();
  private active?: ScreenWrite;
  private scheduled?: ReturnType<typeof setImmediate>;
  private parseTimer?: ReturnType<typeof setTimeout>;
  private pendingBytes = 0;
  private pendingChunks = 0;
  private activeParseBytes = 0;
  private parsedBytes = 0;
  private parsedBatches = 0;
  private lastProgressAt: number | null = null;
  private lastParseMs = 0;
  private maxParseMs = 0;
  private lastAttachMs: number | null = null;
  private maxAttachMs = 0;
  private attachTimeouts = 0;
  private failure?: Error;
  private disposed = false;
  private discarded = false;
  private disposal?: Promise<void>;

  constructor(cols = 100, rows = 30) {
    validateScreenDimensions(cols, rows);
    this.terminal = new headless.Terminal({ cols, rows, scrollback: TERMINAL_SCROLLBACK_ROWS, allowProposedApi: true });
    this.terminal.loadAddon(this.serializer as unknown as ITerminalAddon);
    this.sequences = new TerminalSequenceBoundary(this.terminal, MAX_TERMINAL_SCREEN_BYTES);
  }

  write(data: string): void {
    if (this.disposed || !data) return;
    if (this.failure) throw this.failure;
    const bytes = Buffer.byteLength(data);
    if (this.pendingBytes + bytes > MAX_PENDING_SCREEN_BYTES) {
      throw this.fail(new Error("Terminal screen output exceeded its pending byte limit. Rebuild this terminal mirror from the broker."));
    }
    if (this.pendingChunks >= MAX_PENDING_SCREEN_CHUNKS) {
      throw this.fail(new Error("Terminal screen output exceeded its pending chunk limit. Rebuild this terminal mirror from the broker."));
    }
    this.pendingBytes += bytes;
    this.pendingChunks++;
    for (let offset = 0; offset < data.length;) {
      let last = this.queue.at(-1);
      if (last?.kind !== "write" || last.chars >= TERMINAL_SCREEN_BATCH_CHARS) {
        this.checkQueueCapacity();
        last = { kind: "write", fragments: [], chars: 0, bytes: 0, chunks: 0, queuedAt: Date.now() };
        this.queue.push(last);
      }
      let end = Math.min(data.length, offset + TERMINAL_SCREEN_BATCH_CHARS - last.chars);
      const lastCode = data.charCodeAt(end - 1);
      const nextCode = data.charCodeAt(end);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) end++;
      const fragment = data.slice(offset, end);
      last.fragments.push(fragment);
      last.chars += fragment.length;
      last.bytes += Buffer.byteLength(fragment);
      if (end === data.length) last.chunks++;
      if (last.fragments.length === MAX_BATCH_FRAGMENTS) last.fragments = [last.fragments.join("")];
      offset = end;
    }
    this.schedule();
  }

  resize(cols: number, rows: number): void {
    validateScreenDimensions(cols, rows);
    void this.barrier(() => { this.terminal.resize(cols, rows); }).catch(error => this.fail(error));
  }

  restore(screen: TerminalScreenSnapshot): void {
    this.resize(screen.cols, screen.rows);
    this.write(`\x1bc${screen.data}`);
  }

  snapshot(): Promise<TerminalScreenSnapshot> {
    if (this.disposed) return Promise.reject(new Error("The terminal screen is disposed."));
    return this.barrier(() => this.serialize(), TERMINAL_SCREEN_ATTACH_TIMEOUT_MS);
  }

  attach(onData: (data: string) => void, onSnapshot?: (screen: TerminalScreenSnapshot) => void,
    options: TerminalScreenAttachOptions = {}): Promise<{ screen: TerminalScreenSnapshot; dispose: () => void }> {
    if (this.disposed) return Promise.reject(new Error("The terminal screen is disposed."));
    const startedAt = Date.now();
    return this.barrier(() => {
      const screen = this.serialize();
      onSnapshot?.(screen);
      this.listeners.add(onData);
      this.lastAttachMs = Date.now() - startedAt;
      this.maxAttachMs = Math.max(this.maxAttachMs, this.lastAttachMs);
      return { screen, dispose: () => { this.listeners.delete(onData); } };
    }, options.timeoutMs ?? TERMINAL_SCREEN_ATTACH_TIMEOUT_MS, options.signal);
  }

  flush(): Promise<void> {
    return this.barrier(() => undefined);
  }

  diagnostics(): TerminalScreenDiagnostics {
    const oldest = this.active ?? this.queue.find((operation): operation is ScreenWrite => operation.kind === "write");
    return {
      pendingBytes: this.pendingBytes, pendingChunks: this.pendingChunks,
      pendingOperations: this.queue.length + Number(!!this.active),
      oldestPendingMs: oldest ? Math.max(0, Date.now() - oldest.queuedAt) : 0,
      incompleteSequenceBytes: this.sequences.pendingByteLength, activeParseBytes: this.activeParseBytes,
      parsedBytes: this.parsedBytes, parsedBatches: this.parsedBatches,
      lastProgressAt: this.lastProgressAt, lastParseMs: this.lastParseMs, maxParseMs: this.maxParseMs,
      lastAttachMs: this.lastAttachMs, maxAttachMs: this.maxAttachMs, attachTimeouts: this.attachTimeouts,
      ...(this.failure ? { failure: "Terminal screen parsing or delivery failed. Rebuild this terminal mirror from the broker." } : {})
    };
  }

  onProgress(listener: (diagnostics: TerminalScreenDiagnostics) => void): () => void {
    this.progressListeners.add(listener);
    return () => { this.progressListeners.delete(listener); };
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    this.disposal = this.barrier(() => undefined).finally(() => this.discard()).catch(() => undefined);
    return this.disposal;
  }

  /** Cancels a replaced mirror without waiting for its stalled parser. */
  discard(): void {
    if (this.discarded) return;
    this.disposed = true;
    this.discarded = true;
    if (this.scheduled) clearImmediate(this.scheduled);
    if (this.parseTimer) clearTimeout(this.parseTimer);
    this.fail(new Error("The terminal screen is disposed."));
    this.listeners.clear();
    this.progressListeners.clear();
    this.terminal.dispose();
  }

  private barrier<T>(run: () => T, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (this.discarded) return Promise.reject(new Error("The terminal screen is disposed."));
    if (this.failure) return Promise.reject(this.failure);
    if (signal?.aborted) return Promise.reject(new Error("Terminal screen attachment was cancelled."));
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener("abort", cancel); };
      const operation: ScreenBarrier = {
        kind: "barrier", cancelled: false,
        run: () => { cleanup(); try { resolve(run()); } catch (error) { reject(error); } },
        reject: (error) => { cleanup(); reject(error); }
      };
      const cancel = () => {
        operation.cancelled = true;
        operation.reject(new Error("Terminal screen attachment was cancelled."));
      };
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        operation.cancelled = true;
        this.attachTimeouts++;
        operation.reject(new Error(`Terminal screen attachment exceeded ${timeoutMs} ms. Rebuild this terminal mirror from the broker.`));
      }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      try { this.checkQueueCapacity(); } catch (error) { operation.reject(error as Error); return; }
      this.queue.push(operation);
      this.schedule();
    });
  }

  private schedule(): void {
    if (this.scheduled || this.active || this.failure || this.discarded) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      this.processNext();
    });
  }

  private processNext(): void {
    const operation = this.queue.shift();
    if (!operation || this.failure || this.discarded) return;
    if (operation.kind === "barrier") {
      if (!operation.cancelled) operation.run();
      this.schedule();
      return;
    }
    if (Date.now() - operation.queuedAt > MAX_PENDING_SCREEN_AGE_MS) {
      this.fail(new Error("Terminal screen output exceeded its queue age limit. Rebuild this terminal mirror from the broker."));
      return;
    }
    this.active = operation;
    const data = operation.fragments.join("");
    try {
      const complete = this.sequences.takeComplete(data);
      this.activeParseBytes = Buffer.byteLength(complete);
      this.parse(complete, 0, () => {
        if (this.discarded || this.failure) return;
        this.pendingBytes = Math.max(0, this.pendingBytes - operation.bytes);
        this.pendingChunks -= operation.chunks;
        this.parsedBytes += operation.bytes;
        this.lastProgressAt = Date.now();
        this.active = undefined;
        try {
          for (const listener of this.listeners) listener(data);
          this.progress();
        } catch (error) { this.fail(error); return; }
        this.schedule();
      });
    } catch (error) { this.fail(error); }
  }

  private parse(data: string, offset: number, done: () => void): void {
    if (offset === data.length) { done(); return; }
    const startedAt = Date.now();
    let end = Math.min(data.length, offset + TERMINAL_SCREEN_BATCH_CHARS);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
    this.parseTimer = setTimeout(() => this.fail(new Error("Terminal screen parsing made no progress. Rebuild this terminal mirror from the broker.")), TERMINAL_SCREEN_ATTACH_TIMEOUT_MS);
    this.terminal.write(data.slice(offset, end), () => {
      if (this.parseTimer) clearTimeout(this.parseTimer);
      this.parseTimer = undefined;
      if (this.discarded || this.failure) return;
      this.activeParseBytes -= Buffer.byteLength(data.slice(offset, end));
      this.parsedBatches++;
      this.lastParseMs = Date.now() - startedAt;
      this.maxParseMs = Math.max(this.maxParseMs, this.lastParseMs);
      this.lastProgressAt = Date.now();
      if (end === data.length) { done(); return; }
      try { this.progress(); } catch (error) { this.fail(error); return; }
      this.scheduled = setImmediate(() => {
        this.scheduled = undefined;
        try { this.parse(data, end, done); } catch (error) { this.fail(error); }
      });
    });
  }

  private progress(): void {
    const diagnostics = this.diagnostics();
    for (const listener of this.progressListeners) listener(diagnostics);
  }

  private checkQueueCapacity(): void {
    if (this.queue.length >= MAX_PENDING_SCREEN_OPERATIONS) {
      throw this.fail(new Error("Terminal screen exceeded its pending operation limit. Rebuild this terminal mirror from the broker."));
    }
  }

  private fail(error: unknown): Error {
    const notify = !this.failure && !this.discarded;
    this.failure ??= error instanceof Error ? error : new Error(String(error));
    if (this.scheduled) clearImmediate(this.scheduled);
    if (this.parseTimer) clearTimeout(this.parseTimer);
    this.scheduled = undefined;
    this.parseTimer = undefined;
    for (const operation of this.queue) if (operation.kind === "barrier") operation.reject(this.failure);
    this.queue.length = 0;
    this.active = undefined;
    this.pendingBytes = 0;
    this.pendingChunks = 0;
    this.activeParseBytes = 0;
    if (notify) {
      try { this.progress(); } catch { /* The original parse failure remains authoritative. */ }
    }
    return this.failure;
  }

  private serialize(): TerminalScreenSnapshot {
    if (this.disposed) throw new Error("The terminal screen is disposed.");
    if (this.failure) throw this.failure;
    let data = this.serializer.serialize();
    if (this.terminal.buffer.active.type === "alternate") {
      const normal = this.serializer.serialize({ excludeAltBuffer: true, excludeModes: true });
      // The addon's 1049 switch would overwrite the normal buffer's saved cursor.
      // Switch with 47 after restoring that buffer's own state instead.
      data = normal + this.bufferState(this.terminal.buffer.normal, false)
        + "\x1b[?47h\x1b[0m" + data.slice(normal.length + "\x1b[?1049h".length);
    }
    data += this.bufferState(this.terminal.buffer.active, this.terminal.modes.originMode) + this.mouseEncoding() + this.sequences.pending;
    data = this.savedCursorInScrollback() + data;
    if (Buffer.byteLength(data) > MAX_TERMINAL_SCREEN_BYTES) throw new Error("Terminal screen snapshot exceeded its byte limit.");
    return { data, cols: this.terminal.cols, rows: this.terminal.rows };
  }

  private mouseEncoding(): string {
    // SerializeAddon 0.14 retains tracking, but xterm 6 stores encoding separately.
    const { coreMouseService } = (this.terminal as unknown as {
      _core: { coreMouseService: { activeEncoding: string } };
    })._core;
    switch (coreMouseService.activeEncoding) {
      case "SGR": return "\x1b[?1006h";
      case "SGR_PIXELS": return "\x1b[?1016h";
      default: return "";
    }
  }

  private savedCursorInScrollback(): string {
    const buffer = this.terminal.buffer.normal;
    const { savedX, savedY, savedCurAttrData } = (buffer as unknown as {
      _buffer: { savedX: number; savedY: number; savedCurAttrData: IBufferCell };
    })._buffer;
    if (savedY >= buffer.baseY) return "";

    // Save the absolute row before replay creates scrollback. xterm 6's ED3
    // clears these temporary blank rows without changing savedY. Saving after
    // replay would clamp to the viewport and change DECRC after height growth.
    return "\n".repeat(savedY) + `\x1b[${savedX + 1}G${cursorAttributes(savedCurAttrData)}\x1b7\x1b[H\x1b[3J\x1b[0m`;
  }

  private bufferState(buffer: IBuffer, originMode: boolean): string {
    // xterm 6 keeps DECSC/SCOSC/1048 state per buffer and uses absolute savedY.
    const { savedX, savedY, savedCurAttrData } = (buffer as unknown as {
      _buffer: { savedX: number; savedY: number; savedCurAttrData: IBufferCell };
    })._buffer;
    const hasSavedCursor = savedY >= buffer.baseY && (savedX !== 0 || savedY !== 0 || !savedCurAttrData.isAttributeDefault());
    let data = "";
    if (hasSavedCursor) {
      const { _curAttrData } = (this.terminal as unknown as {
        _core: { _inputHandler: { _curAttrData: IBufferCell } };
      })._core._inputHandler;
      const savedRow = Math.max(0, Math.min(this.terminal.rows - 1, savedY - buffer.baseY));
      data = `\x1b[?6l\x1b[r${cursorAttributes(savedCurAttrData)}\x1b[${savedRow + 1};${savedX + 1}H\x1b7${cursorAttributes(_curAttrData)}`;
      if (originMode) data += "\x1b[?6h";
    }
    return data + this.scrollRegion(buffer, originMode, hasSavedCursor);
  }

  private scrollRegion(buffer: IBuffer, originMode: boolean, restoreCursor: boolean): string {
    // SerializeAddon 0.14 omits DECSTBM; these are the actual xterm 6 margins
    // after buffer switches, resizes, and resets, rather than a second model.
    const { scrollTop, scrollBottom } = (buffer as unknown as {
      _buffer: { scrollTop: number; scrollBottom: number };
    })._buffer;
    if (scrollTop === 0 && scrollBottom === this.terminal.rows - 1 && !originMode && !restoreCursor) return "";
    const cursorRow = buffer.cursorY - (originMode ? scrollTop : 0) + 1;
    const region = `\x1b[${scrollTop + 1};${scrollBottom + 1}r`;
    if (buffer.cursorX < this.terminal.cols) return `${region}\x1b[${cursorRow};${buffer.cursorX + 1}H`;

    // CUP and DECRC clamp pending wrap to the last column. Repainting this row
    // restores wrap, wide cells, and attributes using the addon's own renderer.
    const row = buffer.baseY + buffer.cursorY;
    const serializer = this.serializer as unknown as {
      _serializeBufferByRange(terminal: Terminal, buffer: IBuffer, range: { start: number; end: number }, excludeFinalCursorPosition: boolean): string;
    };
    return `${region}\x1b[${cursorRow};1H\x1b[0m${serializer._serializeBufferByRange(this.terminal, buffer, { start: row, end: row }, true)}`;
  }


}

function cursorAttributes(attributes: IBufferCell): string {
  const codes = [0];
  for (const [enabled, code] of [
    [attributes.isBold(), 1], [attributes.isDim(), 2], [attributes.isItalic(), 3],
    [attributes.isUnderline(), 4], [attributes.isBlink(), 5], [attributes.isInverse(), 7],
    [attributes.isInvisible(), 8], [attributes.isStrikethrough(), 9], [attributes.isOverline(), 53],
  ] as const) {
    if (enabled) codes.push(code);
  }
  for (const [color, rgb, palette, code] of [
    [attributes.getFgColor(), attributes.isFgRGB(), attributes.isFgPalette(), 38],
    [attributes.getBgColor(), attributes.isBgRGB(), attributes.isBgPalette(), 48],
  ] as const) {
    if (rgb) codes.push(code, 2, color >>> 16 & 255, color >>> 8 & 255, color & 255);
    else if (palette) codes.push(code, 5, color);
  }
  return `\x1b[${codes.join(";")}m`;
}

function validateScreenDimensions(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols <= 0 || rows <= 0 || cols * (rows + TERMINAL_SCROLLBACK_ROWS) > MAX_TERMINAL_SCREEN_CELLS) {
    throw new Error("Terminal dimensions exceed the screen cell limit.");
  }
}
