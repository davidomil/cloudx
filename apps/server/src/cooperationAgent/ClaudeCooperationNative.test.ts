import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it, vi } from "vitest";
import { AgentCooperationContext } from "./AgentCooperationContext.js";
import { ClaudeCooperationNativeProbe } from "./ClaudeCooperationNative.fixture.js";
import { NativeAgentFeedbackPort } from "./NativeAgentFeedbackPort.js";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-claude-startup-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const nativePath = path.join(root, "native.json");
  const transcriptPath = path.join(root, "project", "session.jsonl");
  const identity = { tabId: "tab-1", executionId: "execution-1", sessionId: "session-1", transcriptPath };
  const turn = { sessionId: identity.sessionId, turnId: "initial-turn", status: "completed" };
  const native = { providerId: "claude", tabId: identity.tabId, executionId: identity.executionId, status: "ready",
    currentTurn: { providerTurnId: turn.turnId, status: "completed" }, deliveries: [] };
  const prompt = JSON.stringify({ type: "user", sessionId: identity.sessionId, promptId: turn.turnId, message: { role: "user", content: "Initial prompt" } }) + "\n";
  const writeReceipt = (name: string, value: unknown) => fs.writeFile(path.join(root, name), JSON.stringify(value));
  await writeReceipt(".cloudx-conversation.json", identity);
  await writeReceipt(".cloudx-turn.json", turn);
  await writeReceipt("native.json", native);
  const probe = new ClaudeCooperationNativeProbe({ launchDir: root, nativePath });
  await probe.bindOriginal();
  const persist = async (text = prompt) => {
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, text);
  };
  return { root, nativePath, transcriptPath, identity, turn, native, prompt, writeReceipt, probe, persist };
}

it.each(["project directory", "JSONL"])("waits for the delayed %s before one production feedback admission", async delayed => {
  const f = await fixture();
  if (delayed === "JSONL") await fs.mkdir(path.dirname(f.transcriptPath));
  const contexts = new AgentCooperationContext({ dataDir: f.root, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent",
    binding: () => ({ tabId: "tab-1", boardId: "board-1", assignmentGeneration: 1, providerId: "claude", executionId: "execution-1" }) });
  await contexts.prepare("tab-1");
  const frames: string[] = [];
  const server = net.createServer(socket => {
    let input = "";
    socket.on("data", chunk => { input += chunk; });
    socket.on("end", () => {
      frames.push(input);
      void fs.appendFile(f.transcriptPath, JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "CLOUDX_COOPERATION_EVENTS:event-1" }) + "\n");
    });
  });
  const socketPath = path.join(f.root, "inbox.sock");
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const { ClaudeCooperationBroker } = await import(fileURLToPath(new URL("../../helpers/cooperation-claude-broker.mjs", import.meta.url)));
  const broker = await new ClaudeCooperationBroker({ configDir: f.root, contextPath: contexts.contextPath("tab-1"), tabId: "tab-1", executionId: "execution-1" },
    { CLAUDE_CODE_MESSAGING_SOCKET: socketPath }).start();
  cleanups.push(() => broker.close());
  const native = new NativeAgentFeedbackPort({ contexts });
  cleanups.push(() => native.close());
  const probe = new ClaudeCooperationNativeProbe({ launchDir: f.root, nativePath: await contexts.nativeReceiptPath("tab-1") });
  await probe.bindOriginal();
  const observed = vi.spyOn(probe, "startup");
  const submit = vi.fn(async () => {
    probe.admission = { state: "submitting" };
    const delivery = await native.deliver({ recipientTabId: "tab-1", assignmentGeneration: 1, boardId: "board-1", boardRevision: 2, eventIds: ["event-1"], text: "One feedback message" });
    probe.expectDelivery(delivery, "default");
  });
  const waiting = probe.waitForStartup().then(submit);
  // Consume the rejection even if an intermediate assertion fails.
  void waiting.catch(() => undefined);
  await vi.waitFor(() => expect(observed).toHaveResolvedWith(false));
  expect(submit).not.toHaveBeenCalled();
  expect(frames).toEqual([]);
  expect(probe.startupEvidence?.transcript).toMatchObject({ state: "pending", readError: { code: "ENOENT" } });
  expect(probe.startupEvidence?.projectDirectory.state).toBe(delayed === "JSONL" ? "present" : "pending");
  await f.persist();
  // Explicitly notify the real broker; delivery also reads current receipts.
  await broker.readTurn();
  await waiting;
  expect(submit).toHaveBeenCalledTimes(1);
  expect(frames).toHaveLength(1);
  expect(probe.admission.delivery?.state).toBe("nativeAccepted");
});

