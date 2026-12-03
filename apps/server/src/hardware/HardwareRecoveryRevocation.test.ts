import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareAccessContext, HardwareConnection, HardwareTypeProvider } from "@cloudx/plugin-api";
import type { HardwareMutationResult, HardwareOwner, OperationReceipt, ProviderOutcome, SshConfig } from "@cloudx/shared";
import { HardwareCapacity, HARDWARE_OPERATION_RESERVE } from "./HardwareCapacity.js";
import { HardwareService } from "./HardwareService.js";
import { validateHardwareState } from "./HardwareStore.js";

const operator: HardwareOwner = { kind: "user", userId: "local" };
const owner: HardwareOwner = { kind: "agent", tabId: "revocation-tab", providerId: "codex", executionId: "revocation-execution" };
const completed = <T>(value: T): ProviderOutcome<T> => ({ state: "completed", value });
const services: HardwareService[] = [], roots: string[] = [];
let sequence = 0;

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  vi.useRealTimers();
});

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hardware-recovery-revocation-")); roots.push(root);
  const close = vi.fn(async () => completed(null));
  const invoke = vi.fn<HardwareConnection["invoke"]>(async () => completed({ exitCode: 0, stdout: "done", stderr: "" }));
  const inspectEnvironment = vi.fn<NonNullable<HardwareConnection["inspectEnvironment"]>>(async () => completed({ machineId: "machine-1", bootId: "boot-1" }));
  const reconcileJob = vi.fn<NonNullable<HardwareConnection["reconcileJob"]>>(async () => completed({ state: "running", machineId: "machine-1", bootId: "boot-1" }));
  const connection: HardwareConnection = { close, invoke, inspectEnvironment, reconcileJob };
  let online = true;
  const connect = vi.fn(async (_config: SshConfig, context: HardwareAccessContext): Promise<ProviderOutcome<HardwareConnection>> => {
    context.registerCleanup(close);
    return online ? completed(connection) : { state: "failed", effects: "none", error: { code: "SSH_CONNECTION_FAILED", message: "Offline before dispatch." } };
  });
  const provider: HardwareTypeProvider<SshConfig> = {
    descriptor: { id: "hardware.ssh", ownerPluginId: "hardware", apiVersion: 1, configVersion: 1, displayName: "SSH", description: "Controlled recovery", configSchema: { type: "object" }, operations: [{ id: "ssh.job", description: "Declared job", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] },
    parseConfig: value => value as SshConfig,
    inspectEndpoint: async () => ({ resourceKeys: ["ssh:revocation.example:22"], ready: true, blockers: [] }),
    describeAccess: () => ({ summary: "Controlled SSH", details: {} }), connect,
  };
  const createService = async () => {
    const service = new HardwareService({ dataDir: root, registry: { values: () => [provider], get: () => provider }, ownerState: () => "active" });
    services.push(service); await service.init(); return service;
  };
  const service = await createService();
  await mutate(service, "hardware.items.create", { newGroupName: "Revocation rack", item: { name: "Node", description: "", enabled: true, physicalResourceId: "", typeId: "hardware.ssh", configVersion: 1, config: { host: "revocation.example", port: 22, username: "researcher", auth: { kind: "agent" }, connectTimeoutMs: 1000 }, tagIds: [], notes: "Do not reboot.", statuses: [], hooks: {} } });
  const item = (await service.snapshot(operator)).items[0].item;
  const reserve = async (target = service) => {
    const reservation = await mutate(target, "hardware.reserve", { hardwareId: item.id, expectedItemRevision: item.revision, purpose: "Cancel declared work" }, owner);
    return { reservationId: reservation.reservation!.reservationId, generation: reservation.reservation!.generation };
  };
  return { service, createService, root, connect, invoke, reconcileJob, reserve, online: (value: boolean) => { online = value; } };
}

