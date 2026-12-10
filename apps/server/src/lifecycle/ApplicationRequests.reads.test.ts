import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { expect, it, vi } from "vitest";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { readApplicationCompletion } from "../../../../scripts/release/application-request.mjs";

function fixture(target = "/api/health", method = "GET", kind = "http") {
  const web = { generation: "2", manifestDigest: "b".repeat(64) };
  const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host", operationId: "update",
    generation: 2, manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" }, method, target, kind };
  const lease: any = { kind: "ingress", components: [`sha256:${"c".repeat(64)}`, `sha256:${"d".repeat(64)}`], consumer: { ...binding, application: binding } };
  const selection = { ...binding, instanceId: binding.ingressInstanceId,
    web: { generation: 2, manifestDigest: binding.webManifestDigest, launchRef: binding.launchRef } };
  const state = { leases: { [`ingress:${binding.requestId}`]: lease }, operations: { update: { ingressSelection: selection } } };
  const requests = new ApplicationRequests({ readExisting: <T>(read: (value: typeof state) => T) => read(structuredClone(state)) } as never);
  const request = Object.assign(new EventEmitter(), { method, url: target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), ...(kind === "websocket" ? ["Upgrade", "websocket"] : [])] }) as IncomingMessage;
  requests.accept(request, web);
  function enter<T>(operation: () => T): T {
    let value!: T; requests.enter(request, () => { value = operation(); }); return value;
  }
  return { requests, request, binding, lease, state, enter,
    prepare: () => requests.prepareCompletion(binding as never, randomUUID()),
  };
}

it("offers a read only after its registered handler finishes and ACKs only its exact checkpoint", async () => {
  const context = fixture();
  let release!: () => void;
  const handler = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); return { status: "ok" }; });
  const read = context.requests.routineRead("/api/health", handler);
  const work = context.enter(read);
  await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
  let prepared = false;
  const preparing = context.prepare().then(value => { prepared = true; return value; });
  await Promise.resolve();
  expect(prepared).toBe(false);
  release();
  await expect(work).resolves.toEqual({ status: "ok" });
  const completion = (await preparing)!;
  expect(completion).toMatchObject({ producer: "routine-read", binding: context.binding, consumers: [] });
  expect(readApplicationCompletion(completion, "ack")).toEqual(completion);
  expect(() => context.requests.acknowledgeCompletion(completion)).toThrow(/checkpoint/);
  context.lease.applicationCompletion = completion;
  expect(() => context.requests.acknowledgeCompletion({ ...completion, challenge: randomUUID() })).toThrow(/offer/);
  context.requests.acknowledgeCompletion(completion);
  expect(context.requests.observe()).toEqual([]);
  expect(() => context.requests.acknowledgeCompletion(completion)).toThrow(/original received/i);
});

it("does not infer completion from an unwritten read handler", async () => {
  const context = fixture();
  await context.enter(async () => ({ status: "ok" }));
  expect(await context.prepare()).toBeNull();
});

it.each(["unknown-work", "unknown-promise", "foreign-domain", "retained", "failed", "pending-failed"])("retains %s from a registered read", async effect => {
  const context = fixture();
  const domain = new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId: "foreign", generation: "1" });
  const error = new Error("Read effect is uncertain.");
  const read = context.requests.routineRead("/api/health", async () => {
    if (effect === "unknown-work") await ApplicationRequests.track(async () => {});
    if (effect === "unknown-promise") await ApplicationRequests.observePromise(Promise.resolve());
    if (effect === "foreign-domain") await domain.run(async () => {});
    if (effect === "retained") ApplicationRequests.retain("upstream");
    if (effect === "failed") throw error;
    if (effect === "pending-failed") void ApplicationRequests.observePromise(Promise.reject(error));
    return { status: "ok" };
  });
  const work = context.enter(read);
  if (effect === "failed") await expect(work).rejects.toThrow(error);
  else await work;
  expect(await context.prepare()).toBeNull();
  expect(context.requests.observe()).toHaveLength(1);
});

it("rejects a read receipt for an unconverted binding or changed receiving allocations", async () => {
  const context = fixture();
  await context.enter(context.requests.routineRead("/api/health", async () => ({})));
  const completion = (await context.prepare())!;
  for (const change of [{ method: "POST" }, { kind: "websocket" }, { target: "/api/elsewhere" }])
    expect(() => readApplicationCompletion({ ...completion, binding: { ...completion.binding, ...change } }, "ack")).toThrow(/routine read/);
  expect(() => readApplicationCompletion({ ...completion, consumers: [{ kind: "socket" }] }, "ack")).toThrow(/receiving allocations/);
});

it.each([
  ["/api/health?refresh=1", "GET", "http"],
  ["/api/health", "HEAD", "http"],
  ["/api/health", "POST", "http"],
  ["/api/health", "GET", "websocket"],
  ["/api/elsewhere", "GET", "http"],
])("executes but does not certify a differently bound invocation: %s %s %s", async (target, method, kind) => {
  const context = fixture(target, method, kind);
  const handler = vi.fn(async () => ({ status: "ok" }));
  await expect(context.enter(context.requests.routineRead("/api/health", handler))).resolves.toEqual({ status: "ok" });
  expect(handler).toHaveBeenCalledOnce();
  expect(await context.prepare()).toBeNull();
});

it("refuses duplicate registration, unsupported routes, expired contexts and duplicate read invocation", async () => {
  const context = fixture();
  const read = context.requests.routineRead("/api/health", async () => ({}));
  expect(() => context.requests.routineRead("/api/health", async () => ({}))).toThrow(/registered/);
  expect(() => context.requests.routineRead("/api/elsewhere" as never, async () => ({}))).toThrow(/routine read/);
  expect(() => read()).toThrow(/original.*read/i);
  await context.enter(async () => {
    await read();
    expect(() => read()).toThrow(/original.*read/i);
  });
  expect(await context.prepare()).toBeNull();
});

it.each(["nonce", "selection", "method", "target"])("rejects a changed %s before preparing read completion", async changed => {
  const context = fixture();
  await context.enter(context.requests.routineRead("/api/health", async () => ({})));
  if (changed === "nonce") context.lease.consumer.application.nonce = randomUUID();
  if (changed === "selection") context.state.operations.update.ingressSelection.instanceId = randomUUID();
  if (changed === "method") context.request.method = "POST";
  if (changed === "target") context.request.url = "/api/config";
  await expect(context.prepare()).rejects.toThrow(/original.*(ingress|application)/i);
});

it("keeps the existing producer budget when a read starts too many effects", async () => {
  const context = fixture();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const read = context.requests.routineRead("/api/health", async () => {
    const effects = Array.from({ length: 1024 }, () => ApplicationRequests.observePromise(blocked.then(() => {})));
    const rejected = Promise.allSettled(effects);
    release();
    const results = await rejected;
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
  });
  await context.enter(read);
  expect(await context.prepare()).toBeNull();
});
