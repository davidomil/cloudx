import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: probe.spawn,
}));

import { AgentCliError, runAgentCli } from "./agentCli.js";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError } from "@cloudx/plugin-api";

const children: EventEmitter[] = [];
function childFixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  children.push(child);
  probe.spawn.mockReturnValue(child);
  return child;
}

beforeEach(() => {
  probe.spawn.mockReset();
  vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(() => {
  for (const child of children.splice(0)) child.emit("close", 0);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps reply-correlated stdin open while joining the original child", async () => {
  const child = childFixture();
  const result = runAgentCli("fixture", [], {
    joinClose: true,
    stdin: "inspect\n",
    closeStdinWhen: (stdout) => stdout.includes("ready\n"),
  });

  expect(child.stdin.writableEnded).toBe(false);
  child.stdout.emit("data", Buffer.from("pending\n"));
  expect(child.stdin.writableEnded).toBe(false);
  child.stdout.emit("data", Buffer.from("ready\n"));
  expect(child.stdin.writableEnded).toBe(true);
  child.emit("close", 0);
  await expect(result).resolves.toMatchObject({
    code: 0,
    stdout: "pending\nready\n",
  });
});

it.each([false, 0])(
  "preserves raw joined cancellation %s until child close",
  async (reason) => {
    const child = childFixture();
    const controller = new AbortController();
    let settled = false;
    const result = runAgentCli("fixture", [], {
      joinClose: true,
      signal: controller.signal,
    }).then(
      (value) => {
        settled = true;
        return { value };
      },
      (error) => {
        settled = true;
        return { error };
      },
    );

    controller.abort(reason);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(process.kill).toHaveBeenCalledWith(-child.pid, "SIGKILL");
    child.emit("close", null);
    await expect(result).resolves.toEqual({ error: reason });
  },
);

it("retains typed cancellation for callers that do not require close joining", async () => {
  const controller = new AbortController();
  controller.abort(false);
  await expect(
    runAgentCli("fixture", [], { signal: controller.signal }),
  ).rejects.toMatchObject({ reason: "cancelled" });
  expect(probe.spawn).not.toHaveBeenCalled();
});

it("retains typed spawn failure for ordinary callers", async () => {
  const child = childFixture();
  const result = runAgentCli("fixture", [], {});
  child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
  await expect(result).rejects.toBeInstanceOf(AgentCliError);
  await expect(result).rejects.toMatchObject({
    reason: "spawn",
    message: "fixture is not installed or not on PATH.",
  });
});

it("does not write a deferred request after cancellation during spawn", async () => {
  const child = childFixture();
  const controller = new AbortController();
  const write = vi.spyOn(child.stdin, "write");
  probe.spawn.mockImplementation(() => {
    controller.abort(false);
    return child;
  });
  const result = runAgentCli("fixture", [], {
    joinClose: true,
    signal: controller.signal,
    stdin: "fixture request",
    closeStdinWhen: () => false,
  }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

  expect(write).not.toHaveBeenCalled();
  expect(child.stdin.writableEnded).toBe(true);
  child.emit("close", null);
  await expect(result).resolves.toEqual({ error: false });
});

it.each([undefined, false, 0, new Error("inspection failed")])(
  "preserves raw reply inspection failure %s while joining close",
  async (reason) => {
    const child = childFixture();
    let settled = false;
    const result = runAgentCli("fixture", [], {
      joinClose: true,
      closeStdinWhen: () => {
        throw reason;
      },
    }).then(
      () => {
        settled = true;
        return { succeeded: true, error: undefined };
      },
      (error) => {
        settled = true;
        return { succeeded: false, error };
      },
    );

    child.stdout.emit("data", Buffer.from("reply\n"));
    await Promise.resolve();
    expect(settled).toBe(false);
    child.emit("close", null);
    const outcome = await result;
    expect(outcome.succeeded).toBe(false);
    expect(outcome.error).toBe(reason);
  },
);

it.each([undefined, false, 0, new Error("inspection failed")])(
  "preserves reply inspection failure %s when original child close remains unknown",
  async (reason) => {
    vi.useFakeTimers();
    const child = childFixture();
    const outcome = runAgentCli("fixture", [], {
      joinClose: true,
      closeStdinWhen: () => { throw reason; },
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    child.stdout.emit("data", Buffer.from("reply\n"));
    await vi.advanceTimersByTimeAsync(1000);
    const { error } = await outcome;
    expect(error).toBeInstanceOf(PluginSessionLaunchCleanupError);
    expect(error.launchError).toBe(reason);
    expect(error.cleanupError).toBeInstanceOf(PluginSessionOwnershipError);
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(-child.pid, "SIGKILL");
    expect(vi.getTimerCount()).toBe(0);
  },
);
