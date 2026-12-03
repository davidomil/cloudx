import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HardwareAccessContext, HardwareConnection, HardwareTypeProvider } from "@cloudx/plugin-api";
import type { HardwareJobPolicy, HardwareMutationResult, HardwareOwner, HardwareReservationRecord, JsonObject, OperationReceipt, ProviderOutcome, SshConfig } from "@cloudx/shared";
import { HardwareService, type HardwareServiceOptions } from "./HardwareService.js";
import { HardwareStore, validateHardwareState, type HardwareStoredState } from "./HardwareStore.js";

const operator: HardwareOwner = { kind: "user", userId: "local" };
const owner: HardwareOwner = { kind: "agent", tabId: "recovery-tab", providerId: "codex", executionId: "recovery-execution" };
const services: HardwareService[] = [], roots: string[] = [];
const completed = <T>(value: T): ProviderOutcome<T> => ({ state: "completed", value });
const offline = (): Extract<ProviderOutcome<never>, { state: "failed" }> => ({ state: "failed", effects: "none", error: { code: "SSH_CONNECTION_FAILED", message: "The node is offline before dispatch." } });
const lost = (): ProviderOutcome<never> => ({ state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The SSH client disconnected after dispatch." } });
const jobInput = (recovery: HardwareJobPolicy = { interrupted: "manual" }): JsonObject => ({ script: "run-experiment", timeoutMs: 1000, maxOutputBytes: 4096, recovery: recovery as unknown as JsonObject });
let sequence = 0;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const service of services.splice(0)) await service.dispose();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(retention?: HardwareServiceOptions["retention"]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hardware-automatic-recovery-")); roots.push(root);
  const close = vi.fn(async () => completed(null));
  const invoke = vi.fn<HardwareConnection["invoke"]>(async () => completed({ exitCode: 0, stdout: "done", stderr: "" }));
  const reconcileJob = vi.fn<NonNullable<HardwareConnection["reconcileJob"]>>(async () => completed({ state: "completed", bootId: "boot-1", machineId: "machine-1", jobBootId: "boot-1", result: { exitCode: 0, stdout: "retained result", stderr: "" } }));
  const inspectEnvironment = vi.fn<NonNullable<HardwareConnection["inspectEnvironment"]>>(async () => completed({ bootId: "boot-1", machineId: "machine-1" }));
  const connection: HardwareConnection = { close, invoke, reconcileJob, inspectEnvironment };
  const login = vi.fn(async (_config: SshConfig, _context: HardwareAccessContext): Promise<ProviderOutcome<HardwareConnection>> => completed(connection));
  const connect = vi.fn(async (_config: SshConfig, context: HardwareAccessContext): Promise<ProviderOutcome<HardwareConnection>> => {
    context.registerCleanup(close);
    return login(_config, context);
  });
  const checkConnection = vi.fn(async () => completed({ online: true }));
  let observation: "active" | "confirmed_ended" | "unknown" = "active";
  let ready = true;
  const provider: HardwareTypeProvider<SshConfig> = {
    descriptor: { id: "hardware.ssh", ownerPluginId: "hardware", apiVersion: 1, configVersion: 1, displayName: "SSH", description: "Controlled managed SSH", configSchema: { type: "object" }, operations: [{ id: "ssh.job", description: "Tracked experiment", inputSchema: { type: "object" }, outputSchema: { type: "object" } }, { id: "ssh.exec", description: "Untracked command", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] },
    parseConfig: value => value as SshConfig,
    inspectEndpoint: async config => ({ resourceKeys: [`ssh:${config.host}:${config.port}`], ready, blockers: ready ? [] : ["SSH credential is missing."] }),
    describeAccess: () => ({ summary: "Controlled SSH", details: {} }), connect, checkConnection,
  };
  const registry = { values: () => [provider], get: () => provider };
  const resolveCredential = vi.fn(async (_refId: string) => "saved-credential");
  const createService = async () => {
    const service = new HardwareService({ dataDir: root, registry, ownerState: () => observation, resolveCredential, retention }); services.push(service); await service.init(); return service;
  };
  const service = await createService();
  const item = await addItem(service);
  const reserve = async () => {
    const result = await mutate(service, "hardware.reserve", { hardwareId: item.id, expectedItemRevision: item.revision, purpose: "Continue the retained experiment" }, owner);
    expect((await settle(service, result.receipt)).state).toBe("succeeded");
    return { reservationId: result.reservation!.reservationId, generation: result.reservation!.generation };
  };
  const open = async () => {
    const ref = await reserve();
    expect((await settle(service, (await mutate(service, "hardware.access.open", ref, owner)).receipt)).state).toBe("succeeded");
    return ref;
  };
  return { root, service, item, connect, login, checkConnection, invoke, reconcileJob, inspectEnvironment, resolveCredential, close, reserve, open, createService, ownerState: (value: typeof observation) => { observation = value; }, localReady: (value: boolean) => { ready = value; } };
}

function mutate(service: HardwareService, action: string, input: Record<string, unknown>, candidate = operator) {
  return service.execute(action, { requestId: `automatic-recovery-${++sequence}`, ...input }, candidate) as Promise<HardwareMutationResult>;
}

async function addItem(service: HardwareService, physicalResourceId?: string) {
  await mutate(service, "hardware.items.create", { ...(physicalResourceId ? {} : { newGroupName: `Recovery rack ${++sequence}` }), item: { name: physicalResourceId ? "SSH alias" : "Experiment node", description: "", enabled: true, physicalResourceId: physicalResourceId ?? "", typeId: "hardware.ssh", configVersion: 1, config: { host: physicalResourceId ? "alias.example" : "node.example", port: 22, username: "researcher", auth: { kind: "agent" }, connectTimeoutMs: 1000 }, tagIds: [], notes: "Do not reboot.", statuses: [], hooks: {} } });
  return (await service.snapshot(operator)).items.at(-1)!.item;
}

async function settle(service: HardwareService, receipt: OperationReceipt, candidate = owner) {
  let current = receipt;
  await vi.waitFor(async () => {
    current = (await service.execute("hardware.receipt.get", { requestId: receipt.requestId }, candidate) as { receipt: OperationReceipt }).receipt;
    expect(current.state).not.toBe("running");
  }, { timeout: 4000 });
  return current;
}

const schedule = (service: HardwareService) => (service as unknown as { checkScheduledStatuses(): Promise<void> }).checkScheduledStatuses();
const claim = async (service: HardwareService) => (await service.snapshot(operator)).reservations[0];
const idle = async (service: HardwareService) => vi.waitFor(() => expect((service as unknown as { tasks: Map<string, unknown> }).tasks.size).toBe(0), { timeout: 4000 });
async function due(service: HardwareService) {
  await (service as unknown as { change(update: (next: { reservations: HardwareReservationRecord[] }) => void): Promise<void> }).change(next => {
    for (const held of next.reservations) if (held.recovery?.nextCheckAt) held.recovery.nextCheckAt = "2000-01-01T00:00:00.000Z";
  });
  await schedule(service);
  await idle(service);
}
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function uncertainJob(f: Awaited<ReturnType<typeof fixture>>, policy?: HardwareJobPolicy) {
  const ref = await f.open();
  f.invoke.mockImplementation(async (_operation, input) => input.script === "run-experiment" ? lost() : completed({ exitCode: 0, stdout: "preparation ready", stderr: "" }));
  const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput(policy) }, owner);
  for (let stage = 0; stage < 8; stage++) {
    await due(f.service);
    const current = (await f.service.execute("hardware.receipt.get", { requestId: operation.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt;
    if (current.state !== "running") break;
  }
  expect((await settle(f.service, operation.receipt)).state).toBe("unknown");
  f.invoke.mockImplementation(async () => completed({ exitCode: 0, stdout: "done", stderr: "" }));
  return { ref, operation, identity: f.invoke.mock.calls.find(call => call[1].script === "run-experiment")![3]!, initialInvocations: f.invoke.mock.calls.length };
}

async function blockedLegacyWithWaitingJob(f: Awaited<ReturnType<typeof fixture>>) {
  const ref = await f.open(), started = gate(), finish = gate();
  f.invoke.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return lost(); });
  const legacy = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.exec", input: { command: "untracked-external-effect", timeoutMs: 1000 } }, owner);
  await started.promise;
  const waiting = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
  finish.resolve(); await settle(f.service, legacy.receipt);
  const held = (await claim(f.service))!;
  expect(held.recovery).toMatchObject({ phase: "decision", blockedRunId: legacy.receipt.runId, waitingRunIds: [waiting.receipt.runId] });
  const scope = { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId, blockedRunId: legacy.receipt.runId,
    waitingRunIds: [waiting.receipt.runId], acceptUnresolvedEffects: true, reason: "I inspected this exact uncertain effect and approve only the declared waiting experiment." };
  return { ref, legacy, waiting, scope };
}

describe("owner-scoped automatic SSH recovery", () => {
  it("keeps a known no-dispatch failure held and reconnects the same owner without a competing alias check", async () => {
    const f = await fixture();
    const alias = await addItem(f.service, f.item.physicalResourceId);
    const ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    expect(await settle(f.service, opening.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" } });
    expect(await claim(f.service)).toMatchObject({ ...ref, owner, state: "recovery_required", recovery: { phase: "waiting", originalRunId: opening.receipt.runId, attempts: 0, nextCheckAt: expect.any(String) } });
    await expect(mutate(f.service, "hardware.reserve", { hardwareId: alias.id, expectedItemRevision: alias.revision, purpose: "Competing alias" }, { ...owner, executionId: "replacement" })).rejects.toMatchObject({ code: "RESERVATION_CONFLICT" });
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, owner, state: "active", accessState: "open", recovery: { phase: "continued", originalRunId: opening.receipt.runId, lastContactAt: expect.any(String) } });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.connect.mock.calls[1][0]).toMatchObject({ auth: { kind: "agent" }, host: "node.example" });
    expect(f.connect.mock.calls[1][1].reservation).toMatchObject(ref);
    expect(f.checkConnection).not.toHaveBeenCalled();
    expect((await f.service.snapshot(operator)).checkHolds).toEqual([]);
    expect(await settle(f.service, opening.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" }, reconciliation: { state: "completed", evidence: { accessRestored: true } } });
  });

  it("keeps a rejected reconnect undispatched without inventing unresolved cleanup before the same owner retries", async () => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    await settle(f.service, opening.receipt);
    const write = HardwareStore.prototype.write;
    let rejectedBeforeConnect = false;
    const spy = vi.spyOn(HardwareStore.prototype, "write").mockImplementation(async function (this: HardwareStore, state) {
      await write.call(this, state);
      if (!rejectedBeforeConnect && f.close.mock.calls.length === 1 && f.connect.mock.calls.length === 1 && state.reservations[0]?.recovery?.phase === "checking") {
        rejectedBeforeConnect = true;
        f.ownerState("unknown");
      }
    });
    await due(f.service);
    expect(rejectedBeforeConnect).toBe(true);
    expect(f.connect).toHaveBeenCalledTimes(1);
    const held = (await claim(f.service))!;
    expect(held).toMatchObject({ ...ref, state: "recovery_required", accessState: "closed", recovery: { phase: "decision", evidence: { code: "OWNER_CHANGED" } } });
    spy.mockRestore(); f.ownerState("active");
    await mutate(f.service, "hardware.recovery.retry", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId });
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, owner, state: "active", accessState: "open", recovery: { phase: "continued" } });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.close).toHaveBeenCalledTimes(1);
    expect(await settle(f.service, opening.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" }, reconciliation: { state: "completed", evidence: { accessRestored: true } } });
  });

  it("paces prolonged outages and retains one recovery chain without receipt or notification growth", async () => {
    const f = await fixture(), ref = await f.reserve();
    let observation = 0;
    f.login.mockImplementation(async () => ({ ...offline(), diagnostics: { observation: ++observation, detail: "offline diagnostic ".repeat(5000) } }));
    const opening = await mutate(f.service, "hardware.access.open", ref, owner); await settle(f.service, opening.receipt);
    const before = await f.service.snapshot(operator);
    for (let attempt = 1; attempt <= 12; attempt++) {
      const startedAt = Date.now();
      await due(f.service);
      const held = (await claim(f.service))!;
      expect(held.recovery).toMatchObject({ phase: "waiting", attempts: attempt, originalRunId: opening.receipt.runId });
      const nextCheckAt = Date.parse(held.recovery!.nextCheckAt!);
      const expectedDelay = Math.min(300_000, 5000 * 2 ** (attempt - 1));
      expect(nextCheckAt).toBeGreaterThanOrEqual(startedAt + expectedDelay);
      expect(nextCheckAt).toBeLessThanOrEqual(Date.now() + expectedDelay);
      expect(held.recovery!.evidence).toMatchObject({ truncated: true, preview: expect.stringContaining(`"observation":${attempt + 1}`) });
      expect(Buffer.byteLength(JSON.stringify(held.recovery!.evidence))).toBeLessThanOrEqual(64 * 1024);
      await schedule(f.service); await idle(f.service);
      expect(f.connect).toHaveBeenCalledTimes(attempt + 1);
    }
    const after = await f.service.snapshot(operator);
    expect(after.receipts).toHaveLength(before.receipts.length);
    expect(after.checkHolds).toEqual([]);
    expect(after.history.filter(event => event.kind === "recovery_waiting").length).toBeLessThanOrEqual(1);
  });

  it("continues a declared job queued while opening was offline with one dispatch under the same claim", async () => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    await settle(f.service, opening.receipt);
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    expect(job.receipt.state).toBe("running");
    expect(f.invoke).not.toHaveBeenCalled();
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, owner, state: "active", accessState: "open", recovery: { phase: "continued", originalRunId: opening.receipt.runId } });
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "succeeded", result: { stdout: "retained result" } });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.invoke.mock.calls[0][3]).toEqual({ id: job.receipt.runId, binding: `${ref.reservationId}:${ref.generation}`, expectedMachineId: "machine-1", expectedBootId: "boot-1" });
    expect(f.reconcileJob.mock.calls[0][0]).toEqual(f.invoke.mock.calls[0][3]);
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect((await f.service.snapshot(operator)).checkHolds).toEqual([]);
  });

  it("bounds a delayed authentication check and retains its settled no-dispatch diagnostic for the next paced attempt", async () => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    await settle(f.service, opening.receipt);
    vi.spyOn(f.service as unknown as { connectionDeadline(): number }, "connectionDeadline").mockReturnValue(10);
    f.login.mockImplementationOnce(async (_config, context) => {
      await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { ...offline(), diagnostics: { phase: "authentication", authenticationCompleted: false, remoteDispatched: false } };
    });
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", recovery: { phase: "waiting", attempts: 1, nextCheckAt: expect.any(String), evidence: { code: "SSH_CONNECTION_FAILED", phase: "authentication", authenticationCompleted: false, remoteDispatched: false } } });
    expect(f.connect.mock.calls[1][1].signal.aborted).toBe(true);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.checkConnection).not.toHaveBeenCalled();
    await schedule(f.service); await idle(f.service);
    expect(f.connect).toHaveBeenCalledTimes(2);
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
  });

  it("retries known no-dispatch job failures with the original durable identity and retains the failure receipt", async () => {
    const f = await fixture(), ref = await f.open();
    f.invoke.mockResolvedValueOnce(offline());
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await due(f.service);
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" } });
    expect(f.reconcileJob).not.toHaveBeenCalled();
    expect(await claim(f.service)).toMatchObject({ ...ref, recovery: { phase: "waiting" } });
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1][3]).toEqual(f.invoke.mock.calls[0][3]);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" }, reconciliation: { state: "completed", result: { stdout: "retained result" } } });
  });

  it("retries a no-preparation job after an atomic environment guard rejected dispatch only when its exact decision is reviewed", async () => {
    const f = await fixture(), ref = await f.open();
    f.invoke.mockResolvedValueOnce({ state: "failed", effects: "none", error: { code: "SSH_JOB_ENVIRONMENT_CHANGED", message: "The node rebooted before the durable job could dispatch." }, diagnostics: { machineId: "machine-1", bootId: "boot-2" } });
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await due(f.service);
    const held = (await claim(f.service))!;
    expect(held.recovery).toMatchObject({ phase: "decision", blockedRunId: job.receipt.runId, evidence: { code: "SSH_JOB_ENVIRONMENT_CHANGED" } });
    expect(f.reconcileJob).not.toHaveBeenCalled();
    expect(f.invoke).toHaveBeenCalledTimes(1);
    f.inspectEnvironment.mockResolvedValue(completed({ machineId: "machine-1", bootId: "boot-2" }));
    f.reconcileJob.mockResolvedValue(completed({ state: "completed", machineId: "machine-1", bootId: "boot-2", jobBootId: "boot-2", result: { exitCode: 0, stdout: "verified on the current boot" } }));
    const retried = await mutate(f.service, "hardware.recovery.retry", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId });
    expect(retried.receipt.state).toBe("succeeded");
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1][3]).toEqual({ ...f.invoke.mock.calls[0][3]!, expectedBootId: "boot-2" });
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "failed", error: { code: "SSH_JOB_ENVIRONMENT_CHANGED" }, reconciliation: { state: "completed", result: { exitCode: 0, stdout: "verified on the current boot" } } });
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it.each(["active access", "recovered access"])("keeps saved credential resolution valid through job recovery and continuation from %s", async initialAccess => {
    const f = await fixture(), ref = await f.reserve();
    if (initialAccess === "recovered access") f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    expect((await settle(f.service, opening.receipt)).state).toBe(initialAccess === "active access" ? "succeeded" : "failed");
    f.invoke.mockImplementation(async () => {
      await f.connect.mock.calls.at(-1)![1].resolveCredential("saved-ssh-password");
      return completed({ exitCode: 0, stdout: "credential accepted", stderr: "" });
    });
    f.reconcileJob.mockImplementation(async () => {
      await f.connect.mock.calls.at(-1)![1].resolveCredential("saved-ssh-password");
      return completed({ state: "completed", bootId: "boot-1", machineId: "machine-1", result: { exitCode: 0, stdout: "verified result" } });
    });
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await due(f.service);
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "succeeded", result: { stdout: "verified result" } });
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
    const following = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.exec", input: { command: "consume-result", timeoutMs: 1000 } }, owner);
    expect(await settle(f.service, following.receipt)).toMatchObject({ state: "succeeded", result: { stdout: "credential accepted" } });
    expect(f.resolveCredential).toHaveBeenCalledTimes(3);
  });

  it.each([null, {}, { machineId: "machine-1" }, { machineId: [], bootId: "boot-1" }, { machineId: "", bootId: "boot-1" }, { machineId: "machine-1", bootId: "b".repeat(257) }])("rejects malformed authenticated environment evidence before dispatch: %j", async evidence => {
    const f = await fixture(), ref = await f.open();
    const previousContact = (await claim(f.service))!.lastContactAt;
    const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    f.inspectEnvironment.mockResolvedValueOnce(completed(evidence as never));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", lastContactAt: previousContact, recovery: { phase: "decision", evidence: { code: "INVALID_PROVIDER_OUTPUT" } } });
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.reconcileJob).not.toHaveBeenCalled();
    expect((await f.service.execute("hardware.receipt.get", { requestId: operation.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt.state).not.toBe("succeeded");
    expect((await f.service.snapshot(operator)).readiness.state).toBe("ready");
  });

  it("acknowledges one exact uncertain effect and continues only its already-declared waiting job after restart", async () => {
    const f = await fixture();
    const { ref, legacy, waiting, scope } = await blockedLegacyWithWaitingJob(f);
    const acknowledged = await mutate(f.service, "hardware.recovery.acknowledge", scope);
    expect(await settle(f.service, acknowledged.receipt, operator)).toMatchObject({ state: "succeeded" });
    expect(await settle(f.service, legacy.receipt)).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" }, resolution: { kind: "user_acknowledged", at: expect.any(String), requestId: acknowledged.receipt.requestId, reason: scope.reason } });
    expect((await settle(f.service, legacy.receipt)).reconciliation).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledTimes(1);
    await expect(mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { ...jobInput(), script: "another-experiment" } }, owner)).rejects.toMatchObject({ code: "INVALID_PHASE" });
    await expect(mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.exec", input: { command: "unrelated-command", timeoutMs: 1000 } }, owner)).rejects.toMatchObject({ code: "INVALID_PHASE" });
    await f.service.dispose();
    const restored = await f.createService();
    await due(restored);
    expect(await claim(restored)).toMatchObject({ ...ref, owner, state: "active", recovery: { phase: "continued" } });
    const result = (await restored.execute("hardware.receipt.get", { requestId: waiting.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt;
    expect(result.state === "succeeded" || result.reconciliation?.state === "completed").toBe(true);
    expect(f.invoke.mock.calls.map(call => [call[0], call[1].script ?? call[1].command])).toEqual([["ssh.exec", "untracked-external-effect"], ["ssh.job", "run-experiment"]]);
    await due(restored);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect((await restored.snapshot(operator)).checkHolds).toEqual([]);
  });

  it("acknowledges an unprovable durable job without replay and resumes only the named downstream job", async () => {
    const f = await fixture();
    const { ref, operation } = await uncertainJob(f);
    const waiting = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { ...jobInput(), script: "consume-inspected-report" } }, owner);
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "unknown", bootId: "boot-1", machineId: "machine-1", reason: "The retained evidence cannot prove the external effect." }));
    await due(f.service);
    const held = (await claim(f.service))!;
    expect(held.recovery).toMatchObject({ phase: "decision", blockedRunId: operation.receipt.runId, waitingRunIds: [waiting.receipt.runId] });
    const acknowledged = await mutate(f.service, "hardware.recovery.acknowledge", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId, blockedRunId: operation.receipt.runId,
      waitingRunIds: [waiting.receipt.runId], acceptUnresolvedEffects: true, reason: "The retained report was inspected. Continue only its declared consumer." });
    expect((await settle(f.service, acknowledged.receipt, operator)).state).toBe("succeeded");
    await due(f.service);
    expect(await settle(f.service, operation.receipt)).toMatchObject({ state: "unknown", resolution: { kind: "user_acknowledged", requestId: acknowledged.receipt.requestId } });
    expect((await settle(f.service, waiting.receipt)).state).toBe("succeeded");
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual(["run-experiment", "consume-inspected-report"]);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
  });

  it.each(["generation", "revision", "original operation", "blocked operation", "waiting queue", "acknowledgement"])("rejects recovery approval with stale or incomplete %s without acknowledging the uncertain effect", async changed => {
    const f = await fixture();
    const { legacy, scope } = await blockedLegacyWithWaitingJob(f);
    const invalid = { ...scope,
      ...(changed === "generation" ? { generation: scope.generation + 1 } : {}),
      ...(changed === "revision" ? { expectedHoldRevision: scope.expectedHoldRevision - 1 } : {}),
      ...(changed === "original operation" ? { originalRunId: "another-original-operation" } : {}),
      ...(changed === "blocked operation" ? { blockedRunId: "another-blocked-operation" } : {}),
      ...(changed === "waiting queue" ? { waitingRunIds: [] } : {}),
      ...(changed === "acknowledgement" ? { acceptUnresolvedEffects: false } : {}),
    };
    await expect(mutate(f.service, "hardware.recovery.acknowledge", invalid)).rejects.toThrow();
    expect((await settle(f.service, legacy.receipt)).resolution).toBeUndefined();
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision" } });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge uncertainty for a logical owner whose execution ended", async () => {
    const f = await fixture();
    const { legacy, scope } = await blockedLegacyWithWaitingJob(f);
    f.ownerState("confirmed_ended");
    await expect(mutate(f.service, "hardware.recovery.acknowledge", scope)).rejects.toThrow();
    expect((await settle(f.service, legacy.receipt)).resolution).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps uncertainty held when scoped acknowledgement cannot confirm local provider cleanup", async () => {
    const f = await fixture();
    const { legacy, scope } = await blockedLegacyWithWaitingJob(f);
    f.close.mockResolvedValueOnce({ state: "unknown", error: { code: "CLEANUP_UNCONFIRMED", message: "The old provider still requires cleanup." } });
    const acknowledging = await mutate(f.service, "hardware.recovery.acknowledge", scope);
    expect((await settle(f.service, acknowledging.receipt, operator)).state).not.toBe("succeeded");
    expect((await settle(f.service, legacy.receipt)).resolution).toBeUndefined();
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision" } });
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("reconnects to a running original job and consumes its verified result without replaying the command", async () => {
    const f = await fixture();
    const { ref, operation, identity } = await uncertainJob(f);
    expect(identity).toMatchObject({ id: expect.any(String), binding: expect.any(String) });
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "running", bootId: "boot-1", machineId: "machine-1", jobBootId: "boot-1" }));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", recovery: { phase: "waiting", evidence: { state: "running" } } });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.reconcileJob.mock.calls[0][0]).toEqual(identity);
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", accessState: "open", recovery: { phase: "continued", originalRunId: operation.receipt.runId, evidence: { state: "completed", result: { stdout: "retained result" } } } });
    expect(await settle(f.service, operation.receipt)).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" }, reconciliation: { state: "completed", evidence: { state: "completed" }, result: { stdout: "retained result" } } });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const followup = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.exec", input: { command: "consume-retained-report", timeoutMs: 1000 } }, owner);
    expect((await settle(f.service, followup.receipt)).state).toBe("succeeded");
  });

  it("asks for a decision when a reboot interrupted work without a restart policy", async () => {
    const f = await fixture();
    const { operation } = await uncertainJob(f);
    f.reconcileJob.mockResolvedValue(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1", reason: "The node rebooted; prior file writes remain." }));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision", originalRunId: operation.receipt.runId, evidence: { state: "interrupted", bootId: "boot-2", jobBootId: "boot-1" } } });
    await schedule(f.service); await idle(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.reconcileJob).toHaveBeenCalledTimes(1);
    expect((await settle(f.service, operation.receipt)).state).toBe("unknown");
  });

  it("restarts interrupted work once with a distinct durable identity under its declared policy", async () => {
    const f = await fixture();
    const { ref, operation, identity } = await uncertainJob(f, { interrupted: "restart_once" });
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1" }));
    await due(f.service);
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1][0]).toBe("ssh.job");
    expect(f.invoke.mock.calls[1][3]).toEqual({ ...identity, id: `${identity.id}-restart`, expectedBootId: "boot-2" });
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", accessState: "open", recovery: { phase: "continued", originalRunId: operation.receipt.runId } });
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect((await settle(f.service, operation.receipt)).state).toBe("unknown");
  });

  it("restores only declared volatile preparation, verifies it, and then restarts the interrupted job", async () => {
    const f = await fixture();
    const preparation = { checkScript: "test -f /cache/verified-model", prepareScript: "restore-verified-model", verifyScript: "verify-model-digest" };
    const { identity, initialInvocations } = await uncertainJob(f, { interrupted: "restart_once", preparation });
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1" }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 1, stdout: "cache missing" } }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 0, stdout: "cache restored" } }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 0, stdout: "digest verified" } }));
    for (let stage = 0; stage < 5; stage++) await due(f.service);
    expect(f.invoke.mock.calls.slice(initialInvocations).map(call => call[1].script)).toEqual([preparation.checkScript, preparation.prepareScript, preparation.verifyScript, "run-experiment"]);
    expect(f.invoke.mock.calls.at(-1)![3]).toEqual({ ...identity, id: `${identity.id}-restart`, expectedBootId: "boot-2" });
    expect(await claim(f.service)).toMatchObject({ state: "active", recovery: { phase: "continued" } });
  });

  it("does not restart the workload when declared preparation cannot be verified", async () => {
    const f = await fixture();
    await uncertainJob(f, { interrupted: "restart_once", preparation: { checkScript: "check-cache", prepareScript: "restore-cache", verifyScript: "verify-cache" } });
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1" }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 1 } }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 0 } }))
      .mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", result: { exitCode: 1 } }));
    for (let stage = 0; stage < 4; stage++) await due(f.service);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision" } });
    expect(f.invoke.mock.calls.filter(call => call[1].script === "run-experiment")).toHaveLength(1);
  });

  it("requires review after a reboot between verified preparation and workload dispatch, then rechecks preparation on the new boot once", async () => {
    const f = await fixture(), ref = await f.open();
    const preparation = { checkScript: "check-cache", prepareScript: "restore-cache", verifyScript: "verify-cache" };
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-1", machineId: "machine-1", result: { exitCode: 1, stdout: "cache missing" } }));
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput({ interrupted: "restart_once", preparation }) }, owner);
    for (let stage = 0; stage < 3; stage++) await due(f.service);
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual([preparation.checkScript, preparation.prepareScript, preparation.verifyScript]);
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", recovery: { phase: "decision", reason: expect.stringContaining("rebooted") } });
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual([preparation.checkScript, preparation.prepareScript, preparation.verifyScript]);
    expect((await f.service.execute("hardware.receipt.get", { requestId: job.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt.state).not.toBe("succeeded");
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(3);
    const held = (await claim(f.service))!;
    const reviewed = await mutate(f.service, "hardware.recovery.retry", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId });
    expect(reviewed.receipt.state).toBe("succeeded");
    f.reconcileJob.mockResolvedValue(completed({ state: "completed", machineId: "machine-1", bootId: "boot-2", jobBootId: "boot-2", result: { exitCode: 0, stdout: "verified on the current boot" } }))
      .mockResolvedValueOnce(completed({ state: "completed", machineId: "machine-1", bootId: "boot-2", jobBootId: "boot-2", result: { exitCode: 1, stdout: "cache lost on reboot" } }));
    for (let stage = 0; stage < 4; stage++) await due(f.service);
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual([preparation.checkScript, preparation.prepareScript, preparation.verifyScript, preparation.checkScript, preparation.prepareScript, preparation.verifyScript, "run-experiment"]);
    expect(f.invoke.mock.calls[3][3]).toMatchObject({ id: `${job.receipt.runId}-check-boot-2`, expectedMachineId: "machine-1", expectedBootId: "boot-2" });
    expect(f.invoke.mock.calls.slice(3).every(call => call[3]?.expectedBootId === "boot-2")).toBe(true);
    expect(await settle(f.service, job.receipt)).toMatchObject({ state: "succeeded", result: { exitCode: 0, stdout: "verified on the current boot" } });
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
    await due(f.service);
    expect(f.invoke.mock.calls.filter(call => call[1].script === "run-experiment")).toHaveLength(1);
  });

  it("stops queued continuation on a verified nonzero job result until the exact recovery decision is reviewed", async () => {
    const f = await fixture(), ref = await f.open();
    const failed = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    const waiting = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { ...jobInput(), script: "consume-verified-report" } }, owner);
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "completed", machineId: "machine-1", bootId: "boot-1", jobBootId: "boot-1", result: { exitCode: 7, stdout: "partial report", stderr: "experiment validation failed" } }));
    await due(f.service);
    const result = await settle(f.service, failed.receipt);
    expect(result).toMatchObject({ result: { exitCode: 7, stdout: "partial report", stderr: "experiment validation failed" } });
    const held = (await claim(f.service))!;
    expect(held.recovery).toMatchObject({ phase: "decision", blockedRunId: failed.receipt.runId, waitingRunIds: [waiting.receipt.runId], evidence: { code: "JOB_EXIT_FAILED", state: "completed" } });
    await due(f.service);
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual(["run-experiment"]);
    const scope = { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId };
    await expect(mutate(f.service, "hardware.recovery.retry", scope, owner)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const reviewed = await mutate(f.service, "hardware.recovery.retry", scope);
    expect(reviewed.receipt.state).toBe("succeeded");
    await due(f.service);
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual(["run-experiment", "consume-verified-report"]);
    expect(await settle(f.service, failed.receipt)).toEqual(result);
    expect((await settle(f.service, waiting.receipt)).state).toBe("succeeded");
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
  });

  it("reconciles an interrupted preparation stage after CloudX restart without dispatching the stage twice", async () => {
    const f = await fixture();
    const preparation = { checkScript: "check-cache", prepareScript: "restore-cache", verifyScript: "verify-cache" };
    const { ref, identity, initialInvocations } = await uncertainJob(f, { interrupted: "restart_once", preparation });
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1" }));
    await due(f.service);
    f.invoke.mockResolvedValueOnce(lost());
    await due(f.service);
    const checkIdentity = { ...identity, id: `${identity.id}-restart-check-boot-2`, expectedBootId: "boot-2" };
    expect(f.invoke.mock.calls.at(-1)![3]).toEqual(checkIdentity);
    await f.service.dispose();
    const restored = await f.createService();
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-2", result: { exitCode: 1, stdout: "cache missing" } }));
    await due(restored);
    expect(f.reconcileJob.mock.calls.at(-1)![0]).toEqual(checkIdentity);
    expect(f.invoke.mock.calls.slice(initialInvocations).map(call => call[1].script)).toEqual([preparation.checkScript]);
    for (let stage = 0; stage < 3; stage++) await due(restored);
    expect(f.invoke.mock.calls.slice(initialInvocations).map(call => call[1].script)).toEqual([preparation.checkScript, preparation.prepareScript, preparation.verifyScript, "run-experiment"]);
    expect(await claim(restored)).toMatchObject({ ...ref, owner, state: "active", recovery: { phase: "continued" } });
  });

  it("requires a decision when the declared single restart is interrupted again", async () => {
    const f = await fixture();
    const { operation, identity } = await uncertainJob(f, { interrupted: "restart_once" });
    f.inspectEnvironment.mockResolvedValue(completed({ bootId: "boot-2", machineId: "machine-1" }));
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-2", machineId: "machine-1", jobBootId: "boot-1" }));
    await due(f.service);
    f.invoke.mockResolvedValueOnce(lost());
    await due(f.service);
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "interrupted", bootId: "boot-3", machineId: "machine-1", jobBootId: "boot-2" }));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision", originalRunId: operation.receipt.runId, reason: expect.stringContaining("no remaining declared safe restart") } });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1][3]).toEqual({ ...identity, id: `${identity.id}-restart`, expectedBootId: "boot-2" });
    await due(f.service);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(await settle(f.service, operation.receipt)).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" } });
  });

  it("does not consume a completed job from a different authenticated machine", async () => {
    const f = await fixture();
    const { operation } = await uncertainJob(f);
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "running", bootId: "boot-1", machineId: "machine-1", jobBootId: "boot-1" }));
    await due(f.service);
    f.reconcileJob.mockResolvedValueOnce(completed({ state: "completed", bootId: "boot-2", machineId: "machine-2", result: { exitCode: 0, stdout: "different machine" } }));
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision", reason: expect.stringContaining("machine identity changed") } });
    const receipt = await settle(f.service, operation.receipt);
    expect(receipt).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" } });
    expect(receipt.reconciliation).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledTimes(1);
    await due(f.service);
    expect(f.reconcileJob).toHaveBeenCalledTimes(2);
  });

  it.each(["disabled", "missing local credential"])("stops recovery with a visible decision when the node is %s", async reason => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    await settle(f.service, opening.receipt);
    if (reason === "disabled") await mutate(f.service, "hardware.items.update", { hardwareId: f.item.id, expectedItemRevision: f.item.revision, patch: { enabled: false } });
    else f.localReady(false);
    await due(f.service);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", recovery: { phase: "decision", originalRunId: opening.receipt.runId, reason: expect.stringContaining(reason === "disabled" ? "disabled" : "credential") } });
    expect(f.connect).toHaveBeenCalledTimes(1);
    await due(f.service);
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it.each(["SSH_HOST_KEY_CHANGED", "SSH_AUTHENTICATION_FAILED", "CREDENTIAL_NOT_FOUND"])("stops reconnecting and requests a decision for %s", async code => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce({ state: "failed", effects: "none", error: { code, message: "Correct the configured SSH identity or credential." } });
    const opening = await mutate(f.service, "hardware.access.open", ref, owner); await settle(f.service, opening.receipt);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision", reason: expect.stringContaining("SSH") } });
    await due(f.service);
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("retains unsafe legacy command uncertainty without attempting another command", async () => {
    const f = await fixture(), ref = await f.open();
    f.invoke.mockResolvedValueOnce(lost());
    const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.exec", input: { command: "non-idempotent-external-effect", timeoutMs: 1000 } }, owner);
    await settle(f.service, operation.receipt);
    expect(await claim(f.service)).toMatchObject({ state: "recovery_required", recovery: { phase: "decision", originalRunId: operation.receipt.runId } });
    await due(f.service);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.reconcileJob).not.toHaveBeenCalled();
  });

  it("restores one persisted recovery chain after a CloudX restart under the same active owner", async () => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner); await settle(f.service, opening.receipt);
    await f.service.dispose();
    const restored = await f.createService();
    expect(await claim(restored)).toMatchObject({ ...ref, owner, recovery: { phase: "waiting", originalRunId: opening.receipt.runId } });
    await due(restored);
    expect(await claim(restored)).toMatchObject({ ...ref, owner, state: "active", accessState: "open", recovery: { phase: "continued" } });
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.checkConnection).not.toHaveBeenCalled();
    expect((await restored.snapshot(operator)).receipts).toHaveLength(3);
  });

  it("does not reactivate a recovery owner whose execution ended while authenticated reconnect was in progress", async () => {
    const f = await fixture(), ref = await f.reserve(), started = gate(), finish = gate();
    f.login.mockResolvedValueOnce(offline());
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    f.login.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return completed({ close: f.close, invoke: f.invoke, reconcileJob: f.reconcileJob }); });
    const recovering = due(f.service); await started.promise;
    f.ownerState("confirmed_ended"); finish.resolve(); await recovering;
    const held = await claim(f.service);
    expect(held?.state === "active" && held.accessState === "open").toBe(false);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalled();
  });

  it("honors manual close while reconnect is delayed and fences its late successful response", async () => {
    const f = await fixture(), ref = await f.reserve(), started = gate(), finish = gate();
    f.login.mockResolvedValueOnce(offline());
    const opening = await mutate(f.service, "hardware.access.open", ref, owner);
    await settle(f.service, opening.receipt);
    f.login.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return completed({ close: f.close, invoke: f.invoke, reconcileJob: f.reconcileJob }); });
    const recovering = due(f.service); await started.promise;
    const closing = await mutate(f.service, "hardware.access.close", ref, owner);
    finish.resolve(); await recovering;
    expect(await settle(f.service, closing.receipt)).toMatchObject({ state: "succeeded" });
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "recovery_required", accessState: "closed", recovery: { phase: "decision", reason: expect.stringContaining("closed") } });
    await due(f.service);
    expect(f.connect).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalled();
    expect((await settle(f.service, opening.receipt)).reconciliation).toBeUndefined();
  });

  it("fences an overridden recovery result from the revoked generation and a replacement owner", async () => {
    const f = await fixture(), ref = await f.reserve(), started = gate(), finish = gate();
    f.login.mockResolvedValueOnce(offline());
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    f.login.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return completed({ close: f.close, invoke: f.invoke, reconcileJob: f.reconcileJob }); });
    const recovering = due(f.service); await started.promise;
    const held = (await claim(f.service))!;
    const release = await mutate(f.service, "hardware.forceRelease", { target: { kind: "reservation", ...ref }, expectedHoldRevision: held.revision, reason: "Stop this recovery", acceptUnresolvedExternalActivity: true });
    finish.resolve(); await recovering;
    expect((await settle(f.service, release.receipt, operator)).state).toBe("succeeded");
    const replacementOwner = { ...owner, executionId: "replacement" };
    const replacement = await mutate(f.service, "hardware.reserve", { hardwareId: f.item.id, expectedItemRevision: f.item.revision, purpose: "Replacement work" }, replacementOwner);
    expect(await claim(f.service)).toMatchObject({ reservationId: replacement.reservation!.reservationId, owner: replacementOwner, state: "active", accessState: "closed" });
    expect((await claim(f.service))!.reservationId).not.toBe(ref.reservationId);
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(mutate(f.service, "hardware.access.open", ref, owner)).rejects.toMatchObject({ code: "STALE_RESERVATION" });
  });

  it("retains original uncertainty and reconciliation proof across output pruning and restart without retaining a settled job script", async () => {
    const f = await fixture({ outputMaxBytes: 1, completedMaxEntries: 1, snapshotMaxCompletedReceipts: 1 });
    const { operation } = await uncertainJob(f);
    await due(f.service);
    const reconciled = await settle(f.service, operation.receipt);
    expect(reconciled).toMatchObject({ state: "unknown", error: { code: "OUTCOME_UNKNOWN" }, reconciliation: { state: "completed", evidence: { state: "completed", machineId: "machine-1", bootId: "boot-1" } }, outputPruned: { reason: "budget" } });
    expect(reconciled.reconciliation!.result).toBeUndefined();
    const state = JSON.parse(await fs.readFile(path.join(f.root, "hardware/state.json"), "utf8")) as HardwareStoredState;
    expect(state.receipts.find(record => record.receipt.runId === operation.receipt.runId)!.job).toBeUndefined();
    await mutate(f.service, "hardware.tags.create", { label: "Trigger completed receipt retention" });
    await f.service.dispose();
    const restored = await f.createService();
    const receipt = (await restored.execute("hardware.receipt.get", { requestId: operation.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt;
    expect(receipt).toEqual(reconciled);
    expect((await restored.snapshot(operator)).readiness.state).toBe("ready");
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("reconciles a no-dispatch job whose failure diagnostics were already pruned without retaining new output or suspending Hardware", async () => {
    const f = await fixture({ outputMaxBytes: 1 }), ref = await f.open();
    f.invoke.mockResolvedValueOnce({ ...offline(), diagnostics: { phase: "before dispatch", exitCode: 255, stderr: "Connection refused" } });
    const job = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await due(f.service);
    const failed = await settle(f.service, job.receipt);
    expect(failed).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" }, outputPruned: { reason: "budget" } });
    expect(failed.result).toBeUndefined();
    expect(failed.reconciliation).toBeUndefined();
    expect((await f.service.snapshot(operator)).readiness.state).toBe("ready");
    await due(f.service);
    const reconciled = await settle(f.service, job.receipt);
    expect(reconciled).toMatchObject({ state: "failed", error: { code: "SSH_CONNECTION_FAILED" }, reconciliation: { state: "completed", evidence: { state: "completed", machineId: "machine-1", bootId: "boot-1" } }, outputPruned: { reason: "budget" } });
    expect(reconciled.result).toBeUndefined();
    expect(reconciled.reconciliation!.result).toBeUndefined();
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls[1][3]).toEqual(f.invoke.mock.calls[0][3]);
    expect(await claim(f.service)).toMatchObject({ ...ref, state: "active", recovery: { phase: "continued" } });
    const state = JSON.parse(await fs.readFile(path.join(f.root, "hardware/state.json"), "utf8")) as HardwareStoredState;
    expect(state.receipts.find(record => record.receipt.runId === job.receipt.runId)!.job).toBeUndefined();
    expect(() => validateHardwareState(state)).not.toThrow();
    expect((await f.service.snapshot(operator)).readiness.state).toBe("ready");
    await f.service.dispose();
    const restored = await f.createService();
    expect((await restored.execute("hardware.receipt.get", { requestId: job.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt).toEqual(reconciled);
    expect((await restored.snapshot(operator)).readiness.state).toBe("ready");
  });

  it("rejects additional waiting jobs at the admission boundary without losing the existing queue or closing Hardware admission", async () => {
    const f = await fixture(), ref = await f.open(), queued: OperationReceipt[] = [];
    let rejection: unknown;
    for (let index = 0; index < 33; index++) {
      try {
        const result = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
        queued.push(result.receipt);
      } catch (error) { rejection = error; break; }
    }
    expect(rejection).toMatchObject({ code: "CAPACITY_EXCEEDED" });
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.length).toBeLessThanOrEqual(32);
    const snapshot = await f.service.snapshot(operator);
    expect(snapshot.readiness.state).toBe("ready");
    expect(snapshot.receipts.filter(receipt => queued.some(job => job.runId === receipt.runId))).toHaveLength(queued.length);
    expect(f.invoke).not.toHaveBeenCalled();
    await due(f.service);
    expect((await settle(f.service, queued[0])).state).toBe("succeeded");
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const accepted = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    expect(accepted.receipt.state).toBe("running");
    expect((await f.service.snapshot(operator)).readiness.state).toBe("ready");
  });

  it("rejects invalid persisted recovery metadata before restoring its authority", async () => {
    const f = await fixture(), ref = await f.reserve();
    f.login.mockResolvedValueOnce(offline());
    await settle(f.service, (await mutate(f.service, "hardware.access.open", ref, owner)).receipt);
    const state = JSON.parse(await fs.readFile(path.join(f.root, "hardware/state.json"), "utf8")) as HardwareStoredState;
    expect(() => validateHardwareState(state)).not.toThrow();
    const invalid: Array<[string, unknown]> = [
      ["recovery object", null],
      ["phase", { ...state.reservations[0].recovery!, phase: "ready" }],
      ["attempt count", { ...state.reservations[0].recovery!, attempts: -1 }],
      ["attempt limit", { ...state.reservations[0].recovery!, attempts: 1_000_001 }],
      ["operation link", { ...state.reservations[0].recovery!, originalRunId: "unrelated-run" }],
      ["timestamp", { ...state.reservations[0].recovery!, nextCheckAt: "not-a-time" }],
      ["bounded evidence", { ...state.reservations[0].recovery!, evidence: { detail: "x".repeat(64 * 1024) } }],
      ["unknown field", { ...state.reservations[0].recovery!, resumeAnything: true }],
    ];
    for (const [label, recovery] of invalid) {
      const malformed = structuredClone(state);
      malformed.reservations[0].recovery = recovery as never;
      expect(() => validateHardwareState(malformed), label).toThrow();
    }
  });

  it("rejects persisted approval scopes that name another blocker or an invalid waiting queue", async () => {
    const f = await fixture();
    const { legacy, waiting } = await blockedLegacyWithWaitingJob(f);
    const state = JSON.parse(await fs.readFile(path.join(f.root, "hardware/state.json"), "utf8")) as HardwareStoredState;
    expect(() => validateHardwareState(state)).not.toThrow();
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["foreign blocker", { blockedRunId: "another-run" }],
      ["blocker in waiting queue", { waitingRunIds: [legacy.receipt.runId] }],
      ["foreign waiting job", { waitingRunIds: ["another-run"] }],
      ["duplicate waiting job", { waitingRunIds: [waiting.receipt.runId, waiting.receipt.runId] }],
      ["waiting queue limit", { waitingRunIds: Array.from({ length: 33 }, (_, index) => `another-run-${index}`) }],
    ];
    for (const [label, patch] of invalid) {
      const malformed = structuredClone(state);
      Object.assign(malformed.reservations[0].recovery!, patch);
      expect(() => validateHardwareState(malformed), label).toThrow();
    }
  });
});


describe("reviewed recovery authority boundaries", () => {
  it("honors a public disable completed while authenticated inspection was pending", async () => {
    const f = await fixture(), ref = await f.open();
    const entered = gate(), inspection = gate();
    f.inspectEnvironment.mockImplementationOnce(async () => { entered.resolve(); await inspection.promise; return completed({ machineId: "machine-1", bootId: "boot-1" }); });
    const queued = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await schedule(f.service); await entered.promise;
    const item = (await f.service.snapshot(operator)).items[0].item;
    await mutate(f.service, "hardware.items.update", { hardwareId: item.id, expectedItemRevision: item.revision, patch: { enabled: false } });
    inspection.resolve(); await idle(f.service);
    expect(f.invoke).not.toHaveBeenCalled();
    expect((await claim(f.service))!.recovery).toMatchObject({ phase: "decision", evidence: { code: "ENDPOINT_CHANGED" } });
    expect((await f.service.execute("hardware.receipt.get", { requestId: queued.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt.state).toBe("running");
  });

  it("cancels pending local credential preparation when a public disable commits before remote dispatch", async () => {
    const f = await fixture();
    let context!: HardwareAccessContext;
    f.login.mockImplementation(async (_config, current) => { context = current; return completed({ close: f.close, invoke: f.invoke, inspectEnvironment: f.inspectEnvironment, reconcileJob: f.reconcileJob }); });
    const ref = await f.open(), entered = gate(), credential = gate();
    let remoteEffects = 0;
    f.resolveCredential.mockImplementation(async () => { entered.resolve(); await credential.promise; return "saved-credential"; });
    f.invoke.mockImplementation(async () => { await context.resolveCredential("saved"); remoteEffects++; return completed({ exitCode: 0 }); });
    await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner);
    await schedule(f.service); await entered.promise;
    const item = (await f.service.snapshot(operator)).items[0].item;
    await mutate(f.service, "hardware.items.update", { hardwareId: item.id, expectedItemRevision: item.revision, patch: { enabled: false } });
    credential.resolve(); await idle(f.service);
    expect(remoteEffects).toBe(0);
    expect((await claim(f.service))!.recovery).toMatchObject({ phase: "decision", evidence: { code: "ENDPOINT_CHANGED" } });
  });

  it("persists the nonzero completion and dependent-work decision in one durable save before restart", async () => {
    const f = await fixture(), ref = await f.open();
    const producer = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { ...jobInput(), script: "produce-report" } }, owner);
    const consumer = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: { ...jobInput(), script: "consume-report" } }, owner);
    f.reconcileJob.mockImplementation(async () => completed({ state: "completed", machineId: "machine-1", bootId: "boot-1", result: { exitCode: 7, stdout: "retained report", stderr: "failure" } }));
    const write = HardwareStore.prototype.write;
    let boundary: HardwareStoredState | undefined;
    const spy = vi.spyOn(HardwareStore.prototype, "write").mockImplementation(async function (this: HardwareStore, state) {
      await write.call(this, state);
      const record = state.receipts.find(record => record.receipt.runId === producer.receipt.runId);
      if (!boundary && record?.receipt.reconciliation && !record.job) { boundary = structuredClone(state); f.service.beginShutdown(); }
    });
    await schedule(f.service); await idle(f.service);
    expect(boundary?.reservations[0].recovery).toMatchObject({ phase: "decision", blockedRunId: producer.receipt.runId, waitingRunIds: [consumer.receipt.runId], evidence: { code: "JOB_EXIT_FAILED" } });
    spy.mockRestore(); await f.service.dispose();
    const restored = await f.createService(); await due(restored);
    expect(f.invoke.mock.calls.map(call => call[1].script)).toEqual(["produce-report"]);
    expect((await claim(restored))!.recovery!.phase).toBe("decision");
  });

  it("requires a fresh decision when an approved preparation attempt fails again", async () => {
    const f = await fixture(), ref = await f.open();
    const policy: HardwareJobPolicy = { interrupted: "manual", preparation: { checkScript: "cache-check", prepareScript: "cache-restore", verifyScript: "cache-verify" } };
    const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput(policy) }, owner);
    f.reconcileJob.mockImplementation(async (_identity, input) => completed({ state: "completed", machineId: "machine-1", bootId: "boot-1", result: { exitCode: input.script === "cache-check" ? 1 : 7, stdout: "failed preparation" } }));
    await due(f.service); await due(f.service);
    const held = (await claim(f.service))!;
    await mutate(f.service, "hardware.recovery.retryPreparation", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId, blockedRunId: operation.receipt.runId });
    await due(f.service); await due(f.service);
    expect((await claim(f.service))!.recovery).toMatchObject({ phase: "decision", blockedRunId: operation.receipt.runId, evidence: { code: "PREPARATION_FAILED", preparationAttempt: 1 } });
    expect((await claim(f.service))!.recovery!.authorizedWaitingRunIds).toEqual([operation.receipt.runId]);
    await f.service.dispose();
    const restored = await f.createService(); await due(restored);
    expect((await claim(restored))!.recovery!.phase).toBe("decision");
    expect(f.invoke.mock.calls.filter(call => call[1].script === "run-experiment")).toHaveLength(0);
  });

  it.each(["prepare", "verify"] as const)("offers an exact new preparation attempt after a verified %s failure and never replays the workload", async failedStage => {
    const f = await fixture(), ref = await f.open();
    const policy: HardwareJobPolicy = { interrupted: "manual", preparation: { checkScript: "cache-check", prepareScript: "cache-restore", verifyScript: "cache-verify" } };
    const operation = await mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput(policy) }, owner);
    let repaired = false;
    f.reconcileJob.mockImplementation(async (_identity, input) => completed({ state: "completed", machineId: "machine-1", bootId: "boot-1", result: { exitCode: input.script === "cache-check" ? 1 : !repaired && input.script === (failedStage === "prepare" ? "cache-restore" : "cache-verify") ? 7 : 0, stdout: String(input.script), stderr: "" } }));
    for (let round = 0; round < 4 && (await claim(f.service))!.recovery?.phase !== "decision"; round++) await due(f.service);
    const held = (await claim(f.service))!;
    expect(held.recovery).toMatchObject({ phase: "decision", blockedRunId: operation.receipt.runId, evidence: { code: "PREPARATION_FAILED", stage: failedStage } });
    expect((await settle(f.service, operation.receipt)).state).toBe("failed");
    const scope = { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId, blockedRunId: operation.receipt.runId };
    await expect(mutate(f.service, "hardware.recovery.retryPreparation", scope, owner)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(mutate(f.service, "hardware.recovery.retry", { ...ref, expectedHoldRevision: held.revision, originalRunId: held.recovery!.originalRunId })).rejects.toMatchObject({ code: "INVALID_PHASE" });
    repaired = true;
    await mutate(f.service, "hardware.recovery.retryPreparation", scope);
    await expect(mutate(f.service, "hardware.access.invoke", { ...ref, operationId: "ssh.job", input: jobInput() }, owner)).rejects.toMatchObject({ code: "INVALID_PHASE" });
    await expect(mutate(f.service, "hardware.recovery.retryPreparation", scope)).rejects.toMatchObject({ code: "STALE_RESERVATION" });
    for (let round = 0; round < 8 && (await claim(f.service))!.recovery?.phase !== "continued"; round++) await due(f.service);
    expect((await claim(f.service))!.recovery!.phase).toBe("continued");
    expect(f.invoke.mock.calls.filter(call => call[1].script === "run-experiment")).toHaveLength(1);
    const stages = f.invoke.mock.calls.filter(call => call[1].script === "cache-restore").map(call => call[3]!.id);
    expect(new Set(stages).size).toBe(2);
    const receipt = (await f.service.execute("hardware.receipt.get", { requestId: operation.receipt.requestId }, owner) as { receipt: OperationReceipt }).receipt;
    expect(receipt).toMatchObject({ state: "failed", error: { code: "PREPARATION_FAILED" }, reconciliation: { result: { exitCode: 0 } } });
  });
});
