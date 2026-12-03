import { createHash, randomUUID } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { HardwareAccessContext, HardwareConnection, HardwareTypeProvider } from "@cloudx/plugin-api";
import { DEFAULT_SSH_ONLINE_CHECK_INTERVAL_MS, hardwareId, hardwareInteger, hardwareRecord, hardwareText, isRecord, parseHardwareConnectionObservation, parseHardwareJobPolicy, parseHardwareItem, parseHardwareOwner, validateHardwareJson, validateHardwareStatusValue, type BashScript, type CapabilityTag, type HardwareConnectionObservation, type HardwareConnectionResult, type HardwareEndpointInspection, type HardwareFilter, type HardwareItem, type HardwareJobEvidence, type HardwareRecovery, type HardwareMutationResult, type HardwareOwner, type HardwareReservation, type HardwareReservationRecord, type HardwareRetentionSettings, type HardwareStateView, type HardwareSummary, type JsonObject, type OperationReceipt, type PhysicalResource, type ProviderOutcome, type ReservationRef, type SshConfig, type StatusDefinition, type StatusObservation } from "@cloudx/shared";
import type { PathPolicy } from "../pathPolicy.js";
import { HardwareError, hardwareInput, requireHardware } from "./HardwareError.js";
import { HardwareScriptRunner, type HardwareScriptResult } from "./HardwareScriptRunner.js";
import { emptyHardwareState, HardwareStore, type HardwareStoredState, type StoredHardwareReceipt, type StoredHardwareJob } from "./HardwareStore.js";
import { HardwareCapacity } from "./HardwareCapacity.js";

export interface HardwareRegistry {
  values(): HardwareTypeProvider<unknown>[];
  get(typeId: string): HardwareTypeProvider<unknown>;
}
export interface HardwareServiceOptions {
  dataDir: string;
  registry: HardwareRegistry;
  pathPolicy?: PathPolicy;
  resolveCredential?: (id: string) => Promise<string>;
  discardCredential?: (id: string) => Promise<void>;
  discardSavedPassword?: (id: string) => Promise<void>;
  clearRegistrationPasswords?: () => Promise<void>;
  ownerState?: (owner: HardwareOwner) => "active" | "confirmed_ended" | "unknown" | Promise<"active" | "confirmed_ended" | "unknown">;
  retention?: Partial<HardwareRetentionSettings>;
}
interface Endpoint { provider?: HardwareTypeProvider<unknown>; config?: unknown; inspection: HardwareEndpointInspection }
interface Inventory { endpoints: Map<string, Endpoint>; groupKeys: Map<string, string[]>; conflictingGroups: Set<string> }
interface Task { ref?: ReservationRef; hardwareId: string; controller: AbortController; promise: Promise<void> }
interface Access { generation: number; connection?: HardwareConnection; cleanup: Array<(signal: AbortSignal) => Promise<ProviderOutcome<null>>> }
interface ConnectionCheckWork { runId: string; generation: number; item: HardwareItem; candidate: HardwareItem; resourceKeys: string[]; draft: boolean; scheduled: boolean; keySetup?: { credentialRefId: string; timeoutMs: number } }
interface ConnectionCheckRun { cleanup: Access["cleanup"]; outcome?: ProviderOutcome<HardwareConnectionResult>; keyConfig?: JsonObject }
type ScheduledCheck = { item: HardwareItem; resourceKeys: string[]; observedAt: number } & ({ kind: "connection" } | { kind: "statuses"; statusIds: string[] });
interface RevokedCleanup {
  runId: string; hardwareId: string; priorRef?: ReservationRef; currentRef?: ReservationRef; checkRunId?: string;
  generation: number; priorUncertainty: boolean; priorOperationIds: string[]; hook?: BashScript; priorReleaseRunId?: string;
}
type RevokedCleanupPolicy = { kind: "operator"; reason: string; acceptUnresolvedExternalActivity: boolean } | { kind: "native_tab_closed"; reason: string };

const now = () => new Date().toISOString();
const clone = <T>(value: T): T => structuredClone(value);
const ownerKey = (owner: HardwareOwner) => canonical(owner);
const sameOwner = (a: HardwareOwner, b: HardwareOwner) => ownerKey(a) === ownerKey(b);
const sameRef = (claim: ReservationRef, ref: ReservationRef) => claim.reservationId === ref.reservationId && claim.generation === ref.generation;
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const refOf = (claim: ReservationRef): ReservationRef => ({ reservationId: claim.reservationId, generation: claim.generation });
const publicClaim = (record: HardwareReservationRecord): HardwareReservation => { const { acquiredItem: _item, preparationRunId: _prepare, releaseRunId: _release, recoveryCause: _cause, ...claim } = record; return clone(claim); };
const failure = (code: string, message: string): ProviderOutcome<JsonObject> => ({ state: "failed", effects: "none", error: { code, message } });
const savedPassword = (item?: HardwareItem): string | undefined => {
  const auth = item?.typeId === "hardware.ssh" ? item.config.auth : undefined;
  return isRecord(auth) && auth.kind === "password" && typeof auth.credentialRefId === "string" && auth.credentialRefId.startsWith("ssh-password-") ? auth.credentialRefId : undefined;
};
const referencesCredential = (value: unknown, reference: string): boolean => value === reference || (Array.isArray(value) ? value.some(child => referencesCredential(child, reference)) : isRecord(value) && Object.values(value).some(child => referencesCredential(child, reference)));
const itemUsesCredential = (item: HardwareItem, reference: string): boolean => referencesCredential([item.config, item.hooks, item.statuses], reference);

export class HardwareService {
  private readonly store: HardwareStore;
  private readonly scripts: HardwareScriptRunner;
  private state = emptyHardwareState();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly tasks = new Map<string, Task>();
  private readonly lanes = new Map<string, Promise<void>>();
  private readonly access = new Map<string, Access>();
  private readonly connectionChecks = new Map<string, HardwareConnectionObservation>();
  private readonly connectionRuns = new Map<string, ConnectionCheckRun>();
  private ready = false;
  private registrationPasswordsCleared = false;
  private stopping = false;
  private unavailableReason?: string;
  private storageRecovery?: HardwareStateView["readiness"]["recovery"];
  private initialization?: Promise<void>;
  private disposal?: Promise<void>;
  private scheduler?: ReturnType<typeof setInterval>;
  private readonly retention: HardwareRetentionSettings;
  private readonly capacity = new HardwareCapacity();
  private readonly recoveryRuns = new Set<string>();
  private readonly replayedRequests = new WeakSet<HardwareStoredState>();

  constructor(private readonly options: HardwareServiceOptions) {
    this.store = new HardwareStore(options.dataDir, error => this.suspendAdmission(error, "writer_assert"));
    this.scripts = new HardwareScriptRunner(options);
    this.retention = { completedMaxAgeMs: 30 * 86_400_000, completedMaxEntries: 10_000, outputMaxBytes: 16 * 1024 * 1024, snapshotMaxCompletedReceipts: 200, ...options.retention };
    hardwareInput(() => { hardwareInteger(this.retention.completedMaxAgeMs, "Completed retention age", 1, 3650 * 86_400_000); hardwareInteger(this.retention.completedMaxEntries, "Completed retention entries", 1, 100_000); hardwareInteger(this.retention.outputMaxBytes, "Completed output budget", 1, 32 * 1024 * 1024); hardwareInteger(this.retention.snapshotMaxCompletedReceipts, "Snapshot completed receipt limit", 1, 10_000); });
  }

