import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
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
import { buildServer, type AppServices } from "../server.js";
import { SessionStore } from "../sessionStore.js";
import { VoiceController } from "../voice/VoiceController.js";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";
import { forwardWebHeaders } from "./WebGeneration.js";
import { OriginalRoleLaunches, assertRoleOwnership } from "../../../../scripts/release/role-launches.mjs";
import { StableIngress } from "../../../../scripts/release/stable-ingress.mjs";
import { listPanes } from "../workspace/WorkspaceLayoutStore.js";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;

async function fixture() {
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
  const sessions = new SessionStore(plugins, pathPolicy, new TabContextService(root));
  const services: AppServices = { plugins, sessions, pathPolicy, voice: new VoiceController(sessions, { plan: vi.fn() }), asr: new AsrClient("http://127.0.0.1:1") };
  const config = loadConfig({ CLOUDX_DATA_DIR: root, CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
    CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "no-assets"),
    CLOUDX_TRUSTED_ORIGINS: "http://localhost:3001,http://localhost" });
  const app = await buildServer(config, services, runtime);
  await app.ready();
  const privateCalls: Array<{ path: string; body: any }> = [];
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
  vi.mocked(spawn).mockImplementationOnce(() => { queueMicrotask(() => child.emit("spawn")); return child as never; });
  const launches = new OriginalRoleLaunches({ journal: journal as never, store: { componentPath: (value: string) => `/inert/artifacts/${value.slice(7)}`, has: async () => true } as never,
    hostInstanceId: "host", configurations: { lifecycle: { endpoint: "/inert/lifecycle.sock", env: {} } } });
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
  async function read(target: string) {
    const request = Object.assign(new PassThrough(), { method: "GET", url: target, complete: true, rawHeaders: ["Host", "localhost:3001"] });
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
  return { app, runtime, services, state, journal, ingress, privateCalls, child, read, waitForIdle,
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
