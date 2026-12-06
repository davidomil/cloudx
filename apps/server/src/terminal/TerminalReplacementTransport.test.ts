import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { TerminalWebSocketSender, TERMINAL_WS_MAX_BUFFERED_BYTES } from "../server.js";
import { MAX_TERMINAL_SCREEN_BYTES } from "./TerminalScreen.js";

const dimensions = { cols: 100, rows: 30 };
const dataEnvelopeBytes = Buffer.byteLength(JSON.stringify({ type: "data", data: "" }));

describe("terminal replacement screen transport", () => {
  it.each(["initial", "replacement"] as const)("accepts a raw-limit %s screen at maximum JSON expansion", (kind) => {
    const { socket, sender, onError } = fixture();
    if (kind === "replacement") settleInitial(socket, sender);
    const data = "\0".repeat(MAX_TERMINAL_SCREEN_BYTES);
    expect(kind === "initial" ? sender.sendReplay(data, dimensions) : sender.sendReplacementScreen(data, dimensions)).toBe(true);
    const frame = socket.frames.at(-1)!;
    const envelope = Buffer.byteLength(JSON.stringify({ type: "screen", data: "", ...dimensions }));
    expect(Buffer.byteLength(frame.serialized)).toBe(MAX_TERMINAL_SCREEN_BYTES * 6 + envelope);
    expect(socket.bufferedAmount).toBe(Buffer.byteLength(frame.serialized) + 10);
    expect(onError).not.toHaveBeenCalled();
    socket.complete(socket.frames.length - 1);
    expect(sender.sendLive("CONTINUING_OUTPUT")).toBe(true);
    expect(sender.sendReplay("second initial replay", dimensions)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects an oversized raw replacement before sending it", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("x".repeat(MAX_TERMINAL_SCREEN_BYTES + 1), dimensions)).toBe(false);
    expect(socket.frames).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0].message).toContain("raw output exceeded");
  });

  it("reserves a separate live-output allowance behind an actually buffered replacement", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("\0".repeat(2 * TERMINAL_WS_MAX_BUFFERED_BYTES), dimensions)).toBe(true);
    const replacementBytes = socket.bufferedAmount;
    const live = "x".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES - dataEnvelopeBytes);
    expect(sender.sendLive(live)).toBe(true);
    expect(socket.bufferedAmount).toBe(replacementBytes + TERMINAL_WS_MAX_BUFFERED_BYTES + 10);
    expect(onError).not.toHaveBeenCalled();
    expect(sender.sendLive("OVER_LIMIT")).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0].message).toContain("buffered output exceeded");
  });

  it("keeps live reservations after replacement bytes drain and its callback arrives late", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("replacement", dimensions)).toBe(true);
    socket.bufferedAmount = 0;
    expect(sender.sendLive("a".repeat(700_000))).toBe(true);
    socket.bufferedAmount = 0;
    socket.frames[1]!.complete();
    expect(sender.sendLive("b".repeat(400_000))).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("does not let duplicate replacement callbacks settle a later screen or restore initial replay", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("FIRST", dimensions)).toBe(true);
    socket.complete(1);
    expect(sender.sendReplacementScreen("\0".repeat(2 * TERMINAL_WS_MAX_BUFFERED_BYTES), dimensions)).toBe(true);
    socket.frames[1]!.complete();
    socket.frames[1]!.complete(new Error("late duplicate completion"));
    expect(sender.sendLive("LIVE")).toBe(true);
    expect(sender.sendReplay("second initial replay", dimensions)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(socket.frames).toHaveLength(4);
  });

  it("ignores replacement completions after cancellation without reviving a subscription", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("REPLACEMENT", dimensions)).toBe(true);
    sender.invalidate();
    socket.frames[1]!.complete();
    socket.frames[1]!.complete(new Error("late callback after disconnect"));
    expect(sender.sendLive("STALE_LIVE")).toBe(false);
    expect(sender.sendReplacementScreen("STALE_SCREEN", dimensions)).toBe(false);
    expect(sender.sendReplay("STALE_REPLAY", dimensions)).toBe(false);
    expect(socket.frames).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("rejects concurrent replacement screens without granting a second screen allowance", () => {
    const { socket, sender, onError } = fixture();
    settleInitial(socket, sender);
    expect(sender.sendReplacementScreen("FIRST", dimensions)).toBe(true);
    expect(sender.sendReplacementScreen("SECOND", dimensions)).toBe(false);
    expect(socket.frames).toHaveLength(2);
    expect(onError).toHaveBeenCalledOnce();
    socket.frames[1]!.complete();
    expect(sender.sendLive("STALE_OUTPUT")).toBe(false);
    expect(sender.sendReplay("second initial replay", dimensions)).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
  });
});

function fixture() {
  const socket = new BufferedSocket();
  const onError = vi.fn<(error: Error) => void>();
  const sender = new TerminalWebSocketSender(socket as unknown as WebSocket, TERMINAL_WS_MAX_BUFFERED_BYTES, onError);
  return { socket, sender, onError };
}

function settleInitial(socket: BufferedSocket, sender: TerminalWebSocketSender): void {
  expect(sender.sendReplay("INITIAL", dimensions)).toBe(true);
  socket.complete(0);
  expect(socket.bufferedAmount).toBe(0);
}

class BufferedSocket {
  readonly readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly frames: Array<{ serialized: string; wireBytes: number; complete: (error?: Error) => void }> = [];

  send(serialized: string, complete: (error?: Error) => void): void {
    const bytes = Buffer.byteLength(serialized);
    const wireBytes = bytes + (bytes <= 125 ? 2 : bytes <= 65_535 ? 4 : 10);
    this.bufferedAmount += wireBytes;
    this.frames.push({ serialized, wireBytes, complete });
  }

  complete(index: number): void {
    const frame = this.frames[index]!;
    this.bufferedAmount -= frame.wireBytes;
    frame.complete();
  }
}
