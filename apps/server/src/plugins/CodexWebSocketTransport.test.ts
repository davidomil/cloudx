import { Duplex } from "node:stream";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { clientFrame as frame } from "./CodexWebSocket.fixture.js";

const { CodexWebSocketTransport } = await import(new URL("../../helpers/codex-websocket-transport.mjs", import.meta.url).href);
const transports: Duplex[] = [];
afterEach(() => { for (const transport of transports.splice(0)) transport.destroy(); });
const request = (bytes = 0) => JSON.stringify({ id: 1, method: "fs/writeFile", params: { dataBase64: "A".repeat(bytes) } });
function connection(limit = 200_000) {
  const written: Buffer[] = [];
  const raw = new Duplex({ read() {}, write(bytes, _encoding, callback) { written.push(Buffer.from(bytes)); callback(); } });
  const transport = new CodexWebSocketTransport(raw, { maxEncodedBytes: limit });
  const errors: Error[] = [];
  transport.on("error", (error: Error) => errors.push(error));
  transports.push(transport);
  return { raw, transport, written, errors };
}

it("propagates TCP EOF after all accepted input instead of leaving the client in closing", async () => {
  const { raw, transport } = connection();
  const received: Buffer[] = [];
  transport.on("data", (bytes: Buffer) => received.push(bytes));
  transport.start(Buffer.alloc(0));
  raw.push(frame(request()));
  raw.push(null);
  await expect.poll(() => transport.readableEnded, { timeout: 300 }).toBe(true);
  expect(Buffer.concat(received)).toEqual(frame(request(), { mask: Buffer.alloc(4) }));
});

