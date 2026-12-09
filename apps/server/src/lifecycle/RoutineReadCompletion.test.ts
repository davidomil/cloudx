import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { AsrClient } from "../asrClient.js";
import { loadConfig } from "../config.js";
import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { CodexStateSources } from "../plugins/CodexStateSources.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { PluginSessionMissingError } from "@cloudx/plugin-api";
import { SessionStateStore } from "../workspace/SessionStateStore.js";
import { buildServer, type AppServices } from "../server.js";
import { SessionStore } from "../sessionStore.js";
import { VoiceController } from "../voice/VoiceController.js";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { forwardWebHeaders } from "./WebGeneration.js";
import { assertRoleOwnership } from "../../../../scripts/release/role-launches.mjs";
import { originalLifecycleRole } from "../fixtures/OriginalLifecycleRole.js";
import { listPanes } from "../workspace/WorkspaceLayoutStore.js";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(),
  spawn: () => { throw new Error("Unplanned inert role dispatch."); },
}));
vi.mock("../filesystemIdentity.js", () => ({ filesystemIdentity: async () => ({ filesystemType: "ef53", filesystemId: "f00d1234" }) }));

afterEach(() => vi.restoreAllMocks());

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

async function fixture(ownership = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "routine-read-completion-"));
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const lifecycle = { generation: "1", manifestDigest: "a".repeat(64) };
  const webRef = { operationId: "update", role: "web", allocationId: "original-web" };
  const components = ["lifecycle", "node", "bootstrap"].map((id, index) => ({
    id, digest: digest("cde"[index]!), dependencies: index ? [] : ["node", "bootstrap"], files: [],
  }));
  const active = { operationId: "update", generation: 2, manifestDigest: digest("b"), components: components.map(component => component.digest),
    runtimes: { web: { generation: 2, manifestDigest: digest("b"), launchRef: webRef },
      lifecycle: { generation: 1, manifestDigest: digest("a"), componentDigest: digest("c") } } };
  const manifest = { components, entrypoints: {
    lifecycle: { componentId: "lifecycle", path: "lifecycle.mjs" }, node: { componentId: "node", path: "node" },
    "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" },
  } };
  const state: any = { active, operations: {
    prior: { id: "prior", stage: "committed", attempt: "prior", manifestDigest: digest("a"), manifest },
    update: { id: "update", stage: "committed", attempt: "selected", manifestDigest: digest("b"), manifest },
  }, leases: {}, handoffs: { "original-bootstrap": {
    schema: 1, kind: "original-bootstrap", stage: "ownership-committed", operationId: "update", attempt: "selected",
    ownerHostInstanceId: "host", selected: structuredClone(active),
  } } };
  let serial = Promise.resolve();
  const commits = new EventEmitter();
  const journal = {
    root: "/inert/install",
    read: async () => structuredClone(state),
    readExisting: <T>(read: (value: any) => T) => read(structuredClone(state)),
    withTransaction<T>(change: (value: any) => T) {
      const work = serial.then(() => { const draft = structuredClone(state); const result = change(draft); Object.assign(state, draft); commits.emit("commit"); return result; });
      serial = work.then(() => undefined, () => undefined);
      return work;
    },
  };
  const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ web, lifecycle }), settle: async () => {}, applicationJournal: journal as never,
    assertOwnership: async () => assertRoleOwnership(state, state.operations.update.roleLaunches.lifecycle, "host"),
  });
  const identity = runtime.identity();
  const plugins = new PluginRegistry(), pathPolicy = new PathPolicy([root]);
  const sources = new CodexStateSources(root, { CODEX_HOME: path.join(root, "codex-home") });
  const factory = { spawn: vi.fn(async () => { throw new Error("Unplanned terminal launch."); }),
    attach: vi.fn(async () => { throw new PluginSessionMissingError("The previous terminal process ended."); }) };
  const tabId = "saved_codex-1", target = `/api/tabs/${tabId}/ownership`;
  const otherTabId = "other_codex-2", otherTarget = `/api/tabs/${otherTabId}/ownership`;
  const saved = new SessionStateStore(root);
  if (ownership) {
    await fs.mkdir(sources.originalHome);
    await sources.bind(tabId, await sources.resolve());
    await sources.bind(otherTabId, await sources.resolve());
    plugins.register(new CodexTerminalPlugin(factory, undefined, root, sources));
    await saved.save({ version: 1, activeTabId: tabId, sessions: [tabId, otherTabId].map(id => ({ tab: {
      id, pluginId: "codex-terminal", title: "Stopped Codex", cwd: root, status: "stopped",
      indicator: { color: "yellow", label: "Stopped", updatedAt: new Date().toISOString() },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    } })) });
  }
  const sessions = new SessionStore(plugins, pathPolicy, new TabContextService(root), undefined, undefined, undefined, undefined, saved);
  const services: AppServices = { plugins, sessions, pathPolicy, codexStateSources: sources,
    voice: new VoiceController(sessions, { plan: vi.fn() }), asr: new AsrClient("http://127.0.0.1:1") };
  const config = loadConfig({ CLOUDX_DATA_DIR: root, CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
    CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "no-assets"),
    CLOUDX_TRUSTED_ORIGINS: "http://localhost:3001,http://localhost" });
  const app = await buildServer(config, services, runtime);
  await app.ready();
  const privateCalls: Array<{ path: string; body: any }> = [];
  const responses = new Map<string, string>();
  let beforeAck: (() => Promise<void>) | undefined;
  vi.spyOn(http, "request").mockImplementation(((options: any, receive: (response: any) => void) => {
    const chunks: Buffer[] = [];
    const upstream = new Writable({
      write(chunk, _encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const body = Buffer.concat(chunks);
        const raw = Array.isArray(options.headers) ? forwardWebHeaders(options.headers, web) : Object.entries(options.headers).flat();
        const headers = Object.fromEntries(Array.from({ length: raw.length / 2 }, (_value, index) => [raw[index * 2], raw[index * 2 + 1]]));
        if (options.socketPath === "/inert/web.sock" && !options.path.startsWith("/api/")) {
          const response = Object.assign(new PassThrough(), { statusCode: 200, rawHeaders: [], complete: true });
          receive(response); response.end("asset"); done(); return;
        }
        if (options.path.includes("/requests/")) privateCalls.push({ path: options.path, body: JSON.parse(body.toString()) });
        void (async () => {
          if (options.path.endsWith("/requests/ack")) await beforeAck?.();
          return app.inject({ method: options.method, url: options.path, headers, ...(body.length ? { payload: body } : {}) });
        })().then(result => {
          responses.set(options.path, result.payload);
          const response = Object.assign(new PassThrough(), { statusCode: result.statusCode, rawHeaders: [], complete: true });
          receive(response); response.end(result.payload);
        }).catch(error => upstream.destroy(error));
        done();
      },
    });
    return upstream;
  }) as typeof http.request);
  const originalOpen = fs.open, originalLstat = fs.lstat, originalRead = fs.readFile, originalReadlink = fs.readlink, originalReaddir = fs.readdir, originalRealpath = fs.realpath;
  vi.spyOn(fs, "open").mockImplementation(((file: any, ...args: any[]) => String(file).startsWith("/inert/artifacts/")
    ? Promise.resolve({ read: async (buffer: Buffer) => Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(buffer), close: async () => {} })
    : Reflect.apply(originalOpen, fs, [file, ...args])) as typeof fs.open);
  vi.spyOn(fs, "lstat").mockImplementation(((file: any, ...args: any[]) => ["/inert/lifecycle.sock", "/inert"].includes(file)
    ? Promise.resolve({ isSocket: () => file.endsWith(".sock"), isDirectory: () => file === "/inert", uid: process.getuid!(), mode: file.endsWith(".sock") ? 0o600 : 0o700, dev: 1, ino: 10 })
    : Reflect.apply(originalLstat, fs, [file, ...args])) as typeof fs.lstat);
  vi.spyOn(fs, "realpath").mockImplementation(((file: any, ...args: any[]) => file === "/inert"
    ? Promise.resolve(file) : Reflect.apply(originalRealpath, fs, [file, ...args])) as typeof fs.realpath);
  vi.spyOn(fs, "readFile").mockImplementation(((file: any, ...args: any[]) => file === `/proc/${process.pid}/net/unix`
    ? Promise.resolve("Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 99 /inert/lifecycle.sock\n")
    : Reflect.apply(originalRead, fs, [file, ...args])) as typeof fs.readFile);
  vi.spyOn(fs, "readdir").mockImplementation(((file: any, ...args: any[]) => file === `/proc/${process.pid}/fd`
    ? Promise.resolve(["999"]) : Reflect.apply(originalReaddir, fs, [file, ...args])) as typeof fs.readdir);
  vi.spyOn(fs, "readlink").mockImplementation(((file: any, ...args: any[]) => file === `/proc/${process.pid}/fd/999`
    ? Promise.resolve("socket:[99]") : Reflect.apply(originalReadlink, fs, [file, ...args])) as typeof fs.readlink);
  const child = Object.assign(new EventEmitter(), { pid: process.pid, connected: true, exitCode: null, signalCode: null,
    send(message: any, done: () => void) {
      done();
      if (message.type === "cloudx-role-admit") void runtime.openAdmission().then(() => child.emit("message", {
        type: "cloudx-role-admitted", allocationDigest: message.allocationDigest, instanceId: identity.instanceId,
      }));
      else queueMicrotask(() => child.emit("message", { type: "cloudx-role-ready", allocationDigest: message.allocation.allocationDigest,
        endpoint: message.allocation.endpoint, instanceId: identity.instanceId, pid: process.pid, processIdentity: `${identity.bootId}:${identity.processStarted}` }));
    },
  });
  const { launches, StableIngress } = await originalLifecycleRole({ journal: journal as never, store: { componentPath: (value: string) => `/inert/artifacts/${value.slice(7)}`, has: async () => true } as never,
    hostInstanceId: "host", child, identity, configurations: { lifecycle: { endpoint: "/inert/lifecycle.sock", env: {} } } });
  const passive = await launches.launch("update", "lifecycle");
  const observed = await launches.admit(passive.launchRef);
  const server = Object.assign(new EventEmitter(), { listening: false,
    listen(_port: number, _host: string, done: () => void) { this.listening = true; done(); },
    address: () => ({ address: "127.0.0.1", family: "IPv4", port: 3001 }),
    close(done: () => void) { this.listening = false; done(); },
  });
  vi.spyOn(http, "createServer").mockReturnValue(server as never);
  const ingress = new StableIngress({ journal: journal as never, hostInstanceId: "host", host: "127.0.0.1", port: 3001,
    trustedOrigins: ["http://localhost:3001"], launches });
  await ingress.listen();
  await ingress.select(state.active, { launchRef: webRef, endpoint: "/inert/web.sock", generation: 2, manifestDigest: digest("b") } as never, observed);
  async function read(target: string, method = "GET") {
    const request = Object.assign(new PassThrough(), { method, url: target, complete: true, rawHeaders: ["Host", "localhost:3001"] });
    const reply = Object.assign(new PassThrough(), { statusCode: 0, headersSent: false,
      writeHead(status: number) { this.statusCode = status; this.headersSent = true; },
    });
    reply.resume();
    const finished = once(reply, "finish");
    await ingress.handle(request as never, reply as never);
    request.end();
    await finished;
    return reply.statusCode;
  }
  function waitForIdle(): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        commits.off("commit", check);
        if (error) reject(error); else resolve();
      };
      const check = () => { if (state.handoffs["original-ingress-allocations"].count === 0) finish(); };
      const timer = setTimeout(() => finish(new Error(`Original read retirement did not join: ${JSON.stringify(runtime.applicationRequests!.observe().slice(0, 4))}`)), 5000);
      commits.on("commit", check);
      check();
    });
  }
  return { app, runtime, services, state, journal, ingress, privateCalls, child, read, waitForIdle, sources, factory, tabId, target, otherTabId, otherTarget, responses,
    holdAck() {
      let release!: () => void, started!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const pending = new Promise<void>(resolve => { started = resolve; });
      beforeAck = () => { started(); return held; };
      return { pending, release };
    },
    async close() { await ingress.close().catch(() => {}); await app.close(); await fs.rm(root, { recursive: true, force: true }); },
  };
}

