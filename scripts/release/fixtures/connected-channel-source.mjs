import { EventEmitter } from "node:events";

/** Inert public-net actors. No socket, listener, IPC or OS operation is performed. */
export function createInertNet(inert) {
  class Socket extends EventEmitter {
    readable = true;
    writable = true;
    destroyed = false;
    connecting = false;
    pending = false;
    paused = true;
    queued = [];
    constructor(kind = "client") {
      super();
      this.kind = kind;
      inert.sockets.push(this);
    }
    connect(options) {
      this.connectOptions = options;
      this.connecting = true;
      this.pending = true;
      queueMicrotask(() => {
        if (inert.options.connectError) {
          this.emit("error", ...inert.options.connectError);
          return;
        }
        if (inert.options.noConnect) return;
        const server = inert.servers[0];
        const accepted = new Socket("accepted");
        this.peer = accepted;
        accepted.peer = this;
        Object.assign(this, {
          localAddress: "127.0.0.1", localPort: 42001,
          remoteAddress: "127.0.0.1", remotePort: 42000,
          connecting: false, pending: false,
        });
        Object.assign(accepted, {
          localAddress: "127.0.0.1", localPort: 42000,
          remoteAddress: "127.0.0.1", remotePort: 42001,
        }, inert.options.foreignTuple ?? {});
        accepted.server = server;
        server.active.add(accepted);
        server.emit("connection", accepted);
        if (inert.options.duplicate) {
          const duplicate = new Socket("foreign");
          duplicate.server = server;
          server.active.add(duplicate);
          server.emit("connection", duplicate);
        }
        this.emit("connect");
      });
      return this;
    }
    write(data, callback) {
      const bytes = Buffer.from(data);
      inert.writes.push({ socket: this, bytes });
      if (inert.options.writeThrows) throw inert.options.writeThrows[0];
      queueMicrotask(() => {
        if (inert.options.writeError) callback(...inert.options.writeError);
        else if (inert.options.delayWrite) inert.options.delayWrite.push(callback);
        else callback(null);
        if (inert.options.noData || this.destroyed) return;
        let delivered = bytes;
        if (inert.options.wrongFrame) delivered = Buffer.alloc(bytes.length, 1);
        if (inert.options.extraFrame) delivered = Buffer.concat([bytes, Buffer.from([0])]);
        const chunks = inert.options.fragment ? [delivered.subarray(0, 3), delivered.subarray(3)] : [delivered];
        for (const chunk of chunks) {
          if (this.peer.paused) this.peer.queued.push(chunk);
          else this.peer.deliver(chunk);
        }
      });
      return true;
    }
    pause() { this.paused = true; return this; }
    resume() {
      this.paused = false;
      while (!this.paused && this.queued.length) this.deliver(this.queued.shift());
      return this;
    }
    isPaused() { return this.paused; }
    setEncoding(encoding) { this.encoding = encoding; return this; }
    deliver(chunk) { this.emit("data", this.encoding ? chunk.toString(this.encoding) : chunk); }
    removeListener(event, handler) {
      const failure = inert.options.removeSocketError;
      if (failure && this.kind === "client" && event === failure.event) {
        inert.options.removeSocketError = undefined;
        throw failure.reason;
      }
      return super.removeListener(event, handler);
    }
    destroy() {
      if (inert.options.destroyThrows?.[this.kind]) throw inert.options.destroyThrows[this.kind][0];
      this.destroyed = true;
      this.readable = this.writable = false;
      const finish = () => {
        if (this.closed) return;
        this.closed = true;
        this.emit("close", false);
        this.server?.active.delete(this);
        this.server?.finishClose();
      };
      if (inert.options.delayDestroy) inert.options.delayDestroy.push(finish);
      else if (!inert.options.noSocketClose) queueMicrotask(finish);
      return this;
    }
  }
  class Server extends EventEmitter {
    listening = false;
    active = new Set();
    callbacks = [];
    closeCalls = 0;
    constructor(options, connection) {
      super();
      this.options = options;
      this.on("connection", connection);
      inert.servers.push(this);
    }
    listen(options) {
      this.listenOptions = options;
      queueMicrotask(() => {
        if (inert.options.listenError) this.emit("error", ...inert.options.listenError);
        else if (!inert.options.noListen) {
          this.listening = true;
          this.emit("listening");
        }
      });
      return this;
    }
    address() { return this.listening ? { address: "127.0.0.1", family: "IPv4", port: 42000 } : null; }
    close(callback) {
      this.closeCalls++;
      if (inert.options.closeThrows) throw inert.options.closeThrows[0];
      if (!inert.options.keepListening) this.listening = false;
      this.callbacks.push(callback);
      this.finishClose();
      return this;
    }
    finishClose() {
      if (this.closed || this.listening || this.active.size || inert.options.remoteHeld || inert.options.noListenerClose || !this.closeCalls) return;
      this.closed = true;
      queueMicrotask(() => {
        this.emit("close");
        for (const callback of this.callbacks.splice(0)) callback(...(inert.options.closeError ?? []));
      });
    }
  }
  return { default: { Socket, createServer: (options, connection) => new Server(options, connection) } };
}
