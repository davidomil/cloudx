import { EventEmitter, getEventListeners } from "node:events";
import { Writable } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { runAgentCli } from "./agentCli.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
beforeEach(() => vi.mocked(spawn).mockReset());

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockReturnValue(child as never);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const controller = new AbortController();
  let settled = false;
  const outcome = runAgentCli("/synthetic/key-writer", [], { signal: controller.signal, joinClose: true }).then(
    value => { settled = true; return value; }, error => { settled = true; return error; },
  );
  return { child, kill, controller, outcome, settled: () => settled };
}

it("C1d original key runner refuses pre-abort with exact reason and no dispatch", async () => {
  const controller = new AbortController(), reason = { cancelled: "original" };
  controller.abort(reason);
  await expect(runAgentCli("/synthetic/key-writer", [], { signal: controller.signal, joinClose: true })).rejects.toBe(reason);
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["cancel", "timeout", "output"])("C1d original key runner joins close after %s and requests termination once", async cause => {
  vi.useFakeTimers();
  const f = fixture(), reason = new Error("Original cancellation");
  if (cause === "cancel") f.controller.abort(reason);
  else if (cause === "timeout") await vi.advanceTimersByTimeAsync(10000);
  else f.child.stdout.emit("data", Buffer.alloc(65537));
  await Promise.resolve();
  expect(f.settled()).toBe(false);
  f.child.stdout.emit("data", Buffer.alloc(65537));
  expect(f.kill).toHaveBeenCalledExactlyOnceWith(-12345, "SIGKILL");
  expect(f.child.kill).not.toHaveBeenCalled();
  f.child.emit("close", null, "SIGKILL");
  const failure = await f.outcome;
  if (cause === "cancel") expect(failure).toBe(reason);
  else expect(failure.message).toMatch(cause === "timeout" ? /did not finish/ : /more than/);
  expect(f.settled()).toBe(true);
});

it("C1d original key runner preserves cancellation and failed termination without fallback or retry", async () => {
  const f = fixture(), reason = new Error("Original cancellation"), cleanup = new Error("Original group termination failed");
  f.kill.mockImplementation(() => { throw cleanup; });
  f.controller.abort(reason);
  await Promise.resolve(); expect(f.settled()).toBe(false);
  f.child.emit("close", null);
  const failure = await f.outcome;
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(failure.launchError).toBe(reason); expect(failure.cleanupError).toBe(cleanup);
  expect(f.kill).toHaveBeenCalledOnce(); expect(f.child.kill).not.toHaveBeenCalled();
});

it("C1d original key runner retains an original child error until close without termination replay", async () => {
  const f = fixture(), failure = new Error("Original child failed");
  f.child.emit("error", failure); await Promise.resolve();
  expect(f.settled()).toBe(false);
  f.child.emit("close", 1);
  expect(await f.outcome).toBe(failure);
  expect(f.kill).not.toHaveBeenCalled();
});

it("C1d original key runner collects successful close as an observation only", async () => {
  const f = fixture();
  f.child.stdout.emit("data", Buffer.from("status")); f.child.stderr.emit("data", Buffer.from("diagnostic"));
  f.child.emit("close", 0);
  expect(await f.outcome).toEqual({ code: 0, stdout: "status", stderr: "diagnostic" });
  expect(f.kill).not.toHaveBeenCalled();
});

it.each([undefined, ""])("closes stdin without writing when a joined status command has no input %j", async stdin => {
  const write = vi.fn((_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) =>
    done(Object.assign(new Error("Status command does not consume stdin"), { code: "EPIPE" })));
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: new Writable({ write }), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const outcome = runAgentCli("/synthetic/status", [], { stdin, joinClose: true }).then(value => value, error => error);
  await new Promise(resolve => setImmediate(resolve));
  child.emit("close", 0);
  expect(await outcome).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(write).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
});

it("keeps an actual input pipe failure unresolved until the original child closes", async () => {
  const failure = Object.assign(new Error("Original input delivery failed"), { code: "EPIPE" });
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: new Writable({ write(_chunk, _encoding, done) { done(failure); } }), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  let settled = false;
  const outcome = runAgentCli("/synthetic/key-writer", [], { stdin: "synthetic-input", joinClose: true })
    .then(value => value, error => error).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  expect(kill).toHaveBeenCalledExactlyOnceWith(-12345, "SIGKILL");
  child.emit("close", 1);
  expect(await outcome).toBe(failure);
});

it("waits for the original output checkpoint without writing empty input", async () => {
  const write = vi.fn((_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) => done());
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: new Writable({ write }), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const outcome = runAgentCli("/synthetic/status", [], { joinClose: true, closeStdinWhen: output => output === "ready" });
  expect(child.stdin.writableEnded).toBe(false);
  expect(write).not.toHaveBeenCalled();
  child.stdout.emit("data", Buffer.from("ready"));
  expect(child.stdin.writableEnded).toBe(true);
  child.emit("close", 0);
  expect(await outcome).toEqual({ code: 0, stdout: "ready", stderr: "" });
  expect(write).not.toHaveBeenCalled();
});

it("C1d original key runner catches cancellation during original child binding without sending the key", async () => {
  const controller = new AbortController(), reason = new Error("Cancelled while allocating original child");
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end: vi.fn() }) });
  vi.mocked(spawn).mockImplementationOnce(() => { controller.abort(reason); return child as never; });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  const outcome = runAgentCli("/synthetic/key-writer", [], { signal: controller.signal, stdin: "synthetic-key", joinClose: true }).catch(error => error);
  expect(kill).toHaveBeenCalledOnce(); expect(child.stdin.end).toHaveBeenCalledExactlyOnceWith();
  child.emit("close", null); expect(await outcome).toBe(reason);
});