function mutate(service: HardwareService, action: string, input: Record<string, unknown>, candidate: HardwareOwner = operator) {
  return service.execute(action, { requestId: `revocation-${++sequence}`, ...input }, candidate) as Promise<HardwareMutationResult>;
}
const receipt = async (service: HardwareService, original: OperationReceipt, candidate: HardwareOwner = owner) => (await service.execute("hardware.receipt.get", { requestId: original.requestId }, candidate) as { receipt: OperationReceipt }).receipt;
async function eventually(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 1000; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error("The bounded lifecycle observation did not settle.");
}
async function settle(service: HardwareService, original: OperationReceipt, candidate: HardwareOwner = owner) {
  await eventually(async () => (await receipt(service, original, candidate)).state !== "running");
  return receipt(service, original, candidate);
}
const queue = (service: HardwareService, ref: { reservationId: string; generation: number }) => mutate(service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { script: "run-once", timeoutMs: 1000, maxOutputBytes: 4096, recovery: { interrupted: "manual" } } }, owner);
const savedState = async (root: string) => validateHardwareState(JSON.parse(await fs.readFile(path.join(root, "hardware/state.json"), "utf8")));
async function forceRelease(service: HardwareService) {
  const held = (await service.snapshot(operator)).reservations[0];
  const result = await mutate(service, "hardware.forceRelease", { target: { kind: "reservation", reservationId: held.reservationId, generation: held.generation }, expectedHoldRevision: held.revision, reason: "Cancel this exact generation and accept its remaining uncertainty.", acceptUnresolvedExternalActivity: true });
  expect((await settle(service, result.receipt, operator)).state).toBe("succeeded");
}

