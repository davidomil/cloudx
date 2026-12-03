import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareConnection, HardwareTypeProvider } from "@cloudx/plugin-api";
import type { HardwareMutationResult, HardwareOwner, HardwareReservationRecord, HumanRequest, OperationReceipt, ProviderOutcome, SshConfig } from "@cloudx/shared";
import { HumanRequestService } from "../requests/HumanRequestService.js";
import { HardwareHumanRequests } from "./HardwareHumanRequests.js";
import { HardwareService } from "./HardwareService.js";
import { validateHardwareState } from "./HardwareStore.js";

const operator: HardwareOwner = { kind: "user", userId: "local" };
const owner: HardwareOwner = { kind: "agent", providerId: "codex", tabId: "approved-tab", executionId: "approved-execution" };
const completed = <T>(value: T): ProviderOutcome<T> => ({ state: "completed", value });
const cleanups: Array<() => Promise<unknown>> = [];
let sequence = 0;
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const mutate = (service: HardwareService, action: string, input: Record<string, unknown>, candidate: HardwareOwner = operator) =>
  service.execute(action, { requestId: `approved-scope-${++sequence}`, ...input }, candidate) as Promise<HardwareMutationResult>;
const claim = async (service: HardwareService) => (await service.snapshot(operator)).reservations[0];
const receipt = async (service: HardwareService, original: OperationReceipt) =>
  (await service.execute("hardware.receipt.get", { requestId: original.requestId }, owner) as { receipt: OperationReceipt }).receipt;
const idle = (service: HardwareService) => vi.waitFor(() => expect((service as unknown as { tasks: Map<string, unknown> }).tasks.size).toBe(0), { timeout: 4000 });
async function due(service: HardwareService) {
  await (service as unknown as { change(update: (next: { reservations: HardwareReservationRecord[] }) => void): Promise<void> }).change(next => {
    for (const held of next.reservations) if (held.recovery?.nextCheckAt) held.recovery.nextCheckAt = "2000-01-01T00:00:00.000Z";
  });
  await (service as unknown as { checkScheduledStatuses(): Promise<void> }).checkScheduledStatuses();
  await idle(service);
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hardware-approved-scope-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const close = vi.fn(async () => completed(null));
  const invoke = vi.fn<HardwareConnection["invoke"]>(async () => completed({ exitCode: 0, stdout: "dispatched", stderr: "" }));
  let repaired = false, setupFailure: string | undefined;
  const inspectEnvironment = vi.fn<NonNullable<HardwareConnection["inspectEnvironment"]>>(async () => setupFailure
    ? { state: "failed", effects: "none", error: { code: setupFailure, message: "Repair the declared endpoint setup." } }
    : completed({ machineId: "approved-machine", bootId: "approved-boot" }));
  const reconcileJob = vi.fn<NonNullable<HardwareConnection["reconcileJob"]>>(async (_identity, input) => completed({
    state: "completed", machineId: "approved-machine", bootId: "approved-boot",
    result: { exitCode: input.script === "check-cache" ? 1 : input.script === "restore-cache" && !repaired ? 7 : 0, stdout: String(input.script), stderr: "" },
  }));
  const connection: HardwareConnection = { close, invoke, inspectEnvironment, reconcileJob };
  const provider: HardwareTypeProvider<SshConfig> = {
    descriptor: { id: "hardware.ssh", ownerPluginId: "hardware", apiVersion: 1, configVersion: 1, displayName: "SSH", description: "Scoped recovery fixture", configSchema: { type: "object" }, operations: [{ id: "ssh.job", description: "Declared job", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] },
    parseConfig: value => value as SshConfig,
    inspectEndpoint: async () => ({ resourceKeys: ["ssh:scope.example:22"], ready: setupFailure !== "ENDPOINT_UNAVAILABLE", blockers: setupFailure === "ENDPOINT_UNAVAILABLE" ? ["Repair local credential readiness."] : [] }),
    describeAccess: () => ({ summary: "Scoped SSH", details: {} }),
    connect: async (_config, context) => { context.registerCleanup(close); return completed(connection); },
  };
  const createService = async () => {
    const service = new HardwareService({ dataDir: root, registry: { values: () => [provider], get: () => provider }, ownerState: () => "active" });
    cleanups.push(() => service.dispose()); await service.init(); return service;
  };
  const requestsFor = async (service: HardwareService) => {
    let adapter!: HardwareHumanRequests;
    const requests = new HumanRequestService({ dataDir: root, validateScope: request => adapter.validateRequest(request), continueRequest: request => adapter.continueRequest(request) });
    await requests.initialize(); cleanups.push(async () => requests.close());
    adapter = new HardwareHumanRequests(service, requests); await adapter.initialize(); cleanups.push(() => adapter.close());
    const current = async () => { await adapter.synchronize(); return requests.list().find(request => request.status === "waiting")!; };
    const answer = async (request: HumanRequest) => requests.answer(request.id, { revision: request.revision, scopeKey: request.scope.key, submissionId: `answer-${++sequence}`, answers: request.kind === "setup" ? { recovery: "The exact setup problem was repaired." } : {}, ...(request.kind === "approval" ? { decision: "approve" as const } : {}) });
    return { current, answer, close: async () => { await adapter.close(); requests.close(); } };
  };
  const service = await createService();
  await mutate(service, "hardware.items.create", { newGroupName: "Approval rack", item: { name: "Preparation node", description: "", enabled: true, typeId: "hardware.ssh", configVersion: 1, config: { host: "scope.example", port: 22, username: "researcher", auth: { kind: "agent" }, connectTimeoutMs: 1000 }, tagIds: [], notes: "Do not reboot.", statuses: [], hooks: {} } });
  const item = (await service.snapshot(operator)).items[0].item;
  const reserved = await mutate(service, "hardware.reserve", { hardwareId: item.id, expectedItemRevision: item.revision, purpose: "Continue only approved work" }, owner);
  const ref = { reservationId: reserved.reservation!.reservationId, generation: reserved.reservation!.generation };
  const opened = await mutate(service, "hardware.access.open", ref, owner); await idle(service);
  expect((await receipt(service, opened.receipt)).state).toBe("succeeded");
  const queue = (target: HardwareService, script: string, preparation = false) => mutate(target, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: {
    script, timeoutMs: 1000, maxOutputBytes: 4096, recovery: { interrupted: "manual", ...(preparation ? { preparation: { checkScript: "check-cache", prepareScript: "restore-cache", verifyScript: "verify-cache" } } : {}) },
  } }, owner);
  const original = (await queue(service, "approved-workload", true)).receipt;
  await due(service); await due(service);
  expect((await claim(service)).recovery).toMatchObject({ phase: "decision", blockedRunId: original.runId, evidence: { code: "PREPARATION_FAILED" } });
  const requests = await requestsFor(service), approval = await requests.current();
  expect(approval.kind).toBe("approval"); expect(approval.scope.action).toContain(original.runId);
  expect(await requests.answer(approval)).toMatchObject({ delivery: { state: "delivered" } });
  await expect(queue(service, "unapproved-workload")).rejects.toMatchObject({ code: "INVALID_PHASE" });
  return { service, root, createService, requestsFor, requests, ref, original, invoke, queue, repair: () => { repaired = true; }, setup: (failure?: string) => { setupFailure = failure; } };
}