it("returns ownership polling capacity after more than 1024 actual route reads and still serves health and assets", async () => {
  const context = await fixture(true);
  const bindingPath = path.join(context.sources.viewPath(context.tabId), ".cloudx-source.json");
  const before = await fs.readFile(bindingPath, "utf8");
  try {
    expect(context.services.sessions.getTab(context.tabId).recovery?.state).toBe("missing");
    context.factory.attach.mockClear();
    const statuses = new Map<number, number>();
    for (let index = 0; index < 1025; index++) {
      const status = await context.read(context.target);
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect.soft(Object.fromEntries(statuses), context.responses.get(context.target)).toEqual({ 200: 1025 });
    expect.soft(await context.read("/api/health")).toBe(200);
    expect.soft(await context.read("/assets/app.js")).toBe(200);
    expect(context.factory.attach).toHaveBeenCalledTimes(1025);
    await context.waitForIdle();
    expect(context.runtime.applicationRequests!.observe()).toEqual([]);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0);
    expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1026);
    expect(await fs.readFile(bindingPath, "utf8")).toBe(before);
    expect(context.factory.spawn).not.toHaveBeenCalled();
  } finally { await context.close(); }
}, 180000);

it("binds ownership completion to each actual tab path without reconciling its directory", async () => {
  const context = await fixture(true);
  const bindingPath = path.join(context.sources.viewPath(context.otherTabId), ".cloudx-source.json");
  const legacy = JSON.parse(await fs.readFile(bindingPath, "utf8"));
  delete legacy.durable;
  legacy.dev = (BigInt(legacy.dev) + 1n).toString();
  const original = JSON.stringify(legacy);
  await fs.writeFile(bindingPath, original);
  try {
    expect(await context.read(context.target)).toBe(200);
    expect(await context.read(context.otherTarget)).toBe(200);
    await context.waitForIdle();
    expect(JSON.parse(context.responses.get(context.target)!)).toEqual({ status: "not_needed" });
    expect(JSON.parse(context.responses.get(context.otherTarget)!)).toMatchObject({ status: "available" });
    expect(context.privateCalls.filter(call => call.path.endsWith("/ack")).map(call => call.body.binding.target)).toEqual([context.target, context.otherTarget]);
    expect(await fs.readFile(bindingPath, "utf8")).toBe(original);
    expect(context.factory.spawn).not.toHaveBeenCalled();
  } finally { await context.close(); }
});

