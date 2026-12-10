import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
vi.mock("sharp", () => ({ default: () => { throw new Error("No native image actor in sender source cases."); } }));
vi.mock("serialport", () => ({ SerialPort: class { constructor() { throw new Error("No serial actor in sender source cases."); } } }));
vi.mock("./system/RuntimeBuild.js", () => ({ runtimeBuild: { identity: { verification: "unverified", reason: "Inert sender source cases." } } }));
import { TerminalWebSocketSender, TERMINAL_WS_MAX_BUFFERED_BYTES } from "./server.js";
import { ApplicationWebSocket } from "./lifecycle/ApplicationWebSocket.js";

const binding = { tabId: "tab", sessionAllocationId: "session", attachmentId: "attachment", connectionId: "connection" };
function fixture() {
  const sends: Array<{ data: string; done: (error?: Error | null) => void }> = [];
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
    send(data: string, done: (error?: Error | null) => void) { sends.push({ data, done }); } });
  const owner = new ApplicationWebSocket(undefined, {} as IncomingMessage, socket), failed = vi.fn();
  const sender = new TerminalWebSocketSender(socket as unknown as WebSocket, 1024, failed, owner);
  const empty = JSON.stringify({ type: "data", data: "", ...binding, sequence: 1 });
  const full = "x".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES - Buffer.byteLength(empty));
  return { sends, owner, failed, sender, full };
}

it("counts the complete attached frame while its callback waits even after wire bytes drain", async () => {
  const f = fixture();
  expect(f.sender.sendAttached(binding, null)).toBe(true);
  expect(f.sender.sendLive(f.full)).toBe(false);
  expect(f.failed).toHaveBeenCalledOnce();
  await expect(f.owner.close()).rejects.toThrow(/buffered output.*byte limit/);
  expect(f.sends).toEqual([]);
});

it.each([undefined, null])("returns the attached frame reservation and joins successful output when its callback returns %s", async result => {
  const f = fixture();
  expect(f.sender.sendAttached(binding, null)).toBe(true);
  await vi.waitFor(() => expect(f.sends).toHaveLength(1));
  expect(JSON.parse(f.sends[0]!.data)).toEqual({ type: "attached", sequence: 0, ...binding, resumeIdentity: null });
  f.sends[0]!.done(result);
  await new Promise(resolve => setImmediate(resolve));
  expect(f.sender.sendLive(f.full)).toBe(true);
  await vi.waitFor(() => expect(f.sends).toHaveLength(2));
  expect(Buffer.byteLength(f.sends[1]!.data)).toBe(TERMINAL_WS_MAX_BUFFERED_BYTES);
  f.sends[1]!.done(result);
  await f.owner.close();
  expect(f.failed).not.toHaveBeenCalled();
});

it("snapshots the original broker process binding before attachment dispatch", async () => {
  const output = fixture();
  const resumeIdentity = { brokerInstanceId: "original-broker", allocationId: "original-native-allocation" };
  expect(output.sender.sendAttached(binding, resumeIdentity)).toBe(true);
  resumeIdentity.allocationId = "changed-after-queueing";
  await vi.waitFor(() => expect(output.sends).toHaveLength(1));
  expect(JSON.parse(output.sends[0]!.data)).toEqual({ type: "attached", sequence: 0, ...binding,
    resumeIdentity: { brokerInstanceId: "original-broker", allocationId: "original-native-allocation" } });
  output.sends[0]!.done(null);
  await output.owner.close();
  expect(output.failed).not.toHaveBeenCalled();
});

it.each([
  { payloadBytes: 125, headerBytes: 2 },
  { payloadBytes: 126, headerBytes: 4 },
])("reserves the $payloadBytes-byte low-level payload and its $headerBytes-byte header before dispatch", async ({ payloadBytes, headerBytes }) => {
  for (const excess of [0, 1]) {
    const output = fixture();
    const first = "a".repeat(payloadBytes - 25);
    const second = "b".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES - payloadBytes - headerBytes - 25 + excess);
    expect(output.sender.sendLive(first)).toBe(true);
    expect(output.sender.sendLive(second)).toBe(excess === 0);
    if (excess) {
      await expect(output.owner.close()).rejects.toThrow(/buffered output.*byte limit/);
      expect(output.sends).toEqual([]);
      expect(output.failed).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(output.sends).toHaveLength(1));
      expect(Buffer.byteLength(output.sends[0]!.data)).toBe(payloadBytes);
      output.sends[0]!.done();
      await vi.waitFor(() => expect(output.sends).toHaveLength(2));
      expect(Buffer.byteLength(output.sends[1]!.data)).toBe(TERMINAL_WS_MAX_BUFFERED_BYTES - payloadBytes - headerBytes);
      output.sends[1]!.done();
      await output.owner.close();
      expect(output.failed).not.toHaveBeenCalled();
    }
  }
});
