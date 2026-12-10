import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PreparedPlannerExecution } from "../agents/PlannerExecution.js";
import * as shellLaunch from "../terminal/ShellLaunch.js";

const native = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: native.spawn }));
vi.mock("../agents/AgentAccountStore.js", () => ({
  AgentAccountStore: class {
    static assertPreparedPlannerExecution(prepared: PreparedPlannerExecution) {
      prepared.assertCurrent();
    }
  }
}));
import { runCodexExec } from "./VoicePlanner.js";

let directories: string[];
beforeEach(() => {
  directories = [];
  vi.clearAllMocks();
  const createDirectory = fs.mkdtempSync.bind(fs);
  vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix) => {
    const directory = createDirectory(prefix);
    directories.push(directory);
    return directory;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
});

function preparedRunnerFixture(signal = new AbortController().signal) {
  return {
    command: "/approved/codex",
    environment: { CODEX_HOME: "/approved/domain" },
    signal,
    assertCurrent: vi.fn(),
    dispatch: vi.fn(async () => undefined)
  };
}

function completeChild(writeOutput: (outputPath: string) => void, stdout = "", code = 0) {
  native.spawn.mockImplementation((_command, args: string[]) => {
    const outputPath = args[args.indexOf("--output-last-message") + 1]!;
    const child = new EventEmitter();
    const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    const childStdout = stream();
    return Object.assign(child, {
      stdout: childStdout,
      stderr: stream(),
      stdin: Object.assign(new EventEmitter(), {
        end: () => queueMicrotask(() => {
          writeOutput(outputPath);
          if (stdout) childStdout.emit("data", stdout);
          child.emit("close", code);
        })
      })
    });
  });
}

function runPrepared(prepared: ReturnType<typeof preparedRunnerFixture>) {
  return runCodexExec("gpt-5", "prompt", {
    preparedPlanner: prepared as unknown as PreparedPlannerExecution,
    schemaContent: "{}",
    maxOutputBytes: 64
  });
}

it("does not dispatch an already canceled prepared runner or create output material", async () => {
  const controller = new AbortController();
  const reason = new Error("original request canceled");
  controller.abort(reason);
  const prepared = preparedRunnerFixture(controller.signal);
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(prepared.dispatch).not.toHaveBeenCalled();
  expect(directories).toEqual([]);
  expect(native.spawn).not.toHaveBeenCalled();
});

it("materializes the captured schema before dispatch and removes only undispatched material", async () => {
  const prepared = preparedRunnerFixture();
  const reason = new Error("captured schema write failed");
  vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw reason; });
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(prepared.dispatch).not.toHaveBeenCalled();
  expect(native.spawn).not.toHaveBeenCalled();
  expect(directories).toHaveLength(1);
  expect(fs.existsSync(directories[0]!)).toBe(false);
});

it.each(["cancel", "authority"])("rechecks %s after awaiting dispatch without spawning or deleting uncertain material", async (change) => {
  const controller = new AbortController();
  const reason = new Error("original request changed during dispatch");
  const prepared = preparedRunnerFixture(controller.signal);
  prepared.dispatch.mockImplementation(async () => {
    await Promise.resolve();
    if (change === "cancel") controller.abort(reason);
    else prepared.assertCurrent.mockImplementation(() => { throw reason; });
  });
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(prepared.dispatch).toHaveBeenCalledOnce();
  expect(fs.readFileSync(path.join(directories[0]!, "schema.json"), "utf8")).toBe("{}");
  expect(native.spawn).not.toHaveBeenCalled();
  expect(fs.existsSync(directories[0]!)).toBe(true);
});

it("retains local material when dispatch rejects with an unknown durable outcome", async () => {
  const prepared = preparedRunnerFixture();
  const reason = new Error("dispatch outcome is unknown");
  prepared.dispatch.mockRejectedValue(reason);
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(native.spawn).not.toHaveBeenCalled();
  expect(directories).toHaveLength(1);
  expect(fs.existsSync(directories[0]!)).toBe(true);
});

