import { CodexJsonRpcIdentity } from "./codex-json-rpc.mjs";
import { MAX_ENCODED_INPUT_BYTES } from "./codex-bridge-input.mjs";

export const INPUT_CHUNK_BYTES = 64 * 1024;
const PARSE_CHUNK_BYTES = 8 * 1024;
const MAX_FRAGMENTS = 16384;

// Legal client frames with a zero mask. The original wire is validated before
// reframing; ws still owns the handshake, outbound frames and control semantics.
function maskedHeader(opcode, bytes) {
  const extended = bytes < 126 ? 0 : bytes <= 65535 ? 2 : 8;
  const header = Buffer.alloc(6 + extended);
  header[0] = 128 | opcode;
  header[1] = 128 | (extended === 0 ? bytes : extended === 2 ? 126 : 127);
  if (extended === 2) header.writeUInt16BE(bytes, 2);
  if (extended === 8) header.writeBigUInt64BE(BigInt(bytes), 2);
  return header;
}

/** Incremental RFC 6455 input. Oversized JSON is validated and discarded, never assembled. */
export class CodexWebSocketInput {
  constructor({ maxEncodedBytes = MAX_ENCODED_INPUT_BYTES } = {}) {
    this.limit = maxEncodedBytes;
    this.header = Buffer.alloc(14);
    this.headerBytes = 0;
    this.headerNeeded = 2;
    this.retainedBytes = 0;
    this.closed = false;
  }

  get retainedChunks() { return (this.message?.blocks.length ?? 0) + (this.message?.slab ? 1 : 0); }

  *receive(bytes) {
    let offset = 0;
    while (offset < bytes.length && !this.closed) {
      if (!this.frame) {
        const count = Math.min(this.headerNeeded - this.headerBytes, bytes.length - offset);
        bytes.copy(this.header, this.headerBytes, offset, offset + count);
        this.headerBytes += count;
        offset += count;
        if (this.headerBytes < this.headerNeeded) continue;
        if (this.headerNeeded === 2) {
          const [flags, size] = this.header;
          const opcode = flags & 15;
          if (flags & 112 || !(size & 128) || ![0, 1, 2, 8, 9, 10].includes(opcode))
            throw new Error("Invalid native WebSocket frame flags, opcode or mask.");
          if (opcode >= 8 && (!(flags & 128) || (size & 127) > 125))
            throw new Error("Invalid native WebSocket control frame.");
          this.headerNeeded = 6 + ((size & 127) === 126 ? 2 : (size & 127) === 127 ? 8 : 0);
          continue;
        }
        this.startFrame();
      }
      const frame = this.frame;
      const count = Math.min(frame.remaining, bytes.length - offset, PARSE_CHUNK_BYTES);
      const payload = Buffer.allocUnsafe(count);
      for (let index = 0; index < count; index++) payload[index] = bytes[offset + index] ^ frame.mask[(frame.read + index) % 4];
      offset += count;
      frame.read += count;
      frame.remaining -= count;
      if (frame.opcode >= 8) payload.copy(frame.control, frame.read - count);
      else {
        this.message.rpc.write(payload);
        this.message.bytes += count;
        if (!this.message.discard) this.retain(payload);
      }
      if (frame.remaining) continue;
      this.frame = undefined;
      this.headerBytes = 0;
      this.headerNeeded = 2;
      if (frame.opcode >= 8) {
        if (frame.opcode === 8) this.close();
        yield { type: "wire", data: Buffer.concat([maskedHeader(frame.opcode, frame.control.length), frame.control]) };
      } else if (frame.fin) {
        const message = this.message;
        const request = message.rpc.finish();
        this.message = undefined;
        if (message.discard) yield { type: "oversize", request, encodedBytes: message.bytes };
        else {
          if (message.slab) message.blocks.push(Buffer.from(message.slab.subarray(0, message.used)));
          message.slab = undefined;
          yield { type: "wire", data: maskedHeader(message.opcode, message.bytes) };
          for (let index = 0; index < message.blocks.length; index++) {
            const block = message.blocks[index];
            message.blocks[index] = undefined;
            this.retainedBytes -= block.length;
            yield { type: "wire", data: block };
          }
        }
      }
    }
  }

  startFrame() {
    const opcode = this.header[0] & 15;
    const fin = Boolean(this.header[0] & 128);
    const lengthCode = this.header[1] & 127;
    const length = lengthCode === 126 ? this.header.readUInt16BE(2)
      : lengthCode === 127 ? Number(this.header.readBigUInt64BE(2)) : lengthCode;
    if (!Number.isSafeInteger(length) || lengthCode === 126 && length < 126 || lengthCode === 127 && length <= 65535)
      throw new Error("Invalid native WebSocket payload length.");
    this.frame = { opcode, fin, remaining: length, read: 0, mask: Buffer.from(this.header.subarray(this.headerNeeded - 4, this.headerNeeded)) };
    if (opcode >= 8) { this.frame.control = Buffer.alloc(length); return; }
    if (opcode === 0 ? !this.message : Boolean(this.message)) throw new Error("Invalid native WebSocket continuation.");
    if (opcode !== 0) this.message = { opcode, bytes: 0, declaredBytes: 0, fragments: 0, rpc: new CodexJsonRpcIdentity(), blocks: [], used: 0 };
    const message = this.message;
    if (++message.fragments > MAX_FRAGMENTS) throw new Error("Native WebSocket message exceeds the fragment limit.");
    message.declaredBytes += length;
    if (!Number.isSafeInteger(message.declaredBytes)) throw new Error("Native WebSocket message length is invalid.");
    if (message.declaredBytes > this.limit) {
      message.discard = true;
      message.blocks.length = 0;
      message.slab = undefined;
      this.retainedBytes = 0;
    }
  }

  retain(bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      const message = this.message;
      if (!message.slab) { message.slab = Buffer.allocUnsafe(Math.min(INPUT_CHUNK_BYTES, this.limit)); message.used = 0; }
      const count = Math.min(bytes.length - offset, message.slab.length - message.used);
      bytes.copy(message.slab, message.used, offset, offset + count);
      message.used += count;
      this.retainedBytes += count;
      offset += count;
      if (message.used === message.slab.length) { message.blocks.push(message.slab); message.slab = undefined; }
    }
  }

  finish() {
    if (!this.closed && (this.headerBytes || this.frame || this.message)) throw new Error("Native WebSocket input is incomplete.");
  }

  close() {
    this.closed = true;
    this.message = undefined;
    this.frame = undefined;
    this.retainedBytes = 0;
  }
}