it("joins the original ownership inspection before offering completion", async () => {
  const context = await fixture(true);
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { started = resolve; });
  context.factory.attach.mockImplementationOnce(async () => {
    started(); await held;
    throw new PluginSessionMissingError("The previous terminal process ended.");
  });
  const reading = context.read(context.target);
  try {
    await pending;
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ local: "pending" }]);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.privateCalls).toEqual([]);
    release();
    expect(await reading).toBe(200);
    await context.waitForIdle();
    expect(context.privateCalls.at(-1)!.body).toMatchObject({ producer: "routine-read", binding: { target: context.target }, consumers: [] });
    expect(JSON.parse(context.responses.get(context.target)!)).toEqual({ status: "not_needed" });
  } finally { release(); await reading; await context.close(); }
});

it.each(["HEAD", "query", "encoded"])("does not certify an ownership %s invocation", async variation => {
  const context = await fixture(true);
  try {
    const target = variation === "query" ? `${context.target}?refresh=1`
      : variation === "encoded" ? context.target.replace(context.tabId, "%73aved_codex-1") : context.target;
    expect(await context.read(target, variation === "HEAD" ? "HEAD" : "GET")).toBe(200);
    expect(await context.read("/api/health")).toBe(200);
    await vi.waitFor(() => expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1));
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ application: "retained" }]);
    await expect(context.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { await context.close(); }
});

