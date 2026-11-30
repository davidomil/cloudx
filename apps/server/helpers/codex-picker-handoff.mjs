import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const MAX_PENDING = 32;
const MAX_DISPLAYED_THREADS = 10_000;
const MAX_CANDIDATE_REQUESTS = 64;
const BOOTSTRAP_METADATA = new Set([
  "account/read", "model/list", "configRequirements/read", "collaborationMode/list",
  "hooks/list", "config/read", "environment/info", "account/gatewayOAuth/read",
  "account/bedrock/checkGovCloudRequirements"
]);
const PICKER_READS = new Set([
  ...BOOTSTRAP_METADATA, "initialize", "thread/list", "thread/read", "thread/turns/list",
  "thread/turns/items/list"
]);

const requestId = id => typeof id === "string" && id.length > 0 && id.length <= 256 || Number.isSafeInteger(id);
const metadataRequest = message => BOOTSTRAP_METADATA.has(message.method) &&
  (message.method !== "account/read" || message.params?.refreshToken == null || message.params.refreshToken === false);

/** A successor can negotiate metadata without taking ownership from the picker. */
export class CodexPickerHandoff {
  constructor() {
    this.pending = new Map();
    this.displayedThreads = new Set();
    this.metadata = new Map();
    this.privatePrefix = `cloudx-picker-${randomBytes(16).toString("hex")}-`;
    this.nextRequest = 0;
    this.listed = false;
  }

  observeClient(message) {
    if (!message.method || message.id == null) return;
    if (!requestId(message.id) || typeof message.id === "string" && message.id.startsWith(this.privatePrefix) ||
      this.pending.has(message.id) || this.pending.size >= MAX_PENDING)
      throw new Error("Native picker has an invalid or excessive pending request identity.");
    if (message.method === "initialize" && this.initialize)
      throw new Error("Native picker initialized more than once.");
    this.pending.set(message.id, structuredClone(message));
  }

  observeServer(message) {
    if (message.method) return;
    const metadata = this.metadata.get(message.id);
    if (metadata) {
      this.metadata.delete(message.id);
      if (!metadata.candidate.closed)
        metadata.candidate.send({ ...message, id: metadata.id });
      return false;
    }
    if (typeof message.id === "string" && message.id.startsWith(this.privatePrefix)) return false;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    if (message.error) return;
    if (request.method === "initialize") {
      this.initialize = request;
      this.initializedResponse = structuredClone(message);
    }
    if (request.method !== "thread/list" || !Array.isArray(message.result?.data)) return;
    this.listed = true;
    for (const thread of message.result.data) {
      if (!CONVERSATION_ID.test(thread?.id)) continue;
      if (!this.displayedThreads.has(thread.id) && this.displayedThreads.size >= MAX_DISPLAYED_THREADS)
        throw new Error("Native picker displayed too many conversation identities.");
      this.displayedThreads.add(thread.id);
    }
  }

  get canStage() {
    return Boolean(this.initialize && this.listed && !this.candidate &&
      [...this.pending.values()].every(message => PICKER_READS.has(message.method) &&
        (message.method !== "account/read" || metadataRequest(message))));
  }

  stage(send, forwardMetadata) {
    if (!this.canStage) throw new Error("Native picker is not ready for a successor.");
    this.candidate = new CodexPickerSuccessor(this, send, forwardMetadata);
    return this.candidate;
  }
}

class CodexPickerSuccessor {
  constructor(picker, send, forwardMetadata) {
    this.picker = picker;
    this.send = send;
    this.forwardMetadata = forwardMetadata;
    this.requests = new Set();
    this.closed = false;
    this.initialized = false;
  }

  fromClient(message) {
    if (this.closed || this.selection) throw new Error("Native picker successor is no longer negotiating.");
    if (message.method === "initialized" && message.id == null && this.initialize && !this.initialized) {
      this.initialized = true;
      return;
    }
    if (!requestId(message.id) || this.requests.has(message.id) || this.requests.size >= MAX_CANDIDATE_REQUESTS)
      throw new Error("Native picker successor has an invalid, duplicate or excessive request identity.");
    this.requests.add(message.id);
    if (message.method === "initialize" && !this.initialize) {
      if (!isDeepStrictEqual(message.params, this.picker.initialize.params))
        throw new Error("Native picker successor changed its initialization capabilities.");
      this.initialize = structuredClone(message);
      this.send({ ...this.picker.initializedResponse, id: message.id });
      return;
    }
    if (!this.initialized) throw new Error("Native picker successor sent a request before initialization.");
    if (metadataRequest(message)) {
      if (this.picker.metadata.size >= MAX_PENDING)
        throw new Error("Native picker successor exceeded its pending metadata limit.");
      const id = `${this.picker.privatePrefix}${++this.picker.nextRequest}`;
      this.picker.metadata.set(id, { candidate: this, id: message.id });
      this.forwardMetadata({ ...message, id });
      return;
    }
    const foreground = message.params?.ephemeral !== true &&
      !["system", "thread_title"].includes(message.params?.threadSource);
    const saved = foreground && ["thread/resume", "thread/fork"].includes(message.method) &&
      this.picker.displayedThreads.has(message.params?.threadId);
    const fresh = foreground && message.method === "thread/start";
    if (!saved && !fresh)
      throw new Error("Native picker successor must select a displayed conversation or start a foreground conversation.");
    if ([...this.picker.metadata.values()].some(request => request.candidate === this))
      throw new Error("Native picker successor selected before its metadata requests completed.");
    if ([...this.picker.pending.values()].some(request => !PICKER_READS.has(request.method) ||
      request.method === "account/read" && !metadataRequest(request)))
      throw new Error("Native picker has a pending state-changing request.");
    this.selection = structuredClone(message);
    return { message: this.selection, initialize: this.initialize };
  }

  assertSelectionResponse(message) {
    if (!this.selection || message.method || message.id !== this.selection.id) return false;
    if (message.error)
      throw new Error(`Native picker selection failed: ${message.error.message ?? "unknown native error"}`);
    const threadId = message.result?.thread?.id;
    if (!CONVERSATION_ID.test(threadId) || this.selection.method === "thread/resume" && threadId !== this.selection.params.threadId)
      throw new Error("Native picker selected a different or invalid conversation identity.");
    return true;
  }

  close() {
    this.closed = true;
    for (const [id, request] of this.picker.metadata)
      if (request.candidate === this) this.picker.metadata.delete(id);
    if (!this.selection && this.picker.candidate === this) this.picker.candidate = undefined;
  }
}