it.each([
  ["running turn", ".cloudx-turn.json", { status: "running" }],
  ["wrong turn", ".cloudx-turn.json", { turnId: "other-turn" }],
  ["wrong session", ".cloudx-turn.json", { sessionId: "other-session" }],
  ["replaced conversation", ".cloudx-conversation.json", { sessionId: "other-session" }],
  ["replaced transcript", ".cloudx-conversation.json", { transcriptPath: "/other.jsonl" }],
  ["replaced execution", "native.json", { executionId: "other-execution" }],
  ["running native turn", "native.json", { currentTurn: { providerTurnId: "initial-turn", status: "running" } }],
  ["wrong native turn", "native.json", { currentTurn: { providerTurnId: "other-turn", status: "completed" } }]
] as const)("rejects %s despite ready control and readable persistence", async (_label, name, patch) => {
  const f = await fixture();
  await f.persist();
  expect(await f.probe.startup()).toBe(true);
  const value = name === "native.json" ? f.native : name === ".cloudx-turn.json" ? f.turn : f.identity;
  await f.writeReceipt(name, { ...value, ...patch });
  expect(await f.probe.startup()).toBe(false);
  expect(f.probe.admission.state).toBe("notSubmitted");
});

it.each(["", "{}\n", '{"type":"user","promptId":"other-turn","sessionId":"session-1"}\n', '{"type":"user","promptId":"initial-turn","sessionId":"session-1"}', '{"type":"user","promptId":"initial-turn","sessionId":"session-1","isSidechain":true}\n'])("requires a complete matching initial prompt in the original JSONL: %j", async text => {
  const f = await fixture();
  await f.persist(text);
  expect(await f.probe.startup()).toBe(false);
});

it("times out without submitting and retains the pending persistence state", async () => {
  const f = await fixture();
  const submit = vi.fn();
  await expect(f.probe.waitForStartup(200).then(submit)).rejects.toThrow("Original Claude turn settled and transcript readable before feedback");
  expect(submit).not.toHaveBeenCalled();
  expect(f.probe.startupEvidence?.transcript.state).toBe("pending");
});

it.each(["nativeAccepted", "queued", "unknown"] as const)("preserves %s admission with missing transcript diagnostics", async state => {
  const f = await fixture();
  const delivery = { state, reason: "Original admission result" };
  let failure: unknown = new Error("Later integration failure");
  try { f.probe.expectDelivery(delivery, "default"); }
  catch (error) { failure = error; }
  if (state !== "nativeAccepted") expect(String(failure)).toContain(state);
  const directory = path.join(f.root, "diagnostics");
  await expect(f.probe.fail(failure, { directory, inbound: "default", terminal: "Original output" })).rejects.toBe(failure);
  const [name] = await fs.readdir(directory);
  const evidence = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
  expect(evidence.admission).toEqual({ state: "returned", delivery });
  expect(evidence.current.transcript).toMatchObject({ state: "pending", readError: { code: "ENOENT" } });
  expect(evidence.current.projectDirectory.state).toBe("pending");
  expect(evidence.failure.message).toContain(state === "nativeAccepted" ? "Later integration failure" : state);
});

it.each(["hold", "refuse"] as const)("keeps %s policy's unknown requirement", async inbound => {
  const f = await fixture();
  expect(() => f.probe.expectDelivery({ state: "unknown" }, inbound)).not.toThrow();
  expect(() => f.probe.expectDelivery({ state: "nativeAccepted" }, inbound)).toThrow();
  expect(() => f.probe.expectDelivery({ state: "queued" }, inbound)).toThrow();
});

