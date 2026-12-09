import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { LightMyRequestResponse } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";
import type { WorkspaceTab, TerminalOutputMessage } from "@cloudx/shared";
vi.mock("sharp", () => ({ default: () => { throw new Error("No image actor in socket corrections."); } }));
vi.mock("serialport", () => ({ SerialPort: class { constructor() { throw new Error("No serial actor in socket corrections."); } } }));
vi.mock("./system/RuntimeBuild.js", () => ({ runtimeBuild: { identity: { verification: "unverified", reason: "Socket source cases." } } }));
import { buildServer, type AppServices } from "./server.js";
import type { AppConfig } from "./config.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { TabContextService } from "./context/TabContextService.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import { LifecycleRuntime } from "./lifecycle/LifecycleRuntime.js";
import { ApplicationWebSocket } from "./lifecycle/ApplicationWebSocket.js";
import { ownedContextFiles } from "./fixtures/OwnedContextFiles.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
afterEach(() => vi.restoreAllMocks());

class OutputSession implements PluginSession {
  readonly stop = vi.fn();
  readonly disposeOutput = vi.fn();
  output?: (data: string) => void;
  constructor(readonly tab: WorkspaceTab) {}
  snapshot() { return { tabId: this.tab.id, pluginId: this.tab.pluginId, title: this.tab.title, cwd: this.tab.cwd, status: "running" as const }; }
  voiceContext() { return { kind: "local", cwd: this.tab.cwd, summary: "Process-free original plugin." }; }
  async handleAction() { this.output!("first"); return {}; }
  async attachTerminal(listener: (data: string) => void) {
    this.output = listener;
    return { screen: { data: "screen", cols: 80, rows: 24 }, dispose: this.disposeOutput };
  }
}

class SubscriptionSession implements PluginSession {
  readonly stop = vi.fn();
  readonly disposeOutput = vi.fn(() => { if (this.cleanupFailure) throw this.cleanupFailure.reason; });
  private subscriptions = 0;
  constructor(readonly tab: WorkspaceTab, readonly failure: unknown, readonly cleanupFailure?: { reason: unknown }) {}
  snapshot() {
    if (this.subscriptions > 1) throw this.failure;
    return { tabId: this.tab.id, pluginId: this.tab.pluginId, title: this.tab.title, cwd: this.tab.cwd, status: "running" as const };
  }
  voiceContext() { return { kind: "local", cwd: this.tab.cwd, summary: "Process-free subscription plugin." }; }
  async handleAction() { return {}; }
  onData() { return ++this.subscriptions === 1 ? () => {} : this.disposeOutput; }
}

