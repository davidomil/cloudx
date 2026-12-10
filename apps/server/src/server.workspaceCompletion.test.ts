import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { create } from "tar";
import type { FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { descriptorFromPlugin, type PluginSession, type WorkspacePlugin } from "@cloudx/plugin-api";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => { throw new Error("Unplanned inert role dispatch."); },
}));
const transport = vi.hoisted(() => ({
  received: new Map<string, { request: FastifyRequest; reply: FastifyReply }>(),
  beforeAdmission: undefined as undefined | ((request: FastifyRequest, reply: FastifyReply) => void),
}));
vi.mock("fastify", async original => {
  const module = await original<typeof import("fastify")>();
  return { ...module, default: (options?: FastifyServerOptions) => {
    const app = module.default(options);
    app.addHook("onRequest", (request, reply, done) => {
      transport.received.set(request.url, { request, reply });
      transport.beforeAdmission?.(request, reply);
      done();
    });
    return app;
  } };
});
vi.mock("sharp", () => ({ default: () => { throw new Error("No native image actor in this source fixture."); } }));
vi.mock("serialport", () => ({ SerialPort: class { constructor() { throw new Error("No serial actor in this source fixture."); } } }));
vi.mock("./system/RuntimeBuild.js", () => ({ runtimeBuild: { identity: { verification: "unverified", reason: "Inert application route fixture." } } }));
import { buildServer, type AppServices } from "./server.js";
import type { AppConfig } from "./config.js";
import { LifecycleRuntime } from "./lifecycle/LifecycleRuntime.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { assertRoleOwnership } from "../../../scripts/release/role-launches.mjs";
import { ArtifactStore } from "../../../scripts/release/artifact-store.mjs";
import { lockActor } from "../../../scripts/release/fixtures/installation-lock-source.mjs";
import type { DependencyLease, InstallationState } from "../../../scripts/release/journal.mjs";
import type { RoleObservation } from "../../../scripts/release/role-launches.mjs";
import { forwardWebHeaders } from "./lifecycle/WebGeneration.js";
import { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import { JsonStateFile } from "./jsonStateFile.js";
import { PathPolicy } from "./pathPolicy.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { SessionStore } from "./sessionStore.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";
import { WorkspaceCommandService } from "./workspace/WorkspaceCommandService.js";
import { TabContextService } from "./context/TabContextService.js";
import { ownedContextFiles } from "./fixtures/OwnedContextFiles.js";
import { originalLifecycleRole } from "./fixtures/OriginalLifecycleRole.js";
import { LocalWebPlugin } from "./plugins/LocalWebPlugin.js";
import { isRoutineApplicationRead } from "../../../scripts/release/application-request.mjs";

const web = { generation: "2", manifestDigest: "b".repeat(64) };
type FixtureSnapshot = InstallationState & {
  handoffs: { "original-ingress-allocations": { kind: "ingress-allocations"; count: number; revision: number } };
};
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
let sharedOrdinaryFixture = false;
beforeEach(() => {
  transport.received.clear(); transport.beforeAdmission = undefined;
  if (sharedOrdinaryFixture) return;
  const read = fs.readFileSync, link = fs.readlinkSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return `1 (inert application) ${Array(20).fill("1").join(" ")}`;
    if (file === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof read);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    file === "/proc/self/ns/pid" ? "pid:[304]" : Reflect.apply(link, fs, [file, ...args])) as typeof link);
});
afterEach(() => { vi.clearAllMocks(); if (!sharedOrdinaryFixture) vi.restoreAllMocks(); });

