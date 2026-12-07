import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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

async function fixture() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "application-corrections-"));
  const ingressInstanceId = randomUUID();
  const selection = { instanceId: ingressInstanceId, hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, web: { generation: 2, manifestDigest: `sha256:${web.manifestDigest}`,
      launchRef: { operationId: "update", role: "web", allocationId: "original-web" } } };
  const state = { leases: {} as Record<string, any>, operations: { update: { ingressSelection: selection } } };
  let selectionRead = async () => ({ web, lifecycle: web });
  const runtime = new LifecycleRuntime({ ...web, readSelection: () => selectionRead(), settle: async () => {},
    applicationJournal: { readExisting: (read: (value: any) => unknown) => read(structuredClone(state)) } as any });
  await runtime.openAdmission();
  const domain = runtime.domain("workspace");
  const workspace = vi.fn(() => domain.run(async () => ({ windows: [] })));
  const hooks = new HookRegistry();
  const hook = vi.fn(async () => ({ completed: true }));
  hooks.register({ id: "fixture.work", name: "Inert work", description: "No external effects", exposures: ["http"], inputSchema: { type: "object" }, execute: hook });
  const services = {
    plugins: { list: () => [], values: () => [] },
    sessions: { listTabs: () => [], getActiveTabId: () => undefined, setLifecycleAdmission: () => {} },
    pathPolicy: new PathPolicy([root]),
    workspace: { state: workspace, setLifecycleAdmission: () => {}, persistenceStatus: () => undefined, onPersistenceStatusChange: () => () => {} },
    workspaceCommands: { setLifecycleAdmission: () => {} },
    hooks, triggers: {}, automation: { beginShutdown: () => {}, dispose: async () => {}, persistenceStatus: () => undefined, onPersistenceStatusChange: () => () => {} },
    config: { getVoiceModel: () => "inert", isAiControlEnabled: () => true }, voice: {}, asr: {},
  } as unknown as AppServices;
  const config = { host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost"], logLevel: "silent", allowedRoots: [root],
    dataDir: path.join(root, "data"), webDistDir: path.join(root, "missing-web"), appServerEnabled: false, automationStartDisabled: true,
    voiceModel: "inert", asrUrl: "http://127.0.0.1:1", asrTimeoutMs: 1000, terminalReplayBytes: 1024, voiceAudioUploadMaxBytes: 1024,
    documentationResponseMaxBytes: 1024, documentationUploadMaxBytes: 1024 } as AppConfig;
  const app = await buildServer(config, services, runtime);
  await app.ready();
  function allocation(target: string, method = "GET") {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId, hostInstanceId: "host", operationId: "update",
      generation: 2, manifestDigest: selection.manifestDigest, webGeneration: 2, webManifestDigest: selection.web.manifestDigest,
      launchRef: selection.web.launchRef, method, target, kind: "http" };
    const lease = { kind: "ingress", components: ["original-root"], consumer: { ...binding, application: binding } };
    state.leases[`ingress:${binding.requestId}`] = lease;
    return { binding, lease, headers: { host: "localhost", "x-cloudx-web-generation": web.generation,
      "x-cloudx-web-manifest": web.manifestDigest, "x-cloudx-ingress-request": Buffer.from(JSON.stringify(binding)).toString("base64url") } };
  }
  return { app, runtime, state, hooks, hook, workspace, allocation,
    pauseSelection: () => {
      const entered = deferred(), resume = deferred();
      selectionRead = async () => { entered.resolve(); await resume.promise; return { web, lifecycle: web }; };
      return { entered: entered.promise, resume: resume.resolve };
    } };
}

it.each([1023, 1024])("terminates the real hook stream and disposes its abort listeners when the producer budget refuses (held=%s)", async slots => {
  const f = await fixture(), gate = deferred();
  const saturated = f.allocation("/api/held");
  const original = { method: "GET", url: saturated.binding.target,
    rawHeaders: Object.entries(saturated.headers).flat() } as any;
  f.runtime.applicationRequests!.accept(original, web);
  const held: Promise<void>[] = [];
  f.runtime.applicationRequests!.enter(original, () => {
    for (let i = 0; i < slots; i++) held.push(ApplicationRequests.track(() => gate.promise));
  });
  const url = "/api/hooks/fixture.work?stream=1", request = f.allocation(url, "POST");
  const escaped = vi.fn(); process.on("unhandledRejection", escaped);
  let body: ReturnType<Awaited<ReturnType<typeof f.app.inject>>["stream"]> | undefined;
  let response: Awaited<ReturnType<typeof f.app.inject>> | undefined;
  const pending = Promise.resolve(f.app.inject({ method: "POST", url, headers: request.headers, payload: { input: {} }, payloadAsStream: true }))
    .then(value => { response = value; });
  void pending.catch(() => {});
  try {
    await vi.waitFor(() => expect(transport.received.has(url)).toBe(true));
    await new Promise(resolve => setImmediate(resolve));
    await vi.waitFor(() => expect(response, "the refused original stream must terminate or return an explicit error").toBeDefined());
    body = response!.stream();
    const events: string[] = [];
    const completed = (async () => { for await (const chunk of body!) events.push(String(chunk)); })();
    await vi.waitFor(() => expect(body!.readableEnded).toBe(true));
    await completed;
    expect(events.join("")).toContain("producer budget");
    expect(f.hook).not.toHaveBeenCalled();
    const received = transport.received.get(url)!;
    expect(received.request.raw.listenerCount("aborted")).toBe(1);
    expect(received.reply.raw.listeners("close").some(listener => listener.name === "abort")).toBe(false);
    await new Promise(resolve => setImmediate(resolve)); expect(escaped).not.toHaveBeenCalled();
    expect(f.runtime.applicationRequests!.observe().find(value => value.requestId === request.binding.requestId))
      .toMatchObject({ local: "unknown", application: "retained" });
    expect(f.state.leases[`ingress:${request.binding.requestId}`]).toEqual(request.lease);
  } finally {
    body?.destroy(); transport.received.get(url)?.reply.raw.destroy();
    await pending.catch(() => {}); gate.resolve(); await Promise.all(held);
    process.off("unhandledRejection", escaped); await f.app.close();
  }
});

