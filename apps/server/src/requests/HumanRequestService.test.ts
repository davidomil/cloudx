import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import type { HumanRequestAnswerInput, HumanRequestCreate } from "@cloudx/shared";
import { HumanRequestService, nativeHumanRequestCreate } from "./HumanRequestService.js";
import { registerHumanRequestRoutes } from "./HumanRequestRoutes.js";
import { AgentCooperationContext } from "../cooperationAgent/AgentCooperationContext.js";
import { NativeAgentFeedbackPort } from "../cooperationAgent/NativeAgentFeedbackPort.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const scope = { key: "cutover-304", attemptId: "attempt-1", executionId: "execution-1", tabId: "tab-1", issueNumbers: [303, 304], headSha: "a".repeat(40), action: "Replace the architecture described by ADR 304", artifact: { path: "docs/304.md", revision: "a".repeat(40) } };
const input: HumanRequestCreate = { id: "decision-304", owner: { kind: "forge", id: "worker-1", label: "Improvements" }, scope,
  kind: "approval", title: "Approve ADR 304", question: "Approve this cutover?", reason: "This breaks the architecture contract." };
const answer = (revision = 1): HumanRequestAnswerInput => ({ revision, scopeKey: scope.key, submissionId: "submission-1", answers: {}, decision: "approve" });
async function directory(): Promise<string> { const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-human-request-")); cleanups.push(() => fs.rm(root, { recursive: true, force: true })); return root; }

it("persists the ADR decision before one owner continuation and retains both issues after restart", async () => {
  const dataDir = await directory();
  const continueRequest = vi.fn(async () => {
    const store = JSON.parse(await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8"));
    expect(store.requests[0]).toMatchObject({ status: "answered", answer: { decision: "approve", provenance: "cloudx" }, delivery: { state: "delivering" } });
    return { state: "delivered" as const, continuationId: "attempt-2" };
  });
  const service = new HumanRequestService({ dataDir, continueRequest });
  await service.initialize(); await service.create(input);
  expect(service.pendingForOwner("forge", "worker-1")).toHaveLength(1);
  await Promise.all([service.answer("decision-304", answer()), service.answer("decision-304", answer())]);
  expect(continueRequest).toHaveBeenCalledTimes(1);
  await expect(service.answer("decision-304", { ...answer(), submissionId: "conflicting", decision: "decline" })).rejects.toMatchObject({ statusCode: 409 });
  const restarted = new HumanRequestService({ dataDir, continueRequest }); await restarted.initialize(); await restarted.resumePending();
  expect(continueRequest).toHaveBeenCalledTimes(1);
  expect(restarted.list()[0]).toMatchObject({ scope: { issueNumbers: [303, 304] }, delivery: { state: "delivered", continuationId: "attempt-2" } });
});

it("shows saved uncertain delivery and reconciles it through the owner's matching continuation receipt", async () => {
  const dataDir = await directory(); let effects = 0; const receipts = new Set<string>();
  const service = new HumanRequestService({ dataDir, continueRequest: async request => { effects += 1; receipts.add(request.answer!.submissionId); throw new Error("Connection lost after native acceptance"); } });
  await service.initialize(); await service.create(input); await service.answer(input.id!, answer());
  expect(service.list()[0]).toMatchObject({ status: "answered", delivery: { state: "unknown" } });
  expect(service.pendingForOwner("forge", "worker-1")).toHaveLength(1);
  const restarted = new HumanRequestService({ dataDir, continueRequest: async request => { expect(receipts.has(request.answer!.submissionId)).toBe(true); return { state: "delivered", continuationId: "attempt-2" }; } });
  await restarted.initialize(); await restarted.resumePending(); expect(effects).toBe(1);
  expect(restarted.list()[0].delivery.state).toBe("delivered");
});

it.each(["decline", "request_changes"] as const)("records %s without granting approval", async decision => {
  const dataDir = await directory(); const continued = vi.fn(async (_request: unknown) => ({ state: "delivered" as const }));
  const service = new HumanRequestService({ dataDir, continueRequest: continued }); await service.initialize(); await service.create(input);
  await service.answer(input.id!, { ...answer(), decision }); expect(continued.mock.calls[0]?.[0]).toMatchObject({ answer: { decision } });
});

it("rejects a changed head, stale revision, cancelled owner, and invalid producer structure", async () => {
  const dataDir = await directory(); let current = true; const continued = vi.fn();
  const service = new HumanRequestService({ dataDir, validateScope: async () => current, continueRequest: continued }); await service.initialize(); await service.create(input);
  await expect(service.answer(input.id!, answer(2))).rejects.toMatchObject({ statusCode: 409 });
  current = false; await expect(service.answer(input.id!, answer())).rejects.toMatchObject({ statusCode: 409 });
  expect(service.list()[0].status).toBe("superseded");
  current = true; await service.create({ ...input, id: "cancelled" }); await service.cancelOwner("forge", "worker-1");
  await expect(service.answer("cancelled", answer())).rejects.toMatchObject({ statusCode: 409 });
  await expect(service.create({ ...input, id: "bad", scope: { ...scope, headSha: "main" } })).rejects.toMatchObject({ statusCode: 400 });
  await expect(service.create({ ...input, id: "bad-path", scope: { ...scope, artifact: { path: "../secret" } } })).rejects.toMatchObject({ statusCode: 400 });
  expect(continued).not.toHaveBeenCalled();
});

it("keeps multiple requests independent and records same-work successor ownership", async () => {
  const service = new HumanRequestService({ dataDir: await directory() }); await service.initialize(); await service.create(input); await service.create({ ...input, id: "second" });
  await service.supersede("second", "Replaced by a new artifact revision");
  await service.transfer(input.id!, { ...scope, key: "successor", attemptId: "attempt-2", executionId: "execution-2" });
  await expect(service.answer(input.id!, answer())).rejects.toMatchObject({ statusCode: 409 });
  await expect(service.transfer(input.id!, { ...scope, headSha: "b".repeat(40) })).rejects.toMatchObject({ statusCode: 409 });
  expect(service.pendingForOwner("forge", "worker-1")).toHaveLength(1);
  expect(service.list()[0].transitions.at(-1)).toMatchObject({ action: "owner_transferred", attemptId: "attempt-2" });
});

it("validates real answer routes and denies cross-origin decisions", async () => {
  const service = new HumanRequestService({ dataDir: await directory(), continueRequest: async () => ({ state: "delivered" }) }); await service.initialize(); await service.create(input);
  const app = Fastify(); cleanups.push(() => app.close()); registerHumanRequestRoutes(app, service, ["http://localhost"]);
  expect((await app.inject({ method: "GET", url: "/api/requests" })).json().requests).toHaveLength(1);
  expect((await app.inject({ method: "POST", url: "/api/requests/decision-304/answer", payload: answer() })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: "/api/requests/decision-304/answer", headers: { origin: "http://localhost" }, payload: {} })).statusCode).toBe(400);
  const result = await app.inject({ method: "POST", url: "/api/requests/decision-304/answer", headers: { origin: "http://localhost" }, payload: answer() });
  expect(result.statusCode).toBe(200); expect(result.json().request.answer.decision).toBe("approve");
});