async function fixture(memoryJournal = false, withSessions = false, restoreLocalWeb = false) {
  const boundedTelemetry = memoryJournal && withSessions;
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "workspace-completion-"));
  const source = lockActor();
  const { ReleaseJournal } = await source.source("journal.mjs");
  const journal = memoryJournal ? new class extends ReleaseJournal {
    private state: InstallationState = { schema: 1, revision: 0, active: null, operations: {}, leases: {}, domains: {}, bindings: {},
      providerDefaults: {}, coexistenceApprovals: {}, pendingRebinds: {}, handoffs: {}, consumedSettlements: {} };
    readExisting<T>(read: (state: InstallationState) => T): T { return read(this.state); }
    async read() { return structuredClone(this.state); }
    async withTransaction<T>(reduce: (state: InstallationState) => T | Promise<T>): Promise<T> {
      const state = structuredClone(this.state), value = reduce(state); this.state = state; return value;
    }
  }(root) : new ReleaseJournal(path.join(root, "journal"));
  const lifecycle = { generation: "1", manifestDigest: "a".repeat(64) };
  const webRef = { operationId: "update", role: "web", allocationId: "original-web" };
  let originalAllocation: any;
  const store = new ArtifactStore({ root: path.join(root, "artifacts") });
  const components = [];
  await fsp.mkdir(store.root, { recursive: true, mode: 0o700 });
  for (const id of ["lifecycle", "node", "bootstrap"]) {
    const bytes = id === "node" ? Buffer.from([0x7f, 0x45, 0x4c, 0x46]) : Buffer.from(`inert ${id} source fixture`);
    const file = { path: id === "lifecycle" ? "lifecycle.js" : id === "node" ? "node" : "bootstrap.mjs",
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length, mode: 0o600 };
    const directory = path.join(root, `component-${id}`);
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(directory, file.path), bytes, { mode: file.mode });
    const archive = path.join(root, `${id}.tar`);
    await create({ file: archive, cwd: directory, portable: true, noMtime: true }, [file.path]);
    const archiveBytes = await fsp.readFile(archive);
    const component = { id, digest: `sha256:${createHash("sha256").update(archiveBytes).digest("hex")}`, size: archiveBytes.length, source: { format: "tar" },
      dependencies: id === "lifecycle" ? ["node", "bootstrap"] : [], files: [file] };
    const installed = store.componentPath(component.digest);
    await fsp.rename(directory, installed);
    await fsp.writeFile(path.join(installed, ".receipt.json"), JSON.stringify({
      schema: 1, format: "tar", digest: component.digest, size: component.size, files: component.files,
    }));
    components.push(component);
  }
  const active = { operationId: "update", generation: 3, manifestDigest: `sha256:${"c".repeat(64)}`,
    components: [`sha256:${"d".repeat(64)}`], runtimes: { web: { launchRef: webRef }, lifecycle: {
      generation: 1, manifestDigest: `sha256:${lifecycle.manifestDigest}`, componentDigest: components[0]!.digest } } };
  const originManifest = { components, entrypoints: { lifecycle: { componentId: "lifecycle", path: "lifecycle.js" },
    node: { componentId: "node", path: "node" }, "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" } } };
  await journal.withTransaction((state: any) => {
    state.operations.origin = { id: "origin", stage: "active", manifestDigest: `sha256:${lifecycle.manifestDigest}`,
      manifest: originManifest };
    state.active = active;
    state.handoffs["original-bootstrap"] = { schema: 1, kind: "original-bootstrap", stage: "ownership-committed",
      operationId: "update", attempt: "owned-source", ownerHostInstanceId: "host", selected: active };
    state.operations.update = { id: "update", stage: "committed", attempt: "owned-source", manifestDigest: active.manifestDigest,
      manifest: { components: active.components.map(digest => ({ id: "fixture", digest })) } };
  });
  const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ web, lifecycle }),
    settle: async () => {}, applicationJournal: journal,
    assertOwnership: () => journal.readExisting((state: any) => {
      const stored = state.operations.update.roleLaunches?.lifecycle;
      if (!originalAllocation || stored?.allocationDigest !== originalAllocation.allocationDigest || stored.execution?.pid !== process.pid)
        throw new Error("The original fixture role allocation/execution changed.");
      assertRoleOwnership(state, originalAllocation, "host");
    }) });
  const policy = new PathPolicy([root]);
  const workspace = new WorkspaceLayoutStore(path.join(root, "data"), policy);
  const ordinary = withSessions ? ordinaryOwners(root, policy, workspace) : undefined;
  if (restoreLocalWeb) {
    const tab = { id: "restored-local-web", pluginId: "local-web", title: "Restored local web", cwd: root, status: "running" as const,
      indicator: { color: "green" as const, label: "OK", updatedAt: "2026-09-11T00:00:00Z" },
      createdAt: "2026-09-11T00:00:00Z", updatedAt: "2026-09-11T00:00:00Z" };
    await ordinary!.saved.save({ version: 1, activeTabId: tab.id, sessions: [{ tab, initialInput: { url: "http://localhost:4173/restored/" } }] });
  }
  const hooks = new HookRegistry();
  const services = {
    plugins: ordinary?.plugins ?? { list: () => [], values: () => [] },
    sessions: ordinary?.sessions ?? { listTabs: () => [], getActiveTabId: () => undefined, setLifecycleAdmission: () => {} },
    pathPolicy: policy, workspace, workspaceCommands: ordinary?.commands ?? { setLifecycleAdmission: () => {} },
    hooks, triggers: {}, automation: { beginShutdown: () => {}, dispose: async () => {}, persistenceStatus: () => undefined, onPersistenceStatusChange: () => () => {} },
    config: { getVoiceModel: () => "inert", isAiControlEnabled: () => true }, voice: {}, asr: {},
  } as unknown as AppServices;
  const config = { host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost:3001", "http://localhost"], logLevel: "silent", allowedRoots: [root],
    dataDir: path.join(root, "data"), webDistDir: path.join(root, "missing-web"), appServerEnabled: false, automationStartDisabled: true,
    voiceModel: "inert", asrUrl: "http://127.0.0.1:1", asrTimeoutMs: 1000, terminalReplayBytes: 1024, voiceAudioUploadMaxBytes: 1024,
    documentationResponseMaxBytes: 1024, documentationUploadMaxBytes: 1024 } as AppConfig;
  const app = await buildServer(config, services, runtime); await app.ready();
  const listener = Object.assign(new EventEmitter(), {
    listening: false,
    listen(_port: number, _host: string, done: () => void) { this.listening = true; done(); },
    address: () => ({ address: "127.0.0.1", family: "IPv4", port: 3001 }),
    close(done: () => void) { this.listening = false; done(); },
  });
  vi.spyOn(http, "createServer").mockReturnValue(listener as any);
  let endpointInode = 10;
  const identity = runtime.identity();
  const child = Object.assign(new EventEmitter(), { pid: process.pid, connected: true, exitCode: null, signalCode: null,
    send: (message: any, done: (error?: Error) => void) => {
      if (message.type === "cloudx-role-start") {
        originalAllocation = message.allocation;
        done(); queueMicrotask(() => child.emit("message", { type: "cloudx-role-ready", allocationDigest: message.allocation.allocationDigest,
          endpoint: message.allocation.endpoint, instanceId: identity.instanceId, pid: process.pid, processIdentity: `${identity.bootId}:${identity.processStarted}` }));
      } else if (message.type === "cloudx-role-admit") {
        void runtime.openAdmission().then(() => { done(); child.emit("message", { type: "cloudx-role-admitted",
          allocationDigest: message.allocationDigest, instanceId: identity.instanceId }); }, done);
      } else throw new Error("Unplanned inert role command.");
    } });
  const lstat = fsp.lstat, realpath = fsp.realpath, readFile = fsp.readFile, readlink = fsp.readlink, readdir = fsp.readdir;
  vi.spyOn(fsp, "lstat").mockImplementation((async (file: any, ...args: any[]) =>
    file === "/inert" || file === "/inert/lifecycle.sock" ? { isDirectory: () => file === "/inert", isSocket: () => file.endsWith(".sock"),
      uid: process.getuid!(), mode: file.endsWith(".sock") ? 0o600 : 0o700, dev: 1, ino: endpointInode } : Reflect.apply(lstat, fsp, [file, ...args])) as any);
  vi.spyOn(fsp, "realpath").mockImplementation((async (file: any, ...args: any[]) =>
    file === "/inert" ? file : Reflect.apply(realpath, fsp, [file, ...args])) as any);
  vi.spyOn(fsp, "readFile").mockImplementation((async (file: any, ...args: any[]) =>
    file === "/proc/sys/kernel/random/boot_id" ? "11111111-1111-4111-8111-111111111111" :
    file === `/proc/${process.pid}/stat` ? `1 (inert application) ${Array(20).fill("1").join(" ")}` :
    file === `/proc/${process.pid}/net/unix` ? "Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 99 /inert/lifecycle.sock\n" : Reflect.apply(readFile, fsp, [file, ...args])) as any);
  vi.spyOn(fsp, "readdir").mockImplementation((async (file: any, ...args: any[]) =>
    file === `/proc/${process.pid}/fd` ? ["4"] : Reflect.apply(readdir, fsp, [file, ...args])) as any);
  vi.spyOn(fsp, "readlink").mockImplementation((async (file: any, ...args: any[]) =>
    file === `/proc/${process.pid}/ns/pid` ? "pid:[304]" : file === `/proc/${process.pid}/fd/4` ? "socket:[99]" : Reflect.apply(readlink, fsp, [file, ...args])) as any);
  const calls: { path: string; body: any; status?: number; result?: any; responseEnded?: boolean }[] = [];
  const metrics = { publicRequests: 0, preparedResponses: 0, acknowledgedResponses: 0 };
  const dispatches = new Set<Promise<void>>();
  let intercept: undefined | ((phase: string, body: any) => void | Promise<void>);
  let afterControl: undefined | ((phase: string, result: any) => void | Promise<void>);
  let substituteControl: undefined | ((phase: string, body: any) => unknown);
  vi.spyOn(http, "request").mockImplementation(((options: any, receive: (response: any) => void) => {
    const chunks: Buffer[] = [];
    const upload = new Writable({
      write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
      final(done) {
        const isControl = options.path.startsWith("/internal/lifecycle/requests/");
        const raw = options.socketPath === "/inert/lifecycle.sock" ? Object.entries(options.headers ?? {}).flat() : forwardWebHeaders(options.headers, web);
        const headers: Record<string, string> = {};
        for (let i = 0; i < raw.length; i += 2) headers[String(raw[i])] = String(raw[i + 1]);
        const bytes = Buffer.concat(chunks);
        const call = { path: options.path, body: isControl ? JSON.parse(bytes.toString()) : undefined };
        if (options.path !== "/internal/lifecycle") {
          calls.push(call);
          if (boundedTelemetry && calls.length > 64) calls.shift();
        }
        if (!options.path.startsWith("/internal/")) metrics.publicRequests++;
        const dispatch = (async () => {
          if (isControl) await intercept?.(options.path, call.body);
          const substitute = isControl ? substituteControl?.(options.path, call.body) : undefined;
          const result = substitute ? { statusCode: 200, json: () => substitute, rawPayload: Buffer.from(JSON.stringify(substitute)) } : await app.inject({ method: options.method, url: options.path, headers,
            ...(bytes.length ? { payload: isControl ? JSON.stringify(call.body) : bytes } : {}) });
          Object.assign(call, { status: result.statusCode, result: isControl ? result.json() : undefined });
          if (isControl) await afterControl?.(options.path, result.json());
          const response = Object.assign(new PassThrough(), { statusCode: result.statusCode, rawHeaders: [], complete: true });
          response.once("end", () => {
            Object.assign(call, { responseEnded: true });
            if (options.path.endsWith("/requests/prepare")) metrics.preparedResponses++;
            if (options.path.endsWith("/requests/ack") && result.statusCode === 200) metrics.acknowledgedResponses++;
          });
          receive(response); response.end(result.rawPayload);
        })().catch(error => { upload.destroy(error); });
        dispatches.add(dispatch);
        void dispatch.then(() => dispatches.delete(dispatch));
        done();
      },
    });
    return upload;
  }) as typeof http.request);
  const { launches, StableIngress } = await originalLifecycleRole({ journal, store, hostInstanceId: "host", child, identity,
    configurations: { lifecycle: { endpoint: "/inert/lifecycle.sock", env: {} } } });
  const ingress = new StableIngress({ journal, launches, hostInstanceId: "host", host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost:3001"] });
  await ingress.listen();
  const passive = await launches.launch("update", "lifecycle");
  const observation = await launches.admit(passive.launchRef);
  const current = journal.readExisting((value: any) => structuredClone(value.active));
  await ingress.select(current, { launchRef: webRef, endpoint: "/inert/web.sock", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}` } as any, observation);
  if (restoreLocalWeb) {
    const window = workspace.getActiveWindow();
    await workspace.placeTabAndPublish({ tabId: "restored-local-web", windowId: window.id, paneId: window.layout.activePaneId }, () => undefined);
  }
  const send = async (target = "/api/workspace/persist", method = "POST", payload?: string) => {
    const request = Object.assign(new PassThrough(), { method, url: target, complete: true,
      rawHeaders: ["Host", "localhost:3001", "Origin", "http://localhost:3001", ...(payload === undefined ? [] : ["Content-Type", "application/json"])] });
    let status: number | undefined;
    const reply = Object.assign(new PassThrough(), { headersSent: false, writeHead(code: number) { status = code; this.headersSent = true; } });
    const chunks: Buffer[] = []; reply.on("data", chunk => chunks.push(chunk));
    const finished = new Promise<void>(resolve => reply.once("finish", resolve));
    await ingress.handle(request as any, reply as any); request.end(payload); await finished;
    return { status, body: Buffer.concat(chunks).toString(), request, reply };
  };
  const state = () => journal.readExisting(value => {
    const snapshot: FixtureSnapshot = JSON.parse(JSON.stringify(value));
    snapshot.leases = Object.fromEntries(Object.entries(snapshot.leases).filter(([, lease]) => lease.kind === "ingress"));
    return snapshot;
  });
  const drainDispatches = async () => {
    do {
      await Promise.all([...dispatches]);
      await new Promise<void>(resolve => setImmediate(resolve));
    } while (dispatches.size);
  };
  const retired = async () => {
    if (boundedTelemetry) await drainDispatches();
    await vi.waitFor(() => {
      const snapshot = state(), observed = runtime.applicationRequests!.observe();
      expect(Object.keys(snapshot.leases), boundedTelemetry ? undefined : JSON.stringify({ calls, observed })).toHaveLength(0);
      expect(snapshot.handoffs["original-ingress-allocations"].count).toBe(0);
      expect(observed).toEqual([]);
    }, { interval: 1, timeout: 5000 });
  };
  const completionProcessed = async () => {
    await vi.waitFor(() => expect(metrics.preparedResponses).toBeGreaterThan(0));
    // Observation I/O is inert and immediately resolved; drain its HTTP dispatches too.
    await drainDispatches();
  };
  const consumers = () => journal.readExisting(state => Object.fromEntries(Object.entries(state.leases)
    .filter(([, lease]) => lease.kind === "application-consumer")
    .map(([id, lease]): [string, DependencyLease] => [id, JSON.parse(JSON.stringify(lease))])));
  return { root, journal, app, runtime, workspace, ingress, calls, metrics, state, send, retired, completionProcessed, ordinary, consumers,
    rebindEndpoint: () => { endpointInode++; },
    intercept: (action: typeof intercept) => { intercept = action; },
    afterControl: (action: typeof afterControl) => { afterControl = action; },
    substituteControl: (action: typeof substituteControl) => { substituteControl = action; },
    close: async () => { await ingress.close().catch(() => {}); await app.close(); await fsp.rm(root, { recursive: true }); } };
}

function ordinaryOwners(root: string, policy: PathPolicy, workspace: WorkspaceLayoutStore) {
  const created: PluginSession[] = [];
  const plugin: WorkspacePlugin = {
    id: "ordinary-terminal", acronym: "ORD", displayName: "Ordinary terminal", description: "Process-free HTTP workflow fixture.",
    panelKind: "terminal", creatable: true, requiresDirectory: true,
    actions: [{ name: "echo", description: "Record original text.", voiceExposed: false, inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } }],
    descriptor() { return descriptorFromPlugin(this); },
    createSession(input) {
      const session: PluginSession = {
        tab: input.tab,
        snapshot: () => ({ tabId: input.tab.id, pluginId: input.tab.pluginId, title: input.tab.title, cwd: input.cwd, status: "running" }),
        voiceContext: () => ({ kind: "ordinary", cwd: input.cwd, summary: "Original ordinary session" }),
        handleAction: vi.fn(async (_action, actionInput) => ({ text: actionInput.text })),
        write: vi.fn(), resize: vi.fn(), stop: vi.fn(), onData: () => () => {},
      };
      created.push(session);
      return session;
    },
  };
  const plugins = new PluginRegistry(); plugins.register(plugin); plugins.register(new LocalWebPlugin());
  const dataDir = path.join(root, "data"), saved = new SessionStateStore(dataDir);
  const context = new TabContextService(dataDir, ownedContextFiles(root));
  const sessions = new SessionStore(plugins, policy, context, undefined, workspace, undefined, undefined, saved);
  return { plugin, plugins, sessions, saved, context, created, commands: new WorkspaceCommandService(sessions, workspace) };
}

async function createOrdinaryTab(f: Awaited<ReturnType<typeof fixture>>, title = "Original HTTP tab") {
  const window = f.workspace.getActiveWindow();
  const response = await f.send("/api/tabs", "POST", JSON.stringify({
    pluginId: f.ordinary!.plugin.id, cwd: f.root, title, windowId: window.id, paneId: window.layout.activePaneId,
  }));
  expect(response.status, response.body).toBe(201);
  return JSON.parse(response.body).tab as { id: string; title: string; contextPath: string };
}

describe("startup-restored ordinary readers", () => {
  it.each(["proxy", "capabilities", "command-details", "template"] as const)("prepares the original restored receiver before its first %s read", async reader => {
    const f = await fixture(false, true, true), tabId = "restored-local-web";
    const session = f.ordinary!.sessions.getSession(tabId);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      expect(String(input)).toBe("http://localhost:4173/restored/");
      const receiver = f.ordinary!.sessions.applicationReceiver(session);
      expect(receiver).toBeDefined();
      expect(f.consumers()[receiver!.leaseId]).toMatchObject({
        components: [`sha256:${"d".repeat(64)}`],
        consumer: { kind: "session", tabId, allocationId: receiver!.allocationId },
      });
      return new Response("restored upstream", { headers: { "content-type": "text/plain" } });
    });
    try {
      expect(session.tab.pluginId).toBe("local-web");
      expect(session.snapshot().state?.url).toBe("http://localhost:4173/restored/");
      expect(f.ordinary!.sessions.applicationReceiver(session)).toBeUndefined();
      expect(f.consumers()).toEqual({});
      const target = reader === "proxy" ? `/api/local-web/${tabId}/proxy/` : reader === "template" ? "/api/layout-templates" : `/api/tabs/${tabId}/${reader === "capabilities" ? "terminal-capabilities" : reader}`;
      const response = await f.send(target, reader === "template" ? "POST" : "GET", reader === "template"
        ? JSON.stringify({ name: "Restored viewer", basePath: f.root, windowId: f.workspace.getActiveWindow().id }) : undefined);
      expect(response.status, response.body).toBe(reader === "template" ? 201 : reader === "command-details" ? 400 : 200);
      if (reader === "proxy") expect(response.body).toBe("restored upstream");
      if (reader === "capabilities") expect(JSON.parse(response.body)).toEqual({ tabId, commandCapture: false });
      if (reader === "command-details") expect(response.body).toContain("Command details require a Codex tab.");
      if (reader === "template") expect(JSON.parse(response.body).template.tabs).toEqual([
        expect.objectContaining({ pluginId: "local-web", initialInput: { url: "http://localhost:4173/restored/" } }),
      ]);
      expect(fetch).toHaveBeenCalledTimes(reader === "proxy" ? 1 : 0);
      expect(f.ordinary!.sessions.getSession(tabId)).toBe(session);
      const receiver = f.ordinary!.sessions.applicationReceiver(session)!;
      expect(f.consumers()[receiver.leaseId]).toMatchObject({ consumer: { kind: "session", tabId, allocationId: receiver.allocationId } });
      expect(Object.values(f.state().leases)).toEqual([
        expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] }),
      ]);
      expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
      expect(f.calls.map(call => call.path)).toEqual([target]);
      expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
      const binding = Object.values(f.state().leases)[0]!.consumer.application;
      const completion = await f.app.inject({ method: "POST", url: "/internal/lifecycle/requests/prepare", headers: { host: "localhost:3001" },
        payload: { binding, challenge: randomUUID() } });
      expect(completion.statusCode, completion.body).toBe(200);
      expect(completion.json().completion).toBeNull();
      expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
      await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
    } finally { await f.close(); }
  });
});

it("retires a genuine real-route workspace write only after its nonempty producer and original ingress checkpoints", async () => {
  const f = await fixture(), gate = deferred();
  const write = JsonStateFile.prototype.write;
  const started = deferred();
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(this: JsonStateFile, value) {
    started.resolve(); await gate.promise; return write.call(this, value);
  });
  let response: Awaited<ReturnType<typeof f.send>> | undefined;
  const pending = f.send().then(value => { response = value; return value; });
  try {
    await vi.waitFor(() => expect(JsonStateFile.prototype.write, JSON.stringify(response)).toHaveBeenCalledOnce());
    await started.promise;
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "pending", application: "retained" });
    expect(Object.values(f.state().leases)[0]).toMatchObject({ components: [`sha256:${"d".repeat(64)}`] });
    expect(f.calls).toHaveLength(1);
    gate.resolve(); expect((await pending).status).toBe(200); await f.retired();
    const stored = JSON.parse(await fsp.readFile(f.workspace.workspacePath, "utf8"));
    expect(stored.windows).toHaveLength(1);
    expect(f.calls.map(call => call.path)).toEqual(["/api/workspace/persist", "/internal/lifecycle/requests/prepare", "/internal/lifecycle/requests/ack"]);
    await f.ingress.close();
    await expect(f.runtime.fence()).rejects.toThrow(/writer settlement authority/);
  } finally { gate.resolve(); await pending; await f.close(); }
});

it.each(["write-failure", "malformed-body"])("keeps unrelated ingress available after a real %s", async kind => {
  const f = await fixture();
  const write = vi.spyOn(JsonStateFile.prototype, "write");
  if (kind === "write-failure") write.mockRejectedValueOnce(Object.assign(new Error("Owned workspace write failed."), { code: "ENOSPC" }));
  try {
    const first = await f.send("/api/workspace/persist", "POST", kind === "malformed-body" ? "{" : undefined);
    expect(first.status).toBe(kind === "malformed-body" ? 400 : 500);
    expect(write).toHaveBeenCalledTimes(kind === "malformed-body" ? 0 : 1);
    await f.completionProcessed();
    const leases = f.state().leases;
    expect(Object.values(leases)).toHaveLength(1);
    expect(Object.values(leases)[0]).toMatchObject({ transport: "complete", components: [`sha256:${"d".repeat(64)}`] });
    expect(Object.values(leases)[0]).not.toHaveProperty("applicationCompletion");
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect((await f.send("/api/workspace", "GET")).status).toBe(200);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(2);
    for (const [id, lease] of Object.entries(leases)) expect(f.state().leases[id]).toEqual(lease);
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { await f.close(); }
});

it.each([undefined, false, 0])("retains a request-local cancellation before prepare without disabling ingress (%s)", async reason => {
  const f = await fixture();
  f.intercept(phase => {
    if (!phase.endsWith("prepare")) return;
    const original = transport.received.get("/api/workspace/persist")!.request.raw;
    f.runtime.applicationRequests!.cancel(original, reason);
    f.runtime.applicationRequests!.cancel(original, new Error("later cancellation"));
  });
  try {
    expect((await f.send()).status).toBe(200);
    await f.completionProcessed();
    expect(f.calls.find(call => call.path.endsWith("prepare"))?.result.completion).toBeNull();
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect((await f.send("/api/workspace", "GET")).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { await f.close(); }
});

it("keeps an unconverted real workspace read held and refuses a second completion offer", async () => {
  const f = await fixture(), target = "/api/workspace?refresh=1";
  try {
    expect(isRoutineApplicationRead({ method: "GET", target, kind: "http" })).toBe(false);
    const response = await f.send(target, "GET");
    expect(response.status, response.body).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject(JSON.parse(JSON.stringify(f.workspace.snapshot())));
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
    const binding = Object.values(f.state().leases)[0]!.consumer.application;
    expect(binding).toMatchObject({ target });
    const body = { binding, challenge: randomUUID() };
    const first = await f.app.inject({ method: "POST", url: "/internal/lifecycle/requests/prepare", headers: { host: "localhost:3001" }, payload: body });
    expect(first.statusCode).toBe(200); expect(first.json().completion).toBeNull();
    const replay = await f.app.inject({ method: "POST", url: "/internal/lifecycle/requests/prepare", headers: { host: "localhost:3001" }, payload: body });
    expect(replay.statusCode).toBe(500);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
  } finally { await f.close(); }
});

it("retains the real persistence notification obligation after recovery", async () => {
  const f = await fixture();
  const failure = Object.assign(new Error("owned fixture full"), { code: "ENOSPC" });
  vi.spyOn(JsonStateFile.prototype, "write").mockRejectedValueOnce(failure);
  try {
    await expect(f.workspace.persistDurably()).rejects.toBe(failure);
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "joined", retained: ["browser"] });
    expect(f.calls[1]!.result.completion).toBeNull();
    expect(f.calls).toHaveLength(2);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
  } finally { await f.close(); }
});

it.each(["checkpoint", "retirement"])("keeps original roots when the real journal %s fails", async phase => {
  const f = await fixture(), failure = new Error(`owned ${phase} failure`);
  const transaction = f.journal.withTransaction.bind(f.journal);
  vi.spyOn(f.journal, "withTransaction").mockImplementation((reduce: any) => transaction((state: any) => {
    const before = Object.values(state.leases).filter((lease: any) => lease.kind === "ingress") as any[];
    const checkpointed = before.some(lease => lease.applicationCompletion);
    const value = reduce(state);
    const after = Object.values(state.leases).filter((lease: any) => lease.kind === "ingress") as any[];
    if ((phase === "checkpoint" && !checkpointed && after.some(lease => lease.applicationCompletion)) ||
      (phase === "retirement" && checkpointed && !after.length)) throw failure;
    return value;
  }));
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toBe(failure);
    expect(Object.values(f.state().leases)[0]).toMatchObject({ components: [`sha256:${"d".repeat(64)}`] });
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(phase === "checkpoint" ? 1 : 0);
  } finally { await f.close(); }
});

it("holds the exact checkpoint when acknowledgement transport fails, without retrying", async () => {
  const f = await fixture(), failure = new Error("owned ack transport failure");
  f.intercept(phase => { if (phase.endsWith("ack")) throw failure; });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toBe(failure);
    expect(Object.values(f.state().leases)[0]).toMatchObject({ applicationCompletion: { producer: "workspace-persist" } });
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect(f.calls.filter(call => call.path.endsWith("ack"))).toHaveLength(1);
  } finally { await f.close(); }
});

it.each(["requestId", "nonce", "ingressInstanceId", "hostInstanceId", "operationId", "generation", "manifestDigest", "webGeneration", "webManifestDigest", "launchRef", "method", "target", "kind"])("refuses a copied completion with changed %s", async key => {
  const f = await fixture();
  f.intercept((phase, body) => {
    if (!phase.endsWith("prepare")) return;
    body.binding[key] = key === "launchRef" ? { ...body.binding.launchRef, allocationId: "replacement" }
      : typeof body.binding[key] === "number" ? body.binding[key] + 1
      : ["requestId", "nonce", "ingressInstanceId"].includes(key) ? randomUUID()
      : key === "kind" ? "websocket" : key === "method" ? "GET"
      : key.endsWith("Digest") ? `sha256:${"f".repeat(64)}` : `${body.binding[key]}-changed`;
  });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect(f.calls).toHaveLength(2);
  } finally { await f.close(); }
});

it.each(["allocation", "selection", "runtime", "components"])("holds roots when %s changes during the private exchange", async phase => {
  const f = await fixture();
  f.intercept(async (path, body) => {
    if (!path.endsWith("prepare")) return;
    if (phase === "runtime") {
      const identity = f.runtime.identity(); vi.spyOn(f.runtime, "identity").mockReturnValue({ ...identity, instanceId: randomUUID() });
    } else await f.journal.withTransaction((state: any) => {
      if (phase === "components") state.leases[`ingress:${body.binding.requestId}`].components = [`sha256:${"8".repeat(64)}`];
      else if (phase === "allocation") state.leases[`ingress:${body.binding.requestId}`].consumer.application.nonce = randomUUID();
      else state.operations.update.ingressSelection.web.launchRef.allocationId = "replacement";
    });
  });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(phase === "runtime" ? /original launched role/ : /changed|completion response/);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${(phase === "components" ? "8" : "d").repeat(64)}`]);
  } finally { await f.close(); }
});

