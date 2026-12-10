import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

const source = vi.hoisted(() => ({ spawn: vi.fn(), actualSpawn: undefined }));
vi.mock("node:child_process", async original => {
  const actual = await original();
  source.actualSpawn = actual.spawn;
  return { ...actual, spawn: source.spawn };
});
import { spawnOriginalChild } from "./original-child.mjs";
import { ManagedRoleStartupExchange } from "./managed-role-startup-exchange.mjs";

const reference = () => ({ operationId: "inert-role-operation", role: "web", allocationId: "11111111-1111-1111-1111-111111111111" });
const allocationDigest = "sha256:" + "a".repeat(64);
const executionId = "22222222-2222-2222-2222-222222222222";
const processIdentity = "33333333-3333-3333-3333-333333333333:12";
const instanceId = "44444444-4444-4444-4444-444444444444";
const listening = () => ({ type: "managed-role-listening", schema: 1 });
const placed = (changes = {}) => ({ type: "cloudx-role-placed", schema: 1, reference: reference(), allocationDigest, executionId, ...changes });
const description = pid => ({ allocation: { schema: 1, ...reference(), allocationDigest, endpoint: "/inert/role.sock",
  stage: "dispatched", placement: { fixture: "not-scope-authority" } },
execution: { executionId, pid, identity: processIdentity, bootId: processIdentity.split(":")[0], pidNamespace: "pid:[123]",
  owner: { kind: "installation", hostInstanceId: instanceId, operationId: reference().operationId, attemptId: executionId } } });
const ready = (pid, changes = {}) => ({ type: "cloudx-role-ready", allocationDigest, endpoint: "/inert/role.sock",
  instanceId, pid, processIdentity, ...changes });
const exchanges = [];
const realChildren = [];

function modeledChild() {
  const child = Object.assign(new EventEmitter(), { pid: 123, connected: true, channel: {}, exitCode: null, signalCode: null,
    killed: false, sends: [], kill: vi.fn(), disconnect: vi.fn(), unref: vi.fn() });
  child.send = vi.fn((frame, callback) => { child.sends.push({ frame, callback }); return true; });
  return child;
}