it.each([0, 1])("retains dispatched prepared output after local close code %s without claiming writer settlement", async (code) => {
  const prepared = preparedRunnerFixture();
  completeChild(outputPath => fs.writeFileSync(outputPath, "{}"), "", code);
  const execution = runPrepared(prepared);
  if (code === 0) await expect(execution).resolves.toBe("{}");
  else await expect(execution).rejects.toThrow("failed with code 1");
  expect(fs.readFileSync(path.join(directories[0]!, "last-message.json"), "utf8")).toBe("{}");
  expect(prepared.dispatch).toHaveBeenCalledOnce();
  expect(native.spawn).toHaveBeenCalledWith("/approved/codex", expect.any(Array), expect.objectContaining({
    env: expect.objectContaining({ CODEX_HOME: "/approved/domain" })
  }));
});

it("retains prepared material after a synchronous spawn failure without inventing non-dispatch proof", async () => {
  const prepared = preparedRunnerFixture();
  const reason = new Error("native spawn failed");
  native.spawn.mockImplementation(() => { throw reason; });
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(prepared.dispatch).toHaveBeenCalledOnce();
  expect(fs.existsSync(directories[0]!)).toBe(true);
});

it("uses the approved prepared executable without resolving an ambient native selection", async () => {
  completeChild(outputPath => fs.writeFileSync(outputPath, "{}"));
  const resolve = vi.spyOn(shellLaunch, "resolveAssistantCommand").mockImplementation(() => {
    throw new Error("Ambient native selection must not override the admitted executable.");
  });
  await expect(runPrepared(preparedRunnerFixture())).resolves.toBe("{}");
  expect(resolve).not.toHaveBeenCalled();
});

it("does not substitute stdout JSON when the required final-message file is missing", async () => {
  completeChild(() => undefined, '{"actions":[]}');
  await expect(runCodexExec("gpt-5", "prompt")).rejects.toMatchObject({ code: "ENOENT" });
  expect(fs.existsSync(directories[0]!)).toBe(false);
});

it("rejects an oversized final-message file before reading it even when stdout contains JSON", async () => {
  completeChild(outputPath => fs.writeFileSync(outputPath, "x".repeat(65)), "{}");
  const read = vi.spyOn(fs, "readSync");
  await expect(runPrepared(preparedRunnerFixture())).rejects.toThrow("output limit");
  expect(read).not.toHaveBeenCalled();
  expect(fs.statSync(path.join(directories[0]!, "last-message.json")).size).toBe(65);
});

it("accepts an exact byte limit and preserves UTF-8 across partial reads", async () => {
  const output = "é".repeat(32);
  completeChild(outputPath => fs.writeFileSync(outputPath, output));
  const read = fs.readSync.bind(fs);
  vi.spyOn(fs, "readSync").mockImplementation((descriptor, buffer, options) =>
    read(descriptor, buffer, { ...options, length: Math.min(options?.length ?? buffer.byteLength, 3) }));
  await expect(runPrepared(preparedRunnerFixture())).resolves.toBe(output);
});

it("bounds a final-message file that grows after its descriptor size check", async () => {
  completeChild(outputPath => fs.writeFileSync(outputPath, "{}"));
  const stat = fs.fstatSync.bind(fs);
  vi.spyOn(fs, "fstatSync").mockImplementation((descriptor) => {
    const snapshot = stat(descriptor);
    fs.appendFileSync(path.join(directories[0]!, "last-message.json"), "x".repeat(100));
    return snapshot;
  });
  await expect(runPrepared(preparedRunnerFixture())).rejects.toThrow("output limit");
});

it.each(["symlink", "directory"])("refuses a %s final-message target without reading it or accepting stdout", async (kind) => {
  completeChild(outputPath => {
    if (kind === "directory") fs.mkdirSync(outputPath);
    else {
      const target = path.join(directories[0]!, "foreign.json");
      fs.writeFileSync(target, "{}");
      fs.symlinkSync(target, outputPath);
    }
  }, "{}");
  await expect(runPrepared(preparedRunnerFixture())).rejects.toThrow();
});