it("preserves the primary error if artifact output fails", async () => {
  const f = await fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failure = new Error("Primary admission failure");
  await expect(f.probe.fail(failure, { directory: f.nativePath, inbound: "default", terminal: "" })).rejects.toBe(failure);
  expect(log).toHaveBeenCalledWith("Claude native diagnostic capture failed:", expect.objectContaining({ code: "EEXIST" }));
  await expect(f.probe.fail(failure, { inbound: "default", terminal: "" })).rejects.toBe(failure);
});

it("captures bounded tails, pending Stop receipts and malformed receipt errors", async () => {
  const f = await fixture();
  await f.persist("x".repeat(300 * 1024) + "\n" + f.prompt + "partial");
  await f.writeReceipt(".cloudx-turn-stop.json", { transcriptPath: f.transcriptPath, payload: { prompt_id: f.turn.turnId, last_assistant_message: "Initial answer" } });
  await fs.writeFile(f.nativePath, "invalid JSON");
  const snapshot = await f.probe.snapshot();
  expect(snapshot.nativeState).toMatchObject({ state: "failed", readError: { message: expect.any(String) } });
  expect(snapshot.transcript).toMatchObject({ state: "readable", offset: expect.any(Number), partialLastLine: true });
  expect(snapshot.transcript.offset).toBeGreaterThan(0);
  expect(snapshot.transcript.records).toHaveLength(1);
  expect(snapshot.receipts[".cloudx-turn-stop.json"].value?.payload.last_assistant_message).toBe("Initial answer");
  await fs.writeFile(f.nativePath, "x".repeat(65 * 1024));
  expect((await f.probe.snapshot()).nativeState).toMatchObject({ state: "failed", readError: { message: "Receipt exceeds 65536 bytes." } });
  await fs.rm(f.transcriptPath);
  await fs.mkdir(f.transcriptPath);
  expect((await f.probe.snapshot()).transcript).toMatchObject({ state: "failed", readError: { message: "Expected a regular file." } });
});

it("finds the original prompt before a large native request blob", async () => {
  const f = await fixture();
  await f.persist(f.prompt + JSON.stringify({ type: "api-request-blob", content: "x".repeat(300 * 1024) }) + "\n" + JSON.stringify({ type: "assistant", sessionId: f.identity.sessionId }) + "\n");
  expect(await f.probe.startup()).toBe(true);
  expect(f.probe.startupEvidence?.transcript.initialPrompt).toEqual({ sessionId: f.identity.sessionId, promptId: f.turn.turnId });
  expect(f.probe.startupEvidence?.transcript.records.some(record => record.type === "user")).toBe(false);
});

it("captures startup failures before any conversation or control receipt exists", async () => {
  const f = await fixture();
  const probe = new ClaudeCooperationNativeProbe({ launchDir: path.join(f.root, "unstarted") });
  expect(await probe.startup()).toBe(false);
  const directory = path.join(f.root, "diagnostics");
  const failure = new Error("Native launch failed");
  await expect(probe.fail(failure, { directory, inbound: "default", terminal: "" })).rejects.toBe(failure);
  const [name] = await fs.readdir(directory);
  const evidence = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
  expect(evidence.admission).toEqual({ state: "notSubmitted" });
  expect(evidence.current.nativeState.state).toBe("unavailable");
  expect(evidence.current.transcript.state).toBe("unavailable");
});

it.each([
  [".cloudx-conversation.json", { sessionId: 3 }],
  [".cloudx-conversation.json", { transcriptPath: "relative.jsonl" }],
  [".cloudx-turn.json", { sessionId: "other-session" }],
  [".cloudx-turn.json", { turnId: "" }]
] as const)("rejects invalid original binding in %s: %j", async (name, patch) => {
  const f = await fixture();
  await f.writeReceipt(name, { ...(name === ".cloudx-turn.json" ? f.turn : f.identity), ...patch });
  const probe = new ClaudeCooperationNativeProbe({ launchDir: f.root, nativePath: f.nativePath });
  await expect(probe.bindOriginal()).rejects.toThrow();
  expect(probe.original).toBeUndefined();
});
