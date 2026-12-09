import Fastify from "fastify";
import websocketPlugin from "@fastify/websocket";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LifecycleRuntime, registerLifecycleAdmission } from "./LifecycleRuntime.js";
import { forwardWebHeaders } from "./WebGeneration.js";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import { StableIngress } from "../../../../scripts/release/stable-ingress.mjs";
import { lockActor } from "../../../../scripts/release/fixtures/installation-lock-source.mjs";

beforeEach(() => {
  const read = fs.readFileSync, link = fs.readlinkSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return `1 (inert source) ${Array(20).fill("1").join(" ")}`;
    if (file === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof read);
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    file === "/proc/self/ns/pid" ? "pid:[304]" : Reflect.apply(link, fs, [file, ...args])) as typeof link);
});

it("joins clean upgraded browser disposal through the original in-memory WebSocket transport", async () => {
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = {
    requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host",
    operationId: "update", generation: 2, manifestDigest: `sha256:${web.manifestDigest}`,
    webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" },
    method: "GET", target: "/ws/workspace", kind: "websocket",
  };
  const state = {
    leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", consumer: { ...binding, application: binding } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId,
      web: { launchRef: binding.launchRef, generation: binding.webGeneration, manifestDigest: binding.webManifestDigest } } } },
  };
  const runtime = new LifecycleRuntime({ ...web, readSelection: () => ({ web, lifecycle: web }), settle: async () => {},
    applicationJournal: { readExisting: (read: (snapshot: typeof state) => unknown) => read(structuredClone(state)) } as any });
  await runtime.openAdmission();
  const app = Fastify(); await app.register(websocketPlugin);
  app.server.prependListener("upgrade", request => {
    // injectWS 11.2 emits a number; real Node HTTP headers and ws 8.23 require strings.
    request.headers["sec-websocket-version"] = "13";
  });
  registerLifecycleAdmission(app, runtime);
  let browser!: ApplicationWebSocket;
  const disposed = vi.fn();
  app.get("/ws/workspace", { websocket: true }, (socket, request) => {
    browser = new ApplicationWebSocket(runtime.applicationRequests!, request.raw, socket);
    browser.subscribe(() => disposed);
  });
  await app.ready();
  const raw = new EventEmitter();
  const encoded = Buffer.from(JSON.stringify(binding)).toString("base64url");
  try {
    const client = await app.injectWS(binding.target, {
      rawHeaders: ["Host", "localhost", "x-cloudx-ingress-request", encoded, "Upgrade", "websocket"],
      headers: { host: "localhost", "x-cloudx-ingress-request": encoded, "x-cloudx-web-generation": web.generation, "x-cloudx-web-manifest": web.manifestDigest },
      once: raw.once.bind(raw) as http.IncomingMessage["once"],
    });
    const closed = new Promise<void>(resolve => client.once("close", () => resolve()));
    expect(runtime.applicationRequests!.observe()[0].local).toBe("pending");
    client.close(); await closed; await browser.close();
    expect(disposed).toHaveBeenCalledOnce();
    expect(runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "joined", application: "retained", retained: ["websocket", "browser"] });
    expect(state.leases[`ingress:${binding.requestId}`]).toBeDefined();
  } finally { await app.close(); }
});
afterEach(() => vi.restoreAllMocks());

