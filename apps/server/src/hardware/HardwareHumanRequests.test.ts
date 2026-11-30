import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type { HardwareItem, HardwareMutationResult, HardwareOwner, HumanRequest, HumanRequestDelivery, OperationReceipt } from "@cloudx/shared";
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
