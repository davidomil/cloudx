import { assertOriginalChild } from "./original-child.mjs";
import { assert, canonicalJson } from "./manifest.mjs";

const captured = new WeakSet();
const startupTypes = new Set(["managed-role-listening", "cloudx-role-place", "cloudx-role-placed", "cloudx-role-start", "cloudx-role-ready"]);
const referenceFields = ["operationId", "role", "allocationId"];
const correlationFields = ["type", "schema", "reference", "allocationDigest", "executionId"];
const readyFields = ["type", "allocationDigest", "endpoint", "instanceId", "pid", "processIdentity"];
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const closed = (value, fields) => plain(value) && Reflect.ownKeys(value).length === fields.length && fields.every(field =>
  Object.hasOwn(Object.getOwnPropertyDescriptor(value, field) ?? {}, "value"));
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(value)?.[0] === value;
const identifier = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.exec(value)?.[0] === value &&
  !["__proto__", "constructor", "prototype"].includes(value);
const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.exec(value)?.[0] === value;
const bounded = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0");
const handled = promise => { promise.catch(() => undefined); return promise; };

function deferred() {
  let resolve, reject;
  const promise = handled(new Promise((accept, refuse) => { resolve = accept; reject = refuse; }));
  return { promise, resolve, reject };
}

function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export class ManagedRoleStartupExchange {
  #child;
  #pid;
  #channel;
  #send;
  #reference;
  #digest;
  #executionId;
  #expiresAt;
  #timer;
  #listeners;
  #phase = "captured";
  #failure;
  #closed = false;
  #listening = deferred();
  #placed = deferred();
  #ready = deferred();
  #frames = [];
  #placedFrame;
  #readyFrame;
  #placeSent = false;
  #startSent = false;
  #start;

  constructor(input) {
    const expiresAt = performance.now() + 10000;
    assert(closed(input, ["child", "reference", "allocationDigest", "executionId"]) &&
      closed(input.reference, referenceFields) && identifier(input.reference.operationId) &&
      ["web", "lifecycle", "broker"].includes(input.reference.role) && uuid(input.reference.allocationId) &&
      digest(input.allocationDigest) && uuid(input.executionId), "Managed role exchange requires its exact closed launch correlation.");
    assertOriginalChild(input.child);
    const child = input.child;
    assert(!captured.has(child) && Number.isSafeInteger(child.pid) && child.pid > 0 && child.channel &&
      typeof child.channel === "object" && typeof child.send === "function" && child.connected === true &&
      child.exitCode === null && child.signalCode === null && !child.killed,
    "Managed role exchange requires one live original child with a positive PID and IPC channel.");
    this.#child = child;
    this.#pid = child.pid;
    this.#channel = child.channel;
    this.#send = child.send;
    this.#reference = Object.freeze({ ...input.reference });
    this.#digest = input.allocationDigest;
    this.#executionId = input.executionId;
    this.#expiresAt = expiresAt;
    this.#listeners = new Map([
      ["message", (frame, handle) => this.#receive(frame, handle)],
      ["error", reason => this.#fail(reason)],
      ["exit", () => this.#fail(new Error("Original managed role child exited; retain its roots."))],
      ["disconnect", () => this.#fail(new Error("Original managed role IPC disconnected; retain its roots."))],
    ]);
    captured.add(child);
    for (const [event, listener] of this.#listeners) child.on(event, listener);
    this.#timer = setTimeout(() => this.#fail(new Error("Managed role startup exceeded its original 10s deadline; retain its roots.")),
      Math.max(0, Math.ceil(this.#expiresAt - performance.now())));
    Object.freeze(this);
  }

  #fail(reason) {
    this.#failure ??= { reason };
    this.#phase = "failed";
    clearTimeout(this.#timer);
    for (const waiting of [this.#listening, this.#placed, this.#ready]) waiting.reject(this.#failure.reason);
  }

  assertCurrent() {
    if (this.#failure) throw this.#failure.reason;
    try {
      assert(!this.#closed && this.#child.pid === this.#pid && this.#child.channel === this.#channel &&
        this.#child.send === this.#send && this.#child.connected === true && this.#child.exitCode === null &&
        this.#child.signalCode === null && !this.#child.killed, "Original managed role child or IPC identity changed.");
      assert(this.#phase === "complete" || performance.now() < this.#expiresAt, "Managed role startup exceeded its original deadline.");
      for (const retained of this.#frames)
        assert(closed(retained.frame, retained.fields) && canonicalJson(retained.frame) === retained.json,
          "The original managed role startup response changed after reception.");
    } catch (reason) {
      this.#fail(reason);
      throw this.#failure.reason;
    }
  }

  #remember(frame, fields) {
    assert(closed(frame, fields), "Managed role startup response has unexpected fields.");
    const retained = { frame, fields, json: canonicalJson(frame) };
    this.#frames.push(retained);
    return retained;
  }

  #receive(frame, handle) {
    if (!frame || typeof frame !== "object" || !startupTypes.has(Object.getOwnPropertyDescriptor(frame, "type")?.value) || this.#failure) return;
    try {
      this.assertCurrent();
      assert(handle === undefined, "Managed role startup refuses transferred handles.");
      if (frame.type === "managed-role-listening") {
        assert(this.#phase === "captured" && frame.schema === 1, "Duplicate or out-of-order managed role listening response.");
        this.#remember(frame, ["type", "schema"]);
        this.#phase = "listening";
        this.#listening.resolve();
      } else if (frame.type === "cloudx-role-placed") {
        assert(this.#phase === "placing" && !this.#placedFrame && closed(frame, correlationFields) && frame.schema === 1 &&
          closed(frame.reference, referenceFields) && referenceFields.every(field => frame.reference[field] === this.#reference[field]) &&
          frame.allocationDigest === this.#digest && frame.executionId === this.#executionId,
        "Duplicate, foreign or out-of-order managed role placed response.");
        this.#placedFrame = this.#remember(frame, correlationFields);
        this.#join();
      } else if (frame.type === "cloudx-role-ready") {
        assert(this.#phase === "starting" && !this.#readyFrame && closed(frame, readyFields) &&
          frame.allocationDigest === this.#digest && frame.endpoint === this.#start.allocation.endpoint &&
          frame.pid === this.#pid && frame.processIdentity === this.#start.execution.identity && uuid(frame.instanceId),
        "Duplicate, foreign or out-of-order original role ready response.");
        this.#readyFrame = this.#remember(frame, readyFields);
        this.#join();
      } else throw new Error("Managed role child sent a parent-only startup frame.");
    } catch (reason) { this.#fail(reason); }
  }

  #join() {
    this.assertCurrent();
    if (this.#phase === "placing" && this.#placeSent && this.#placedFrame) {
      this.#phase = "placed";
      this.#placed.resolve();
    }
    if (this.#phase === "starting" && this.#startSent && this.#readyFrame) {
      this.#phase = "complete";
      clearTimeout(this.#timer);
      this.#ready.resolve(Object.freeze(structuredClone(this.#readyFrame.frame)));
    }
  }

  #dispatch(frame, stage) {
    let callbackCalled = false;
    try {
      this.#send.call(this.#child, frame, error => {
        try {
          assert(!callbackCalled, "Original managed role send callback repeated.");
          callbackCalled = true;
          if (error != null) throw error;
          this.assertCurrent();
          if (stage === "place") this.#placeSent = true;
          else this.#startSent = true;
          this.#join();
        } catch (reason) { this.#fail(reason); }
      });
    } catch (reason) { this.#fail(reason); }
  }

  waitListening() { return handled(this.#waitListening()); }

  async #waitListening() {
    this.assertCurrent();
    await this.#listening.promise;
    this.assertCurrent();
  }

  place() { return handled(this.#place()); }

  async #place() {
    try {
      this.assertCurrent();
      assert(this.#phase === "listening", "Place requires exactly one original listening response and cannot be replayed.");
      this.#phase = "placing";
      this.#dispatch(Object.freeze({ type: "cloudx-role-place", schema: 1, reference: this.#reference,
        allocationDigest: this.#digest, executionId: this.#executionId }), "place");
      await this.#placed.promise;
      this.assertCurrent();
    } catch (reason) { this.#fail(reason); throw this.#failure.reason; }
  }

  start(allocation, execution) { return handled(this.#startRole(allocation, execution)); }

  async #startRole(allocation, execution) {
    try {
      this.assertCurrent();
      assert(this.#phase === "placed", "Start requires completed placement transport and cannot be replayed.");
      const frame = structuredClone({ type: "cloudx-role-start", allocation, execution });
      assert(plain(frame.allocation) && frame.allocation.schema === 1 && plain(frame.execution) &&
        referenceFields.every(field => frame.allocation[field] === this.#reference[field]) && frame.allocation.allocationDigest === this.#digest &&
        bounded(frame.allocation.endpoint) && frame.execution.executionId === this.#executionId &&
        frame.execution.pid === this.#pid && bounded(frame.execution.identity), "Start differs from the original role launch correlation.");
      canonicalJson(frame);
      this.#start = freeze(frame);
      this.#phase = "starting";
      this.#dispatch(this.#start, "start");
      const receipt = await this.#ready.promise;
      this.assertCurrent();
      return receipt;
    } catch (reason) { this.#fail(reason); throw this.#failure.reason; }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#fail(new Error("Managed role startup exchange is closed."));
    for (const [event, listener] of this.#listeners) this.#child.off(event, listener);
  }
}