  init(): Promise<void> { return this.initialization ??= this.initialize(); }
  private async initialize(): Promise<void> {
    try {
      this.state = await this.store.init();
      const next = clone(this.state);
      for (const record of next.receipts) if (record.receipt.state === "running") { record.receipt.state = "unknown"; record.receipt.error = { code: "OUTCOME_UNKNOWN", message: "CloudX restarted before the operation outcome was saved. The effect will not be replayed." }; record.receipt.finishedAt = now(); }
      for (const claim of next.reservations) {
        const observation = claim.lastOwnerObservation === "confirmed_ended" ? "confirmed_ended" : await this.observeOwner(claim.owner);
        claim.lastOwnerObservation = observation; claim.lastOwnerObservedAt = now();
        const linkedRuns = [claim.preparationRunId, claim.releaseRunId, ...claim.activeOperationIds].filter((id): id is string => Boolean(id));
        const ownerOnlyHold = claim.state === "recovery_required" && claim.recoveryCause === "owner";
        const uncertainEffects = claim.state !== "active" && !ownerOnlyHold || Boolean(claim.activeOperationIds.length) || Boolean(claim.accessState && claim.accessState !== "closed") || linkedRuns.some(id => !next.receipts.some(record => record.receipt.runId === id)) || next.receipts.some(record => record.receipt.reservation && sameRef(record.receipt.reservation, claim) && record.receipt.state === "unknown" && !record.receipt.reconciliation && !record.receipt.resolution);
        if (uncertainEffects || observation !== "active") {
          claim.state = "recovery_required"; claim.recoveryReason = "Startup could not prove the exact owner and all prior effects are settled.";
          if (uncertainEffects) { claim.recoveryCause = claim.recoveryCause === "owner" ? "restart" : claim.recoveryCause ?? "restart"; claim.accessState = "unknown"; }
          else claim.recoveryCause ??= "owner";
          claim.revision++;
        }
        claim.activeOperationIds = [];
        if (claim.acquiredItem.typeId === "hardware.ssh" && claim.state === "recovery_required" && !claim.recovery) {
          const original = [...next.receipts].reverse().find(record => record.receipt.reservation && sameRef(record.receipt.reservation, claim) && (record.receipt.state === "unknown" || record.action === "hardware.access.open"));
          if (original) this.waitForRecovery(next, claim, original.receipt.runId, claim.recoveryReason!);
        }
        if (claim.acquiredItem.typeId === "hardware.ssh" && claim.recovery && claim.recovery.phase !== "decision" && claim.state === "recovery_required") {
          claim.recovery.phase = "waiting"; claim.recovery.nextCheckAt = now(); claim.recovery.updatedAt = now();
        }
      }
      for (const hold of next.checkHolds) { hold.state = "recovery_required"; hold.recoveryReason = "CloudX restarted before this checking process was confirmed ended."; hold.revision++; }
      next.revision++;
      this.pruneDetails(next);
      await this.store.write(next);
      await this.clearInterruptedPasswords();
      this.state = next; this.ready = true;
      const ended = new Map(next.reservations.filter(claim => claim.lastOwnerObservation === "confirmed_ended").map(claim => [ownerKey(claim.owner), claim.owner]));
      for (const owner of ended.values()) await this.ownerEnded(owner);
      this.startScheduler();
    } catch (error) {
      this.suspendAdmission(error);
      await Promise.allSettled([...this.tasks.values()].map(task => task.promise));
      this.ready = false;
      await this.store.dispose();
      throw error;
    }
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  ownerClaims(): HardwareReservation[] { return this.state.reservations.map(publicClaim); }

  async snapshot(candidate: HardwareOwner): Promise<HardwareStateView> {
    const owner = hardwareInput(() => parseHardwareOwner(candidate));
    if (this.ready && !this.unavailableReason && !this.stopping) {
      try { this.store.assertHeld(); } catch (error) { this.suspendAdmission(error, "writer_assert"); }
    }
    const state = clone(this.state);
    const inventory = await this.inspectInventory(state);
    const visible = state.receipts.filter(record => owner.kind === "user" || sameOwner(record.owner, owner));
    const completed = new Set(visible.filter(record => ["succeeded", "failed"].includes(record.receipt.state)).sort((a, b) => Date.parse(a.receipt.finishedAt!) - Date.parse(b.receipt.finishedAt!)).slice(-this.retention.snapshotMaxCompletedReceipts));
    return { revision: state.revision, items: state.items.map(item => this.summary(state, item, inventory)), tags: state.tags, groups: state.groups, types: this.options.registry.values().map(provider => clone(provider.descriptor)), statusDefinitions: state.statusDefinitions, reservations: state.reservations.map(publicClaim), checkHolds: state.checkHolds,
      receipts: visible.filter(record => completed.has(record) || ["running", "unknown"].includes(record.receipt.state)).map(record => clone(record.receipt)), history: state.history, currentOwner: owner, retention: clone(this.retention),
      readiness: this.readiness() };
  }

  async execute(action: string, candidate: unknown, candidateOwner: HardwareOwner): Promise<unknown> {
    const owner = hardwareInput(() => parseHardwareOwner(candidateOwner));
    const input = hardwareInput(() => hardwareRecord(candidate));
    if (action === "hardware.state" || action === "hardware.readiness") return this.snapshot(owner);
    if (action === "hardware.diagnostics") {
      requireHardware(owner.kind === "user", "FORBIDDEN", "Hardware evidence export belongs to the user.");
      fields(input, []);
      await this.snapshot(owner);
      return { readiness: this.readiness(), state: clone(this.state), lastConfirmedState: this.ready };
    }
    if (action === "hardware.reconcile") return this.reconcile(input, owner);
    if (action === "hardware.receipt.get") {
      const requestId = hardwareInput(() => hardwareId(input.requestId, "Request ID"));
      const record = this.state.receipts.find(record => sameOwner(record.owner, owner) && record.receipt.requestId === requestId);
      return { receipt: record ? clone(record.receipt) : null };
    }
    this.assertAdmission();
    if (action.endsWith(".list")) return this.list(action, input, owner);
    if (action === "hardware.items.get") {
      const hardwareIdValue = hardwareInput(() => hardwareId(input.hardwareId));
      const state = clone(this.state), item = this.requireItem(state, hardwareIdValue), inventory = await this.inspectInventory(state);
      const endpoint = inventory.endpoints.get(item.id)!;
      return { ...this.summary(state, item, inventory), access: endpoint.provider ? endpoint.provider.describeAccess(endpoint.config) : { summary: "Provider unavailable", details: {} }, aliases: state.items.filter(alias => alias.physicalResourceId === item.physicalResourceId), revision: state.revision };
    }
    if (action === "hardware.recovery.retry") return this.retryRecovery(input, owner);
    if (action === "hardware.recovery.retryPreparation") return this.retryPreparation(input, owner);
    if (action === "hardware.recovery.acknowledge") return this.acknowledgeRecovery(input, owner);
    if (action === "hardware.reserve") return this.reserve(input, owner);
    if (action === "hardware.release") return this.release(input, owner);
    if (action === "hardware.forceRelease") return this.override(input, owner);
    if (action === "hardware.statuses.refresh") return this.refresh(input, owner);
    if (action === "hardware.connection.check") return this.checkConnection(input, owner);
    if (action === "hardware.ssh.setupKey") return this.checkConnection(input, owner, "key_setup");
    if (action === "hardware.ssh.registerKey") return this.registerSshKey(input, owner);
    if (["hardware.access.open", "hardware.access.invoke", "hardware.access.close"].includes(action)) return this.accessAction(action, input, owner);
    if (/^hardware\.(items|tags|groups|statuses)\.(create|update|delete|set)$/.test(action)) return this.manage(action, input, owner);
    throw new HardwareError("INVALID_INPUT", `Unknown hardware action: ${action}`);
  }

  private readiness(): HardwareStateView["readiness"] {
    if (this.ready && !this.stopping && !this.unavailableReason) return { state: "ready" };
    return { state: "unavailable", reason: this.unavailableReason ?? (this.stopping ? "Hardware is shutting down." : "Hardware inventory has not finished loading."), ...(this.storageRecovery ? { recovery: clone(this.storageRecovery) } : {}) };
  }

  private suspendAdmission(error: unknown, phase = "state_write"): void {
    const details = error instanceof HardwareError ? error.details : undefined;
    const code = details?.errno ?? (isRecord(error) ? error.code : undefined);
    const errno = typeof code === "string" && /^E[A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
    const failedPhase = typeof details?.phase === "string" ? details.phase : phase;
    const authorityReplaced = details?.authorityReplaced === true;
    const durability = details?.durability === "confirmed" || details?.durability === "unchanged" ? details.durability : "unconfirmed";
    const nextAction = failedPhase === "local_cleanup"
      ? "Wait for local hardware work to stop, inspect its activity, then select Reconcile storage again. Keep uncertain remote activity held."
      : failedPhase === "registration_password_cleanup"
      ? "Repair storage and permissions for secrets/config-secrets.json, then select Reconcile storage. Interrupted registration passwords must be discarded under the writer lease before Hardware effects resume."
      : failedPhase.startsWith("writer_")
      ? "Stop the competing CloudX writer or repair the Linux flock helper, then select Reconcile storage. Do not delete the writer lock."
      : ["state_read", "state_validate"].includes(failedPhase)
        ? "Preserve hardware/state.json and the writer lock. Repair file access or have the operator repair the current state while CloudX is stopped. Do not reset state or restore an older generation. Then select Reconcile storage."
        : "Repair the host storage: free disk space and check write permissions and filesystem health. Then select Reconcile storage. Hardware effects stay blocked until a durable save succeeds.";
    this.unavailableReason = error instanceof HardwareError ? error.message : "Hardware could not confirm its durable state. Admission is closed.";
    this.storageRecovery = { phase: failedPhase, ...(errno ? { errno } : {}), durability, authorityReplaced, nextAction };
    if (this.scheduler) clearInterval(this.scheduler);
    for (const task of this.tasks.values()) task.controller.abort(error);
    this.notifyChange();
  }

  private startScheduler(): void {
    if (this.stopping || this.unavailableReason) return;
    if (this.scheduler) clearInterval(this.scheduler);
    this.scheduler = setInterval(() => { void this.checkScheduledStatuses().catch(() => undefined); }, 1000);
    this.scheduler.unref();
  }

  private async clearInterruptedPasswords(): Promise<void> {
    if (this.registrationPasswordsCleared) return;
    this.store.assertHeld();
    try { await this.options.clearRegistrationPasswords?.(); }
    catch (error) {
      const code = error instanceof HardwareError ? error.details?.errno : isRecord(error) ? error.code : undefined;
      const errno = typeof code === "string" && /^E[A-Z0-9_]{1,63}$/.test(code) ? code : undefined;
      throw new HardwareError("STORE_UNAVAILABLE", "Interrupted SSH registration passwords could not be discarded. Hardware admission remains closed.", { phase: "registration_password_cleanup", ...(errno ? { errno } : {}), durability: "unconfirmed", authorityReplaced: false });
    }
    this.store.assertHeld();
    this.registrationPasswordsCleared = true;
  }

  private async reconcile(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareStateView> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Hardware storage reconciliation belongs to the user.");
    fields(input, ["requestId"]);
    hardwareInput(() => hardwareId(input.requestId, "Request ID"));
    requireHardware(!this.stopping, "STORE_UNAVAILABLE", "Hardware is shutting down. Wait for host startup before reconciliation.");
    // Close admission before joining the mutation queue. No callback may overwrite
    // a snapshot whose rename succeeded but whose directory sync failed.
    const wasAvailable = this.ready && !this.unavailableReason;
    this.unavailableReason ??= "The operator requested Hardware storage reconciliation.";
    if (this.scheduler) clearInterval(this.scheduler);
    for (const task of this.tasks.values()) task.controller.abort(new Error("Hardware storage reconciliation requested."));
    const mutation = this.tail.then(async () => {
      requireHardware(!this.stopping, "STORE_UNAVAILABLE", "Hardware is shutting down.");
      requireHardware(this.tasks.size === 0, "STORE_UNAVAILABLE", "Local hardware work is still stopping. Keep the resource held, inspect activity, and select Reconcile storage after local cleanup settles.", { phase: "local_cleanup", durability: "unconfirmed", authorityReplaced: false });
      const next = await this.store.reconcile();
      requireHardware(next.revision >= this.state.revision && next.nextGeneration >= this.state.nextGeneration, "STORE_UNAVAILABLE", "Saved Hardware state is older than the last confirmed state. Preserve both copies for operator repair.", { phase: "state_validate", durability: "unconfirmed", authorityReplaced: false });
      const saved = clone(next);
      const admitted = this.admit(next, "hardware.reconcile", input, owner);
      if (admitted.existing && wasAvailable && !this.storageRecovery && next.revision === this.state.revision) {
        this.unavailableReason = undefined; this.startScheduler();
        return;
      }
      await this.clearInterruptedPasswords();
      for (const [reservationId, access] of this.access) {
        const previous = this.state.reservations.find(claim => claim.reservationId === reservationId);
        requireHardware(previous && next.reservations.some(claim => claim.reservationId === reservationId && claim.generation >= access.generation && sameOwner(claim.owner, previous.owner) && canonical(claim.acquiredItem) === canonical(previous.acquiredItem)), "STORE_UNAVAILABLE", "A local managed connection does not match the saved reservation. Keep the hardware isolated and stop this CloudX instance for managed cleanup before operator repair.", { phase: "state_validate", durability: "unconfirmed", authorityReplaced: false });
      }
      for (const record of next.receipts) if (record !== admitted.record && record.receipt.state === "running") {
        record.receipt.state = "unknown"; record.receipt.finishedAt = now();
        record.receipt.error = { code: "OUTCOME_UNKNOWN", message: "Storage reconciliation could not confirm the saved operation outcome. The effect will not be replayed." };
      }
      for (const claim of next.reservations) {
        const observation = claim.lastOwnerObservation === "confirmed_ended" ? "confirmed_ended" : await this.observeOwner(claim.owner);
        claim.lastOwnerObservation = observation; claim.lastOwnerObservedAt = now();
        const access = this.access.get(claim.reservationId);
        const knownAccess = access ? access.generation === claim.generation && claim.accessState === "open" && Boolean(access.connection) : claim.accessState === "closed" || claim.accessState === undefined;
        const linkedRuns = [claim.preparationRunId, claim.releaseRunId, ...claim.activeOperationIds].filter((id): id is string => Boolean(id));
        const uncertain = claim.state !== "active" && !(claim.state === "recovery_required" && claim.recoveryCause === "owner") || !knownAccess || claim.activeOperationIds.length > 0 || linkedRuns.some(id => !next.receipts.some(record => record.receipt.runId === id)) || next.receipts.some(record => record.receipt.reservation && sameRef(record.receipt.reservation, claim) && record.receipt.state === "unknown" && !record.receipt.reconciliation && !record.receipt.resolution);
        if (uncertain || observation !== "active") this.recover(claim, "Storage reconciliation could not prove the exact owner and all prior effects are settled.", uncertain ? "effects" : "owner");
        if (!knownAccess) claim.accessState = "unknown";
        claim.activeOperationIds = [];
      }
      for (const hold of next.checkHolds) { hold.state = "recovery_required"; hold.revision++; hold.recoveryReason = "Storage reconciliation could not confirm that the previous checking activity ended."; }
      if (admitted.record.receipt.state !== "succeeded") {
        admitted.record.receipt.state = "succeeded"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.result = { reconciled: true }; delete admitted.record.receipt.error;
      }
      this.addHistory(next, "storage_reconciled", "The operator reconciled Hardware storage under exclusive writer authority. Uncertain activity remains held.", owner);
      next.revision++;
      this.pruneDetails(next);
      this.capacity.assertMutation(saved, next);
      await this.store.write(next);
      this.store.assertHeld();
      this.state = next; this.ready = true;
      this.unavailableReason = undefined; this.storageRecovery = undefined;
      this.startScheduler(); this.notifyChange();
    }).catch(error => { this.suspendAdmission(error); throw error; });
    this.tail = mutation.catch(() => undefined);
    await mutation;
    return this.snapshot(owner);
  }

  private async manage(action: string, input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Hardware catalog and configuration changes belong to the user.");
    let replacedPassword: string | undefined;
    const cancelled: ReservationRef[] = [];
    const result = await this.change(async next => {
      const admitted = this.admit(next, action, input, owner);
      if (admitted.existing) return { receipt: admitted.record.receipt };
      const receipt = admitted.record.receipt;
      let result: unknown;
      if (action.startsWith("hardware.items.")) {
        const previous = next.items.find(item => item.id === input.hardwareId);
        const password = savedPassword(previous);
        const item = await this.manageItem(next, action, input);
        if (password && password !== savedPassword(item ?? undefined)) replacedPassword = password;
        if (previous?.enabled && item && !item.enabled) for (const claim of next.reservations) {
          if (claim.hardwareId !== item.id || !claim.recovery || claim.recovery.phase === "continued") continue;
          this.recoveryPhase(next, claim, "decision", "The node was disabled. Automatic recovery has stopped; its waiting work and original receipts remain held.", { code: "ENDPOINT_CHANGED" });
          cancelled.push(refOf(claim));
        }
        result = { item };
      }
      else if (action === "hardware.statuses.set") result = { item: this.setManualStatus(next, input) };
      else result = this.manageCatalog(next, action, input);
      receipt.state = "succeeded"; receipt.finishedAt = now(); receipt.result = json(result);
      this.addHistory(next, action, "Hardware configuration updated.", owner);
      return { receipt };
    }, false, () => { for (const ref of cancelled) this.cancelTasks(ref); });
    if (!replacedPassword || !this.options.discardSavedPassword) return result;
    return this.change(async next => {
      const receipt = next.receipts.find(record => record.receipt.runId === result.receipt.runId)!.receipt;
      const referenced = next.items.some(item => itemUsesCredential(item, replacedPassword!)) || next.reservations.some(claim => itemUsesCredential(claim.acquiredItem, replacedPassword!));
      const activeCredentials = next.checkHolds.length > 0 || next.reservations.some(claim => claim.activeOperationIds.length > 0 || claim.state === "recovery_required");
      let retirement: JsonObject = { state: "retained", reason: "An item, script or unfinished hardware operation can still need this password." };
      if (!referenced && !activeCredentials) {
        try { await this.options.discardSavedPassword!(replacedPassword!); retirement = { state: "removed" }; }
        catch {
          retirement = { state: "failed", reason: "Key authentication was saved, but the old password could not be removed from private storage." };
          this.addHistory(next, "credential_discard_failed", retirement.reason as string, owner);
        }
      }
      if (receipt.result) receipt.result.passwordRetirement = retirement;
      return { receipt };
    }, true);
  }

  private async manageItem(next: HardwareStoredState, action: string, input: Record<string, unknown>): Promise<HardwareItem | null> {
    if (action === "hardware.items.create") {
      fields(input, ["requestId", "item", "newGroupName"]);
      const draft = hardwareInput(() => hardwareRecord(input.item));
      const raw = clone(draft);
      if (input.newGroupName !== undefined) { const group = { id: `group-${randomUUID()}`, revision: 1, name: hardwareInput(() => hardwareText(input.newGroupName, "Group name", 200)).trim() }; this.uniqueLabel(next.groups, group.name, undefined, record => record.name); next.groups.push(group); raw.physicalResourceId = group.id; }
      const item = hardwareInput(() => parseHardwareItem({ ...raw, id: `hardware-${randomUUID()}`, revision: 1, notesRevision: 1 }));
      this.requireDurableSshAuthentication(item);
      this.validateItemReferences(next, item); this.provider(item);
      await this.validateItemScripts(item);
      next.items.push(item); this.manualObservations(next, item);
      const inventory = await this.inspectInventory(next);
      requireHardware(!inventory.conflictingGroups.has(item.physicalResourceId), "ENDPOINT_CONFLICT", "An endpoint belongs to another physical group. Group its aliases together.");
      const keys = inventory.groupKeys.get(item.physicalResourceId)!;
      this.requireNoHold(next, keys);
      return item;
    }
    fields(input, action === "hardware.items.update" ? ["requestId", "hardwareId", "expectedItemRevision", "patch", "newGroupName"] : ["requestId", "hardwareId", "expectedItemRevision"]);
    const item = this.requireItem(next, hardwareInput(() => hardwareId(input.hardwareId)));
    this.requireRevision(item.revision, input.expectedItemRevision);
    const inventory = await this.inspectInventory(next), oldKeys = inventory.groupKeys.get(item.physicalResourceId)!;
    if (action === "hardware.items.delete") {
      this.requireNoHold(next, oldKeys); next.items = next.items.filter(record => record.id !== item.id); delete next.observations[item.id]; delete next.endpointKeys[item.id]; return null;
    }
    const patch = clone(hardwareInput(() => hardwareRecord(input.patch)));
    requireHardware((Object.keys(patch).length > 0 || input.newGroupName !== undefined) && Object.keys(patch).every(key => ["name", "description", "enabled", "physicalResourceId", "typeId", "configVersion", "config", "tagIds", "notes", "statuses", "hooks"].includes(key)), "INVALID_INPUT", "Item patch contains unknown fields.");
    if (input.newGroupName !== undefined) {
      this.requireNoHold(next, oldKeys);
      const group = { id: `group-${randomUUID()}`, revision: 1, name: hardwareInput(() => hardwareText(input.newGroupName, "Group name", 200)).trim() };
      this.uniqueLabel(next.groups, group.name, undefined, record => record.name);
      next.groups.push(group);
      patch.physicalResourceId = group.id;
    }
    const changesIdentity = ["physicalResourceId", "typeId", "configVersion", "config"].some(key => Object.hasOwn(patch, key) && canonical(patch[key]) !== canonical(item[key as keyof HardwareItem]));
    if (changesIdentity || ["statuses", "hooks"].some(key => Object.hasOwn(patch, key) && canonical(patch[key]) !== canonical(item[key as keyof HardwareItem]))) this.requireNoHold(next, oldKeys);
    const updated = hardwareInput(() => parseHardwareItem({ ...item, ...patch, revision: item.revision + 1, notesRevision: item.notesRevision + (patch.notes !== undefined && patch.notes !== item.notes ? 1 : 0) }));
    this.requireDurableSshAuthentication(updated);
    for (const binding of updated.statuses) {
      const previous = item.statuses.find(previous => previous.definitionId === binding.definitionId);
      if (!previous) continue;
      const { revision: _before, ...before } = previous, { revision: _after, ...after } = binding;
      requireHardware(canonical(before) === canonical(after) ? binding.revision >= previous.revision : binding.revision > previous.revision, "REVISION_CONFLICT", "A changed status binding requires a greater binding revision so old measurements cannot satisfy it.");
    }
    this.validateItemReferences(next, updated); this.provider(updated);
    if (Object.hasOwn(patch, "statuses") || Object.hasOwn(patch, "hooks")) await this.validateItemScripts(updated);
    next.items[next.items.indexOf(item)] = updated;
    const prospective = await this.inspectInventory(next);
    requireHardware(!changesIdentity || !prospective.conflictingGroups.has(updated.physicalResourceId), "ENDPOINT_CONFLICT", "An endpoint belongs to another physical group.");
    if (updated.physicalResourceId !== item.physicalResourceId) this.requireNoHold(next, prospective.groupKeys.get(updated.physicalResourceId)!);
    this.manualObservations(next, updated); return updated;
  }

  private requireDurableSshAuthentication(item: HardwareItem): void {
    const auth = item.config.auth;
    requireHardware(item.typeId !== "hardware.ssh" || !isRecord(auth) || auth.kind !== "password" || typeof auth.credentialRefId !== "string" || !auth.credentialRefId.startsWith("ssh-registration-"), "INVALID_INPUT", "A one-time SSH setup password cannot be saved as machine authentication. Set up its SSH key first.");
  }

  private manageCatalog(next: HardwareStoredState, action: string, input: Record<string, unknown>): unknown {
    const [, catalog, operation] = action.split(".");
    const records: Array<CapabilityTag | PhysicalResource | StatusDefinition> = catalog === "tags" ? next.tags : catalog === "groups" ? next.groups : next.statusDefinitions;
    const allowed = catalog === "tags" ? ["label", "description"] : catalog === "groups" ? ["name"] : ["label", "valueType", "enumValues"];
    fields(input, ["requestId", ...(operation === "create" ? [] : ["id", "expectedRevision"]), ...allowed]);
    const previous = operation === "create" ? undefined : records.find(record => record.id === hardwareInput(() => hardwareId(input.id)));
    if (operation !== "create") { requireHardware(previous, "NOT_FOUND", "The hardware catalog record no longer exists."); this.requireRevision(previous.revision, input.expectedRevision); }
    const used = previous && next.items.some(item => catalog === "tags" ? item.tagIds.includes(previous.id) : catalog === "groups" ? item.physicalResourceId === previous.id : item.statuses.some(binding => binding.definitionId === previous.id));
    if (operation === "delete") { requireHardware(!used, "IN_USE", "Reassign or remove this record's uses before deletion."); records.splice(records.indexOf(previous!), 1); return { deleted: true }; }
    const record = { ...previous, id: previous?.id ?? `${catalog.slice(0, -1)}-${randomUUID()}`, revision: (previous?.revision ?? 0) + 1 } as Record<string, unknown>;
    for (const field of allowed) if (Object.hasOwn(input, field)) record[field] = clone(input[field]);
    if (catalog === "groups") record.name = hardwareInput(() => hardwareText(record.name, "Group name", 200)).trim();
    else { record.label = hardwareInput(() => hardwareText(record.label, "Catalog label", 200)).trim(); if (catalog === "tags") record.description = hardwareInput(() => hardwareText(record.description ?? "", "Tag description", 4096, true)); }
    this.uniqueLabel(records, String(record[catalog === "groups" ? "name" : "label"]), previous?.id, value => String((value as unknown as Record<string, unknown>)[catalog === "groups" ? "name" : "label"]));
    if (catalog === "statuses") {
      requireHardware(["boolean", "text", "enum"].includes(String(record.valueType)), "INVALID_INPUT", "Status value type must be boolean, text, or enum.");
      if (record.valueType === "enum") { requireHardware(Array.isArray(record.enumValues) && record.enumValues.length > 0 && record.enumValues.length <= 100 && record.enumValues.every(value => typeof value === "string" && value.length > 0 && value.length <= 200) && new Set(record.enumValues).size === record.enumValues.length, "INVALID_INPUT", "Enum values must be a unique nonempty bounded list."); }
      else delete record.enumValues;
      if (used) requireHardware((previous as StatusDefinition).valueType === record.valueType && canonical((previous as StatusDefinition).enumValues) === canonical(record.enumValues), "IN_USE", "A used status definition cannot change its value type or enum domain. Create and rebind a new definition.");
    }
    if (previous) records[records.indexOf(previous)] = record as never; else records.push(record as never);
    return { [catalog === "tags" ? "tag" : catalog === "groups" ? "group" : "statusDefinition"]: record };
  }

  private setManualStatus(next: HardwareStoredState, input: Record<string, unknown>): HardwareItem {
    fields(input, ["requestId", "hardwareId", "expectedItemRevision", "definitionId", "value"]);
    const item = this.requireItem(next, hardwareInput(() => hardwareId(input.hardwareId)));
    this.requireRevision(item.revision, input.expectedItemRevision);
    const binding = item.statuses.find(binding => binding.definitionId === input.definitionId);
    requireHardware(binding?.source === "manual", "INVALID_INPUT", "Select a manual status binding.");
    const definition = next.statusDefinitions.find(definition => definition.id === binding.definitionId)!;
    hardwareInput(() => validateHardwareStatusValue(input.value, definition));
    if (binding.value !== input.value) binding.revision++;
    binding.value = input.value as boolean | string; item.revision++;
    this.manualObservations(next, item); return item;
  }

  private async reserve(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    fields(input, ["requestId", "hardwareId", "expectedItemRevision", "purpose"]);
    let dispatch: { runId: string; ref: ReservationRef; hardwareId: string; script: BashScript } | undefined;
    const result = await this.change(async next => {
      const admitted = this.admit(next, "hardware.reserve", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      await this.assertOwnerActive(owner);
      const item = this.requireItem(next, hardwareInput(() => hardwareId(input.hardwareId)));
      this.requireRevision(item.revision, input.expectedItemRevision);
      const inventory = await this.inspectInventory(next), summary = this.summary(next, item, inventory);
      this.requireNoHold(next, inventory.groupKeys.get(item.physicalResourceId)!);
      requireHardware(summary.availability === "available", "STATUS_NOT_READY", "Hardware does not satisfy its admission requirements.", { blockers: summary.blockers });
      await this.assertOwnerActive(owner);
      const claim: HardwareReservationRecord = { reservationId: `reservation-${randomUUID()}`, generation: next.nextGeneration++, revision: 1, hardwareId: item.id, owner, state: item.hooks.beforeReserve ? "preparing" : "active", resourceKeys: inventory.groupKeys.get(item.physicalResourceId)!, purpose: hardwareInput(() => hardwareText(input.purpose, "Reservation purpose", 2000)), acquiredItemRevision: item.revision, acquiredNotesRevision: item.notesRevision, acquiredAt: now(), updatedAt: now(), lastOwnerObservation: "active", lastOwnerObservedAt: now(), activeOperationIds: [], accessState: "closed", acquiredItem: clone(item) };
      next.reservations.push(claim);
      const receipt = admitted.record.receipt; receipt.reservation = refOf(claim);
      if (item.hooks.beforeReserve) { claim.preparationRunId = receipt.runId; claim.activeOperationIds.push(receipt.runId); dispatch = { runId: receipt.runId, ref: refOf(claim), hardwareId: item.id, script: clone(item.hooks.beforeReserve) }; }
      else { receipt.state = "succeeded"; receipt.finishedAt = now(); receipt.result = { reservationId: claim.reservationId, generation: claim.generation, state: "active" }; }
      this.addHistory(next, "reserved", claim.purpose, owner, claim); return this.mutationResult(next, receipt);
    });
    if (dispatch) { const work = dispatch; this.launch(work.hardwareId, work.runId, work.ref, async signal => {
      await this.assertOwnerActive(owner);
      const claim = this.currentClaim(work.ref, ["preparing"]); signal.throwIfAborted();
      const outcome = await this.runScript(work.script, claim, "before_reserve", signal);
      await this.finish(work.runId, work.ref, outcome.state === "completed" ? { state: "completed", value: { reservationId: claim.reservationId, generation: claim.generation, state: "active" } } : outcome.state === "unknown" ? { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "Preparation outcome is uncertain." } } : failure("HOOK_FAILED", "Preparation hook failed; its effects require review."), (_next, current, receipt) => {
        receipt.result = { ...receipt.result, diagnostics: scriptDiagnostics(outcome) };
        if (!current) return;
        if (outcome.state === "completed") { if (current.state === "preparing") current.state = "active"; }
        else this.recover(current, "Preparation hook failed or its effects are uncertain.", "hook");
      });
    }); }
    return result;
  }

  private async release(input: Record<string, unknown>, owner: HardwareOwner, internal = false): Promise<HardwareMutationResult> {
    fields(input, ["requestId", "reservationId", "generation"]);
    let dispatch: { runId: string; ref: ReservationRef; hardwareId: string } | undefined;
    const result = await this.change(next => {
      const admitted = this.admit(next, "hardware.release", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const claim = this.requireClaim(next, input, owner);
      requireHardware(claim.state !== "recovery_required", "RECOVERY_REQUIRED", "Unknown effects require operator reconciliation or override.");
      requireHardware(["active", "releasing"].includes(claim.state) || internal && claim.state === "preparing" && claim.lastOwnerObservation === "confirmed_ended", "INVALID_PHASE", "Only an active reservation or confirmed ended preparation can start release.");
      if (claim.state === "releasing" && claim.releaseRunId) {
        const original = next.receipts.find(record => record.receipt.runId === claim.releaseRunId)!;
        admitted.record.receipt = { ...clone(original.receipt), requestId: admitted.record.receipt.requestId };
        return this.mutationResult(next, admitted.record.receipt);
      }
      const receipt = admitted.record.receipt; receipt.reservation = refOf(claim);
      claim.state = "releasing"; claim.revision++; claim.updatedAt = now(); claim.releaseRunId = receipt.runId;
      claim.activeOperationIds.push(receipt.runId);
      dispatch = { runId: receipt.runId, ref: refOf(claim), hardwareId: claim.hardwareId };
      return this.mutationResult(next, receipt);
    }, internal);
    if (dispatch) {
      const work = dispatch; this.cancelTasks(work.ref);
      this.launch(work.hardwareId, work.runId, work.ref, async signal => {
        const claim = this.currentClaim(work.ref, ["releasing", "recovery_required"]);
        const closed = await this.closeAccess(work.ref, signal);
        let diagnostics: HardwareScriptResult | undefined;
        let outcome: ProviderOutcome<JsonObject> = closed.state === "completed" ? { state: "completed", value: { released: true } } : closed;
        const current = this.state.reservations.find(record => sameRef(record, work.ref));
        if (current?.recoveryReason) outcome = { state: "unknown", error: { code: "RECOVERY_REQUIRED", message: current.recoveryReason } };
        if (outcome.state === "completed" && claim.acquiredItem.hooks.onRelease) {
          const hook = await this.runScript(claim.acquiredItem.hooks.onRelease, claim, "on_release", signal);
          diagnostics = hook;
          if (hook.state !== "completed") outcome = hook.state === "unknown" ? { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "Release-hook outcome is uncertain." } } : failure("HOOK_FAILED", "Release hook failed; hardware remains held.");
        }
        await this.finish(work.runId, work.ref, outcome, (next, held, receipt) => {
          if (diagnostics) receipt.result = { ...receipt.result, diagnostics: scriptDiagnostics(diagnostics) };
          if (!held) return;
          if (outcome.state === "completed") { next.reservations = next.reservations.filter(record => record !== held); this.addHistory(next, "released", "Reservation released after confirmed cleanup.", owner, held); }
          else this.recover(held, outcome.error.message, "cleanup");
        });
      });
    }
    return result;
  }

  private async override(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Force release belongs to the user.");
    fields(input, ["requestId", "target", "expectedHoldRevision", "reason", "acceptUnresolvedExternalActivity"]);
    const target = hardwareInput(() => hardwareRecord(input.target));
    requireHardware(["reservation", "system_check"].includes(String(target.kind)) && typeof input.acceptUnresolvedExternalActivity === "boolean", "INVALID_INPUT", "Choose an exact reservation or check target and an explicit unresolved-activity acknowledgement.");
    fields(target, target.kind === "reservation" ? ["kind", "reservationId", "generation"] : ["kind", "runId", "generation"]);
    const reason = hardwareInput(() => hardwareText(input.reason, "Override reason", 2000));
    let dispatch: RevokedCleanup | undefined;
    const result = await this.change(next => {
      const admitted = this.admit(next, "hardware.forceRelease", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const hold = target.kind === "reservation" ? next.reservations.find(record => record.reservationId === target.reservationId) : next.checkHolds.find(record => record.runId === target.runId);
      requireHardware(hold && hold.generation === target.generation, "STALE_RESERVATION", "The override target changed. Read the current held resource.");
      this.requireRevision(hold.revision, input.expectedHoldRevision);
      this.capacity.assertCleanupAvailable(next, "reservationId" in hold ? { kind: "reservation", ...refOf(hold) } : { kind: "system_check", runId: hold.runId, generation: hold.generation });
      const priorUncertainty = hold.state === "recovery_required";
      const priorOperationIds = "reservationId" in hold ? [...hold.activeOperationIds] : [hold.runId];
      const priorRef = "reservationId" in hold ? refOf(hold) : undefined;
      if (priorRef) this.retireRevokedJobs(next, priorRef);
      const generation = next.nextGeneration++; hold.generation = generation; hold.revision++;
      if ("reservationId" in hold) {
        if (hold.recovery) { delete hold.recovery.blockedRunId; delete hold.recovery.waitingRunIds; delete hold.recovery.authorizedWaitingRunIds; }
        const hook = !hold.releaseRunId ? hold.acquiredItem.hooks.onRelease : undefined;
        hold.state = "releasing"; hold.updatedAt = now(); hold.activeOperationIds.push(admitted.record.receipt.runId);
        if (hook) hold.releaseRunId = admitted.record.receipt.runId;
        admitted.record.receipt.reservation = refOf(hold);
        dispatch = { runId: admitted.record.receipt.runId, hardwareId: hold.hardwareId, priorRef, currentRef: refOf(hold), generation, priorUncertainty, priorOperationIds, hook };
      } else { hold.state = "recovery_required"; hold.recoveryReason = "The previous checking generation was revoked for operator cleanup."; dispatch = { runId: admitted.record.receipt.runId, hardwareId: hold.hardwareId, checkRunId: hold.runId, generation, priorUncertainty, priorOperationIds }; }
      if (input.acceptUnresolvedExternalActivity) admitted.record.finalCleanupTarget = "reservationId" in hold ? { kind: "reservation", ...refOf(hold) } : { kind: "system_check", runId: hold.runId, generation };
      this.addHistory(next, "override_requested", reason, owner, "reservationId" in hold ? hold : undefined, hold.hardwareId);
      return this.mutationResult(next, admitted.record.receipt);
    });
    if (dispatch) this.startRevokedCleanup(dispatch, owner, { kind: "operator", reason, acceptUnresolvedExternalActivity: input.acceptUnresolvedExternalActivity === true });
    return result;
  }

  private startRevokedCleanup(work: RevokedCleanup, owner: HardwareOwner, policy: RevokedCleanupPolicy): void {
    if (work.priorRef) this.cancelTasks(work.priorRef);
    if (work.checkRunId) this.tasks.get(work.checkRunId)?.controller.abort(new Error("Checking generation revoked by the operator."));
    this.launch(work.hardwareId, work.runId, work.currentRef, async signal => {
      let unresolved = policy.kind === "operator" && work.priorUncertainty;
      let diagnostics: HardwareScriptResult | undefined, cleanupConfirmed = false;
      let hook = work.hook;
      if (policy.kind === "operator") unresolved ||= work.priorOperationIds.some(id => { const receipt = this.state.receipts.find(record => record.receipt.runId === id)?.receipt; return !receipt || ["running", "unknown"].includes(receipt.state) || receipt.state === "failed" && receipt.error?.code === "HOOK_FAILED"; });
      else if (work.priorReleaseRunId) {
        const previous = this.releaseHookOutcome(work.priorReleaseRunId);
        if (previous !== "pending") hook = undefined;
        unresolved = previous === "uncertain";
      }
      if (work.priorRef) {
        try {
          const closed = await this.closeAccess({ reservationId: work.priorRef.reservationId, generation: this.access.get(work.priorRef.reservationId)?.generation ?? work.priorRef.generation }, signal);
          cleanupConfirmed = closed.state === "completed" && (policy.kind === "operator" || !this.hasUnconfirmedScriptCleanup(work.priorRef.reservationId, work.priorReleaseRunId));
          unresolved ||= !cleanupConfirmed;
        }
        catch { unresolved = true; }
        if (hook && (policy.kind === "operator" || cleanupConfirmed)) {
          try {
            const held = this.currentClaim(work.currentRef!, ["releasing", "recovery_required"]);
            diagnostics = await this.runScript(hook, held, "on_release", signal);
            unresolved ||= diagnostics.state !== "completed";
          } catch { unresolved = true; }
        }
      } else if (work.checkRunId) {
        const check = this.state.receipts.find(record => record.receipt.runId === work.checkRunId)?.receipt;
        const connection = this.connectionRuns.get(work.checkRunId);
        unresolved ||= connection ? !connection.outcome || connection.outcome.state === "unknown" : !check || ["running", "unknown"].includes(check.state);
      }
      const accepted = !unresolved || policy.kind === "operator" && policy.acceptUnresolvedExternalActivity;
      const value: JsonObject = policy.kind === "operator" ? { released: true, unresolvedActivityAccepted: unresolved, reason: policy.reason } : { released: true, nativeTabClosed: true, reason: policy.reason };
      const outcome: ProviderOutcome<JsonObject> = accepted ? { state: "completed", value } : { state: "unknown", error: { code: "RECOVERY_REQUIRED", message: "Cleanup remains uncertain. Inspect current activity, then explicitly acknowledge unresolved external activity to clear this hold." } };
      await this.finish(work.runId, work.currentRef, outcome, (next, held, receipt) => {
        if (diagnostics) receipt.result = { ...receipt.result, diagnostics: scriptDiagnostics(diagnostics) };
        if (work.currentRef && held) {
          if (policy.kind === "native_tab_closed") held.accessState = cleanupConfirmed ? "closed" : "unknown";
          if (accepted) next.reservations = next.reservations.filter(record => record !== held);
          else this.recover(held, outcome.state === "unknown" ? outcome.error.message : "Cleanup is uncertain.", "cleanup");
        }
        if (work.checkRunId) { const check = next.checkHolds.find(record => record.runId === work.checkRunId && record.generation === work.generation); if (check) { if (accepted) next.checkHolds = next.checkHolds.filter(record => record !== check); else { check.state = "recovery_required"; check.revision++; check.recoveryReason = "Operator acknowledgement of unresolved checking activity is required."; } } }
        this.addHistory(next, policy.kind === "operator" ? accepted ? "override_released" : "override_held" : accepted ? "native_tab_released" : "native_tab_held", policy.reason, owner, held, work.hardwareId);
      });
      if (work.checkRunId && !this.state.checkHolds.some(hold => hold.runId === work.checkRunId)) this.connectionRuns.delete(work.checkRunId);
    });
  }

  private releaseHookOutcome(runId: string): "completed" | "pending" | "uncertain" {
    const receipt = this.state.receipts.find(record => record.receipt.runId === runId)?.receipt;
    const diagnostics = receipt?.result?.diagnostics;
    if (isRecord(diagnostics)) return diagnostics.state === "completed" && diagnostics.cleanupConfirmed === true && diagnostics.exitCode === 0 ? "completed" : "uncertain";
    if (receipt?.state === "succeeded") return "completed";
    return receipt?.state === "failed" && receipt.error?.code === "CANCELLED" ? "pending" : "uncertain";
  }

  private hasUnconfirmedScriptCleanup(reservationId: string, releaseRunId?: string): boolean {
    const claim = this.state.reservations.find(claim => claim.reservationId === reservationId);
    if (!claim) return true;
    return this.state.receipts.some(({ action, receipt }) => {
      if (receipt.reservation?.reservationId !== reservationId) return false;
      const diagnostics = receipt.result?.diagnostics;
      const scripted = action === "hardware.statuses.refresh" || action === "hardware.reserve" && claim.acquiredItem.hooks.beforeReserve ||
        ["hardware.release", "hardware.forceRelease"].includes(action) && claim.acquiredItem.hooks.onRelease && (receipt.runId === releaseRunId || isRecord(diagnostics));
      if (!scripted) return false;
      const results = action === "hardware.statuses.refresh" ? Array.isArray(diagnostics) ? diagnostics : [] : isRecord(diagnostics) ? [diagnostics] : [];
      return results.some(result => isRecord(result) && result.cleanupConfirmed === false) ||
        receipt.state === "unknown" && (!results.length || results.some(result => !isRecord(result) || result.cleanupConfirmed !== true));
    });
  }

  private async refresh(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    fields(input, ["requestId", "hardwareId", "statusIds", "reservationId", "generation"]);
    let dispatch: { runId: string; item: HardwareItem; bindings: HardwareItem["statuses"]; ref?: ReservationRef; checkGeneration?: number } | undefined;
    const result = await this.change(async next => {
      const admitted = this.admit(next, "hardware.statuses.refresh", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      await this.assertOwnerActive(owner);
      const item = this.requireItem(next, hardwareInput(() => hardwareId(input.hardwareId)));
      requireHardware(input.statusIds === undefined || Array.isArray(input.statusIds) && input.statusIds.length > 0 && input.statusIds.length <= 128 && new Set(input.statusIds).size === input.statusIds.length && input.statusIds.every(id => item.statuses.some(binding => binding.definitionId === id)), "INVALID_INPUT", "Choose a unique bounded list of existing status bindings.");
      const bindings = item.statuses.filter(binding => input.statusIds === undefined || (input.statusIds as string[]).includes(binding.definitionId));
      const commands = bindings.filter(binding => binding.source === "command");
      const owned = input.reservationId !== undefined || input.generation !== undefined ? this.requireClaim(next, input, owner) : undefined;
      if (owned) requireHardware(owned.state === "active" && owned.acquiredItem.physicalResourceId === item.physicalResourceId, "INVALID_PHASE", "Owner refresh requires an active claim for this physical group.");
      if (!commands.length) { this.manualObservations(next, item); admitted.record.receipt.state = "succeeded"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.result = json({ observations: next.observations[item.id] ?? [] }); return { receipt: admitted.record.receipt }; }
      const inventory = await this.inspectInventory(next), keys = inventory.groupKeys.get(item.physicalResourceId)!;
      requireHardware(!inventory.conflictingGroups.has(item.physicalResourceId), "ENDPOINT_CONFLICT", "Correct the cross-group endpoint conflict before checking hardware.");
      let ref: ReservationRef | undefined, checkGeneration: number | undefined;
      if (owned) {
        ref = refOf(owned); owned.activeOperationIds.push(admitted.record.receipt.runId); owned.revision++; admitted.record.receipt.reservation = ref;
      } else {
        this.requireNoHold(next, keys);
        checkGeneration = next.nextGeneration++;
        next.checkHolds.push({ kind: "system_check", runId: admitted.record.receipt.runId, generation: checkGeneration, revision: 1, hardwareId: item.id, resourceKeys: keys, state: "checking", bindingRevisions: commands.map(binding => ({ definitionId: binding.definitionId, revision: binding.revision })), startedAt: now() });
      }
      dispatch = { runId: admitted.record.receipt.runId, item: clone(item), bindings: clone(commands), ref, checkGeneration };
      return { receipt: admitted.record.receipt };
    });
    if (dispatch) { const work = dispatch; this.launch(work.item.id, work.runId, work.ref, async signal => {
      const observations: StatusObservation[] = [];
      const diagnostics: JsonObject[] = [];
      let uncertain = false, measurementError = false;
      for (const binding of work.bindings) {
        if (binding.source !== "command") continue;
        await this.assertOwnerActive(owner);
        if (work.ref) this.currentClaim(work.ref, ["active"]);
        else requireHardware(this.state.checkHolds.some(hold => hold.runId === work.runId && hold.generation === work.checkGeneration && hold.state === "checking"), "STALE_RESERVATION", "Checking generation was revoked.");
        signal.throwIfAborted();
        const result = await this.scripts.run(binding.script, { purpose: "status", hardwareId: work.item.id, physicalResourceId: work.item.physicalResourceId, runId: work.runId, generation: work.ref?.generation ?? work.checkGeneration!, owner: json(owner), connection: work.item.config }, signal);
        diagnostics.push({ definitionId: binding.definitionId, ...scriptDiagnostics(result, Math.floor(64 * 1024 / work.bindings.length)) });
        const observation: StatusObservation = { definitionId: binding.definitionId, bindingRevision: binding.revision, state: "error", observedAt: now(), expiresAt: new Date(Date.now() + binding.maxAgeMs).toISOString(), runId: work.runId };
        try {
          const definition = this.state.statusDefinitions.find(definition => definition.id === binding.definitionId)!;
          const normalExit = result.exitCode !== null && result.cleanupConfirmed && !result.timedOut && !result.cancelled && (result.state === "completed" || result.state === "failed" && result.errorCode === "EXIT_CODE");
          requireHardware(normalExit && (definition.valueType === "boolean" || result.state === "completed" && result.exitCode === 0), "STATUS_CHECK_FAILED", "Status command did not complete successfully.");
          const value: unknown = definition.valueType === "boolean" ? result.exitCode === 0 : JSON.parse(result.stdout);
          validateHardwareStatusValue(value, definition);
          observation.state = "known"; observation.value = value;
        } catch { observation.errorCode = result.errorCode ?? "INVALID_STATUS_VALUE"; measurementError = true; }
        observations.push(observation);
        if (result.state === "unknown") { uncertain = true; break; }
      }
      const outcome: ProviderOutcome<JsonObject> = uncertain ? { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "Status checking process or effects remain uncertain." } } : measurementError ? failure("STATUS_CHECK_FAILED", "A status command returned an invalid or failed observation.") : { state: "completed", value: json({ observations }) };
      await this.finish(work.runId, work.ref, outcome, (next, claim, receipt) => {
        receipt.result = json({ observations, diagnostics });
        if (work.ref && !claim) return;
        const hold = next.checkHolds.find(hold => hold.runId === work.runId && hold.generation === work.checkGeneration);
        if (!work.ref && !hold) return;
        const current = next.observations[work.item.id] ?? [];
        next.observations[work.item.id] = [...current.filter(old => !observations.some(observation => observation.definitionId === old.definitionId)), ...observations];
        if (hold) { if (uncertain) { hold.state = "recovery_required"; hold.revision++; hold.recoveryReason = "The checking execution has an uncertain outcome."; } else next.checkHolds = next.checkHolds.filter(record => record !== hold); }
      });
    }); }
    return result;
  }

  private async checkConnection(input: Record<string, unknown>, owner: HardwareOwner, mode: "manual" | "scheduled" | "key_setup" = "manual"): Promise<HardwareMutationResult | undefined> {
    const scheduled = mode === "scheduled", setupKey = mode === "key_setup";
    requireHardware(owner.kind === "user", "FORBIDDEN", "Connection tests belong to the user.");
    fields(input, ["requestId", "hardwareId", "expectedItemRevision", "config", ...(setupKey ? ["credentialRefId", "timeoutMs"] : [])]);
    const timeoutMs = setupKey ? hardwareInput(() => hardwareInteger(input.timeoutMs, "SSH key setup deadline", 1, 120_000)) : undefined;
    let dispatch: ConnectionCheckWork | undefined;
    const result = await this.change(async next => {
      if (scheduled) requireHardware(this.capacity.canSchedule(next), "CAPACITY_EXCEEDED", "Hardware has no ordinary capacity for another connection check.");
      const admitted = scheduled ? undefined : this.admit(next, setupKey ? "hardware.ssh.setupKey" : "hardware.connection.check", input, owner);
      if (admitted?.existing) return { receipt: admitted.record.receipt };
      const item = this.requireItem(next, hardwareInput(() => hardwareId(input.hardwareId)));
      this.requireRevision(item.revision, input.expectedItemRevision);
      requireHardware(!scheduled || item.enabled, "INVALID_PHASE", "Disabled hardware cannot be checked automatically.");
      const candidate = clone(item);
      if (input.config !== undefined) candidate.config = clone(hardwareInput(() => hardwareRecord(input.config))) as JsonObject;
      const provider = this.provider(candidate);
      requireHardware(item.typeId === "hardware.ssh" && typeof provider.checkConnection === "function", "INVALID_INPUT", "This hardware provider does not support SSH connection checks.");
      let keySetup: ConnectionCheckWork["keySetup"];
      if (setupKey) {
        requireHardware(typeof provider.setupKey === "function", "INVALID_INPUT", "This SSH provider does not support password-based key setup.");
        const auth = hardwareInput(() => hardwareRecord(candidate.config.auth));
        const credentialRefId = hardwareInput(() => hardwareId(input.credentialRefId ?? auth.credentialRefId, "SSH setup credential reference"));
        requireHardware(/^ssh-(?:registration|password)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(credentialRefId), "INVALID_INPUT", "Choose a private one-time SSH setup credential.");
        keySetup = { credentialRefId, timeoutMs: timeoutMs! };
      }
      const current = await this.inspectInventory(next), prospectiveState = clone(next);
      prospectiveState.items[prospectiveState.items.findIndex(record => record.id === item.id)] = candidate;
      const prospective = await this.inspectInventory(prospectiveState);
      requireHardware(!current.conflictingGroups.has(item.physicalResourceId) && !prospective.conflictingGroups.has(item.physicalResourceId), "ENDPOINT_CONFLICT", "Correct the cross-group endpoint conflict before testing this connection.");
      requireHardware(prospective.endpoints.get(item.id)!.inspection.ready, "STATUS_NOT_READY", "The selected SSH connection has unavailable local prerequisites.");
      const resourceKeys = [...new Set([...current.groupKeys.get(item.physicalResourceId)!, ...prospective.groupKeys.get(item.physicalResourceId)!])].sort();
      this.requireNoHold(next, resourceKeys);
      const runId = admitted?.record.receipt.runId ?? `connection-${randomUUID()}`, generation = next.nextGeneration++;
      next.checkHolds.push({ kind: "system_check", runId, revision: 1, generation, hardwareId: item.id, resourceKeys, state: "checking", bindingRevisions: [], connectionCheck: { itemRevision: item.revision }, startedAt: now() });
      if (scheduled) requireHardware(this.capacity.canSchedule(next), "CAPACITY_EXCEEDED", "Hardware has no ordinary capacity for this connection-check hold and its cleanup.");
      dispatch = { runId, generation, item: clone(item), candidate, resourceKeys, draft: setupKey || canonical(candidate.config) !== canonical(item.config), scheduled, ...(keySetup ? { keySetup } : {}) };
      return admitted ? { receipt: admitted.record.receipt } : undefined;
    });
    if (dispatch) this.startConnectionCheck(dispatch);
    return result;
  }

  private currentConnectionCheck(work: ConnectionCheckWork): void {
    this.store.assertHeld();
    requireHardware(this.state.checkHolds.some(hold => hold.runId === work.runId && hold.generation === work.generation && hold.state === "checking"), "STALE_RESERVATION", "The connection-check generation was revoked.");
  }

  private startConnectionCheck(work: ConnectionCheckWork): void {
    const run: ConnectionCheckRun = { cleanup: [] };
    this.connectionRuns.set(work.runId, run);
    this.launch(work.item.id, work.runId, undefined, async signal => {
      this.currentConnectionCheck(work);
      const item = this.requireItem(this.state, work.item.id);
      this.requireRevision(item.revision, work.item.revision);
      const prospective = clone(this.state);
      prospective.items[prospective.items.findIndex(record => record.id === item.id)] = work.candidate;
      const inventory = await this.inspectInventory(prospective);
      signal.throwIfAborted(); this.currentConnectionCheck(work);
      this.requireRevision(this.requireItem(this.state, work.item.id).revision, work.item.revision);
      requireHardware(inventory.endpoints.get(item.id)!.inspection.ready && !inventory.conflictingGroups.has(item.physicalResourceId) && inventory.groupKeys.get(item.physicalResourceId)!.every(key => work.resourceKeys.includes(key)), "INVALID_INPUT", "The SSH endpoint identity or prerequisites changed before dispatch.");
      const provider = this.provider(work.candidate), config = provider.parseConfig(work.candidate.config);
      const timeoutMs = work.keySetup?.timeoutMs ?? (work.candidate.config as unknown as SshConfig).connectTimeoutMs + 5000;
      let outcome = await bounded<HardwareConnectionResult>(signal, timeoutMs, async childSignal => {
        if (work.keySetup) {
          try { this.currentConnectionCheck(work); this.requireRevision(this.requireItem(this.state, work.item.id).revision, work.item.revision); }
          catch (error) {
            if (error instanceof HardwareError) return { state: "failed", effects: "none", error: { code: error.code, message: "The SSH item or its exclusive hold changed before key setup dispatch." } };
            throw error;
          }
        }
        const context = {
          signal: childSignal,
          authorizeDispatch: async (dispatchSignal: AbortSignal) => {
            this.assertAdmission(); childSignal.throwIfAborted(); dispatchSignal.throwIfAborted();
            this.currentConnectionCheck(work);
            this.requireRevision(this.requireItem(this.state, work.item.id).revision, work.item.revision);
          },
          resolveCredential: async (id: string) => { requireHardware(this.options.resolveCredential, "CREDENTIAL_UNAVAILABLE", "The configured hardware credential cannot be resolved."); return this.options.resolveCredential(id); },
          registerCleanup: (close: Access["cleanup"][number]) => { this.currentConnectionCheck(work); childSignal.throwIfAborted(); run.cleanup.push(close); },
        };
        if (!work.keySetup) return provider.checkConnection!(config, context);
        const setup = await provider.setupKey!(config, { hardwareId: item.id, ...work.keySetup }, context);
        if (setup.state !== "completed") return setup;
        try {
          const value = hardwareRecord(setup.value);
          fields(value, ["config", "connectionCheck"], "INVALID_PROVIDER_OUTPUT");
          const keyConfig = hardwareRecord(value.config), auth = hardwareRecord(keyConfig.auth);
          requireHardware(auth.kind === "identity_file" && typeof auth.path === "string" && auth.path.startsWith("/"), "INVALID_PROVIDER_OUTPUT", "SSH key setup must return an explicit identity file.");
          const { auth: _before, ...before } = work.candidate.config, { auth: _after, ...after } = keyConfig;
          requireHardware(canonical(before) === canonical(after), "INVALID_PROVIDER_OUTPUT", "SSH key setup changed settings outside authentication.");
          provider.parseConfig(keyConfig);
          const connection = hardwareRecord(value.connectionCheck);
          requireHardware(connection.online === true, "INVALID_PROVIDER_OUTPUT", "SSH key setup did not confirm key-only login.");
          run.keyConfig = json(keyConfig);
          return { state: "completed", value: connection as unknown as HardwareConnectionResult };
        } catch { return { state: "unknown", error: { code: "INVALID_PROVIDER_OUTPUT", message: "SSH key setup returned an invalid configuration or did not verify key-only login." } }; }
      }, 2500);
      if (outcome.state === "completed") {
        try {
          const value = hardwareRecord(outcome.value);
          fields(value, ["online", "error", "diagnostics"], "INVALID_PROVIDER_OUTPUT");
          validateHardwareJson(value);
          const at = now(); parseHardwareConnectionObservation({ ...value, itemRevision: work.item.revision, checkedAt: at, expiresAt: at });
        } catch { outcome = { state: "unknown", error: { code: "INVALID_PROVIDER_OUTPUT", message: "The SSH provider returned an invalid connection result after dispatch." } }; }
      }
      const noDispatch = outcome.state === "failed" && outcome.effects === "none";
      let cleanupConfirmed = noDispatch && !run.cleanup.length;
      if (run.cleanup.length) {
        cleanupConfirmed = true;
        for (const close of run.cleanup) if ((await bounded(new AbortController().signal, 10_000, close)).state !== "completed") cleanupConfirmed = false;
      }
      if (!cleanupConfirmed) {
        const diagnostics = outcome.state === "completed" ? outcome.value.diagnostics : outcome.diagnostics;
        outcome = { state: "unknown", error: { code: "CLEANUP_UNCONFIRMED", message: "The SSH connection check could not confirm that its managed processes ended." }, ...(diagnostics ? { diagnostics } : {}) };
      }
      await this.finishConnectionCheck(work, run, outcome);
    }, outcome => this.finishConnectionCheck(work, run, outcome));
  }

  private async finishConnectionCheck(work: ConnectionCheckWork, run: ConnectionCheckRun, outcome: ProviderOutcome<HardwareConnectionResult>): Promise<void> {
    run.outcome = outcome;
    const at = Date.now(), interval = (work.item.config as unknown as SshConfig).onlineCheckIntervalMs;
    const maxAge = interval === null ? 60_000 : Math.max(60_000, 2 * (interval ?? DEFAULT_SSH_ONLINE_CHECK_INTERVAL_MS));
    const result = outcome.state === "completed" ? outcome.value : { online: false, error: outcome.error, ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}) };
    let observation = parseHardwareConnectionObservation({ ...result, ...(result.diagnostics ? { diagnostics: connectionDiagnostics(result.diagnostics) } : {}), itemRevision: work.item.revision, checkedAt: new Date(at).toISOString(), expiresAt: new Date(at + maxAge).toISOString() });
    let publish = false;
    const update = (next: HardwareStoredState, receipt?: OperationReceipt) => {
      if (receipt) receipt.result = json({ hardwareId: work.item.id, connectionCheck: observation, draft: work.draft, ...(outcome.state === "completed" && run.keyConfig ? { sshKeyConfig: run.keyConfig } : {}) });
      const hold = next.checkHolds.find(hold => hold.runId === work.runId);
      if (work.scheduled && outcome.state === "unknown" && observation.diagnostics && hold?.connectionCheck) hold.connectionCheck.diagnostics = clone(observation.diagnostics);
      if (!hold || hold.generation !== work.generation) return;
      if (outcome.state === "unknown") { hold.state = "recovery_required"; hold.revision++; hold.recoveryReason = outcome.error.message; }
      else next.checkHolds = next.checkHolds.filter(record => record !== hold);
      publish = !work.draft;
    };
    if (work.scheduled) await this.change(next => update(next), true);
    else await this.finish(work.runId, undefined, next => {
      if (work.keySetup && outcome.state === "completed") {
        const hold = next.checkHolds.find(hold => hold.runId === work.runId && hold.generation === work.generation && hold.state === "checking");
        const current = next.items.find(item => item.id === work.item.id);
        if (!hold || current?.revision !== work.item.revision || !run.keyConfig) {
          const error = { code: "SSH_KEY_SETUP_SUPERSEDED", message: "SSH key setup lost its item revision or exclusive hold. Inspect the operation before using the generated key." };
          outcome = { state: "unknown", error, ...(observation.diagnostics ? { diagnostics: observation.diagnostics } : {}) };
          observation = parseHardwareConnectionObservation({ ...observation, online: false, error });
          run.outcome = outcome;
        }
      }
      return outcome.state === "completed" ? { state: "completed", value: json(outcome.value) } : outcome;
    }, (next, _claim, receipt) => update(next, receipt));
    const current = this.state.items.find(item => item.id === work.item.id);
    if (publish && current?.revision === work.item.revision && canonical(current.config) === canonical(work.candidate.config)) {
      const { diagnostics: _diagnostics, ...compact } = observation;
      this.connectionChecks.set(work.item.id, compact);
      this.notifyChange();
    }
    if (!this.state.checkHolds.some(hold => hold.runId === work.runId)) this.connectionRuns.delete(work.runId);
    if (work.keySetup?.credentialRefId.startsWith("ssh-registration-") && outcome.state !== "unknown") {
      try { await this.options.discardCredential?.(work.keySetup.credentialRefId); }
      catch { await this.change(next => this.addHistory(next, "credential_discard_failed", "A one-time SSH setup credential could not be discarded.", undefined, undefined, work.item.id), true); }
    }
  }

  private async accessAction(action: string, input: Record<string, unknown>, owner: HardwareOwner, internal = false): Promise<HardwareMutationResult> {
    fields(input, ["requestId", "reservationId", "generation", ...(action === "hardware.access.invoke" ? ["operationId", "input"] : [])]);
    let dispatch: { runId: string; ref: ReservationRef; hardwareId: string } | undefined;
    let cancelRef: ReservationRef | undefined;
    const result = await this.change(async next => {
      const admitted = this.admit(next, action, input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      if (action !== "hardware.access.close") await this.assertOwnerActive(owner);
      const claim = this.requireClaim(next, input, owner);
      const managedJob = action === "hardware.access.invoke" && input.operationId === "ssh.job";
      requireHardware(action === "hardware.access.close" || claim.state === "active" || managedJob && claim.state === "recovery_required" && claim.recovery && claim.recovery.phase !== "decision", "INVALID_PHASE", "Hardware effects require an active reservation.");
      if (action === "hardware.access.close") {
        cancelRef = refOf(claim);
        if (claim.recovery && claim.recovery.phase !== "continued") {
          this.recoveryPhase(next, claim, "decision", "Managed access was closed. Automatic recovery has stopped.");
        }
      }
      if (action === "hardware.access.close" && claim.accessState === "closed" && !this.access.has(claim.reservationId)) {
        const receipt = admitted.record.receipt; receipt.reservation = refOf(claim); receipt.state = "succeeded"; receipt.finishedAt = now(); receipt.result = { closed: true };
        return this.mutationResult(next, receipt);
      }
      const item = claim.acquiredItem;
      const provider = action === "hardware.access.close" ? undefined : this.provider(item);
      if (action === "hardware.access.invoke") {
        const operation = provider!.descriptor.operations.find(operation => operation.id === input.operationId);
        requireHardware(operation, "INVALID_INPUT", "This provider does not advertise the requested operation.");
        validateSchema(operation.inputSchema, input.input);
        if (!managedJob || claim.state === "active") requireHardware(this.access.get(claim.reservationId)?.connection && claim.accessState === "open", "INVALID_PHASE", "Explicitly open this reservation's managed connection before invoking an operation.");
      }
      if (action === "hardware.access.open") {
        const inventory = await this.inspectInventory(next), endpoint = inventory.endpoints.get(item.id)!;
        requireHardware(endpoint.inspection.ready && !inventory.conflictingGroups.has(item.physicalResourceId), "STATUS_NOT_READY", "The selected endpoint is not ready or has conflicting aliases.");
        const keys = inventory.groupKeys.get(item.physicalResourceId)!;
        if (canonical(keys) !== canonical(claim.resourceKeys)) {
          this.recover(claim, "Endpoint identity changed after acquisition. Inspect and release or reconcile this reservation.");
          admitted.record.receipt.state = "unknown"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.error = { code: "OUTCOME_UNKNOWN", message: claim.recoveryReason! };
          return this.mutationResult(next, admitted.record.receipt);
        }
      }
      const receipt = admitted.record.receipt; receipt.reservation = refOf(claim); claim.activeOperationIds.push(receipt.runId); claim.revision++;
      if (managedJob) {
        requireHardware(!claim.recovery?.authorizedWaitingRunIds, "INVALID_PHASE", "This recovery can continue only the exact work named in the operator acknowledgement.");
        requireHardware(claim.acquiredItem.typeId === "hardware.ssh", "INVALID_INPUT", "Durable jobs require the managed SSH provider.");
        requireHardware(next.receipts.filter(record => record.job && !record.job.settled && record.receipt.reservation && sameRef(record.receipt.reservation, claim)).length < 32, "CAPACITY_EXCEEDED", "A reservation can retain at most 32 waiting managed jobs.");
        const values = hardwareInput(() => hardwareRecord(input.input));
        const policy = hardwareInput(() => parseHardwareJobPolicy(values.recovery));
        admitted.record.job = { identity: { id: receipt.runId, binding: `${claim.reservationId}:${claim.generation}` }, input: clone(values) as JsonObject,
          stage: policy.preparation ? "check" : "original", resume: "original", dispatched: false, settled: false };
        if (!claim.recovery || claim.recovery.phase === "continued") { this.waitForRecovery(next, claim, receipt.runId, "The declared managed job is waiting for authenticated dispatch."); claim.recovery!.nextCheckAt = now(); }
        return this.mutationResult(next, receipt);
      }
      if (action === "hardware.access.open" && claim.accessState !== "open") claim.accessState = "opening";
      if (action === "hardware.access.close") claim.accessState = "closing";
      dispatch = { runId: receipt.runId, ref: refOf(claim), hardwareId: item.id };
      return this.mutationResult(next, receipt);
    }, internal);
    if (cancelRef) this.cancelTasks(cancelRef);
    if (dispatch) { const work = dispatch; this.launch(work.hardwareId, work.runId, work.ref, async signal => {
      if (action !== "hardware.access.close") await this.assertOwnerActive(owner);
      const claim = this.currentClaim(work.ref, action === "hardware.access.close" ? ["preparing", "active", "releasing", "recovery_required"] : ["active"]);
      signal.throwIfAborted();
      const provider = action === "hardware.access.close" ? undefined : this.provider(claim.acquiredItem);
      let outcome: ProviderOutcome<JsonObject>;
      if (action === "hardware.access.open") {
        let access = this.access.get(claim.reservationId);
        if (access?.generation === claim.generation && access.connection) outcome = { state: "completed", value: json({ connectionId: claim.reservationId, operations: provider!.descriptor.operations }) };
        else {
          access = { generation: claim.generation, cleanup: [] }; this.access.set(claim.reservationId, access);
          const opened = await bounded(signal, this.connectionDeadline(claim), childSignal => provider!.connect(provider!.parseConfig(claim.acquiredItem.config), this.accessContext(claim, childSignal, access!)));
          if (opened.state === "completed") {
            const validConnection = opened.value && typeof opened.value.invoke === "function" && typeof opened.value.close === "function";
            if (validConnection) access.connection = opened.value;
            outcome = validConnection && access.cleanup.length ? { state: "completed", value: json({ connectionId: claim.reservationId, operations: provider!.descriptor.operations }) } : { state: "unknown", error: { code: "INVALID_PROVIDER_OUTPUT", message: "Connection setup did not provide a valid connection and register cleanup before dispatch." } };
          }
          else outcome = opened;
        }
      } else if (action === "hardware.access.close") {
        const closed = await this.closeAccess(work.ref, signal);
        outcome = closed.state === "completed" ? { state: "completed", value: { closed: true } } : closed;
      } else {
        const access = this.access.get(claim.reservationId);
        requireHardware(access?.generation === claim.generation && access.connection, "INVALID_PHASE", "The managed connection is no longer open.");
        const values = hardwareInput(() => hardwareRecord(input.input));
        const timeoutMs = hardwareInput(() => hardwareInteger(values.timeoutMs ?? (typeof values.durationMs === "number" ? values.durationMs + 1000 : 60_000), "Operation deadline", 1, 3_600_000));
        outcome = await bounded(signal, timeoutMs, childSignal => access.connection!.invoke(String(input.operationId), values as JsonObject, childSignal), 2500);
        if (outcome.state === "completed") { const operation = provider!.descriptor.operations.find(operation => operation.id === input.operationId)!; try { validateSchema(operation.outputSchema, outcome.value); } catch { outcome = { state: "unknown", error: { code: "INVALID_PROVIDER_OUTPUT", message: "The provider returned invalid output after dispatch." } }; } }
      }
      await this.finish(work.runId, work.ref, outcome, (next, held) => {
        if (!held) return;
        if (outcome.state === "completed") held.lastContactAt = now();
        if (action === "hardware.access.open") {
          held.accessState = outcome.state === "completed" ? "open" : outcome.state === "unknown" ? "unknown" : "closed";
        }
        if (action === "hardware.access.invoke" && outcome.state === "unknown" && held.acquiredItem.typeId === "hardware.ssh") {
          this.waitForRecovery(next, held, work.runId, outcome.error.message);
          this.recoveryPhase(next, held, "decision", "The original operation has unknown effects and no durable job evidence. Inspect its effects before manual recovery.", { code: "UNSAFE_LEGACY_EFFECTS", runId: work.runId });
        }
        if (action === "hardware.access.close") { held.accessState = outcome.state === "completed" ? "closed" : "unknown"; if (outcome.state !== "completed") this.recover(held, "Managed access cleanup is incomplete.", "cleanup"); }
      });
    }); }
    return result;
  }

  private async registerSshKey(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "SSH key registration belongs to the user.");
    fields(input, ["requestId", "reservationId", "generation", "timeoutMs", "credentialRefId"]);
    const timeoutMs = hardwareInput(() => hardwareInteger(input.timeoutMs, "Registration deadline", 1, 3_600_000));
    const credentialRefId = input.credentialRefId === undefined ? undefined : hardwareInput(() => hardwareId(input.credentialRefId, "SSH credential reference"));
    requireHardware(!credentialRefId || credentialRefId.startsWith("ssh-registration-") || credentialRefId.startsWith("ssh-password-"), "INVALID_INPUT", "Choose a private SSH password reference.");
    let dispatch: { runId: string; ref: ReservationRef; hardwareId: string } | undefined;
    const result = await this.change(async next => {
      const admitted = this.admit(next, "hardware.ssh.registerKey", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const claim = this.requireClaim(next, input, owner), provider = this.provider(claim.acquiredItem);
      requireHardware(claim.state === "active" && claim.accessState === "closed" && !this.access.get(claim.reservationId)?.connection, "INVALID_PHASE", "Register the SSH key before opening managed access on an active reservation.");
      requireHardware(provider.descriptor.id === "hardware.ssh" && typeof provider.registerKey === "function", "INVALID_INPUT", "This hardware provider does not support SSH key registration.");
      const inventory = await this.inspectInventory(next), endpoint = inventory.endpoints.get(claim.hardwareId)!;
      requireHardware(endpoint.inspection.ready && !inventory.conflictingGroups.has(claim.acquiredItem.physicalResourceId), "STATUS_NOT_READY", "The selected endpoint is not ready or has conflicting aliases.");
      if (canonical(inventory.groupKeys.get(claim.acquiredItem.physicalResourceId)) !== canonical(claim.resourceKeys)) {
        this.recover(claim, "Endpoint identity changed after acquisition. Inspect and release or reconcile this reservation.");
        admitted.record.receipt.reservation = refOf(claim); admitted.record.receipt.state = "unknown"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.error = { code: "OUTCOME_UNKNOWN", message: claim.recoveryReason! };
        return this.mutationResult(next, admitted.record.receipt);
      }
      const receipt = admitted.record.receipt; receipt.reservation = refOf(claim); claim.activeOperationIds.push(receipt.runId); claim.revision++;
      dispatch = { runId: receipt.runId, ref: refOf(claim), hardwareId: claim.hardwareId };
      return this.mutationResult(next, receipt);
    });
    if (dispatch) {
      const work = dispatch;
      let providerWork: Promise<ProviderOutcome<JsonObject>> | undefined, cleanupConfirmed = false;
      this.launch(work.hardwareId, work.runId, work.ref, async signal => {
        let claim = this.currentClaim(work.ref, ["active"]);
        const provider = this.provider(claim.acquiredItem);
        const inventory = await this.inspectInventory(this.state), endpoint = inventory.endpoints.get(claim.hardwareId)!;
        signal.throwIfAborted(); claim = this.currentClaim(work.ref, ["active"]);
        if (!endpoint.inspection.ready || inventory.conflictingGroups.has(claim.acquiredItem.physicalResourceId) || canonical(inventory.groupKeys.get(claim.acquiredItem.physicalResourceId)) !== canonical(claim.resourceKeys)) {
          await this.finish(work.runId, work.ref, { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The SSH endpoint identity or readiness changed before registration dispatch." } }); return;
        }
        requireHardware(!this.access.get(claim.reservationId)?.connection && provider.descriptor.id === "hardware.ssh" && typeof provider.registerKey === "function", "INVALID_PHASE", "SSH registration requires closed managed access and the acquired SSH provider.");
        const access = this.access.get(claim.reservationId) ?? { generation: claim.generation, cleanup: [] };
        requireHardware(access.generation === claim.generation, "INVALID_PHASE", "A prior access generation still requires cleanup.");
        this.access.set(claim.reservationId, access);
        const priorClosers = access.cleanup.length;
        let outcome = await bounded(signal, timeoutMs, childSignal => {
          providerWork = Promise.resolve().then(() => provider.registerKey!(provider.parseConfig(claim.acquiredItem.config), { timeoutMs, ...(credentialRefId ? { credentialRefId } : {}) }, this.accessContext(claim, childSignal, access)));
          return providerWork;
        }, 2500);
        const noEffects = outcome.state === "failed" && outcome.effects === "none";
        if (noEffects && !access.cleanup.length) { this.access.delete(claim.reservationId); cleanupConfirmed = true; }
        else { const ownCleanup = access.cleanup.length > priorClosers; cleanupConfirmed = (await this.closeAccess(work.ref, new AbortController().signal)).state === "completed" && (noEffects || ownCleanup); }
        if (!cleanupConfirmed) outcome = { state: "unknown", error: { code: "CLEANUP_UNCONFIRMED", message: "SSH registration could not confirm that its managed processes ended." } };
        if (outcome.state === "completed") { try { validateHardwareJson(outcome.value); } catch { outcome = { state: "unknown", error: { code: "INVALID_PROVIDER_OUTPUT", message: "SSH registration returned invalid output after dispatch." } }; } }
        await this.finish(work.runId, work.ref, outcome, (_next, held) => { if (held) held.accessState = cleanupConfirmed ? "closed" : "unknown"; });
      });
      if (credentialRefId?.startsWith("ssh-registration-") && this.options.discardCredential) {
        void this.tasks.get(work.runId)!.promise.then(async () => {
          if (providerWork && !cleanupConfirmed) return;
          await providerWork?.catch(() => undefined);
          await this.options.discardCredential!(credentialRefId);
        }).catch(async () => {
          try { await this.change(next => this.addHistory(next, "credential_discard_failed", "A temporary SSH credential could not be removed from private storage.", owner), true); }
          catch { /* Local credential cleanup cannot replace the saved provider outcome. */ }
        });
      }
    }
    return result;
  }

  private accessContext(claim: HardwareReservationRecord, signal: AbortSignal, access: Access, recovering = false): HardwareAccessContext {
    return { reservation: publicClaim(claim), signal,
      authorizeDispatch: async dispatchSignal => {
        await this.assertOwnerActive(claim.owner);
        this.assertAdmission(); dispatchSignal.throwIfAborted();
        const current = this.currentClaim(refOf(claim), ["active", "recovery_required"]);
        requireHardware(current.lastOwnerObservation !== "confirmed_ended" && !this.hasNativeTabClosure(this.state, current) && (current.state === "active" || current.recovery && !["decision", "continued"].includes(current.recovery.phase)), "OWNER_CHANGED", "The exact execution no longer permits managed dispatch.");
        const item = this.requireItem(this.state, current.hardwareId);
        requireHardware(item.enabled && canonical(item.config) === canonical(current.acquiredItem.config), "ENDPOINT_CHANGED", "The node was disabled or its configuration changed before dispatch.");
      },
      resolveCredential: async id => { requireHardware(this.options.resolveCredential, "CREDENTIAL_UNAVAILABLE", "The configured hardware credential cannot be resolved."); const value = await this.options.resolveCredential(id);
        await this.assertOwnerActive(claim.owner);
        const current = this.currentClaim(refOf(claim), ["active", "recovery_required"]);
        requireHardware(current.lastOwnerObservation !== "confirmed_ended" && (!current.recovery || current.recovery.phase !== "decision"), "OWNER_CHANGED", "The managed credential belongs to a stopped or held execution.");
        signal.throwIfAborted(); return value; },
      recordEvent: async event => { await this.change(next => this.addHistory(next, event.kind, "Managed provider event.", claim.owner, claim), true); },
      registerCleanup: close => { this.currentClaim(refOf(claim), recovering ? ["recovery_required"] : ["active"]); signal.throwIfAborted(); access.cleanup.push(close); } };
  }

  beginShutdown(): void {
    this.stopping = true;
    if (this.scheduler) clearInterval(this.scheduler);
  }

  async nativeTabClosed(tabIdValue: string): Promise<void> {
    if (!this.ready) return;
    const tabId = hardwareInput(() => hardwareId(tabIdValue, "Closed tab ID"));
    const reason = "The native tab was closed. Its lease was revoked and managed cleanup was requested.";
    let dispatch: Array<{ work: RevokedCleanup; owner: HardwareOwner }>;
    try {
      dispatch = await this.change(next => {
        const work: Array<{ work: RevokedCleanup; owner: HardwareOwner }> = [];
        for (const claim of next.reservations) {
          if (claim.owner.kind !== "agent" || claim.owner.tabId !== tabId || claim.owner.ownerPluginId || this.hasNativeTabClosure(next, claim)) continue;
          this.addHistory(next, "native_tab_closed", reason, claim.owner, claim);
          if (claim.lastOwnerObservation !== "confirmed_ended") claim.lastOwnerObservation = "unknown";
          claim.lastOwnerObservedAt = now();
          if (next.receipts.some(record => record.receipt.state === "running" && record.finalCleanupTarget?.kind === "reservation" && sameRef(record.finalCleanupTarget, claim))) continue;
          const priorRef = refOf(claim), priorReleaseRunId = claim.acquiredItem.hooks.onRelease ? claim.releaseRunId : undefined;
          const hook = claim.acquiredItem.hooks.onRelease;
          const admitted = this.admit(next, "hardware.release", { requestId: `native-tab-closed-${randomUUID()}`, ...priorRef }, claim.owner);
          this.retireRevokedJobs(next, priorRef);
          claim.generation = next.nextGeneration++; claim.revision++; claim.state = "releasing"; claim.updatedAt = now();
          if (claim.recovery) { delete claim.recovery.blockedRunId; delete claim.recovery.waitingRunIds; delete claim.recovery.authorizedWaitingRunIds; }
          delete claim.recoveryReason; delete claim.recoveryCause;
          claim.activeOperationIds.push(admitted.record.receipt.runId);
          claim.releaseRunId = admitted.record.receipt.runId;
          admitted.record.receipt.reservation = refOf(claim);
          work.push({ owner: claim.owner, work: { runId: admitted.record.receipt.runId, hardwareId: claim.hardwareId, priorRef, currentRef: refOf(claim), generation: claim.generation, priorUncertainty: false, priorOperationIds: [], hook, priorReleaseRunId } });
        }
        return work;
      }, true);
    } catch (error) {
      if (!(error instanceof HardwareError) || error.code !== "CAPACITY_EXCEEDED") throw error;
      for (const claim of this.ownerClaims()) if (claim.owner.kind === "agent" && claim.owner.tabId === tabId && !claim.owner.ownerPluginId)
        await this.requireOperatorCleanupAtCapacity(refOf(claim), claim.owner);
      return;
    }
    for (const { work, owner } of dispatch) this.startRevokedCleanup(work, owner, { kind: "native_tab_closed", reason });
  }

  private hasNativeTabClosure(state: HardwareStoredState, claim: ReservationRef): boolean {
    return state.history.some(event => event.kind === "native_tab_closed" && event.reservationId === claim.reservationId);
  }

  async ownerUnknown(candidate: HardwareOwner, reason = "The exact execution owner cannot be confirmed."): Promise<void> {
    if (!this.ready) return;
    const owner = hardwareInput(() => parseHardwareOwner(candidate));
    const refs = await this.change(next => {
      const held = next.reservations.filter(claim => sameOwner(claim.owner, owner) && claim.lastOwnerObservation !== "confirmed_ended" && !this.hasNativeTabClosure(next, claim));
      for (const claim of held) {
        claim.lastOwnerObservation = "unknown"; claim.lastOwnerObservedAt = now();
        this.recover(claim, reason, claim.recoveryCause ?? "owner");
        this.addHistory(next, "owner_unknown", reason, owner, claim);
      }
      return held.map(refOf);
    }, true);
    for (const ref of refs) this.cancelTasks(ref);
  }

  async ownerEnded(candidate: HardwareOwner): Promise<void> {
    if (!this.ready) return;
    const owner = hardwareInput(() => parseHardwareOwner(candidate));
    const refs = await this.change(next => {
      const held = next.reservations.filter(claim => sameOwner(claim.owner, owner));
      for (const claim of held) {
        claim.lastOwnerObservation = "confirmed_ended"; claim.lastOwnerObservedAt = now(); claim.revision++;
        if (claim.state === "recovery_required" && claim.recoveryCause === "owner") { claim.state = "active"; delete claim.recoveryReason; delete claim.recoveryCause; }
        this.addHistory(next, "owner_ended", "The exact execution owner has ended and its producer has quiesced.", owner, claim);
      }
      return held.map(claim => ({ ref: refOf(claim), state: claim.state, accessState: claim.accessState }));
    }, true);
    for (const { ref, state, accessState } of refs) {
      if (["preparing", "active", "releasing"].includes(state)) {
        try { await this.release({ requestId: `owner-ended-${randomUUID()}`, ...ref }, owner, true); }
        catch (error) {
          if (error instanceof HardwareError && error.code === "CAPACITY_EXCEEDED") { await this.requireOperatorCleanupAtCapacity(ref, owner); continue; }
          if (!(error instanceof HardwareError) || !["RECOVERY_REQUIRED", "STALE_RESERVATION"].includes(error.code)) throw error;
          await this.closeEndedOwner(ref, owner);
        }
      }
      else if (accessState !== "closed") await this.closeEndedOwner(ref, owner);
      else this.cancelTasks(ref);
    }
  }
  private async closeEndedOwner(ref: ReservationRef, owner: HardwareOwner): Promise<void> {
    this.cancelTasks(ref);
    const held = this.state.reservations.find(claim => sameRef(claim, ref));
    if (!held || held.accessState === "closed" || !this.access.has(ref.reservationId)) return;
    try { await this.accessAction("hardware.access.close", { requestId: `owner-ended-close-${randomUUID()}`, ...ref }, owner, true); }
    catch (error) {
      if (error instanceof HardwareError && error.code === "CAPACITY_EXCEEDED") await this.requireOperatorCleanupAtCapacity(ref, owner);
      else if (!(error instanceof HardwareError) || error.code !== "STALE_RESERVATION") throw error;
    }
  }
  private async requireOperatorCleanupAtCapacity(ref: ReservationRef, owner: HardwareOwner): Promise<void> {
    await this.change(next => {
      const held = next.reservations.find(claim => sameRef(claim, ref));
      if (!held) return;
      const reason = "Automatic cleanup reached Hardware capacity. The resource remains held. Inspect its activity and use an acknowledged operator override.";
      this.recover(held, reason, "cleanup");
      this.addHistory(next, "cleanup_capacity", reason, owner, held);
    }, true);
    this.cancelTasks(ref);
  }

  dispose(): Promise<void> { return this.disposal ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    this.beginShutdown();
    if (!this.ready) { await this.initialization?.catch(() => undefined); if (!this.ready) { await this.store.dispose(); return; } }
    try {
      for (const task of this.tasks.values()) task.controller.abort(new Error("Hardware service is shutting down."));
      await Promise.allSettled([...this.tasks.values()].map(task => task.promise));
      for (const [reservationId, access] of this.access) {
        const outcome = await this.closeAccess({ reservationId, generation: access.generation }, new AbortController().signal);
        if (this.unavailableReason) continue;
        await this.change(next => {
          const claim = next.reservations.find(claim => claim.reservationId === reservationId && claim.generation === access.generation);
          if (!claim) return;
          claim.accessState = outcome.state === "completed" ? "closed" : "unknown"; claim.revision++;
          if (outcome.state !== "completed") this.recover(claim, "Shutdown could not confirm managed access cleanup.", "cleanup");
        }, true).catch(error => { if (!this.unavailableReason) throw error; });
      }
      await this.tail;
    } finally {
      this.ready = false;
      await this.store.dispose();
      this.listeners.clear();
    }
  }

  private assertAdmission(internal = false): void {
    requireHardware(this.ready && (internal || !this.stopping) && !this.unavailableReason, "STORE_UNAVAILABLE", this.unavailableReason ?? (this.stopping ? "Hardware is shutting down." : "Hardware has not finished loading."), this.storageRecovery ? { ...this.storageRecovery } : undefined);
    try { this.store.assertHeld(); } catch (error) { this.suspendAdmission(error, "writer_assert"); throw error; }
  }
  private async assertOwnerActive(owner: HardwareOwner): Promise<void> {
    const observation = await this.observeOwner(owner);
    requireHardware(observation === "active", "OWNER_CHANGED", "The exact execution owner is no longer confirmed active.");
  }
  private async observeOwner(owner: HardwareOwner): Promise<"active" | "confirmed_ended" | "unknown"> {
    if (owner.kind === "user") return "active";
    try { return await this.options.ownerState?.(owner) ?? "unknown"; }
    catch { return "unknown"; }
  }

  private async change<T>(update: (next: HardwareStoredState) => T | Promise<T>, internal = false, afterSave?: () => void | Promise<void>): Promise<T> {
    const mutation = this.tail.then(async () => {
      if (!internal) this.assertAdmission();
      else { requireHardware(this.ready && !this.unavailableReason, "STORE_UNAVAILABLE", this.unavailableReason ?? "Hardware store is closed."); this.store.assertHeld(); }
      const next = clone(this.state);
      const result = await update(next);
      if (this.replayedRequests.has(next)) return clone(result);
      next.revision++;
      this.pruneDetails(next);
      this.capacity.assertMutation(this.state, next);
      try { await this.store.write(next); }
      catch (error) {
        this.suspendAdmission(error);
        throw error;
      }
      this.state = next;
      await afterSave?.();
      if (this.connectionChecks.size) { const ids = new Set(next.items.map(item => item.id)); for (const id of this.connectionChecks.keys()) if (!ids.has(id)) this.connectionChecks.delete(id); }
      this.notifyChange();
      return clone(result);
    });
    this.tail = mutation.catch(() => undefined);
    return mutation;
  }
  private notifyChange(): void { for (const listener of this.listeners) { try { listener(); } catch { /* Observers cannot undo the durable authority. */ } } }

  private admit(next: HardwareStoredState, action: string, input: Record<string, unknown>, owner: HardwareOwner): { record: StoredHardwareReceipt; existing: boolean } {
    const requestId = hardwareInput(() => hardwareId(input.requestId, "Request ID"));
    hardwareInput(() => validateHardwareJson(input));
    const digest = createHash("sha256").update(canonical({ action, input })).digest("hex");
    const existing = next.receipts.find(record => sameOwner(record.owner, owner) && record.receipt.requestId === requestId);
    if (existing) { requireHardware(existing.action === action && existing.digest === digest, "REQUEST_ID_REUSED", "This owner already used that request ID with a different action or payload."); this.replayedRequests.add(next); return { record: existing, existing: true }; }
    this.capacity.assertNewRequest(next, action);
    const record: StoredHardwareReceipt = { owner: clone(owner), action, digest, receipt: { requestId, runId: `run-${randomUUID()}`, state: "running", startedAt: now() } };
    next.receipts.push(record);
    return { record, existing: false };
  }

  private mutationResult(next: HardwareStoredState, receipt: OperationReceipt): HardwareMutationResult {
    const claim = receipt.reservation && next.reservations.find(claim => sameRef(claim, receipt.reservation!));
    return { receipt, ...(claim ? { reservation: publicClaim(claim) } : {}) };
  }

  private requireRevision(actual: number, expected: unknown): void {
    const revision = hardwareInput(() => hardwareInteger(expected, "Expected revision"));
    requireHardware(actual === revision, "REVISION_CONFLICT", "The record changed. Read the current revision before editing.", { expected: revision, actual });
  }
  private requireItem(next: HardwareStoredState, id: string): HardwareItem {
    const item = next.items.find(item => item.id === id);
    requireHardware(item, "NOT_FOUND", "The hardware item no longer exists.");
    return item;
  }
  private requireClaim(next: HardwareStoredState, input: Record<string, unknown>, owner: HardwareOwner): HardwareReservationRecord {
    const id = hardwareInput(() => hardwareId(input.reservationId, "Reservation ID"));
    const generation = hardwareInput(() => hardwareInteger(input.generation, "Reservation generation"));
    const claim = next.reservations.find(claim => claim.reservationId === id);
    requireHardware(claim && claim.generation === generation, "STALE_RESERVATION", "This reservation generation is no longer current.");
    requireHardware(sameOwner(claim.owner, owner), "OWNER_CHANGED", "Only the exact owner of this execution can use its reservation.");
    return claim;
  }
  private currentClaim(ref: ReservationRef, phases: HardwareReservation["state"][]): HardwareReservationRecord {
    this.store.assertHeld();
    const claim = this.state.reservations.find(claim => sameRef(claim, ref));
    requireHardware(claim, "STALE_RESERVATION", "The admitted reservation generation has been revoked.");
    requireHardware(phases.includes(claim.state), "INVALID_PHASE", "The reservation phase no longer permits this operation.");
    return clone(claim);
  }
  private requireNoHold(next: HardwareStoredState, keys: string[]): void {
    const conflicts = (held: { resourceKeys: string[] }) => held.resourceKeys.some(key => keys.includes(key));
    const check = next.checkHolds.find(conflicts);
    requireHardware(!check, check?.state === "checking" ? "CHECK_IN_PROGRESS" : "RECOVERY_REQUIRED", check?.state === "checking" ? "A system check holds this physical resource." : "A prior system check requires operator reconciliation.");
    requireHardware(!next.reservations.some(conflicts), "RESERVATION_CONFLICT", "Another live reservation holds this physical resource.");
  }
  private recover(claim: HardwareReservationRecord, reason: string, cause: HardwareReservationRecord["recoveryCause"] = "effects"): void {
    claim.state = "recovery_required"; claim.revision++; claim.updatedAt = now(); claim.recoveryReason = reason;
    if (claim.recovery && ["owner", "cleanup", "hook"].includes(cause ?? "")) {
      claim.recovery.phase = "decision"; claim.recovery.reason = reason; claim.recovery.updatedAt = now(); delete claim.recovery.nextCheckAt;
      claim.recovery.evidence = { code: cause === "owner" ? "OWNER_CHANGED" : cause === "cleanup" ? "CLEANUP_UNCONFIRMED" : "HOOK_UNRESOLVED" };
    }
    if (claim.recoveryCause !== "effects" && claim.recoveryCause !== "cleanup" && claim.recoveryCause !== "hook" && claim.recoveryCause !== "restart") claim.recoveryCause = cause;
  }
  private provider(item: HardwareItem): HardwareTypeProvider<unknown> {
    let provider: HardwareTypeProvider<unknown>;
    try { provider = this.options.registry.get(item.typeId); }
    catch { throw new HardwareError("PROVIDER_UNAVAILABLE", "The hardware type provider is not installed or enabled."); }
    requireHardware(provider.descriptor.configVersion === item.configVersion, "CONFIG_VERSION_UNSUPPORTED", "The provider does not support this saved configuration version.");
    validateSchema(provider.descriptor.configSchema, item.config);
    hardwareInput(() => provider.parseConfig(item.config));
    return provider;
  }
  private validateItemReferences(next: HardwareStoredState, item: HardwareItem): void {
    requireHardware(next.groups.some(group => group.id === item.physicalResourceId), "INVALID_INPUT", "Choose an existing physical resource group.");
    requireHardware(item.tagIds.every(id => next.tags.some(tag => tag.id === id)), "INVALID_INPUT", "Every item tag must exist.");
    for (const binding of item.statuses) {
      const definition = next.statusDefinitions.find(definition => definition.id === binding.definitionId);
      requireHardware(definition, "INVALID_INPUT", "Every bound status definition must exist.");
      if (binding.source === "manual") hardwareInput(() => validateHardwareStatusValue(binding.value, definition));
      if (binding.requiredForReserve) hardwareInput(() => validateHardwareStatusValue(binding.requiredForReserve!.equals, definition));
    }
  }
  private uniqueLabel<T extends { id: string }>(records: T[], value: string, ignore: string | undefined, read: (record: T) => string): void {
    requireHardware(!records.some(record => record.id !== ignore && read(record).normalize("NFKC").toLocaleLowerCase() === value.normalize("NFKC").toLocaleLowerCase()), "DUPLICATE_LABEL", "A catalog record already uses this label.");
  }
  private manualObservations(next: HardwareStoredState, item: HardwareItem): void {
    const previous = next.observations[item.id] ?? [];
    next.observations[item.id] = item.statuses.flatMap(binding => {
      if (binding.source === "manual") {
        const existing = previous.find(observation => observation.definitionId === binding.definitionId && observation.bindingRevision === binding.revision && observation.state === "known" && observation.value === binding.value);
        return [existing ?? { definitionId: binding.definitionId, bindingRevision: binding.revision, state: "known" as const, value: binding.value, observedAt: now() }];
      }
      return previous.filter(observation => observation.definitionId === binding.definitionId && observation.bindingRevision === binding.revision);
    });
  }
  private async validateItemScripts(item: HardwareItem): Promise<void> {
    const scripts = [...item.statuses.flatMap(binding => binding.source === "command" ? [binding.script] : []), ...Object.values(item.hooks)];
    for (const script of scripts) await this.scripts.validateWorkingDirectory(script.cwd);
  }
  private addHistory(next: HardwareStoredState, kind: string, detail: string, owner?: HardwareOwner, claim?: HardwareReservationRecord, hardwareIdValue?: string, runId?: string): void {
    next.history.push({ id: `event-${randomUUID()}`, at: now(), kind, detail, ...(owner ? { owner: clone(owner) } : {}), ...(claim ? { reservationId: claim.reservationId } : {}), ...(claim || hardwareIdValue ? { hardwareId: claim?.hardwareId ?? hardwareIdValue } : {}), ...(runId ? { runId } : {}) });
  }

  private pruneDetails(next: HardwareStoredState): void {
    const cutoff = Date.now() - this.retention.completedMaxAgeMs;
    const completed = next.receipts.filter(record => ["succeeded", "failed"].includes(record.receipt.state) || record.receipt.reconciliation).sort((a, b) => Date.parse(a.receipt.finishedAt!) - Date.parse(b.receipt.finishedAt!));
    const retained = new Set(completed.slice(-this.retention.completedMaxEntries));
    let bytes = 0;
    for (const record of [...completed].reverse()) {
      const { receipt } = record;
      if (receipt.outputPruned || receipt.result === undefined && receipt.reconciliation?.result === undefined) continue;
      const size = Buffer.byteLength(JSON.stringify([receipt.result, receipt.reconciliation?.result]));
      const reason = Date.parse(receipt.finishedAt!) < cutoff ? "age" : !retained.has(record) ? "count" : bytes + size > this.retention.outputMaxBytes ? "budget" : undefined;
      if (reason) { delete receipt.result; if (receipt.reconciliation) delete receipt.reconciliation.result; receipt.outputPruned = { at: now(), reason }; }
      else bytes += size;
    }
    const unresolvedRuns = new Set(next.receipts.filter(record => ["running", "unknown"].includes(record.receipt.state)).map(record => record.receipt.runId));
    const held = new Set(next.reservations.map(claim => claim.reservationId));
    const protectedHistory = (event: HardwareStoredState["history"][number]) => Boolean(event.reservationId && held.has(event.reservationId) || event.runId && unresolvedRuns.has(event.runId));
    const detailed = next.history.filter(event => !protectedHistory(event) && Date.parse(event.at) >= cutoff).slice(-this.retention.completedMaxEntries);
    const keep = new Set(detailed);
    next.history = next.history.filter(event => keep.has(event) || protectedHistory(event));
  }

  private async inspectInventory(state: HardwareStoredState): Promise<Inventory> {
    const endpoints = new Map<string, Endpoint>();
    const groupKeys = new Map(state.groups.map(group => [group.id, [`physical:${group.id}`]]));
    for (const item of state.items) {
      let endpoint: Endpoint;
      try {
        const provider = this.provider(item), config = provider.parseConfig(item.config);
        const inspection = await provider.inspectEndpoint(config);
        requireHardware(Array.isArray(inspection.resourceKeys) && inspection.resourceKeys.length <= 64 && inspection.resourceKeys.every(key => typeof key === "string" && key.length > 0 && key.length <= 4096) && typeof inspection.ready === "boolean" && Array.isArray(inspection.blockers) && inspection.blockers.every(blocker => typeof blocker === "string" && blocker.length <= 4096), "INVALID_PROVIDER_OUTPUT", "Endpoint inspection returned an invalid readiness or identity.");
        const keys = [...new Set(inspection.resourceKeys)].sort();
        state.endpointKeys[item.id] = keys;
        endpoint = { provider, config, inspection: { ...inspection, resourceKeys: keys } };
      } catch (error) {
        endpoint = { inspection: { resourceKeys: state.endpointKeys[item.id] ?? [], ready: false, blockers: [error instanceof HardwareError && error.code === "PROVIDER_UNAVAILABLE" ? "Provider unavailable" : "Endpoint inspection unavailable"] } };
      }
      endpoints.set(item.id, endpoint);
      const keys = groupKeys.get(item.physicalResourceId)!;
      keys.push(...endpoint.inspection.resourceKeys);
    }
    for (const [group, keys] of groupKeys) groupKeys.set(group, [...new Set(keys)].sort());
    const keyGroups = new Map<string, Set<string>>();
    for (const [group, keys] of groupKeys) for (const key of keys) { const groups = keyGroups.get(key) ?? new Set<string>(); groups.add(group); keyGroups.set(key, groups); }
    const conflictingGroups = new Set<string>();
    for (const groups of keyGroups.values()) if (groups.size > 1) for (const group of groups) conflictingGroups.add(group);
    return { endpoints, groupKeys, conflictingGroups };
  }

  private summary(state: HardwareStoredState, item: HardwareItem, inventory: Inventory): HardwareSummary {
    const keys = inventory.groupKeys.get(item.physicalResourceId)!;
    const reservation = state.reservations.find(claim => claim.resourceKeys.some(key => keys.includes(key)));
    const checkHold = state.checkHolds.find(hold => hold.resourceKeys.some(key => keys.includes(key)));
    const observations = state.observations[item.id] ?? [];
    const blockers: string[] = [];
    if (!item.enabled) blockers.push("Item disabled");
    blockers.push(...inventory.endpoints.get(item.id)!.inspection.blockers);
    if (!inventory.endpoints.get(item.id)!.inspection.ready && !blockers.length) blockers.push("Endpoint not ready");
    if (inventory.conflictingGroups.has(item.physicalResourceId)) blockers.push("Endpoint aliases conflict across physical groups");
    for (const binding of item.statuses) if (binding.requiredForReserve) {
      const observation = observations.find(observation => observation.definitionId === binding.definitionId && observation.bindingRevision === binding.revision);
      if (!observation || observation.state !== "known") blockers.push(`Required status ${binding.definitionId} is unknown or failed`);
      else if (binding.source === "command" && (!observation.expiresAt || Date.parse(observation.expiresAt) <= Date.now())) blockers.push(`Required status ${binding.definitionId} is stale`);
      else if (observation.value !== binding.requiredForReserve.equals) blockers.push(`Required status ${binding.definitionId} does not equal the configured value`);
    }
    if (reservation) blockers.push(`Physical resource held: ${reservation.state}`);
    if (checkHold) blockers.push(`Physical resource held: ${checkHold.state}`);
    const connectionCheck = this.connectionChecks.get(item.id);
    return { item, observations, reservation: reservation ? publicClaim(reservation) : null, availability: reservation || checkHold ? "held" : blockers.length ? "ineligible" : "available", blockers, ...(checkHold ? { checkHold } : {}), ...(connectionCheck?.itemRevision === item.revision ? { connectionCheck: clone(connectionCheck) } : {}) };
  }

  private async list(action: string, input: Record<string, unknown>, owner: HardwareOwner): Promise<unknown> {
    const state = clone(this.state);
    let records: unknown[], key: string;
    if (action === "hardware.items.list") {
      this.validateFilter(state, input);
      const filter = input as HardwareFilter, inventory = await this.inspectInventory(state);
      records = state.items.map(item => this.summary(state, item, inventory)).filter(summary => this.matches(summary, filter, owner));
      records.sort((a, b) => orderName((a as HardwareSummary).item, (b as HardwareSummary).item));
      key = "items";
    } else if (action === "hardware.reservations.list") {
      fields(input, ["state", "ownedByMe", "cursor", "limit"]);
      requireHardware(input.state === undefined || ["preparing", "active", "releasing", "recovery_required", "checking"].includes(String(input.state)), "INVALID_FILTER", "Unknown reservation state filter.");
      requireHardware(input.ownedByMe === undefined || typeof input.ownedByMe === "boolean", "INVALID_FILTER", "ownedByMe must be boolean.");
      const reservations = state.reservations.filter(claim => (!input.state || claim.state === input.state) && (!input.ownedByMe || sameOwner(claim.owner, owner))).map(publicClaim);
      const checks = input.ownedByMe ? [] : state.checkHolds.filter(hold => !input.state || hold.state === input.state);
      const page = this.page([...reservations, ...checks], input, state.revision, `${action}:${ownerKey(owner)}`);
      return { reservations: page.values.filter(value => !("kind" in value)), checkHolds: page.values.filter(value => "kind" in value), nextCursor: page.nextCursor, revision: state.revision };
    } else {
      fields(input, ["cursor", "limit"]);
      if (action === "hardware.tags.list") { key = "tags"; records = state.tags.map(tag => ({ ...tag, usageCount: state.items.filter(item => item.tagIds.includes(tag.id)).length })); records.sort((a, b) => orderName({ id: (a as { id: string }).id, name: (a as { label: string }).label }, { id: (b as { id: string }).id, name: (b as { label: string }).label })); }
      else if (action === "hardware.groups.list") { key = "groups"; records = [...state.groups].sort(orderName); }
      else if (action === "hardware.statuses.list") { key = "statuses"; records = [...state.statusDefinitions].sort((a, b) => orderName({ ...a, name: a.label }, { ...b, name: b.label })); }
      else if (action === "hardware.types.list") { key = "types"; records = this.options.registry.values().map(provider => provider.descriptor).sort((a, b) => orderName({ ...a, name: a.displayName }, { ...b, name: b.displayName })); }
      else throw new HardwareError("INVALID_INPUT", "Unknown hardware list action.");
    }
    const page = this.page(records, input, state.revision, `${action}:${ownerKey(owner)}`);
    return { [key]: page.values, nextCursor: page.nextCursor, revision: state.revision };
  }
  private page<T>(records: T[], input: Record<string, unknown>, revision: number, scope: string): { values: T[]; nextCursor: string | null } {
    const limit = hardwareInput(() => hardwareInteger(input.limit ?? 50, "Page limit", 1, 200));
    const { cursor, ...filter } = input;
    const digest = createHash("sha256").update(canonical({ scope, filter: { ...filter, limit } })).digest("hex");
    let offset = 0;
    if (cursor !== undefined) {
      const text = hardwareInput(() => hardwareText(cursor, "Page cursor", 2048));
      let parsed: Record<string, unknown>;
      try { parsed = hardwareRecord(JSON.parse(Buffer.from(text, "base64url").toString())); } catch { throw new HardwareError("INVALID_FILTER", "Invalid page cursor."); }
      requireHardware(parsed.revision === revision, "CURSOR_STALE", "Hardware changed since this page cursor. Start an explicit fresh query.");
      requireHardware(parsed.digest === digest && Number.isSafeInteger(parsed.offset) && Number(parsed.offset) >= 0 && Number(parsed.offset) <= records.length, "INVALID_FILTER", "Page cursor does not match this filter.");
      offset = Number(parsed.offset);
    }
    const end = Math.min(offset + limit, records.length);
    return { values: records.slice(offset, end), nextCursor: end < records.length ? Buffer.from(JSON.stringify({ revision, digest, offset: end })).toString("base64url") : null };
  }
  private validateFilter(state: HardwareStoredState, input: Record<string, unknown>): void {
    fields(input, ["text", "typeIds", "tags", "statuses", "availability", "ownedByMe", "enabled", "limit", "cursor"], "INVALID_FILTER");
    requireHardware(input.text === undefined || typeof input.text === "string" && input.text.length <= 4096, "INVALID_FILTER", "Text filter must be bounded text.");
    const ids = (value: unknown, exists: (id: string) => boolean) => requireHardware(value === undefined || Array.isArray(value) && value.length <= 256 && value.every(id => typeof id === "string" && exists(id)), "INVALID_FILTER", "A hardware filter contains unknown IDs.");
    ids(input.typeIds, id => this.options.registry.values().some(provider => provider.descriptor.id === id));
    if (input.tags !== undefined) { const tags = hardwareInput(() => hardwareRecord(input.tags)); fields(tags, ["all", "any", "none"], "INVALID_FILTER"); for (const value of Object.values(tags)) ids(value, id => state.tags.some(tag => tag.id === id)); }
    if (input.statuses !== undefined) {
      requireHardware(Array.isArray(input.statuses) && input.statuses.length <= 128, "INVALID_FILTER", "Status filters must be a bounded list.");
      for (const value of input.statuses) {
        const status = hardwareInput(() => hardwareRecord(value)); fields(status, ["definitionId", "equals", "requireFresh"], "INVALID_FILTER");
        const definition = state.statusDefinitions.find(definition => definition.id === status.definitionId);
        requireHardware(definition && typeof status.requireFresh === "boolean", "INVALID_FILTER", "Status filter requires an existing definition and freshness choice.");
        try { validateHardwareStatusValue(status.equals, definition); } catch { throw new HardwareError("INVALID_FILTER", "Status filter value must match the definition's exact value type."); }
      }
    }
    requireHardware(input.availability === undefined || ["available", "held", "ineligible"].includes(String(input.availability)), "INVALID_FILTER", "Unknown availability filter.");
    for (const field of ["enabled", "ownedByMe"]) requireHardware(input[field] === undefined || typeof input[field] === "boolean", "INVALID_FILTER", `${field} must be boolean.`);
  }
  private matches(summary: HardwareSummary, filter: HardwareFilter, owner: HardwareOwner): boolean {
    const item = summary.item;
    if (filter.text && !`${item.name}\n${item.description}\n${item.notes}`.toLocaleLowerCase().includes(filter.text.toLocaleLowerCase())) return false;
    if (filter.typeIds?.length && !filter.typeIds.includes(item.typeId)) return false;
    if (filter.tags?.all?.some(id => !item.tagIds.includes(id)) || filter.tags?.any?.length && !filter.tags.any.some(id => item.tagIds.includes(id)) || filter.tags?.none?.some(id => item.tagIds.includes(id))) return false;
    if (filter.enabled !== undefined && item.enabled !== filter.enabled || filter.availability && summary.availability !== filter.availability || filter.ownedByMe && (!summary.reservation || !sameOwner(summary.reservation.owner, owner))) return false;
    return !filter.statuses?.some(status => {
      const binding = item.statuses.find(binding => binding.definitionId === status.definitionId);
      const observation = summary.observations.find(observation => observation.definitionId === status.definitionId && observation.bindingRevision === binding?.revision);
      return !observation || observation.state !== "known" || observation.value !== status.equals || status.requireFresh && binding?.source === "command" && (!observation.expiresAt || Date.parse(observation.expiresAt) <= Date.now());
    });
  }

  private cancelTasks(ref: ReservationRef): void {
    for (const task of this.tasks.values()) if (task.ref && sameRef(task.ref, ref)) task.controller.abort(new Error("The reservation no longer permits this operation."));
  }
  private retireRevokedJobs(next: HardwareStoredState, ref: ReservationRef): void {
    const retired = new Set<string>();
    for (const record of next.receipts) {
      const { receipt, job } = record;
      if (!job || !receipt.reservation || !sameRef(receipt.reservation, ref)) continue;
      if (receipt.state === "running") {
        const noDispatch = !job.dispatched && !job.environment && !job.machineId && job.resume === "original";
        receipt.state = noDispatch ? "failed" : "unknown"; receipt.finishedAt = now();
        receipt.error = noDispatch
          ? { code: "CANCELLED", message: "The queued managed job was cancelled before dispatch when its reservation generation was revoked." }
          : { code: "OUTCOME_UNKNOWN", message: "The reservation generation was revoked before the managed job outcome was confirmed. Its prior effects remain uncertain and it will not be resumed." };
      }
      delete record.job;
      retired.add(receipt.runId);
    }
    const claim = next.reservations.find(claim => sameRef(claim, ref));
    if (claim) claim.activeOperationIds = claim.activeOperationIds.filter(runId => !retired.has(runId));
  }
  private launch(hardwareIdValue: string, runId: string, ref: ReservationRef | undefined, run: (signal: AbortSignal) => Promise<void>, onFailure?: (outcome: Exclude<ProviderOutcome<never>, { state: "completed" }>) => Promise<void>): void {
    const controller = new AbortController();
    const claim = ref && this.state.reservations.find(claim => sameRef(claim, ref));
    const group = claim?.acquiredItem.physicalResourceId ?? this.state.items.find(item => item.id === hardwareIdValue)?.physicalResourceId ?? hardwareIdValue;
    const previous = this.lanes.get(group) ?? Promise.resolve();
    let started = false;
    const promise = previous.catch(() => undefined).then(async () => {
      controller.signal.throwIfAborted(); this.assertAdmission(true);
      started = true;
      await run(controller.signal);
    }).catch(async error => {
      const knownNoDispatch = !started || error instanceof HardwareError && ["INVALID_PHASE", "STALE_RESERVATION", "OWNER_CHANGED", "INVALID_INPUT", "CREDENTIAL_UNAVAILABLE", "PROVIDER_UNAVAILABLE", ...(onFailure ? ["REVISION_CONFLICT"] : [])].includes(error.code);
      const outcome: Exclude<ProviderOutcome<never>, { state: "completed" }> = knownNoDispatch ? { state: "failed", effects: "none", error: { code: error instanceof HardwareError ? error.code : "CANCELLED", message: "The operation was cancelled or rejected before dispatch." } } : { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The admitted operation ended without a confirmed result. Inspect this held resource." } };
      try { if (onFailure) { await onFailure(outcome); return; } await this.finish(runId, ref, outcome, (next, held) => {
        if (held?.state === "preparing") this.recover(held, "Preparation did not produce a confirmed successful outcome.", "hook");
        const check = next.checkHolds.find(check => check.runId === runId);
        if (check) { if (knownNoDispatch) next.checkHolds = next.checkHolds.filter(hold => hold !== check); else { check.state = "recovery_required"; check.revision++; check.recoveryReason = "The checking process has an uncertain outcome."; } }
      }); } catch { /* A failed durable writer closes admission and startup reconciles the saved receipt. */ }
    }).finally(() => { this.tasks.delete(runId); if (this.lanes.get(group) === promise) this.lanes.delete(group); });
    this.tasks.set(runId, { ref, hardwareId: hardwareIdValue, controller, promise });
    this.lanes.set(group, promise);
  }

  private async finish(runId: string, ref: ReservationRef | undefined, completion: ProviderOutcome<JsonObject> | ((next: HardwareStoredState) => ProviderOutcome<JsonObject>), update?: (next: HardwareStoredState, claim: HardwareReservationRecord | undefined, receipt: OperationReceipt) => void): Promise<void> {
    await this.change(next => {
      const records = next.receipts.filter(record => record.receipt.runId === runId && record.receipt.state === "running");
      if (!records.length) return;
      const outcome = typeof completion === "function" ? completion(next) : completion;
      const claim = ref ? next.reservations.find(claim => sameRef(claim, ref)) : undefined;
      for (const record of records) {
        const receipt = record.receipt;
        receipt.state = outcome.state === "completed" ? "succeeded" : outcome.state; receipt.finishedAt = now();
        if (outcome.state === "completed") receipt.result = clone(outcome.value);
        else {
          receipt.error = clone(outcome.error);
          if (outcome.diagnostics !== undefined) receipt.result = { diagnostics: clone(outcome.diagnostics) };
        }
      }
      if (claim) {
        claim.activeOperationIds = claim.activeOperationIds.filter(id => id !== runId); claim.revision++; claim.updatedAt = now();
        if (outcome.state === "unknown") this.recover(claim, outcome.error.message, "effects");
        if (claim.acquiredItem.typeId === "hardware.ssh" && records[0].action === "hardware.access.open" && outcome.state !== "completed" && this.connectionRecoveryNeeded(outcome)) {
          this.waitForRecovery(next, claim, runId, outcome.error.message);
          if (!this.transientConnectionFailure(outcome.error.code)) this.recoveryPhase(next, claim, "decision", outcome.error.message);
        }
      } else if (ref) for (const held of next.reservations) if (held.reservationId === ref.reservationId && held.activeOperationIds.includes(runId)) { held.activeOperationIds = held.activeOperationIds.filter(id => id !== runId); held.revision++; }
      update?.(next, claim, records[0].receipt);
      for (const record of records.slice(1)) { const requestId = record.receipt.requestId; record.receipt = { ...clone(records[0].receipt), requestId }; }
      this.addHistory(next, `operation_${outcome.state}`, outcome.state === "completed" ? "Hardware operation completed." : outcome.error.message, records[0].owner, claim, this.tasks.get(runId)?.hardwareId, runId);
    }, true);
  }

  private async runScript(script: BashScript, claim: HardwareReservationRecord, purpose: string, signal: AbortSignal) {
    return this.scripts.run(script, { purpose, hardwareId: claim.hardwareId, physicalResourceId: claim.acquiredItem.physicalResourceId, reservationId: claim.reservationId, generation: claim.generation, owner: json(claim.owner), connection: clone(claim.acquiredItem.config) }, signal);
  }
  private async closeAccess(ref: ReservationRef, signal: AbortSignal): Promise<ProviderOutcome<null>> {
    const access = this.access.get(ref.reservationId);
    const claim = this.state.reservations.find(claim => claim.reservationId === ref.reservationId);
    if (!access || access.generation !== ref.generation && (!claim || !sameRef(claim, ref))) {
      return !claim || claim.accessState === "closed" ? { state: "completed", value: null } : { state: "unknown", error: { code: "CLEANUP_UNCONFIRMED", message: "No live managed handle can confirm that the previous connection ended." } };
    }
    const closers = access.connection ? [access.connection.close.bind(access.connection)] : access.cleanup;
    if (!closers.length) return { state: "unknown", error: { code: "CLEANUP_UNCONFIRMED", message: "The provider did not register managed cleanup before connection dispatch." } };
    for (const close of closers) {
      const outcome = await bounded(signal, 10_000, close);
      if (outcome.state !== "completed") return outcome;
    }
    this.access.delete(ref.reservationId);
    return { state: "completed", value: null };
  }

  private connectionDeadline(claim: HardwareReservationRecord): number {
    const configured = claim.acquiredItem.config.connectTimeoutMs;
    return claim.acquiredItem.typeId === "hardware.ssh" && typeof configured === "number" ? Math.min(125_000, configured + 5000) : 10_000;
  }

  private transientConnectionFailure(code: string): boolean {
    return ["SSH_CONNECTION_FAILED", "SSH_CONNECT_UNKNOWN", "SSH_NOT_STARTED", "OUTCOME_UNKNOWN", "SSH_JOB_RUNNING"].includes(code);
  }

  private connectionRecoveryNeeded(outcome: ProviderOutcome<unknown>): boolean {
    return outcome.state === "unknown" || outcome.state === "failed" && ["SSH_CONNECTION_FAILED", "SSH_HOST_KEY_REJECTED", "SSH_AUTHENTICATION_FAILED", "SSH_HOST_KEY_CHANGED", "CREDENTIAL_NOT_FOUND", "CREDENTIAL_UNAVAILABLE"].includes(outcome.error.code);
  }

  private waitForRecovery(next: HardwareStoredState, claim: HardwareReservationRecord, runId: string, reason: string): void {
    claim.state = "recovery_required"; claim.revision++; claim.updatedAt = now(); claim.recoveryReason = reason;
    if (claim.recovery && claim.recovery.phase !== "continued") return;
    claim.recovery = { phase: "waiting", originalRunId: runId, reason, attempts: 0, updatedAt: now(), nextCheckAt: new Date(Date.now() + 5000).toISOString(), ...(claim.lastContactAt ? { lastContactAt: claim.lastContactAt } : {}) };
    this.addHistory(next, "recovery_waiting", reason, claim.owner, claim, undefined, runId);
  }

  private recoveryPhase(next: HardwareStoredState, claim: HardwareReservationRecord, phase: HardwareRecovery["phase"], reason: string, evidence?: JsonObject): void {
    const recovery = claim.recovery!;
    const changed = recovery.phase !== phase;
    recovery.phase = phase; recovery.reason = reason; recovery.updatedAt = now();
    if (evidence) recovery.evidence = connectionDiagnostics(evidence);
    if (phase === "continued" || phase === "decision") delete recovery.nextCheckAt;
    if (phase === "continued") { delete recovery.authorizedWaitingRunIds; delete recovery.waitingRunIds; delete recovery.blockedRunId; }
    if (phase === "decision") {
      recovery.blockedRunId = typeof evidence?.runId === "string" ? evidence.runId : recovery.blockedRunId ?? recovery.originalRunId;
      recovery.waitingRunIds = next.receipts.filter(record => record.job && !record.job.settled && record.receipt.runId !== recovery.blockedRunId && record.receipt.reservation && sameRef(record.receipt.reservation, claim)).map(record => record.receipt.runId);
    }
    if (changed) { claim.revision++; claim.updatedAt = now(); }
    // Repeated offline probes replace one diagnostic. They do not grow history or receipts.
    if (["reconciling", "continued", "decision"].includes(phase) && !next.history.some(event => event.kind === `recovery_${phase}` && event.runId === recovery.originalRunId))
      this.addHistory(next, `recovery_${phase}`, reason, claim.owner, claim, undefined, recovery.originalRunId);
  }

  private async retryRecovery(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Recovery decisions belong to the user.");
    fields(input, ["requestId", "reservationId", "generation", "expectedHoldRevision", "originalRunId"]);
    return this.change(next => {
      const admitted = this.admit(next, "hardware.recovery.retry", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const claim = next.reservations.find(claim => claim.reservationId === input.reservationId && claim.generation === input.generation);
      requireHardware(claim?.state === "recovery_required" && claim.recovery?.phase === "decision" && claim.recovery.originalRunId === input.originalRunId, "STALE_RESERVATION", "The exact recovery decision changed. Read its current scope.");
      this.requireRevision(claim.revision, input.expectedHoldRevision);
      requireHardware(claim.recovery.evidence?.code !== "PREPARATION_FAILED", "INVALID_PHASE", "A failed preparation requires its explicit new-attempt approval, not read-only reconciliation.");
      if (claim.recovery.evidence?.code === "JOB_EXIT_FAILED") claim.recovery.authorizedWaitingRunIds ??= clone(claim.recovery.waitingRunIds ?? []);
      this.recoveryPhase(next, claim, "waiting", "The operator reviewed this exact recovery. Continue only its declared scope; unknown effects remain protected.");
      // A scoped retry can recheck preparation on the current boot. It cannot replay a dispatched stage.
      if (claim.recovery!.evidence?.code === "SSH_JOB_ENVIRONMENT_CHANGED") {
        const job = next.receipts.find(record => record.receipt.runId === claim.recovery!.blockedRunId)?.job;
        if (job && !job.dispatched) { if (parseHardwareJobPolicy(job.input.recovery).preparation) job.stage = "check"; delete job.environment; }
      }
      claim.recovery!.nextCheckAt = now(); claim.recovery!.attempts = 0;
      admitted.record.receipt.reservation = refOf(claim); admitted.record.receipt.state = "succeeded"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.result = { reconciliationRequested: true };
      return this.mutationResult(next, admitted.record.receipt);
    });
  }

  private async retryPreparation(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Only the operator can authorize a new preparation attempt.");
    fields(input, ["requestId", "reservationId", "generation", "expectedHoldRevision", "originalRunId", "blockedRunId"]);
    return this.change(async next => {
      const admitted = this.admit(next, "hardware.recovery.retryPreparation", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const claim = next.reservations.find(held => held.reservationId === input.reservationId && held.generation === input.generation);
      requireHardware(claim?.state === "recovery_required" && claim.recovery?.phase === "decision" && claim.recovery.originalRunId === input.originalRunId && claim.recovery.blockedRunId === input.blockedRunId && claim.recovery.evidence?.code === "PREPARATION_FAILED", "STALE_RESERVATION", "The exact failed preparation decision changed.");
      this.requireRevision(claim.revision, input.expectedHoldRevision);
      const blocked = next.receipts.find(record => record.receipt.runId === input.blockedRunId && record.receipt.reservation && sameRef(record.receipt.reservation, claim));
      requireHardware(blocked?.job?.dispatched && ["prepare", "verify"].includes(blocked.job.stage) && (blocked.job.preparationAttempt ?? 0) < 8, "INVALID_PHASE", "Only a verified failed preparation can receive a new bounded attempt. Inspect or abandon this held job otherwise.");
      requireHardware(![...this.tasks.values()].some(task => task.ref && sameRef(task.ref, claim)), "OPERATION_IN_PROGRESS", "Wait for the managed check to settle before approving new preparation.");
      await this.assertOwnerActive(claim.owner);
      requireHardware(claim.lastOwnerObservation !== "confirmed_ended" && !["owner", "hook", "cleanup"].includes(claim.recoveryCause ?? ""), "OWNER_CHANGED", "This preparation approval cannot restore an ended owner or settle other effects.");
      claim.recovery.authorizedWaitingRunIds ??= [blocked.receipt.runId, ...(claim.recovery.waitingRunIds ?? [])];
      const job = blocked.job;
      job.preparationAttempt = (job.preparationAttempt ?? 0) + 1;
      job.stage = "check"; job.dispatched = false; delete job.environment;
      this.addHistory(next, "preparation_retry_approved", "The operator approved a distinct attempt of the same declared preparation. Prior stage effects and its original receipt remain retained.", owner, claim, undefined, blocked.receipt.runId);
      this.recoveryPhase(next, claim, "waiting", "The operator authorized one new attempt of the declared preparation. The workload remains gated by verification.");
      delete claim.recovery.blockedRunId;
      claim.recovery.nextCheckAt = now(); claim.recovery.attempts = 0;
      admitted.record.receipt.reservation = refOf(claim); admitted.record.receipt.state = "succeeded"; admitted.record.receipt.finishedAt = now(); admitted.record.receipt.result = { preparationAttempt: job.preparationAttempt, blockedRunId: blocked.receipt.runId };
      return this.mutationResult(next, admitted.record.receipt);
    });
  }

  private async acknowledgeRecovery(input: Record<string, unknown>, owner: HardwareOwner): Promise<HardwareMutationResult> {
    requireHardware(owner.kind === "user", "FORBIDDEN", "Only the operator can acknowledge an exact unknown operation.");
    fields(input, ["requestId", "reservationId", "generation", "expectedHoldRevision", "originalRunId", "blockedRunId", "waitingRunIds", "acceptUnresolvedEffects", "reason"]);
    requireHardware(input.acceptUnresolvedEffects === true && Array.isArray(input.waitingRunIds) && input.waitingRunIds.length <= 32, "INVALID_INPUT", "Explicitly acknowledge the original effects and name the exact queued work.");
    const reason = hardwareInput(() => hardwareText(input.reason, "Acknowledgement reason", 2000));
    let dispatch: { runId: string; ref: ReservationRef; hardwareId: string; owner: HardwareOwner } | undefined;
    const result = await this.change(async next => {
      const admitted = this.admit(next, "hardware.recovery.acknowledge", input, owner);
      if (admitted.existing) return this.mutationResult(next, admitted.record.receipt);
      const claim = next.reservations.find(claim => claim.reservationId === input.reservationId && claim.generation === input.generation);
      requireHardware(claim?.state === "recovery_required" && claim.recovery?.phase === "decision" && claim.recovery.originalRunId === input.originalRunId && claim.recovery.blockedRunId === input.blockedRunId, "STALE_RESERVATION", "The exact recovery decision changed.");
      this.requireRevision(claim.revision, input.expectedHoldRevision);
      requireHardware(["UNSAFE_LEGACY_EFFECTS", "UNPROVED_EFFECTS", "UNSAFE_RESTART"].includes(String(claim.recovery.evidence?.code)) && !["owner", "hook", "cleanup"].includes(claim.recoveryCause ?? ""), "UNPROVED_EFFECTS", "This decision cannot acknowledge ownership, hooks or unresolved local cleanup.");
      const blocked = next.receipts.find(record => record.receipt.runId === input.blockedRunId && record.receipt.reservation && sameRef(record.receipt.reservation, claim));
      requireHardware(blocked?.receipt.state === "unknown" && !blocked.receipt.reconciliation && !blocked.receipt.resolution, "STALE_RESERVATION", "The named unknown operation is no longer the current blocker.");
      const waiting = next.receipts.filter(record => record.job && !record.job.settled && record !== blocked && record.receipt.reservation && sameRef(record.receipt.reservation, claim)).map(record => record.receipt.runId);
      requireHardware(canonical(waiting) === canonical(input.waitingRunIds) && canonical(waiting) === canonical(claim.recovery.waitingRunIds), "REVISION_CONFLICT", "The already-declared queued work changed. Review its exact operation IDs.");
      requireHardware(![...this.tasks.values()].some(task => task.ref && sameRef(task.ref, claim)), "OPERATION_IN_PROGRESS", "Wait for the current managed check to settle before acknowledging its effects.");
      await this.assertOwnerActive(claim.owner);
      requireHardware(claim.lastOwnerObservation !== "confirmed_ended", "OWNER_CHANGED", "The original owner ended. This decision cannot restore it.");
      admitted.record.receipt.reservation = refOf(claim); claim.activeOperationIds.push(admitted.record.receipt.runId); claim.revision++;
      dispatch = { runId: admitted.record.receipt.runId, ref: refOf(claim), hardwareId: claim.hardwareId, owner: clone(claim.owner) };
      return this.mutationResult(next, admitted.record.receipt);
    });
    if (dispatch) {
      const work = dispatch;
      this.launch(work.hardwareId, work.runId, work.ref, async signal => {
        await this.assertOwnerActive(work.owner); signal.throwIfAborted();
        this.currentClaim(work.ref, ["recovery_required"]);
        const closed = await this.closeAccess(work.ref, signal);
        if (closed.state !== "completed") { await this.finish(work.runId, work.ref, closed, (_next, held) => { if (held) this.recover(held, "Acknowledgement could not confirm local cleanup. Keep the reservation held.", "cleanup"); }); return; }
        await this.assertOwnerActive(work.owner); signal.throwIfAborted();
        await this.finish(work.runId, work.ref, { state: "completed", value: { acknowledgedRunId: String(input.blockedRunId), waitingRunIds: input.waitingRunIds as string[] } }, (next, held) => {
          requireHardware(held?.state === "recovery_required" && held.recovery?.phase === "decision" && held.recovery.blockedRunId === input.blockedRunId && held.lastOwnerObservation !== "confirmed_ended", "OWNER_CHANGED", "The acknowledgement target changed before continuation.");
          const original = next.receipts.find(record => record.receipt.runId === input.blockedRunId)!;
          original.receipt.resolution = { kind: "user_acknowledged", at: now(), requestId: String(input.requestId), reason };
          delete original.job;
          held.accessState = "closed";
          held.recovery!.authorizedWaitingRunIds = clone(input.waitingRunIds as string[]);
          this.recoveryPhase(next, held, "waiting", "The operator acknowledged the named operation's possible effects. Reconnect for only the already-declared waiting work; the original result remains unknown.");
          held.recovery!.nextCheckAt = now();
          this.addHistory(next, "recovery_acknowledged", reason, owner, held, undefined, String(input.blockedRunId));
        });
      });
    }
    return result;
  }

  private async scheduleRecovery(): Promise<void> {
    for (const candidate of this.state.reservations) {
      if (this.recoveryRuns.size >= 2) break;
      const recovery = candidate.recovery;
      if (candidate.state !== "recovery_required" || !recovery || ["decision", "continued"].includes(recovery.phase) || recovery.nextCheckAt && Date.parse(recovery.nextCheckAt) > Date.now()) continue;
      if ([...this.tasks.values()].some(task => task.ref && sameRef(task.ref, candidate))) continue;
      const ref = refOf(candidate), key = `${ref.reservationId}:${ref.generation}`;
      if (this.recoveryRuns.has(key)) continue;
      this.recoveryRuns.add(key);
      const runId = `recovery-${candidate.reservationId}-${candidate.generation}`;
      this.launch(candidate.hardwareId, runId, ref, async signal => {
        try { await this.checkRecovery(ref, signal); }
        catch (error) {
          await this.saveRecoveryFailure(ref, error instanceof HardwareError ? error.code : "RECOVERY_CHECK_FAILED", error instanceof HardwareError ? error.message : "Recovery stopped without verified evidence. Inspect the original operation before continuing.", error instanceof HardwareError && typeof error.details?.runId === "string" ? { runId: error.details.runId } : undefined);
        }
        finally { this.recoveryRuns.delete(key); }
      }, async outcome => {
        this.recoveryRuns.delete(key);
        await this.saveRecoveryFailure(ref, outcome.error.code, outcome.error.message, outcome.diagnostics);
      });
    }
  }

  private async recoveryOwner(ref: ReservationRef, signal: AbortSignal): Promise<HardwareReservationRecord> {
    let claim = this.currentClaim(ref, ["recovery_required"]);
    requireHardware(claim.recovery && !["decision", "continued"].includes(claim.recovery.phase) && claim.lastOwnerObservation !== "confirmed_ended" && !this.hasNativeTabClosure(this.state, claim), "OWNER_CHANGED", "This execution stopped or its recovery was cancelled. Keep its effects held.");
    await this.assertOwnerActive(claim.owner);
    this.assertAdmission(); signal.throwIfAborted();
    claim = this.currentClaim(ref, ["recovery_required"]);
    requireHardware(claim.recovery && !["decision", "continued"].includes(claim.recovery.phase) && claim.lastOwnerObservation !== "confirmed_ended" && !this.hasNativeTabClosure(this.state, claim), "OWNER_CHANGED", "The recovery owner changed before dispatch.");
    const item = this.requireItem(this.state, claim.hardwareId);
    requireHardware(item.enabled && canonical(item.config) === canonical(claim.acquiredItem.config), "ENDPOINT_CHANGED", "The node was disabled or its configuration changed. Keep its waiting work held.");
    return claim;
  }

  private async assertRecoveryEndpoint(state: HardwareStoredState, claim: HardwareReservationRecord): Promise<void> {
    const item = this.requireItem(state, claim.hardwareId), inventory = await this.inspectInventory(state), endpoint = inventory.endpoints.get(item.id)!;
    requireHardware(item.enabled && canonical(item.config) === canonical(claim.acquiredItem.config), "ENDPOINT_CHANGED", "The node was disabled or its configuration changed. Keep its waiting work held.");
    requireHardware(endpoint.inspection.ready, "ENDPOINT_UNAVAILABLE", endpoint.inspection.blockers.join("; ") || "Repair local Hardware readiness before recovery.");
    requireHardware(!inventory.conflictingGroups.has(item.physicalResourceId) && canonical(inventory.groupKeys.get(item.physicalResourceId)) === canonical(claim.resourceKeys), "ENDPOINT_CONFLICT", "The acquired endpoint or its physical aliases changed. Keep the reservation held.");
  }

  /** Save dispatch intent and start the effect before the next public mutation can commit. */
  private async recoveryEffect<T>(ref: ReservationRef, signal: AbortSignal, start: () => Promise<ProviderOutcome<T>>, prepare?: (next: HardwareStoredState, claim: HardwareReservationRecord) => void): Promise<ProviderOutcome<T>> {
    let effect: Promise<ProviderOutcome<T>> | undefined;
    await this.change(async next => {
      const claim = next.reservations.find(held => sameRef(held, ref));
      requireHardware(claim?.state === "recovery_required" && claim.recovery && !["decision", "continued"].includes(claim.recovery.phase) && claim.lastOwnerObservation !== "confirmed_ended" && !this.hasNativeTabClosure(next, claim), "OWNER_CHANGED", "Recovery stopped before dispatch.");
      await this.assertOwnerActive(claim.owner);
      await this.assertRecoveryEndpoint(next, claim);
      signal.throwIfAborted();
      prepare?.(next, claim);
    }, false, async () => {
      try { await this.recoveryOwner(ref, signal); }
      catch (error) {
        effect = Promise.resolve({ state: "failed", effects: "none", error: error instanceof HardwareError
          ? { code: error.code, message: error.message }
          : { code: "CANCELLED", message: "Managed dispatch was cancelled before the provider started." } });
        return;
      }
      effect = start();
    });
    return effect!;
  }

  private async saveRecoveryFailure(ref: ReservationRef, code: string, reason: string, diagnostics?: JsonObject): Promise<void> {
    if (this.stopping || this.unavailableReason) return;
    await this.change(next => {
      const claim = next.reservations.find(claim => sameRef(claim, ref));
      if (!claim?.recovery || claim.state !== "recovery_required" || ["decision", "continued"].includes(claim.recovery.phase)) return;
      const retry = this.transientConnectionFailure(code) && claim.lastOwnerObservation !== "confirmed_ended";
      this.recoveryPhase(next, claim, retry ? "waiting" : "decision", reason, diagnostics ? { code, ...diagnostics } : { code });
      if (retry) {
        claim.recovery.attempts = Math.min(1_000_000, claim.recovery.attempts + 1);
        claim.recovery.nextCheckAt = new Date(Date.parse(claim.recovery.updatedAt) + Math.min(300_000, 5000 * 2 ** Math.min(claim.recovery.attempts - 1, 6))).toISOString();
      }
    });
  }

  private async checkRecovery(ref: ReservationRef, signal: AbortSignal): Promise<void> {
    let claim = await this.recoveryOwner(ref, signal);
    const inventory = await this.inspectInventory(this.state);
    claim = await this.recoveryOwner(ref, signal);
    const item = this.requireItem(this.state, claim.hardwareId), endpoint = inventory.endpoints.get(item.id)!;
    requireHardware(item.enabled && canonical(item.config) === canonical(claim.acquiredItem.config), "ENDPOINT_CHANGED", "The node was disabled or its configuration changed. Review this exact reservation.");
    requireHardware(endpoint.inspection.ready, "ENDPOINT_UNAVAILABLE", endpoint.inspection.blockers.join("; ") || "Repair local Hardware readiness before recovery.");
    requireHardware(!inventory.conflictingGroups.has(item.physicalResourceId) && canonical(inventory.groupKeys.get(item.physicalResourceId)) === canonical(claim.resourceKeys), "ENDPOINT_CONFLICT", "The acquired endpoint or its physical aliases changed. Review their ownership before recovery.");
    const records = this.state.receipts.filter(record => record.receipt.reservation && sameRef(record.receipt.reservation, ref));
    const unsafe = records.find(record => record.receipt.state === "unknown" && !record.receipt.reconciliation && !record.receipt.resolution && !record.job && record.action !== "hardware.access.open");
    requireHardware(!unsafe && !["cleanup", "hook", "owner"].includes(claim.recoveryCause ?? ""), "UNPROVED_EFFECTS", "A legacy operation, cleanup, hook or owner has unresolved effects. Inspect its original receipt; reconnecting cannot acknowledge those effects.", unsafe ? { runId: unsafe.receipt.runId } : undefined);
    await this.change(next => {
      const held = this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner);
      requireHardware(held.recovery && !["decision", "continued"].includes(held.recovery.phase), "OWNER_CHANGED", "Recovery was stopped.");
      this.recoveryPhase(next, held, "checking", held.recovery.reason);
    });
    let access = this.access.get(ref.reservationId);
    if (!access?.connection || claim.accessState !== "open") {
      if (access) {
        const closed = await this.closeAccess(ref, signal);
        if (closed.state !== "completed") { await this.saveRecoveryFailure(ref, "CLEANUP_UNCONFIRMED", "The old managed provider still requires cleanup. Keep its hold."); return; }
      }
      claim = await this.recoveryOwner(ref, signal);
      const provider = this.provider(claim.acquiredItem);
      let connectStarted = false;
      const opened = await this.recoveryEffect(ref, signal, () => {
        connectStarted = true;
        access = { generation: ref.generation, cleanup: [] }; this.access.set(ref.reservationId, access);
        return bounded(signal, this.connectionDeadline(claim), child => provider.connect(provider.parseConfig(claim.acquiredItem.config), this.accessContext(claim, child, access!, true)), 2500);
      });
      if (opened.state !== "completed") {
        const closed = connectStarted ? await this.closeAccess(ref, new AbortController().signal) : { state: "completed" as const, value: null };
        if (closed.state === "completed" && !this.stopping && !this.unavailableReason) await this.change(next => {
          const held = next.reservations.find(held => sameRef(held, ref));
          if (held) held.accessState = "closed";
        });
        await this.saveRecoveryFailure(ref, closed.state === "completed" ? opened.error.code : "CLEANUP_UNCONFIRMED", closed.state === "completed" ? opened.error.message : "Recovery could not confirm provider cleanup.", opened.diagnostics);
        return;
      }
      requireHardware(access && opened.value && typeof opened.value.invoke === "function" && typeof opened.value.close === "function" && access.cleanup.length > 0, "INVALID_PROVIDER_OUTPUT", "Recovery requires a managed connection and registered cleanup.");
      access.connection = opened.value;
    }
    claim = await this.recoveryOwner(ref, signal);
    requireHardware(access.connection.inspectEnvironment, "ENVIRONMENT_UNSUPPORTED", "Automatic SSH recovery requires authenticated machine and boot identity checks.");
    const environment = await this.recoveryEffect(ref, signal, () => bounded(signal, this.connectionDeadline(claim), child => access!.connection!.inspectEnvironment!(child), 2500));
    if (environment.state !== "completed") {
      await this.saveRecoveryFailure(ref, environment.error.code, environment.error.message, environment.diagnostics); return;
    }
    requireHardware(isRecord(environment.value) && typeof environment.value.machineId === "string" && environment.value.machineId.length > 0 && environment.value.machineId.length <= 256 && typeof environment.value.bootId === "string" && environment.value.bootId.length > 0 && environment.value.bootId.length <= 256, "INVALID_PROVIDER_OUTPUT", "Authenticated environment evidence requires bounded machine and boot identities.");
    await this.recoveryOwner(ref, signal);
    await this.change(next => {
      const held = this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner);
      held.accessState = "open"; held.lastContactAt = now(); held.recovery!.lastContactAt = held.lastContactAt;
      this.recoveryPhase(next, held, "reconciling", "Authenticated access returned. Reconcile the original operation before continuing.", json(environment.value));
    });
    // One durable job stage per paced check keeps cancellation and host admission responsive.
    const jobRecord = this.state.receipts.find(record => record.receipt.reservation && sameRef(record.receipt.reservation, ref) && record.job && !record.job.settled);
    if (jobRecord) {
      requireHardware(!claim.recovery!.authorizedWaitingRunIds || claim.recovery!.authorizedWaitingRunIds.includes(jobRecord.receipt.runId), "OWNER_CHANGED", "This operation was not included in the exact acknowledgement scope.");
      requireHardware(typeof access.connection.reconcileJob === "function", "JOB_UNSUPPORTED", "The provider cannot reconcile this durable job.");
      const complete = await this.reconcileManagedJob(ref, jobRecord.receipt.runId, access.connection, signal, environment.value);
      if (!complete) return;
    }
    claim = await this.recoveryOwner(ref, signal);
    await this.change(async next => {
      const held = this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner);
      await this.assertOwnerActive(held.owner);
      await this.assertRecoveryEndpoint(next, held); signal.throwIfAborted();
      requireHardware(held.recovery && !["decision", "continued"].includes(held.recovery.phase) && held.lastOwnerObservation !== "confirmed_ended", "OWNER_CHANGED", "Recovery was stopped before continuation.");
      const unfinished = next.receipts.some(record => record.receipt.reservation && sameRef(record.receipt.reservation, ref) && record.job && !record.job.settled);
      if (unfinished) { held.recovery.nextCheckAt = new Date(Date.now() + 1000).toISOString(); return; }
      for (const record of next.receipts) if (record.receipt.reservation && sameRef(record.receipt.reservation, ref) && record.action === "hardware.access.open" && ["unknown", "failed"].includes(record.receipt.state))
        record.receipt.reconciliation = { at: now(), state: "completed", evidence: { accessRestored: true } };
      held.state = "active"; held.activeOperationIds = []; delete held.recoveryReason; delete held.recoveryCause;
      this.recoveryPhase(next, held, "continued", "Verified recovery completed. Managed access and declared waiting work continued under the original owner.");
    });
  }

  private jobStage(job: StoredHardwareJob): { identity: StoredHardwareJob["identity"]; input: JsonObject } {
    const policy = parseHardwareJobPolicy(job.input.recovery);
    const suffix = job.stage === "original" ? "" : job.stage === "restart" ? "-restart" : `${job.resume === "restart" ? "-restart" : ""}-${job.stage}${job.preparationAttempt ? `-attempt-${job.preparationAttempt}` : ""}`;
    const script = ["original", "restart"].includes(job.stage) ? job.input.script : policy.preparation![`${job.stage}Script` as "checkScript" | "prepareScript" | "verifyScript"];
    const preparation = !["original", "restart"].includes(job.stage);
    return { identity: { ...job.identity, id: job.identity.id + suffix + (preparation ? `-${job.environment!.bootId}` : ""), ...(job.environment ? { expectedMachineId: job.environment.machineId, expectedBootId: job.environment.bootId } : {}) }, input: { ...job.input, script } };
  }

  private async reconcileManagedJob(ref: ReservationRef, runId: string, connection: HardwareConnection, signal: AbortSignal, environment: { machineId: string; bootId: string }): Promise<boolean> {
    let claim = await this.recoveryOwner(ref, signal);
    const record = this.state.receipts.find(record => record.receipt.runId === runId)!;
    const job = clone(record.job!);
    if (!job.dispatched) {
      requireHardware(!(job.machineId ?? job.environment?.machineId) || (job.machineId ?? job.environment?.machineId) === environment.machineId, "ENDPOINT_CHANGED", "The authenticated machine identity changed. Keep the original job held.", { runId });
      requireHardware(!job.environment || canonical(job.environment) === canonical(environment), "SSH_JOB_ENVIRONMENT_CHANGED", "The node rebooted after preparation or before job dispatch. Inspect the declared preparation before retrying this exact recovery.", { runId });
      job.environment = clone(environment);
    }
    const stage = this.jobStage(job);
    let evidence: HardwareJobEvidence;
    if (!job.dispatched) {
      const outcome = await this.recoveryEffect(ref, signal, () => bounded(signal, Number(stage.input.timeoutMs), child => connection.invoke("ssh.job", stage.input, child, stage.identity), 2500), next => {
        const saved = next.receipts.find(record => record.receipt.runId === runId)!.job!;
        saved.dispatched = true; saved.environment = clone(job.environment);
      });
      if (outcome.state === "completed") {
        validateSchema(this.provider(claim.acquiredItem).descriptor.operations.find(op => op.id === "ssh.job")!.outputSchema, outcome.value);
        // Read the durable receipt even after a normal invocation. SSH exit alone is insufficient evidence.
      } else if (outcome.state === "failed") {
        if (outcome.effects === "none") await this.change(next => { this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner); next.receipts.find(record => record.receipt.runId === runId)!.job!.dispatched = false; });
        await this.finish(runId, ref, outcome);
        await this.saveRecoveryFailure(ref, outcome.error.code, outcome.error.message, { ...outcome.diagnostics, runId }); return false;
      } else {
        await this.finish(runId, ref, outcome);
        // The original unknown receipt stays intact. Its next check observes the same durable identity.
        await this.saveRecoveryFailure(ref, "SSH_JOB_RUNNING", outcome.error.message, { ...outcome.diagnostics, runId }); return false;
      }
    }
    claim = await this.recoveryOwner(ref, signal);
    const checked = await this.recoveryEffect(ref, signal, () => bounded(signal, this.connectionDeadline(claim), child => connection.reconcileJob!(stage.identity, stage.input, child), 2500));
    if (checked.state !== "completed") { await this.saveRecoveryFailure(ref, checked.error.code, checked.error.message, { ...checked.diagnostics, runId }); return false; }
    evidence = checked.value;
    requireHardware(["running", "completed", "interrupted", "unknown"].includes(evidence.state) && typeof evidence.machineId === "string" && typeof evidence.bootId === "string", "INVALID_PROVIDER_OUTPUT", "The provider returned invalid durable job evidence.");
    requireHardware(!job.machineId || job.machineId === evidence.machineId, "ENDPOINT_CHANGED", "The authenticated machine identity changed. Keep the original job held.", { runId });
    await this.recoveryOwner(ref, signal);
    if (evidence.state === "running") {
      await this.change(next => { const saved = next.receipts.find(record => record.receipt.runId === runId)!.job!; saved.machineId = evidence.machineId; });
      await this.saveRecoveryFailure(ref, "SSH_JOB_RUNNING", "The original managed job is still running. Reconnect to its retained status without launching another copy.", jobProgress(evidence, runId)); return false;
    }
    if (evidence.state === "unknown") { await this.saveRecoveryFailure(ref, "UNPROVED_EFFECTS", evidence.reason ?? "Durable job evidence is insufficient. Inspect the original operation.", jobProgress(evidence, runId)); return false; }
    const policy = parseHardwareJobPolicy(job.input.recovery);
    if (evidence.state === "interrupted" && (job.stage !== "original" || policy.interrupted !== "restart_once")) {
      await this.saveRecoveryFailure(ref, "UNSAFE_RESTART", "This interrupted operation has no remaining declared safe restart. Prior writes and external effects remain possible.", jobProgress(evidence, runId)); return false;
    }
    const result = evidence.result;
    if (evidence.state === "completed") {
      requireHardware(result && Number.isInteger(result.exitCode), "INVALID_PROVIDER_OUTPUT", "A completed job requires its verified result.");
      validateSchema(this.provider(claim.acquiredItem).descriptor.operations.find(op => op.id === "ssh.job")!.outputSchema, result);
      if (["prepare", "verify"].includes(job.stage) && result.exitCode !== 0) {
        await this.change(next => {
          const held = this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner), saved = next.receipts.find(record => record.receipt.runId === runId)!;
          requireHardware(held.recovery && !["decision", "continued"].includes(held.recovery.phase), "OWNER_CHANGED", "Recovery stopped before saving preparation failure.");
          if (saved.receipt.state === "running") {
            saved.receipt.state = "failed"; saved.receipt.finishedAt = now();
            saved.receipt.error = { code: "PREPARATION_FAILED", message: "The declared preparation or verification completed with a nonzero exit code. The workload did not start in this attempt." };
          }
          delete saved.receipt.outputPruned;
          saved.receipt.result = { ...saved.receipt.result, preparationFailure: { ...jobProgress(evidence, runId), stage: job.stage, preparationAttempt: job.preparationAttempt ?? 0 } };
          held.activeOperationIds = held.activeOperationIds.filter(id => id !== runId);
          this.recoveryPhase(next, held, "decision", "The declared preparation or verification failed. Review its result before authorizing a new preparation attempt.", { ...jobProgress(evidence, runId), code: "PREPARATION_FAILED", stage: job.stage, preparationAttempt: job.preparationAttempt ?? 0 });
        });
        return false;
      }
    }
    await this.change(next => {
      const held = this.requireClaim(next, ref as unknown as Record<string, unknown>, claim.owner), saved = next.receipts.find(record => record.receipt.runId === runId)!;
      requireHardware(held.recovery && !["decision", "continued"].includes(held.recovery.phase), "OWNER_CHANGED", "Recovery stopped before saving job evidence.");
      const work = saved.job!; work.machineId = evidence.machineId;
      held.recovery.evidence = jobProgress(evidence, runId);
      if (evidence.state === "interrupted") {
        work.resume = "restart"; work.stage = policy.preparation ? "check" : "restart"; work.dispatched = false;
        delete work.environment;
        this.addHistory(next, "job_restart_declared", "The original boot ended. The owner declared one safe restart; earlier external effects are not undone.", held.owner, held, undefined, runId);
      } else if (["original", "restart"].includes(work.stage)) {
        work.settled = true;
        delete saved.receipt.outputPruned;
        const { result: _output, ...proof } = evidence;
        if (saved.receipt.state === "running") {
          saved.receipt.state = "succeeded"; saved.receipt.result = clone(result!); saved.receipt.finishedAt = now();
          saved.receipt.reconciliation = { at: now(), state: "completed", evidence: clone(proof) };
        } else saved.receipt.reconciliation = { at: now(), state: "completed", evidence: clone(proof), result: clone(result!) };
        delete saved.job;
        held.activeOperationIds = held.activeOperationIds.filter(id => id !== runId);
      } else {
        work.stage = work.stage === "check" ? result!.exitCode === 0 ? work.resume : "prepare" : work.stage === "prepare" ? "verify" : work.resume;
        work.dispatched = false;
      }
      if (evidence.state === "completed" && ["original", "restart"].includes(job.stage) && result!.exitCode !== 0)
        this.recoveryPhase(next, held, "decision", "The managed job completed with a nonzero exit code. Review its verified result before continuing the named waiting work.", { ...jobProgress(evidence, runId), code: "JOB_EXIT_FAILED" });
      else held.recovery.nextCheckAt = new Date(Date.now() + 1000).toISOString();
    });
    if (evidence.state === "completed" && ["original", "restart"].includes(job.stage) && result!.exitCode !== 0) return false;
    return evidence.state === "completed" && ["original", "restart"].includes(job.stage);
  }

  private scheduling = false;
  private lastRetentionSweep = Date.now();
  private async checkScheduledStatuses(): Promise<void> {
    if (this.scheduling || this.stopping || !this.ready || this.unavailableReason) return;
    this.scheduling = true;
    try {
      if (Date.now() - this.lastRetentionSweep >= 60_000) {
        this.lastRetentionSweep = Date.now();
        const cutoff = Date.now() - this.retention.completedMaxAgeMs;
        const held = new Set(this.state.reservations.map(claim => claim.reservationId));
        const unresolved = new Set(this.state.receipts.filter(record => ["running", "unknown"].includes(record.receipt.state)).map(record => record.receipt.runId));
        const expired = this.state.receipts.some(({ receipt }) => (["succeeded", "failed"].includes(receipt.state) || receipt.reconciliation) && (receipt.result !== undefined || receipt.reconciliation?.result !== undefined) && Date.parse(receipt.finishedAt!) < cutoff) || this.state.history.some(event => Date.parse(event.at) < cutoff && !(event.reservationId && held.has(event.reservationId) || event.runId && unresolved.has(event.runId)));
        if (expired) await this.change(() => undefined);
      }
      await this.scheduleRecovery();
      if (!this.capacity.canSchedule(this.state)) return;
      const state = clone(this.state), inventory = await this.inspectInventory(state);
      const checks: ScheduledCheck[] = [];
      for (const item of state.items) {
        const keys = inventory.groupKeys.get(item.physicalResourceId)!;
        if (!item.enabled || !inventory.endpoints.get(item.id)?.inspection.ready || inventory.conflictingGroups.has(item.physicalResourceId) || [...state.reservations, ...state.checkHolds].some(hold => hold.resourceKeys.some(key => keys.includes(key)))) continue;
        const due = item.statuses.filter(binding => binding.source === "command" && binding.intervalMs !== null && (!state.observations[item.id]?.some(observation => observation.definitionId === binding.definitionId && observation.bindingRevision === binding.revision && Date.parse(observation.observedAt) + binding.intervalMs! > Date.now())));
        const interval = item.typeId === "hardware.ssh" ? (item.config as unknown as SshConfig).onlineCheckIntervalMs : null;
        const connection = this.connectionChecks.get(item.id);
        const connectionDue = interval !== null && inventory.endpoints.get(item.id)?.provider?.checkConnection && (!connection || connection.itemRevision !== item.revision || Date.parse(connection.checkedAt) + (interval ?? DEFAULT_SSH_ONLINE_CHECK_INTERVAL_MS) <= Date.now());
        const lastStatusCheck = Math.min(...due.map(binding => {
          const observation = state.observations[item.id]?.find(observation => observation.definitionId === binding.definitionId && observation.bindingRevision === binding.revision);
          return observation ? Date.parse(observation.observedAt) : -Infinity;
        }));
        const lastConnectionCheck = connection?.itemRevision === item.revision ? Date.parse(connection.checkedAt) : -Infinity;
        if (connectionDue) checks.push({ kind: "connection", item, resourceKeys: keys, observedAt: lastConnectionCheck });
        if (due.length) checks.push({ kind: "statuses", item, resourceKeys: keys, observedAt: lastStatusCheck, statusIds: due.map(binding => binding.definitionId) });
      }
      checks.sort((a, b) => {
        if (a.observedAt !== b.observedAt) return a.observedAt < b.observedAt ? -1 : 1;
        if (a.kind !== b.kind) return a.kind === "connection" ? -1 : 1;
        return a.item.id.localeCompare(b.item.id);
      });
      const admittedKeys = new Set<string>();
      for (const check of checks) {
        if (check.resourceKeys.some(key => admittedKeys.has(key))) continue;
        try {
          if (check.kind === "connection") await this.checkConnection({ hardwareId: check.item.id, expectedItemRevision: check.item.revision }, { kind: "user", userId: "local" }, "scheduled");
          else await this.refresh({ requestId: `scheduled-${randomUUID()}`, hardwareId: check.item.id, statusIds: check.statusIds }, { kind: "user", userId: "local" });
          for (const key of check.resourceKeys) admittedKeys.add(key);
        }
        catch (error) { if (!(error instanceof HardwareError) || !["RESERVATION_CONFLICT", "CHECK_IN_PROGRESS", "RECOVERY_REQUIRED", "CAPACITY_EXCEEDED"].includes(error.code)) throw error; }
      }
    } finally { this.scheduling = false; }
  }
}

function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`).join(",")}}`;
}
function fields(input: Record<string, unknown>, allowed: string[], code = "INVALID_INPUT"): void {
  requireHardware(Object.keys(input).every(key => allowed.includes(key)), code, "Hardware input contains unknown fields.");
}
function orderName(a: { id: string; name: string }, b: { id: string; name: string }): number {
  return a.name.normalize("NFKC").toLocaleLowerCase().localeCompare(b.name.normalize("NFKC").toLocaleLowerCase()) || a.id.localeCompare(b.id);
}
const schemas = new Ajv2020({ strict: false, allErrors: true });
function validateSchema(schema: JsonObject, value: unknown): void {
  hardwareInput(() => validateHardwareJson(value));
  requireHardware(schemas.compile(schema)(value), "INVALID_INPUT", "Operation input or output does not match the provider's declared schema.");
}
function scriptDiagnostics(result: HardwareScriptResult, limit = 64 * 1024): JsonObject {
  const stdout = Buffer.from(result.stdout).subarray(0, limit).toString("utf8");
  const stderr = Buffer.from(result.stderr).subarray(0, Math.max(0, limit - Buffer.byteLength(stdout))).toString("utf8");
  return json({ ...result, stdout, stderr, diagnosticsTruncated: stdout !== result.stdout || stderr !== result.stderr });
}
function jobProgress(evidence: HardwareJobEvidence, runId: string): JsonObject {
  const value = json({ ...evidence, runId });
  if (Buffer.byteLength(JSON.stringify(value)) <= 64 * 1024) return value;
  const { result, ...proof } = evidence;
  return json({ ...proof, runId, ...(result ? { result: { exitCode: result.exitCode, stdout: typeof result.stdout === "string" ? result.stdout.slice(0, 2048) : "", stderr: typeof result.stderr === "string" ? result.stderr.slice(0, 2048) : "", truncated: true } } : {}) });
}
function connectionDiagnostics(value: JsonObject): JsonObject {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) <= 64 * 1024 ? clone(value) : { truncated: true, preview: Buffer.from(text).subarray(0, 16 * 1024).toString("utf8") };
}
async function bounded<T>(parent: AbortSignal, timeoutMs: number, work: (signal: AbortSignal) => Promise<ProviderOutcome<T>>, diagnosticSettlementMs = 0): Promise<ProviderOutcome<T>> {
  if (parent.aborted) return { state: "failed", effects: "none", error: { code: "CANCELLED", message: "Operation cancelled before dispatch." } };
  const controller = new AbortController();
  const interruptedOutcome = { state: "unknown" as const, error: { code: "OUTCOME_UNKNOWN", message: "The dispatched operation was cancelled or exceeded its deadline." } };
  let stop!: () => void;
  const interrupted = new Promise<undefined>(resolve => { stop = () => resolve(undefined); });
  const abort = () => { if (!controller.signal.aborted) { controller.abort(parent.reason); stop(); } };
  const timer = setTimeout(abort, timeoutMs); timer.unref();
  let settlementTimer: NodeJS.Timeout | undefined;
  parent.addEventListener("abort", abort, { once: true });
  try {
    const operation = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal); }).then(result => {
      requireHardware(result && ["completed", "failed", "unknown"].includes(result.state), "INVALID_PROVIDER_OUTPUT", "Provider returned an invalid execution envelope.");
      if (result.state === "failed") requireHardware(["none", "settled"].includes(result.effects), "INVALID_PROVIDER_OUTPUT", "Provider omitted its effect disposition.");
      if (result.state !== "completed") requireHardware(result.error && typeof result.error.code === "string" && result.error.code.length > 0 && result.error.code.length <= 128 && !result.error.code.includes("\0") && typeof result.error.message === "string" && result.error.message.length > 0 && result.error.message.length <= 4096 && !result.error.message.includes("\0"), "INVALID_PROVIDER_OUTPUT", "Provider returned an invalid error envelope.");
      if (result.state !== "completed" && result.diagnostics !== undefined) {
        hardwareRecord(result.diagnostics, "Provider diagnostics");
        validateHardwareJson({ diagnostics: result.diagnostics });
      }
      return result;
    });
    const result = await Promise.race([operation, interrupted]);
    if (!controller.signal.aborted) return result!;
    if (!diagnosticSettlementMs) return interruptedOutcome;
    const settled = await Promise.race([operation, new Promise<undefined>(resolve => {
      settlementTimer = setTimeout(() => resolve(undefined), diagnosticSettlementMs); settlementTimer.unref();
    })]);
    if (settled?.state === "failed" && settled.effects === "none") return settled;
    return settled && settled.state !== "completed" && settled.diagnostics !== undefined ? { ...interruptedOutcome, diagnostics: settled.diagnostics } : interruptedOutcome;
  } catch { return { state: "unknown", error: { code: "OUTCOME_UNKNOWN", message: "The provider stopped without confirming its dispatched operation outcome." } }; }
  finally { clearTimeout(timer); clearTimeout(settlementTimer); parent.removeEventListener("abort", abort); }
}
