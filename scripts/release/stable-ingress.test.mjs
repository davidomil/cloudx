import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ createServer: vi.fn(), request: vi.fn() }));
vi.mock("node:http", () => ({
  default: { createServer: fake.createServer, request: fake.request },
}));
vi.mock("node:https", () => ({ default: { createServer: fake.createServer } }));
import {
  StableIngress,
  publicHeaders,
  publicTarget,
} from "./stable-ingress.mjs";

function fixture() {
  const active = {
    operationId: "update",
    generation: 2,
    manifestDigest: "manifest",
    components: ["old-web", "lifecycle", "broker"],
    runtimes: {
      web: {
        launchRef: {
          operationId: "update",
          role: "web",
          allocationId: "old-web",
        },
      },
    },
  };
  const state = {
    active,
    operations: { update: {} },
    leases: {},
    handoffs: {},
  };
  let queue = Promise.resolve();
  const journal = {
    read: async () => structuredClone(state),
    readExisting: read => read(structuredClone(state)),
    withTransaction: (change) => {
      const work = queue.then(async () => {
        const copy = structuredClone(state);
        const result = await change(copy);
        Object.assign(state, copy);
        return result;
      });
      queue = work.then(
        () => undefined,
        () => undefined,
      );
      return work;
    },
  };
  const ingress = new StableIngress({
    journal,
    hostInstanceId: "original-host",
    host: "127.0.0.1",
    port: 3001,
    trustedOrigins: ["http://localhost:3001"],
  });
  const web = {
    launchRef: active.runtimes.web.launchRef,
    endpoint: "/owned/old.sock", generation: 2, manifestDigest: "manifest",
  };
  return { ingress, journal, state, web };
}
function browser(
  pathname = "/api/work",
  headers = ["Host", "localhost:3001", "Origin", "http://localhost:3001"],
) {
  const request = new PassThrough();
  Object.assign(request, {
    url: pathname,
    rawHeaders: headers,
    method: "POST",
    complete: true,
  });
  const reply = new PassThrough();
  reply.resume();
  reply.writeHead = vi.fn((status) => {
    reply.statusCode = status;
    reply.headersSent = true;
  });
  return { request, reply };
}
beforeEach(() => {
  fake.createServer.mockReset();
  fake.request.mockReset();
  fake.createServer.mockImplementation(() => {
    const server = new EventEmitter();
    server.listening = false;
    server.listen = (_port, _host, done) => {
      server.listening = true;
      done();
    };
    server.address = () => ({
      address: "127.0.0.1",
      family: "IPv4",
      port: 3001,
    });
    server.close = (done) => {
      server.listening = false;
      done();
    };
    return server;
  });
});
it.each([
  "/internal/lifecycle",
  "/v1/promote",
  "/%69nternal/lifecycle",
  "/%2569nternal/lifecycle",
  "/a/../internal",
  "/internal;x/a",
  "//internal/a",
  "http://target/internal",
  "/%2525252569nternal/lifecycle",
  "/%2f%2finternal/lifecycle",
])("never routes a private or non-origin request target: %s", (target) =>
  expect(publicTarget(target)).toBe(false),
);
it("removes client routing/forwarding and connection-nominated headers while preserving browser identity", () => {
  expect(
    publicHeaders([
      "Host",
      "localhost:3001",
      "Origin",
      "http://localhost:3001",
      "Connection",
      "x-secret, keep-alive",
      "X-Secret",
      "no",
      "X-Cloudx-Web-Generation",
      "forged",
      "Forwarded",
      "forged",
      "X-Forwarded-Host",
      "forged",
      "Accept",
      "application/json",
    ]),
  ).toEqual([
    "Host",
    "localhost:3001",
    "Origin",
    "http://localhost:3001",
    "Accept",
    "application/json",
  ]);
});
it("admits an exact original selection with durable roots before forwarding once", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  let response;
  fake.request.mockImplementation((options, receive) => {
    expect(Object.values(f.state.leases)[0].components).toEqual([
      "old-web",
      "lifecycle",
      "broker",
    ]);
    expect(options.socketPath).toBe("/owned/old.sock");
    const upstream = new PassThrough();
    upstream.resume();
    response = new PassThrough();
    Object.assign(response, {
      statusCode: 200,
      rawHeaders: ["Content-Type", "text/plain"],
      complete: true,
    });
    receive(response);
    return upstream;
  });
  const b = browser("/assets/work");
  await f.ingress.handle(b.request, b.reply);
  b.request.end("original body");
  response.end("original answer");
  await vi.waitFor(() => expect(f.state.leases).toEqual({}));
  expect(fake.request).toHaveBeenCalledTimes(1);
  expect(b.reply.statusCode).toBe(200);
});
it("keeps an accepted HTTP request on its original target when new work selects a new web generation", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  const responses = [];
  fake.request.mockImplementation((_options, receive) => {
    const upstream = new PassThrough();
    upstream.resume();
    const response = new PassThrough();
    Object.assign(response, {
      statusCode: 200,
      rawHeaders: [],
      complete: true,
    });
    responses.push(response);
    receive(response);
    return upstream;
  });
  const first = browser("/assets/original.js");
  await f.ingress.handle(first.request, first.reply);
  first.request.end();
  expect(Object.values(f.state.leases)[0].components).toContain("old-web");
  f.state.active = {
    ...f.state.active,
    operationId: "next",
    generation: 3,
    components: ["new-web", "lifecycle", "broker"],
    runtimes: {
      web: {
        launchRef: {
          operationId: "next",
          role: "web",
          allocationId: "new-web",
        },
      },
    },
  };
  f.state.operations.next = {};
  await f.ingress.select(f.state.active, {
    launchRef: f.state.active.runtimes.web.launchRef,
    endpoint: "/owned/new.sock", generation: 3, manifestDigest: "manifest",
  });
  const second = browser("/assets/new.js");
  await f.ingress.handle(second.request, second.reply);
  second.request.end();
  expect(
    fake.request.mock.calls.map(([options]) => options.socketPath),
  ).toEqual(["/owned/old.sock", "/owned/new.sock"]);
  expect(
    Object.values(f.state.leases).map((lease) => lease.components),
  ).toEqual([
    ["old-web", "lifecycle", "broker"],
    ["new-web", "lifecycle", "broker"],
  ]);
  responses.forEach((response) => response.end());
  await vi.waitFor(() => expect(f.state.leases).toEqual({}));
  expect(fake.request).toHaveBeenCalledTimes(2);
});
it("refuses stale selection and foreign origins before forwarding or a request lease", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  const foreign = browser("/api/work", [
    "Host",
    "localhost:3001",
    "Origin",
    "http://foreign",
  ]);
  await f.ingress.handle(foreign.request, foreign.reply);
  f.state.active.generation++;
  const stale = browser();
  await f.ingress.handle(stale.request, stale.reply);
  expect(fake.request).not.toHaveBeenCalled();
  expect(f.state.leases).toEqual({});
});
it("keeps roots when an admitted HTTP response or socket settlement is unknown", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  let upstream;
  fake.request.mockImplementation(() => {
    upstream = new PassThrough();
    upstream.resume();
    return upstream;
  });
  const b = browser();
  await f.ingress.handle(b.request, b.reply);
  b.request.end();
  upstream.emit("error", new Error("unknown dispatch"));
  expect(Object.keys(f.state.leases)).toHaveLength(1);
  expect(fake.request).toHaveBeenCalledTimes(1);
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1);
});
it("reserves the final allocation atomically across concurrent requests and retains unknown quota", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  f.state.handoffs["original-ingress-allocations"] = {
    kind: "ingress-allocations",
    count: 1023,
    revision: 1023,
  };
  fake.request.mockImplementation(() => {
    const request = new PassThrough();
    request.resume();
    return request;
  });
  const first = browser(),
    second = browser();
  await Promise.all([
    f.ingress.handle(first.request, first.reply),
    f.ingress.handle(second.request, second.reply),
  ]);
  expect(fake.request).toHaveBeenCalledTimes(1);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1024);
  const third = browser();
  await f.ingress.handle(third.request, third.reply);
  expect(fake.request).toHaveBeenCalledTimes(1);
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1024);
});
it("counts an unknown reservation even when endpoint loss prevents its in-memory acceptance", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  f.state.handoffs["original-ingress-allocations"] = {
    kind: "ingress-allocations",
    count: 1023,
    revision: 1023,
  };
  const transact = f.journal.withTransaction,
    address = f.ingress.server.address;
  f.journal.withTransaction = async (change) => {
    const result = await transact(change);
    f.ingress.server.address = () => ({
      address: "127.0.0.1",
      family: "IPv4",
      port: 3002,
    });
    return result;
  };
  const first = browser();
  await f.ingress.handle(first.request, first.reply);
  expect(fake.request).not.toHaveBeenCalled();
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1024);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
  f.journal.withTransaction = transact;
  f.ingress.server.address = address;
  const next = browser();
  await f.ingress.handle(next.request, next.reply);
  expect(fake.request).not.toHaveBeenCalled();
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1024);
});
function memorySocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.pause = vi.fn();
  socket.resume = vi.fn();
  socket.write = vi.fn();
  socket.end = vi.fn();
  socket.pipe = vi.fn((peer) => peer);
  socket.destroy = () => {
    if (!socket.destroyed) {
      socket.destroyed = true;
      socket.emit("close");
    }
  };
  return socket;
}
function webSocketRequest() {
  const request = browser("/ws/terminal").request;
  request.method = "GET";
  request.rawHeaders.push(
    "Connection",
    "Upgrade",
    "Upgrade",
    "websocket",
    "Sec-WebSocket-Version",
    "13",
    "Sec-WebSocket-Key",
    "dGhlIHNhbXBsZSBub25jZQ==",
  );
  return request;
}
it("keeps the original WebSocket target and roots across replacement and an unproved close", async () => {
  const f = fixture();
  await f.ingress.listen();
  await f.ingress.select(f.state.active, f.web);
  let upstream;
  fake.request.mockImplementation(() => {
    upstream = new EventEmitter();
    upstream.end = vi.fn();
    upstream.destroy = vi.fn();
    return upstream;
  });
  const socket = memorySocket(),
    target = memorySocket();
  await f.ingress.upgrade(
    webSocketRequest(),
    socket,
    Buffer.from("accepted-original-head"),
  );
  f.state.active = {
    ...f.state.active,
    operationId: "next",
    generation: 3,
    runtimes: {
      web: {
        launchRef: {
          operationId: "next",
          role: "web",
          allocationId: "new-web",
        },
      },
    },
  };
  f.state.operations.next = {};
  await f.ingress.select(f.state.active, {
    launchRef: f.state.active.runtimes.web.launchRef,
    endpoint: "/owned/new.sock", generation: 3, manifestDigest: "manifest",
  });
  upstream.emit(
    "upgrade",
    { rawHeaders: ["Connection", "Upgrade", "Upgrade", "websocket"] },
    target,
    Buffer.alloc(0),
  );
  expect(fake.request.mock.calls[0][0].socketPath).toBe("/owned/old.sock");
  expect(socket.pipe).toHaveBeenCalledWith(target);
  expect(target.write).toHaveBeenCalledWith(
    Buffer.from("accepted-original-head"),
  );
  socket.destroy();
  expect(Object.values(f.state.leases)[0].components).toContain("old-web");
  expect(f.state.handoffs["original-ingress-allocations"].count).toBe(1);
  expect(fake.request).toHaveBeenCalledTimes(1);
});
it.each(["method", "protocol", "private-route"])(
  "refuses an invalid WebSocket %s before reservation or proxy",
  async (invalid) => {
    const f = fixture();
    await f.ingress.listen();
    await f.ingress.select(f.state.active, f.web);
    const request = webSocketRequest();
    if (invalid === "method") request.method = "POST";
    if (invalid === "protocol")
      request.rawHeaders[request.rawHeaders.indexOf("websocket")] = "foreign";
    if (invalid === "private-route") request.url = "/ws/../internal/lifecycle";
    await f.ingress.upgrade(request, memorySocket(), Buffer.alloc(0));
    expect(fake.request).not.toHaveBeenCalled();
    expect(f.state.leases).toEqual({});
  },
);