it("refuses replay and late original work after genuine retirement", async () => {
  const f = await fixture();
  try {
    expect((await f.send()).status).toBe(200); await f.retired();
    const original = transport.received.get("/api/workspace/persist")!.request.raw;
    expect(() => f.runtime.applicationRequests!.enter(original, () => {})).toThrow(/expired/);
    for (const call of f.calls.slice(1)) {
      const replay = await f.app.inject({ method: "POST", url: call.path, headers: { host: "localhost:3001" }, payload: call.body });
      expect(replay.statusCode).toBe(500);
    }
    await f.retired(); await f.ingress.close();
  } finally { await f.close(); }
});

it("reuses the last budget slot while 1023 unconverted allocations stay held", async () => {
  const f = await fixture(true);
  const held: any[] = [];
  const selected = f.state().operations.update.ingressSelection as {
    instanceId: string; manifestDigest: string; web: Pick<RoleObservation, "manifestDigest" | "launchRef">;
  };
  await f.journal.withTransaction((state: any) => {
    // Explicit retained-allocation precondition, not completion or role provenance.
    for (let i = 0; i < 1023; i++) {
      const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: selected.instanceId,
        hostInstanceId: "host", operationId: "update", generation: 3, manifestDigest: selected.manifestDigest,
        webGeneration: 2, webManifestDigest: selected.web.manifestDigest, launchRef: selected.web.launchRef,
        method: "GET", target: "/api/held", kind: "http" };
      state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components: state.active.components,
        consumer: { ...binding, application: binding } };
      held.push({ method: binding.method, url: binding.target,
        rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url")] });
    }
    state.handoffs["original-ingress-allocations"] = { kind: "ingress-allocations", count: 1023, revision: 1023 };
  });
  for (const original of held) f.runtime.applicationRequests!.accept(original, web);
  const write = JsonStateFile.prototype.write, gate = deferred(), started = deferred();
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(this: JsonStateFile, value) {
    started.resolve(); await gate.promise; return write.call(this, value);
  });
  const first = f.send();
  const reusable = () => vi.waitFor(() => {
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1023);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1023);
  }, { interval: 1 });
  try {
    await started.promise;
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1024);
    expect((await f.send()).status).toBe(503);
    gate.resolve(); expect((await first).status).toBe(200); await reusable();
    expect((await f.send()).status).toBe(200); await reusable();
    expect(Object.keys(f.state().leases)).toHaveLength(1023);
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { gate.resolve(); await first; await f.close(); }
});