it("joins an unknown ownership child without clearing its allocation", async () => {
  const context = await fixture(true);
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { started = resolve; });
  context.factory.attach.mockImplementationOnce(async () => {
    void ApplicationRequests.observePromise(held);
    started();
    throw new PluginSessionMissingError("The previous terminal process ended.");
  });
  const reading = context.read(context.target);
  try {
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ local: "pending" }]);
    expect(context.privateCalls.some(call => call.path.endsWith("/ack"))).toBe(false);
    release();
    expect(await reading).toBe(200);
    expect(await context.read("/api/health")).toBe(200);
    await vi.waitFor(() => expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1));
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ local: "joined", application: "retained" }]);
  } finally { release(); await reading; await context.close(); }
});

it.each(["unknown-work", "unknown-promise", "foreign-domain", "retained"])("keeps ownership %s and unrelated roots protected", async effect => {
  const context = await fixture(true);
  const unknown = { kind: "unconverted", components: [digest("f")], consumer: { allocationId: "unknown-original" } };
  context.state.leases["unknown-original"] = structuredClone(unknown);
  context.factory.attach.mockImplementationOnce(async () => {
    if (effect === "unknown-work") await ApplicationRequests.track(async () => {});
    if (effect === "unknown-promise") await ApplicationRequests.observePromise(Promise.resolve());
    if (effect === "foreign-domain") await new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId: "foreign", generation: "1" }).run(async () => {});
    if (effect === "retained") ApplicationRequests.retain("upstream");
    throw new PluginSessionMissingError("The previous terminal process ended.");
  });
  try {
    expect(await context.read(context.target)).toBe(200);
    expect(await context.read("/api/health")).toBe(200);
    await vi.waitFor(() => expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1));
    expect(context.state.leases["unknown-original"]).toEqual(unknown);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ application: "retained" }]);
    await expect(context.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { await context.close(); }
});

