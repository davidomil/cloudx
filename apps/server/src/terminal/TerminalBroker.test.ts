import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DurableTerminalProcessFactory } from "./DurableTerminalProcess.js";
import { TerminalBroker } from "./TerminalBroker.js";
import { isTerminalRequest, isTerminalResponse, MAX_TERMINAL_INPUT_BYTES, MAX_TERMINAL_MESSAGE_BYTES, sameTerminalBrokerAttachment, readTerminalMessages, terminalSocketPath } from "./TerminalBrokerProtocol.js";
import type { TerminalProducer } from "./TerminalProcess.js";
import type { TerminalExit } from "./TerminalSupervisor.js";
import { retainTerminalDiagnostics, type TerminalDiagnostics } from "./testing/TerminalDiagnostics.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("durable terminal broker", () => {
  it("pauses unparsed UTF-8 output and resumes after parsing even when its client detached", async () => {
    const { factory, process } = await fixture();
    const original = await factory.spawn("shell", [], options("output-pressure"));
    const chunk = "😀".repeat(16 * 1024);
    for (let index = 0; index < 3; index++) process.data(chunk);
    expect(process.pauseOutput).not.toHaveBeenCalled();
    process.data(chunk);
    expect(process.pauseOutput).toHaveBeenCalledOnce();
    expect(process.resumeOutput).not.toHaveBeenCalled();
    original.detach!();

    const restored = await factory.attach("output-pressure");
    expect(process.resumeOutput).toHaveBeenCalledOnce();
    let replay = "";
    restored.onData((data) => { replay += data; });
    expect(replay).toBe(chunk.repeat(4));
    process.data("x".repeat(256 * 1024));
    expect(process.pauseOutput).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(process.resumeOutput).toHaveBeenCalledTimes(2));
    await restored.terminate();
  });

  for (const close of ["terminate", "stop broker"] as const) {
    it(`drains parsed output without resuming an exited producer during ${close}`, async context => {
      const diagnostics = retainTerminalDiagnostics(context, close === "terminate" ? "exit-before-drain-terminal" : "exit-before-drain-broker");
      const { factory, process, broker } = await fixture(undefined, diagnostics);
      const terminal = await factory.spawn("shell", [], options("paused-close"));
      const data = "x".repeat(256 * 1024);
      let received = "";
      terminal.onData((chunk) => { received += chunk; });
      process.terminate.mockImplementationOnce(async () => {
        process.data(data);
        expect(process.pauseOutput).toHaveBeenCalledOnce();
        process.exit({ exitCode: 0 });
      });
      diagnostics.enterPhase("exit before parsing completes");
      if (close === "terminate") await terminal.terminate();
      else {
        await broker.stop();
        cleanups.pop();
      }
      expect(process.terminate).toHaveBeenCalledOnce();
      expect(process.resumeOutput).not.toHaveBeenCalled();
      if (close === "terminate") expect(received).toBe(data);
    });
  }

  it("resumes output parsed while the producer is alive before termination", async context => {
    const diagnostics = retainTerminalDiagnostics(context, "drain-before-exit");
    const { factory, process } = await fixture(undefined, diagnostics);
    const terminal = await factory.spawn("shell", [], options("drained-before-close"));
    const data = "x".repeat(256 * 1024);
    let received = "";
    terminal.onData((chunk) => { received += chunk; });
    diagnostics.enterPhase("parse while producer is alive");
    process.data(data);
    expect(process.pauseOutput).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(received).toBe(data));
    expect(process.resumeOutput).toHaveBeenCalledOnce();
    expect(process.terminate).not.toHaveBeenCalled();

    diagnostics.enterPhase("terminate after resuming output");
    await terminal.terminate();
    expect(process.terminate).toHaveBeenCalledOnce();
    expect(process.resumeOutput).toHaveBeenCalledOnce();
  });

  it("resumes parsing after rejected termination and retains a recoverable session", async () => {
    const { factory, process } = await fixture();
    const terminal = await factory.spawn("shell", [], options("paused-rejected-close"));
    process.terminate.mockRejectedValueOnce(new Error("Descendants are still running."));
    process.data("x".repeat(256 * 1024));
    expect(process.pauseOutput).toHaveBeenCalledOnce();
    await expect(terminal.terminate()).rejects.toThrow("Descendants are still running");
    const restored = await factory.attach("paused-rejected-close");
    expect(process.resumeOutput).toHaveBeenCalledOnce();
    restored.write("AFTER_REJECTED_CLOSE\n");
    await vi.waitFor(() => expect(process.write).toHaveBeenCalledWith("AFTER_REJECTED_CLOSE\n"));
    await restored.terminate();
  });

  it("retries failed receipt publication on the same attachment while other sessions remain usable", async () => {
    const { factory, process, spawn } = await fixture();
    const affected = await factory.spawn("codex", [], options("receipt-storage-full"));
    const healthy = new FakeTerminal();
    spawn.mockResolvedValueOnce(healthy);
    const sibling = await factory.spawn("shell", [], options("healthy-sibling"));
    const disconnected = vi.fn();
    affected.onDisconnect!(disconnected);
    process.terminate.mockRejectedValueOnce(new Error("ENOSPC: free disk space, then retry close."));
    process.terminate.mockRejectedValueOnce(new Error("EDQUOT: free disk quota, then retry close."));

    for (const code of ["ENOSPC", "EDQUOT"]) {
      await expect(affected.terminate()).rejects.toThrow(code);
      const attached = await factory.attach("receipt-storage-full");
      attached.detach!();
      sibling.write(`STILL_RUNNING_AFTER_${code}\n`);
      await vi.waitFor(() => expect(healthy.write).toHaveBeenCalledWith(`STILL_RUNNING_AFTER_${code}\n`));
      expect(disconnected).not.toHaveBeenCalled();
      expect(healthy.terminate).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(2);
    }

    await affected.terminate();
    expect(process.terminate).toHaveBeenCalledTimes(3);
    await expect(factory.attach("receipt-storage-full")).rejects.toThrow("not restarted");
    expect(disconnected).not.toHaveBeenCalled();
    sibling.write("STILL_RUNNING_AFTER_RECONCILIATION\n");
    await vi.waitFor(() => expect(healthy.write).toHaveBeenCalledWith("STILL_RUNNING_AFTER_RECONCILIATION\n"));
    expect(healthy.terminate).not.toHaveBeenCalled();
    await sibling.terminate();
  });

  it("reports a rejected fire-and-forget kill to its attachment", async () => {
    const { factory, process } = await fixture();
    const terminal = await factory.spawn("shell", [], options("rejected-kill"));
    const disconnected = vi.fn();
    terminal.onDisconnect!(disconnected);
    process.terminate.mockRejectedValueOnce(new Error("Descendant ownership remains unconfirmed."));
    terminal.kill();
    await vi.waitFor(() => expect(disconnected).toHaveBeenCalledWith(expect.objectContaining({ message: "Descendant ownership remains unconfirmed." })));
    const attached = await factory.attach("rejected-kill");
    await attached.terminate();
  });

  it("identifies broker-induced exits before disconnecting its clients", async () => {
    const { factory, process, broker } = await fixture();
    const terminal = await factory.spawn("shell", [], options("broker-shutdown"));
    const exited = new Promise<TerminalExit>(resolve => terminal.onExit(resolve));
    process.terminate.mockImplementationOnce(async () => {
      process.exit({ exitCode: 0, signal: 9 });
      await exited;
    });
    const stopping = broker.stop();
    cleanups.pop();
    try {
      expect(await exited).toEqual({ exitCode: 0, signal: 9, reason: "broker-shutdown" });
    } finally { await stopping; }
  });

  it.each([
    [undefined, true], ["broker-shutdown", true], ["unknown", false], [null, false], [1, false]
  ])("validates an exit reason of %s before delivering the event", (reason, valid) => {
    expect(isTerminalResponse({ type: "exit", event: { exitCode: 0, reason } })).toBe(valid);
  });

  it.each([
    ["ENOSPC: free disk space, then retry close.", true], [undefined, false], [null, false], [125, false], [{ message: "ENOSPC" }, false]
  ])("validates a retryable termination failure message of %s", (message, valid) => {
    expect(isTerminalResponse({ type: "termination-failed", message })).toBe(valid);
  });

  it("retains the broker shutdown reason when attachment receives the exit before its listener subscribes", async () => {
    const event = { exitCode: 0, signal: 9, reason: "broker-shutdown" };
    const factory = await respondingBroker([{ type: "ready" }, { type: "exit", event }]);
    const terminal = await factory.attach("shutdown-replay");
    try {
      expect(await new Promise<TerminalExit>(resolve => terminal.onExit(resolve))).toEqual(event);
    } finally { terminal.detach!(); }
  });

  it("sends an already-retained exit before acknowledging attachment readiness", async () => {
    const { factory, process, socketPath } = await fixture();
    const terminal = await factory.spawn("shell", [], options("exited-shell"));
    const exited = new Promise<TerminalExit>(resolve => terminal.onExit(resolve));
    process.exit({ exitCode: 0 });
    await exited;
    terminal.detach!();
    const messages: string[] = [];
    const socket = net.createConnection(socketPath);
    cleanups.push(async () => { socket.destroy(); });
    const ready = new Promise<void>(resolve => readTerminalMessages(socket, value => {
      const type = (value as { type: string }).type;
      messages.push(type);
      if (type === "ready") resolve();
    }));
    await new Promise<void>(resolve => socket.once("connect", resolve));
    socket.write(JSON.stringify({ type: "attach", sessionId: "exited-shell", clientId: randomUUID(), requestId: randomUUID() }) + "\n");
    await ready;
    expect(messages.slice(-2)).toEqual(["exit", "ready"]);
  });

  it.each([
    "a".repeat(MAX_TERMINAL_INPUT_BYTES),
    "b".repeat(300 * 1024),
    "界😀".repeat(60 * 1024)
  ])("delivers large input intact and accepts subsequent input (%#)", async (input) => {
    const { factory, process } = await fixture();
    const terminal = await factory.spawn("shell", [], options("large-input"));
    const disconnected = vi.fn();
    terminal.onDisconnect!(disconnected);
    terminal.write(input);
    terminal.write("\nNEXT_COMMAND\n");
    await vi.waitFor(() => expect(process.write.mock.calls.map(([data]) => data).join("")).toBe(input + "\nNEXT_COMMAND\n"));
    for (const [chunk] of process.write.mock.calls) {
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_TERMINAL_INPUT_BYTES);
    }
    expect(disconnected).not.toHaveBeenCalled();
    await terminal.terminate();
  });

  it("rejects input exceeding available send capacity without sending a prefix or disconnecting", async () => {
    const { factory, process } = await fixture();
    const terminal = await factory.spawn("shell", [], options("input-capacity"));
    expect(() => terminal.write("\u0000".repeat(2 * 1024 * 1024))).toThrow("No input was sent");
    terminal.write("still usable\n");
    await vi.waitFor(() => expect(process.write).toHaveBeenCalledExactlyOnceWith("still usable\n"));
    await terminal.terminate();
  });

  it.each([
    ["large ASCII", "r".repeat(16 * 1024 * 1024)],
    ["escaped controls", "\u0000\u001b\u0007".repeat(1024 * 1024)]
  ])("streams complete %s replay before live output and exit while respecting backpressure", async (_name, replay) => {
    const { factory, process, socketPath } = await fixture(Buffer.byteLength(replay));
    const original = await factory.spawn("shell", [], options("large-replay"));
    original.detach!();
    process.data(replay);

    const socket = net.createConnection(socketPath);
    cleanups.push(async () => { socket.destroy(); });
    socket.on("error", () => {});
    let received = "";
    let sentLive = false;
    let exited = false;
    let acknowledged = false;
    readTerminalMessages(socket, (value) => {
      if (!isTerminalResponse(value)) throw new Error("Invalid broker replay response.");
      const message = value;
      if (message.type === "ready")
        socket.write(JSON.stringify({ type: "acknowledge", attachment: message.attachment }) + "\n");
      if (message.type === "attached") acknowledged = true;
      if (message.type === "data") {
        received += message.data!;
        if (!sentLive) {
          sentLive = true;
          process.data("LIVE_AFTER_REPLAY");
          process.exit({ exitCode: 0 });
        }
      }
      if (message.type === "exit") exited = true;
    });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.pause();
    socket.write(JSON.stringify({ type: "attach", sessionId: "large-replay", clientId: randomUUID(), requestId: randomUUID() }) + "\n");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(socket.destroyed).toBe(false);
    socket.resume();
    await vi.waitFor(() => expect(exited).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(acknowledged).toBe(true));
    expect(received).toBe(replay + "LIVE_AFTER_REPLAY");
    expect(socket.destroyed).toBe(false);
    socket.write(JSON.stringify({ type: "write", data: "AFTER_REPLAY\n" }) + "\n");
    await vi.waitFor(() => expect(process.write).toHaveBeenCalledWith("AFTER_REPLAY\n"));
  }, 15_000);

  it("keeps the terminal alive when detached, replays bounded output, and forwards input and explicit shutdown", async () => {
    const { factory, process, spawn } = await fixture(8);
    const first = await factory.spawn("shell", [], options("tab-1"));
    first.detach?.();
    process.data("discarded-prefix");
    process.data("restored");
    expect(process.terminate).not.toHaveBeenCalled();

    const restored = await factory.attach("tab-1");
    let output = "";
    restored.onData((data) => { output += data; });
    await vi.waitFor(() => expect(output).toBe("restored"));
    restored.write("continue\n");
    restored.resize(80, 24);
    await vi.waitFor(() => expect(process.write).toHaveBeenCalledWith("continue\n"));
    expect(process.resize).toHaveBeenCalledWith(80, 24);
    expect(spawn).toHaveBeenCalledTimes(1);

    await restored.terminate();
    expect(process.terminate).toHaveBeenCalledTimes(1);
    await expect(factory.attach("tab-1")).rejects.toThrow("not restarted");
  });

  it("preserves exit status and output produced while no web client was connected", async () => {
    const { factory, process } = await fixture();
    const original = await factory.spawn("shell", [], options("tab-exit"));
    original.detach?.();
    process.data("finished\n");
    process.exit({ exitCode: 23 });

    const restored = await factory.attach("tab-exit");
    const output: string[] = [];
    restored.onData((data) => output.push(data));
    const exited = new Promise((resolve) => restored.onExit(resolve));
    expect(await exited).toEqual({ exitCode: 23 });
    expect(output.join("")).toBe("finished\n");
    await restored.terminate();
  });

  it("rejects duplicate identities and unknown restores without launching another terminal", async () => {
    const { factory, spawn } = await fixture();
    await factory.spawn("shell", [], options("known"));
    await expect(factory.spawn("shell", [], options("known"))).rejects.toThrow("already exists");
    await expect(factory.attach("missing")).rejects.toThrow("not restarted");
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each(["kill", "terminate"] as const)("releases an explicitly closed identity via %s and confirms shutdown to all attachments", async (close) => {
    const { factory, spawn } = await fixture();
    const first = await factory.spawn("shell", [], options("restarted"));
    const second = await factory.attach("restarted");
    const disconnected = vi.fn();
    second.onDisconnect!(disconnected);
    const exited = new Promise((resolve) => second.onExit(resolve));
    await first[close]();
    await exited;
    await second.terminate();
    const restarted = await factory.spawn("new-shell", [], options("restarted"));
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(disconnected).not.toHaveBeenCalled();
    await restarted.terminate();
  });

  it("keeps embedded terminals under the caller's existing process owner", async () => {
    const process = new FakeTerminal();
    const spawn = vi.fn(async () => process);
    const factory = new DurableTerminalProcessFactory("/nonexistent/broker.sock", { spawn });
    const { sessionId: _sessionId, ...embedded } = options("unused");
    expect(await factory.spawn("embedded", [], embedded)).toBe(process);
    expect(spawn).toHaveBeenCalledWith("embedded", [], embedded);
    await expect(factory.attach("missing")).rejects.toThrow("broker is unavailable");
  });

  it("reports launch failure and retains identity when descendant shutdown cannot be confirmed", async () => {
    const { factory, process, spawn } = await fixture();
    spawn.mockRejectedValueOnce(new Error("The executable is unavailable."));
    await expect(factory.spawn("missing", [], options("failed-start"))).rejects.toThrow("executable is unavailable");
    const terminal = await factory.spawn("shell", [], options("failed-start"));
    process.terminate.mockRejectedValueOnce(new Error("Descendants are still running."));
    await expect(terminal.terminate()).rejects.toThrow("Descendants are still running");
    await expect(factory.spawn("duplicate", [], options("failed-start"))).rejects.toThrow("already exists");
    expect(spawn).toHaveBeenCalledTimes(2);
    const recovered = await factory.attach("failed-start");
    await recovered.terminate();
    await expect(factory.attach("failed-start")).rejects.toThrow("not restarted");
  });

  it("delivers output produced during termination before acknowledging shutdown", async () => {
    const { factory, process } = await fixture();
    const terminal = await factory.spawn("shell", [], options("final-output"));
    let output = "";
    terminal.onData((data) => { output += data; });
    process.terminate.mockImplementationOnce(async () => {
      process.data("FINAL_OUTPUT");
      process.exit({ exitCode: 0 });
    });
    await terminal.terminate();
    expect(output).toBe("FINAL_OUTPUT");
  });

  it("does not replace a socket already owned by a running broker", async () => {
    const { factory, socketPath } = await fixture();
    const other = new TerminalBroker(socketPath, { spawn: vi.fn() });
    await expect(other.start()).rejects.toThrow("already running");
    const terminal = await factory.spawn("shell", [], options("still-reachable"));
    await terminal.terminate();
  });

  it("refuses an insecure directory or a symlink to a private directory", async () => {
    const directory = await temporaryDirectory();
    await fs.chmod(directory, 0o755);
    await expect(new TerminalBroker(path.join(directory, "broker.sock"), { spawn: vi.fn() }).start()).rejects.toThrow("mode 0700");
    await fs.chmod(directory, 0o700);
    const link = `${directory}-link`;
    await fs.symlink(directory, link);
    cleanups.push(() => fs.unlink(link));
    await expect(new TerminalBroker(path.join(link, "broker.sock"), { spawn: vi.fn() }).start()).rejects.toThrow("mode 0700");
  });

  it.each(["invalid request", "oversized request"])("disconnects an %s without creating a terminal", async (mode) => {
    const { socketPath, spawn } = await fixture();
    const socket = net.createConnection(socketPath);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(mode === "invalid request" ? '{"type":"spawn","sessionId":"bad"}\n' : "x".repeat(MAX_TERMINAL_MESSAGE_BYTES + 1));
    await closed;
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports transport loss without claiming that the terminal exited", async () => {
    const factory = await respondingBroker([{ type: "ready" }], true);
    const terminal = await factory.attach("retained");
    const exit = vi.fn();
    terminal.onExit(exit);
    const disconnected = new Promise<Error>((resolve) => terminal.onDisconnect!(resolve));
    expect((await disconnected).message).toContain("not confirmed stopped");
    expect(exit).not.toHaveBeenCalled();
    await expect(terminal.terminate()).rejects.toThrow("connection is closed");
  });

  it("restores complete screen chunks and output received before the first subscription", async () => {
    const factory = await respondingBroker([
      { type: "data", data: "raw tail" },
      { type: "screen", data: "screen", cols: 80, rows: 24, complete: false },
      { type: "screen", data: " snapshot", cols: 80, rows: 24, complete: true },
      { type: "ready" },
      { type: "data", data: " then live" }
    ]);
    const terminal = await factory.attach("screen-cutoff");
    let output = "";
    terminal.onData((data) => { output += data; });
    const screen = vi.fn();
    terminal.onScreen!(screen);
    expect(screen).toHaveBeenCalledExactlyOnceWith({ data: "screen snapshot then live", cols: 80, rows: 24 });
    expect(output).toBe("raw tail then live");
    terminal.detach!();
  });

  it.each([
    [{ type: "screen", data: "partial", cols: 80, rows: 24, complete: false }, { type: "ready" }],
    [{ type: "screen", data: "partial", cols: 80, rows: 24, complete: false }, { type: "screen", data: "rest", cols: 90, rows: 24, complete: true }]
  ].map((messages) => ({ messages })))("rejects incomplete or inconsistent screen assembly (%#)", async ({ messages }) => {
    const factory = await respondingBroker(messages);
    await expect(factory.attach("invalid-screen")).rejects.toThrow("incomplete or inconsistent");
  });

  it("uses a short stable socket path", () => {
    expect(Buffer.byteLength(terminalSocketPath(`/a/${"long-path/".repeat(40)}`))).toBeLessThan(104);
    expect(terminalSocketPath("/a/../b")).toBe(terminalSocketPath("/b"));
    expect(terminalSocketPath("/a")).not.toBe(terminalSocketPath("/b"));
  });

  it.each([
    { ...options("id"), cols: 0 },
    { ...options("id"), rows: 1.5 },
    { ...options("id"), cwd: "relative" },
    { ...options("id"), env: { TOKEN: { secret: true } } }
  ])("validates serialized spawn options before host execution", (invalid) => {
    expect(isTerminalRequest({ type: "spawn", sessionId: "id", clientId: randomUUID(), requestId: randomUUID(), command: "sh", args: [], options: invalid })).toBe(false);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-broker-test-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function respondingBroker(messages: unknown[], closeAfterReceipt = false) {
  const directory = await temporaryDirectory();
  const socketPath = path.join(directory, "broker.sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    readTerminalMessages(socket, request => {
      const value = request as { type: string; clientId: string; requestId: string; sessionId: string; options?: { execution?: unknown } };
      if (value.type !== "spawn" && value.type !== "attach") return;
      const attachment = { brokerInstanceId: "fixture-broker", sessionId: value.sessionId, allocationId: "fixture-allocation",
        attachmentId: "fixture-attachment", revision: 1, clientId: value.clientId, requestId: value.requestId, nonce: "fixture-nonce", execution: value.options?.execution ?? null };
      const readyIndex = messages.findIndex(message => (message as { type?: string }).type === "ready");
      const before = readyIndex < 0 ? messages : messages.slice(0, readyIndex);
      if (!before.some(message => (message as { type?: string }).type === "screen"))
        socket.write(JSON.stringify({ type: "screen", data: "", cols: 80, rows: 24, complete: true }) + "\n");
      socket.write(before.map(message => JSON.stringify(message) + "\n").join(""));
      if (readyIndex < 0) return;
      socket.write(JSON.stringify({ type: "ready", attachment }) + "\n");
      readTerminalMessages(socket, acknowledgement => {
        if (!isTerminalRequest(acknowledgement) || acknowledgement.type !== "acknowledge"
          || !sameTerminalBrokerAttachment(acknowledgement.attachment, attachment as Parameters<typeof sameTerminalBrokerAttachment>[0])) return socket.destroy();
        socket.write(JSON.stringify({ type: "attached", attachment }) + "\n");
        socket.write(messages.slice(readyIndex + 1).map(message => JSON.stringify(message) + "\n").join(""));
        if (closeAfterReceipt) socket.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await fs.chmod(socketPath, 0o600);
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return new DurableTerminalProcessFactory(socketPath, { spawn: vi.fn() });
}

async function fixture(replayBytes?: number, diagnostics?: TerminalDiagnostics) {
  const directory = await temporaryDirectory();
  const socketPath = path.join(directory, "broker.sock");
  const process = new FakeTerminal();
  const spawn = vi.fn(async () => diagnostics ? diagnostics.observe(process) : process);
  const broker = new TerminalBroker(socketPath, { spawn }, replayBytes);
  await broker.start();
  cleanups.push(() => broker.stop());
  return { socketPath, factory: new DurableTerminalProcessFactory(socketPath, { spawn }), process, spawn, broker };
}

function options(sessionId: string) { return { cwd: os.tmpdir(), env: { PATH: "/usr/bin" }, cols: 100, rows: 30, sessionId }; }

class FakeTerminal implements TerminalProducer {
  data = (_data: string) => {};
  exit = (_event: TerminalExit) => {};
  onData(listener: (data: string) => void) { this.data = listener; return () => {}; }
  onExit(listener: (event: TerminalExit) => void) { this.exit = listener; return () => {}; }
  write = vi.fn();
  pauseOutput = vi.fn();
  resumeOutput = vi.fn();
  resize = vi.fn();
  kill = vi.fn();
  terminate = vi.fn(async () => { this.exit({ exitCode: 0 }); });
}