it("captures native questions at the real private broker boundary and reconciles one answer receipt across server restart", async () => {
  const dataDir = await directory();
  const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent", binding: () => ({ tabId: "tab-1", boardId: null, assignmentGeneration: 0, providerId: "codex", executionId: "execution-1" }) }); await contexts.prepare("tab-1");
  const { CooperationNativeControl } = await import(fileURLToPath(new URL("../../helpers/cooperation-native-control.mjs", import.meta.url)));
  const { CodexHumanRequests } = await import(fileURLToPath(new URL("../../helpers/codex-human-requests.mjs", import.meta.url)));
  const sent = vi.fn(); let control: any;
  const tracker = new CodexHumanRequests({ connected: () => true, send: sent, observe: (value: unknown) => control.humanRequest(value) });
  control = await new CooperationNativeControl({ contextPath: contexts.contextPath("tab-1"), providerId: "codex", executionId: "execution-1", tabId: "tab-1" }, async () => { throw new Error("A human answer must not steer or start a turn"); }, (value: unknown) => tracker.answer(value)).start(); cleanups.push(() => control.close());
  const native = new NativeAgentFeedbackPort({ contexts }); cleanups.push(() => native.close());
  const continued = vi.fn(async (_request: unknown) => ({ state: "delivered" as const }));
  const service = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, input), continueRequest: continued }); await service.initialize();
  tracker.fromServer({ id: 42, method: "item/tool/requestUserInput", params: { threadId: "thread-1", turnId: "turn-1", questions: [{ id: "cutover", header: "ADR", question: "Approve this cutover?", options: [{ label: "Approve", description: "Perform this cutover" }] }] } });
  await control.publication; await service.refreshNative("tab-1");
  const request = service.list()[0]!; expect(request.native).toMatchObject({ requestId: 42, resolution: "pending" });
  await service.answer(request.id, { revision: request.revision, scopeKey: request.scope.key, submissionId: "native-answer-1", answers: { cutover: "Approve" } });
  expect(sent).toHaveBeenCalledExactlyOnceWith({ id: 42, result: { answers: { cutover: { answers: ["Approve"] } } } }); expect(continued).not.toHaveBeenCalled();
  service.close();
  // Simulate losing the server's final delivery save after native acceptance.
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8")); saved.requests[0].delivery.state = "delivering";
  await fs.writeFile(path.join(dataDir, "human-requests.json"), JSON.stringify(saved));
  const restarted = new HumanRequestService({ dataDir, native, continueRequest: continued }); await restarted.initialize(); await restarted.resumePending();
  expect(restarted.list()[0].delivery.state).toBe("delivered"); expect(sent).toHaveBeenCalledTimes(1); expect(continued).not.toHaveBeenCalled();
});

