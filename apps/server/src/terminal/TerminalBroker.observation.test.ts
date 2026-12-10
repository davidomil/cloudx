import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net, { type Socket } from "node:net";
import { PluginSessionMissingError } from "@cloudx/plugin-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DurableTerminalProcessFactory } from "./DurableTerminalProcess.js";
import { TerminalBroker } from "./TerminalBroker.js";
import { isTerminalRequest, isTerminalResponse, type TerminalBrokerAttachment, type TerminalBrokerObservation } from "./TerminalBrokerProtocol.js";
import type { TerminalExecutionBinding, TerminalProducer, TerminalSpawnOptions } from "./TerminalProcess.js";
import { TerminalScreen } from "./TerminalScreen.js";
import type { TerminalExit } from "./TerminalSupervisor.js";

vi.mock("node:net", () => ({ default: { createServer: vi.fn(() => ({ maxConnections: 0 })), createConnection: vi.fn() } }));
vi.mock("node:fs/promises", () => ({ default: {
  lstat: vi.fn(async (location: string) => ({
    isDirectory: () => !location.endsWith("broker.sock"),
    isSocket: () => location.endsWith("broker.sock"),
    uid: process.getuid!(), mode: location.endsWith("broker.sock") ? 0o600 : 0o700,
  })),
} }));

type Observation = TerminalBrokerObservation;

const sockets = new Set<MemorySocket>();
beforeEach(() => vi.clearAllMocks());
afterEach(() => { for (const socket of sockets) socket.destroy(); sockets.clear(); });

