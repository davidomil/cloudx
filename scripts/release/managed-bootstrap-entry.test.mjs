import { beforeEach, afterEach, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ actor: null, context: null }));
vi.mock("node:process", async () => {
  const { EventEmitter } = await import("node:events");
  model.actor = Object.assign(new EventEmitter(), { argv: [] });
  return { default: model.actor };
});
vi.mock("./bootstrap-entry.mjs", () => ({ runBootstrapHelper: async () => {
  model.context.step("receive original custody");
  expect(model.actor.listenerCount("message")).toBe(0);
  return model.context.original;
} }));
vi.mock("./installation-lock.mjs", () => ({ takeReceivedInstallationJournal: custody => {
  model.context.step("claim received journal");
  expect(custody).toBe(model.context.original.custody);
  return model.context.claimedJournal ?? model.context.original.journal;
} }));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: { read: async file => {
  model.context.step("read retained startup");
  expect(file).toBe("/source/startup.json");
  return model.context.startup;
} } }));
vi.mock("./host.mjs", () => ({ createManagedReleaseHost: async input => {
  model.context.step("compose received host");
  expect(input).toEqual({ startup: model.context.startup, originalAllocation: model.context.original });
  expect(input.originalAllocation).toBe(model.context.original);
  return { host: model.context.host, runtime: model.context.runtime };
} }));

async function fixture(failAt) {
  vi.resetModules();
  const entry = await import("./managed-bootstrap-entry.mjs");
  const reference = { operationId: "first", attempt: "attempt", transferId: "transfer" };
  const identity = { hostInstanceId: "original-C" };
  const transfer = { schema: 1, kind: "original-bootstrap", ...reference, stage: "helper-custody", deadlineMs: 1000,
    bootstrap: { topology: "managed-service-child" }, mutator: { epoch: 1, identity } };
  const context = { entry, reference, identity, transfer, trace: [], startup: Object.freeze({}),
    failure: Error("The managed fixture operation failed."), hooks: new Map(),
    step(name) { this.trace.push(name); this.hooks.get(name)?.(); if (name === failAt) throw this.failure; } };
  model.context = context;
  const actor = model.actor;
  actor.removeAllListeners();
  Object.assign(actor, { connected: true, channel: {}, pid: 702, ppid: 701, execPath: "/source/node",
    getuid: () => 1002, geteuid: () => 1002, argv: ["/source/node", "/source/managed-entry.mjs", "/source/startup.json"] });
  context.disconnect = () => { actor.connected = false; actor.channel = null; actor.emit("disconnect"); };
  context.native = Object.fromEntries(["claimMain", "restrictNotifications", "waitParentRetirement", "ready"].map(name =>
    [name, vi.fn(async () => { context.step(name); if (name === "waitParentRetirement") actor.ppid = 42; })]));
  context.host = {
    listen: vi.fn(async () => context.step("listen with admission closed")),
    prepareManagedBootstrap: vi.fn(async actual => {
      expect(actual).toEqual(reference);
      context.step("prepare ownership");
      transfer.stage = "ownership-committed";
    }),
    completeManagedBootstrap: vi.fn(async actual => { expect(actual).toEqual(reference); context.step("complete ownership"); }),
    close: vi.fn(),
  };
  context.runtime = { bridge: () => context.native };
  context.original = { custody: { identity }, reference,
    journal: { readExisting: read => read({ handoffs: { "original-bootstrap": transfer } }),
      assertOriginalMutator: vi.fn(() => context.step("verify prepared mutator")) } };
  actor.send = vi.fn(function(message, done) {
    expect(this).toBe(actor);
    context.step("send prepared acknowledgement");
    context.sent = structuredClone(message);
    if (context.send) return context.send(done);
    done();
    queueMicrotask(context.disconnect);
    return true;
  });
  return context;
}

beforeEach(() => { vi.useRealTimers(); });
afterEach(() => {
  vi.useRealTimers();
  expect(model.actor?.listenerCount("disconnect") ?? 0).toBe(0);
  expect(model.actor?.listenerCount("error") ?? 0).toBe(0);
});

it("exports the fixed original managed child entry", async () => {
  const entry = await import("./managed-bootstrap-entry.mjs");
  expect(entry.runManagedBootstrapHost).toBeTypeOf("function");
});

it("joins original prepared delivery, IPC closure and native parent retirement before readiness and final ownership", async () => {
  const context = await fixture();
  expect(await context.entry.runManagedBootstrapHost()).toBe(context.host);
  expect(context.trace).toEqual(["receive original custody", "claim received journal", "read retained startup", "compose received host",
    "claimMain", "restrictNotifications", "listen with admission closed", "prepare ownership", "verify prepared mutator",
    "send prepared acknowledgement", "waitParentRetirement", "ready", "complete ownership"]);
  expect(context.sent).toEqual({ type: "cloudx-managed-host-prepared", transfer: context.reference, mutator: context.transfer.mutator });
  expect(context.host.close).not.toHaveBeenCalled();
});

