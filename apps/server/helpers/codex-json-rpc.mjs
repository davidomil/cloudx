import { TextDecoder } from "node:util";
import { jsonParser } from "stream-json/parser.js";
import { none, getManyValues } from "stream-chain";

/** Validate one JSON object without assembling its values. Retain only RPC identity. */
export class CodexJsonRpcIdentity {
  constructor() {
    this.decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    this.parse = jsonParser({ packValues: false, maxDepth: 64 });
    this.depth = 0;
    this.started = false;
    this.seen = new Set();
    this.identity = {};
  }

  write(bytes) {
    this.tokens(this.decode.decode(bytes, { stream: true }));
  }

  finish() {
    this.tokens(this.decode.decode());
    this.tokens(none);
    return this.identity;
  }

  tokens(text) {
    const output = this.parse(text);
    if (output === none) return;
    for (const { name, value } of getManyValues(output)) {
      if (!this.started) {
        if (name !== "startObject") throw new Error("Native worker message must be a JSON object.");
        this.started = true;
      }
      if (name === "startObject" || name === "startArray") {
        if (this.depth === 1 && this.seen.has(this.key)) this.identity[this.key] = undefined;
        this.depth++;
      } else if (name === "endObject" || name === "endArray") this.depth--;
      else if (name === "startKey") this.begin(this.depth === 1 ? "key" : undefined);
      else if (name === "endKey") {
        if (this.depth === 1) {
          this.key = this.text;
          if (this.key === "id" || this.key === "method") {
            if (this.seen.has(this.key)) throw new Error("Native worker message has duplicate RPC identity fields.");
            this.seen.add(this.key);
          }
        }
        this.begin();
      } else if (name === "startString" || name === "startNumber") {
        this.begin(this.depth === 1 && this.seen.has(this.key) ? this.key : undefined);
        this.number = name === "startNumber";
      } else if (name === "stringChunk" || name === "numberChunk") {
        if (this.capture && this.text !== undefined) this.text = this.text.length + value.length <= 256 ? this.text + value : undefined;
      } else if (name === "endString" || name === "endNumber") {
        if (this.capture) this.identity[this.capture] = this.number
          ? this.text !== undefined && Number.isSafeInteger(Number(this.text)) ? Number(this.text) : undefined
          : this.text;
        this.begin();
      } else if (this.depth === 1 && this.seen.has(this.key)) this.identity[this.key] = undefined;
    }
  }

  begin(capture) {
    this.capture = capture;
    this.text = capture ? "" : undefined;
  }
}
