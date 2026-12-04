import fs from "node:fs";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import * as lifecycle from "./LifecycleRuntime.js";
import type { SessionStore } from "../sessionStore.js";
import type { DurableTerminalProcessFactory } from "../terminal/DurableTerminalProcess.js";

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const read = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `/proc/${process.pid}/stat`) return `1 (source-fixture) ${Array(20).fill("1").join(" ")}`;
    if (file === "/proc/sys/kernel/random/boot_id") return "11111111-1111-4111-8111-111111111111";
    return Reflect.apply(read, fs, [file, ...args]);
  }) as typeof read);
  const readlink = fs.readlinkSync;
  vi.spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (file === "/proc/self/ns/pid") return "pid:[304]";
    return Reflect.apply(readlink, fs, [file, ...args]);
  }) as typeof readlink);
  const binding = { generation: "original-lifecycle", manifestDigest: "a".repeat(64) };
  let selection = { lifecycle: binding, web: { generation: "web-1", manifestDigest: "b".repeat(64) } };
  const settle = vi.fn(async () => {});
  const runtime = new lifecycle.LifecycleRuntime({ ...binding, readSelection: () => selection, settle });
  await runtime.openAdmission();
  const domain = runtime.domain("sessions").snapshot();
  let sessions = { instanceId: "original-sessions", revision: 1, lifecycle: { domainId: domain.domainId, ownerInstanceId: domain.ownerInstanceId, generation: domain.generation }, sessions: [{ tabId: "tab", sessionId: "original-session" }], attachments: [] };
  const observeTerminalAttachments = vi.fn(() => structuredClone(sessions));
  const observe = vi.fn(async () => ({ brokerInstanceId: "original-broker", revision: 1, allocations: [] }));
  const app = Fastify();
  lifecycle.registerLifecycleAdmission(app, runtime);
  lifecycle.registerLifecycleAttachments(app, runtime, { observeTerminalAttachments } as unknown as SessionStore, { observe } as unknown as DurableTerminalProcessFactory);
  return { app, runtime, settle, observe, observeTerminalAttachments,
    changeSessions: () => { sessions = { ...sessions, revision: 2 }; },
    changeSelection: () => { selection = { ...selection, lifecycle: { ...binding, generation: "foreign" } }; },
  };
}

it("reads actual original attachment producers through the private route without private grants or settlement", async () => {
  const f = await fixture();
  try {
    const response = await f.app.inject("/internal/lifecycle/attachments");
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ runtime: f.runtime.identity(), sessions: { instanceId: "original-sessions" }, broker: { brokerInstanceId: "original-broker" } });
    expect(f.observe).toHaveBeenCalledOnce();
    expect(f.observeTerminalAttachments).toHaveBeenCalledTimes(2);
    expect(f.settle).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

it.each(["sessions", "selection"])("refuses changed %s across the original broker read", async (changed) => {
  const f = await fixture();
  f.observe.mockImplementation(async () => {
    if (changed === "sessions") f.changeSessions(); else f.changeSelection();
    return { brokerInstanceId: "original-broker", revision: 1, allocations: [] };
  });
  try { expect((await f.app.inject("/internal/lifecycle/attachments")).statusCode).toBeGreaterThanOrEqual(400); }
  finally { await f.app.close(); }
  expect(f.observe).toHaveBeenCalledOnce();
  expect(f.settle).not.toHaveBeenCalled();
});

it("keeps missing broker evidence unavailable instead of replacing it with ready flags", async () => {
  const f = await fixture();
  f.observe.mockRejectedValue(new Error("original broker unavailable"));
  try {
    expect((await f.app.inject("/internal/lifecycle/attachments")).statusCode).toBe(503);
    expect(f.observe).toHaveBeenCalledOnce();
  } finally { await f.app.close(); }
});

it("accepts no caller-supplied observation or readiness options", async () => {
  const f = await fixture();
  try {
    const response = await f.app.inject("/internal/lifecycle/attachments?ready=true");
    expect(response.statusCode).toBe(400);
    expect(f.observe).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

it("rechecks attachments after the final asynchronous lifecycle admission", async () => {
  const f = await fixture();
  const admit = f.runtime.admit.bind(f.runtime);
  let calls = 0;
  vi.spyOn(f.runtime, "admit").mockImplementation(async (...args) => {
    if (++calls === 2) f.changeSessions();
    return admit(...args);
  });
  try { expect((await f.app.inject("/internal/lifecycle/attachments")).statusCode).toBe(409); }
  finally { await f.app.close(); }
});