it("stops at receiver pressure and resumes the complete buffered message before reading its successor", async () => {
  const { raw, transport } = connection();
  const first = request(150_000), next = request();
  transport.start(Buffer.alloc(0));
  raw.push(Buffer.concat([frame(first), frame(next)]));
  await setImmediate();
  expect(transport.readableLength).toBeLessThanOrEqual(transport.maxWireBatchBytes);
  expect(transport.blocked).toBe(true);
  expect(transport.input.retainedBytes).toBeLessThanOrEqual(150_100);
  const received: Buffer[] = [];
  transport.on("data", (bytes: Buffer) => received.push(bytes));
  await expect.poll(() => received.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(frame(first).length + frame(next).length);
  expect(Buffer.concat(received)).toEqual(Buffer.concat([frame(first, { mask: Buffer.alloc(4) }), frame(next, { mask: Buffer.alloc(4) })]));
});

it("bounds reconstruction batches even when an upgrade head contains many complete messages", async () => {
  const { transport } = connection();
  const message = frame(request(150_000));
  transport.start(Buffer.concat([message, message, message]));
  expect(transport.blocked).toBe(true);
  expect(transport.readableLength).toBeLessThanOrEqual(transport.maxWireBatchBytes);
  const received: Buffer[] = [];
  transport.on("data", (bytes: Buffer) => received.push(bytes));
  await expect.poll(() => Buffer.concat(received).length).toBe(message.length * 3);
  expect(Buffer.concat(received)).toEqual(Buffer.concat(Array(3).fill(frame(request(150_000), { mask: Buffer.alloc(4) }))));
  expect(transport.head).toBeUndefined();
});

it("serializes rejection replies before admitting another request, including bytes in the upgrade head", async () => {
  const { transport } = connection(100);
  const replies: Array<(error?: Error) => void> = [];
  const rejected: unknown[] = [];
  transport.on("oversize", (event: unknown, replied: (error?: Error) => void) => { rejected.push(event); replies.push(replied); });
  const received: Buffer[] = [];
  transport.on("data", (bytes: Buffer) => received.push(bytes));
  transport.start(Buffer.concat([frame(request(200)), frame(request(201)), frame(request())]));
  expect(rejected).toHaveLength(1);
  expect(received).toEqual([]);
  replies[0]!();
  expect(rejected).toHaveLength(2);
  expect(received).toEqual([]);
  replies[1]!();
  await expect.poll(() => Buffer.concat(received).length).toBe(frame(request()).length);
  expect(Buffer.concat(received)).toEqual(frame(request(), { mask: Buffer.alloc(4) }));
});

it("ends without returning an upload error after disconnect in a discarded payload", async () => {
  const { raw, transport, errors } = connection(100);
  const rejected = vi.fn();
  transport.on("oversize", rejected);
  transport.resume();
  transport.start(Buffer.alloc(0));
  raw.push(frame(request(300)).subarray(0, 200));
  raw.push(null);
  await expect.poll(() => errors.length, { timeout: 300 }).toBe(1);
  expect(errors[0]!.message).toContain("incomplete");
  expect(rejected).not.toHaveBeenCalled();
  expect(transport.input.retainedBytes).toBe(0);
});

it("forwards outgoing bytes, finalizes the raw socket and removes owned listeners on destruction", async () => {
  const { raw, transport, written } = connection();
  transport.write("outbound");
  const closed = once(transport, "close");
  transport.destroy();
  await closed;
  expect(Buffer.concat(written).toString()).toBe("outbound");
  expect(raw.destroyed).toBe(true);
  expect(raw.listenerCount("readable")).toBe(0);
  expect(raw.listenerCount("end")).toBe(0);
  expect(raw.listenerCount("error")).toBe(0);
});

it("releases a blocked rejection when the connection is destroyed and ignores its late callback", async () => {
  const { transport, errors } = connection(100);
  let replied: (error?: Error) => void = () => { throw new Error("Missing rejection"); };
  transport.on("oversize", (_event: unknown, callback: typeof replied) => { replied = callback; });
  transport.start(frame(request(200)));
  transport.destroy();
  replied();
  await setImmediate();
  expect(transport.input.retainedBytes).toBe(0);
  expect(errors).toEqual([]);
});

it("delivers a coalesced close with the preceding message even if its handler pauses native input", async () => {
  const { raw, transport } = connection();
  const requestBytes = request(150_000);
  const closed = frame(Buffer.from([3, 232]), { opcode: 8 });
  const chunks: Buffer[] = [];
  transport.on("data", (bytes: Buffer) => { chunks.push(bytes); transport.pause(); });
  transport.start(Buffer.alloc(0));
  raw.push(Buffer.concat([frame(requestBytes), closed]));
  await expect.poll(() => chunks.length).toBe(1);
  expect(chunks[0]).toEqual(Buffer.concat([frame(requestBytes, { mask: Buffer.alloc(4) }), frame(Buffer.from([3, 232]), { opcode: 8, mask: Buffer.alloc(4) })]));
});

it("reports a failed rejection reply once and releases partial state", async () => {
  const { raw, transport, errors } = connection(100);
  transport.on("oversize", (_event: unknown, replied: (error?: Error) => void) => replied(new Error("Reply failed")));
  transport.start(frame(request(300)));
  await expect.poll(() => errors.length).toBe(1);
  expect(errors[0]!.message).toBe("Reply failed");
  expect(raw.destroyed).toBe(true);
  expect(transport.input.retainedBytes).toBe(0);
});

it("guards actual HTTP upgrade head bytes before ws sees them and preserves a corrected request on the same connection", async () => {
  const { createServer } = await import("node:http");
  const { createConnection } = await import("node:net");
  const { WebSocketServer } = await import("ws");
  const server = createServer();
  const sockets: Duplex[] = [];
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 100, perMessageDeflate: false });
  const received: string[] = [], rejected: number[] = [], headLengths: number[] = [];
  server.on("upgrade", (request, raw, head) => {
    headLengths.push(head.length);
    const gate = new CodexWebSocketTransport(raw, { maxEncodedBytes: 100 });
    sockets.push(gate);
    gate.on("error", () => {});
    websocket.handleUpgrade(request, gate, Buffer.alloc(0), socket => {
      gate.on("oversize", (event: { encodedBytes: number }, replied: (error?: Error) => void) => {
        rejected.push(event.encodedBytes);
        socket.send(JSON.stringify({ id: 1, error: { code: -32602 } }), replied);
      });
      socket.on("message", data => received.push(data.toString()));
      gate.start(head);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const client = createConnection({ host: "127.0.0.1", port: (server.address() as { port: number }).port });
  const output: Buffer[] = [];
  client.on("data", (chunk: Buffer) => output.push(chunk));
  try {
    await once(client, "connect");
    client.write(Buffer.concat([Buffer.from("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"), frame(request(400))]));
    await expect.poll(() => rejected).toEqual([Buffer.byteLength(request(400))]);
    expect(headLengths[0]).toBeGreaterThan(0);
    expect(Buffer.concat(output).toString()).toContain("101 Switching Protocols");
    await expect.poll(() => Buffer.concat(output).toString()).toContain('"code":-32602');
    expect(received).toEqual([]);
    client.write(frame(request()));
    await expect.poll(() => received).toEqual([request()]);
    expect(client.destroyed).toBe(false);
  } finally {
    client.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => websocket.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
