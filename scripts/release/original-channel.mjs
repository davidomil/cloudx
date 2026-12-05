import net from "node:net";
import { randomBytes } from "node:crypto";

const original = Symbol("original connected channel");
const host = "127.0.0.1";
const noncePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const failure = (errors) => errors.length === 1
  ? errors[0]
  : new AggregateError(errors, "Original connected channel failed; retain its roots.", { cause: errors[0] });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** Public loopback TCP only. The brand describes these exact objects in this trusted JS realm. */
export class OriginalConnectedChannel {
  #owner;
  constructor(token, owner) {
    check(token === original, "Only the original connected-channel allocator can construct this owner.");
    this.#owner = owner;
    Object.freeze(this);
  }
  static async allocate({ nonce, signal, timeoutMs = 10_000 } = {}) {
    check(typeof nonce === "string" && noncePattern.test(nonce), "Original channel requires the exact bounded durable offer nonce.");
    check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000, "Original channel timeout must be bounded from 1 to 60000 ms.");
    check(signal === undefined || (
      typeof signal?.aborted === "boolean" &&
      typeof signal.addEventListener === "function" &&
      typeof signal.removeEventListener === "function"
    ), "Original channel requires an AbortSignal.");
    if (signal?.aborted) throw signal.reason;
    const owner = new ChannelAllocation(nonce, signal, timeoutMs);
    try {
      await owner.connect();
      return new OriginalConnectedChannel(original, owner);
    } catch (error) {
      if (!owner.errors.length) owner.fail(error);
      await owner.close();
      throw error;
    }
  }
  get nonce() { return this.#owner.nonce; }
  get first() { return this.#owner.first; }
  get second() { return this.#owner.second; }
  get listenerClosed() { return this.#owner.listener.promise; }
  assertCurrent() { return this.#owner.assertCurrent(); }
  close() { return this.#owner.close(); }
}

class ChannelAllocation {
  errors = [];
  listenerErrors = [];
  sockets = [];
  temporary = [];
  monitors = [];
  retainedCleanup = [];
  failed = deferred();
  accepted = deferred();
  listener = deferred();
  changed = deferred();
  pendingWrites = 0;
  closing = false;
  listenerCloseRequested = false;
  listenerEventObserved = false;
  listenerCallbackObserved = false;
  listenerSettled = false;
  constructor(nonce, signal, timeoutMs) {
    this.nonce = nonce;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }
  fail(error, listener = false) {
    this.errors.push(error);
    if (listener) this.listenerErrors.push(error);
    this.failed.reject(this.errors[0]);
    this.wake();
  }
  wake() {
    this.changed.resolve();
    this.changed = deferred();
  }
  wait(promise) { return Promise.race([promise, this.failed.promise]); }
  watch(emitter, event, handler, temporary = false) {
    const remove = () => emitter.removeListener(event, handler);
    (temporary ? this.temporary : this.monitors).push(remove);
    emitter.on(event, handler);
    return remove;
  }
  cleanup(action, resource) {
    try { action(); }
    catch (error) {
      this.fail(error);
      this.retainedCleanup.push({ resource, action });
    }
  }
  stopAllocation() {
    const deadline = this.deadline, abort = this.abort;
    if (deadline !== undefined) this.cleanup(() => clearTimeout(deadline), "allocation timer");
    this.deadline = undefined;
    if (abort) this.cleanup(() => this.signal.removeEventListener("abort", abort), "abort listener");
    this.abort = undefined;
    for (const remove of this.temporary.splice(0)) this.cleanup(remove, "allocation listener");
  }
  ownSocket(socket) {
    check(socket instanceof net.Socket, "Original listener returned an invalid Socket endpoint.");
    const record = { socket, closed: false };
    this.sockets.push(record);
    this.watch(socket, "error", (error) => this.fail(error));
    this.watch(socket, "end", () => {
      if (!this.closing) this.fail(new Error("Original channel endpoint ended before custody settlement."));
    });
    this.watch(socket, "close", (hadError) => {
      record.closed = true;
      if (!this.closing) this.fail(new Error("Original channel endpoint closed before custody settlement."));
      else if (hadError && !this.errors.length) this.fail(new Error("Original channel endpoint closed with an unobserved transmission error."));
      this.wake();
    });
    if (this.closing) this.destroy(record);
    return socket;
  }
  accept(socket) {
    try {
      this.ownSocket(socket);
      check(!this.second && !this.listenerCloseRequested && this.first, "Original channel received a foreign or duplicate connection.");
      this.second = socket;
      socket.pause();
      this.accepted.resolve();
    } catch (error) { this.fail(error); }
  }
  async connect() {
    this.deadline = setTimeout(() => this.fail(new Error("Original channel allocation timed out.")), this.timeoutMs);
    if (this.signal) {
      this.abort = () => this.fail(this.signal.reason);
      this.signal.addEventListener("abort", this.abort, { once: true });
      if (this.signal.aborted) throw this.signal.reason;
    }
    this.acceptConnection = (socket) => this.accept(socket);
    this.server = net.createServer({ pauseOnConnect: true }, this.acceptConnection);
    this.watch(this.server, "error", (error) => this.fail(error, true));
    this.watch(this.server, "close", () => {
      this.listenerEventObserved = true;
      if (!this.listenerCloseRequested) this.fail(new Error("Original channel listener closed unexpectedly."), true);
      this.settleListener();
    });
    const listening = deferred();
    this.watch(this.server, "listening", () => listening.resolve(), true);
    this.server.listen({ host, port: 0 });
    await this.wait(listening.promise);
    const address = this.server.address();
    check(this.server.listening && address?.address === host && address.family === "IPv4" && Number.isInteger(address.port) && address.port > 0 && address.port <= 65535, "Original channel listener did not bind its exact loopback endpoint.");
    this.port = address.port;
    this.first = this.ownSocket(new net.Socket());
    this.first.pause();
    const connected = deferred();
    this.watch(this.first, "connect", () => connected.resolve(), true);
    this.first.connect({ host, port: this.port });
    await this.wait(Promise.all([connected.promise, this.accepted.promise]));
    this.assertCounterparts();
    await this.handshake();
    for (const socket of [this.first, this.second]) socket.pause();
    this.stopAllocation();
    this.stopAdmission();
    this.assertCurrent();
  }
  assertCounterparts() {
    const first = this.first, second = this.second;
    check(first && second && first !== second && [first, second].every((socket) =>
      !socket.destroyed && socket.readable && socket.writable && !socket.connecting && !socket.pending &&
      socket.localAddress === host && socket.remoteAddress === host &&
      Number.isInteger(socket.localPort) && Number.isInteger(socket.remotePort) &&
      socket.localPort > 0 && socket.remotePort > 0 && socket.localPort <= 65535 && socket.remotePort <= 65535
    ) && first.remotePort === this.port && second.localPort === this.port &&
      first.localPort === second.remotePort && first.remotePort === second.localPort &&
      first.localAddress === second.remoteAddress && first.remoteAddress === second.localAddress &&
      first.localPort !== first.remotePort,
    "Original channel endpoints are not the exact connected counterparts.");
    if (this.clientPort !== undefined) check(first.localPort === this.clientPort, "Original channel endpoint currentness changed.");
    else this.clientPort = first.localPort;
  }
  assertCurrent() {
    if (this.errors.length) throw failure(this.errors);
    check(!this.closing && this.listenerCloseRequested && !this.server.listening, "Original channel is closed or listener admission is still open.");
    this.assertCounterparts();
    return true;
  }
  readFrame(socket, frame) {
    const received = deferred();
    let bytes = 0;
    this.watch(socket, "data", (chunk) => {
      try {
        check(Buffer.isBuffer(chunk) && chunk.length > 0 && bytes + chunk.length <= frame.length && chunk.equals(frame.subarray(bytes, bytes + chunk.length)), "Original channel handshake requires one exact bounded private frame.");
        bytes += chunk.length;
        if (bytes === frame.length) received.resolve();
      } catch (error) { this.fail(error); }
    }, true);
    return received.promise;
  }
  writeFrame(socket, frame) {
    const written = deferred();
    this.pendingWrites++;
    let completed = false;
    const complete = (...args) => {
      if (completed) {
        this.fail(new Error("Original channel handshake write completed more than once."));
        return;
      }
      completed = true;
      this.pendingWrites--;
      if (args.length && args[0] !== null) this.fail(args[0]);
      else written.resolve();
      this.wake();
    };
    try { socket.write(frame, complete); }
    catch (error) {
      if (!completed) { completed = true; this.pendingWrites--; }
      this.fail(error);
    }
    return written.promise;
  }
  async handshake() {
    const secret = randomBytes(32);
    check(Buffer.isBuffer(secret) && secret.length === 32, "Original channel requires a fresh private handshake secret.");
    const frame = Buffer.concat([Buffer.from("cloudx-original-channel-v1\0"), secret]);
    secret.fill(0);
    try {
      const reads = [this.readFrame(this.first, frame), this.readFrame(this.second, frame)];
      this.first.resume();
      this.second.resume();
      const writes = [this.writeFrame(this.first, frame), this.writeFrame(this.second, frame)];
      await this.wait(Promise.all([...reads, ...writes]));
    } finally { frame.fill(0); }
  }
  stopAdmission() {
    if (this.listenerCloseRequested) return;
    this.listenerCloseRequested = true;
    if (!this.server) {
      this.listenerEventObserved = this.listenerCallbackObserved = true;
      this.settleListener();
      return;
    }
    try {
      this.server.close((...args) => {
        this.listenerCallbackObserved = true;
        if (args.length) this.fail(args[0], true);
        this.settleListener();
      });
      if (this.server.listening) this.fail(new Error("Original channel listener close did not stop admission."), true);
    } catch (error) { this.fail(error, true); }
  }
  settleListener() {
    if (!this.listenerSettled && this.listenerEventObserved && this.listenerCallbackObserved && !this.server?.listening) {
      this.listenerSettled = true;
      if (this.listenerErrors.length) this.listener.reject(failure(this.listenerErrors));
      else this.listener.resolve();
    }
    this.wake();
  }
  destroy(record) {
    if (record.closed) return;
    try { record.socket.destroy(); }
    catch (error) { this.fail(error); }
  }
  close() {
    this.closingPromise ??= this.settle();
    return this.closingPromise;
  }
  async settle() {
    this.closing = true;
    this.stopAllocation();
    this.stopAdmission();
    for (const record of this.sockets) this.destroy(record);
    const deadline = deferred();
    let timer;
    let retainedUnknown = false;
    try {
      try { timer = setTimeout(() => deadline.resolve(false), this.timeoutMs); }
      catch (error) { this.fail(error); deadline.resolve(false); }
      while (!this.listenerSettled || this.pendingWrites || this.sockets.some((record) => !record.closed)) {
        const changed = this.changed.promise.then(() => true);
        if (!await Promise.race([changed, deadline.promise])) {
          retainedUnknown = true;
          break;
        }
      }
    } finally {
      if (timer !== undefined) this.cleanup(() => clearTimeout(timer), "cleanup timer");
    }
    if (this.listenerSettled && !this.pendingWrites && this.sockets.every((record) => record.closed)) {
      for (const remove of this.monitors.splice(0)) this.cleanup(remove, "resource listener");
      if (this.server) this.cleanup(() => this.server.removeListener("connection", this.acceptConnection), "connection listener");
    }
    if (retainedUnknown || this.retainedCleanup.length) {
      const unknown = new Error("Original connected channel cleanup retained unknown resources; retain all roots.");
      unknown.code = "ERR_ORIGINAL_CHANNEL_RETAINED_UNKNOWN";
      unknown.retained = Object.freeze({
        listenerClosed: this.listenerSettled,
        socketClosePending: this.sockets.filter((record) => !record.closed).length,
        writeCallbacksPending: this.pendingWrites,
        cleanupUnknown: this.retainedCleanup.length,
      });
      this.fail(unknown);
    }
    if (this.errors.length) throw failure(this.errors);
  }
}