it("C1d original key runner retains failed termination and a later child error", async () => {
  const f = fixture(), reason = new Error("Original cancellation"), cleanup = new Error("Original child cleanup event");
  f.kill.mockImplementation(() => { throw new PluginSessionOwnershipError("Original termination failed"); });
  f.controller.abort(reason); f.child.emit("error", cleanup);
  f.child.emit("close", null);
  const failure = await f.outcome;
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError); expect(failure.launchError).toBe(reason);
  expect(failure.cleanupError).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.cleanupErrors).toContain(cleanup); expect(f.kill).toHaveBeenCalledOnce();
});

it("C1d original key runner retains failed key input until its original close", async () => {
  const f = fixture(), failure = new Error("Original key input failed");
  f.child.stdin.emit("error", failure); await Promise.resolve();
  expect(f.settled()).toBe(false); expect(f.kill).toHaveBeenCalledOnce();
  f.child.emit("close", 0); expect(await f.outcome).toBe(failure);
});

it.each(["exit-code", "signal-code", "exit-event"].flatMap(terminal => ["cancel", "timeout", "output"].map(cause => [terminal, cause])))
("C1D-F1 refuses numeric group signaling after original %s during %s", async (terminal, cause) => {
  vi.useFakeTimers();
  const f = fixture(), reason = new Error("Original caller cancelled after leader exit");
  if (terminal === "exit-code") Object.assign(f.child, { exitCode: 0 });
  else if (terminal === "signal-code") Object.assign(f.child, { signalCode: "SIGTERM" });
  else f.child.emit("exit", 0, null);
  if (cause === "cancel") f.controller.abort(reason);
  else if (cause === "timeout") await vi.advanceTimersByTimeAsync(10000);
  else f.child.stdout.emit("data", Buffer.alloc(65537));
  await Promise.resolve();
  expect(f.settled()).toBe(false); expect(f.kill).not.toHaveBeenCalled(); expect(f.child.kill).not.toHaveBeenCalled();
  f.child.emit("close", 0);
  const failure = await f.outcome;
  if (cause === "cancel") expect(failure).toBe(reason);
  else expect(failure.message).toMatch(cause === "timeout" ? /did not finish/ : /more than/);
});

