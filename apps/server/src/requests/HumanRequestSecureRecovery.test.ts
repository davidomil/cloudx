import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import type { HumanRequest, HumanRequestCreate, HumanRequestDelivery, HumanRequestRecoveryInput } from "@cloudx/shared";
import { AgentCooperationContext } from "../cooperationAgent/AgentCooperationContext.js";
import { NativeAgentFeedbackPort } from "../cooperationAgent/NativeAgentFeedbackPort.js";
import { HumanRequestService, nativeHumanRequestCreate } from "./HumanRequestService.js";
import { registerHumanRequestRoutes } from "./HumanRequestRoutes.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const binding = { owner: { kind: "forge" as const, id: "worker-305", label: "Secure setup" },
  scope: { key: "secure-setup-305", tabId: "tab-305", executionId: "execution-305", attemptId: "attempt-305", issueNumbers: [305], headSha: "a".repeat(40), action: "Collect the required setup value in native secure input." } };

async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-secure-recovery-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
function recoveryInput(request: HumanRequest, submissionId = "recover-305"): HumanRequestRecoveryInput {
  return { revision: request.revision, scopeKey: request.scope.key, submissionId };
}
function secureRequest(resolution: "pending" | "cleared" = "cleared"): HumanRequestCreate {
  return { id: "secure-request", ...binding, kind: "question", title: "Secure setup", question: "Provide the setup credential in native secure input.",
    reason: "The owning workflow needs a setup credential.", questions: [{ id: "credential", header: "Setup", question: "Provide the setup credential." }],
    native: { providerId: "codex", requestId: 42, method: "item/tool/requestUserInput", requiresSecureInput: true, resolution,
      params: { questions: [{ id: "credential", question: "Provide the setup credential.", isSecret: true }] } } };
}

it("recovers a cleared secure RPC after restart and reconciles one owning continuation without an answer or native callback", async () => {
  const dataDir = await directory();
  const contexts = new AgentCooperationContext({ dataDir, endpoint: () => "http://127.0.0.1:1/api/cooperation/agent",
    binding: () => ({ tabId: "tab-305", boardId: null, assignmentGeneration: 0, providerId: "codex", executionId: "execution-305" }) });
  await contexts.prepare("tab-305");
  const { CooperationNativeControl } = await import(fileURLToPath(new URL("../../helpers/cooperation-native-control.mjs", import.meta.url)));
  const { CodexHumanRequests } = await import(fileURLToPath(new URL("../../helpers/codex-human-requests.mjs", import.meta.url)));
  const sent = vi.fn(); let control: any;
  const tracker = new CodexHumanRequests({ connected: () => true, send: sent, observe: (value: unknown) => control.humanRequest(value) });
  control = await new CooperationNativeControl({ contextPath: contexts.contextPath("tab-305"), providerId: "codex", executionId: "execution-305", tabId: "tab-305" },
    async () => { throw new Error("Secure recovery must use the owning workflow."); }, (value: unknown) => tracker.answer(value)).start();
  cleanups.push(() => control.close());
  const native = new NativeAgentFeedbackPort({ contexts }); cleanups.push(() => native.close());
  const answerNative = vi.spyOn(native, "answerHumanRequest");
  const first = new HumanRequestService({ dataDir, native, resolveOwner: async value => nativeHumanRequestCreate(value, binding) });
  await first.initialize(); cleanups.push(() => first.close());
  tracker.fromServer({ id: 42, method: "item/tool/requestUserInput", params: { threadId: "thread-305", turnId: "turn-305",
    questions: [{ id: "credential", header: "Setup", question: "Provide the setup credential.", isSecret: true }] } });
  await control.publication; await first.refreshNative("tab-305");
  tracker.fromServer({ method: "turn/completed", params: { threadId: "thread-305", turn: { id: "turn-305" } } });
  await control.publication; await first.refreshNative("tab-305");
  const cleared = first.list()[0]!;
  expect(cleared).toMatchObject({ status: "waiting", native: { requiresSecureInput: true, resolution: "cleared" } });
  first.close();
  let effects = 0;
  const receipts = new Map<string, string>();
  const continueRequest = vi.fn(async (request: HumanRequest): Promise<HumanRequestDelivery> => {
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8")).requests[0];
    expect(saved).toMatchObject({ status: "waiting", recovery: { kind: "reissue_secure_input", submissionId: "recover-305" }, delivery: { state: "delivering" } });
    expect(request.answer).toBeUndefined(); expect(saved.answer).toBeUndefined();
    const submissionId = request.recovery!.submissionId;
    const receipt = receipts.get(submissionId);
    if (receipt) return { state: "delivered", continuationId: receipt };
    effects++; receipts.set(submissionId, "successor-attempt-305");
    throw new Error("Restart after the owner saved its successor receipt.");
  });
  const second = new HumanRequestService({ dataDir, native, continueRequest }); await second.initialize(); cleanups.push(() => second.close());
  const input = recoveryInput(second.list()[0]!);
  const [pending] = await Promise.all([second.recoverSecureInput(cleared.id, input), second.recoverSecureInput(cleared.id, input)]);
  expect(pending).toMatchObject({ status: "waiting", recovery: { kind: "reissue_secure_input" }, delivery: { state: "unknown" } });
  expect(pending.answer).toBeUndefined(); expect(effects).toBe(1);
  second.close();
  const third = new HumanRequestService({ dataDir, native, continueRequest }); await third.initialize(); cleanups.push(() => third.close());
  await third.resumePending();
  const recovered = third.list()[0]!;
  expect(recovered).toMatchObject({ status: "superseded", native: { resolution: "cleared" }, recovery: { submissionId: input.submissionId }, delivery: { state: "delivered", continuationId: "successor-attempt-305" } });
  expect(recovered.transitions.map(transition => transition.action)).toContain("secure_recovery_requested");
  expect(recovered.transitions.at(-1)?.action).toBe("secure_recovery_delivered");
  await third.recoverSecureInput(cleared.id, input); await third.resumePending();
  expect(effects).toBe(1); expect(answerNative).not.toHaveBeenCalled(); expect(sent).not.toHaveBeenCalled();
  expect(continueRequest).toHaveBeenCalledTimes(2);
});

