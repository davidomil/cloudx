import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin, type CreatePluginSessionInput } from "@cloudx/plugin-api";
import type { WorkspaceTab, TerminalOutputMessage } from "@cloudx/shared";
import { expect, it, vi } from "vitest";
vi.mock("sharp", () => ({ default: () => { throw new Error("No native image actor in socket source cases."); } }));
vi.mock("serialport", () => ({ SerialPort: class { constructor() { throw new Error("No serial actor in socket source cases."); } } }));
vi.mock("./system/RuntimeBuild.js", () => ({ runtimeBuild: { identity: { verification: "unverified", reason: "Inert socket source cases." } } }));
import { buildServer, type AppServices } from "./server.js";
import type { AppConfig } from "./config.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { TabContextService } from "./context/TabContextService.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import { ownedContextFiles } from "./fixtures/OwnedContextFiles.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
class RecordingSession implements PluginSession {
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly stop = vi.fn();
  readonly disposeOutput = vi.fn();
  readonly started = deferred();
  readonly ready = deferred();
  output?: (data: string) => void;
  constructor(readonly tab: WorkspaceTab) {}
  snapshot() { return { tabId: this.tab.id, pluginId: this.tab.pluginId, title: this.tab.title, cwd: this.tab.cwd, status: "running" as const }; }
  voiceContext() { return { kind: "recording", cwd: this.tab.cwd, status: "running" as const, summary: "No process or provider." }; }
  async handleAction() { return {}; }
  async attachTerminal(listener: (data: string) => void) {
    this.output = listener;
    this.started.resolve();
    await this.ready.promise;
    return { screen: { data: "screen", cols: 80, rows: 24 }, dispose: this.disposeOutput };
  }
}
class RecordingPlugin implements WorkspacePlugin {
  readonly id = "recording-terminal";
  readonly acronym = "REC";
  readonly displayName = "Recording terminal";
  readonly description = "A process-free terminal collaborator.";
  readonly panelKind = "terminal" as const;
  readonly creatable = true;
  readonly requiresDirectory = false;
  readonly actions = [];
  descriptor() { return descriptorFromPlugin(this); }
  async createSession(input: CreatePluginSessionInput) { return new RecordingSession(input.tab); }
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ordinary-socket-route-"));
  const plugins = new PluginRegistry(); plugins.register(new RecordingPlugin());
  const policy = new PathPolicy([root]);
  const sessions = new SessionStore(plugins, policy, new TabContextService(path.join(root, "context"), ownedContextFiles(root)));
  const services = { plugins, sessions, pathPolicy: policy, voice: {}, asr: {}, hooks: new HookRegistry(), triggers: {},
    automation: { beginShutdown() {}, async dispose() {}, persistenceStatus() { return undefined; }, onPersistenceStatusChange() { return () => {}; } } } as unknown as AppServices;
  const config = { host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost"], logLevel: "silent", allowedRoots: [root],
    dataDir: path.join(root, "data"), webDistDir: path.join(root, "missing-web"), appServerEnabled: false, automationStartDisabled: true,
    voiceModel: "inert", asrUrl: "http://127.0.0.1:9", asrTimeoutMs: 1000, terminalReplayBytes: 1024, voiceAudioUploadMaxBytes: 1024,
    documentationResponseMaxBytes: 1024, documentationUploadMaxBytes: 1024 } as AppConfig;
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    const tab = await sessions.createTab({ pluginId: "recording-terminal", cwd: root });
    const session = sessions.getSession(tab.id) as RecordingSession;
    app = await buildServer(config, services);
    app.server.prependListener("upgrade", request => { request.headers["sec-websocket-version"] = "13"; });
    await app.ready();
    const frames: TerminalOutputMessage[] = [];
    const raw = new EventEmitter();
    const client = await app.injectWS(`/ws/terminal/${tab.id}`, {
      rawHeaders: ["Host", "localhost", "Upgrade", "websocket"], headers: { host: "localhost" },
      once(this: IncomingMessage, ...args: Parameters<IncomingMessage["once"]>) { raw.once(...args); return this; },
    }, { onInit: client => client.on("message", data => frames.push(JSON.parse(String(data)))) });
    return { root, app, tab, session, sessions, client, frames,
      async close() { session.ready.resolve(); client.terminate(); await app!.close(); await fs.rm(root, { recursive: true }); } };
  } catch (error) {
    await app?.close(); await sessions.dispose(); await fs.rm(root, { recursive: true }); throw error;
  }
}

it("joins actual terminal setup that returns its disposer after socket close without publishing", async () => {
  const f = await fixture();
  try {
    await f.session.started.promise;
    const closed = new Promise<void>(resolve => f.client.once("close", () => resolve()));
    f.client.close();
    await closed;
    f.session.ready.resolve();
    await vi.waitFor(() => expect(f.session.disposeOutput).toHaveBeenCalledOnce());
    expect(f.frames).toEqual([]);
    expect(f.session.stop).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("publishes actual allocation identity before screen/live output and orders exact-session controls", async () => {
  const f = await fixture();
  try {
    await f.session.started.promise;
    f.session.output!("pending-live"); f.session.ready.resolve();
    await vi.waitFor(() => expect(f.frames).toHaveLength(3));
    const attached = f.frames[0];
    expect(attached).toMatchObject({ type: "attached", tabId: f.tab.id, sequence: 0 });
    const original = f.sessions.observeTerminalAttachments();
    expect(attached.sessionAllocationId).toBe(original.sessions[0].sessionId);
    expect(attached.attachmentId).toBe(original.attachments[0].attachmentId);
    expect(f.frames.slice(1)).toMatchObject([{ type: "screen", data: "screen", sequence: 1 }, { type: "data", data: "pending-live", sequence: 2 }]);
    expect(f.frames.every(frame => frame.connectionId === attached.connectionId && frame.attachmentId === attached.attachmentId)).toBe(true);
    const order: string[] = [];
    f.session.write.mockImplementation(data => { order.push(`input:${data}`); });
    f.session.resize.mockImplementation((cols, rows) => { order.push(`resize:${cols}:${rows}`); });
    f.client.send(JSON.stringify({ type: "input", data: "one" }));
    f.client.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
    f.client.send(JSON.stringify({ type: "input", data: "two" }));
    await vi.waitFor(() => expect(order).toEqual(["input:one", "resize:120:40", "input:two"]));
    await f.sessions.closeTab(f.tab.id);
    f.client.send(JSON.stringify({ type: "resize", cols: 121, rows: 41 }));
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(f.session.resize).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it("bounds real output buffered while the original terminal attachment is pending", async () => {
  const f = await fixture();
  try {
    await f.session.started.promise;
    f.session.output!("x".repeat(1024 * 1024));
    f.session.output!("x");
    f.session.ready.resolve();
    await vi.waitFor(() => expect(f.session.disposeOutput).toHaveBeenCalledOnce());
    expect(f.frames).toEqual([]);
    expect(f.session.stop).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