it.each(["prepare", "ack"])("holds original roots when ownership is lost before %s with unchanged generation", async action => {
  const f = await fixture();
  f.intercept(async phase => {
    if (phase.endsWith(action)) await f.journal.withTransaction((state: any) => {
      state.handoffs["original-bootstrap"].ownerHostInstanceId = "replacement-owner";
    });
  });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
    expect(f.state().active!.generation).toBe(3);
    expect(f.runtime.identity().admission).toBe("active");
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${"d".repeat(64)}`]);
  } finally { await f.close(); }
});

it("refuses a replacement persistence method or subclass before producer registration", async () => {
  const f = await fixture();
  try {
    const original = f.workspace.persistDurably;
    f.workspace.persistDurably = async () => {};
    expect(() => new ApplicationRequests(f.journal).bindWorkspace(f.workspace, f.runtime.domain("workspace"))).toThrow(/original workspace/);
    f.workspace.persistDurably = original;
    class Replacement extends WorkspaceLayoutStore { async persistDurably() {} }
    const replacement = new Replacement(path.join(f.root, "replacement"), new PathPolicy([f.root]));
    expect(() => new ApplicationRequests(f.journal).bindWorkspace(replacement, f.runtime.domain("workspace"))).toThrow(/original workspace/);
  } finally { await f.close(); }
});

it("requires the ingress checkpoint before the genuine producer can acknowledge", async () => {
  const f = await fixture();
  let refused = false;
  f.afterControl(async (phase, result) => {
    if (!phase.endsWith("prepare")) return;
    const premature = await f.app.inject({ method: "POST", url: "/internal/lifecycle/requests/ack",
      headers: { host: "localhost:3001" }, payload: result.completion });
    expect(premature.statusCode).toBe(500); refused = true;
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
  });
  try {
    expect((await f.send()).status).toBe(200); await f.retired();
    expect(refused).toBe(true); await f.ingress.close();
  } finally { await f.close(); }
});

it.each([undefined, false, 0])("keeps a falsy cancellation after the offer held through acknowledgement (%s)", async reason => {
  const f = await fixture();
  f.intercept(phase => {
    if (!phase.endsWith("ack")) return;
    const original = transport.received.get("/api/workspace/persist")!.request.raw;
    f.runtime.applicationRequests!.cancel(original, reason);
    f.runtime.applicationRequests!.cancel(original, new Error("later cancellation"));
  });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "unknown" });
    expect(Object.values(f.state().leases)[0]).toMatchObject({ applicationCompletion: { producer: "workspace-persist" } });
  } finally { await f.close(); }
});

it.each(["prepare", "ack"])("rejects copied runtime identity and forged %s completion from a rebound endpoint", async phase => {
  const f = await fixture();
  let substituted = false;
  f.substituteControl((path, body) => {
    if (!path.endsWith(phase)) return;
    substituted = true; f.rebindEndpoint();
    return { runtime: f.runtime.identity(), completion: phase === "prepare"
      ? { binding: body.binding, challenge: body.challenge, offerId: randomUUID(), producer: "workspace-persist" }
      : body };
  });
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/endpoint ownership changed/);
    expect(substituted).toBe(true);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${"d".repeat(64)}`]);
  } finally { await f.close(); }
});