it("closes the output descriptor and settles a read failure instead of throwing from the close listener", async () => {
  completeChild(outputPath => fs.writeFileSync(outputPath, "{}"));
  const reason = new Error("original output read failed");
  const read = vi.spyOn(fs, "readSync").mockImplementation(() => { throw reason; });
  const close = vi.spyOn(fs, "closeSync");
  await expect(runPrepared(preparedRunnerFixture())).rejects.toBe(reason);
  expect(close).toHaveBeenLastCalledWith(read.mock.calls[0]![0]);
  expect(close.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(read.mock.invocationCallOrder[0]!);
});

it.each([0, -1, NaN, Infinity, 1.5])("refuses invalid output byte limit %s before materialization or dispatch", async (maxOutputBytes) => {
  const prepared = preparedRunnerFixture();
  await expect(runCodexExec("gpt-5", "prompt", {
    preparedPlanner: prepared as unknown as PreparedPlannerExecution,
    schemaContent: "{}",
    maxOutputBytes
  })).rejects.toThrow("positive safe integer output byte limit");
  expect(prepared.dispatch).not.toHaveBeenCalled();
  expect(native.spawn).not.toHaveBeenCalled();
  expect(directories).toEqual([]);
});

it("observes cancellation during schema materialization before recording dispatch", async () => {
  const controller = new AbortController();
  const reason = new Error("canceled while materializing the captured schema");
  const prepared = preparedRunnerFixture(controller.signal);
  const write = fs.writeFileSync.bind(fs);
  vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
    write(...args);
    controller.abort(reason);
  });
  await expect(runPrepared(prepared)).rejects.toBe(reason);
  expect(prepared.dispatch).not.toHaveBeenCalled();
  expect(native.spawn).not.toHaveBeenCalled();
  expect(fs.existsSync(directories[0]!)).toBe(false);
});

it("captures runner options before asynchronous lifecycle admission", async () => {
  const prepared = preparedRunnerFixture();
  const options = {
    preparedPlanner: prepared as unknown as PreparedPlannerExecution,
    schemaContent: "{}",
    maxOutputBytes: 64
  };
  completeChild(outputPath => fs.writeFileSync(outputPath, "{}"));
  const admission = { run: async (operation: () => Promise<string>) => {
    await Promise.resolve();
    options.schemaContent = "changed after admission";
    options.maxOutputBytes = Infinity;
    return operation();
  } };
  await expect(runCodexExec("gpt-5", "prompt", options, admission as never)).resolves.toBe("{}");
  expect(fs.readFileSync(path.join(directories[0]!, "schema.json"), "utf8")).toBe("{}");
});

it.each(["read", "stat", "none"])("preserves the %s failure and descriptor cleanup failure without deleting unsettled material", async (failurePoint) => {
  const primary = new Error("original output access failed");
  const cleanup = new Error("original descriptor cleanup failed");
  const close = fs.closeSync.bind(fs);
  completeChild(outputPath => {
    fs.writeFileSync(outputPath, "{}");
    vi.spyOn(fs, "closeSync").mockImplementation(descriptor => {
      close(descriptor);
      throw cleanup;
    });
  });
  if (failurePoint === "read") vi.spyOn(fs, "readSync").mockImplementation(() => { throw primary; });
  if (failurePoint === "stat") vi.spyOn(fs, "fstatSync").mockImplementation(() => { throw primary; });
  const execution = runPrepared(preparedRunnerFixture());
  if (failurePoint === "none") await expect(execution).rejects.toBe(cleanup);
  else await expect(execution).rejects.toMatchObject({ launchError: primary, cleanupError: cleanup });
  expect(fs.existsSync(directories[0]!)).toBe(true);
});
