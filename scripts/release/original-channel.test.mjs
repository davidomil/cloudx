import { afterEach, beforeEach, expect, it, vi } from "vitest";

const inert = vi.hoisted(() => ({ sockets: [], servers: [], writes: [], options: {} }));
vi.mock("node:crypto", () => ({ randomBytes: () => Buffer.alloc(32, 0xa7) }));
vi.mock("node:net", async () => {
  const { createInertNet } = await import("./fixtures/connected-channel-source.mjs");
  return createInertNet(inert);
});

import { OriginalConnectedChannel } from "./original-channel.mjs";

const nonce = "11111111-1111-4111-8111-111111111111";
const allocate = (options = {}) => OriginalConnectedChannel.allocate({ nonce, timeoutMs: 20, ...options });
const turn = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const reasons = (error) => error instanceof AggregateError ? error.errors.flatMap(reasons) : [error];
const failed = async (pending) => {
  try { await pending; throw new Error("Expected allocator failure"); }
  catch (error) { return error; }
};
function settledResources() {
  expect(inert.sockets.every((socket) => socket.closed)).toBe(true);
  expect(inert.servers.every((server) => server.closed && !server.listening)).toBe(true);
  for (const socket of inert.sockets) {
    expect(socket.listenerCount("data")).toBe(0);
    expect(socket.listenerCount("connect")).toBe(0);
    expect(socket.listenerCount("error")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
  }
  expect(vi.getTimerCount()).toBe(0);
}
beforeEach(() => {
  vi.useFakeTimers();
  inert.sockets = [];
  inert.servers = [];
  inert.writes = [];
  inert.options = {};
});
afterEach(() => vi.useRealTimers());

it("proves two original counterparts and returns while server.close waits for them", async () => {
  inert.options.fragment = true;
  const channel = await allocate();
  expect(channel).toBeInstanceOf(OriginalConnectedChannel);
  expect(channel.nonce).toBe(nonce);
  expect(inert.servers[0].options).toEqual({ pauseOnConnect: true });
  expect(inert.servers[0].listenOptions).toEqual({ host: "127.0.0.1", port: 0 });
  expect(channel.first).toBe(inert.sockets[0]);
  expect(channel.second).toBe(inert.sockets[1]);
  expect(channel.first.connectOptions).toEqual({ host: "127.0.0.1", port: 42000 });
  expect(inert.servers[0].closeCalls).toBe(1);
  expect(inert.servers[0].listening).toBe(false);
  expect(inert.servers[0].closed).not.toBe(true);
  expect(channel.assertCurrent()).toBe(true);
  for (const endpoint of [channel.first, channel.second]) {
    expect(endpoint.isPaused()).toBe(true);
    expect(endpoint.listenerCount("data")).toBe(0);
    expect(endpoint.listenerCount("connect")).toBe(0);
  }
  expect(inert.writes).toHaveLength(2);
  expect(inert.writes[0].bytes).toEqual(inert.writes[1].bytes);
  expect(inert.writes[0].bytes.length).toBeLessThanOrEqual(128);
  expect(inert.writes[0].bytes.includes(Buffer.from(nonce))).toBe(false);
  let listenerClosed = false;
  channel.listenerClosed.then(() => { listenerClosed = true; });
  await turn();
  expect(listenerClosed).toBe(false);
  await channel.close();
  await channel.listenerClosed;
  expect(listenerClosed).toBe(true);
  await channel.close();
  expect(() => channel.assertCurrent()).toThrow(/closed|current/i);
  settledResources();
});

it("rejects public construction without the private original allocator", () => {
  expect(() => new OriginalConnectedChannel()).toThrow(/original|allocator/i);
});

it.each([undefined, "", "wrong", 0])("rejects invalid durable nonce %s before allocation", async (value) => {
  expect(reasons(await failed(allocate({ nonce: value })))[0]).toBeInstanceOf(Error);
  expect(inert.servers).toHaveLength(0);
  expect(inert.sockets).toHaveLength(0);
});

it.each([0, -1, 60001, 1.5, Infinity])("rejects unbounded deadline %s before allocation", async (timeoutMs) => {
  await expect(allocate({ timeoutMs })).rejects.toThrow(/timeout|bound|deadline/i);
  expect(inert.servers).toHaveLength(0);
});

it.each([
  { remotePort: 43000 }, { localPort: 43000 },
  { remoteAddress: "127.0.0.2" }, { localAddress: "127.0.0.2" },
])("rejects a foreign first accepted endpoint %s without writing a challenge", async (foreignTuple) => {
  inert.options.foreignTuple = foreignTuple;
  await expect(allocate()).rejects.toThrow(/counterpart|endpoint/i);
  expect(inert.writes).toHaveLength(0);
  expect(inert.servers[0].closeCalls).toBe(1);
  settledResources();
});

it("rejects and owns the first duplicate accepted connection without retry", async () => {
  inert.options.duplicate = true;
  await expect(allocate()).rejects.toThrow(/duplicate|connection/i);
  expect(inert.sockets).toHaveLength(3);
  expect(inert.writes).toHaveLength(0);
  settledResources();
});

it.each(["wrongFrame", "extraFrame"])("rejects %s on the exact accepted endpoint", async (fault) => {
  inert.options[fault] = true;
  const error = await failed(allocate());
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors).toHaveLength(2);
  expect(error.cause).toBe(error.errors[0]);
  for (const reason of error.errors) expect(reason.message).toMatch(/handshake|frame/i);
  settledResources();
});