async function fixture(options: { snapshotFailure?: { reason: unknown }; cleanupFailure?: { reason: unknown }; voiceFailure?: { reason: unknown }; asrFailure?: { reason: unknown } } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "socket-correction-"));
  const state: any = { leases: {}, operations: {} };
  const web = { generation: "2", manifestDigest: "b".repeat(64) }, ingressInstanceId = randomUUID();
  const launchRef = { operationId: "update", role: "web", allocationId: "original-web" };
  const selection = { instanceId: ingressInstanceId, hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, web: { generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, launchRef } };
  state.operations.update = { ingressSelection: selection };
  let gate: { started: ReturnType<typeof deferred>; release: ReturnType<typeof deferred>; requestId: string } | undefined;
  let tail = Promise.resolve();
  const journal = {
    readExisting<T>(read: (value: any) => T): T { return read(structuredClone(state)); },
    withTransaction(reduce: (value: any) => void) {
      const work = tail.then(async () => {
        const draft = structuredClone(state); reduce(draft);
        if (gate && draft.leases[`ingress:${gate.requestId}`]?.applicationReceiver) {
          const held = gate; gate = undefined; held.started.resolve(); await held.release.promise;
        }
        Object.assign(state, draft);
      });
      tail = work.catch(() => {}); return work;
    },
  };
  // Inert process identity is a transport collaborator, not an OS custody proof.
  const read = fs.readFileSync, link = fs.readlinkSync;
  const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((file: any, ...args: any[]) =>
    file === `/proc/${process.pid}/stat` ? `1 (inert) ${Array(20).fill("1").join(" ")}` :
    file === "/proc/sys/kernel/random/boot_id" ? "11111111-1111-4111-8111-111111111111" : Reflect.apply(read, fs, [file, ...args])) as any);
  const linkSpy = vi.spyOn(fs, "readlinkSync").mockImplementation(((file: any, ...args: any[]) =>
    file === "/proc/self/ns/pid" ? "pid:[304]" : Reflect.apply(link, fs, [file, ...args])) as any);
  const runtime = new LifecycleRuntime({ generation: "1", manifestDigest: "a".repeat(64), applicationJournal: journal as never,
    readSelection: () => ({ web, lifecycle: { generation: "1", manifestDigest: "a".repeat(64) } }), settle: async () => {} });
  readSpy.mockRestore(); linkSpy.mockRestore();
  const plugins = new PluginRegistry(); let session!: OutputSession | SubscriptionSession;
  const plugin: WorkspacePlugin = { id: "output", acronym: "OUT", displayName: "Output", description: "Process-free output.",
    panelKind: "terminal", creatable: true, requiresDirectory: false,
    actions: [{ name: "emit", description: "Emit original output", voiceExposed: false, inputSchema: { type: "object" } }],
    descriptor() { return descriptorFromPlugin(this); },
    createSession(input) { return session = options.snapshotFailure
      ? new SubscriptionSession(input.tab, options.snapshotFailure.reason, options.cleanupFailure) : new OutputSession(input.tab); } };
  plugins.register(plugin);
  const policy = new PathPolicy([root]);
  const sessions = new SessionStore(plugins, policy, new TabContextService(path.join(root, "context"), ownedContextFiles(root)));
  const voice = { handleTranscript: vi.fn(async () => { throw options.voiceFailure?.reason; }) };
  const asr = { transcribeStream: vi.fn(async (chunks: AsyncIterable<Buffer>) => {
    for await (const _chunk of chunks) { /* Consume actual queue until end/failure. */ }
    if (options.asrFailure) throw options.asrFailure.reason;
    return { text: "original transcript", language: "en", language_probability: 1 };
  }) };
  const services = { plugins, sessions, pathPolicy: policy, voice, asr, hooks: new HookRegistry(), triggers: {},
    agentAccounts: { resolvePlannerSelection: async () => ({}) },
    config: { getVoiceModel: () => "inert", isAiControlEnabled: () => true, isVoiceCommandsEnabled: () => true, isMicrophoneEnabled: () => true },
    automation: { beginShutdown() {}, async dispose() {}, persistenceStatus() { return undefined; }, onPersistenceStatusChange() { return () => {}; } },
  } as unknown as AppServices;
  const config = { host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost"], logLevel: "silent", allowedRoots: [root],
    dataDir: path.join(root, "data"), webDistDir: path.join(root, "missing-web"), appServerEnabled: false, automationStartDisabled: true,
    voiceModel: "inert", asrUrl: "http://127.0.0.1:9", asrTimeoutMs: 1000, terminalReplayBytes: 1024, voiceAudioUploadMaxBytes: 512,
    documentationResponseMaxBytes: 1024, documentationUploadMaxBytes: 1024 } as AppConfig;
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  const clients: Array<{ terminate(): void }> = [];
  const headers = (target: string, kind = "http") => {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId, hostInstanceId: "host", operationId: "update",
      generation: 2, manifestDigest: selection.manifestDigest, webGeneration: 2, webManifestDigest: selection.web.manifestDigest,
      launchRef, method: kind === "websocket" ? "GET" : "POST", target, kind };
    state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components: [`sha256:${(kind === "websocket" ? "c" : "d").repeat(64)}`],
      consumer: { ...binding, application: binding } };
    return { binding, values: { host: "localhost", "x-cloudx-ingress-request": Buffer.from(JSON.stringify(binding)).toString("base64url"),
      "x-cloudx-web-generation": web.generation, "x-cloudx-web-manifest": web.manifestDigest } };
  };
  try {
    app = await buildServer(config, services, runtime); await runtime.openAdmission();
    const tab = await sessions.createTab({ pluginId: "output", cwd: root });
    app.server.prependListener("upgrade", request => { request.headers["sec-websocket-version"] = "13"; });
    const routeErrors: unknown[] = [];
    app.addHook("onError", async (_request, _reply, error) => { routeErrors.push(error); });
    await app.ready();
    async function socket(target = `/ws/terminal/${tab.id}`) {
      const source = headers(target, "websocket"), frames: any[] = [], raw = new EventEmitter();
      const client = await app!.injectWS(target, { rawHeaders: ["Host", "localhost", "Upgrade", "websocket", ...Object.entries(source.values).filter(([name]) => name !== "host").flat()],
        headers: source.values,
        on(this: IncomingMessage, ...args: Parameters<IncomingMessage["on"]>) { raw.on(...args); return this; },
        off(this: IncomingMessage, ...args: Parameters<IncomingMessage["off"]>) { raw.off(...args); return this; },
        once(this: IncomingMessage, ...args: Parameters<IncomingMessage["once"]>) { raw.once(...args); return this; },
      }, { onInit: client => client.on("message", data => frames.push(JSON.parse(String(data)))) }).catch(error => { throw new AggregateError([error, ...routeErrors], "Original fixture upgrade failed."); });
      clients.push(client); return { client, frames, binding: source.binding };
    }
    return { root, app, runtime, sessions, session, tab, state, journal, headers, socket, voice,
      holdNotification(requestId: string) {
        const held = { started: deferred(), release: deferred(), requestId }; gate = held; return held;
      },
      async close() { gate?.release.resolve(); for (const client of clients) client.terminate(); await app!.close().catch(() => {}); await fsp.rm(root, { recursive: true }); },
    };
  } catch (error) { await app?.close().catch(() => {}); await sessions.dispose().catch(() => {}); await fsp.rm(root, { recursive: true }); throw error; }
}

