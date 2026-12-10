import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { SourceTextModule, SyntheticModule } from "node:vm";
import * as manifest from "./manifest.mjs";
import * as roles from "./role-launches.mjs";
import * as dependencies from "./application-dependencies.mjs";
import * as credentialMutations from "./credential-mutations.mjs";
import * as plannerExecutions from "./planner-executions.mjs";
import { afterEach, expect, it, vi } from "vitest";

const digest = value => `sha256:${value.toString(16).padStart(64, "0")}`;
const clients = [];
afterEach(() => {
  for (const native of clients.splice(0)) native.emit("disconnect");
  vi.useRealTimers();
});

async function fixture() {
  vi.useFakeTimers();
  const native = new EventEmitter();
  Object.assign(native, { pid: 304, connected: true, channel: {}, env: {
    CLOUDX_RELEASE_ROOT: "/original/install", CLOUDX_ROLE_ALLOCATION_ID: randomUUID(),
  } });
  clients.push(native);
  const allocation = { schema: 1, installationRoot: native.env.CLOUDX_RELEASE_ROOT,
    allocationId: native.env.CLOUDX_ROLE_ALLOCATION_ID, allocationDigest: digest(1), hostInstanceId: "original-host",
    operationId: "update", attempt: "original-attempt", role: "lifecycle", generation: 2,
    manifestDigest: digest(2), componentDigest: digest(3), components: [digest(3), digest(4)],
    componentDirectories: ["/original/component"], entrypoint: { componentId: "lifecycle", path: "entry.mjs" },
    interpreter: { componentId: "node", path: "node" }, bootstrap: { componentId: "bootstrap", path: "bootstrap.mjs" },
    command: "/original/node", args: ["/original/bootstrap.mjs"], entry: "/original/entry.mjs",
    endpoint: "/original/lifecycle.sock", observationHost: "localhost", configurationDigest: digest(5),
    placement: { execution: { pid: native.pid } }, stage: "accepted" };
  const reference = { operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId };
  const selected = { generation: allocation.generation, manifestDigest: allocation.manifestDigest,
    componentDigest: allocation.componentDigest, launchRef: reference };
  const state = { operations: { update: { attempt: allocation.attempt, roleLaunches: {
    lifecycle: { ...structuredClone(allocation), stage: "live", admission: "active", execution: { executionId: randomUUID(), pid: native.pid,
      identity: "original-boot:304", bootId: "original-boot", pidNamespace: "pid:[304]",
      owner: { kind: "installation", hostInstanceId: allocation.hostInstanceId,
        operationId: allocation.operationId, attemptId: allocation.attempt } } },
  } } }, active: { runtimes: { lifecycle: structuredClone(selected) } },
  handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap", stage: "ownership-committed",
    operationId: allocation.operationId, attempt: allocation.attempt, ownerHostInstanceId: allocation.hostInstanceId,
    selected: { runtimes: { lifecycle: structuredClone(selected) } } } },
  leases: { [`role:${allocation.allocationId}`]: { kind: "role-launch", components: [...allocation.components],
    consumer: reference, hostInstanceId: allocation.hostInstanceId } },
  domains: {} };
  const reads = vi.fn();
  class ReadonlyJournal {
    constructor(root) { expect(root).toBe(allocation.installationRoot); }
    readExisting(read) { reads(); return read(structuredClone(state)); }
  }
  const sent = [];
  native.send = vi.fn(function(message, done) {
    expect(this).toBe(native);
    sent.push({ message: structuredClone(message), done });
    return true;
  });
  const source = await fs.readFile(new URL("./application-dependency-channel.mjs", import.meta.url), "utf8");
  const module = new SourceTextModule(source, { identifier: "original-application-dependency-client" });
  const modules = {
    "node:process": { default: native },
    "node:crypto": { randomUUID },
    "node:util": await import("node:util"),
    "./manifest.mjs": manifest,
    "./role-launches.mjs": roles,
    "./application-dependencies.mjs": dependencies,
    "./credential-mutations.mjs": credentialMutations,
    "./planner-executions.mjs": plannerExecutions,
    "./journal.mjs": { ReleaseJournal: ReadonlyJournal },
  };
  await module.link(specifier => {
    const exports = modules[specifier];
    if (!exports) throw new Error(`Unexpected client dependency: ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function() {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    });
  });
  await module.evaluate();
  const Client = module.namespace.OriginalApplicationDependencyClient;
  const engine = new dependencies.ApplicationDependencies({ withTransaction: async change => change(state) });
  const ingressInstanceId = randomUUID();
  function request(kind = "http", components = [digest(8), digest(9)]) {
    const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId,
      hostInstanceId: allocation.hostInstanceId, operationId: allocation.operationId, generation: allocation.generation,
      manifestDigest: allocation.manifestDigest, webGeneration: 2, webManifestDigest: digest(10),
      method: kind === "websocket" ? "GET" : "POST", target: kind === "websocket" ? "/ws/workspace" : "/api/tabs", kind,
      launchRef: { operationId: "web-update", role: "web", allocationId: "original-web" } };
    state.operations.update.ingressSelection = { hostInstanceId: binding.hostInstanceId, instanceId: binding.ingressInstanceId,
      operationId: binding.operationId, generation: binding.generation, manifestDigest: binding.manifestDigest,
      web: { generation: binding.webGeneration, manifestDigest: binding.webManifestDigest, launchRef: binding.launchRef } };
    state.leases[`ingress:${binding.requestId}`] = { kind: "ingress", components: [...components],
      consumer: { hostInstanceId: binding.hostInstanceId, ingressInstanceId: binding.ingressInstanceId,
        requestId: binding.requestId, operationId: binding.operationId, kind: binding.kind,
        launchRef: structuredClone(binding.launchRef), application: structuredClone(binding) } };
    return { binding, components: [...components] };
  }
  const allocationId = randomUUID(), ownerInstanceId = randomUUID();
  const receiver = { kind: "session", allocationId, ownerInstanceId, leaseId: `application-session:${allocationId}`,
    tabId: "original_tab", domains: ["workspace", "sessions"].map(domainId => ({ domainId, ownerInstanceId, generation: "1" })) };
  state.domains = Object.fromEntries(receiver.domains.map(domain => [domain.domainId,
    { ownerInstanceId: domain.ownerInstanceId, generation: domain.generation, state: "active" }]));
  const command = { kind: "reserve-session", request: request(), receiver };
  function response(index = sent.length - 1, extra = {}) {
    const { message } = sent[index];
    return { type: "cloudx-application-dependency-result", allocationDigest: message.allocationDigest,
      sequence: message.sequence, requestId: message.requestId, ok: true,
      result: message.command.kind === "reserve-session"
        ? { leaseId: message.command.receiver.leaseId, components: [...message.command.request.components].sort() } : null,
      ...extra };
  }
  async function serve(index = sent.length - 1) {
    const result = await engine.apply(sent[index].message.command);
    native.emit("message", response(index, { result: result ?? null }));
  }
  return { Client, allocation, native, state, reads, sent, command, request, response, serve,
    receive: () => Client.receive(allocation) };
}

it("keeps the modeled original transport usable after an exact pre-effect capacity refusal without retiring any allocation", async () => {
  const original = await fixture();
  const client = original.receive();
  const channel = client.reserveAccountCredentialMutations().claim();
  const command = { kind: "reserve-credential-mutation", before: digest(20), mutation: { mutationId: randomUUID(), accountId: "codex-original",
    storeId: randomUUID(), lifecycleInstanceId: randomUUID(), providerId: "codex", purpose: "delete-owned-unlaunched" } };
  const pending = channel.reserve(command);
  original.sent[0].done(null);
  const result = { stage: "capacity-refused", mutationId: command.mutation.mutationId, reason: "proof-capacity" };
  original.native.emit("message", original.response(0, { result }));
  await expect(pending).resolves.toEqual(result);
  const receiving = client.apply(original.command);
  original.sent[1].done(null);
  await original.serve(1);
  await expect(receiving).resolves.toEqual(original.response(1).result);
  expect(original.sent).toHaveLength(2);
});

it("still fences the modeled original transport on an unknown credential reservation error", async () => {
  const original = await fixture();
  const client = original.receive();
  const channel = client.reserveAccountCredentialMutations().claim();
  const command = { kind: "reserve-credential-mutation", before: digest(20), mutation: { mutationId: randomUUID(), accountId: "codex-original",
    storeId: randomUUID(), lifecycleInstanceId: randomUUID(), providerId: "codex", purpose: "delete-owned-unlaunched" } };
  const pending = channel.reserve(command);
  original.sent[0].done(null);
  const { result: _result, ...failure } = original.response(0, { ok: false, error: "Original reservation outcome is uncertain." });
  original.native.emit("message", failure);
  await expect(pending).rejects.toThrow(/uncertain/);
  await expect(client.apply(original.command)).rejects.toThrow(/uncertain/);
  expect(original.sent).toHaveLength(1);
});

it("checks original credential-writer currentness without issuing a receiving command", async () => {
  const original = await fixture();
  const client = original.receive();
  expect(client.assertCurrent()).toBeUndefined();
  expect(original.sent).toEqual([]);
  const leaseId = `role:${original.allocation.allocationId}`;
  const lease = original.state.leases[leaseId];
  delete original.state.leases[leaseId];
  expect(() => client.assertCurrent()).toThrow(/ownership changed|roots|allocation/);
  original.state.leases[leaseId] = lease;
  expect(() => client.assertCurrent()).toThrow();
  expect(original.sent).toEqual([]);
});

it.each(["disconnect", "channel replacement", "execution drift", "custody transfer"])(
  "keeps credential-writer currentness closed after %s", async cause => {
    const original = await fixture();
    const client = original.receive();
    if (cause === "disconnect") original.native.emit("disconnect");
    else if (cause === "channel replacement") original.native.channel = {};
    else if (cause === "execution drift") original.state.operations.update.roleLaunches.lifecycle.execution.pid++;
    else original.state.operations.update.roleLaunches.lifecycle.custody = { hostInstanceId: "another-host" };
    expect(() => client.assertCurrent()).toThrow();
    expect(original.sent).toEqual([]);
  },
);

it("reserves and extends original session roots only after both the native send and exact reply", async () => {
  const original = await fixture(), client = original.receive();
  const before = structuredClone(original.state);
  const pending = client.apply(original.command);
  const settled = vi.fn();
  pending.then(settled);
  expect(original.state).toEqual(before);
  expect(original.sent[0].message).toEqual({ type: "cloudx-application-dependencies", allocationDigest: original.allocation.allocationDigest,
    sequence: 1, requestId: expect.stringMatching(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/), command: original.command });
  await original.serve();
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  original.sent[0].done(null);
  const reservation = await pending;
  expect(reservation).toEqual({ leaseId: original.command.receiver.leaseId, components: original.command.request.components });
  expect(original.reads.mock.calls.length).toBeGreaterThanOrEqual(4);
  const next = { ...original.command, request: original.request("http", [digest(11)]) };
  const extended = client.apply(next);
  original.sent[1].done(null);
  await original.serve();
  await expect(extended).resolves.toEqual({ leaseId: reservation.leaseId, components: [digest(8), digest(9), digest(11)] });
  expect(original.sent[1].message.sequence).toBe(2);
  expect(original.sent[1].message.requestId).not.toBe(original.sent[0].message.requestId);
  expect(original.state.leases[`ingress:${original.command.request.binding.requestId}`].components).toEqual(original.command.request.components);
  expect(vi.getTimerCount()).toBe(0);
});

it("receives socket roots and decodes only the explicit null result as undefined", async () => {
  const original = await fixture(), client = original.receive();
  const receiver = original.request("websocket", [digest(12)]);
  const sender = original.command.request;
  const command = { kind: "receive-socket", receiver, sender, session: null,
    consumer: { kind: "socket", ownerInstanceId: randomUUID(), allocationId: receiver.binding.requestId,
      leaseId: `ingress:${receiver.binding.requestId}` } };
  const pending = client.apply(command);
  original.sent[0].done(null);
  await original.serve();
  await expect(pending).resolves.toBeUndefined();
  expect(original.state.leases[command.consumer.leaseId].components).toEqual([digest(8), digest(9), digest(12)]);
  expect(original.state.leases[`ingress:${sender.binding.requestId}`].components).toEqual(sender.components);
});

it("refuses fabricated constructors, alternate process arguments and module-lifetime replay", async () => {
  const original = await fixture();
  expect(() => new original.Client(Symbol("original"), original.allocation)).toThrow(/Only the original native/);
  expect(() => original.Client.receive(original.allocation, original.native)).toThrow(/not a process or callback/);
  original.receive();
  expect(() => original.receive()).toThrow(/already received/);
  original.native.emit("disconnect");
  expect(() => original.receive()).toThrow(/already received/);
});

const allocationChanges = {
  "wrong allocation": original => { original.allocation.allocationId = randomUUID(); },
  "wrong release root": original => { original.native.env.CLOUDX_RELEASE_ROOT = "/foreign/install"; },
  "wrong role": original => { original.allocation.role = "web"; },
  "disconnected IPC": original => { original.native.connected = false; },
  "missing IPC": original => { delete original.native.send; },
  "missing native channel": original => { delete original.native.channel; },
  "foreign execution PID": original => { original.state.operations.update.roleLaunches.lifecycle.execution.pid++; },
  "unstarted allocation": original => { original.state.operations.update.roleLaunches.lifecycle.stage = "accepted"; },
  "foreign execution owner": original => { original.state.operations.update.roleLaunches.lifecycle.execution.owner.hostInstanceId = "other"; },
  "transferred custody": original => { original.state.operations.update.roleLaunches.lifecycle.custody = { hostInstanceId: "other" }; },
  "changed complete allocation": original => { original.state.operations.update.roleLaunches.lifecycle.endpoint = "/foreign/socket"; },
  "lost role roots": original => { original.state.leases[`role:${original.allocation.allocationId}`].components.pop(); },
  "foreign selected reference": original => { original.state.active.runtimes.lifecycle.launchRef.allocationId = randomUUID(); },
  "foreign original host": original => { original.state.handoffs["original-bootstrap"].ownerHostInstanceId = "other"; },
};
it.each(Object.entries(allocationChanges))("refuses %s before native dispatch", async (_name, change) => {
  const original = await fixture();
  change(original);
  expect(() => original.receive()).toThrow();
  expect(original.sent).toHaveLength(0);
  expect(original.native.listenerCount("message")).toBe(0);
});

it("allows passive selected construction but refuses commands before original ownership commit", async () => {
  const original = await fixture();
  original.state.handoffs["original-bootstrap"].stage = "selection-committed";
  const client = original.receive();
  await expect(client.apply(original.command)).rejects.toThrow(/ownership commit/);
  expect(original.sent).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["dispatched", "passive", "opening", "unknown"])("refuses receiving work from the non-active %s row", async phase => {
  const original = await fixture();
  const stored = original.state.operations.update.roleLaunches.lifecycle;
  if (phase === "dispatched") stored.stage = phase;
  else stored.admission = phase;
  const client = original.receive();
  await expect(client.apply(original.command)).rejects.toThrow(/ownership changed/);
  expect(original.sent).toHaveLength(0);
});

it.each(["dispatched", "live"])("constructs exactly one passive client for the selected %s allocation", async stage => {
  const original = await fixture();
  original.state.handoffs["original-bootstrap"].stage = "selection-committed";
  const stored = original.state.operations.update.roleLaunches.lifecycle;
  stored.stage = stage;
  stored.admission = "passive";
  const client = original.receive();
  expect(() => original.receive()).toThrow(/already received/);
  original.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  stored.stage = "live";
  stored.admission = "active";
  const pending = client.apply(original.command);
  original.sent[0].done(null);
  await original.serve();
  await expect(pending).resolves.toEqual(original.response().result);
});

it.each(["before-send", "after-reply", "after-reply-before-send-callback"])("refuses changed original ownership %s", async phase => {
  const original = await fixture(), client = original.receive();
  const ownership = original.state.handoffs["original-bootstrap"];
  if (phase === "before-send") ownership.ownerHostInstanceId = "other";
  const pending = client.apply(original.command);
  if (phase === "after-reply") {
    original.sent[0].done(null);
    ownership.ownerHostInstanceId = "other";
    original.native.emit("message", original.response());
  } else if (phase === "after-reply-before-send-callback") {
    original.native.emit("message", original.response());
    ownership.ownerHostInstanceId = "other";
    original.sent[0].done(null);
  }
  await expect(pending).rejects.toThrow(/bootstrap|ownership/);
  await expect(client.apply(original.command)).rejects.toThrow(/bootstrap|ownership/);
  expect(original.sent).toHaveLength(phase === "before-send" ? 0 : 1);
  expect(vi.getTimerCount()).toBe(0);
});

const channelChanges = {
  "execution identity": original => { original.state.operations.update.roleLaunches.lifecycle.execution.identity = "foreign:304"; },
  "execution id": original => { original.state.operations.update.roleLaunches.lifecycle.execution.executionId = randomUUID(); },
  "role admission": original => { original.state.operations.update.roleLaunches.lifecycle.admission = "passive"; },
  "selected generation": original => { original.state.active.runtimes.lifecycle.generation++; },
  "native PID": original => { original.native.pid++; },
  "native send method": original => { original.native.send = vi.fn(); },
  "native channel": original => { original.native.channel = {}; },
  "native connected state": original => { original.native.connected = false; },
  "native allocation environment": original => { original.native.env.CLOUDX_ROLE_ALLOCATION_ID = randomUUID(); },
};
it.each(Object.entries(channelChanges))("rejects changed %s after the response but before send completion", async (_name, change) => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  original.native.emit("message", original.response());
  change(original);
  original.sent[0].done(null);
  await expect(pending).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
  expect(original.native.listenerCount("message")).toBe(0);
});

const badReplies = {
  "wrong allocation": reply => { reply.allocationDigest = digest(99); },
  "wrong sequence": reply => { reply.sequence++; },
  "unsafe sequence": reply => { reply.sequence = Number.MAX_SAFE_INTEGER + 1; },
  "wrong request": reply => { reply.requestId = randomUUID(); },
  "extra field": reply => { reply.extra = true; },
  "nonboolean outcome": reply => { reply.ok = 1; },
  "wrong lease": reply => { reply.result.leaseId = `application-session:${randomUUID()}`; },
  "missing request root": reply => { reply.result.components.pop(); },
  "empty roots": reply => { reply.result.components = []; },
  "duplicate roots": reply => { reply.result.components.push(reply.result.components[0]); },
  "invalid root": reply => { reply.result.components.push("not-a-digest"); },
  "extra reservation field": reply => { reply.result.extra = true; },
  "null reservation": reply => { reply.result = null; },
  "missing result": reply => { delete reply.result; },
  "oversized message": reply => { reply.result.components.push("x".repeat(65536)); },
  "missing failure error": reply => { reply.ok = false; delete reply.result; },
  "empty failure error": reply => { reply.ok = false; delete reply.result; reply.error = ""; },
  "oversized failure error": reply => { reply.ok = false; delete reply.result; reply.error = "é".repeat(2049); },
};
it.each(Object.entries(badReplies))("keeps roots held and poisons the original channel on %s", async (_name, change) => {
  const original = await fixture(), client = original.receive();
  const before = structuredClone(original.state);
  const first = client.apply(original.command), second = client.apply(original.command);
  const outcomes = Promise.allSettled([first, second]);
  original.sent[0].done(null);
  const reply = original.response(0);
  change(reply);
  original.native.emit("message", reply);
  expect((await outcomes).every(outcome => outcome.status === "rejected")).toBe(true);
  await expect(client.apply(original.command)).rejects.toThrow();
  expect(original.state).toEqual(before);
  expect(original.native.listenerCount("message")).toBe(0);
  expect(original.native.listenerCount("error")).toBe(0);
  expect(original.native.listenerCount("disconnect")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["before-send-callback", "after-completion"])("refuses duplicate replies %s without sending again", async phase => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  original.native.emit("message", original.response());
  if (phase === "after-completion") {
    original.sent[0].done(null);
    await pending;
  }
  original.native.emit("message", original.response());
  if (phase === "before-send-callback") await expect(pending).rejects.toThrow(/duplicate/);
  await expect(client.apply(original.command)).rejects.toThrow(/duplicate/);
  expect(original.sent).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["send-throw", "send-error", "late-send-error", "native-error", "disconnect"])(
  "rejects all pending work after %s and preserves roots", async failure => {
    const original = await fixture(), client = original.receive();
    const before = structuredClone(original.state);
    if (failure === "send-throw") original.native.send.mockImplementation(() => { throw new Error("send failed"); });
    const first = client.apply(original.command), second = client.apply(original.command);
    const outcomes = Promise.allSettled([first, second]);
    if (failure === "late-send-error") original.native.emit("message", original.response(0));
    if (failure === "send-error" || failure === "late-send-error") original.sent[0].done(new Error("send failed"));
    if (failure === "native-error") original.native.emit("error", new Error("native IPC failed"));
    if (failure === "disconnect") original.native.emit("disconnect");
    expect((await outcomes).every(outcome => outcome.status === "rejected")).toBe(true);
    for (const sent of original.sent) { sent.done(null); sent.done(new Error("late send failed")); }
    await expect(client.apply(original.command)).rejects.toThrow();
    expect(original.state).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("joins backpressured sends without a retry or premature acknowledgement", async () => {
  const original = await fixture(), client = original.receive();
  original.native.send.mockImplementationOnce((message, done) => { original.sent.push({ message, done }); return false; });
  const pending = client.apply(original.command);
  original.native.emit("message", original.response());
  original.sent[0].done(null);
  await expect(pending).resolves.toEqual(original.response().result);
  expect(original.native.send).toHaveBeenCalledTimes(1);
});

const falsyFailures = [undefined, null, false, 0, ""].flatMap(reason =>
  ["send-throw", "native-error", ...(reason == null ? [] : ["send-callback"])].map(failure => [failure, reason]));
it.each(falsyFailures)("keeps the first %s failure with falsy cause %j sticky across pending and future work", async (failure, reason) => {
  const original = await fixture(), client = original.receive();
  const before = structuredClone(original.state);
  const nativeError = original.native.listeners("error")[0];
  const first = client.apply(original.command);
  if (failure === "send-throw") original.native.send.mockImplementationOnce(() => { throw reason; });
  const second = client.apply(original.command);
  const pending = Promise.allSettled([first, second]);
  if (failure === "native-error") original.native.emit("error", reason);
  if (failure === "send-callback") original.sent[0].done(reason);
  const results = await pending;
  const firstFailure = results[0].reason;
  expect(firstFailure).toBeInstanceOf(Error);
  expect(firstFailure.cause).toBe(reason);
  for (const result of results) {
    expect(result.status).toBe("rejected");
    expect(result.reason).toBe(firstFailure);
  }
  nativeError(new Error("later failure cannot replace the first reason"));
  for (const sent of original.sent) sent.done(new Error("late send cannot replace the first reason"));
  original.native.emit("message", original.response(0));
  await expect(client.apply(original.command)).rejects.toBe(firstFailure);
  expect(original.native.send).toHaveBeenCalledTimes(2);
  expect(original.state).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
  for (const event of ["message", "error", "disconnect"]) expect(original.native.listenerCount(event)).toBe(0);
});

it.each([undefined, null])("accepts a nullish native send callback %j only with the exact original response", async reason => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  const settled = vi.fn();
  pending.then(settled);
  original.sent[0].done(reason);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  original.native.emit("message", original.response());
  await expect(pending).resolves.toEqual(original.response().result);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not resolve synchronous callback and response delivery before the native send returns", async () => {
  const original = await fixture(), client = original.receive();
  original.native.send.mockImplementationOnce((message, done) => {
    original.sent.push({ message, done });
    original.native.emit("message", original.response());
    done(null);
    throw new Error("send did not return normally");
  });
  await expect(client.apply(original.command)).rejects.toThrow("send did not return normally");
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores unrelated bootstrap messages without accepting a dependency response or handle", async () => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  original.sent[0].done(null);
  original.native.emit("message", { type: "cloudx-role-admit", allocationDigest: original.allocation.allocationDigest });
  expect(vi.getTimerCount()).toBe(1);
  original.native.emit("message", original.response(), {});
  await expect(pending).rejects.toThrow(/transfer handles/);
  expect(vi.getTimerCount()).toBe(0);
});

it("refuses duplicate send callbacks while retaining the original reservation roots", async () => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  original.sent[0].done(null);
  original.sent[0].done(null);
  await expect(pending).rejects.toThrow(/Duplicate.*send callback/);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([65536, 65537])("bounds the complete encoded wire request at %i bytes, not just its finite command", async wireBytes => {
  const original = await fixture(), client = original.receive();
  const roots = Array.from({ length: 256 }, (_value, index) => digest(index));
  const receiver = original.request("websocket", roots);
  const command = { kind: "receive-socket", receiver, sender: original.request("http", roots),
    consumer: { kind: "socket", ownerInstanceId: randomUUID(), allocationId: receiver.binding.requestId,
      leaseId: `ingress:${receiver.binding.requestId}` },
    session: { consumer: structuredClone(original.command.receiver), components: roots } };
  const overhead = Buffer.byteLength(JSON.stringify({ type: "cloudx-application-dependencies",
    allocationDigest: original.allocation.allocationDigest, sequence: 1, requestId: randomUUID(), command })) -
    Buffer.byteLength(JSON.stringify(command));
  const commandBytes = wireBytes - overhead;
  for (const [record, key] of [[command.receiver.binding, "target"], [command.sender.binding, "target"], [command.session.consumer, "tabId"]]) {
    const needed = commandBytes - Buffer.byteLength(JSON.stringify(command));
    record[key] += "a".repeat(Math.min(needed, 4096 - record[key].length));
  }
  expect(Buffer.byteLength(JSON.stringify(command))).toBe(commandBytes);
  expect(() => dependencies.readApplicationDependencyCommand(command)).not.toThrow();
  if (wireBytes > 65536) {
    await expect(client.apply(command)).rejects.toThrow(/byte budget/);
    expect(original.sent).toHaveLength(0);
  } else {
    const accepted = client.apply(command);
    expect(Buffer.byteLength(JSON.stringify(original.sent[0].message))).toBe(65536);
    original.sent[0].done(null);
    original.native.emit("message", original.response());
    await expect(accepted).resolves.toBeUndefined();
  }
  const index = original.sent.length;
  const pending = client.apply(original.command);
  expect(original.sent[index].message.sequence).toBe(index + 1);
  original.sent[index].done(null);
  original.native.emit("message", original.response());
  await pending;
});

it.each([undefined, {}, [], false, 0])("refuses a non-null socket result %j without acknowledging receiving custody", async result => {
  const original = await fixture(), client = original.receive();
  const receiver = original.request("websocket");
  const pending = client.apply({ kind: "receive-socket", receiver, sender: original.command.request, session: null,
    consumer: { kind: "socket", allocationId: receiver.binding.requestId, ownerInstanceId: randomUUID(),
      leaseId: `ingress:${receiver.binding.requestId}` } });
  original.sent[0].done(null);
  original.native.emit("message", original.response(0, { result }));
  await expect(pending).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it("treats a read-only journal failure as sticky without issuing another command", async () => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  original.reads.mockImplementation(() => { throw new Error("read-only original journal unavailable"); });
  original.sent[0].done(null);
  original.native.emit("message", original.response());
  await expect(pending).rejects.toThrow("read-only original journal unavailable");
  await expect(client.apply(original.command)).rejects.toThrow("read-only original journal unavailable");
  expect(original.sent).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects non-JSON and open commands before dispatch without consuming the original sequence", async () => {
  const original = await fixture(), client = original.receive();
  await expect(client.apply({ ...original.command, extra: true })).rejects.toThrow(/closed/);
  await expect(client.apply({ ...original.command, extra: () => undefined })).rejects.toThrow(/serializable/);
  expect(original.sent).toHaveLength(0);
  const pending = client.apply(original.command);
  expect(original.sent[0].message.sequence).toBe(1);
  original.sent[0].done(null);
  original.native.emit("message", original.response());
  await pending;
});

it.each(["no-response", "no-send-callback"])("bounds %s by one 10-second deadline without releasing roots", async missing => {
  const original = await fixture(), client = original.receive();
  const before = structuredClone(original.state);
  const pending = client.apply(original.command);
  const rejected = expect(pending).rejects.toThrow(/deadline/);
  if (missing === "no-response") original.sent[0].done(null);
  else original.native.emit("message", original.response());
  await vi.advanceTimersByTimeAsync(9999);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  original.sent[0].done(null);
  original.native.emit("message", original.response());
  await expect(client.apply(original.command)).rejects.toThrow(/deadline/);
  expect(original.state).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
  expect(original.native.send).toHaveBeenCalledTimes(1);
});

it("admits at most 1024 pending requests and restores only settled capacity", async () => {
  const original = await fixture(), client = original.receive();
  const pending = Array.from({ length: 1024 }, () => client.apply(original.command));
  const outcomes = Promise.allSettled(pending);
  await expect(client.apply(original.command)).rejects.toThrow(/pending request budget/);
  expect(original.sent).toHaveLength(1024);
  original.sent[0].done(null);
  original.native.emit("message", original.response(0));
  await pending[0];
  const next = client.apply(original.command);
  const last = Promise.allSettled([next]);
  expect(original.sent[1024].message.sequence).toBe(1025);
  original.native.emit("disconnect");
  expect((await outcomes).filter(outcome => outcome.status === "rejected")).toHaveLength(1023);
  expect((await last)[0].status).toBe("rejected");
  expect(vi.getTimerCount()).toBe(0);
});

it("refuses remote cancellation before dispatch and keeps both request and session roots held", async () => {
  const original = await fixture(), client = original.receive();
  const { leaseId, ...consumer } = original.command.receiver;
  original.state.leases[leaseId] = { kind: "application-consumer", consumer, components: [...original.command.request.components] };
  const before = structuredClone(original.state);
  await expect(client.apply({ kind: "cancel-unstarted-session", request: original.command.request,
    receiver: { consumer: original.command.receiver, components: original.command.request.components } })).rejects.toThrow(/effect-exclusion/);
  expect(original.sent).toHaveLength(0);
  expect(original.state).toEqual(before);
  const pending = client.apply(original.command);
  original.sent[0].done(null);
  original.native.emit("message", original.response());
  await pending;
});

it("rejects bounded original host failures only after their native send callback", async () => {
  const original = await fixture(), client = original.receive();
  const pending = client.apply(original.command);
  const rejected = expect(pending).rejects.toThrow("original reservation refused");
  const reply = original.response();
  delete reply.result;
  original.native.emit("message", { ...reply, ok: false, error: "original reservation refused" });
  expect(vi.getTimerCount()).toBe(1);
  original.sent[0].done(null);
  await rejected;
  await expect(client.apply(original.command)).rejects.toThrow("original reservation refused");
});