it("refuses ownership ACK after the original SessionStore method changes", async () => {
  const context = await fixture(true), ack = context.holdAck();
  try {
    expect(await context.read(context.target)).toBe(200);
    await ack.pending;
    vi.spyOn(context.services.sessions, "tabOwnershipAvailability").mockResolvedValue({ status: "not_needed" });
    ack.release();
    await expect(context.ingress.close()).rejects.toThrow(/incomplete|refused/);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toHaveLength(1);
  } finally { ack.release(); await context.close(); }
});

it("rejects ownership work inherited from an expired read scope", async () => {
  const context = await fixture(true);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let late!: Promise<unknown>;
  context.factory.attach.mockImplementationOnce(async () => {
    late = held.then(() => context.services.sessions.tabOwnershipAvailability(context.tabId));
    void late.catch(() => {});
    throw new PluginSessionMissingError("The previous terminal process ended.");
  });
  try {
    expect(await context.read(context.target)).toBe(200);
    await context.waitForIdle();
    const inspected = context.factory.attach.mock.calls.length;
    release();
    await expect(late).rejects.toThrow(/original.*(producer|scope|expired)|context expired/i);
    expect(context.factory.attach).toHaveBeenCalledTimes(inspected);
    expect(context.runtime.applicationRequests!.observe()).toEqual([]);
  } finally { release(); await late?.catch(() => {}); await context.close(); }
});

it("returns routine read capacity after 1024 real handler completions and still serves assets", async () => {
  const context = await fixture();
  try {
    const routes = ["/api/health", "/api/config", "/api/workspace"];
    for (let index = 0; index < 1024; index++) {
      expect(await context.read(routes[index % routes.length]!)).toBe(200);
      await new Promise(resolve => setImmediate(resolve));
    }
    expect.soft(await context.read("/api/health")).toBe(200);
    expect.soft(await context.read("/assets/app.js")).toBe(200);
    await context.waitForIdle();
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0);
    expect(context.runtime.applicationRequests!.observe()).toEqual([]);
    expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1025);
    expect(Object.keys(context.state.leases)).toHaveLength(1);
    await expect(context.ingress.close()).resolves.toBeUndefined();
  } finally { await context.close(); }
}, 60000);