it("orders real action output before later context-free output while the socket root transaction waits", async () => {
  const f = await fixture(); let held: ReturnType<typeof f.holdNotification> | undefined;
  try {
    const socket = await f.socket(); await vi.waitFor(() => expect(socket.frames).toHaveLength(2));
    held = f.holdNotification(socket.binding.requestId);
    const target = `/api/tabs/${f.tab.id}/actions`, source = f.headers(target);
    const action = f.app.inject({ method: "POST", url: target, headers: source.values, payload: { action: "emit", input: {} } });
    void action.then(() => {}); await held.started.promise;
    (f.session as OutputSession).output!("second");
    await new Promise(resolve => setImmediate(resolve));
    expect(socket.frames).toHaveLength(2);
    held.release.resolve(); expect((await action).statusCode).toBe(200);
    await vi.waitFor(() => expect(socket.frames).toHaveLength(4));
    expect(socket.frames.map((frame: TerminalOutputMessage) => frame.sequence)).toEqual([0, 1, 2, 3]);
    expect(socket.frames.slice(2).map(frame => frame.data)).toEqual(["first", "second"]);
    expect(f.state.leases[`ingress:${socket.binding.requestId}`].components).toEqual([`sha256:${"c".repeat(64)}`, `sha256:${"d".repeat(64)}`]);
  } finally { held?.release.resolve(); await f.close(); }
});

it.each(["source-nonce", "socket-identity", "socket-root"])("refuses a queued original action frame if %s changes while the preceding send callback waits", async fault => {
  const f = await fixture(); let release: (() => void) | undefined;
  let action: Promise<LightMyRequestResponse> | undefined;
  try {
    const socket = await f.socket(); await vi.waitFor(() => expect(socket.frames).toHaveLength(2));
    const serverSocket = [...f.app.websocketServer.clients][0]!;
    const original = serverSocket.send.bind(serverSocket), started = deferred();
    vi.spyOn(serverSocket, "send").mockImplementation(((data: string, done: (error?: Error) => void) => {
      if (JSON.parse(data).data === "held") {
        original(data, error => { release = () => done(error); started.resolve(); });
      } else original(data, done);
    }) as typeof serverSocket.send);
    (f.session as OutputSession).output!("held"); await started.promise;
    const target = `/api/tabs/${f.tab.id}/actions`, source = f.headers(target);
    action = f.app.inject({ method: "POST", url: target, headers: source.values, payload: { action: "emit", input: {} } });
    void action.then(() => {});
    await vi.waitFor(() => expect(f.state.leases[`ingress:${socket.binding.requestId}`].components).toContain(`sha256:${"d".repeat(64)}`));
    await f.journal.withTransaction(state => {
      const receiver = state.leases[`ingress:${socket.binding.requestId}`];
      if (fault === "source-nonce") state.leases[`ingress:${source.binding.requestId}`].consumer.application.nonce = randomUUID();
      else if (fault === "socket-identity") receiver.applicationReceiver.ownerInstanceId = randomUUID();
      else receiver.components = receiver.components.filter((root: string) => root !== `sha256:${"d".repeat(64)}`);
    });
    release!();
    expect((await action).statusCode).toBe(500);
    expect(socket.frames.map(frame => frame.data).filter(Boolean)).toEqual(["screen", "held"]);
    expect(f.session.stop).not.toHaveBeenCalled();
    expect(f.state.leases[`ingress:${socket.binding.requestId}`].components).toHaveLength(fault === "socket-root" ? 1 : 2);
    expect(f.state.leases[`ingress:${source.binding.requestId}`].components).toEqual([`sha256:${"d".repeat(64)}`]);
  } finally { release?.(); await action; await f.close(); }
});

it.each([new Error("replay snapshot failed"), undefined, false, 0])("disposes the exact acquired output subscription after replay snapshot failure (%s)", async reason => {
  const closed: unknown[] = [], original = ApplicationWebSocket.prototype.close;
  vi.spyOn(ApplicationWebSocket.prototype, "close").mockImplementation(function (this: ApplicationWebSocket) {
    const work = original.call(this); void work.catch(reason => closed.push(reason)); return work;
  });
  const f = await fixture({ snapshotFailure: { reason } });
  try {
    const socket = await f.socket(); await vi.waitFor(() => expect(socket.client.readyState).toBe(3));
    expect(f.session.disposeOutput).toHaveBeenCalledOnce();
    expect(f.sessions.observeTerminalAttachments().attachments).toEqual([]);
    expect(closed.length).toBeGreaterThan(0); expect(closed[0]).toBe(reason);
    expect(f.session.stop).not.toHaveBeenCalled();
    expect(f.runtime.applicationRequests!.observe()).toMatchObject([{ local: "unknown", application: "retained" }]);
    expect(Object.keys(f.state.leases).some(id => id.startsWith("application-session:"))).toBe(true);
  } finally { await f.close(); }
});

