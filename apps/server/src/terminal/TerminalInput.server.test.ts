import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

const nativeSpawn = vi.hoisted(() => vi.fn(() => { throw new Error("Native process spawning is forbidden in this source-only fixture."); }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  const blocked = { spawn: nativeSpawn, spawnSync: nativeSpawn, exec: nativeSpawn, execSync: nativeSpawn, execFile: nativeSpawn, execFileSync: nativeSpawn, fork: nativeSpawn };
  return { ...actual, ...blocked, default: { ...actual, ...blocked } };
});
vi.mock("node-pty", () => ({ spawn: nativeSpawn }));

import { loadConfig } from "../config.js";
import { buildServer, buildServices } from "../server.js";
import { NodePtyTerminalProcessFactory } from "./NodePtyTerminalProcess.js";
import { TerminalBroker } from "./TerminalBroker.js";
import { MAX_TERMINAL_INPUT_BYTES, terminalSocketPath } from "./TerminalBrokerProtocol.js";
import type { TerminalProducer } from "./TerminalProcess.js";
import type { TerminalExit } from "./TerminalSupervisor.js";
import { terminalInputMessages } from "@cloudx/shared";

describe("large terminal input through public transports", () => {
  beforeEach(() => {
    nativeSpawn.mockClear();
    vi.spyOn(NodePtyTerminalProcessFactory.prototype, "spawn").mockImplementation(nativeSpawn);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({ documents: [] })));
  });

  afterEach(() => {
    const requests = vi.mocked(fetch).mock.calls;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    expect(nativeSpawn).not.toHaveBeenCalled();
    for (const [url, options] of requests) {
      const requestUrl = new URL(String(url));
      expect(requestUrl.origin).toBe("http://127.0.0.1:9");
      expect(requestUrl.pathname).toBe("/enrichment/pending");
      expect(options?.method).toBe("GET");
    }
  });

  it.each(["action", "websocket"] as const)("preserves ASCII and Unicode input at and above the IPC limit through %s", async (transport) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-input-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, ".cloudx"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_DOCUMENTATION_URL: "http://127.0.0.1:9",
      CLOUDX_TRUSTED_ORIGINS: "http://localhost", CLOUDX_LOG_LEVEL: "silent"
    });
    const terminal = new RecordingTerminal();
    const socketPath = terminalSocketPath(config.dataDir);
    const broker = new TerminalBroker(socketPath, { spawn: async () => terminal });
    await broker.start();
    const services = terminalInputServices(config);
    const app = await buildServer(config, services);
    let socket: WebSocket | undefined;
    let evidence: ReturnType<typeof observeTerminalSocket> | undefined;
    try {
      const window = services.workspace!.getActiveWindow();
      const created = await app.inject({
        method: "POST", url: "/api/tabs", headers: { host: "localhost" },
        payload: { pluginId: "standard-terminal", cwd: root, windowId: window.id, paneId: window.layout.activePaneId }
      });
      expect(created.statusCode).toBe(201);
      const { tab } = created.json<{ tab: { id: string } }>();
      if (transport === "websocket") {
        const address = await app.listen({ host: "127.0.0.1", port: 0 });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
        socket = new WebSocket(`${address.replace("http:", "ws:")}/ws/terminal/${tab.id}`, { origin: "http://localhost", headers: { host: "localhost" } });
        evidence = observeTerminalSocket(socket, terminal);
        await Promise.race([
          new Promise<void>(resolve => socket!.once("open", resolve)),
          evidence.failed
        ]);
        await vi.waitFor(() => expect(evidence!.attachments).toHaveLength(1), { timeout: 5000 });
        const original = services.sessions.getSession(tab.id).terminalAttachment!()!;
        expect(evidence.attachments[0]).toMatchObject({ type: "attached", tabId: tab.id,
          resumeIdentity: { brokerInstanceId: original.brokerInstanceId, allocationId: original.allocationId } });
        expect(Object.keys(evidence.attachments[0]!.resumeIdentity as object).sort()).toEqual(["allocationId", "brokerInstanceId"]);
      }
      const send = async (text: string) => {
        if (socket) for (const message of terminalInputMessages(text)) socket.send(message);
        else {
          const response = await app.inject({
            method: "POST", url: `/api/tabs/${tab.id}/actions`, headers: { host: "localhost" },
            payload: { action: "enter_text", input: { text, submit: false } }
          });
          expect(response.statusCode).toBe(200);
        }
      };
      for (const input of [
        "a".repeat(MAX_TERMINAL_INPUT_BYTES), "b".repeat(300 * 1024),
        "😀".repeat(MAX_TERMINAL_INPUT_BYTES / 4), "😀".repeat(MAX_TERMINAL_INPUT_BYTES / 4) + "界",
        "\u001b\u0000\"\\".repeat(50 * 1024)
      ]) {
        terminal.write.mockClear();
        await send(input);
        await send("\nNEXT_COMMAND\n");
        await Promise.race([
          vi.waitFor(() => expect(terminal.write.mock.calls.reduce((length, [data]) => length + data.length, 0)).toBe(input.length + "\nNEXT_COMMAND\n".length)),
          ...(evidence ? [evidence.failed] : [])
        ]);
        expect(terminal.write.mock.calls.map(([data]) => data).join("") === input + "\nNEXT_COMMAND\n").toBe(true);
        expect(services.sessions.getTab(tab.id).status).toBe("running");
        if (socket) expect(socket.readyState).toBe(WebSocket.OPEN);
      }
      const closed = await app.inject({ method: "DELETE", url: `/api/tabs/${tab.id}`, headers: { host: "localhost" } });
      expect(closed.statusCode).toBe(200);
      expect(terminal.terminate).toHaveBeenCalledOnce();
    } finally {
      socket?.terminate();
      await app.close();
      await broker.stop();
      await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("delivers the exact recovery command through the original session and broker immediately on WebSocket open", async () => {
    const command = "stty -echo; PS1=''; printf '\\nSHELL_PID=%s\\n' \"$$\"\n";
    const expectedBytes = Buffer.from(command, "utf8");
    expect(expectedBytes.at(-1)).toBe(10);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-input-open-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, ".cloudx"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_DOCUMENTATION_URL: "http://127.0.0.1:9",
      CLOUDX_TRUSTED_ORIGINS: "http://localhost", CLOUDX_LOG_LEVEL: "silent"
    });
    const terminal = new RecordingTerminal();
    const received = new Promise<void>(resolve => terminal.write.mockImplementation(() => resolve()));
    const spawn = vi.fn(async () => terminal);
    const socketPath = terminalSocketPath(config.dataDir);
    const broker = new TerminalBroker(socketPath, { spawn });
    await broker.start();
    const services = terminalInputServices(config);
    const app = await buildServer(config, services);
    let socket: WebSocket | undefined;
    try {
      const window = services.workspace!.getActiveWindow();
      const created = await app.inject({
        method: "POST", url: "/api/tabs", headers: { host: "localhost" },
        payload: { pluginId: "standard-terminal", cwd: root, windowId: window.id, paneId: window.layout.activePaneId }
      });
      expect(created.statusCode, created.body).toBe(201);
      const { tab } = created.json<{ tab: { id: string } }>();
      const session = services.sessions.getSession(tab.id);
      expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Array), expect.objectContaining({ cwd: root, sessionId: tab.id }));
      expect(session.terminalAttachment!()).toMatchObject({ sessionId: tab.id });
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      socket = new WebSocket(address.replace("http:", "ws:") + "/ws/terminal/" + tab.id, { origin: "http://localhost", headers: { host: "localhost" } });
      const evidence = observeTerminalSocket(socket, terminal);
      socket.once("open", () => socket!.send(JSON.stringify({ type: "input", data: command })));
      await Promise.race([received, evidence.failed]);
      expect(terminal.write).toHaveBeenCalledExactlyOnceWith(command);
      const recordedBytes = Buffer.concat(terminal.write.mock.calls.map(([data]) => Buffer.from(data, "utf8")));
      expect(recordedBytes).toEqual(expectedBytes);
      expect(evidence.events).toEqual([]);
      expect(socket.readyState).toBe(WebSocket.OPEN);
      const closed = await app.inject({ method: "DELETE", url: "/api/tabs/" + tab.id, headers: { host: "localhost" } });
      expect(closed.statusCode, closed.body).toBe(200);
      expect(terminal.terminate).toHaveBeenCalledOnce();
    } finally {
      socket?.terminate();
      await app.close();
      await broker.stop();
      await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});