describe("read-only broker attachment observation", () => {
  it("accepts only a closed observation request", () => {
    expect(isTerminalRequest({ type: "observe" })).toBe(true);
    for (const extra of [{ sessionId: "tab" }, { ready: true }, { command: "shell" }, { snapshot: sample() }]) {
      expect(isTerminalRequest({ type: "observe", ...extra })).toBe(false);
    }
  });

  it("accepts the exact bounded response shape and refuses added disclosure fields", () => {
    expect(isTerminalResponse({ type: "observation", snapshot: sample() })).toBe(true);
    expect(isTerminalResponse({ type: "observation", snapshot: sample(), ready: true })).toBe(false);
    for (const extra of [{ command: "secret" }, { env: { TOKEN: "secret" } }, { output: "secret" }]) {
      const snapshot = sample();
      Object.assign(snapshot.allocations[0]!, extra);
      expect(isTerminalResponse({ type: "observation", snapshot })).toBe(false);
    }
  });

  it.each([
    (snapshot: Observation) => { snapshot.revision = -1; },
    (snapshot: Observation) => { snapshot.revision = Number.MAX_SAFE_INTEGER + 1; },
    (snapshot: Observation) => { snapshot.brokerInstanceId = ""; },
    (snapshot: Observation) => { snapshot.allocations[0]!.allocationId = ""; },
    (snapshot: Observation) => { snapshot.allocations[0]!.attachments.push({ ...snapshot.allocations[0]!.attachments[0]! }); },
    (snapshot: Observation) => { snapshot.allocations.push(structuredClone(snapshot.allocations[0]!)); },
    (snapshot: Observation) => { snapshot.allocations = Array.from({ length: 257 }, (_, index) => ({ ...structuredClone(snapshot.allocations[0]!), sessionId: `tab-${index}`, allocationId: `allocation-${index}` })); },
    (snapshot: Observation) => { Object.assign(snapshot.allocations[0]!.execution!, { command: "secret" }); },
  ])("refuses malformed, duplicate or excessive original facts (%#)", change => {
    const snapshot = sample();
    change(snapshot);
    expect(isTerminalResponse({ type: "observation", snapshot })).toBe(false);
  });

  it("round-trips an empty broker without launching or attaching a terminal", async () => {
    const { factory, spawn } = fixture();
    const first = await observe(factory);
    expect(first).toEqual({ brokerInstanceId: expect.any(String), revision: 0, stopping: false, allocations: [] });
    expect(await observe(factory)).toEqual(first);
    expect(spawn).not.toHaveBeenCalled();
    expect(observationRequests()).toEqual([{ type: "observe" }, { type: "observe" }]);
  });

  it("reports the original allocation and accepted execution without disclosing terminal contents", async () => {
    const { factory, spawn, producer } = fixture();
    const accepted = execution();
    await factory.spawn("private-command", ["private-argument"], options("tab", accepted));
    producer.data("private-terminal-output");
    const receivedOptions = spawn.mock.calls[0]![2]!;
    receivedOptions.execution!.executionId = "changed-after-original-acceptance";
    const snapshot = await observe(factory);
    expect(snapshot.allocations).toEqual([{
      sessionId: "tab", allocationId: expect.any(String), revision: expect.any(Number), state: "open",
      execution: accepted, attachments: [{ brokerInstanceId: snapshot.brokerInstanceId, sessionId: "tab", allocationId: expect.any(String),
        attachmentId: expect.any(String), revision: expect.any(Number), clientId: expect.any(String), requestId: expect.any(String), nonce: expect.any(String), execution: accepted, acknowledged: true }],
    }]);
    for (const secret of ["private-command", "private-argument", "private-working-directory", "private-token", "private-terminal-output"]) {
      expect(JSON.stringify(snapshot)).not.toContain(secret);
    }
    expect(producer.write).not.toHaveBeenCalled();
    expect(producer.resize).not.toHaveBeenCalled();
    expect(producer.kill).not.toHaveBeenCalled();
    expect(producer.terminate).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("returns detached snapshots and explicitly reports absent original execution", async () => {
    const { factory } = fixture();
    await factory.spawn("shell", [], options("tab"));
    const first = await observe(factory);
    expect(first.allocations[0]!.execution).toBeNull();
    const expected = structuredClone(first);
    first.allocations[0]!.allocationId = "caller-replacement";
    first.allocations[0]!.attachments.length = 0;
    expect(await observe(factory)).toEqual(expected);
  });

  it("preserves the exact original voice-planner owner and UUID attempt", async () => {
    const { factory, producer } = fixture();
    const accepted = plannerExecution();
    await factory.spawn("planner", [], options("planner", accepted));
    const snapshot = await observe(factory);
    expect(snapshot.allocations[0]!.execution).toEqual(accepted);
    expect(isTerminalResponse({ type: "observation", snapshot })).toBe(true);
    expect(producer.terminate).not.toHaveBeenCalled();
    expect(producer.write).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "original-attempt", "11111111-1111-1111-1111-11111111111z"])("refuses a voice-planner owner with an invalid original attempt %s", attemptId => {
    const snapshot = sample();
    snapshot.allocations[0]!.execution = plannerExecution();
    Object.assign(snapshot.allocations[0]!.execution!.owner!, { attemptId });
    expect(isTerminalResponse({ type: "observation", snapshot })).toBe(false);
  });

  it("preserves the original voice-context owner shape and refuses a planner attempt on that shape", () => {
    const snapshot = sample();
    const { attemptId: _attemptId, ...owner } = plannerExecution().owner;
    snapshot.allocations[0]!.execution!.owner = { ...owner, serviceId: "voice-context" };
    for (const attachment of snapshot.allocations[0]!.attachments) attachment.execution = structuredClone(snapshot.allocations[0]!.execution);
    expect(isTerminalResponse({ type: "observation", snapshot })).toBe(true);
    Object.assign(snapshot.allocations[0]!.execution!.owner, { attemptId: "11111111-1111-1111-1111-111111111111" });
    expect(isTerminalResponse({ type: "observation", snapshot })).toBe(false);
  });

  it("distinguishes a same-count replacement attachment on the original terminal", async () => {
    const { factory, spawn } = fixture();
    const original = await factory.spawn("shell", [], options("tab"));
    const before = await observe(factory);
    original.detach!();
    await factory.attach("tab");
    const after = await observe(factory);
    expect(after.brokerInstanceId).toBe(before.brokerInstanceId);
    expect(after.allocations[0]!.allocationId).toBe(before.allocations[0]!.allocationId);
    expect(after.allocations[0]!.attachments).toHaveLength(1);
    expect(after.allocations[0]!.attachments[0]!.attachmentId).not.toBe(before.allocations[0]!.attachments[0]!.attachmentId);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.allocations[0]!.revision).toBeGreaterThan(before.allocations[0]!.revision);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("distinguishes a same-count replacement terminal and a new broker instance", async () => {
    const { factory } = fixture();
    const original = await factory.spawn("shell", [], options("tab"));
    const before = await observe(factory);
    await original.terminate();
    await factory.spawn("shell", [], options("tab"));
    const after = await observe(factory);
    expect(after.allocations).toHaveLength(1);
    expect(after.allocations[0]!.allocationId).not.toBe(before.allocations[0]!.allocationId);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect((await observe(fixture().factory)).brokerInstanceId).not.toBe(before.brokerInstanceId);
  });

  it("reports the exact original allocation while its producer is still starting", async () => {
    let release!: (producer: TerminalProducer) => void;
    const { factory, spawn, producer } = fixture();
    spawn.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const opening = factory.spawn("shell", [], options("pending", execution()));
    void opening.catch(() => {});
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const pending = await observe(factory);
    expect(pending.allocations).toEqual([{
      sessionId: "pending", allocationId: expect.any(String), revision: expect.any(Number), state: "starting",
      execution: execution(), attachments: [],
    }]);
    release(producer);
    await opening;
    const opened = await observe(factory);
    expect(opened.allocations[0]!.allocationId).toBe(pending.allocations[0]!.allocationId);
    expect(opened.allocations[0]!.state).toBe("open");
  });

  it("retains an accepted producer whose original execution cannot supply a receipt", async () => {
    const { factory, spawn, producer } = fixture();
    const original = { ...execution(), command: "must-not-be-disclosed" };
    await expect(factory.spawn("shell", [], options("tab", original))).rejects.toThrow(/execution|receipt/i);
    await expect(observe(factory)).rejects.toThrow(/observation|execution|receipt/i);
    expect(spawn).toHaveBeenCalledOnce();
    expect(producer.terminate).not.toHaveBeenCalled();
    expect(producer.write).not.toHaveBeenCalled();
  });

  it.each([
    { type: "ready" },
    { type: "observation", snapshot: { ...sample(), ready: true } },
    { type: "observation", snapshot: { ...sample(), brokerInstanceId: "" } },
  ])("refuses an unrelated or invalid response without another terminal action (%#)", async response => {
    const direct = { spawn: vi.fn() };
    respondingConnection(response);
    await expect(observe(new DurableTerminalProcessFactory("/owned/broker.sock", direct))).rejects.toThrow(/observation|invalid|closed/i);
    expect(direct.spawn).not.toHaveBeenCalled();
    expect(observationRequests()).toEqual([{ type: "observe" }]);
  });
  it("captures the requested execution and command before socket validation awaits", async () => {
    const { factory, spawn } = fixture();
    const originalLstat = vi.mocked(fs.lstat).getMockImplementation()!;
    let release!: () => void;
    vi.mocked(fs.lstat).mockImplementationOnce(location => new Promise(resolve => {
      release = () => { void Promise.resolve(originalLstat(location)).then(resolve); };
    }));
    const requested = options("tab", execution());
    const accepted = structuredClone(requested);
    const opening = factory.spawn("original-command", ["original-argument"], requested);
    requested.execution!.executionId = "caller-replacement";
    requested.cwd = "/caller-replacement";
    requested.env.TOKEN = "caller-replacement";
    release();
    const terminal = await opening;
    expect(terminal.observeAttachment!().execution).toEqual(accepted.execution);
    expect(spawn).toHaveBeenCalledWith("original-command", ["original-argument"], accepted);
  });

  it("joins the original acknowledged client to the exact broker allocation and rejects detached copies", async () => {
    const { factory } = fixture();
    const terminal = await factory.spawn("shell", [], options("tab", execution()));
    const original = terminal.observeAttachment!();
    const broker = await observe(factory);
    expect(broker.allocations[0]!.attachments).toEqual([{ ...original, acknowledged: true }]);
    original.nonce = "caller-copy";
    expect(terminal.observeAttachment!().nonce).not.toBe("caller-copy");
    terminal.detach!();
    expect(() => terminal.observeAttachment!()).toThrow(/original|closed|acknowledged/);
  });

  it.each(["clientId", "requestId", "sessionId", "execution"] as const)("rejects a foreign ready %s before returning a terminal", async key => {
    handshakeConnection(attachment => {
      if (key === "execution") attachment.execution = { ...execution(), executionId: "foreign" };
      else attachment[key] = "foreign";
    });
    const factory = new DurableTerminalProcessFactory("/owned/broker.sock", { spawn: vi.fn() });
    await expect(factory.spawn("shell", [], options("tab", execution()))).rejects.toThrow(/foreign|invalid/);
  });

  it("does not return a ready terminal until the original broker acknowledges the exact client ACK", async () => {
    const handshake = handshakeConnection(undefined, attachment => { attachment.nonce = "foreign"; });
    const factory = new DurableTerminalProcessFactory("/owned/broker.sock", { spawn: vi.fn() });
    await expect(factory.spawn("shell", [], options("tab", execution()))).rejects.toThrow(/foreign|drifting/);
    expect(handshake.requests.filter(value => value.type === "acknowledge")).toHaveLength(1);
  });

  it("keeps failed original attachment disposal sticky in broker observation", async () => {
    const originalAttach = TerminalScreen.prototype.attach;
    const failure = new Error("original screen detach failed");
    let subscriptions = 0;
    const attach = vi.spyOn(TerminalScreen.prototype, "attach").mockImplementation(async function (this: TerminalScreen, listener) {
      const result = await originalAttach.call(this, listener);
      return ++subscriptions === 2 ? { ...result, dispose: () => { throw failure; } } : result;
    });
    try {
      const { factory, broker } = fixture();
      const terminal = await factory.spawn("shell", [], options("tab", execution()));
      terminal.detach!();
      expect(() => broker.observation()).toThrow(failure);
      await expect(factory.observe()).rejects.toMatchObject({
        message: "The original terminal broker observation failed: original screen detach failed",
        cause: { message: "original screen detach failed" },
      });
      expect(() => broker.observation()).toThrow(failure);
    } finally { attach.mockRestore(); }
  });

  it("keeps a missing attach local while the original acknowledged terminal stays current", async () => {
    const { factory, broker, spawn, producer } = fixture();
    const terminal = await factory.spawn("shell", [], options("tab", execution()));
    const before = broker.observation();
    await expect(factory.attach("missing")).rejects.toThrow(/unavailable/);
    expect(() => broker.observation()).not.toThrow();
    expect(await factory.observe()).toEqual(before);
    const { acknowledged: _acknowledged, ...original } = before.allocations[0]!.attachments[0]!;
    expect(terminal.observeAttachment!()).toEqual(original);
    expect(spawn).toHaveBeenCalledOnce();
    expect(producer.terminate).not.toHaveBeenCalled();
  });

  it("keeps a possibly dispatched producer failure sticky even when it reports a missing session", async () => {
    const { factory, broker, spawn } = fixture();
    const failure = new PluginSessionMissingError("producer dispatch is unresolved");
    spawn.mockRejectedValueOnce(failure);
    await expect(factory.spawn("shell", [], options("tab", execution()))).rejects.toThrow();
    expect(() => broker.observation()).toThrow(failure);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, false, 0, ""])("retains primitive cleanup rejection %s and subsequent errors in order", async reason => {
    const originalAttach = TerminalScreen.prototype.attach;
    const later = new Error("later original cleanup failed");
    let subscriptions = 0;
    const attach = vi.spyOn(TerminalScreen.prototype, "attach").mockImplementation(async function (this: TerminalScreen, listener) {
      const result = await originalAttach.call(this, listener);
      const subscription = ++subscriptions;
      return subscription > 1 ? { ...result, dispose() { throw subscription === 2 ? reason : later; } } : result;
    });
    try {
      const { factory, broker } = fixture();
      const first = await factory.spawn("shell", [], options("tab", execution()));
      const second = await factory.attach("tab");
      first.detach!();
      let refused = false;
      try { broker.observation(); } catch (error) { refused = true; expect(error).toBe(reason); }
      expect(refused).toBe(true);
      second.detach!();
      try { broker.observation(); throw new Error("observation must refuse"); }
      catch (error) {
        if (!(error instanceof AggregateError)) throw error;
        expect(error.errors).toEqual([reason, later]);
      }
    } finally { attach.mockRestore(); }
  });

  it("creates the broker passive and opens admission only once on the original object", async () => {
    const producer = new MemoryTerminal();
    const spawn = vi.fn(async () => producer);
    const broker = new TerminalBroker("/owned/broker.sock", { spawn }, 1024, { passive: true });
    const accept = vi.mocked(net.createServer).mock.calls.at(-1)![0] as (socket: Socket) => void;
    vi.mocked(net.createConnection).mockImplementation(() => connection(accept));
    const factory = new DurableTerminalProcessFactory("/owned/broker.sock", { spawn });
    await expect(factory.spawn("shell", [], options("tab", execution()))).rejects.toThrow(/admission is closed/);
    expect(spawn).not.toHaveBeenCalled();
    expect(await factory.observe()).toEqual(broker.observation());
    broker.activateAdmission();
    await factory.spawn("shell", [], options("tab", execution()));
    expect(spawn).toHaveBeenCalledOnce();
    expect(broker.identity().admissionOpen).toBe(true);
    broker.closeAdmission();
    expect(() => broker.activateAdmission()).toThrow(/passive/);
    expect(broker.identity().admissionOpen).toBe(false);
  });

  it("makes a replayed broker receipt sticky on the original connection", async () => {
    const handshake = handshakeConnection();
    const factory = new DurableTerminalProcessFactory("/owned/broker.sock", { spawn: vi.fn() });
    const terminal = await factory.spawn("shell", [], options("tab", execution()));
    handshake.server!.write(JSON.stringify({ type: "attached", attachment: terminal.observeAttachment!() }) + "\n");
    await Promise.resolve();
    expect(() => terminal.observeAttachment!()).toThrow(/replayed|closed/);
    expect(() => terminal.write("no replay")).toThrow(/replayed|closed/);
  });


});

function observe(factory: DurableTerminalProcessFactory): Promise<Observation> {
  return (factory as DurableTerminalProcessFactory & { observe(): Promise<Observation> }).observe();
}

function fixture() {
  const producer = new MemoryTerminal();
  const spawn = vi.fn(async (_command: string, _args: string[], _options: TerminalSpawnOptions): Promise<TerminalProducer> => producer);
  const broker = new TerminalBroker("/owned/broker.sock", { spawn });
  const accept = vi.mocked(net.createServer).mock.calls.at(-1)![0] as (socket: Socket) => void;
  vi.mocked(net.createConnection).mockImplementation(() => connection(accept));
  return { factory: new DurableTerminalProcessFactory("/owned/broker.sock", { spawn }), producer, spawn, broker };
}


function handshakeConnection(changeReady?: (attachment: TerminalBrokerAttachment) => void, changeAttached?: (attachment: TerminalBrokerAttachment) => void) {
  const state: { server?: MemorySocket; requests: Array<{ type: string }> } = { requests: [] };
  vi.mocked(net.createConnection).mockImplementation(() => connection(socket => {
    state.server = socket as unknown as MemorySocket;
    let original: TerminalBrokerAttachment;
    socket.on("data", raw => {
      const request = JSON.parse(String(raw));
      state.requests.push(request);
      if (request.type === "spawn" || request.type === "attach") {
        original = { ...sample().allocations[0]!.attachments[0]!, clientId: request.clientId, requestId: request.requestId, sessionId: request.sessionId };
        delete (original as TerminalBrokerAttachment & { acknowledged?: boolean }).acknowledged;
        const ready = structuredClone(original); changeReady?.(ready);
        socket.write(JSON.stringify({ type: "screen", data: "", cols: 80, rows: 24, complete: true }) + "\n");
        socket.write(JSON.stringify({ type: "ready", attachment: ready }) + "\n");
      } else if (request.type === "acknowledge") {
        const attached = structuredClone(original); changeAttached?.(attached);
        socket.write(JSON.stringify({ type: "attached", attachment: attached }) + "\n");
      }
    });
  }));
  return state;
}

function respondingConnection(response: unknown) {
  vi.mocked(net.createConnection).mockImplementation(() => connection(socket => {
    socket.once("data", () => socket.end(JSON.stringify(response) + "\n"));
  }));
}

function connection(accept: (socket: Socket) => void): Socket {
  const client = new MemorySocket(), server = new MemorySocket();
  client.peer = server;
  server.peer = client;
  accept(server as unknown as Socket);
  queueMicrotask(() => client.emit("connect"));
  return client as unknown as Socket;
}

function observationRequests() {
  return [...sockets].flatMap(socket => socket.sent).map(line => JSON.parse(line)).filter(value => value.type === "observe");
}

function execution(): TerminalExecutionBinding {
  return { executionId: "original-execution", directory: "/owned/execution", bootId: "original-boot", pidNamespace: "original-namespace",
    owner: { workerId: "original-worker", attemptId: "original-attempt", tabId: "tab" } };
}

function plannerExecution() {
  return { ...execution(), owner: {
    kind: "service", serviceId: "voice-planner", lifecycleInstanceId: "11111111-1111-1111-1111-111111111111",
    lifecycleGeneration: "generation-1", taskId: "22222222-2222-2222-2222-222222222222",
    voiceRequestId: "33333333-3333-3333-3333-333333333333", attemptId: "44444444-4444-4444-4444-444444444444",
  } } satisfies TerminalExecutionBinding;
}

function options(sessionId: string, acceptedExecution?: TerminalExecutionBinding): TerminalSpawnOptions {
  return { cwd: "/private-working-directory", env: { TOKEN: "private-token" }, cols: 80, rows: 24, sessionId,
    ...(acceptedExecution ? { execution: acceptedExecution } : {}) };
}

function sample(): Observation {
  return { brokerInstanceId: "original-broker", revision: 2, stopping: false,
    allocations: [{ sessionId: "tab", allocationId: "original-allocation", revision: 2, state: "open", execution: execution(),
      attachments: [{ brokerInstanceId: "original-broker", sessionId: "tab", allocationId: "original-allocation", attachmentId: "original-attachment", revision: 2, clientId: "original-client", requestId: "original-request", nonce: "original-nonce", execution: execution(), acknowledged: true }] }] };
}

class MemorySocket extends EventEmitter {
  peer?: MemorySocket;
  destroyed = false;
  writableLength = 0;
  readonly sent: string[] = [];
  constructor() { super(); sockets.add(this); }
  setEncoding() { return this; }
  setTimeout() { return this; }
  write(data: string) {
    this.sent.push(data);
    queueMicrotask(() => { if (!this.peer?.destroyed) this.peer?.emit("data", data); });
    return true;
  }
  end(data?: string) {
    if (data) this.write(data);
    queueMicrotask(() => this.destroy());
    return this;
  }
  destroy() {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.emit("close");
    this.peer?.destroy();
    return this;
  }
}

class MemoryTerminal implements TerminalProducer {
  data = (_data: string) => {};
  exit = (_event: TerminalExit) => {};
  onData(listener: (data: string) => void) { this.data = listener; return () => {}; }
  onExit(listener: (event: TerminalExit) => void) { this.exit = listener; return () => {}; }
  write = vi.fn();
  resize = vi.fn();
  kill = vi.fn();
  pauseOutput = vi.fn();
  resumeOutput = vi.fn();
  terminate = vi.fn(async () => { this.exit({ exitCode: 0 }); });
}