it("joins the successful local send callback even when A closes IPC before that callback", async () => {
  const context = await fixture();
  let sent;
  context.send = done => { context.disconnect(); sent = done; };
  const started = context.entry.runManagedBootstrapHost();
  await vi.waitFor(() => expect(sent).toBeTypeOf("function"));
  expect(context.native.waitParentRetirement).not.toHaveBeenCalled();
  sent();
  expect(await started).toBe(context.host);
});

it.each(["receive original custody", "claim received journal", "read retained startup", "compose received host", "claimMain",
  "restrictNotifications", "listen with admission closed", "prepare ownership", "verify prepared mutator", "send prepared acknowledgement",
  "waitParentRetirement", "ready", "complete ownership"])("preserves %s failure without replay, fallback or destructive cleanup", async step => {
  const context = await fixture(step);
  await expect(context.entry.runManagedBootstrapHost()).rejects.toBe(context.failure);
  expect(context.trace.at(-1)).toBe(step);
  expect(context.host.close).not.toHaveBeenCalled();
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/replay/);
  expect(context.trace.at(-1)).toBe(step);
});

it.each(["caller arguments", "absent channel", "disconnected channel", "extra argv", "relative path", "noncanonical path"])(
  "refuses %s before receiving custody", async scenario => {
    const context = await fixture();
    if (scenario === "absent channel") model.actor.channel = null;
    if (scenario === "disconnected channel") model.actor.connected = false;
    if (scenario === "extra argv") model.actor.argv.push("--override");
    if (scenario === "relative path") model.actor.argv[2] = "startup.json";
    if (scenario === "noncanonical path") model.actor.argv[2] = "/source/../startup.json";
    await expect(scenario === "caller arguments" ? context.entry.runManagedBootstrapHost({}) : context.entry.runManagedBootstrapHost())
      .rejects.toThrow(/fixed original/);
    expect(context.trace).toEqual([]);
  });

it.each(["channel", "send", "parent", "uid", "argv"])("refuses original %s drift before claiming MainPID", async changed => {
  const context = await fixture();
  context.hooks.set("compose received host", () => {
    if (changed === "channel") model.actor.channel = {};
    if (changed === "send") model.actor.send = () => {};
    if (changed === "parent") model.actor.ppid++;
    if (changed === "uid") model.actor.getuid = () => 1003;
    if (changed === "argv") model.actor.argv[2] = "/source/another-startup.json";
  });
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/original managed entry/);
  expect(context.native.claimMain).not.toHaveBeenCalled();
});

it("refuses an unrelated claimed journal before opening retained startup", async () => {
  const context = await fixture();
  context.claimedJournal = {};
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/exact original received journal/);
  expect(context.trace).toEqual(["receive original custody", "claim received journal"]);
});

it.each(["infinite deadline", "foreign reference", "old topology"])("refuses %s before constructing the host", async scenario => {
  const context = await fixture();
  if (scenario === "infinite deadline") context.transfer.deadlineMs = Infinity;
  if (scenario === "foreign reference") context.transfer.attempt = "foreign";
  if (scenario === "old topology") context.transfer.bootstrap.topology = "adopted";
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/finite received/);
  expect(context.native.claimMain).not.toHaveBeenCalled();
});

it("refuses parent closure during preparation and never sends prepared ownership", async () => {
  const context = await fixture();
  context.hooks.set("prepare ownership", context.disconnect);
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/disconnected before prepared/);
  expect(model.actor.send).not.toHaveBeenCalled();
  expect(context.native.ready).not.toHaveBeenCalled();
});

it("refuses an IPC error during preparation even when the mutating operation returns", async () => {
  const context = await fixture();
  context.hooks.set("prepare ownership", () => model.actor.emit("error", context.failure));
  await expect(context.entry.runManagedBootstrapHost()).rejects.toBe(context.failure);
  expect(model.actor.send).not.toHaveBeenCalled();
});

it("does not treat IPC closure as native proof that the original parent retired", async () => {
  const context = await fixture("waitParentRetirement");
  await expect(context.entry.runManagedBootstrapHost()).rejects.toBe(context.failure);
  expect(context.native.ready).not.toHaveBeenCalled();
  expect(context.host.completeManagedBootstrap).not.toHaveBeenCalled();
});

it("does not admit after a failed local send callback even if IPC already closed", async () => {
  const context = await fixture();
  context.send = done => { context.disconnect(); done(context.failure); };
  await expect(context.entry.runManagedBootstrapHost()).rejects.toBe(context.failure);
  expect(context.native.waitParentRetirement).not.toHaveBeenCalled();
});

it.each(["send callback", "original closure"])("bounds the pending %s with the remaining original deadline", async waiting => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const context = await fixture();
  context.send = done => { if (waiting === "original closure") done(); };
  const result = context.entry.runManagedBootstrapHost();
  const rejected = expect(result).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(1001);
  await rejected;
  expect(context.native.waitParentRetirement).not.toHaveBeenCalled();
  expect(context.host.close).not.toHaveBeenCalled();
});

it("does not reset the original deadline after a slow preparation step", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const context = await fixture();
  context.hooks.set("prepare ownership", () => vi.advanceTimersByTime(1001));
  await expect(context.entry.runManagedBootstrapHost()).rejects.toThrow(/deadline expired/);
  expect(model.actor.send).not.toHaveBeenCalled();
});