it.each(["checkpoint", "retirement"])("revalidates the original role inside the %s writer transaction", async phase => {
  const f = await fixture(), transaction = f.journal.withTransaction.bind(f.journal);
  vi.spyOn(f.journal, "withTransaction").mockImplementation((reduce: any) => transaction((state: any) => {
    const lease: any = Object.values(state.leases).find((value: any) => value.kind === "ingress");
    if (lease?.transport === "complete" && f.calls.some(call => call.path.endsWith("prepare")) &&
      Boolean(lease.applicationCompletion) === (phase === "retirement"))
      state.handoffs["original-bootstrap"].ownerHostInstanceId = "changed-in-writer-transaction";
    return reduce(state);
  }));
  try {
    expect((await f.send()).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/selection commit/);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(phase === "checkpoint" ? 1 : 0);
  } finally { await f.close(); }
});


const detectedOwnerFaults = (["method", "path"] as const).flatMap(identity =>
  (["before invocation", "before dispatch", "after write"] as const).flatMap(phase =>
    [false, true].map(restored => ({ identity, phase, restored }))));
it.each(detectedOwnerFaults)("keeps $identity owner drift $phase fatal (restored=$restored)", async ({ identity, phase, restored }) => {
  const f = await fixture();
  const originalMethod = f.workspace.persistDurably, originalPath = f.workspace.workspacePath;
  const replacement = vi.fn(async () => {});
  const changeOwner = () => {
    if (identity === "method") f.workspace.persistDurably = replacement;
    else Object.assign(f.workspace, { workspacePath: path.join(f.root, "replacement-workspace.json") });
  };
  const restoreOwner = () => Object.assign(f.workspace, { persistDurably: originalMethod, workspacePath: originalPath });
  const write = JsonStateFile.prototype.write;
  const writes = vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(this: JsonStateFile, value) {
    await write.call(this, value);
    if (phase === "after write") changeOwner();
  });
  if (phase === "before invocation") transport.beforeAdmission = request => {
    if (request.url === "/api/workspace/persist") changeOwner();
  };
  if (phase === "before dispatch") {
    const track = ApplicationRequests.track;
    vi.spyOn(ApplicationRequests, "track").mockImplementationOnce((operation => {
      const pending = track.call(ApplicationRequests, operation);
      changeOwner(); return pending;
    }) as typeof track);
  }
  f.intercept(control => { if (restored && control.endsWith("/prepare")) restoreOwner(); });
  try {
    expect((await f.send()).status).toBe(500);
    await f.completionProcessed();
    expect(writes).toHaveBeenCalledTimes(phase === "after write" ? 1 : 0);
    if (phase === "after write") expect(JSON.parse(await fsp.readFile(originalPath, "utf8"))).toBeDefined();
    expect(replacement).not.toHaveBeenCalled();
    expect(f.calls.find(call => call.path.endsWith("/prepare"))?.status).toBe(500);
    expect(f.calls.some(call => call.path.endsWith("/ack"))).toBe(false);
    expect(Object.values(f.state().leases)).toHaveLength(1);
    expect(Object.values(f.state().leases)[0]).toMatchObject({ transport: "complete", components: [`sha256:${"d".repeat(64)}`] });
    expect(Object.values(f.state().leases)[0]).not.toHaveProperty("applicationCompletion");
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    expect((await f.send("/api/workspace", "GET")).status).toBe(503);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
  } finally {
    restoreOwner(); transport.beforeAdmission = undefined; await f.close();
  }
});