function fixture(changes = {}) {
  const child = spawnOriginalChild("inert-modeled-node", [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const input = { child, reference: reference(), allocationDigest, executionId, ...changes };
  const exchange = new ManagedRoleStartupExchange(input);
  exchanges.push(exchange);
  return { child, exchange, input };
}

async function atPlaced() {
  const { child, exchange, input } = fixture();
  child.emit("message", listening());
  await exchange.waitListening();
  const waiting = exchange.place();
  child.emit("message", placed());
  child.sends[0].callback(null);
  await waiting;
  return { child, exchange, input };
}

async function completed() {
  const { child, exchange } = await atPlaced();
  const { allocation, execution } = description(child.pid);
  const starting = exchange.start(allocation, execution);
  child.emit("message", ready(child.pid));
  child.sends[1].callback(null);
  await starting;
  return { child, exchange };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  source.spawn.mockImplementation(modeledChild);
});
afterEach(async () => {
  for (const exchange of exchanges.splice(0)) exchange.close?.();
  vi.useRealTimers();
  for (const { child, finished } of realChildren.splice(0)) {
    if (child.connected) child.disconnect();
    await finished;
  }
  vi.restoreAllMocks();
});

it("captures the original child and every observer before the first await", () => {
  const { child, exchange } = fixture();
  for (const event of ["message", "error", "exit", "disconnect"]) expect(child.listenerCount(event)).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  exchange.assertCurrent();
});

it("does not recapture an already owned child even after the first exchange closes", () => {
  const { child, exchange } = fixture();
  exchange.close();
  expect(() => new ManagedRoleStartupExchange({ child, reference: reference(), allocationDigest, executionId })).toThrow();
  expect(child.eventNames()).toEqual([]);
});

it.each(["web", "lifecycle", "broker"])("correlates %s without interpreting placement or application authority", async role => {
  const expected = { ...reference(), role };
  const { child, exchange } = fixture({ reference: expected });
  child.emit("message", listening());
  const pending = exchange.place();
  expect(child.sends[0].frame.reference).toEqual(expected);
  child.emit("message", placed({ reference: expected }));
  child.sends[0].callback(null);
  await pending;
});

it.each([undefined, {}, { child: modeledChild(), reference: reference(), allocationDigest, executionId }])(
  "rejects absent or structurally reconstructed original-child input %s", input => {
    expect(() => new ManagedRoleStartupExchange(input)).toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

it.each(["extra", "reference-extra", "operationId", "role", "allocationId", "allocationDigest", "executionId", "getter"])(
  "rejects invalid closed constructor %s before owning listeners or a deadline", kind => {
    const child = spawnOriginalChild("inert-modeled-node", [], {});
    const input = { child, reference: reference(), allocationDigest, executionId };
    if (kind === "extra") input.approved = true;
    if (kind === "reference-extra") input.reference.scope = true;
    if (kind === "operationId") input.reference.operationId = "";
    if (kind === "role") input.reference.role = "other";
    if (kind === "allocationId") input.reference.allocationId = "invalid";
    if (kind === "allocationDigest") input.allocationDigest += "\n";
    if (kind === "executionId") input.executionId = "";
    if (kind === "getter") Object.defineProperty(input, "executionId", { get: () => executionId });
    expect(() => new ManagedRoleStartupExchange(input)).toThrow();
    expect(child.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

it.each(["pid", "channel", "send", "connected", "exitCode", "signalCode", "killed"])("requires current original child %s", field => {
  const child = spawnOriginalChild("inert-modeled-node", [], {});
  child[field] = { pid: 0, channel: undefined, send: undefined, connected: false, exitCode: 0, signalCode: "SIGTERM", killed: true }[field];
  expect(() => new ManagedRoleStartupExchange({ child, reference: reference(), allocationDigest, executionId })).toThrow();
  expect(child.eventNames()).toEqual([]);
});

it("snapshots constructor data and sends only the exact place/start frames", async () => {
  const { child, exchange, input } = fixture();
  input.reference.operationId = "mutated";
  input.allocationDigest = "changed";
  input.executionId = "changed";
  child.emit("message", listening());
  await exchange.waitListening();
  const placing = exchange.place();
  expect(child.sends[0].frame).toEqual({ ...placed(), type: "cloudx-role-place" });
  child.sends[0].callback(null);
  child.emit("message", placed());
  await placing;
  const { allocation, execution } = description(child.pid);
  const starting = exchange.start(allocation, execution);
  allocation.endpoint = "/changed";
  execution.identity = "changed";
  expect(child.sends[1].frame).toEqual({ type: "cloudx-role-start", ...description(child.pid) });
  child.sends[1].callback(null);
  const response = ready(child.pid);
  child.emit("message", response);
  const receipt = await starting;
  expect(receipt).toEqual(response);
  expect(receipt).not.toBe(response);
  expect(Object.isFrozen(receipt)).toBe(true);
  expect(child.send.mock.calls.every(call => call.length === 2 && typeof call[1] === "function")).toBe(true);
});

it("leaves unrelated application/control messages and handles to original handlers", async () => {
  const { child, exchange } = fixture();
  const application = vi.fn();
  child.on("message", application);
  for (const frame of [{ type: "application-dependency-request" }, { type: "cloudx-role-admit" }, null, "unrelated"])
    child.emit("message", frame, { applicationHandle: true });
  expect(application).toHaveBeenCalledTimes(4);
  child.emit("message", listening());
  await exchange.waitListening();
  exchange.assertCurrent();
  expect(child.sends).toEqual([]);
});

it.each(["error", "exit", "disconnect"])("captures early %s failure before any waiter and preserves the first cause", async event => {
  const { child, exchange } = fixture();
  const failure = new Error("inert original child error");
  child.emit(event, failure);
  child.emit("error", new Error("later error"));
  const rejected = await exchange.waitListening().catch(error => error);
  expect(rejected).toBeInstanceOf(Error);
  if (event === "error") expect(rejected).toBe(failure);
  expect(() => exchange.assertCurrent()).toThrow(rejected);
  expect(child.sends).toEqual([]);
});

it.each(["cloudx-role-placed", "cloudx-role-ready", "cloudx-role-place", "cloudx-role-start"])(
  "refuses out-of-order or wrong-direction startup %s", async type => {
    const { child, exchange } = fixture();
    child.emit("message", { type });
    await expect(exchange.waitListening()).rejects.toThrow();
  });

it.each(["extra", "schema", "handle"])("rejects invalid listening %s", async kind => {
  const { child, exchange } = fixture();
  child.emit("message", { ...listening(), ...(kind === "extra" ? { approved: true } : kind === "schema" ? { schema: 2 } : {}) },
    kind === "handle" ? {} : undefined);
  await expect(exchange.waitListening()).rejects.toThrow();
});

it("place cannot precede listening and cannot be replayed", async () => {
  const first = fixture();
  await expect(first.exchange.place()).rejects.toThrow();
  first.child.emit("message", listening());
  await expect(first.exchange.waitListening()).rejects.toThrow();
  const { child, exchange } = await atPlaced();
  await expect(exchange.place()).rejects.toThrow();
  expect(child.sends).toHaveLength(1);
  expect(() => exchange.assertCurrent()).toThrow();
});

it.each(["captured", "listening", "placing"])("start cannot precede completed placement transport in %s", async phase => {
  const { child, exchange } = fixture();
  if (phase !== "captured") child.emit("message", listening());
  if (phase === "placing") exchange.place().catch(() => undefined);
  const { allocation, execution } = description(child.pid);
  await expect(exchange.start(allocation, execution)).rejects.toThrow();
  expect(child.sends.every(({ frame }) => frame.type !== "cloudx-role-start")).toBe(true);
});

it.each(["extra", "schema", "reference", "digest", "execution", "handle"])("rejects foreign or invalid placed %s", async kind => {
  const { child, exchange } = fixture();
  child.emit("message", listening());
  const placing = exchange.place();
  const frame = placed();
  if (kind === "extra") frame.nativeApproved = true;
  if (kind === "schema") frame.schema = 2;
  if (kind === "reference") frame.reference.role = "broker";
  if (kind === "digest") frame.allocationDigest = "sha256:" + "b".repeat(64);
  if (kind === "execution") frame.executionId = instanceId;
  child.emit("message", frame, kind === "handle" ? {} : undefined);
  child.sends[0].callback(null);
  await expect(placing).rejects.toThrow();
});

it.each(["place", "start"])("retains an early %s response but joins local send success first", async stage => {
  const { child, exchange } = stage === "start" ? await atPlaced() : fixture();
  if (stage === "place") child.emit("message", listening());
  const input = description(child.pid);
  const pending = stage === "place" ? exchange.place() : exchange.start(input.allocation, input.execution);
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  child.emit("message", stage === "place" ? placed() : ready(child.pid));
  await Promise.resolve();
  expect(settled).toBe(false);
  child.sends.at(-1).callback(null);
  await pending;
  expect(settled).toBe(true);
});

it.each(["place", "start"])("fails %s on callback error even after an original correlated response", async stage => {
  const value = stage === "start" ? await atPlaced() : fixture();
  const { child, exchange } = value;
  if (stage === "place") child.emit("message", listening());
  const input = description(child.pid);
  const pending = stage === "place" ? exchange.place() : exchange.start(input.allocation, input.execution);
  child.emit("message", stage === "place" ? placed() : ready(child.pid));
  const failure = new Error("inert send callback failed");
  child.sends.at(-1).callback(failure);
  await expect(pending).rejects.toBe(failure);
  expect(() => exchange.assertCurrent()).toThrow(failure);
});

it("treats false send return as flow control, without retrying or consuming before callback", async () => {
  const { child, exchange } = fixture();
  child.send.mockImplementation((frame, callback) => { child.sends.push({ frame, callback }); return false; });
  child.emit("message", listening());
  const pending = exchange.place();
  child.emit("message", placed());
  child.sends[0].callback(null);
  await pending;
  expect(child.send).toHaveBeenCalledTimes(1);
});

it("retains a synchronous send throw and never redispatches", async () => {
  const { child, exchange } = fixture();
  const failure = new Error("inert send throw");
  child.send.mockImplementation(() => { throw failure; });
  child.emit("message", listening());
  await expect(exchange.place()).rejects.toBe(failure);
  expect(child.send).toHaveBeenCalledTimes(1);
});

it("does not report success if send throws after a synchronous response and callback", async () => {
  const { child, exchange } = fixture();
  const failure = new Error("send threw after callback");
  child.send.mockImplementation((_frame, callback) => {
    child.emit("message", placed());
    callback(null);
    throw failure;
  });
  child.emit("message", listening());
  await expect(exchange.place()).rejects.toBe(failure);
  expect(() => exchange.assertCurrent()).toThrow(failure);
});

it.each(["place", "start"])("rejects a duplicate %s response while its send callback is pending", async phase => {
  const { child, exchange } = phase === "start" ? await atPlaced() : fixture();
  if (phase === "place") child.emit("message", listening());
  const input = description(child.pid);
  const pending = phase === "place" ? exchange.place() : exchange.start(input.allocation, input.execution);
  const frame = phase === "place" ? placed() : ready(child.pid);
  child.emit("message", frame);
  child.emit("message", structuredClone(frame));
  child.sends.at(-1).callback(null);
  await expect(pending).rejects.toThrow();
});

it("rejects ready before placement transport completes even if placed was received", async () => {
  const { child, exchange } = fixture();
  child.emit("message", listening());
  const pending = exchange.place();
  child.emit("message", placed());
  child.emit("message", ready(child.pid));
  child.sends[0].callback(null);
  await expect(pending).rejects.toThrow();
});

it("never sends a second start after completed readiness", async () => {
  const { child, exchange } = await completed();
  const input = description(child.pid);
  await expect(exchange.start(input.allocation, input.execution)).rejects.toThrow();
  expect(child.sends).toHaveLength(2);
});

it.each(["allocation", "execution", "pid", "identity", "endpoint"])("rejects mismatched start %s without sending", async kind => {
  const { child, exchange } = await atPlaced();
  const { allocation, execution } = description(child.pid);
  if (kind === "allocation") allocation.allocationId = instanceId;
  if (kind === "execution") execution.executionId = instanceId;
  if (kind === "pid") execution.pid++;
  if (kind === "identity") execution.identity = "";
  if (kind === "endpoint") allocation.endpoint = "";
  await expect(exchange.start(allocation, execution)).rejects.toThrow();
  expect(child.sends).toHaveLength(1);
});

it.each(["extra", "digest", "endpoint", "pid", "identity", "instance", "handle"])("rejects invalid ready %s", async kind => {
  const { child, exchange } = await atPlaced();
  const { allocation, execution } = description(child.pid);
  const pending = exchange.start(allocation, execution);
  const frame = ready(child.pid);
  if (kind === "extra") frame.approved = true;
  if (kind === "digest") frame.allocationDigest = "changed";
  if (kind === "endpoint") frame.endpoint = "/foreign.sock";
  if (kind === "pid") frame.pid++;
  if (kind === "identity") frame.processIdentity = "changed";
  if (kind === "instance") frame.instanceId = "not-an-instance";
  child.emit("message", frame, kind === "handle" ? {} : undefined);
  child.sends[1].callback(null);
  await expect(pending).rejects.toThrow();
});

it.each(["listening", "placed", "ready"])("retains duplicate %s detection after complete until close", async type => {
  const { child, exchange } = await completed();
  await vi.advanceTimersByTimeAsync(60000);
  exchange.assertCurrent();
  expect(vi.getTimerCount()).toBe(0);
  child.emit("message", type === "listening" ? listening() : type === "placed" ? placed() : ready(child.pid));
  expect(() => exchange.assertCurrent()).toThrow();
});

it.each(["listening", "placing", "starting"])("expires the single construction budget in %s without resetting it", async phase => {
  const { child, exchange } = fixture();
  const listeningWait = exchange.waitListening();
  listeningWait.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(6000);
  let pending = listeningWait;
  if (phase !== "listening") {
    child.emit("message", listening());
    pending = exchange.place();
    pending.catch(() => undefined);
    if (phase === "starting") {
      child.emit("message", placed());
      child.sends[0].callback(null);
      await pending;
      const input = description(child.pid);
      pending = exchange.start(input.allocation, input.execution);
      pending.catch(() => undefined);
    }
  }
  await vi.advanceTimersByTimeAsync(3999);
  exchange.assertCurrent();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).rejects.toThrow(/deadline|timed out/i);
  expect(() => exchange.assertCurrent()).toThrow();
});

it("charges synchronous listener setup against the original constructor deadline", async () => {
  const child = spawnOriginalChild("inert-modeled-node", [], {});
  vi.spyOn(child, "on").mockImplementation(function(event, listener) {
    vi.advanceTimersByTime(100);
    return EventEmitter.prototype.on.call(this, event, listener);
  });
  const exchange = new ManagedRoleStartupExchange({ child, reference: reference(), allocationDigest, executionId });
  exchanges.push(exchange);
  let settled = false;
  const waiting = exchange.waitListening();
  waiting.catch(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(9600);
  expect(settled).toBe(true);
  await expect(waiting).rejects.toThrow(/deadline/);
});

it("retains a repeated original send callback failure after successful completion", async () => {
  const { child, exchange } = await completed();
  child.sends[1].callback(null);
  expect(() => exchange.assertCurrent()).toThrow(/callback repeated/);
});

it.each(["pid", "channel", "send", "connected", "exitCode", "signalCode", "killed"])("makes retained child %s drift sticky even after restoration", field => {
  const { child, exchange } = fixture();
  const original = child[field];
  child[field] = { pid: 124, channel: {}, send: () => {}, connected: false, exitCode: 0, signalCode: "SIGTERM", killed: true }[field];
  const failure = (() => { try { exchange.assertCurrent(); } catch (error) { return error; } })();
  expect(failure).toBeInstanceOf(Error);
  child[field] = original;
  expect(() => exchange.assertCurrent()).toThrow(failure);
});

it("rejects mutation of the original retained response while callback completion is pending", async () => {
  const { child, exchange } = fixture();
  child.emit("message", listening());
  const pending = exchange.place();
  const frame = placed();
  child.emit("message", frame);
  frame.reference.operationId = "changed";
  child.sends[0].callback(null);
  await expect(pending).rejects.toThrow();
  frame.reference.operationId = reference().operationId;
  expect(() => exchange.assertCurrent()).toThrow();
});

it("cleans only its listeners/deadline, never kills, disconnects, adopts or unrefs the child", async () => {
  const child = spawnOriginalChild("inert-modeled-node", [], {});
  const existing = new Map(["message", "error", "exit", "disconnect"].map(event => [event, vi.fn()]));
  for (const [event, handler] of existing) child.on(event, handler);
  const exchange = new ManagedRoleStartupExchange({ child, reference: reference(), allocationDigest, executionId });
  exchanges.push(exchange);
  const pending = exchange.waitListening();
  exchange.close();
  exchange.close();
  await expect(pending).rejects.toThrow(/closed/i);
  for (const [event, handler] of existing) expect(child.listeners(event)).toEqual([handler]);
  expect(vi.getTimerCount()).toBe(0);
  expect(child.kill).not.toHaveBeenCalled();
  expect(child.disconnect).not.toHaveBeenCalled();
  expect(child.unref).not.toHaveBeenCalled();
});

it("exchanges exact frames over a real inert original Node child IPC without scope authority", async () => {
  vi.useRealTimers();
  source.spawn.mockImplementation(source.actualSpawn);
  const child = spawnOriginalChild(process.execPath, ["--max-old-space-size=1536", fileURLToPath(new URL("./fixtures/managed-role-startup-exchange.mjs", import.meta.url))],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], shell: false, env: {} });
  const exchange = new ManagedRoleStartupExchange({ child, reference: reference(), allocationDigest, executionId });
  exchanges.push(exchange);
  const finished = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 ? resolve() : reject(new Error("Inert child exit: " + code))); });
  finished.catch(() => undefined);
  realChildren.push({ child, finished });
  await exchange.waitListening();
  await exchange.place();
  const input = description(child.pid);
  expect(await exchange.start(input.allocation, input.execution)).toEqual(ready(child.pid));
  exchange.assertCurrent();
  exchange.close();
});