it("rejects secret-bearing recovery payloads and untrusted origins before saving or dispatching", async () => {
  const dataDir = await directory(); const continued = vi.fn(async () => ({ state: "delivered" as const }));
  const service = new HumanRequestService({ dataDir, continueRequest: continued }); await service.initialize(); cleanups.push(() => service.close());
  const request = await service.create(secureRequest());
  const app = Fastify(); cleanups.push(() => app.close()); registerHumanRequestRoutes(app, service, ["http://localhost"]);
  const recover = (body: Record<string, unknown>, origin = "http://localhost") => app.inject({ method: "POST", url: `/api/requests/${request.id}/recover`, headers: { origin }, payload: body });
  const input = recoveryInput(request);
  expect((await recover({ ...input }, "http://untrusted")).statusCode).toBe(403);
  for (const extra of [{ answers: { credential: "private-secret-marker" } }, { decision: "approve" }, { secret: "private-secret-marker" }])
    expect((await recover({ ...input, ...extra })).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: `/api/requests/${request.id}/answer`, headers: { origin: "http://localhost" },
    payload: { ...input, answers: { credential: "private-secret-marker" } } })).statusCode).toBe(403);
  expect(continued).not.toHaveBeenCalled();
  expect(service.list()[0]!.answer).toBeUndefined(); expect(service.list()[0]!.recovery).toBeUndefined();
  expect(await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8")).not.toContain("private-secret-marker");
  const result = await recover({ ...input });
  expect(result.statusCode).toBe(200); expect(result.json().request).toMatchObject({ status: "superseded", recovery: { kind: "reissue_secure_input" } });
  expect(continued).toHaveBeenCalledOnce();
});

it("rejects stale recovery scopes, live native callbacks and cancelled owners", async () => {
  const dataDir = await directory(); let current = true; const continued = vi.fn();
  const service = new HumanRequestService({ dataDir, validateScope: async () => current, continueRequest: continued }); await service.initialize(); cleanups.push(() => service.close());
  const live = await service.create(secureRequest("pending"));
  await expect(service.recoverSecureInput(live.id, recoveryInput(live))).rejects.toMatchObject({ statusCode: 409 });
  const cleared = await service.create({ ...secureRequest(), id: "cleared" });
  await expect(service.recoverSecureInput(cleared.id, { ...recoveryInput(cleared), revision: cleared.revision + 1 })).rejects.toMatchObject({ statusCode: 409 });
  current = false;
  await expect(service.recoverSecureInput(cleared.id, recoveryInput(cleared))).rejects.toMatchObject({ statusCode: 409 });
  expect(service.list().find(request => request.id === cleared.id)?.status).toBe("superseded");
  current = true;
  const cancelled = await service.create({ ...secureRequest(), id: "cancelled" }); await service.cancelOwner("forge", binding.owner.id);
  await expect(service.recoverSecureInput(cancelled.id, recoveryInput(cancelled))).rejects.toMatchObject({ statusCode: 409 });
  expect(continued).not.toHaveBeenCalled();
});

it("retries a known owner recovery failure only on explicit continuation without accepting another recovery", async () => {
  const dataDir = await directory(); let ready = false;
  const continued = vi.fn(async (): Promise<HumanRequestDelivery> => ready ? { state: "delivered", continuationId: "successor-305" } : { state: "unavailable", reason: "Owner launch did not start." });
  const service = new HumanRequestService({ dataDir, continueRequest: continued }); await service.initialize(); cleanups.push(() => service.close());
  const request = await service.create(secureRequest()); const input = recoveryInput(request);
  const failed = await service.recoverSecureInput(request.id, input);
  expect(failed).toMatchObject({ status: "waiting", recovery: { submissionId: input.submissionId }, delivery: { state: "unavailable" } });
  await service.resumePending(); expect(continued).toHaveBeenCalledOnce();
  await expect(service.recoverSecureInput(request.id, { ...input, submissionId: "another-recovery" })).rejects.toMatchObject({ statusCode: 409 });
  ready = true;
  const recovered = await service.retryDelivery(request.id, { revision: failed.revision, scopeKey: failed.scope.key });
  expect(recovered).toMatchObject({ status: "superseded", delivery: { state: "delivered" } });
  expect(continued).toHaveBeenCalledTimes(2);
});

it("does not dispatch secure recovery when its durable checkpoint cannot be saved", async () => {
  const dataDir = await directory(); const continued = vi.fn(async () => ({ state: "delivered" as const }));
  const service = new HumanRequestService({ dataDir, continueRequest: continued }); await service.initialize(); cleanups.push(() => service.close());
  const request = await service.create(secureRequest());
  vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("Recovery checkpoint could not be saved."), { code: "ENOSPC" }));
  await expect(service.recoverSecureInput(request.id, recoveryInput(request))).rejects.toThrow("checkpoint could not be saved");
  expect(continued).not.toHaveBeenCalled();
  expect(service.list()[0]!.recovery).toBeUndefined();
  expect(JSON.parse(await fs.readFile(path.join(dataDir, "human-requests.json"), "utf8")).requests[0].recovery).toBeUndefined();
});