const ownerDriftBeforePrepare = (["method", "path"] as const).flatMap(identity =>
  (["write failure", "completed write"] as const).map(producer => ({ identity, producer })));
it.each(ownerDriftBeforePrepare)("checks current $identity owner before prepare after $producer", async ({ identity, producer }) => {
  const f = await fixture(), originalMethod = f.workspace.persistDurably, originalPath = f.workspace.workspacePath;
  const failure = Object.assign(new Error("Owned workspace write failed."), { code: "ENOSPC" });
  const writes = vi.spyOn(JsonStateFile.prototype, "write");
  if (producer === "write failure") writes.mockRejectedValueOnce(failure);
  f.intercept(control => {
    if (!control.endsWith("/prepare")) return;
    if (identity === "method") f.workspace.persistDurably = async () => {};
    else Object.assign(f.workspace, { workspacePath: path.join(f.root, "replacement-workspace.json") });
  });
  try {
    expect((await f.send()).status).toBe(producer === "write failure" ? 500 : 200);
    await f.completionProcessed();
    expect(writes).toHaveBeenCalledOnce();
    if (producer === "write failure") {
      const original = transport.received.get("/api/workspace/persist")!.request.raw;
      await expect(f.runtime.applicationRequests!.finish(original)).rejects.toBe(failure);
    }
    if (producer === "completed write") expect(JSON.parse(await fsp.readFile(originalPath, "utf8"))).toBeDefined();
    expect(f.calls.find(call => call.path.endsWith("/prepare"))?.status).toBe(500);
    expect(f.calls.some(call => call.path.endsWith("/ack"))).toBe(false);
    expect(Object.values(f.state().leases)[0]).not.toHaveProperty("applicationCompletion");
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${"d".repeat(64)}`]);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
  } finally {
    Object.assign(f.workspace, { persistDurably: originalMethod, workspacePath: originalPath }); await f.close();
  }
});

const cancelledOwnerFaults = (["method", "path"] as const).flatMap(identity =>
  [undefined, false, 0].map(reason => ({ identity, reason })));
it.each(cancelledOwnerFaults)("preserves first cancellation $reason while a restored $identity owner fault stays fatal", async ({ identity, reason }) => {
  const f = await fixture(), originalMethod = f.workspace.persistDurably, originalPath = f.workspace.workspacePath;
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(this: JsonStateFile, value) {
    await write.call(this, value);
    const original = transport.received.get("/api/workspace/persist")!.request.raw;
    f.runtime.applicationRequests!.cancel(original, reason);
    if (identity === "method") f.workspace.persistDurably = async () => {};
    else Object.assign(f.workspace, { workspacePath: path.join(f.root, "replacement-workspace.json") });
  });
  f.intercept(control => {
    if (control.endsWith("/prepare")) Object.assign(f.workspace, { persistDurably: originalMethod, workspacePath: originalPath });
  });
  try {
    expect((await f.send()).status).toBe(500);
    await f.completionProcessed();
    const original = transport.received.get("/api/workspace/persist")!.request.raw;
    await expect(f.runtime.applicationRequests!.finish(original)).rejects.toBe(reason);
    expect(f.calls.find(call => call.path.endsWith("/prepare"))?.status).toBe(500);
    expect(f.calls.some(call => call.path.endsWith("/ack"))).toBe(false);
    expect(Object.values(f.state().leases)[0]).not.toHaveProperty("applicationCompletion");
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${"d".repeat(64)}`]);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    await expect(f.ingress.close()).rejects.toThrow(/completion response/);
  } finally {
    Object.assign(f.workspace, { persistDurably: originalMethod, workspacePath: originalPath }); await f.close();
  }
});


it.each(["method", "path"] as const)("rejects current %s owner drift on a held unconverted real read", async identity => {
  const f = await fixture(), originalMethod = f.workspace.persistDurably, originalPath = f.workspace.workspacePath;
  const target = "/api/workspace?refresh=1";
  try {
    expect(isRoutineApplicationRead({ method: "GET", target, kind: "http" })).toBe(false);
    const response = await f.send(target, "GET");
    expect(response.status, response.body).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject(JSON.parse(JSON.stringify(f.workspace.snapshot())));
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
    if (identity === "method") f.workspace.persistDurably = async () => {};
    else Object.assign(f.workspace, { workspacePath: path.join(f.root, "replacement-workspace.json") });
    const binding = Object.values(f.state().leases)[0]!.consumer.application;
    const prepare = await f.app.inject({ method: "POST", url: "/internal/lifecycle/requests/prepare",
      headers: { host: "localhost:3001" }, payload: { binding, challenge: randomUUID() } });
    expect(prepare.statusCode).toBe(500);
    expect(prepare.json().message).toMatch(/workspace persistence owner changed/);
    expect(f.calls).toHaveLength(1);
    expect(Object.values(f.state().leases)[0]).not.toHaveProperty("applicationCompletion");
    expect(Object.values(f.state().leases)[0].components).toEqual([`sha256:${"d".repeat(64)}`]);
    expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
  } finally {
    Object.assign(f.workspace, { persistDurably: originalMethod, workspacePath: originalPath }); await f.close();
  }
});

it("reserves the actual session's full roots before a real create acknowledgement can retire ingress", async () => {
  const f = await fixture(false, true), acknowledgement = deferred(), release = deferred();
  f.intercept(async phase => {
    if (!phase.endsWith("/ack")) return;
    acknowledgement.resolve(); await release.promise;
  });
  try {
    const tab = await createOrdinaryTab(f);
    await acknowledgement.promise;
    const session = f.ordinary!.sessions.getSession(tab.id);
    const receiver = f.ordinary!.sessions.applicationReceiver(session)!;
    expect(f.consumers()[receiver.leaseId]).toMatchObject({ kind: "application-consumer", components: [`sha256:${"d".repeat(64)}`], consumer: {
      kind: "session", tabId: tab.id, ownerInstanceId: f.ordinary!.sessions.applicationOwnerId(), allocationId: receiver.allocationId,
    } });
    expect(Object.values(f.state().leases)[0]).toMatchObject({ applicationCompletion: { producer: "ordinary-application", consumers: [{
      kind: "session", leaseId: receiver.leaseId, allocationId: receiver.allocationId,
    }] } });
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
    release.resolve(); await f.retired();
    expect(f.consumers()[receiver.leaseId].components).toEqual([`sha256:${"d".repeat(64)}`]);
    expect((await f.ordinary!.saved.read())!.sessions.map(saved => saved.tab.id)).toEqual([tab.id]);
  } finally { release.resolve(); await f.close(); }
});

