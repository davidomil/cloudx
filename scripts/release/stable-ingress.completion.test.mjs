import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ createServer: vi.fn(), request: vi.fn() }));
vi.mock("node:http", () => ({ default: transport }));
vi.mock("node:https", () => ({ default: transport }));
import { StableIngress } from "./stable-ingress.mjs";

beforeEach(() => {
  transport.request.mockReset();
  transport.createServer.mockImplementation(() => {
    const server = new EventEmitter();
    server.listening = false;
    server.listen = (port, host, done) => { server.listening = true; done(); };
    server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 3001 });
    server.close = (done) => { server.listening = false; done(); };
    return server;
  });
});

async function fixture({ holdUpload = false, complete = true } = {}) {
  const launchRef = { operationId: "update", role: "web", allocationId: "original-web" };
  const active = { operationId: "update", generation: 2, manifestDigest: "manifest", components: ["web-root", "lifecycle-root", "broker-root"], runtimes: { web: { launchRef } } };
  const state = { active, operations: { update: {} }, leases: {}, handoffs: {} };
  let serial = Promise.resolve();
  const journal = {
    read: async () => structuredClone(state),
    withTransaction(change) {
      const work = serial.then(async () => {
        const copy = structuredClone(state);
        const result = await change(copy);
        Object.assign(state, copy);
        return result;
      });
      serial = work.then(() => undefined, () => undefined);
      return work;
    },
  };
  const ingress = new StableIngress({ journal, hostInstanceId: "original-host", host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost:3001"] });
  await ingress.listen();
  await ingress.select(active, { launchRef, endpoint: "/owned/original-web.sock" });
  const uploadCallbacks = [];
  const upstream = new Writable({ write(chunk, encoding, done) { if (holdUpload) uploadCallbacks.push(done); else done(); } });
  const response = new PassThrough();
  Object.assign(response, { statusCode: 200, rawHeaders: [], complete });
  transport.request.mockImplementation((_options, receive) => {
    queueMicrotask(() => receive(response));
    return upstream;
  });
  const request = new PassThrough();
  Object.assign(request, { url: "/api/work", method: "POST", complete: true, rawHeaders: ["Host", "localhost:3001", "Origin", "http://localhost:3001"] });
  const reply = new PassThrough();
  reply.resume();
  reply.writeHead = (status) => { reply.statusCode = status; reply.headersSent = true; };
  return { ingress, state, upstream, response, request, reply, uploadCallbacks };
}

it("control: complete upload and response settle their one original HTTP lease", async () => {
  const context = await fixture();
  await context.ingress.handle(context.request, context.reply);
  context.request.end("bounded upload");
  context.response.end("answer");
  await vi.waitFor(() => expect(Object.keys(context.state.leases)).toHaveLength(0));
  expect(context.upstream.writableFinished).toBe(true);
  expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0);
  expect(transport.request).toHaveBeenCalledTimes(1);
});

it("desired: early complete response must not retire a still-buffered original upstream upload", async () => {
  const context = await fixture({ holdUpload: true });
  try {
    await context.ingress.handle(context.request, context.reply);
    context.request.end("original upload not yet flushed");
    await vi.waitFor(() => expect(context.upstream.writableLength).toBeGreaterThan(0));
    context.response.end("early answer");
    await vi.waitFor(() => expect(context.reply.writableFinished).toBe(true));
    await Promise.resolve();
    await Promise.resolve();
    expect(context.request.complete).toBe(true);
    expect(context.upstream.writableFinished).toBe(false);
    expect(context.upstream.writableLength).toBeGreaterThan(0);
    expect(Object.keys(context.state.leases)).toHaveLength(1);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
  } finally {
    context.uploadCallbacks.forEach((done) => done());
    context.request.destroy();
    context.upstream.destroy();
    context.response.destroy();
    context.reply.destroy();
  }
});

it("control: incomplete response retains its original lease and quota", async () => {
  const context = await fixture({ complete: false });
  await context.ingress.handle(context.request, context.reply);
  context.request.end("upload");
  context.response.end("incomplete answer");
  await vi.waitFor(() => expect(context.reply.writableFinished).toBe(true));
  expect(Object.keys(context.state.leases)).toHaveLength(1);
  expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
});

it("releases once when the held original upload flushes after the response finishes", async () => {
  const context = await fixture({ holdUpload: true });
  await context.ingress.handle(context.request, context.reply);
  context.request.end("held original upload");
  await vi.waitFor(() => expect(context.uploadCallbacks).toHaveLength(1));
  context.response.end("early answer");
  await vi.waitFor(() => expect(context.reply.writableFinished).toBe(true));
  expect(Object.keys(context.state.leases)).toHaveLength(1);
  context.uploadCallbacks[0]();
  await vi.waitFor(() => expect(Object.keys(context.state.leases)).toHaveLength(0));
  expect(context.upstream.writableFinished).toBe(true);
  expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0);
  expect(transport.request).toHaveBeenCalledOnce();
});

it.each(["upload-error", "request-abort", "response-error", "response-abort", "reply-error"])(
  "retains the original lease after %s even when the buffered upload later flushes",
  async (failure) => {
    const context = await fixture({ holdUpload: true });
    try {
      await context.ingress.handle(context.request, context.reply);
      context.request.end("held original upload");
      await vi.waitFor(() => expect(context.uploadCallbacks).toHaveLength(1));
      context.response.end("early answer");
      await vi.waitFor(() => expect(context.reply.writableFinished).toBe(true));
      const error = new Error("Original transport is unresolved.");
      if (failure === "upload-error") context.upstream.emit("error", error);
      if (failure === "request-abort") context.request.emit("aborted");
      if (failure === "response-error") context.response.emit("error", error);
      if (failure === "response-abort") context.response.emit("aborted");
      if (failure === "reply-error") context.reply.emit("error", error);
      context.uploadCallbacks[0]();
      await new Promise(resolve => setImmediate(resolve));
      expect(Object.keys(context.state.leases)).toHaveLength(1);
      expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
      expect(transport.request).toHaveBeenCalledOnce();
    } finally {
      context.request.destroy();
      context.upstream.destroy();
      context.response.destroy();
      context.reply.destroy();
    }
  },
);

it.each(["request", "response"])("retains an already aborted %s direction even with parsed-complete flags", async (direction) => {
  const context = await fixture();
  context[direction].aborted = true;
  await context.ingress.handle(context.request, context.reply);
  context.request.end("original upload");
  context.response.end("original answer");
  await vi.waitFor(() => expect(context.reply.writableFinished).toBe(true));
  expect(context.upstream.writableFinished).toBe(true);
  expect(Object.keys(context.state.leases)).toHaveLength(1);
  expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
});