describe("revoking durable recovery work", () => {
  it("settles queued work and reclaims completion capacity through repeated force release and restart", async () => {
    const f = await fixture(), jobs: OperationReceipt[] = [];
    for (let cycle = 0; cycle < 12; cycle++) {
      const ref = await f.reserve();
      await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
      jobs.push((await queue(f.service, ref)).receipt);
      await forceRelease(f.service);
      expect((await f.service.snapshot(operator)).reservations).toEqual([]);
    }
    const before = await savedState(f.root);
    expect(before.receipts.filter(record => record.job)).toEqual([]);
    expect(before.receipts.filter(record => record.receipt.state === "running")).toEqual([]);
    for (const job of jobs) expect(await receipt(f.service, job)).toMatchObject({ state: "failed", error: { code: "CANCELLED" }, finishedAt: expect.any(String) });
    expect(new HardwareCapacity().accountedBytes(before)).toBeLessThan(HARDWARE_OPERATION_RESERVE);
    expect(f.invoke).not.toHaveBeenCalled();
    await f.service.dispose();
    const restarted = await f.createService();
    expect((await savedState(f.root)).receipts.filter(record => record.job || record.receipt.state === "running")).toEqual([]);
    await f.reserve(restarted);
    expect(f.invoke).not.toHaveBeenCalled();
  }, 15_000);

  it("retires private resume metadata but preserves the original uncertain receipt when force released", async () => {
    const f = await fixture(), ref = await f.reserve();
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    f.invoke.mockResolvedValue({ state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The remote workload might still run." } });
    const job = (await queue(f.service, ref)).receipt;
    await vi.advanceTimersByTimeAsync(1000);
    const original = await settle(f.service, job);
    expect(original.state).toBe("unknown");
    await eventually(async () => (await f.service.snapshot(operator)).reservations[0].recovery?.evidence?.code === "SSH_JOB_RUNNING");
    await forceRelease(f.service);
    expect(await receipt(f.service, job)).toEqual(original);
    const saved = await savedState(f.root);
    expect(saved.receipts.find(record => record.receipt.runId === job.runId)?.job).toBeUndefined();
    expect(new HardwareCapacity().accountedBytes(saved)).toBeLessThan(HARDWARE_OPERATION_RESERVE);
    await f.service.dispose();
    const restarted = await f.createService();
    expect(await receipt(restarted, job)).toEqual(original);
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("settles undispatched jobs when native tab closure revokes their exact generation", async () => {
    const f = await fixture(), ref = await f.reserve();
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    const job = (await queue(f.service, ref)).receipt;
    await f.service.nativeTabClosed(owner.kind === "agent" ? owner.tabId : "");
    await eventually(async () => (await f.service.snapshot(operator)).reservations.length === 0);
    expect(await receipt(f.service, job)).toMatchObject({ state: "failed", error: { code: "CANCELLED" } });
    expect((await savedState(f.root)).receipts.find(record => record.receipt.runId === job.runId)?.job).toBeUndefined();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves uncertainty for a dispatched stage when preparation is %s", async preparation => {
    const f = await fixture(), ref = await f.reserve();
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: {
      script: "run-once", timeoutMs: 1000, maxOutputBytes: 4096,
      recovery: { interrupted: "manual", ...(preparation ? { preparation: { checkScript: "check-cache", prepareScript: "restore-cache", verifyScript: "verify-cache" } } : {}) },
    } }, owner);
    await vi.advanceTimersByTimeAsync(1000);
    await eventually(async () => (await f.service.snapshot(operator)).reservations[0].recovery?.evidence?.code === "SSH_JOB_RUNNING");
    expect((await receipt(f.service, operation.receipt)).state).toBe("running");
    await forceRelease(f.service);
    expect(await receipt(f.service, operation.receipt)).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" } });
    expect((await savedState(f.root)).receipts.find(record => record.receipt.runId === operation.receipt.runId)?.job).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("removes retired operation IDs while an unacknowledged override keeps the hold", async () => {
    const f = await fixture(), ref = await f.reserve();
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    const job = (await queue(f.service, ref)).receipt;
    const held = (await f.service.snapshot(operator)).reservations[0];
    const override = await mutate(f.service, "hardware.forceRelease", { target: { kind: "reservation", ...ref }, expectedHoldRevision: held.revision, reason: "Stop this generation without accepting earlier uncertainty.", acceptUnresolvedExternalActivity: false });
    expect((await settle(f.service, override.receipt, operator)).state).toBe("unknown");
    const remaining = (await f.service.snapshot(operator)).reservations[0];
    expect(remaining.generation).toBeGreaterThan(ref.generation);
    expect(remaining.activeOperationIds).not.toContain(job.runId);
    expect(await receipt(f.service, job)).toMatchObject({ state: "failed", error: { code: "CANCELLED" } });
    expect(new HardwareCapacity().accountedBytes(await savedState(f.root))).toBeLessThan(HARDWARE_OPERATION_RESERVE);
  });

  it("stops automatic continuation when close succeeds during closed-handle backoff, including after restart", async () => {
    const f = await fixture(), ref = await f.reserve(); f.online(false);
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    const job = (await queue(f.service, ref)).receipt;
    await vi.advanceTimersByTimeAsync(6000);
    await eventually(async () => { const held = (await f.service.snapshot(operator)).reservations[0]; return held.accessState === "closed" && held.recovery?.phase === "waiting" && held.recovery.attempts === 1; });
    expect(f.connect).toHaveBeenCalledTimes(2);
    const closing = await mutate(f.service, "hardware.access.close", ref, owner);
    expect(closing.receipt).toMatchObject({ state: "succeeded", result: { closed: true } });
    expect((await f.service.snapshot(operator)).reservations[0].recovery).toMatchObject({ phase: "decision", reason: expect.stringContaining("Automatic recovery has stopped") });
    f.online(true);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
    expect((await receipt(f.service, job)).state).toBe("running");
    await f.service.dispose();
    const restarted = await f.createService();
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await restarted.snapshot(operator)).reservations[0]).toMatchObject({ ...ref, recovery: { phase: "decision" } });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
  });
});