it("rejects reused producer identity for changed actions, artifacts, or question wording", async () => {
  const service = new HumanRequestService({ dataDir: await directory() }); await service.initialize(); await service.create(input);
  expect((await service.create(input)).id).toBe(input.id);
  for (const changed of [{ ...input, question: "Approve something else?" }, { ...input, scope: { ...scope, action: "Approve unrelated destructive work" } },
    { ...input, scope: { ...scope, artifact: { path: "docs/other.md" } } }]) await expect(service.create(changed)).rejects.toMatchObject({ statusCode: 409 });
});

it("supersedes an accepted undelivered answer without erasing its provenance or continuing stale work", async () => {
  const dataDir = await directory(); const service = new HumanRequestService({ dataDir, continueRequest: async () => ({ state: "unknown", reason: "No receipt" }) });
  await service.initialize(); await service.create(input); await service.answer(input.id!, answer());
  await service.supersede(input.id!, "The checked-out head changed before continuation");
  expect(service.list()[0]).toMatchObject({ status: "superseded", answer: { decision: "approve", provenance: "cloudx" } });
  const continued = vi.fn(); const restarted = new HumanRequestService({ dataDir, continueRequest: continued }); await restarted.initialize(); await restarted.resumePending();
  expect(continued).not.toHaveBeenCalled();
});

it("never dispatches an in-memory approval after its durable answer save fails", async () => {
  const dataDir = await directory(); const continued = vi.fn(async (_request: unknown) => ({ state: "delivered" as const }));
  const service = new HumanRequestService({ dataDir, continueRequest: continued }); await service.initialize(); await service.create(input);
  const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("Disk write failed before answer rename"));
  await expect(service.answer(input.id!, answer())).rejects.toThrow("Disk write failed");
  expect(service.list()[0]).toMatchObject({ status: "waiting" }); expect(service.list()[0].answer).toBeUndefined();
  await service.resumePending(); expect(continued).not.toHaveBeenCalled(); rename.mockRestore();
  await service.initialize(); await service.answer(input.id!, answer()); expect(continued).toHaveBeenCalledTimes(1);
});