function observeTerminalSocket(socket: WebSocket, terminal: RecordingTerminal) {
  const events: Array<{ type: string; code?: number; reason?: string; message?: string }> = [];
  const attachments: Array<Record<string, unknown>> = [];
  let rejectSocket!: (error: Error) => void;
  const failed = new Promise<never>((_resolve, reject) => { rejectSocket = reject; });
  void failed.catch(() => {});
  const fail = (event: typeof events[number]) => {
    events.push(event);
    rejectSocket(new Error(JSON.stringify({
      events, recordedBytes: terminal.write.mock.calls.map(([data]) => Buffer.from(data, "utf8").toString("hex"))
    })));
  };
  socket.on("error", error => fail({ type: "error", message: error.message }));
  socket.on("close", (code, reason) => fail({ type: "close", code, reason: reason.toString() }));
  socket.on("message", bytes => {
    const message = JSON.parse(bytes.toString()) as Record<string, unknown>;
    if (message.type === "attached") attachments.push(message);
  });
  return { events, attachments, failed };
}

function terminalInputServices(config: ReturnType<typeof loadConfig>) {
  const services = buildServices(config);
  delete services.forge;
  delete services.cooperationForge;
  delete services.hardware;
  delete services.hardwareMonitor;
  delete services.hardwareHumanRequests;
  return services;
}

class RecordingTerminal implements TerminalProducer {
  private exit = (_event: TerminalExit) => {};
  onData() { return () => {}; }
  onExit(listener: (event: TerminalExit) => void) { this.exit = listener; return () => {}; }
  write = vi.fn((_data: string) => {});
  pauseOutput() {}
  resumeOutput() {}
  resize() {}
  kill() {}
  terminate = vi.fn(async () => { this.exit({ exitCode: 0 }); });
}
