import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { isRecord } from "@cloudx/shared";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type { HardwareItem, HardwareMutationResult, HardwareOwner, HardwareRecovery, HumanRequest, HumanRequestDelivery, OperationReceipt } from "@cloudx/shared";
import { HumanRequestService } from "../requests/HumanRequestService.js";
import { HardwareService } from "./HardwareService.js";
import { HardwareHumanRequests } from "./HardwareHumanRequests.js";
import { HardwareStore } from "./HardwareStore.js";
import { HardwareError } from "./HardwareError.js";

const user: HardwareOwner = { kind: "user", userId: "local" };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(typeId = "fixture.device") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hardware-human-request-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const close = vi.fn(async () => ({ state: "completed" as const, value: null }));
  const invoke = vi.fn(async () => ({ state: "unknown" as const, error: { code: "OUTCOME_UNKNOWN", message: "Remote operation outcome is uncertain." } }));
  const provider: HardwareTypeProvider<unknown> = {
    descriptor: { id: typeId, ownerPluginId: "fixture", apiVersion: 1, configVersion: 1, displayName: "Fixture", description: "Controlled device", configSchema: { type: "object" }, operations: [{ id: "device.measure", description: "Measure", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] },
    parseConfig: value => value,
    inspectEndpoint: async () => ({ resourceKeys: ["endpoint:fixture"], ready: true, blockers: [] }),
    describeAccess: () => ({ summary: "Controlled device", details: {} }),
    connect: async (_config, context) => { context.registerCleanup(close); return { state: "completed", value: { close, invoke } }; },
    checkConnection: async () => ({ state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The checking process outcome is uncertain." } }),
  };
  const hardware = new HardwareService({ dataDir: root, registry: { values: () => [provider], get: () => provider } });
  cleanups.push(() => hardware.dispose());
  await hardware.init();
  const mutate = (action: string, input: Record<string, unknown>) => hardware.execute(action, { requestId: randomUUID(), ...input }, user) as Promise<HardwareMutationResult>;
  const settle = async (receipt: OperationReceipt) => {
    let saved!: OperationReceipt;
    await vi.waitFor(async () => {
      saved = (await hardware.execute("hardware.receipt.get", { requestId: receipt.requestId }, user) as { receipt: OperationReceipt }).receipt;
      expect(saved.state).not.toBe("running");
    });
    return saved;
  };
  const created = await mutate("hardware.items.create", { newGroupName: "Lab", item: { name: "Target", description: "", enabled: true, typeId, configVersion: 1, config: typeId === "hardware.ssh" ? { connectTimeoutMs: 1000 } : {}, tagIds: [], notes: "Do not reboot.", statuses: [], hooks: {} } });
  const item = created.receipt.result!.item as unknown as HardwareItem;
  let adapter!: HardwareHumanRequests;
  const deliver = vi.fn(async (request: HumanRequest): Promise<HumanRequestDelivery> => adapter.continueRequest(request));
  const requests = new HumanRequestService({ dataDir: root, validateScope: request => adapter.validateRequest(request), continueRequest: deliver });
  await requests.initialize(); cleanups.push(async () => requests.close());
  adapter = new HardwareHumanRequests(hardware, requests);
  await adapter.initialize(); cleanups.push(async () => adapter.close());
  const recovery = async () => {
    await settle((await mutate("hardware.reserve", { hardwareId: item.id, expectedItemRevision: item.revision, purpose: "Measure" })).receipt);
    const claim = (await hardware.snapshot(user)).reservations[0];
    const ref = { reservationId: claim.reservationId, generation: claim.generation };
    await settle((await mutate("hardware.access.open", ref)).receipt);
    await settle((await mutate("hardware.access.invoke", { ...ref, operationId: "device.measure", input: {} })).receipt);
    await adapter.synchronize();
    return requests.list().find(request => request.status === "waiting")!;
  };
  const answer = (request: HumanRequest, decision: "approve" | "decline" | "request_changes", submissionId = randomUUID()) => ({ revision: request.revision, scopeKey: request.scope.key, submissionId, answers: {}, decision });
  return { root, hardware, adapter, requests, deliver, item, invoke, close, mutate, settle, recovery, answer };
}

it.each(["decline", "request_changes"] as const)("records %s without clearing or granting access to the uncertain Hardware hold", async decision => {
  const f = await fixture();
  const request = await f.recovery();
  const before = (await f.hardware.snapshot(user)).reservations[0];
  expect(request).toMatchObject({ owner: { kind: "hardware", label: "Hardware recovery · Target" }, kind: "approval", status: "waiting" });
  expect(request.scope.action).toContain(`generation ${before.generation}`);
  expect(request.question).toContain("explicitly accepting unresolved external activity");
  expect(await f.requests.answer(request.id, f.answer(request, decision))).toMatchObject({ status: "answered", answer: { decision }, delivery: { state: "delivered" } });
  expect((await f.hardware.snapshot(user)).reservations[0]).toEqual(before);
  expect(f.close).not.toHaveBeenCalled();
});

it("delivers approval through one recorded recovery operation and reconciles that receipt after a restart", async () => {
  const f = await fixture();
  const request = await f.recovery();
  f.deliver.mockImplementationOnce(async value => {
    await f.adapter.continueRequest(value);
    throw new Error("Restart after Hardware accepted the operation but before request delivery was saved.");
  });
  const answer = f.answer(request, "approve");
  expect(await f.requests.answer(request.id, answer)).toMatchObject({ answer: { provenance: "cloudx", decision: "approve" }, delivery: { state: "unknown" } });
  await vi.waitFor(async () => expect((await f.hardware.snapshot(user)).reservations).toEqual([]));
  await f.adapter.synchronize();
  expect(f.close).toHaveBeenCalledOnce();
  await f.adapter.close(); f.requests.close();
  let nextAdapter!: HardwareHumanRequests;
  const next = new HumanRequestService({ dataDir: f.root, validateScope: value => nextAdapter.validateRequest(value), continueRequest: value => nextAdapter.continueRequest(value) });
  await next.initialize(); cleanups.push(async () => next.close());
  nextAdapter = new HardwareHumanRequests(f.hardware, next); await nextAdapter.initialize(); cleanups.push(async () => nextAdapter.close());
  await next.resumePending();
  expect(next.list().find(value => value.id === request.id)).toMatchObject({ status: "answered", answer: { submissionId: answer.submissionId }, delivery: { state: "delivered" } });
  await next.answer(request.id, answer);
  expect(f.close).toHaveBeenCalledOnce();
  expect(f.invoke).toHaveBeenCalledOnce();
  expect((await f.hardware.snapshot(user)).history.filter(event => event.kind === "override_requested")).toHaveLength(1);
});

it("supersedes an unanswered recovery after the hold generation changes and rejects the stale approval", async () => {
  const f = await fixture();
  const request = await f.recovery();
  const claim = (await f.hardware.snapshot(user)).reservations[0];
  const result = await f.mutate("hardware.forceRelease", { target: { kind: "reservation", reservationId: claim.reservationId, generation: claim.generation }, expectedHoldRevision: claim.revision, reason: "Inspect the changed recovery scope", acceptUnresolvedExternalActivity: false });
  await f.settle(result.receipt);
  await f.adapter.synchronize();
  expect(f.requests.list().find(value => value.id === request.id)?.status).toBe("superseded");
  const replacement = f.requests.list().find(value => value.status === "waiting")!;
  expect(replacement.id).not.toBe(request.id);
  expect(replacement.scope.action).toContain(`generation ${(await f.hardware.snapshot(user)).reservations[0].generation}`);
  await expect(f.requests.answer(request.id, f.answer(request, "approve"))).rejects.toThrow("changed");
  expect((await f.hardware.snapshot(user)).reservations).toHaveLength(1);
});

it("surfaces a storage setup action through the same authority and reconciles only after its saved answer", async () => {
  const f = await fixture();
  const fault = vi.spyOn(HardwareStore.prototype, "write").mockRejectedValueOnce(new HardwareError("STORE_UNAVAILABLE", "Hardware storage is unavailable.", { phase: "state_write", errno: "ENOSPC" }));
  await expect(f.mutate("hardware.groups.create", { name: "Uncommitted storage write" })).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
  fault.mockRestore();
  await f.adapter.synchronize();
  const request = f.requests.list().find(value => value.status === "waiting")!;
  expect(request).toMatchObject({ owner: { kind: "hardware", id: "storage" }, kind: "setup" });
  expect(request.reason).toContain("Repair the host storage");
  expect((await f.hardware.snapshot(user)).readiness.state).toBe("unavailable");
  await f.requests.answer(request.id, { revision: request.revision, scopeKey: request.scope.key, submissionId: randomUUID(), answers: { setup: "Freed disk space and verified write permissions." } });
  expect((await f.hardware.snapshot(user)).readiness.state).toBe("ready");
  expect(f.requests.list().find(value => value.id === request.id)).toMatchObject({ status: "answered", delivery: { state: "delivered" } });
});

it("binds a system-check recovery approval to the exact checking generation", async () => {
  const f = await fixture("hardware.ssh");
  await f.settle((await f.mutate("hardware.connection.check", { hardwareId: f.item.id, expectedItemRevision: f.item.revision })).receipt);
  await f.adapter.synchronize();
  const hold = (await f.hardware.snapshot(user)).checkHolds[0];
  const request = f.requests.list().find(value => value.status === "waiting")!;
  expect(request.owner.id).toBe(`system_check:${hold.runId}`);
  expect(request.scope.action).toContain(`generation ${hold.generation}`);
  await f.requests.answer(request.id, f.answer(request, "approve"));
  await vi.waitFor(async () => expect((await f.hardware.snapshot(user)).checkHolds).toEqual([]));
  expect(f.invoke).not.toHaveBeenCalled();
  expect((await f.hardware.snapshot(user)).history.filter(event => event.kind === "override_requested")).toHaveLength(1);
});

it.each(["waiting", "checking", "reconciling", "continued"] as const)("does not request force release during automatic %s recovery", async phase => {
  const f = await fixture();
  const previous = await f.recovery();
  const snapshot = await f.hardware.snapshot(user);
  const claim = snapshot.reservations[0];
  claim.recovery = { phase, originalRunId: snapshot.receipts.find(receipt => receipt.state === "unknown")!.runId,
    reason: "The owner-scoped recovery chain is waiting for authenticated readiness.", attempts: 2, updatedAt: "2026-11-27T21:14:46Z" };
  vi.spyOn(f.hardware, "snapshot").mockResolvedValue(snapshot);
  await f.adapter.synchronize();
  await f.adapter.synchronize();
  expect(f.requests.list().filter(request => request.status === "waiting")).toEqual([]);
  expect(f.requests.list().find(request => request.id === previous.id)?.status).toBe("superseded");
  expect(f.close).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledOnce();
});

it("answers a terminal recovery request by retrying only the exact restricted reconciliation scope", async () => {
  const f = await fixture();
  await f.recovery();
  const snapshot = await f.hardware.snapshot(user);
  const claim = snapshot.reservations[0];
  claim.recovery = { phase: "decision", originalRunId: snapshot.receipts.find(receipt => receipt.state === "unknown")!.runId,
    reason: "The configured SSH credential is missing. Repair that credential before recovery can continue.", attempts: 1, updatedAt: "2026-11-27T21:14:46Z" };
  vi.spyOn(f.hardware, "snapshot").mockResolvedValue(snapshot);
  await f.adapter.synchronize();
  const request = f.requests.list().find(request => request.status === "waiting")!;
  expect(request.kind).toBe("setup");
  await f.adapter.synchronize();
  expect(f.requests.list().filter(request => request.status === "waiting").map(request => request.id)).toEqual([request.id]);
  expect(request.reason).toBe(claim.recovery.reason);
  expect(request.scope.action).toContain(claim.recovery.originalRunId);
  expect(request.scope.action).toContain(`generation ${claim.generation}`);
  expect(request.question).toContain("does not release the reservation, acknowledge unknown effects or rerun commands");
  const execute = f.hardware.execute.bind(f.hardware);
  let receipt: OperationReceipt | undefined;
  const dispatch = vi.spyOn(f.hardware, "execute").mockImplementation(async (action, input, owner) => {
    if (!isRecord(input)) return execute(action, input, owner);
    if (action === "hardware.recovery.retry") {
      receipt = { runId: "restricted-recovery", requestId: String(input.requestId), state: "succeeded", startedAt: "2026-11-27T21:15:46Z" };
      return { receipt, replayed: false };
    }
    if (action === "hardware.receipt.get" && receipt?.requestId === input.requestId) return { receipt };
    return execute(action, input, owner);
  });
  await f.requests.answer(request.id, { revision: request.revision, scopeKey: request.scope.key, submissionId: randomUUID(),
    answers: { recovery: "Restored the exact configured credential after reviewing the original receipt." } });
  expect(dispatch.mock.calls.filter(([action]) => action === "hardware.recovery.retry")).toEqual([["hardware.recovery.retry", {
    requestId: receipt!.requestId, reservationId: claim.reservationId, generation: claim.generation,
    expectedHoldRevision: claim.revision, originalRunId: claim.recovery.originalRunId,
  }, user]]);
  expect(dispatch.mock.calls.some(([action]) => action === "hardware.forceRelease")).toBe(false);
  expect(f.close).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.requests.list().find(value => value.id === request.id)?.delivery.state).toBe("delivered");
});

it.each(["generation", "originalRunId", "revision"] as const)("rejects an old recovery answer after its %s changes", async field => {
  const f = await fixture();
  await f.recovery();
  const snapshot = await f.hardware.snapshot(user);
  const claim = snapshot.reservations[0];
  claim.recovery = { phase: "decision", originalRunId: "original-job", reason: "The remote effect requires inspection.", attempts: 1, updatedAt: "2026-11-27T21:14:46Z" } satisfies HardwareRecovery;
  vi.spyOn(f.hardware, "snapshot").mockImplementation(async () => structuredClone(snapshot));
  await f.adapter.synchronize();
  const request = f.requests.list().find(request => request.status === "waiting")!;
  if (field === "originalRunId") claim.recovery.originalRunId = "replacement-job";
  else claim[field]++;
  await f.adapter.synchronize();
  expect(f.requests.list().find(value => value.id === request.id)?.status).toBe("superseded");
  await expect(f.requests.answer(request.id, { revision: request.revision, scopeKey: request.scope.key, submissionId: randomUUID(),
    answers: { recovery: "Inspected the old operation." } })).rejects.toThrow("changed");
  expect(f.close).not.toHaveBeenCalled();
});

async function uncertainNodeDecision(code = "UNPROVED_EFFECTS") {
  const f = await fixture();
  await f.recovery();
  const snapshot = await f.hardware.snapshot(user), claim = snapshot.reservations[0];
  const blocked = snapshot.receipts.find(receipt => receipt.state === "unknown")!;
  claim.recovery = { phase: "decision", originalRunId: "original-opening", blockedRunId: blocked.runId, waitingRunIds: ["queued-prepare", "queued-download"],
    reason: "The original operation may have written files or caused external effects.", evidence: { code }, attempts: 1, updatedAt: "2026-11-27T21:14:46Z" };
  vi.spyOn(f.hardware, "snapshot").mockImplementation(async () => structuredClone(snapshot));
  await f.adapter.synchronize();
  const request = f.requests.list().find(value => value.status === "waiting")!;
  return { ...f, snapshot, claim, blocked, request };
}

it.each(["UNSAFE_LEGACY_EFFECTS", "UNPROVED_EFFECTS", "UNSAFE_RESTART"])("scopes %s approval to the blocked operation and only the listed waiting work", async code => {
  const f = await uncertainNodeDecision(code);
  expect(f.request.kind).toBe("approval");
  expect(f.request.scope.action).toContain(f.blocked.runId);
  expect(f.request.scope.action).toContain("queued-prepare, queued-download");
  expect(f.request.scope.action).toContain(`generation ${f.claim.generation}`);
  expect(f.request.question).toContain("possible file writes and external effects");
  expect(f.request.question).toContain("abandon");
  expect(f.request.question).toContain("despite the abandoned predecessor");
  const execute = f.hardware.execute.bind(f.hardware);
  let receipt: OperationReceipt | undefined;
  const dispatch = vi.spyOn(f.hardware, "execute").mockImplementation(async (action, input, owner) => {
    if (!isRecord(input)) return execute(action, input, owner);
    if (action === "hardware.recovery.acknowledge") {
      receipt = { runId: "scoped-acknowledgement", requestId: String(input.requestId), state: "succeeded", startedAt: "2026-11-27T21:15:46Z" };
      return { receipt, replayed: false };
    }
    if (action === "hardware.receipt.get" && receipt?.requestId === input.requestId) return { receipt };
    return execute(action, input, owner);
  });
  await f.requests.answer(f.request.id, f.answer(f.request, "approve"));
  expect(dispatch.mock.calls.filter(([action]) => action === "hardware.recovery.acknowledge")).toEqual([["hardware.recovery.acknowledge", {
    requestId: receipt!.requestId, reservationId: f.claim.reservationId, generation: f.claim.generation, expectedHoldRevision: f.claim.revision,
    originalRunId: f.claim.recovery!.originalRunId, blockedRunId: f.blocked.runId, waitingRunIds: ["queued-prepare", "queued-download"],
    acceptUnresolvedEffects: true, reason: `Scoped human recovery approval ${f.request.id}`,
  }, user]]);
  expect(dispatch.mock.calls.some(([action]) => action === "hardware.forceRelease" || action === "hardware.recovery.retry")).toBe(false);
  expect(f.blocked).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" } });
  expect(f.blocked.reconciliation).toBeUndefined();
  expect(f.close).not.toHaveBeenCalled();
  expect(f.invoke).toHaveBeenCalledOnce();
});

it.each(["decline", "request_changes"] as const)("does not dispatch a scoped acknowledgement after %s", async decision => {
  const f = await uncertainNodeDecision();
  const dispatch = vi.spyOn(f.hardware, "execute");
  await f.requests.answer(f.request.id, f.answer(f.request, decision));
  expect(dispatch.mock.calls.some(([action]) => action === "hardware.recovery.acknowledge")).toBe(false);
  expect(f.blocked.state).toBe("unknown");
  expect(f.invoke).toHaveBeenCalledOnce();
});

it.each(["blocked operation", "waiting work"])("supersedes scoped approval when its %s changes", async field => {
  const f = await uncertainNodeDecision();
  if (field === "blocked operation") f.claim.recovery!.blockedRunId = "different-operation";
  else f.claim.recovery!.waitingRunIds!.push("unreviewed-operation");
  await f.adapter.synchronize();
  expect(f.requests.list().find(request => request.id === f.request.id)?.status).toBe("superseded");
  await expect(f.requests.answer(f.request.id, f.answer(f.request, "approve"))).rejects.toThrow("changed");
  expect(f.invoke).toHaveBeenCalledOnce();
});

it.each(["SSH_HOST_KEY_CHANGED", "CREDENTIAL_UNAVAILABLE", "CLEANUP_UNCONFIRMED", "OWNER_CHANGED"])("keeps %s as a repair request without offering effect acknowledgement", async code => {
  const f = await uncertainNodeDecision(code);
  expect(f.request.kind).toBe("setup");
  expect(f.request.scope.action).toContain("read-only reconciliation");
});

it("does not offer acknowledgement when the blocked receipt already has verified completion", async () => {
  const f = await uncertainNodeDecision();
  f.blocked.reconciliation = { at: "2026-11-27T21:15:46Z", state: "completed", evidence: { accessRestored: true } };
  await f.adapter.synchronize();
  expect(f.requests.list().find(request => request.id === f.request.id)?.status).toBe("superseded");
  expect(f.requests.list().find(request => request.status === "waiting")?.kind).toBe("setup");
});

it("carries exact agent ownership into the request scope and supersedes a replaced attempt", async () => {
  const f = await uncertainNodeDecision();
  f.claim.owner = { kind: "agent", tabId: "owning-tab", providerId: "codex", executionId: "owning-execution", workerId: "owning-worker", attemptId: "owning-attempt" };
  await f.adapter.synchronize();
  const request = f.requests.list().find(value => value.status === "waiting")!;
  expect(request.scope).toMatchObject({ tabId: "owning-tab", executionId: "owning-execution", attemptId: "owning-attempt" });
  f.claim.owner.attemptId = "replacement-attempt";
  await f.adapter.synchronize();
  expect(f.requests.list().find(value => value.id === request.id)?.status).toBe("superseded");
  await expect(f.requests.answer(request.id, f.answer(request, "approve"))).rejects.toThrow("changed");
  expect(f.requests.list().find(value => value.status === "waiting")?.scope.attemptId).toBe("replacement-attempt");
  expect(f.invoke).toHaveBeenCalledOnce();
});


it("offers explicit scoped preparation approval instead of a read-only retry loop", async () => {
  const f = await uncertainNodeDecision("PREPARATION_FAILED");
  await f.adapter.synchronize();
  const request = f.requests.list().find(request => request.status === "waiting")!;
  expect(request.kind).toBe("approval");
  expect(request.scope.action).toContain("new preparation attempt");
  expect(request.scope.action).toContain("queued-prepare");
  expect(request.question).toContain("Prior preparation effects remain possible");
});

it("names only the already-declared queue when approving continuation after a verified nonzero result", async () => {
  const f = await uncertainNodeDecision("JOB_EXIT_FAILED");
  await f.adapter.synchronize();
  const request = f.requests.list().find(request => request.status === "waiting")!;
  expect(request.kind).toBe("approval");
  expect(request.scope.action).toContain("queued-download");
  expect(request.question).toContain("nonzero");
  expect(request.scope.action).not.toContain("read-only");
});


it("offers explicit abandonment after the preparation attempt limit", async () => {
  const f = await uncertainNodeDecision("PREPARATION_FAILED");
  f.claim.recovery!.evidence!.preparationAttempt = 8;
  await f.adapter.synchronize();
  const request = f.requests.list().find(request => request.status === "waiting")!;
  expect(request.kind).toBe("approval");
  expect(request.scope.action).toContain("Revoke Hardware reservation");
  expect(request.question).toContain("explicitly accepting unresolved external activity");
});
