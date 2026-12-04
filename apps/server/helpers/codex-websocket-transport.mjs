import { Duplex } from "node:stream";
import { CodexWebSocketInput, INPUT_CHUNK_BYTES } from "./codex-websocket-input.mjs";

/** Public Duplex boundary for ws. Pull input only while its receiver can consume it. */
export class CodexWebSocketTransport extends Duplex {
  constructor(raw, options) {
    super({ highWaterMark: INPUT_CHUNK_BYTES, allowHalfOpen: false });
    this.raw = raw;
    this.input = new CodexWebSocketInput(options);
    this.maxWireBatchBytes = this.input.limit + INPUT_CHUNK_BYTES + 14;
    this.blocked = false;
    this.replyPending = false;
    this.pumping = false;
    raw.pause();
    this.readableInput = () => this.pump();
    this.endedInput = () => { this.inputEnded = true; this.pump(); };
    this.closedInput = () => this.destroy();
    this.failedInput = error => this.destroy(error);
    raw.on("readable", this.readableInput);
    raw.on("end", this.endedInput);
    raw.on("close", this.closedInput);
    raw.on("error", this.failedInput);
  }

  start(head) {
    this.head = head;
    this.headOffset = 0;
    this.started = true;
    this.pump();
  }

  _read() { this.blocked = false; this.pump(); }
  _write(bytes, encoding, callback) { this.raw.write(bytes, encoding, callback); }
  _final(callback) { this.raw.end(callback); }

  pump() {
    if (!this.started || this.pumping || this.destroyed) return;
    this.pumping = true;
    try {
      while (!this.blocked && !this.replyPending && !this.destroyed) {
        if (!this.current && !this.rejection) {
          let bytes;
          if (this.head?.length) {
            bytes = this.head.subarray(this.headOffset, this.headOffset + INPUT_CHUNK_BYTES);
            this.headOffset += bytes.length;
            if (this.headOffset === this.head.length) this.head = undefined;
          } else bytes = this.raw.read(Math.min(this.raw.readableLength || INPUT_CHUNK_BYTES, INPUT_CHUNK_BYTES));
          if (!bytes) {
            if (this.inputEnded) { this.input.finish(); this.push(null); }
            return;
          }
          this.current = this.input.receive(bytes);
        }
        // Preserve controls that follow a message in the same socket read. ws
        // must see that close before its message handler can pause native input.
        const wire = [];
        let wireBytes = 0;
        while (this.current && !this.rejection) {
          const { value, done } = this.current.next();
          if (done) { this.current = undefined; break; }
          if (value.type === "oversize") this.rejection = value;
          else {
            wireBytes += value.data.length;
            if (wireBytes > this.maxWireBatchBytes) throw new Error("Native WebSocket input batch exceeds its memory bound.");
            wire.push(value.data);
          }
        }
        if (wire.length) this.blocked = !this.push(Buffer.concat(wire));
        if (this.blocked) return;
        if (this.rejection) {
          const rejection = this.rejection;
          this.rejection = undefined;
          this.replyPending = true;
          this.emit("oversize", rejection, error => {
            if (error) { this.destroy(error); return; }
            this.replyPending = false;
            this.pump();
          });
        }
      }
    } catch (error) { this.emit("protocolError", error); this.destroy(error); }
    finally { this.pumping = false; }
  }

  _destroy(error, callback) {
    this.current?.return();
    this.current = undefined;
    this.head = undefined;
    this.rejection = undefined;
    this.input.close();
    this.raw.off("readable", this.readableInput);
    this.raw.off("end", this.endedInput);
    this.raw.off("close", this.closedInput);
    this.raw.off("error", this.failedInput);
    this.raw.destroy();
    callback(error);
  }
}
