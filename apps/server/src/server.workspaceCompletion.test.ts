import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const roleTransport = vi.hoisted(() => ({ child: undefined as any, identity: "" }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: (_command: string, _args: string[], options: any) => {
    if (!roleTransport.child || !options.env?.CLOUDX_ROLE_ALLOCATION_ID) throw new Error("Unplanned inert role dispatch.");
    const child = roleTransport.child; roleTransport.child = undefined;
    queueMicrotask(() => child.emit("spawn")); return child;
  },
}));
const transport = vi.hoisted(() => ({
  received: new Map<string, { request: FastifyRequest; reply: FastifyReply }>(),
  beforeAdmission: undefined as undefined | ((request: FastifyRequest, reply: FastifyReply) => void),
}));
vi.mock("fastify", async original => {
  const module = await original<typeof import("fastify")>();
  return { ...module, default: (...args: Parameters<typeof module.default>) => {
    const app = module.default(...args);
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
import { assertRoleOwnership, OriginalRoleLaunches } from "../../../scripts/release/role-launches.mjs";
import { ArtifactStore } from "../../../scripts/release/artifact-store.mjs";
import { StableIngress } from "../../../scripts/release/stable-ingress.mjs";
import { lockActor } from "../../../scripts/release/fixtures/installation-lock-source.mjs";
import { forwardWebHeaders } from "./lifecycle/WebGeneration.js";
import { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import { JsonStateFile } from "./jsonStateFile.js";
import { PathPolicy } from "./pathPolicy.js";

const web = { generation: "2", manifestDigest: "b".repeat(64) };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
beforeEach(() => {
  transport.received.clear(); transport.beforeAdmission = undefined;
  const read = fs.readFileSync, link = fs.readlinkSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return `1 (inert application) ${Array(20).fill("1").join(" ")}`;
    if (file === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof read);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    file === "/proc/self/ns/pid" ? "pid:[304]" : Reflect.apply(link, fs, [file, ...args])) as typeof link);
});
afterEach(() => vi.restoreAllMocks());

async function fixture(memoryJournal = false) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "workspace-completion-"));
  const source = lockActor();
  const { ReleaseJournal } = await source.source("journal.mjs");
  const journal = memoryJournal ? new class {
    readonly root = root;
    private state = { schema: 1, revision: 0, active: null, operations: {}, leases: {}, domains: {}, bindings: {},
      providerDefaults: {}, coexistenceApprovals: {}, pendingRebinds: {}, handoffs: {}, consumedSettlements: {} };
    readExisting<T>(read: (state: any) => T): T { return read(this.state); }
    async read() { return structuredClone(this.state); }
    async withTransaction<T>(reduce: (state: any) => T): Promise<T> {
      const state = structuredClone(this.state), value = reduce(state); this.state = state; return value;
    }
  }() : new ReleaseJournal(path.join(root, "journal"));
  const lifecycle = { generation: "1", manifestDigest: "a".repeat(64) };
  const webRef = { operationId: "update", role: "web", allocationId: "original-web" };
  let originalAllocation: any;
  const active = { operationId: "update", generation: 3, manifestDigest: `sha256:${"c".repeat(64)}`,
    components: [`sha256:${"d".repeat(64)}`], runtimes: { web: { launchRef: webRef }, lifecycle: {
      generation: 1, manifestDigest: `sha256:${lifecycle.manifestDigest}`, componentDigest: `sha256:${"e".repeat(64)}` } } };
  const store = new ArtifactStore({ root: path.join(root, "artifacts") });
  const components = [];
  for (const [index, id] of ["lifecycle", "node", "bootstrap"].entries()) {
    const bytes = id === "node" ? Buffer.from([0x7f, 0x45, 0x4c, 0x46]) : Buffer.from(`inert ${id} source fixture`);
    const file = { path: id === "lifecycle" ? "lifecycle.js" : id === "node" ? "node" : "bootstrap.mjs",
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length, mode: 0o600 };
    const component = { id, digest: `sha256:${["e", "f", "9"][index]!.repeat(64)}`,
      dependencies: id === "lifecycle" ? ["node", "bootstrap"] : [], files: [file] };
    const directory = store.componentPath(component.digest);
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(directory, file.path), bytes, { mode: file.mode });
    await fsp.writeFile(path.join(directory, ".receipt.json"), JSON.stringify(component));
    components.push(component);
  }
  await journal.withTransaction((state: any) => {
    state.operations.origin = { id: "origin", stage: "active", manifestDigest: `sha256:${lifecycle.manifestDigest}`,
      manifest: { components, entrypoints: { lifecycle: { componentId: "lifecycle", path: "lifecycle.js" },
        node: { componentId: "node", path: "node" }, "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" } } } };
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
  const hooks = new HookRegistry();
  const services = {
    plugins: { list: () => [], values: () => [] },
    sessions: { listTabs: () => [], getActiveTabId: () => undefined, setLifecycleAdmission: () => {} },
    pathPolicy: policy, workspace, workspaceCommands: { setLifecycleAdmission: () => {} },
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
  const launches = new OriginalRoleLaunches({ journal, store, hostInstanceId: "host",
    parent: new EventEmitter() as any, configurations: { lifecycle: { endpoint: "/inert/lifecycle.sock", env: {} } } });
  const ingress = new StableIngress({ journal, launches, hostInstanceId: "host", host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost:3001"] });
  await ingress.listen();
  let endpointInode = 10;
  const identity = runtime.identity(); roleTransport.identity = `${identity.bootId}:${identity.processStarted}`;
  const child = Object.assign(new EventEmitter(), { pid: process.pid, connected: true, exitCode: null, signalCode: null,
    send: (message: any, done: (error?: Error) => void) => {
      if (message.type === "cloudx-role-start") {
        originalAllocation = message.allocation;
        done(); queueMicrotask(() => child.emit("message", { type: "cloudx-role-ready", allocationDigest: message.allocation.allocationDigest,
          endpoint: message.allocation.endpoint, instanceId: identity.instanceId, pid: process.pid, processIdentity: roleTransport.identity }));
      } else if (message.type === "cloudx-role-admit") {
        void runtime.openAdmission().then(() => { done(); child.emit("message", { type: "cloudx-role-admitted",
          allocationDigest: message.allocationDigest, instanceId: identity.instanceId }); }, done);
      } else throw new Error("Unplanned inert role command.");
    } });
  roleTransport.child = child;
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
        if (options.path !== "/internal/lifecycle") calls.push(call);
        const dispatch = (async () => {
          if (isControl) await intercept?.(options.path, call.body);
          const substitute = isControl ? substituteControl?.(options.path, call.body) : undefined;
          const result = substitute ? { statusCode: 200, json: () => substitute, rawPayload: Buffer.from(JSON.stringify(substitute)) } : await app.inject({ method: options.method, url: options.path, headers,
            ...(bytes.length ? { payload: isControl ? JSON.stringify(call.body) : bytes } : {}) });
          Object.assign(call, { status: result.statusCode, result: isControl ? result.json() : undefined });
          if (isControl) await afterControl?.(options.path, result.json());
          const response = Object.assign(new PassThrough(), { statusCode: result.statusCode, rawHeaders: [], complete: true });
          response.once("end", () => Object.assign(call, { responseEnded: true }));
          receive(response); response.end(result.rawPayload);
        })().catch(error => { upload.destroy(error); });
        dispatches.add(dispatch);
        void dispatch.then(() => dispatches.delete(dispatch));
        done();
      },
    });
    return upload;
  }) as typeof http.request);
  const passive = await launches.launch("update", "lifecycle");
  const observation = await launches.admit(passive.launchRef);
  const current = journal.readExisting((value: any) => structuredClone(value.active));
  await ingress.select(current, { launchRef: webRef, endpoint: "/inert/web.sock", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}` } as any, observation);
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
  const state = () => journal.readExisting((value: any) => {
    const snapshot = JSON.parse(JSON.stringify(value));
    snapshot.leases = Object.fromEntries(Object.entries(snapshot.leases).filter(([, lease]: any) => lease.kind === "ingress"));
    return snapshot;
  });
  const retired = async () => vi.waitFor(() => {
    expect(Object.keys(state().leases), JSON.stringify({ calls, observed: runtime.applicationRequests!.observe() })).toHaveLength(0);
    expect(state().handoffs["original-ingress-allocations"].count).toBe(0);
    expect(runtime.applicationRequests!.observe()).toEqual([]);
  }, { interval: 1, timeout: 5000 });
  const completionProcessed = async () => {
    await vi.waitFor(() => expect(calls.some(call => call.path.endsWith("/prepare") && call.responseEnded)).toBe(true));
    // Observation I/O is inert and immediately resolved; drain its HTTP dispatches too.
    do {
      await Promise.all([...dispatches]);
      await new Promise<void>(resolve => setImmediate(resolve));
    } while (dispatches.size);
  };
  return { root, journal, app, runtime, workspace, ingress, calls, state, send, retired, completionProcessed,
    rebindEndpoint: () => { endpointInode++; },
    intercept: (action: typeof intercept) => { intercept = action; },
    afterControl: (action: typeof afterControl) => { afterControl = action; },
    substituteControl: (action: typeof substituteControl) => { substituteControl = action; },
    close: async () => { await ingress.close().catch(() => {}); await app.close(); await fsp.rm(root, { recursive: true }); } };
}

it("retires a genuine real-route workspace write only after its nonempty producer and original ingress checkpoints", async () => {
  const f = await fixture(), gate = deferred();
  const write = JsonStateFile.prototype.write;
  const started = deferred();
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(value) {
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
  const f = await fixture();
  try {
    expect((await f.send("/api/workspace", "GET")).status).toBe(200);
    await expect(f.ingress.close()).rejects.toThrow(/unsettled/);
    const binding = Object.values(f.state().leases)[0]!.consumer.application;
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
  const selected = f.state().operations.update.ingressSelection;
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
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(value) {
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
    expect(f.state().active.generation).toBe(3);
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
  const writes = vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(value) {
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
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(value) {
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
  try {
    expect((await f.send("/api/workspace", "GET")).status).toBe(200);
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