it("retains native request time and initial direct answer provenance, and recovers after one malformed native observation", async () => {
  let listener!: (value: any) => void; const events: any[] = [];
  const native = { onHumanRequest: (callback: typeof listener) => { listener = callback; return () => undefined; }, refresh: async () => { for (const event of events.splice(0)) listener(event); } } as unknown as NativeAgentFeedbackPort;
  const service = new HumanRequestService({ dataDir: await directory(), native, resolveOwner: async value => nativeHumanRequestCreate(value, input) }); await service.initialize();
  events.push({ tabId: "tab-1", providerId: "codex", executionId: "execution-1", requestId: "bad", method: "item/tool/requestUserInput", params: { questions: [] }, resolution: "pending" });
  await expect(service.refreshNative()).rejects.toThrow("question");
  const requestedAt = "2026-11-27T19:00:00.000Z";
  events.push({ tabId: "tab-1", providerId: "codex", executionId: "execution-1", requestId: "answered", method: "item/commandExecution/requestApproval", params: { command: "printf safe" }, requestedAt,
    resolution: "answered", response: { decision: "acceptForSession" } });
  await service.refreshNative();
  expect(service.list()[0]).toMatchObject({ createdAt: requestedAt, status: "answered", answer: { provenance: "native", decision: "approve" }, native: { response: { decision: "acceptForSession" } } });
});

it("requires explicit scoped continuation after a known delivery failure and never forces uncertain native delivery", async () => {
  const continued = vi.fn(async (_request: unknown) => ({ state: "unavailable" as const, reason: "Preparation failed before dispatch" }));
  const service = new HumanRequestService({ dataDir: await directory(), continueRequest: continued }); await service.initialize(); await service.create(input); await service.answer(input.id!, answer());
  await service.resumePending(); expect(continued).toHaveBeenCalledTimes(1);
  const current = service.list()[0]!;
  await expect(service.retryDelivery(current.id, { revision: current.revision - 1, scopeKey: current.scope.key })).rejects.toMatchObject({ statusCode: 409 });
  await service.retryDelivery(current.id, { revision: current.revision, scopeKey: current.scope.key });
  expect(continued).toHaveBeenCalledTimes(2);
  const uncertain = new HumanRequestService({ dataDir: await directory(), continueRequest: async () => ({ state: "unknown" }) }); await uncertain.initialize(); await uncertain.create(input); await uncertain.answer(input.id!, answer());
  const unknown = uncertain.list()[0]!;
  await expect(uncertain.retryDelivery(unknown.id, { revision: unknown.revision, scopeKey: unknown.scope.key })).rejects.toMatchObject({ statusCode: 409 });
});

