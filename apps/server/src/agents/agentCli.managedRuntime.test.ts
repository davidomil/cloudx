import { spawn } from "node:child_process";
import type { TerminalExecutionBinding } from "@cloudx/plugin-api";
import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { beforeEach, expect, it, vi } from "vitest";
import { runSupervisedAgentCli } from "./agentCli.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
beforeEach(() => vi.mocked(spawn).mockReset());

const execution: TerminalExecutionBinding = { executionId: "11111111-1111-1111-1111-111111111111", directory: "/inert/receipt",
  bootId: "22222222-2222-2222-2222-222222222222", pidNamespace: "pid:[304]" };

it.each(["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "PYTHONHOME", "MALLOC_CONF",
  "NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH"])(
  "refuses managed supervision with %s before dispatch", async variable => {
    const notDispatched = vi.fn(async () => {});
    await expect(runSupervisedAgentCli("/inert/provider", ["--version"], { env: { [variable]: "inert" } }, "/inert/helper.py", execution,
      notDispatched, { command: "/inert/python", args: ["-I", "-S", "-B"] })).rejects.toBeInstanceOf(PluginSessionOwnershipError);
    expect(spawn).not.toHaveBeenCalled();
    expect(notDispatched).toHaveBeenCalledOnce();
  });

it.each(["interpreter", "helper", "environment"])("requires an explicit managed %s before dispatch", async missing => {
  const notDispatched = vi.fn(async () => {});
  await expect(runSupervisedAgentCli("/inert/provider", ["--version"], { env: missing === "environment" ? undefined : {} },
    missing === "helper" ? "helper.py" : "/inert/helper.py", execution, notDispatched,
    { command: missing === "interpreter" ? "python3" : "/inert/python", args: ["-I", "-S", "-B"] })).rejects.toBeInstanceOf(PluginSessionOwnershipError);
  expect(spawn).not.toHaveBeenCalled();
  expect(notDispatched).toHaveBeenCalledOnce();
});
