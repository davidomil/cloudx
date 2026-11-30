import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HumanRequestCreate } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";
import { AgentCooperationContext } from "../cooperationAgent/AgentCooperationContext.js";
import { NativeAgentFeedbackPort } from "../cooperationAgent/NativeAgentFeedbackPort.js";
import { loadConfig } from "../config.js";
import { buildServer, buildServices } from "../server.js";
import { HumanRequestService, nativeHumanRequestCreate } from "./HumanRequestService.js";

const { CooperationNativeControl } = await import(fileURLToPath(new URL("../../helpers/cooperation-native-control.mjs", import.meta.url)));
const { CodexHumanRequests } = await import(fileURLToPath(new URL("../../helpers/codex-human-requests.mjs", import.meta.url)));
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const binding: Pick<HumanRequestCreate, "owner" | "scope"> = {
  owner: { kind: "forge", id: "worker", label: "Scoped native questions" },
  scope: { key: "scope", tabId: "tab", executionId: "execution", attemptId: "attempt", issueNumbers: [305], action: "Answer the native questions", headSha: "a".repeat(40) }
};
const questions = [
  { id: "q1", header: "First", question: "What should happen first?" },
  { id: "q2", header: "Second", question: "What should happen next?" },
  { id: "q3", header: "Third", question: "Any additional context?" }
];

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-unanswered-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent",
    binding: () => ({ tabId: "tab", providerId: "codex", executionId: "execution", boardId: null, assignmentGeneration: 0 }) });
  await contexts.prepare("tab");
  const control = await new CooperationNativeControl({ contextPath: contexts.contextPath("tab"), providerId: "codex", executionId: "execution", tabId: "tab" },
    async () => { throw new Error("Observing a native response must not continue the worker."); }).start();
  cleanups.push(() => control.close());
  const tracker = new CodexHumanRequests({ connected: () => true, observe: (value: unknown) => control.humanRequest(value) });
  const native = new NativeAgentFeedbackPort({ contexts });
  cleanups.push(() => native.close());
  const continued = vi.fn();
  const service = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, binding), continueRequest: continued });
  await service.initialize(); cleanups.push(() => service.close());
  tracker.fromServer({ id: "questions", method: "item/tool/requestUserInput", params: { threadId: "thread", turnId: "turn", questions } });
  await control.publication; await service.refreshNative("tab");
  async function submit(answers: Record<string, { answers: string[] }>) {
    tracker.fromClient({ id: "questions", result: { answers } });
    await control.publication; await service.refreshNative("tab");
  }
  return { root, dataDir, service, continued, submit };
}

const cases: { name: string; response: Record<string, { answers: string[] }>; expected: Record<string, string> }[] = [
  { name: "empty answer lists", response: { q1: { answers: [] }, q2: { answers: [] }, q3: { answers: [] } }, expected: {} },
  { name: "an empty answer map", response: {}, expected: {} },
  { name: "partial answers", response: { q1: { answers: ["Keep the existing API", "Revise the proposal"] }, q2: { answers: [] } }, expected: { q1: "Keep the existing API\nRevise the proposal" } },
  { name: "blank answers", response: { q1: { answers: ["   "] }, q2: { answers: [""] } }, expected: {} }
];

it.each(cases)("persists $name as native unanswered outcomes that reload successfully", async ({ response, expected }) => {
  const fixtureState = await fixture();
  await fixtureState.submit(response);
  const current = fixtureState.service.list()[0]!;
  expect(current).toMatchObject({ status: "answered", native: { resolution: "answered", response: { answers: response } },
    answer: { provenance: "native", answers: { q1: "[Not answered in native client]", q2: "[Not answered in native client]", q3: "[Not answered in native client]", ...expected } }, delivery: { state: "delivered" } });
  const saved = JSON.parse(await fs.readFile(path.join(fixtureState.dataDir, "human-requests.json"), "utf8"));
  expect(saved.requests[0]).toEqual(current);
  const restarted = new HumanRequestService({ dataDir: fixtureState.dataDir, continueRequest: fixtureState.continued });
  await restarted.initialize(); await restarted.resumePending();
  expect(restarted.list()).toEqual([current]); expect(fixtureState.continued).not.toHaveBeenCalled();
});

it("keeps CloudX answers strict when the native provider allows unanswered questions", async () => {
  const { service, continued } = await fixture(); const current = service.list()[0]!;
  const incomplete: Record<string, string>[] = [{ q1: "", q2: "answer", q3: "answer" }, { q1: "answer" }, {}];
  for (const answers of incomplete) {
    await expect(service.answer(current.id, { revision: current.revision, scopeKey: current.scope.key, submissionId: "cloudx-answer", answers })).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(service.list()[0]).toMatchObject({ status: "waiting" }); expect(continued).not.toHaveBeenCalled();
});

it("starts the production server twice with skipped native questions in its persisted request history", async () => {
  const { root, dataDir, service, submit } = await fixture();
  await submit({ q1: { answers: ["A concrete answer"] }, q2: { answers: [] } });
  service.close();
  const config = loadConfig({ CLOUDX_DATA_DIR: dataDir, CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent", CLOUDX_APP_SERVER_ENABLED: "false",
    CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "missing-web-dist") });
  for (let restart = 0; restart < 2; restart += 1) {
    const services = buildServices(config);
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/requests", headers: { host: `${config.host}:${config.port}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json().requests).toHaveLength(1);
      expect(response.json().requests[0]).toMatchObject({ answer: { provenance: "native", answers: { q1: "A concrete answer", q2: "[Not answered in native client]", q3: "[Not answered in native client]" } } });
    } finally { await app.close(); }
  }
});