it("keeps secret native answers out of broker receipts, durable history, and the request API", async () => {
  const dataDir = await directory();
  const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent", binding: () => ({ tabId: "tab-1", boardId: null, assignmentGeneration: 0, providerId: "codex", executionId: "execution-1" }) }); await contexts.prepare("tab-1");
  const { CooperationNativeControl } = await import(fileURLToPath(new URL("../../helpers/cooperation-native-control.mjs", import.meta.url)));
  const { CodexHumanRequests } = await import(fileURLToPath(new URL("../../helpers/codex-human-requests.mjs", import.meta.url)));
  let control: any; const sent = vi.fn();
  const tracker = new CodexHumanRequests({ connected: () => true, send: sent, observe: (value: unknown) => control.humanRequest(value) });
  control = await new CooperationNativeControl({ contextPath: contexts.contextPath("tab-1"), providerId: "codex", executionId: "execution-1", tabId: "tab-1" }, async () => ({ state: "unavailable" }), (value: unknown) => tracker.answer(value)).start(); cleanups.push(() => control.close());
  const native = new NativeAgentFeedbackPort({ contexts }); cleanups.push(() => native.close());
  const continued = vi.fn(); const service = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, input), continueRequest: continued }); await service.initialize();
  tracker.fromServer({ id: "secret-question", method: "item/tool/requestUserInput", params: { threadId: "thread-1", turnId: "turn-1", questions: [{ id: "credential", header: "Credential", question: "Enter the credential in the native client", isSecret: true }] } });
  await control.publication; await service.refreshNative("tab-1");
  const request = service.list()[0]!; expect(request.native?.requiresSecureInput).toBe(true);
  const app = Fastify(); cleanups.push(() => app.close()); registerHumanRequestRoutes(app, service, ["http://localhost"]);
  const attempted = await app.inject({ method: "POST", url: `/api/requests/${request.id}/answer`, headers: { origin: "http://localhost" }, payload: { revision: request.revision, scopeKey: request.scope.key, submissionId: "secret-submit", answers: { credential: "cloudx-secret-value" } } });
  expect(attempted.statusCode).toBe(403); expect(attempted.body).toContain("secure input interface");
  tracker.fromClient({ id: "secret-question", result: { answers: { credential: { answers: ["native-secret-value"] } } } });
  await control.publication; await service.refreshNative("tab-1");
  expect(service.list()[0]).toMatchObject({ status: "answered", answer: { provenance: "native", answers: { credential: "[Secret answer redacted]" } }, delivery: { state: "delivered" } });
  const receipt = await fs.readFile(await contexts.nativeReceiptPath("tab-1"), "utf8");
  const store = await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8");
  const api = await app.inject({ method: "GET", url: "/api/requests" });
  for (const content of [receipt, store, api.body]) {
    expect(content).not.toContain("native-secret-value"); expect(content).not.toContain("cloudx-secret-value"); expect(content).toContain("[Secret answer redacted]");
  }
  expect(sent).not.toHaveBeenCalled(); expect(continued).not.toHaveBeenCalled();
});

it("redacts a secret response independently when an adapter emits unsanitized native data", async () => {
  let listener!: (value: any) => void;
  const native = { onHumanRequest: (callback: typeof listener) => { listener = callback; return () => undefined; }, refresh: async () => undefined } as unknown as NativeAgentFeedbackPort;
  const dataDir = await directory(); const service = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, input) }); await service.initialize();
  listener({ tabId: "tab-1", providerId: "codex", executionId: "execution-1", requestId: "adapter-secret", method: "item/tool/requestUserInput", resolution: "answered",
    params: { questions: [{ id: "secret", header: "Credential", question: "Enter the credential", isSecret: true }, { id: "context", header: "Context", question: "Optional context" }] },
    response: { answers: { secret: { answers: ["adapter-secret-value"] }, context: { answers: ["sensitive-sibling-context"] } }, other: "adapter-secret-value" } });
  await service.refreshNative();
  const file = await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8");
  expect(file).not.toContain("adapter-secret-value"); expect(file).not.toContain("sensitive-sibling-context");
  expect(service.list()[0]).toMatchObject({ native: { requiresSecureInput: true }, answer: { provenance: "native", answers: { secret: "[Secret answer redacted]", context: "[Secret answer redacted]" } } });
});


it("rejects partial commit identifiers and malformed persisted wait timestamps", async () => {
  const dataDir = await directory();
  const service = new HumanRequestService({ dataDir }); await service.initialize();
  await expect(service.create({ ...input, scope: { ...scope, headSha: "a".repeat(41) } })).rejects.toThrow("exact commit SHA");
  await service.create(input);
  const storePath = path.join(dataDir, "human-requests.json");
  const saved = JSON.parse(await fs.readFile(storePath, "utf8"));
  saved.requests[0].createdAt = "invalid-date";
  await fs.writeFile(storePath, JSON.stringify(saved));
  await expect(new HumanRequestService({ dataDir }).initialize()).rejects.toThrow("persisted human request is invalid");
});