it.each([false, true])("joins actual private-handler domain work from the original ingress allocation in owned SQLite (stream=%s)", async streaming => {
  const source = lockActor();
  const { ReleaseJournal } = await source.source("journal.mjs");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "application-journal-"));
  const journal = new ReleaseJournal(root);
  const launchRef = { operationId: "update", role: "web", allocationId: "web-original" };
  const contracts = { lifecycle: 1, broker: 1, state: "fixture-v1" };
  const active = { operationId: "update", generation: 2, manifestDigest: `sha256:${"b".repeat(64)}`, components: [`sha256:${"c".repeat(64)}`, `sha256:${"d".repeat(64)}`],
    contracts, runtimes: { web: { launchRef, generation: 2, manifestDigest: `sha256:${"b".repeat(64)}`, componentDigest: `sha256:${"c".repeat(64)}` } } };
  await journal.withTransaction(state => {
    state.active = active;
    state.operations.update = { id: "update", attempt: "source-fixture", manifestDigest: active.manifestDigest,
      expectedGeneration: 1, previous: null, stage: "committed", diagnostic: null, receipt: null,
      manifest: { schema: 3, release: "fixture", platform: `linux-${process.arch}`, contracts,
        capabilities: { models: [], settings: [] }, checks: [],
        budgets: { fixtureBytes: 0, fixtureInodes: 0, headroomBytes: 0, headroomInodes: 0 },
        components: active.components.map((digest, index) => ({ id: `fixture-${index}`, digest, version: "1",
          size: 0, installedBytes: 0, inodes: 0, source: { format: "tar" as const, url: "https://example.invalid/fixture", provenance: "inert source fixture" }, dependencies: [], files: [] })) } };
  });
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const lifecycle = { generation: "1", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ web, lifecycle }), settle: async () => {}, applicationJournal: journal });
  await runtime.openAdmission();
  const app = Fastify();
  registerLifecycleAdmission(app, runtime);
  let release!: () => void, started = false, streamStarted = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const domain = runtime.domain("workspace");
  app.post("/api/work", async (_request, reply) => {
    const output = new PassThrough();
    output.on("resume", () => { streamStarted = true; });
    if (streaming) void ApplicationRequests.track(async () => {
      await domain.run(async () => { started = true; await gate; });
      await domain.run(async () => { output.end("original progress\n"); });
    });
    else void domain.run(async () => { started = true; await gate; });
    if (streaming) return reply.type("application/x-ndjson").send(output);
    return { received: true };
  });
  await app.ready();
  const server = Object.assign(new EventEmitter(), {
    listening: false,
    listen(_port: number, _host: string, done: () => void) { this.listening = true; done(); },
    address: () => ({ address: "127.0.0.1", family: "IPv4", port: 3001 }),
    close(done: () => void) { this.listening = false; done(); },
  });
  vi.spyOn(http, "createServer").mockReturnValue(server as any);
  const ingress = new StableIngress({ journal, hostInstanceId: "host", host: "127.0.0.1", port: 3001, trustedOrigins: ["http://localhost:3001"] });
  await ingress.listen(); await ingress.select(active as any, { launchRef, endpoint: "/inert/web.sock", generation: 2, manifestDigest: active.manifestDigest } as any);
  let privateResponse: Promise<unknown> | undefined;
  vi.spyOn(http, "request").mockImplementation(((options: any, receive: (response: any) => void) => {
    const chunks: Buffer[] = [];
    return new Writable({
      write(chunk, _encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const raw = forwardWebHeaders(options.headers, web);
        const headers: Record<string, string> = {};
        for (let i = 0; i < raw.length; i += 2) headers[raw[i]!] = raw[i + 1]!;
        privateResponse = app.inject({ method: "POST", url: options.path, headers, payload: Buffer.concat(chunks) }).then(result => {
          const response = Object.assign(new PassThrough(), { statusCode: result.statusCode, rawHeaders: [], complete: true });
          receive(response); response.end(result.payload);
        });
        done();
      },
    });
  }) as typeof http.request);
  const request = Object.assign(new PassThrough(), { method: "POST", url: "/api/work", complete: true, rawHeaders: ["Host", "localhost:3001", "Content-Type", "text/plain", "x-cloudx-ingress-request", "browser-forgery"] });
  const reply = Object.assign(new PassThrough(), { headersSent: false, writeHead(_status: number) { this.headersSent = true; } });
  reply.resume();
  try {
    await ingress.handle(request as any, reply as any); request.end("original upload");
    await vi.waitFor(() => expect(started).toBe(true));
    if (streaming) await vi.waitFor(() => expect(streamStarted).toBe(true));
    expect(reply.writableFinished).toBe(false);
    const before = journal.readExisting(state => ({ lease: Object.values(state.leases)[0], local: runtime.applicationRequests!.observe()[0] }));
    expect(before.local).toMatchObject({ requestId: before.lease.consumer.requestId, local: "pending", application: "retained" });
    release(); await privateResponse;
    await vi.waitFor(() => expect(reply.writableFinished).toBe(true));
    await vi.waitFor(() => expect(journal.readExisting(state => Object.values(state.leases)[0].transport)).toBe("complete"));
    expect(runtime.applicationRequests!.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
    await expect(ingress.close()).rejects.toThrow(/application.*unsettled/i);
    await expect(runtime.fence()).rejects.toThrow(/writer settlement authority/);
    expect(journal.readExisting(state => Object.values(state.leases)[0].components)).toEqual(active.components);
  } finally { release(); await privateResponse; await app.close(); }
});
