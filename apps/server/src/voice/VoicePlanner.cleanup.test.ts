import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  spawn: vi.fn(),
  remove: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
}));
vi.mock("../agents/AgentAccountStore.js", () => ({
  AgentAccountStore: class {
    static assertPreparedPlannerExecution(prepared: {
      assertCurrent: () => void;
    }) {
      prepared.assertCurrent();
    }
  },
}));
vi.mock("node:child_process", () => ({ spawn: f.spawn }));
vi.mock("../terminal/ShellLaunch.js", () => ({
  resolveAssistantCommand: () => "/approved/codex",
  buildToolEnv: (environment: NodeJS.ProcessEnv) => ({ ...environment }),
}));
vi.mock("node:fs", async (importOriginal) => ({
  default: {
    constants: (await importOriginal<typeof import("node:fs")>()).constants,
    mkdtempSync: () => "/owned/output",
    rmSync: f.remove,
    writeFileSync: f.write,
    readFileSync: f.read,
    openSync: () => 42,
    fstatSync: () => ({ isFile: () => true, size: 2 }),
    readSync: (_descriptor: number, output: Buffer, options: { offset: number }) => options.offset === 0 ? output.write(f.read()) : 0,
    closeSync: () => undefined,
    existsSync: () => true,
  },
}));
import { runCodexExec } from "./VoicePlanner.js";
const prepared = {
  command: "/approved/codex",
  environment: { CODEX_HOME: "/approved/domain" },
  assertCurrent: vi.fn(),
  dispatch: vi.fn(async () => undefined),
};
beforeEach(() => {
  vi.clearAllMocks();
  f.write.mockImplementation(() => {});
  f.read.mockReturnValue("{}");
  f.remove.mockImplementation(() => {});
});
function child(code: number) {
  const child = new EventEmitter();
  const stream = () =>
    Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  Object.assign(child, {
    stdout: stream(),
    stderr: stream(),
    stdin: Object.assign(new EventEmitter(), {
      end: () => queueMicrotask(() => child.emit("close", code)),
    }),
  });
  return child;
}
it("preserves both original synchronous spawn and cleanup failures", async () => {
  const primary = new Error("original spawn failed"),
    cleanup = new Error("original cleanup failed");
  f.spawn.mockImplementation(() => {
    throw primary;
  });
  f.remove.mockImplementation(() => {
    throw cleanup;
  });
  const error = await runCodexExec("gpt-5", "prompt", {
    schemaPath: "/owned/schema",
  }).catch((error) => error);
  expect(error.launchError).toBe(primary);
  expect(error.cleanupError).toBe(cleanup);
});
it("settles a rejected cleanup after successful original child close instead of leaving the promise pending", async () => {
  const cleanup = new Error("original cleanup failed");
  f.spawn.mockReturnValue(child(0));
  f.remove.mockImplementation(() => {
    throw cleanup;
  });
  await expect(
    runCodexExec("gpt-5", "prompt", {
      schemaPath: "/owned/schema",
    }),
  ).rejects.toBe(cleanup);
});
it("retains original native failure and cleanup failure after nonzero close", async () => {
  const cleanup = new Error("original cleanup failed");
  f.spawn.mockReturnValue(child(1));
  f.remove.mockImplementation(() => {
    throw cleanup;
  });
  const error = await runCodexExec("gpt-5", "prompt", {
    schemaPath: "/owned/schema",
  }).catch((error) => error);
  expect(error.launchError.message).toContain("failed with code 1");
  expect(error.cleanupError).toBe(cleanup);
});

it("preserves schema materialization and cleanup failures before any native dispatch", async () => {
  const primary = new Error("captured schema write failed"),
    cleanup = new Error("original cleanup failed");
  f.write.mockImplementation(() => {
    throw primary;
  });
  f.remove.mockImplementation(() => {
    throw cleanup;
  });
  const error = await runCodexExec("gpt-5", "prompt", {
    schemaContent: "{}",
    preparedPlanner: prepared as never,
  }).catch((error) => error);
  expect(error.launchError).toBe(primary);
  expect(error.cleanupError).toBe(cleanup);
  expect(f.spawn).not.toHaveBeenCalled();
});
it("rejects extra image inputs before preparation or dispatch of a closed voice intent", async () => {
  await expect(
    runCodexExec("gpt-5", "prompt", {
      imagePaths: ["/outside/image.png"],
      schemaContent: "{}",
      preparedPlanner: prepared as never,
    }),
  ).rejects.toThrow("does not authorize image inputs");
  expect(f.write).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  expect(prepared.dispatch).not.toHaveBeenCalled();
});