it("joins both challenge writes before returning", async () => {
  inert.options.delayWrite = [];
  let resolved = false;
  const pending = allocate().then((channel) => { resolved = true; return channel; });
  await turn();
  expect(resolved).toBe(false);
  expect(inert.options.delayWrite).toHaveLength(2);
  inert.options.delayWrite.shift()(null);
  await turn();
  expect(resolved).toBe(false);
  inert.options.delayWrite.shift()(null);
  const channel = await pending;
  await channel.close();
  settledResources();
});

it.each([false, 0, undefined])("preserves primitive connection failure %s", async (reason) => {
  inert.options.connectError = [reason];
  expect(reasons(await failed(allocate()))).toContain(reason);
  settledResources();
});

it.each([false, 0, undefined])("preserves primitive listener failure %s before connect", async (reason) => {
  inert.options.listenError = [reason];
  expect(reasons(await failed(allocate()))).toContain(reason);
  expect(inert.sockets).toHaveLength(0);
  settledResources();
});

it.each([false, 0, undefined])("preserves primitive thrown write failure %s", async (reason) => {
  inert.options.writeThrows = [reason];
  expect(reasons(await failed(allocate()))).toContain(reason);
  settledResources();
});

it.each([false, 0, undefined])("preserves primitive read failure %s", async (reason) => {
  inert.options.noData = true;
  const pending = allocate();
  await turn();
  inert.sockets[1].emit("error", reason);
  expect(reasons(await failed(pending))).toContain(reason);
  settledResources();
});

it.each([false, 0, undefined])("preserves primitive write callback failure %s", async (reason) => {
  inert.options.writeError = [reason];
  expect(reasons(await failed(allocate()))).toContain(reason);
  settledResources();
});

it("bounds a stalled handshake and settles its original resources", async () => {
  inert.options.noData = true;
  const pending = failed(allocate());
  await turn();
  await vi.advanceTimersByTimeAsync(20);
  expect(reasons(await pending).some((reason) => /timed out/i.test(String(reason)))).toBe(true);
  settledResources();
});

it("does not allocate after prior cancellation", async () => {
  const controller = new AbortController();
  controller.abort(false);
  expect(reasons(await failed(allocate({ signal: controller.signal })))).toContain(false);
  expect(inert.servers).toHaveLength(0);
});

it("cancels a half connected original and removes the abort listener", async () => {
  inert.options.noConnect = true;
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const pending = allocate({ signal: controller.signal });
  await turn();
  controller.abort(0);
  expect(reasons(await failed(pending))).toContain(0);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  settledResources();
});

