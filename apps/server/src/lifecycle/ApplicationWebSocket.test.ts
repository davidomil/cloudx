import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { expect, it, vi } from "vitest";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
function fixture() {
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
      web: { launchRef: binding.launchRef, generation: 2, manifestDigest: binding.webManifestDigest } } } },
  };
  const requests = new ApplicationRequests({ readExisting: <T>(read: (value: typeof state) => T): T => read(structuredClone(state)) } as any);
  const request = Object.assign(new EventEmitter(), { method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), "Upgrade", "websocket"] }) as IncomingMessage;
  requests.accept(request, web);
  const socket = new EventEmitter();
  return { requests, request, socket, owner: new ApplicationWebSocket(requests, request, socket), state, binding };
}

it("joins a real asynchronous registration and its late disposer after setup closes", async () => {
  const f = fixture(), wait = deferred(), started = deferred(), disposed = vi.fn();
  const setup = f.owner.setup(async () => { started.resolve(); await wait.promise; return disposed; });
  await started.promise;
  let complete = false;
  const closing = f.owner.close().then(() => { complete = true; });
  expect(() => f.owner.assertReceiving()).toThrow(/closed/);
  await Promise.resolve(); expect(complete).toBe(false);
  wait.resolve(); await setup; await closing;
  expect(disposed).toHaveBeenCalledOnce();
  expect(f.requests.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
  expect(f.state.leases[`ingress:${f.binding.requestId}`]).toBeDefined();
});

it.each([undefined, false, 0])("preserves the first raw setup failure %s through failed cleanup", async reason => {
  const f = fixture(), wait = deferred();
  const disposed = vi.fn(() => { throw new Error("later cleanup"); });
  f.owner.subscribe(() => disposed);
  const setup = f.owner.setup(async () => { await wait.promise; throw reason; });
  await Promise.resolve(); wait.resolve();
  await expect(setup).rejects.toBe(reason);
  await expect(f.owner.close()).rejects.toBe(reason);
  expect(disposed).toHaveBeenCalledOnce();
});

it("joins original pending send work after close without accepting another send", async () => {
  const f = fixture(), sent = deferred(), started = deferred(), effect = vi.fn();
  const sending = f.owner.run(async () => { started.resolve(); await sent.promise; effect(); });
  await started.promise;
  const closing = f.owner.close();
  await expect(f.owner.run(async () => { throw new Error("must not run"); })).rejects.toThrow(/closed/);
  expect(f.requests.observe()[0].local).toBe("pending");
  sent.resolve(); await sending; await closing;
  expect(effect).toHaveBeenCalledOnce();
  expect(f.requests.observe()[0].application).toBe("retained");
});

it("orders controls and reserves their finite capacity before their effects", async () => {
  const f = fixture(), wait = deferred(), started = deferred(), effects: number[] = [];
  const first = f.owner.enqueue(async () => { effects.push(1); started.resolve(); await wait.promise; }, 1);
  await started.promise;
  const second = f.owner.enqueue(async () => { effects.push(2); }, 1);
  expect(effects).toEqual([1]);
  wait.resolve(); await Promise.all([first, second]);
  expect(effects).toEqual([1, 2]);
  const held = deferred(), running = deferred();
  const full = f.owner.enqueue(async () => { running.resolve(); await held.promise; }, 1024 * 1024);
  await running.promise;
  await expect(f.owner.enqueue(async () => { effects.push(3); }, 1)).rejects.toThrow(/budget/);
  held.resolve(); await full;
  expect(effects).toEqual([1, 2]);
  await expect(f.owner.close()).rejects.toThrow(/budget/);
});

it.each([undefined, false, 0])("refuses new standalone effects after its first raw failure %s", async reason => {
  const effect = vi.fn(), owner = new ApplicationWebSocket(undefined, {} as IncomingMessage, new EventEmitter());
  owner.fail(reason);
  await expect(owner.run(async () => { effect(); })).rejects.toBe(reason);
  expect(() => owner.subscribe(() => { effect(); return () => {}; })).toThrow();
  expect(effect).not.toHaveBeenCalled();
  await expect(owner.close()).rejects.toBe(reason);
});

it.each([undefined, false, 0, new Error("original producer failed")])("retains original request custody after a generic producer rejects with %s", async reason => {
  const original = fixture(), effect = vi.fn();
  const lease = structuredClone(original.state.leases[`ingress:${original.binding.requestId}`]);
  await expect(original.owner.run(async () => { throw reason; })).rejects.toBe(reason);
  await expect(original.owner.run(async () => { effect(); })).rejects.toBe(reason);
  await expect(original.owner.enqueue(async () => { effect(); }, 0)).rejects.toBe(reason);
  expect(effect).not.toHaveBeenCalled();
  await expect(original.owner.close()).rejects.toBe(reason);
  await expect(original.requests.finish(original.request)).rejects.toBe(reason);
  expect(original.requests.observe()[0]).toMatchObject({ local: "unknown", application: "retained", retained: ["browser", "websocket"] });
  expect(original.state.leases[`ingress:${original.binding.requestId}`]).toEqual(lease);
});

it("refuses queued controls after failure and still joins an independent original producer", async () => {
  const original = fixture(), producerStarted = deferred(), producerFinished = deferred();
  const controlStarted = deferred(), controlFinished = deferred(), laterControl = vi.fn();
  const reason = new Error("original control failed");
  const producer = original.owner.run(async () => { producerStarted.resolve(); await producerFinished.promise; });
  await producerStarted.promise;
  const first = original.owner.enqueue(async () => { controlStarted.resolve(); await controlFinished.promise; throw reason; }, 1);
  await controlStarted.promise;
  const second = original.owner.enqueue(async () => { laterControl(); }, 1);
  const controls = Promise.allSettled([first, second]);
  controlFinished.resolve();
  expect(await controls).toEqual([{ status: "rejected", reason }, { status: "rejected", reason }]);
  let closed = false;
  const closing = original.owner.close().catch(error => { closed = true; throw error; });
  const completion = expect(closing).rejects.toBe(reason);
  await Promise.resolve();
  expect(closed).toBe(false);
  expect(laterControl).not.toHaveBeenCalled();
  expect(original.requests.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
  producerFinished.resolve();
  await producer;
  await completion;
  expect(original.state.leases[`ingress:${original.binding.requestId}`]).toBeDefined();
});

it.each([undefined, false, 0])("keeps an original cancellation %s when a later socket producer is refused", async reason => {
  const original = fixture(), effect = vi.fn();
  original.requests.cancel(original.request, reason);
  await expect(original.owner.run(async () => { effect(); })).rejects.toThrow(/context expired/);
  expect(effect).not.toHaveBeenCalled();
  await expect(original.owner.close()).rejects.toBe(reason);
  expect(original.requests.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
  expect(original.state.leases[`ingress:${original.binding.requestId}`]).toBeDefined();
});

it("keeps failed subscription cleanup unknown without releasing original attachment custody", async () => {
  const original = fixture(), reason = new Error("subscription cleanup failed");
  const dispose = vi.fn(async () => { throw reason; });
  original.owner.subscribe(() => dispose);
  const closing = original.owner.close();
  expect(original.owner.close()).toBe(closing);
  await expect(closing).rejects.toBe(reason);
  expect(dispose).toHaveBeenCalledOnce();
  expect(original.requests.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
  expect(original.state.leases[`ingress:${original.binding.requestId}`]).toBeDefined();
});

it("retains a nested domain failure even when its snapshot callback observes the rejection", async () => {
  const original = fixture(), reason = new Error("workspace producer failed"), effect = vi.fn();
  const workspace = new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId: "original-owner", generation: "2" });
  await original.owner.run(async () => {
    await expect(workspace.run(async () => { throw reason; })).rejects.toBe(reason);
  });
  await expect(original.owner.run(async () => { effect(); })).rejects.toThrow(/context expired/);
  expect(effect).not.toHaveBeenCalled();
  await expect(original.owner.close()).rejects.toBe(reason);
  expect(original.requests.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
  expect(original.state.leases[`ingress:${original.binding.requestId}`]).toBeDefined();
});
