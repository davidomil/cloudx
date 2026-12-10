import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { ApplicationWebSocket } from "./ApplicationWebSocket.js";
import { LifecycleDomainAdmission } from "./LifecycleDomainAdmission.js";
import { assertApplicationRequest } from "../../../../scripts/release/application-request.mjs";

const web = { generation: "2", manifestDigest: "b".repeat(64) };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
function fixture(kind = "http") {
  const binding = {
    requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(),
    hostInstanceId: "host", operationId: "update", generation: 2,
    manifestDigest: `sha256:${web.manifestDigest}`, webGeneration: 2, webManifestDigest: `sha256:${web.manifestDigest}`,
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" },
    method: "GET", target: "/api/work", kind,
  };
  const state = {
    leases: { [`ingress:${binding.requestId}`]: { kind: "ingress", consumer: { ...binding, application: structuredClone(binding) } } },
    operations: { update: { ingressSelection: { ...binding, instanceId: binding.ingressInstanceId, web: { launchRef: binding.launchRef, generation: binding.webGeneration, manifestDigest: binding.webManifestDigest } } } },
  };
  const journal = { readExisting: (read: (state: any) => unknown) => read(structuredClone(state)) };
  const request = Object.assign(new EventEmitter(), {
    method: binding.method, url: binding.target,
    rawHeaders: ["x-cloudx-ingress-request", Buffer.from(JSON.stringify(binding)).toString("base64url"), ...(kind === "websocket" ? ["Upgrade", "websocket"] : [])],
  }) as IncomingMessage;
  const owner = new ApplicationRequests(journal as any);
  const domain = new LifecycleDomainAdmission({ domainId: "workspace", ownerInstanceId: "lifecycle", generation: "1" });
  return { binding, state, journal, request, owner, domain };
}

