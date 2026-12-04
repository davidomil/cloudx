import { EventEmitter } from "node:events";
import net, { type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DurableTerminalProcessFactory } from "./DurableTerminalProcess.js";
import { TerminalBroker } from "./TerminalBroker.js";
import { isTerminalRequest, isTerminalResponse } from "./TerminalBrokerProtocol.js";
import type { TerminalExecutionBinding, TerminalProducer, TerminalSpawnOptions } from "./TerminalProcess.js";
import type { TerminalExit } from "./TerminalSupervisor.js";

vi.mock("node:net", () => ({ default: { createServer: vi.fn(() => ({ maxConnections: 0 })), createConnection: vi.fn() } }));
vi.mock("node:fs/promises", () => ({ default: {
  lstat: vi.fn(async (location: string) => ({
    isDirectory: () => !location.endsWith("broker.sock"),
    isSocket: () => location.endsWith("broker.sock"),
    uid: process.getuid!(), mode: location.endsWith("broker.sock") ? 0o600 : 0o700,
  })),
} }));

interface Observation {
  brokerInstanceId: string;
  revision: number;
  stopping: boolean;
  allocations: Array<{
    sessionId: string;
    allocationId: string;
    revision: number;
    state: "starting" | "open" | "exited" | "terminating";
    execution: TerminalExecutionBinding | null;
    attachments: Array<{ attachmentId: string; revision: number }>;
  }>;
}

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
      execution: accepted, attachments: [{ attachmentId: expect.any(String), revision: expect.any(Number) }],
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

  it("refuses an unrepresentable original execution without changing spawn acceptance", async () => {
    const { factory, spawn, producer } = fixture();
    const original = { ...execution(), command: "must-not-be-disclosed" };
    await factory.spawn("shell", [], options("tab", original));
    await expect(observe(factory)).rejects.toThrow(/observation|execution/i);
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
});

function observe(factory: DurableTerminalProcessFactory): Promise<Observation> {
  return (factory as DurableTerminalProcessFactory & { observe(): Promise<Observation> }).observe();
}

function fixture() {
  const producer = new MemoryTerminal();
  const spawn = vi.fn(async (_command: string, _args: string[], _options: TerminalSpawnOptions): Promise<TerminalProducer> => producer);
  new TerminalBroker("/owned/broker.sock", { spawn });
  const accept = vi.mocked(net.createServer).mock.calls.at(-1)![0] as (socket: Socket) => void;
  vi.mocked(net.createConnection).mockImplementation(() => connection(accept));
  return { factory: new DurableTerminalProcessFactory("/owned/broker.sock", { spawn }), producer, spawn };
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
      attachments: [{ attachmentId: "original-attachment", revision: 2 }] }] };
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