it.each(["exit-code", "signal-code", "exit-event"].flatMap(terminal => ["cancel", "timeout", "output"].map(cause => [terminal, cause])))
("reports unresolved close within the cleanup bound after %s during %s", async (terminal, cause) => {
  vi.useFakeTimers();
  const command = fixture(), cancellation = new Error("Original caller cancellation");
  if (terminal === "exit-code") Object.assign(command.child, { exitCode: 0 });
  else if (terminal === "signal-code") Object.assign(command.child, { signalCode: "SIGTERM" });
  else command.child.emit("exit", 0, null);
  if (cause === "cancel") command.controller.abort(cancellation);
  else if (cause === "timeout") await vi.advanceTimersByTimeAsync(10000);
  else command.child.stdout.emit("data", Buffer.alloc(65537));
  await vi.advanceTimersByTimeAsync(999);
  expect(command.settled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(command.settled()).toBe(true);
  const failure = await command.outcome;
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(failure.cleanupError).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.cleanupError.message).toMatch(/close.*not.*observed|not.*close/i);
  if (cause === "cancel") expect(failure.launchError).toBe(cancellation);
  else expect(failure.launchError.reason).toBe(cause === "timeout" ? "timeout" : "output-limit");
  expect(command.kill).not.toHaveBeenCalled();
  expect(command.child.kill).not.toHaveBeenCalled();
  expect(getEventListeners(command.controller.signal, "abort")).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  command.child.emit("close", 0);
  expect(await command.outcome).toBe(failure);
});

it("retains failed termination and absent close as separate unresolved cleanup failures", async () => {
  vi.useFakeTimers();
  const command = fixture(), cancellation = new Error("Original cancellation"), termination = new Error("Original termination failed");
  command.kill.mockImplementation(() => { throw termination; });
  command.controller.abort(cancellation);
  await vi.advanceTimersByTimeAsync(1000);
  expect(command.settled()).toBe(true);
  const failure = await command.outcome;
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(failure.launchError).toBe(cancellation);
  expect(failure.cleanupError).toBe(termination);
  expect(failure.cleanupErrors).toEqual([termination, expect.any(PluginSessionOwnershipError)]);
  expect(command.kill).toHaveBeenCalledOnce();
  expect(command.child.kill).not.toHaveBeenCalled();
  command.child.emit("close", null);
  expect(await command.outcome).toBe(failure);
});

it("joins a close just before the deadline without leaving an ownership error or timer", async () => {
  vi.useFakeTimers();
  const command = fixture(), cancellation = new Error("Original caller cancellation");
  command.controller.abort(cancellation);
  await vi.advanceTimersByTimeAsync(999);
  expect(command.settled()).toBe(false);
  command.child.emit("close", null);
  expect(await command.outcome).toBe(cancellation);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(await command.outcome).toBe(cancellation);
  expect(command.kill).toHaveBeenCalledOnce();
});

it("does not extend the close deadline when more child failures arrive", async () => {
  vi.useFakeTimers();
  const command = fixture(), cancellation = new Error("Original caller cancellation"), childFailure = new Error("Original child failed during cleanup");
  command.controller.abort(cancellation);
  await vi.advanceTimersByTimeAsync(999);
  command.child.emit("error", childFailure);
  await vi.advanceTimersByTimeAsync(1);
  expect(command.settled()).toBe(true);
  const failure = await command.outcome;
  expect(failure.launchError).toBe(cancellation);
  expect(failure.cleanupError).toBe(childFailure);
  expect(failure.cleanupErrors).toEqual([childFailure, expect.any(PluginSessionOwnershipError)]);
  expect(command.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  command.child.emit("close", null);
});