it("joins failing acquired-subscription cleanup and retains the first falsy snapshot failure", async () => {
  const closed: unknown[] = [], original = ApplicationWebSocket.prototype.close;
  vi.spyOn(ApplicationWebSocket.prototype, "close").mockImplementation(function (this: ApplicationWebSocket) {
    const work = original.call(this); void work.catch(reason => closed.push(reason)); return work;
  });
  const cleanup = new Error("acquired subscription cleanup failed");
  const f = await fixture({ snapshotFailure: { reason: false }, cleanupFailure: { reason: cleanup } });
  try {
    const socket = await f.socket(); await vi.waitFor(() => expect(socket.client.readyState).toBe(3));
    expect(f.session.disposeOutput).toHaveBeenCalledOnce();
    expect(() => f.sessions.observeTerminalAttachments()).toThrow(cleanup);
    expect(closed.length).toBeGreaterThan(0); expect(closed.every(reason => reason === false)).toBe(true);
    expect(f.session.stop).not.toHaveBeenCalled();
    expect(f.runtime.applicationRequests!.observe()).toMatchObject([{ local: "unknown", application: "retained" }]);
  } finally { await f.close(); }
});

it.each(["limit", "invalid", "voice-rejection", "asr-rejection"])("sends one original voice failure notification before closing (%s)", async failure => {
  const rawFailure = new Error("original voice processing rejected");
  const f = await fixture({ voiceFailure: { reason: rawFailure }, ...(failure === "asr-rejection" ? { asrFailure: { reason: rawFailure } } : {}) });
  try {
    const socket = await f.socket(`/ws/voice/audio?plannerAccountId=fixture&plannerAccountRevision=${"a".repeat(64)}`);
    if (failure === "invalid") socket.client.send("{not-json");
    else {
      socket.client.send(JSON.stringify({ type: "start" }));
      await vi.waitFor(() => expect(socket.frames.some(frame => frame.status === "receiving")).toBe(true));
      socket.client.send(Buffer.alloc(failure === "limit" ? 400 : 256));
      if (failure === "limit") socket.client.send(Buffer.alloc(200));
      else socket.client.send(JSON.stringify({ type: "end" }));
    }
    await vi.waitFor(() => expect(socket.client.readyState).toBe(3));
    expect(socket.frames.filter(frame => frame.type === "error")).toEqual([{ type: "error", message: failure === "limit"
      ? "Voice audio websocket exceeded the configured 512 byte audio limit." : failure === "invalid"
        ? "Invalid voice audio websocket control message." : rawFailure.message }]);
    expect(f.runtime.applicationRequests!.observe()).toMatchObject([{ local: "unknown", application: "retained" }]);
    expect(f.state.leases[`ingress:${socket.binding.requestId}`].components).toEqual([`sha256:${"c".repeat(64)}`]);
    expect(f.voice.handleTranscript).toHaveBeenCalledTimes(failure === "voice-rejection" ? 1 : 0);
  } finally { await f.close(); }
});

it.each([undefined, false, 0])("keeps the first raw voice rejection while joining its failure notification (%s)", async reason => {
  const failed = vi.spyOn(ApplicationWebSocket.prototype, "fail");
  const f = await fixture({ voiceFailure: { reason } });
  try {
    const socket = await f.socket(`/ws/voice/audio?plannerAccountId=fixture&plannerAccountRevision=${"a".repeat(64)}`);
    socket.client.send(JSON.stringify({ type: "start" }));
    await vi.waitFor(() => expect(socket.frames.some(frame => frame.status === "receiving")).toBe(true));
    socket.client.send(Buffer.alloc(256)); socket.client.send(JSON.stringify({ type: "end" }));
    await vi.waitFor(() => expect(socket.client.readyState).toBe(3));
    expect(socket.frames.filter(frame => frame.type === "error")).toEqual([{ type: "error", message: String(reason) }]);
    const owner = failed.mock.contexts[0] as ApplicationWebSocket;
    expect(owner).toBeInstanceOf(ApplicationWebSocket);
    await expect(owner.close()).rejects.toBe(reason);
    expect(f.voice.handleTranscript).toHaveBeenCalledOnce();
    expect(f.runtime.applicationRequests!.observe()).toMatchObject([{ local: "unknown", application: "retained" }]);
  } finally { await f.close(); }
});