it.each(["aborted-entry", "destroyed-entry", "closed-entry", "abort-during-admission", "close-during-admission", "silent-close-during-admission", "abort-then-close"])("refuses new real workspace work after %s", async kind => {
  const f = await fixture(), request = f.allocation("/api/workspace");
  if (kind === "aborted-entry") transport.beforeAdmission = raw => { raw.raw.aborted = true; };
  if (kind === "destroyed-entry") transport.beforeAdmission = raw => { raw.raw.destroyed = true; raw.raw.complete = false; };
  if (kind === "closed-entry") transport.beforeAdmission = (_raw, reply) => { reply.raw.destroyed = true; };
  const selection = f.pauseSelection();
  const pending = Promise.resolve(f.app.inject({ url: request.binding.target, headers: request.headers }));
  try {
    await selection.entered;
    const raw = transport.received.get(request.binding.target)!;
    if (kind === "abort-during-admission" || kind === "abort-then-close") { raw.request.raw.aborted = true; raw.request.raw.emit("aborted"); }
    if (["close-during-admission", "abort-then-close", "silent-close-during-admission"].includes(kind)) {
      raw.reply.raw.destroyed = true;
      if (kind !== "silent-close-during-admission") raw.reply.raw.emit("close");
      expect(raw.reply.raw.writableEnded).toBe(false); expect(raw.reply.sent).toBe(false);
    }
    selection.resume(); await pending.catch(() => {});
    await vi.waitFor(() => expect(f.runtime.applicationRequests!.observe().find(value => value.requestId === request.binding.requestId)).toBeDefined());
    expect(f.workspace).not.toHaveBeenCalled();
    expect(f.runtime.applicationRequests!.observe().find(value => value.requestId === request.binding.requestId))
      .toMatchObject({ local: "unknown", application: "retained" });
    await expect(f.runtime.applicationRequests!.finish(raw.request.raw)).rejects.toThrow(
      kind.startsWith("abort") || kind === "destroyed-entry" ? "request aborted" : "response aborted",
    );
    expect(f.state.leases[`ingress:${request.binding.requestId}`]).toEqual(request.lease);
  } finally { selection.resume(); await pending.catch(() => {}); await f.app.close(); }
});

it("keeps a live original workspace request admitted and joins it locally", async () => {
  const f = await fixture(), request = f.allocation("/api/workspace");
  try {
    const response = await f.app.inject({ url: request.binding.target, headers: request.headers });
    expect(response.statusCode).toBe(200); expect(f.workspace).toHaveBeenCalledOnce();
    expect(f.runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
    expect(f.state.leases[`ingress:${request.binding.requestId}`]).toEqual(request.lease);
  } finally { await f.app.close(); }
});

it.each([undefined, false, 0, new Error("original hook")])("ends a real hook stream with its original failure %s and disposes once", async reason => {
  const f = await fixture(), url = "/api/hooks/fixture.work?stream=1", request = f.allocation(url, "POST");
  f.hook.mockRejectedValueOnce(reason);
  try {
    const response = await f.app.inject({ method: "POST", url, headers: request.headers, payload: { input: {} } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"type":"error"'); expect(f.hook).toHaveBeenCalledOnce();
    const raw = transport.received.get(url)!;
    expect(raw.request.raw.listenerCount("aborted")).toBe(1);
    expect(raw.reply.raw.listeners("close").some(listener => listener.name === "abort")).toBe(false);
    await expect(f.runtime.applicationRequests!.finish(raw.request.raw)).rejects.toBe(reason);
    expect(f.state.leases[`ingress:${request.binding.requestId}`]).toEqual(request.lease);
  } finally { await f.app.close(); }
});