it("does not claim listener settlement while a remote copy is retained", async () => {
  const channel = await allocate();
  inert.options.remoteHeld = true;
  const pending = failed(channel.close());
  await turn();
  expect(inert.sockets.every((socket) => socket.closed)).toBe(true);
  expect(inert.servers[0].closed).not.toBe(true);
  await vi.advanceTimersByTimeAsync(20);
  expect(reasons(await pending).some((reason) => /retained.*unknown|unknown.*retain/i.test(String(reason)))).toBe(true);
  let listenerClosed = false;
  channel.listenerClosed.then(() => { listenerClosed = true; });
  await turn();
  expect(listenerClosed).toBe(false);
  inert.options.remoteHeld = false;
  inert.servers[0].finishClose();
  await channel.listenerClosed;
  expect(listenerClosed).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("joins delayed socket close observations before final settlement", async () => {
  const channel = await allocate();
  inert.options.delayDestroy = [];
  let closed = false;
  const pending = channel.close().then(() => { closed = true; });
  await turn();
  expect(closed).toBe(false);
  expect(inert.options.delayDestroy).toHaveLength(2);
  inert.options.delayDestroy.shift()();
  await turn();
  expect(closed).toBe(false);
  inert.options.delayDestroy.shift()();
  await pending;
  settledResources();
});

it.each([false, 0, undefined])("retains unexpected listener failure %s after allocation", async (reason) => {
  const channel = await allocate();
  inert.servers[0].emit("error", reason);
  expect(() => channel.assertCurrent()).toThrow();
  expect(reasons(await failed(channel.close()))).toContain(reason);
  expect(reasons(await failed(channel.listenerClosed))).toContain(reason);
  settledResources();
});

it.each([false, 0, undefined])("preserves primary and primitive listener close callback failure %s", async (cleanup) => {
  inert.options.connectError = [new Error("original connect failed")];
  inert.options.closeError = [cleanup];
  const errors = reasons(await failed(allocate()));
  expect(errors[0].message).toBe("original connect failed");
  expect(errors).toContain(cleanup);
  settledResources();
});

it("bounds missing close observations and retains their monitors", async () => {
  const channel = await allocate();
  inert.options.noSocketClose = true;
  const pending = failed(channel.close());
  await turn();
  await vi.advanceTimersByTimeAsync(20);
  expect(reasons(await pending).some((reason) => /unknown/i.test(String(reason)))).toBe(true);
  expect(inert.sockets.every((socket) => socket.listenerCount("close") > 0)).toBe(true);
  expect(inert.servers[0].listenerCount("error")).toBeGreaterThan(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves destruction errors beside the primary fault and retained unknown", async () => {
  inert.options.connectError = [false];
  inert.options.destroyThrows = { client: [0] };
  const pending = failed(allocate());
  await turn();
  await vi.advanceTimersByTimeAsync(20);
  const errors = reasons(await pending);
  expect(errors[0]).toBe(false);
  expect(errors).toContain(0);
  expect(errors.some((reason) => /unknown/i.test(String(reason)))).toBe(true);
});

it.each([false, 0, undefined])("preserves primary and temporary listener removal failure %s", async (cleanup) => {
  inert.options.connectError = [new Error("original connect failed")];
  inert.options.removeSocketError = { event: "connect", reason: cleanup };
  const errors = reasons(await failed(allocate()));
  expect(errors[0].message).toBe("original connect failed");
  expect(errors).toContain(cleanup);
  expect(inert.sockets.every((socket) => socket.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, 0, undefined])("preserves primary and final socket listener removal failure %s", async (cleanup) => {
  const channel = await allocate();
  channel.first.emit("error", new Error("original socket failed"));
  inert.options.removeSocketError = { event: "error", reason: cleanup };
  const errors = reasons(await failed(channel.close()));
  expect(errors[0].message).toBe("original socket failed");
  expect(errors).toContain(cleanup);
  expect(inert.sockets.every((socket) => socket.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, 0, undefined])("preserves primary and abort listener removal failure %s", async (cleanup) => {
  const controller = new AbortController();
  inert.options.connectError = [new Error("original connect failed")];
  const remove = vi.spyOn(controller.signal, "removeEventListener").mockImplementation(() => { throw cleanup; });
  const errors = reasons(await failed(allocate({ signal: controller.signal })));
  expect(errors[0].message).toBe("original connect failed");
  expect(errors).toContain(cleanup);
  remove.mockRestore();
  expect(inert.sockets.every((socket) => socket.closed)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects a close request that did not stop admission", async () => {
  inert.options.keepListening = true;
  const pending = failed(allocate());
  await turn();
  await vi.advanceTimersByTimeAsync(20);
  expect(reasons(await pending).some((reason) => /admission|listening/i.test(String(reason)))).toBe(true);
  expect(inert.servers[0].closeCalls).toBe(1);
});

it("checks exact original endpoint currentness after handoff", async () => {
  const channel = await allocate();
  channel.second.remotePort++;
  expect(() => channel.assertCurrent()).toThrow(/counterpart|endpoint|current/i);
  await channel.close();
  settledResources();
});
