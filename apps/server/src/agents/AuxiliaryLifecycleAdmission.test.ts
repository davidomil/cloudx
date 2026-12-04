import fs from "node:fs";
import fsp from "node:fs/promises";
import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { AppServerContextProvider } from "../appServer/AppServerContextProvider.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { runCodexExec } from "../voice/VoicePlanner.js";
import { createAgentExec } from "./AgentExec.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(() => {
    throw new Error("Synthetic spawn refused");
  }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture() {
  const binding = { generation: "synthetic-1", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({
    ...binding,
    readSelection: () => ({ lifecycle: binding, web: binding }),
    settle: async () => {},
  });
  await runtime.openAdmission();
  return {
    runtime,
    sessions: runtime.domain("sessions"),
    workspace: runtime.domain("workspace"),
  };
}

it("refuses both auxiliary providers before dispatch or temporary-directory creation", async () => {
  const f = await fixture();
  const codex = vi.fn(async () => "synthetic result");
  const mkdir = vi.spyOn(fsp, "mkdtemp");
  const exec = createAgentExec(undefined, codex, {}, f.sessions);
  f.sessions.close();
  for (const model of ["gpt-6.1-sol", "claude-sonnet-5-5"])
    await expect(exec(model, "synthetic prompt")).rejects.toMatchObject({
      statusCode: 503,
    });
  expect(codex).not.toHaveBeenCalled();
  expect(mkdir).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("refuses the exported Codex runner before its first local effect", async () => {
  const f = await fixture();
  const mkdir = vi
    .spyOn(fs, "mkdtempSync")
    .mockReturnValue("/synthetic-unused");
  vi.spyOn(fs, "rmSync").mockImplementation(() => {});
  f.sessions.close();
  await expect(
    runCodexExec("synthetic-model", "synthetic prompt", {}, f.sessions),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(mkdir).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("keeps accepted auxiliary work pending when its waiter is cancelled", async () => {
  const f = await fixture();
  const finish = deferred<string>();
  const codex = vi.fn(() => finish.promise);
  const controller = new AbortController();
  const exec = createAgentExec(undefined, codex, {}, f.sessions);
  const request = exec("synthetic-model", "synthetic prompt", {
    signal: controller.signal,
  });
  await Promise.resolve();
  controller.abort(new Error("Synthetic waiter cancelled"));
  expect(f.sessions.snapshot().pending).toBeGreaterThan(0);
  await expect(f.runtime.fence()).rejects.toMatchObject({ statusCode: 409 });
  expect(f.sessions.snapshot().admission).toBe("open");
  finish.resolve("confirmed synthetic result");
  await expect(request).resolves.toBe("confirmed synthetic result");
  expect(codex).toHaveBeenCalledOnce();
  await expect(f.runtime.fence()).rejects.toThrow(
    "writer settlement authority",
  );
});

it("refuses composed app-server context before workspace effects or lazy client creation", async () => {
  const f = await fixture();
  const buildVoiceContext = vi.fn(async () => ({
    marker: "synthetic context",
  }));
  const factory = vi.fn();
  const provider = new AppServerContextProvider(
    { buildVoiceContext } as never,
    factory,
    { runtime: f.runtime, domains: [f.workspace, f.sessions] },
  );
  f.sessions.close();
  await expect(provider.context()).rejects.toMatchObject({ statusCode: 503 });
  expect(buildVoiceContext).not.toHaveBeenCalled();
  expect(factory).not.toHaveBeenCalled();
  expect(f.workspace.snapshot()).toMatchObject({
    admission: "open",
    pending: 0,
  });
});

it("reserves ordinary auxiliary context across workspace and session awaits", async () => {
  const f = await fixture(),
    wait = deferred<Record<string, unknown>>();
  const buildVoiceContext = vi.fn(async () => {
    expect(f.workspace.snapshot().pending).toBeGreaterThan(0);
    expect(f.sessions.snapshot().pending).toBeGreaterThan(0);
    return wait.promise;
  });
  const close = vi.fn();
  const factory = vi.fn(
    () =>
      ({
        readVoiceContext: vi.fn(async () => ({ threads: [] })),
        close,
      }) as never,
  );
  const provider = new AppServerContextProvider(
    { buildVoiceContext } as never,
    factory,
    { runtime: f.runtime, domains: [f.workspace, f.sessions] },
  );
  const reading = provider.context();
  await Promise.resolve();
  f.workspace.close();
  f.sessions.close();
  wait.resolve({ marker: "accepted" });
  await expect(reading).resolves.toMatchObject({
    workspace: { marker: "accepted" },
    appServer: { enabled: true },
  });
  expect(factory).toHaveBeenCalledOnce();
  provider.dispose();
  expect(close).toHaveBeenCalledOnce();
});