it("joins exact original domain work after the handler returns without claiming remote settlement", async () => {
  const f = fixture(), wait = deferred();
  f.owner.accept(f.request, web);
  let work!: Promise<void>;
  f.owner.enter(f.request, () => { work = f.domain.run(async () => { await wait.promise; await f.domain.run(async () => {}); }); });
  let joined = false;
  const completion = f.owner.finish(f.request).then(() => { joined = true; });
  await Promise.resolve();
  expect(joined).toBe(false);
  expect(f.owner.observe()[0]).toMatchObject({ requestId: f.binding.requestId, local: "pending", application: "retained" });
  wait.resolve(); await work; await completion;
  expect(f.owner.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
  expect(f.state.leases[`ingress:${f.binding.requestId}`]).toBeDefined();
});

it.each([undefined, false, 0, new Error("original producer")])("retains an original producer failure without replacing reason %s", async reason => {
  const f = fixture(); f.owner.accept(f.request, web);
  let work!: Promise<void>;
  f.owner.enter(f.request, () => { work = f.domain.run(async () => { throw reason; }); });
  await expect(work).rejects.toBe(reason);
  await expect(f.owner.finish(f.request)).rejects.toBe(reason);
  expect(f.owner.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
});

it("seals delayed inherited context before it can start an original producer", async () => {
  const f = fixture(), wait = deferred(), effect = vi.fn(); f.owner.accept(f.request, web);
  let late!: Promise<void>;
  f.owner.enter(f.request, () => { late = wait.promise.then(() => f.domain.run(async () => { effect(); })); });
  await f.owner.finish(f.request); wait.resolve();
  await expect(late).rejects.toThrow(/expired/);
  expect(effect).not.toHaveBeenCalled();
});

it("allows an active original producer to finish rollback after its child fails", async () => {
  const f = fixture(), cleanup = vi.fn(); f.owner.accept(f.request, web);
  let work!: Promise<void>;
  f.owner.enter(f.request, () => {
    work = f.domain.run(async () => {
      try { await f.domain.run(async () => { throw undefined; }); }
      catch { await f.domain.run(async () => { cleanup(); }); }
    });
  });
  await work;
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(f.owner.finish(f.request)).rejects.toBeUndefined();
});

it("does not validate another allocation in place of the original at local completion", async () => {
  const f = fixture(), other = fixture(); f.owner.accept(f.request, web);
  delete f.state.leases[`ingress:${f.binding.requestId}`];
  Object.assign(f.state.leases, other.state.leases);
  Object.assign(f.state.operations, other.state.operations);
  f.request.rawHeaders = other.request.rawHeaders;
  await expect(f.owner.finish(f.request)).rejects.toThrow(/original.*changed/i);
  expect(f.owner.observe()[0].local).toBe("unknown");
});

it("keeps the original launch tuple immutable", () => {
  const f = fixture();
  const binding = assertApplicationRequest(f.journal as any, f.request, web);
  expect(Object.isFrozen(binding.launchRef)).toBe(true);
});

it.each(["joining", "cached"])("keeps journal failure fatal during a %s refusal join", async phase => {
  const f = fixture(), journalError = new Error("Original journal is unavailable.");
  f.owner.accept(f.request, web);
  f.owner.cancel(f.request, 0);
  if (phase === "cached") await expect(f.owner.finish(f.request)).rejects.toBe(0);
  const read = f.journal.readExisting;
  vi.spyOn(f.journal, "readExisting").mockImplementationOnce(read).mockImplementation(() => { throw journalError; });
  await expect(f.owner.prepareCompletion(f.binding as any, randomUUID())).rejects.toBe(journalError);
  await expect(f.owner.finish(f.request)).rejects.toBe(0);
  expect(f.owner.observe()[0].local).toBe("unknown");
});

it.each(["joining", "cached"])("rechecks the original binding across a %s refusal join", async phase => {
  const f = fixture(); f.owner.accept(f.request, web);
  f.owner.cancel(f.request, false);
  if (phase === "cached") await expect(f.owner.finish(f.request)).rejects.toBe(false);
  const prepare = f.owner.prepareCompletion(f.binding as any, randomUUID());
  f.state.leases[`ingress:${f.binding.requestId}`].consumer.application.nonce = randomUUID();
  await expect(prepare).rejects.toThrow(/changed/);
  await expect(f.owner.finish(f.request)).rejects.toBe(false);
});

it("joins pending rollback before reporting the original request refusal", async () => {
  const f = fixture(), wait = deferred(), cleanup = vi.fn();
  f.owner.accept(f.request, web);
  let work!: Promise<void>;
  f.owner.enter(f.request, () => { work = f.domain.run(async () => { await wait.promise; cleanup(); }); });
  f.owner.cancel(f.request, undefined);
  let prepared = false;
  const prepare = f.owner.prepareCompletion(f.binding as any, randomUUID()).then(value => { prepared = true; return value; });
  await Promise.resolve();
  expect(prepared).toBe(false);
  expect(cleanup).not.toHaveBeenCalled();
  wait.resolve(); await work;
  await expect(prepare).resolves.toBeNull();
  expect(cleanup).toHaveBeenCalledOnce();
  await expect(f.owner.finish(f.request)).rejects.toBeUndefined();
});

it.each(["nonce", "target", "launch", "generation", "duplicate"])("refuses a changed %s before application effects", change => {
  const f = fixture();
  if (change === "nonce") f.binding.nonce = randomUUID();
  if (change === "target") f.request.url = "/api/foreign";
  if (change === "launch") f.binding.launchRef.allocationId = "foreign";
  if (change === "generation") f.binding.generation++;
  f.request.rawHeaders[1] = Buffer.from(JSON.stringify(f.binding)).toString("base64url");
  if (change === "duplicate") f.request.rawHeaders.push(...f.request.rawHeaders);
  expect(() => f.owner.accept(f.request, web)).toThrow();
  expect(f.owner.observe()).toEqual([]);
});

it("cannot replay rows or finish a reconstructed request", async () => {
  const f = fixture(); f.owner.accept(f.request, web);
  expect(() => f.owner.accept(f.request, web)).toThrow(/replayed/);
  expect(() => f.owner.finish({ ...f.request } as IncomingMessage)).toThrow(/original received/);
  f.state.leases[`ingress:${f.binding.requestId}`].consumer.application.nonce = randomUUID();
  await expect(f.owner.finish(f.request)).rejects.toThrow(/changed/);
});

it("keeps cancellation unknown while joining already accepted work", async () => {
  const f = fixture(), wait = deferred(); f.owner.accept(f.request, web);
  let work!: Promise<void>;
  f.owner.enter(f.request, () => { work = f.domain.run(() => wait.promise); });
  f.owner.cancel(f.request, undefined);
  const completion = f.owner.finish(f.request); void completion.catch(() => {});
  wait.resolve(); await work;
  await expect(completion).rejects.toBeUndefined();
  expect(f.owner.observe()[0].local).toBe("unknown");
});

it("joins only this request rather than using an unrelated domain pending count", async () => {
  const f = fixture(), wait = deferred();
  const unrelated = f.domain.run(() => wait.promise);
  f.owner.accept(f.request, web);
  await f.owner.finish(f.request);
  expect(f.domain.snapshot().pending).toBe(1);
  expect(f.owner.observe()[0].local).toBe("joined");
  wait.resolve(); await unrelated;
});

it("bounds accepted producer work before effects", async () => {
  const f = fixture(), wait = deferred(), effect = vi.fn(); f.owner.accept(f.request, web);
  const work: Promise<void>[] = [];
  f.owner.enter(f.request, () => {
    for (let i = 0; i < 1024; i++) work.push(f.domain.run(() => wait.promise));
    work.push(f.domain.run(async () => { effect(); }));
  });
  await expect(work.pop()).rejects.toThrow(/budget/);
  expect(effect).not.toHaveBeenCalled();
  wait.resolve(); await Promise.all(work);
  await expect(f.owner.finish(f.request)).rejects.toThrow(/budget/);
});

it.each([undefined, false, 0, new Error("first child")])("joins original rollback after capacity refusal and cancellation without replacing %s", async reason => {
  const f = fixture(), held = deferred(), refused = deferred(), rollback = deferred(), cleaning = deferred();
  f.owner.accept(f.request, web);
  const effect = vi.fn(), cleanup = vi.fn();
  let parent!: Promise<void>;
  f.owner.enter(f.request, () => {
    parent = ApplicationRequests.track(async () => {
      await expect(ApplicationRequests.track(async () => { throw reason; })).rejects.toBe(reason);
      const children = Array.from({ length: 1023 }, () => ApplicationRequests.track(() => held.promise));
      await expect(ApplicationRequests.track(async () => { effect(); })).rejects.toThrow(/budget/);
      refused.resolve();
      await Promise.all(children);
      await f.domain.run(async () => { cleaning.resolve(); await rollback.promise; cleanup(); });
    });
  });
  await refused.promise;
  f.owner.cancel(f.request, new Error("later cancellation"));
  const completion = f.owner.finish(f.request);
  let settled = false;
  void completion.then(() => { settled = true; }, () => { settled = true; });
  expect(f.owner.finish(f.request)).toBe(completion);
  try {
    await Promise.resolve(); expect(settled).toBe(false);
    held.resolve(); await cleaning.promise;
    await Promise.resolve(); expect(settled).toBe(false);
    expect(effect).not.toHaveBeenCalled(); expect(cleanup).not.toHaveBeenCalled();
  } finally { held.resolve(); rollback.resolve(); await parent; }
  await expect(completion).rejects.toBe(reason);
  await expect(f.owner.finish(f.request)).rejects.toBe(reason);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(f.owner.observe()[0]).toMatchObject({ local: "unknown", application: "retained" });
  expect(f.state.leases[`ingress:${f.binding.requestId}`]).toBeDefined();
});

it("joins original browser subscriptions and late send work but retains reconnect and session custody", async () => {
  const f = fixture("websocket"), wait = deferred(), socket = new EventEmitter();
  f.owner.accept(f.request, web);
  const browser = new ApplicationWebSocket(f.owner, f.request, socket);
  const disposed = vi.fn(); browser.subscribe(() => disposed);
  const sending = browser.run(async () => { ApplicationRequests.retain("session"); await wait.promise; });
  await Promise.resolve();
  const closing = browser.close();
  expect(browser.close()).toBe(closing);
  expect(disposed).toHaveBeenCalledOnce();
  await expect(browser.run(async () => {})).rejects.toThrow(/closed/);
  expect(f.owner.observe()[0].local).toBe("pending");
  wait.resolve(); await sending; await closing;
  expect(f.owner.observe()[0]).toMatchObject({ local: "joined", application: "retained", retained: ["browser", "websocket", "session"] });
});

it("returns browser cancellation through the original promise", async () => {
  const f = fixture("websocket"); f.owner.accept(f.request, web);
  const browser = new ApplicationWebSocket(f.owner, f.request, new EventEmitter());
  f.owner.cancel(f.request, undefined);
  await expect(browser.run(async () => {})).rejects.toThrow(/expired/);
  await expect(browser.close()).rejects.toBeUndefined();
});

it("retains the first subscription failure and disposes previously registered listeners", async () => {
  const f = fixture("websocket"); f.owner.accept(f.request, web);
  const browser = new ApplicationWebSocket(f.owner, f.request, new EventEmitter());
  const disposed = vi.fn(() => { throw new Error("cleanup failed"); });
  browser.subscribe(() => disposed);
  expect(() => browser.subscribe(() => { throw 0; })).toThrow();
  expect(disposed).toHaveBeenCalledOnce();
  await expect(browser.close()).rejects.toBe(0);
  expect(f.owner.observe()[0].local).toBe("unknown");
});

it("bounds subscription registration before allocating another listener", async () => {
  const f = fixture("websocket"); f.owner.accept(f.request, web);
  const browser = new ApplicationWebSocket(f.owner, f.request, new EventEmitter());
  const disposed = vi.fn(), register = vi.fn(() => disposed);
  for (let i = 0; i < 1024; i++) browser.subscribe(register);
  expect(() => browser.subscribe(register)).toThrow(/budget/);
  expect(register).toHaveBeenCalledTimes(1024);
  await browser.close();
  expect(disposed).toHaveBeenCalledTimes(1024);
  expect(() => browser.subscribe(register)).toThrow(/closed/);
  expect(register).toHaveBeenCalledTimes(1024);
});

it("joins a listener returned after reentrant close and publishes closure before disposal", async () => {
  const f = fixture("websocket"); f.owner.accept(f.request, web);
  const browser = new ApplicationWebSocket(f.owner, f.request, new EventEmitter());
  const order: string[] = [];
  let closing!: Promise<void>, reentered!: Promise<void>;
  browser.subscribe(() => () => { order.push("first"); reentered = browser.close(); });
  browser.subscribe(() => {
    closing = browser.close();
    return () => { order.push("late"); };
  });
  await closing;
  expect(reentered).toBe(closing);
  expect(order).toEqual(["first", "late"]);
  expect(f.owner.observe()[0]).toMatchObject({ local: "joined", application: "retained" });
});

it("keeps a retained web launch distinct from the active installation generation", async () => {
  const f = fixture();
  f.binding.generation = 3;
  f.binding.manifestDigest = `sha256:${"c".repeat(64)}`;
  Object.assign(f.state.operations.update.ingressSelection, { generation: 3, manifestDigest: f.binding.manifestDigest });
  f.state.leases[`ingress:${f.binding.requestId}`].consumer.application = structuredClone(f.binding);
  f.request.rawHeaders[1] = Buffer.from(JSON.stringify(f.binding)).toString("base64url");
  f.owner.accept(f.request, web); await f.owner.finish(f.request);
  expect(f.owner.observe()[0]).toMatchObject({ generation: 3, local: "joined", application: "retained" });
});
