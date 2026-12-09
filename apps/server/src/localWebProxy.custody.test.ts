import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { expect, it, vi } from "vitest";
const transport = vi.hoisted(() => ({ upstream: [] as any[] }));
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return { default: class extends EventEmitter {
  static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
  readyState = 0; bufferedAmount = 0;
  sends: Array<{ data: unknown; done: (error?: Error) => void }> = [];
  constructor() { super(); transport.upstream.push(this); }
  send(data: unknown, _options: unknown, done: (error?: Error) => void) { this.sends.push({ data, done }); }
  close() { this.readyState = 3; this.emit("close", 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
} };
});
import { LocalWebProxy } from "./localWebProxy.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import { ApplicationWebSocket } from "./lifecycle/ApplicationWebSocket.js";

function fixture() {
  transport.upstream.length = 0;
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host",
    operationId: "update", generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2,
    webManifestDigest: `sha256:${web.manifestDigest}`, launchRef: { operationId: "update", role: "web", allocationId: "web" },
    method: "GET", target: "/api/local-web/tab/proxy-ws/", kind: "websocket" };
  const state = { leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", consumer: { ...binding, application: binding } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId,
      web: { launchRef: binding.launchRef, generation: 2, manifestDigest: binding.webManifestDigest } } } } };
  const requests = new ApplicationRequests({ readExisting: <T>(read: (value: typeof state) => T): T => read(structuredClone(state)) } as any);
  const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), "Upgrade", "websocket"] }) as IncomingMessage;
  requests.accept(request, web);
  const client = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0,
    pause: vi.fn(), resume: vi.fn(), send: vi.fn((_data: unknown, _options: unknown, done: () => void) => done()),
    close() { client.readyState = 3; client.emit("close", 1000, Buffer.alloc(0)); }, terminate() { this.close(); } });
  const owner = new ApplicationWebSocket(requests, request, client);
  const session = { tab: { pluginId: "local-web" }, snapshot: () => ({ state: { url: "http://127.0.0.1:9/" } }) };
  const proxy = new LocalWebProxy({ getSession: () => session, prepareApplicationSession: async () => session } as any);
  return { requests, owner, proxy, client };
}

it("does not create an upstream after the actual original socket closes during setup", async () => {
  const f = fixture();
  f.proxy.handleWebSocket("tab", "", "", undefined, f.client as any, f.owner);
  f.client.close();
  await f.owner.close();
  expect(transport.upstream).toHaveLength(0);
});

it("keeps an original forwarded send joined after peer close until its callback returns", async () => {
  const f = fixture();
  f.proxy.handleWebSocket("tab", "", "", undefined, f.client as any, f.owner);
  await vi.waitFor(() => expect(transport.upstream).toHaveLength(1));
  const upstream = transport.upstream[0]; upstream.readyState = 1; upstream.emit("open");
  f.client.emit("message", Buffer.from("one"), false);
  await vi.waitFor(() => expect(upstream.sends).toHaveLength(1));
  f.client.close();
  let joined = false;
  const closing = f.owner.close().then(() => { joined = true; });
  await Promise.resolve(); expect(joined).toBe(false);
  upstream.sends[0].done(); await closing;
  expect(f.requests.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
});