describe("approved Hardware continuation scope", () => {
  it.each([
    ["CREDENTIAL_UNAVAILABLE", false], ["CREDENTIAL_UNAVAILABLE", true],
    ["SSH_HOST_KEY_REJECTED", false], ["ENDPOINT_UNAVAILABLE", false],
  ] as const)("keeps unrelated work rejected after %s repair, with restart %s", async (code, restart) => {
    const f = await fixture(); f.setup(code);
    await due(f.service);
    expect((await claim(f.service)).recovery).toMatchObject({ phase: "decision", evidence: { code } });
    let service = f.service, requests = f.requests;
    if (restart) { await requests.close(); await service.dispose(); service = await f.createService(); requests = await f.requestsFor(service); }
    const setup = await requests.current(); expect(setup.kind).toBe("setup");
    f.setup(); f.repair();
    expect(await requests.answer(setup)).toMatchObject({ delivery: { state: "delivered" } });
    await expect(f.queue(service, "unapproved-workload")).rejects.toMatchObject({ code: "INVALID_PHASE" });
    const persisted = validateHardwareState(JSON.parse(await fs.readFile(path.join(f.root, "hardware/state.json"), "utf8")));
    expect(persisted.reservations[0].recovery!.authorizedWaitingRunIds).toEqual([f.original.runId]);
    for (let stage = 0; stage < 6 && (await claim(service)).recovery?.phase !== "continued"; stage++) await due(service);
    expect((await claim(service)).recovery?.phase).toBe("continued");
    expect(f.invoke.mock.calls.filter(call => call[1].script === "approved-workload")).toHaveLength(1);
    expect(f.invoke.mock.calls.filter(call => call[1].script === "unapproved-workload")).toHaveLength(0);
  });

  it("retains the exact approved set while a repeated preparation failure awaits a fresh approval", async () => {
    const f = await fixture(); await due(f.service); await due(f.service);
    expect((await claim(f.service)).recovery).toMatchObject({ phase: "decision", blockedRunId: f.original.runId, evidence: { code: "PREPARATION_FAILED", preparationAttempt: 1 }, authorizedWaitingRunIds: [f.original.runId] });
    const approval = await f.requests.current(); expect(approval.kind).toBe("approval");
    f.repair(); await f.requests.answer(approval);
    await expect(f.queue(f.service, "unapproved-workload")).rejects.toMatchObject({ code: "INVALID_PHASE" });
    for (let stage = 0; stage < 6 && (await claim(f.service)).recovery?.phase !== "continued"; stage++) await due(f.service);
    expect((await claim(f.service)).recovery?.phase).toBe("continued");
    expect(f.invoke.mock.calls.filter(call => call[1].script === "approved-workload")).toHaveLength(1);
  });

  it.each(["close", "disable"] as const)("retains the approved boundary after an explicit %s stop and setup retry", async stop => {
    const f = await fixture(); f.setup("CREDENTIAL_UNAVAILABLE"); await due(f.service);
    if (stop === "close") { await mutate(f.service, "hardware.access.close", f.ref, owner); await idle(f.service); }
    else {
      let item = (await f.service.snapshot(operator)).items[0].item;
      await mutate(f.service, "hardware.items.update", { hardwareId: item.id, expectedItemRevision: item.revision, patch: { enabled: false } });
      item = (await f.service.snapshot(operator)).items[0].item;
      await mutate(f.service, "hardware.items.update", { hardwareId: item.id, expectedItemRevision: item.revision, patch: { enabled: true } });
    }
    expect((await claim(f.service)).recovery?.phase).toBe("decision");
    const setup = await f.requests.current(); expect(setup.kind).toBe("setup"); f.setup(); f.repair();
    await f.requests.answer(setup);
    await expect(f.queue(f.service, "unapproved-workload")).rejects.toMatchObject({ code: "INVALID_PHASE" });
    expect((await claim(f.service)).recovery!.authorizedWaitingRunIds).toEqual([f.original.runId]);
  });
});