it("keeps an unconverted GET protected after the transport completes", async () => {
  const context = await fixture();
  try {
    expect(await context.read("/api/runtime")).toBe(200);
    expect(await context.read("/api/health")).toBe(200);
    await vi.waitFor(() => expect(context.privateCalls.filter(call => call.path.endsWith("/ack"))).toHaveLength(1));
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ local: "joined", application: "retained" }]);
    await expect(context.ingress.close()).rejects.toThrow(/unsettled/);
  } finally { await context.close(); }
});

it("keeps the read allocation and budget until its original checkpoint is acknowledged", async () => {
  const context = await fixture(), ack = context.holdAck();
  try {
    expect(await context.read("/api/config")).toBe(200);
    await ack.pending;
    const application = Object.values(context.state.leases).find((lease: any) => lease.kind === "ingress") as any;
    expect(application).toMatchObject({ transport: "complete", applicationCompletion: { producer: "routine-read" } });
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toHaveLength(1);
    ack.release();
    await vi.waitFor(() => expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0));
    expect(context.runtime.applicationRequests!.observe()).toEqual([]);
  } finally { ack.release(); await context.close(); }
});

it("joins the real workspace reconciliation write before completing the read", async () => {
  const context = await fixture();
  const workspace = context.services.workspace!;
  listPanes(workspace.getActiveWindow().layout.root)[0]!.tabIds = ["stale-tab"];
  const rename = fs.rename;
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
    if (target === workspace.workspacePath) { started(); await held; }
    return rename(source, target);
  });
  let reading: Promise<number> | undefined;
  try {
    reading = context.read("/api/workspace");
    await pending;
    expect(context.runtime.applicationRequests!.observe()).toMatchObject([{ local: "pending" }]);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.privateCalls).toEqual([]);
    release();
    expect(await reading).toBe(200);
    await vi.waitFor(() => expect(context.state.handoffs["original-ingress-allocations"].count).toBe(0));
    const persisted = JSON.parse(await fs.readFile(workspace.workspacePath, "utf8"));
    expect(listPanes(persisted.windows[0].layout.root)[0]!.tabIds).toEqual([]);
    expect(context.privateCalls.at(-1)!.body.producer).toBe("routine-read");
  } finally { release(); await reading; await context.close(); }
});

it.each(["EIO", "ENOSPC"])("retains failed workspace reconciliation (%s), including retained notification producers", async code => {
  const context = await fixture();
  const workspace = context.services.workspace!;
  listPanes(workspace.getActiveWindow().layout.root)[0]!.tabIds = ["stale-tab"];
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
    if (target === workspace.workspacePath) throw Object.assign(new Error("Workspace write failed."), { code });
    return rename(source, target);
  });
  try {
    expect(await context.read("/api/workspace")).toBe(code === "ENOSPC" ? 200 : 500);
    await new Promise(resolve => setImmediate(resolve));
    await expect(context.ingress.close()).rejects.toThrow(/unsettled/);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.privateCalls.some(call => call.path.endsWith("/ack"))).toBe(false);
    if (code === "ENOSPC") expect(context.runtime.applicationRequests!.observe()[0]!.retained).toContain("browser");
  } finally { await context.close(); }
});

it("refuses ACK after the original workspace read owner is replaced", async () => {
  const context = await fixture(), ack = context.holdAck();
  try {
    expect(await context.read("/api/workspace")).toBe(200);
    await ack.pending;
    const workspace = context.services.workspace!;
    vi.spyOn(workspace, "state").mockResolvedValue({} as never);
    ack.release();
    await expect(context.ingress.close()).rejects.toThrow(/incomplete|refused/);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.runtime.applicationRequests!.observe()).toHaveLength(1);
  } finally { ack.release(); await context.close(); }
});

it("does not retire a read when the original lifecycle process is lost", async () => {
  const context = await fixture();
  try {
    context.child.connected = false;
    expect(await context.read("/api/health")).toBe(200);
    await expect(context.ingress.close()).rejects.toThrow(/live|proven/);
    expect(context.state.handoffs["original-ingress-allocations"].count).toBe(1);
    expect(context.privateCalls).toEqual([]);
  } finally { await context.close(); }
});