describe("ordinary completion receiving identity", () => {
  const changes = {
    tab: (consumer: any) => { consumer.tabId = randomUUID(); },
    domain: (consumer: any) => { consumer.domains[0].domainId = "changed-domain"; },
    owner: (consumer: any) => { consumer.domains[0].ownerInstanceId = randomUUID(); },
    generation: (consumer: any) => { consumer.domains[0].generation = "changed-generation"; },
  };
  it.each(Object.entries(changes).flatMap(([identity, change]) =>
    ["prepare", "checkpoint", "ack", "retirement"].map(boundary => ({ identity, change, boundary }))))(
    "retains the original request when receiving $identity changes before $boundary", async ({ change, boundary }) => {
      const f = await fixture(false, true);
      let original: PluginSession | undefined, receiver: ReturnType<SessionStore["applicationReceiver"]>, source: any, changedLease: any;
      const drift = async () => {
        original = f.ordinary!.created[0]!;
        receiver = f.ordinary!.sessions.applicationReceiver(original)!;
        source = Object.values(f.state().leases)[0];
        await f.journal.withTransaction((state: any) => {
          const lease = state.leases[receiver!.leaseId];
          change(lease.consumer);
          changedLease = JSON.parse(JSON.stringify(lease));
        });
      };
      f.intercept(async phase => {
        if (boundary === "prepare" && phase.endsWith("/prepare") || boundary === "ack" && phase.endsWith("/ack")) await drift();
      });
      f.afterControl(async phase => {
        if (boundary === "checkpoint" && phase.endsWith("/prepare") || boundary === "retirement" && phase.endsWith("/ack")) await drift();
      });
      try {
        const tab = await createOrdinaryTab(f);
        await f.completionProcessed();
        await expect(f.ingress.close()).rejects.toThrow(/completion|receiving|custody/i);
        expect(original).toBe(f.ordinary!.created[0]);
        expect(f.ordinary!.sessions.getSession(tab.id)).toBe(original);
        expect(f.ordinary!.sessions.applicationReceiver(original!)).toBe(receiver);
        expect(original!.stop).not.toHaveBeenCalled();
        expect(f.consumers()[receiver!.leaseId]).toEqual(changedLease);
        expect(receiver!.components).toEqual(source.components);
        const held = f.state().leases[`ingress:${source.consumer.requestId}`];
        expect(held.consumer).toEqual(source.consumer);
        expect(held.components).toEqual(source.components);
        expect(f.state().handoffs["original-ingress-allocations"].count).toBe(1);
        expect(f.runtime.applicationRequests!.observe()).toHaveLength(boundary === "retirement" ? 0 : 1);
        if (boundary === "prepare" || boundary === "checkpoint") {
          expect(held).not.toHaveProperty("applicationCompletion");
          expect(f.calls.some(call => call.path.endsWith("/ack"))).toBe(false);
        } else expect(held).toHaveProperty("applicationCompletion");
        if (boundary === "prepare" || boundary === "ack")
          expect(f.calls.find(call => call.path.endsWith(`/${boundary}`))?.status).toBe(500);
      } finally { await f.close(); }
    },
  );
});

it("completes real create, action, window update, template application and close routes through their original owners", async () => {
  const f = await fixture(false, true);
  try {
    const tab = await createOrdinaryTab(f); await f.retired();
    const original = f.ordinary!.created[0]!;
    const originalReceiver = f.ordinary!.sessions.applicationReceiver(original)!;
    const action = await f.send(`/api/tabs/${tab.id}/actions`, "POST", JSON.stringify({ action: "echo", input: { text: "original HTTP action" } }));
    expect(action.status, action.body).toBe(200); await f.retired();
    expect(JSON.parse(action.body)).toEqual({ result: { text: "original HTTP action" } });
    expect(original.handleAction).toHaveBeenCalledExactlyOnceWith("echo", { text: "original HTTP action" }, expect.objectContaining({ caller: { kind: "ui" } }));
    expect(await fsp.readFile(tab.contextPath, "utf8")).toContain("original HTTP action");

    const window = f.workspace.getActiveWindow();
    const update = await f.send(`/api/windows/${window.id}`, "PATCH", JSON.stringify({ name: "Updated through HTTP" }));
    expect(update.status, update.body).toBe(200); await f.retired();
    expect(JSON.parse(await fsp.readFile(f.workspace.workspacePath, "utf8")).windows.find((candidate: any) => candidate.id === window.id).name).toBe("Updated through HTTP");

    const template = await f.workspace.createTemplate({ name: "Original session template", basePath: f.root, windowId: window.id }, [{ tab: f.ordinary!.sessions.getTab(tab.id) }]);
    const apply = await f.send(`/api/layout-templates/${template.id}/apply`, "POST", JSON.stringify({ projectPath: f.root, name: "Applied through HTTP" }));
    expect(apply.status, apply.body).toBe(201); await f.retired();
    const applied = JSON.parse(apply.body);
    expect(applied.workspace.tabs).toHaveLength(2);
    expect(applied.window.name).toBe("Applied through HTTP");
    expect(f.ordinary!.created).toHaveLength(2);
    expect(Object.keys(f.consumers())).toHaveLength(2);

    const close = await f.send(`/api/tabs/${tab.id}`, "DELETE");
    expect(close.status, close.body).toBe(200); await f.retired();
    expect(original.stop).toHaveBeenCalledOnce();
    expect(f.ordinary!.sessions.listTabs().map(current => current.id)).not.toContain(tab.id);
    expect((await f.ordinary!.saved.read())!.sessions).toHaveLength(1);
    expect(f.ordinary!.sessions.applicationReceiver(original)).toBeUndefined();
    expect(f.consumers()[originalReceiver.leaseId]).toMatchObject({ components: [`sha256:${"d".repeat(64)}`], consumer: {
      kind: "session", tabId: tab.id, allocationId: originalReceiver.allocationId,
    } });
  } finally { await f.close(); }
});

it("discards the actual prepared session when its workspace placement write fails and retains its dispatched roots", async () => {
  const f = await fixture(false, true), failure = new Error("Original workspace placement write failed.");
  try {
    const existing = await createOrdinaryTab(f); await f.retired();
    const prior = await fsp.readFile(f.workspace.workspacePath);
    expect(JSON.parse(prior.toString()).windows[0].layout.root.pane.tabIds).toEqual([existing.id]);
    const window = f.workspace.getActiveWindow(), write = JsonStateFile.prototype.write;
    let rejected = false;
    vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function(this: JsonStateFile, value) {
      if (!rejected && this.filePath === f.workspace.workspacePath) { rejected = true; throw failure; }
      return write.call(this, value);
    });
    const response = await f.send("/api/tabs", "POST", JSON.stringify({ pluginId: f.ordinary!.plugin.id, cwd: f.root,
      title: "Unpublished original session", windowId: window.id, paneId: window.layout.activePaneId }));
    expect(response.status, response.body).toBe(500);
    expect(JSON.parse(response.body).message).toBe(failure.message);
    await f.completionProcessed();
    expect(rejected).toBe(true);
    expect(f.ordinary!.created).toHaveLength(2);
    const discarded = f.ordinary!.created[1]!;
    expect(discarded.stop).toHaveBeenCalledOnce();
    expect(f.ordinary!.created[0]!.stop).not.toHaveBeenCalled();
    expect(f.ordinary!.sessions.listTabs().map(tab => tab.id)).toEqual([existing.id]);
    expect(() => f.ordinary!.sessions.getTab(discarded.tab.id)).toThrow();
    expect(() => f.ordinary!.sessions.getSession(discarded.tab.id)).toThrow();
    expect(f.ordinary!.sessions.applicationReceiver(discarded)).toBeUndefined();
    expect(await fsp.readFile(f.workspace.workspacePath)).toEqual(prior);
    expect(f.workspace.tabIdsForWindow(window.id)).toEqual([existing.id]);
    await expect(fsp.stat(discarded.tab.contextPath!)).rejects.toMatchObject({ code: "ENOENT" });
    const dispatchedRoot = Object.values(f.consumers()).find((lease: any) => lease.consumer.tabId === discarded.tab.id);
    expect(dispatchedRoot).toMatchObject({ kind: "application-consumer", components: [`sha256:${"d".repeat(64)}`], consumer: {
      kind: "session", tabId: discarded.tab.id,
    } });
    expect(Object.values(f.state().leases)).toEqual([expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] })]);
    expect(f.runtime.applicationRequests!.observe()).toEqual([expect.objectContaining({ local: "unknown", application: "retained" })]);
  } finally { await f.close(); }
});

