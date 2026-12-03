// The application budget counts the whole UTF-8 JSON request, including base64.
export const MAX_ENCODED_INPUT_BYTES = 32 * 1024 * 1024;
// Keep room to return an RPC error for unsupported attachments. This remains a
// hard transport bound; client preflight or streaming reception is needed above it.
export const MAX_TRANSPORT_INPUT_BYTES = 128 * 1024 * 1024;
export const MAX_PENDING_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_MESSAGES = 64;

export function attachmentSizeError(message, encodedBytes) {
  if (encodedBytes <= MAX_ENCODED_INPUT_BYTES) return;
  if (message?.method !== "fs/writeFile" ||
      !(typeof message.id === "string" && message.id.length <= 256 || Number.isSafeInteger(message.id)))
    throw new Error("Native worker request exceeds the 32 MiB encoded input limit.");
  return {
    code: -32602,
    message: `Attachment upload is too large (${encodedBytes} encoded bytes; limit ${MAX_ENCODED_INPUT_BYTES}). Resize or remove the image. Keep this client open and press Up to recall and edit the goal draft.`,
    data: { encodedBytes, maxEncodedBytes: MAX_ENCODED_INPUT_BYTES }
  };
}

/** One bounded input owner covers backend startup, picker handoff and slow stdin. */
export class CodexBridgeInput {
  constructor(socket) {
    this.socket = socket;
    this.pending = [];
    this.pendingBytes = 0;
    this.blocked = false;
    this.closed = false;
    this.drain = () => { this.blocked = false; this.flush(); };
  }

  attach(stdin) {
    this.stdin = stdin;
    stdin.on("drain", this.drain);
    this.flush();
  }

  write(line) {
    if (this.closed) return;
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_ENCODED_INPUT_BYTES + 1) throw new Error("Native worker request exceeds the 32 MiB encoded input limit.");
    if (this.pending.length >= MAX_PENDING_MESSAGES) throw new Error("Native worker pending input exceeds the 64 message limit.");
    if (this.pendingBytes + (this.stdin?.writableLength ?? 0) + bytes > MAX_PENDING_INPUT_BYTES)
      throw new Error("Native worker pending input exceeds the 64 MiB limit.");
    this.pending.push(line);
    this.pendingBytes += bytes;
    this.flush();
  }

  flush() {
    if (this.closed) return;
    while (this.stdin && !this.blocked && this.pending.length) {
      const line = this.pending.shift();
      this.pendingBytes -= Buffer.byteLength(line);
      this.blocked = !this.stdin.write(line);
    }
    if (!this.stdin || this.blocked) this.socket.pause();
    else this.socket.resume();
  }

  close() {
    this.closed = true;
    this.stdin?.off("drain", this.drain);
    this.pending.length = 0;
    this.pendingBytes = 0;
  }
}