it("retains the published replacement and both original receiver roots when stopping a replaced session fails", async () => {
  const f = await fixture(false, true), failure = new Error("Original replaced session did not stop.");
  try {
    const replaced = await createOrdinaryTab(f); await f.retired();
    const original = f.ordinary!.created[0]!, originalReceiver = f.ordinary!.sessions.applicationReceiver(original)!;
    const target = f.workspace.getActiveWindow();
    const template = await f.workspace.createTemplate({ name: "Replace original session", basePath: f.root, windowId: target.id }, [{ tab: f.ordinary!.sessions.getTab(replaced.id) }]);
    const otherWindow = await f.workspace.createWindow({ name: "Unrelated original window", defaultCwd: f.root });
    const unrelated = await createOrdinaryTab(f, "Unrelated original session"); await f.retired();
    const unrelatedSession = f.ordinary!.created[1]!;
    vi.mocked(original.stop!).mockImplementationOnce(() => { throw failure; });
    const before = await fsp.readFile(f.workspace.workspacePath);
    const response = await f.send(`/api/layout-templates/${template.id}/apply`, "POST", JSON.stringify({
      projectPath: f.root, windowId: target.id, name: "Published before stop failure",
    }));
    expect(response.status, response.body).toBe(500);
    expect(JSON.parse(response.body).message).toBe(failure.message);
    await f.completionProcessed();
    expect(f.ordinary!.created).toHaveLength(3);
    const published = f.ordinary!.created[2]!, publishedReceiver = f.ordinary!.sessions.applicationReceiver(published)!;
    expect(original.stop).toHaveBeenCalledOnce();
    expect(unrelatedSession.stop).not.toHaveBeenCalled();
    expect(published.stop).not.toHaveBeenCalled();
    expect(f.ordinary!.sessions.getSession(replaced.id)).toBe(original);
    expect(f.ordinary!.sessions.getTab(replaced.id)).toMatchObject({ status: "failed", statusMessage: expect.stringContaining(failure.message) });
    expect(f.ordinary!.sessions.getSession(published.tab.id)).toBe(published);
    expect(f.ordinary!.sessions.getSession(unrelated.id)).toBe(unrelatedSession);
    expect(f.workspace.tabIdsForWindow(target.id)).toEqual([published.tab.id]);
    expect(f.workspace.tabIdsForWindow(otherWindow.id)).toEqual([unrelated.id]);
    const persisted = await fsp.readFile(f.workspace.workspacePath);
    expect(persisted).not.toEqual(before);
    expect(JSON.parse(persisted.toString()).windows.find((window: any) => window.id === target.id)).toMatchObject({
      name: "Published before stop failure", layout: { root: { type: "pane", pane: { tabIds: [published.tab.id] } } },
    });
    const saved = (await f.ordinary!.saved.read())!.sessions;
    expect(saved.map(session => session.tab.id).sort()).toEqual([replaced.id, unrelated.id, published.tab.id].sort());
    expect(saved.find(session => session.tab.id === replaced.id)!.tab.status).toBe("failed");
    for (const receiver of [originalReceiver, publishedReceiver]) expect(f.consumers()[receiver.leaseId]).toMatchObject({
      components: [`sha256:${"d".repeat(64)}`], consumer: { kind: "session", allocationId: receiver.allocationId },
    });
    expect(Object.values(f.state().leases)).toEqual([expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] })]);
    expect(f.runtime.applicationRequests!.observe()).toEqual([expect.objectContaining({ local: "unknown", application: "retained" })]);
  } finally { await f.close(); }
});

it.each(["saved-session", "context"] as const)("keeps original ingress pending while the real %s write is delayed", async kind => {
  const f = await fixture(false, true), started = deferred(), release = deferred();
  let tab: Awaited<ReturnType<typeof createOrdinaryTab>> | undefined;
  let response: Awaited<ReturnType<typeof f.send>> | undefined;
  try {
    if (kind === "context") { tab = await createOrdinaryTab(f); await f.retired(); }
    if (kind === "saved-session") {
      const write = JsonStateFile.prototype.write;
      vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function(this: JsonStateFile, value) {
        if (this.filePath === path.join(f.root, "data", "sessions.json")) { started.resolve(); await release.promise; }
        return write.call(this, value);
      });
    } else {
      const append = fsp.appendFile;
      vi.spyOn(fsp, "appendFile").mockImplementation((async (file: any, ...args: any[]) => {
        if (file === tab!.contextPath) { started.resolve(); await release.promise; }
        return Reflect.apply(append, fsp, [file, ...args]);
      }) as typeof append);
    }
    const pending = kind === "saved-session"
      ? createOrdinaryTab(f).then(created => { tab = created; })
      : f.send(`/api/tabs/${tab!.id}/actions`, "POST", JSON.stringify({ action: "echo", input: { text: "delayed original context" } })).then(value => { response = value; });
    await started.promise;
    expect(f.runtime.applicationRequests!.observe()).toEqual([expect.objectContaining({ local: "pending", application: "retained" })]);
    expect(Object.values(f.state().leases)).toEqual([expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] })]);
    expect(Object.values(f.consumers())).toEqual([expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] })]);
    release.resolve(); await pending; await f.retired();
    expect((await f.ordinary!.saved.read())!.sessions[0]!.tab.id).toBe(tab!.id);
    if (kind === "context") {
      expect(response!.status).toBe(200);
      expect(await fsp.readFile(tab!.contextPath, "utf8")).toContain("delayed original context");
    }
  } finally { release.resolve(); await f.close(); }
});

it.each(["lost", "replaced receiver"] as const)("holds original source and receiver roots after an ordinary action's %s acknowledgement", async kind => {
  const f = await fixture(false, true), failure = new Error("Original ordinary acknowledgement transport was lost.");
  try {
    const tab = await createOrdinaryTab(f); await f.retired();
    const original = f.ordinary!.sessions.getSession(tab.id), receiver = f.ordinary!.sessions.applicationReceiver(original)!;
    const acknowledgements = f.calls.filter(call => call.path.endsWith("/ack")).length;
    f.intercept(async phase => {
      if (!phase.endsWith("/ack")) return;
      if (kind === "lost") throw failure;
      await f.ordinary!.sessions.restartTab(tab.id);
    });
    const result = await f.send(`/api/tabs/${tab.id}/actions`, "POST", JSON.stringify({ action: "echo", input: { text: "accepted before lost acknowledgement" } }));
    expect(result.status, result.body).toBe(200);
    await f.completionProcessed();
    await expect(f.ingress.close()).rejects.toThrow(kind === "lost" ? failure.message : /completion response/);
    expect(f.calls.filter(call => call.path.endsWith("/ack"))).toHaveLength(acknowledgements + 1);
    expect(Object.values(f.state().leases)[0]).toMatchObject({ components: [`sha256:${"d".repeat(64)}`], applicationCompletion: {
      producer: "ordinary-application", consumers: [{ leaseId: receiver.leaseId, allocationId: receiver.allocationId }],
    } });
    expect(f.consumers()[receiver.leaseId].components).toEqual([`sha256:${"d".repeat(64)}`]);
    expect(f.runtime.applicationRequests!.observe()).toHaveLength(1);
  } finally { await f.close(); }
});

describe.each(["action", "update"] as const)("sustained ordinary %s requests", operation => {
  describe.sequential("eleven bounded batches through one original owner", () => {
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    let tab: Awaited<ReturnType<typeof createOrdinaryTab>>;
    let operations = 0;
    beforeEach(async () => {
      if (f) return;
      f = await fixture(true, true); sharedOrdinaryFixture = true;
      tab = await createOrdinaryTab(f); await f.retired();
    });
    afterAll(async () => {
      try { await f?.close(); }
      finally { sharedOrdinaryFixture = false; vi.clearAllMocks(); vi.restoreAllMocks(); }
    });
    for (let batch = 0; batch < 11; batch++) it(`retires batch ${batch + 1} while the original receiving roots stay held`, async () => {
      const current = f!, window = current.workspace.getActiveWindow();
      for (let index = 0; index < 100; index++) {
        const text = `${operation}-${operations++}`;
        const response = operation === "action"
          ? await current.send(`/api/tabs/${tab.id}/actions`, "POST", JSON.stringify({ action: "echo", input: { text } }))
          : await current.send(`/api/windows/${window.id}`, "PATCH", JSON.stringify({ name: text }));
        expect(response.status, response.body).toBe(200);
        await current.retired();
      }
      expect(current.ordinary!.created).toHaveLength(1);
      expect(current.metrics).toEqual({ publicRequests: operations + 1, preparedResponses: operations + 1, acknowledgedResponses: operations + 1 });
      expect(current.calls.length).toBeLessThanOrEqual(64);
      expect(Object.values(current.consumers())).toEqual([expect.objectContaining({ components: [`sha256:${"d".repeat(64)}`] })]);
      expect(current.runtime.applicationRequests!.observe()).toEqual([]);
      if (batch === 10) expect(operations).toBe(1100);
    }, 10_000);
  });
});
