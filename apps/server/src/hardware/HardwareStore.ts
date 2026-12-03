import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { hardwareId, hardwareInteger, hardwareRecord, hardwareText, parseHardwareItem, parseHardwareJobPolicy, parseHardwareOwner, validateHardwareJson, validateHardwareStatusValue, type CapabilityTag, type HardwareCheckHold, type HardwareHistoryEntry, type HardwareHoldRef, type HardwareItem, type HardwareJobIdentity, type JsonObject, type HardwareOwner, type HardwareReservationRecord, type OperationReceipt, type PhysicalResource, type StatusDefinition, type StatusObservation } from "@cloudx/shared";
import { requireSafeDirectory } from "../jsonStateFile.js";
import { HardwareError, requireHardware } from "./HardwareError.js";
import { HardwareWriterLease } from "./HardwareWriterLease.js";
import { HARDWARE_STATE_BYTES } from "./HardwareCapacity.js";

export interface StoredHardwareJob {
  identity: HardwareJobIdentity;
  input: JsonObject;
  stage: "original" | "check" | "prepare" | "verify" | "restart";
  resume: "original" | "restart";
  dispatched: boolean;
  settled: boolean;
  machineId?: string;
  environment?: { machineId: string; bootId: string };
  preparationAttempt?: number;
}
export interface StoredHardwareReceipt { owner: HardwareOwner; action: string; digest: string; receipt: OperationReceipt; finalCleanupTarget?: HardwareHoldRef; job?: StoredHardwareJob }
export interface HardwareStoredState {
  schemaVersion: 1;
  revision: number;
  nextGeneration: number;
  items: HardwareItem[];
  tags: CapabilityTag[];
  groups: PhysicalResource[];
  statusDefinitions: StatusDefinition[];
  observations: Record<string, StatusObservation[]>;
  endpointKeys: Record<string, string[]>;
  reservations: HardwareReservationRecord[];
  checkHolds: HardwareCheckHold[];
  receipts: StoredHardwareReceipt[];
  history: HardwareHistoryEntry[];
}

export const emptyHardwareState = (): HardwareStoredState => ({ schemaVersion: 1, revision: 0, nextGeneration: 1, items: [], tags: [], groups: [], statusDefinitions: [], observations: {}, endpointKeys: {}, reservations: [], checkHolds: [], receipts: [], history: [] });

interface HardwareDirectory {
  fd: number;
  identity: { dev: bigint; ino: bigint };
  assertCurrent(): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export class HardwareStore {
  private readonly directory: string;
  private readonly writer: HardwareWriterLease;
  private writerDirectory?: HardwareDirectory["identity"];
  constructor(private readonly dataDir: string, onWriterLost?: (error: HardwareError) => void) { this.directory = path.join(path.resolve(dataDir), "hardware"); this.writer = new HardwareWriterLease(onWriterLost); }

  async init(): Promise<HardwareStoredState> {
    try { await requireSafeDirectory(this.dataDir, this.directory, { create: true, label: "Hardware data directory" }); }
    catch (error) { throw storeFailure(error, "directory_open"); }
    return this.readAuthority(true);
  }

  reconcile(): Promise<HardwareStoredState> { return this.readAuthority(false); }

  private async readAuthority(allowMissing: boolean): Promise<HardwareStoredState> {
    let directory: HardwareDirectory | undefined;
    let acquired = false;
    let phase = "directory_open";
    try {
      directory = await this.openDirectory();
      acquired = await this.acquireWriter(directory);
      this.assertHeld();
      phase = "directory_assert";
      await directory.assertCurrent();
      const opened = directory; directory = undefined;
      const state = await this.readState(allowMissing, opened);
      this.assertHeld();
      return state;
    } catch (error) {
      const failure = error instanceof HardwareError && error.details?.phase ? error : storeFailure(error, phase);
      await directory?.close().catch(() => undefined);
      if (acquired) await this.writer.release().catch(() => undefined);
      throw failure;
    }
  }

  assertHeld(): void {
    try { this.writer.assertHeld(); }
    catch (error) { throw storeFailure(error, "writer_assert"); }
  }
  dispose(): Promise<void> { return this.writer.release(); }

  read(): Promise<HardwareStoredState> { return this.readState(true); }

  private async readState(allowMissing: boolean, opened?: HardwareDirectory): Promise<HardwareStoredState> {
    let directory: HardwareDirectory | undefined = opened;
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    let phase = "directory_open";
    try {
      directory ??= await this.openDirectory();
      phase = "state_read";
      try { file = await fs.open(`/proc/self/fd/${directory.fd}/state.json`, constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (error) { if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      let state = emptyHardwareState();
      if (file) {
        const stat = await file.stat();
        phase = "state_validate";
        requireHardware(stat.isFile() && stat.size <= HARDWARE_STATE_BYTES, "STORE_UNAVAILABLE", "Hardware state must be a bounded regular file.");
        phase = "state_read";
        const text = await file.readFile("utf8");
        phase = "state_validate";
        state = validateHardwareState(JSON.parse(text));
        phase = "state_close";
        await file.close(); file = undefined;
      }
      phase = "directory_assert";
      await directory.assertCurrent();
      phase = "directory_close";
      await directory.close(); directory = undefined;
      return state;
    } catch (error) {
      const failure = storeFailure(error, phase);
      await file?.close().catch(() => undefined);
      await directory?.close().catch(() => undefined);
      throw failure;
    }
  }

  async write(state: HardwareStoredState): Promise<void> {
    let directory: HardwareDirectory | undefined;
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    let temporary: string | undefined;
    let temporaryCreated = false;
    let renamed = false;
    let durability: "unchanged" | "unconfirmed" | "confirmed" = "unchanged";
    let phase = "writer_assert";
    try {
      this.writer.assertHeld();
      phase = "state_validate";
      validateHardwareState(state);
      phase = "state_serialize";
      const text = `${JSON.stringify(state)}\n`;
      requireHardware(Buffer.byteLength(text) <= HARDWARE_STATE_BYTES, "LIMIT_EXCEEDED", "Hardware state exceeds its 64 MiB bound.");
      phase = "directory_open";
      directory = await this.openDirectory();
      phase = "writer_assert";
      this.assertDirectoryAuthority(directory);
      temporary = `/proc/self/fd/${directory.fd}/.state-${randomUUID()}.tmp`;
      const destination = `/proc/self/fd/${directory.fd}/state.json`;
      phase = "destination_check";
      const prior = await fs.lstat(destination).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; });
      requireHardware(!prior || prior.isFile(), "STORE_UNAVAILABLE", "Hardware state cannot replace a link or non-file.");
      phase = "temporary_open";
      file = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      temporaryCreated = true;
      phase = "temporary_write";
      await file.writeFile(text);
      phase = "temporary_sync";
      await file.sync();
      phase = "temporary_close";
      await file.close(); file = undefined;
      phase = "directory_assert";
      await directory.assertCurrent();
      phase = "writer_assert";
      this.assertDirectoryAuthority(directory);
      phase = "state_rename";
      await fs.rename(temporary, destination);
      renamed = true;
      durability = "unconfirmed";
      phase = "directory_sync";
      await directory.sync();
      durability = "confirmed";
      phase = "directory_assert";
      await directory.assertCurrent();
      phase = "directory_close";
      await directory.close(); directory = undefined;
    } catch (error) {
      const failure = storeFailure(error, phase, durability, renamed);
      await file?.close().catch(() => undefined);
      if (temporary && temporaryCreated && !renamed) await fs.rm(temporary, { force: true }).catch(() => undefined);
      await directory?.close().catch(() => undefined);
      throw failure;
    }
  }

  private assertDirectoryAuthority(directory: HardwareDirectory): void {
    this.writer.assertHeld();
    requireHardware(this.writerDirectory?.dev === directory.identity.dev && this.writerDirectory?.ino === directory.identity.ino,
      "WRITER_LOST", "Hardware writer authority belongs to a different directory. Restore the owned directory before reconciliation.");
  }

  private async acquireWriter(directory: HardwareDirectory): Promise<boolean> {
    try {
      const acquired = await this.writer.acquire(`/proc/self/fd/${directory.fd}/.writer-lock`);
      if (acquired) this.writerDirectory = directory.identity;
      else this.assertDirectoryAuthority(directory);
      return acquired;
    } catch (error) { throw storeFailure(error, "writer_acquire"); }
  }

  private async openDirectory(): Promise<HardwareDirectory> {
    await requireSafeDirectory(this.dataDir, this.directory, { create: false, label: "Hardware data directory" });
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const parent = await fs.open(path.resolve(this.dataDir), flags);
    let directory: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      const anchored = `/proc/self/fd/${parent.fd}/hardware`;
      directory = await fs.open(anchored, flags);
      const [rootIdentity, identity] = await Promise.all([parent.stat({ bigint: true }), directory.stat({ bigint: true })]);
      const assertCurrent = async () => {
        const [root, current] = await Promise.all([fs.lstat(path.resolve(this.dataDir), { bigint: true }), fs.lstat(anchored, { bigint: true })]);
        requireHardware(root.isDirectory() && root.dev === rootIdentity.dev && root.ino === rootIdentity.ino && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino,
          "STORE_UNAVAILABLE", "Hardware data directory changed. Preserve both directories and restore the owned directory before reconciliation.");
      };
      await assertCurrent();
      const handle = directory;
      return { fd: handle.fd, identity, assertCurrent, sync: () => handle.sync(), async close() {
        const results = await Promise.allSettled([handle.close(), parent.close()]);
        const failed = results.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      } };
    } catch (error) {
      await Promise.allSettled([directory?.close(), parent.close()]);
      throw error;
    }
  }
}

function storeFailure(error: unknown, phase: string, durability: "unchanged" | "unconfirmed" | "confirmed" = "unchanged", authorityReplaced = false): HardwareError {
  const source = error instanceof HardwareError ? error.details?.errno : (error as NodeJS.ErrnoException | null)?.code;
  const errno = typeof source === "string" && /^E[A-Z0-9]+$/.test(source) ? source : undefined;
  const code = error instanceof HardwareError && ["WRITER_LOST", "LIMIT_EXCEEDED"].includes(error.code) ? error.code : "STORE_UNAVAILABLE";
  return new HardwareError(code, "Hardware durable state is unavailable. Preserve the saved state, repair storage or writer ownership, then run operator reconciliation.", { ...(errno && { errno }), phase, durability, authorityReplaced });
}

export function validateHardwareState(value: unknown): HardwareStoredState {
  const record = hardwareRecord(value, "Hardware state");
  const fields = Object.keys(emptyHardwareState());
  requireHardware(record.schemaVersion === 1 && Object.keys(record).length === fields.length && fields.every(field => Object.hasOwn(record, field)), "STORE_UNAVAILABLE", "Unsupported or incomplete hardware state.");
  hardwareInteger(record.revision, "Store revision", 0); hardwareInteger(record.nextGeneration, "Generation counter");
  for (const field of ["items", "tags", "groups", "statusDefinitions", "reservations", "checkHolds", "history"] as const) requireHardware(Array.isArray(record[field]) && record[field].length <= 100_000, "STORE_UNAVAILABLE", `Invalid hardware ${field}.`);
  requireHardware(Array.isArray(record.receipts), "STORE_UNAVAILABLE", "Invalid hardware receipts.");
  hardwareRecord(record.observations); hardwareRecord(record.endpointKeys);
  const state = record as unknown as HardwareStoredState;
  const timestamp = (value: unknown) => requireHardware(typeof value === "string" && Number.isFinite(Date.parse(value)), "STORE_UNAVAILABLE", "Invalid hardware observation time.");
  const resourceKeys = (value: unknown) => requireHardware(Array.isArray(value) && value.length <= 65536 && value.every(key => typeof key === "string" && key.length > 0 && key.length <= 4096) && new Set(value).size === value.length, "STORE_UNAVAILABLE", "Invalid hardware resource keys.");
  const unique = (records: { id: string }[]) => { const ids = records.map(record => hardwareId(record.id)); requireHardware(new Set(ids).size === ids.length, "STORE_UNAVAILABLE", "Hardware record IDs must be unique."); };
  for (const records of [state.items, state.tags, state.groups, state.statusDefinitions]) { unique(records); for (const record of records) hardwareInteger(record.revision, "Record revision"); }
  for (const tag of state.tags) { hardwareText(tag.label, "Tag label", 200); hardwareText(tag.description, "Tag description", 4096, true); }
  for (const group of state.groups) hardwareText(group.name, "Group name", 200);
  for (const definition of state.statusDefinitions) { hardwareText(definition.label, "Status label", 200); requireHardware(["boolean", "text", "enum"].includes(definition.valueType) && (definition.valueType === "enum" ? Array.isArray(definition.enumValues) && definition.enumValues.length > 0 && definition.enumValues.length <= 100 && definition.enumValues.every(value => typeof value === "string" && value.length > 0 && value.length <= 200) && new Set(definition.enumValues).size === definition.enumValues.length : definition.enumValues === undefined), "STORE_UNAVAILABLE", "Invalid status definition."); }
  for (const item of state.items) {
    parseHardwareItem(item);
    requireHardware(state.groups.some(group => group.id === item.physicalResourceId) && item.tagIds.every(id => state.tags.some(tag => tag.id === id)), "STORE_UNAVAILABLE", "Hardware item references a missing group or tag.");
    for (const binding of item.statuses) { const definition = state.statusDefinitions.find(definition => definition.id === binding.definitionId); requireHardware(definition, "STORE_UNAVAILABLE", "Status binding references a missing definition."); if (binding.source === "manual") validateHardwareStatusValue(binding.value, definition); if (binding.requiredForReserve) validateHardwareStatusValue(binding.requiredForReserve.equals, definition); }
  }
  for (const [id, observations] of Object.entries(state.observations)) {
    const item = state.items.find(item => item.id === id);
    requireHardware(item && Array.isArray(observations) && observations.length <= 128 && new Set(observations.map(observation => observation.definitionId)).size === observations.length, "STORE_UNAVAILABLE", "Invalid item status observations.");
    for (const observation of observations) {
      hardwareInteger(observation.bindingRevision, "Observation binding revision"); timestamp(observation.observedAt);
      if (observation.expiresAt !== undefined) timestamp(observation.expiresAt);
      const definition = state.statusDefinitions.find(definition => definition.id === observation.definitionId);
      requireHardware(definition && item.statuses.some(binding => binding.definitionId === definition.id) && ["known", "unknown", "error"].includes(observation.state), "STORE_UNAVAILABLE", "Observation references a missing status binding.");
      if (observation.state === "known") validateHardwareStatusValue(observation.value, definition);
      else requireHardware(observation.value === undefined, "STORE_UNAVAILABLE", "Unknown and failed statuses cannot retain a usable value.");
      if (observation.errorCode !== undefined) hardwareText(observation.errorCode, "Observation error code", 128);
      if (observation.runId !== undefined) hardwareId(observation.runId, "Observation run ID");
    }
  }
  for (const [id, keys] of Object.entries(state.endpointKeys)) { requireHardware(state.items.some(item => item.id === id), "STORE_UNAVAILABLE", "Endpoint identity references a missing hardware item."); resourceKeys(keys); }
  const keys = new Set<string>();
  const holdIds = new Set<string>();
  for (const hold of [...state.reservations, ...state.checkHolds]) {
    hardwareInteger(hold.generation, "Hold generation"); hardwareInteger(hold.revision, "Hold revision");
    requireHardware(hold.generation < state.nextGeneration && state.items.some(item => item.id === hold.hardwareId) && Array.isArray(hold.resourceKeys) && hold.resourceKeys.length > 0, "STORE_UNAVAILABLE", "Invalid hardware hold.");
    resourceKeys(hold.resourceKeys);
    const item = state.items.find(item => item.id === hold.hardwareId)!;
    requireHardware(hold.resourceKeys.includes(`physical:${item.physicalResourceId}`), "STORE_UNAVAILABLE", "A live hold must include its physical group key.");
    for (const key of hold.resourceKeys) { requireHardware(!keys.has(key), "STORE_UNAVAILABLE", "Live hardware holds have conflicting resource keys."); keys.add(key); }
    const id = "reservationId" in hold ? hold.reservationId : hold.runId;
    hardwareId(id, "Hold ID"); requireHardware(!holdIds.has(id), "STORE_UNAVAILABLE", "Live hold IDs must be unique."); holdIds.add(id);
    if (hold.recoveryReason !== undefined) hardwareText(hold.recoveryReason, "Recovery reason", 4096);
    if ("reservationId" in hold) {
      parseHardwareOwner(hold.owner); parseHardwareItem(hold.acquiredItem); hardwareText(hold.purpose, "Reservation purpose", 2000); timestamp(hold.acquiredAt); timestamp(hold.updatedAt);
      hardwareInteger(hold.acquiredItemRevision, "Acquired item revision"); hardwareInteger(hold.acquiredNotesRevision, "Acquired notes revision");
      requireHardware(hold.acquiredItem.id === item.id && hold.acquiredItem.physicalResourceId === item.physicalResourceId && ["preparing", "active", "releasing", "recovery_required"].includes(hold.state) && Array.isArray(hold.activeOperationIds) && hold.activeOperationIds.length <= 10000 && new Set(hold.activeOperationIds).size === hold.activeOperationIds.length && ["active", "confirmed_ended", "unknown"].includes(hold.lastOwnerObservation) && (hold.accessState === undefined || ["closed", "opening", "open", "closing", "unknown"].includes(hold.accessState)), "STORE_UNAVAILABLE", "Invalid reservation state.");
      for (const runId of [...hold.activeOperationIds, hold.preparationRunId, hold.releaseRunId]) if (runId !== undefined) hardwareId(runId, "Reservation operation ID");
      if (hold.lastOwnerObservedAt !== undefined) timestamp(hold.lastOwnerObservedAt);
      if (hold.lastContactAt !== undefined) timestamp(hold.lastContactAt);
      if (hold.recovery !== undefined) {
        const recovery = hardwareRecord(hold.recovery, "Recovery progress");
        requireHardware(Object.keys(recovery).every(key => ["phase", "originalRunId", "reason", "attempts", "updatedAt", "lastContactAt", "nextCheckAt", "evidence", "blockedRunId", "waitingRunIds", "authorizedWaitingRunIds"].includes(key)) && ["waiting", "checking", "reconciling", "continued", "decision"].includes(String(recovery.phase)), "STORE_UNAVAILABLE", "Invalid recovery progress.");
        hardwareId(recovery.originalRunId, "Recovery operation ID");
        const linked = (id: unknown) => state.receipts.find(record => record.receipt.runId === id && record.receipt.reservation?.reservationId === hold.reservationId && record.receipt.reservation.generation <= hold.generation);
        if (recovery.blockedRunId !== undefined) { hardwareId(recovery.blockedRunId, "Blocked operation ID"); requireHardware(linked(recovery.blockedRunId), "STORE_UNAVAILABLE", "The blocked operation must belong to this reservation."); }
        for (const key of ["waitingRunIds", "authorizedWaitingRunIds"]) if (recovery[key] !== undefined) {
          const ids = recovery[key];
          requireHardware(Array.isArray(ids) && ids.length <= 32 && new Set(ids).size === ids.length, "STORE_UNAVAILABLE", "Recovery continuation scope must be a bounded list of unique operations.");
          for (const id of ids as unknown[]) {
            hardwareId(id, "Waiting operation ID");
            const operation = linked(id);
            requireHardware(operation && (key === "authorizedWaitingRunIds" || id !== recovery.blockedRunId && (recovery.phase !== "decision" || operation.job && !operation.job.settled)), "STORE_UNAVAILABLE", "Recovery waiting scope must name this reservation's distinct unsettled jobs.");
          }
        } hardwareText(recovery.reason, "Recovery reason", 4096); hardwareInteger(recovery.attempts, "Recovery attempts", 0, 1_000_000); timestamp(recovery.updatedAt);
        for (const at of [recovery.lastContactAt, recovery.nextCheckAt]) if (at !== undefined) timestamp(at);
        if (recovery.evidence !== undefined) { hardwareRecord(recovery.evidence); validateHardwareJson(recovery.evidence); requireHardware(Buffer.byteLength(JSON.stringify(recovery.evidence)) <= 64 * 1024, "STORE_UNAVAILABLE", "Recovery evidence exceeds its bound."); }
        requireHardware(state.receipts.some(record => record.receipt.runId === recovery.originalRunId && record.receipt.reservation?.reservationId === hold.reservationId && record.receipt.reservation.generation <= hold.generation), "STORE_UNAVAILABLE", "Recovery must link an original operation on this reservation.");
      }
    } else {
      timestamp(hold.startedAt);
      const connection = hold.connectionCheck === undefined ? undefined : hardwareRecord(hold.connectionCheck, "Connection-check identity");
      if (connection) {
        requireHardware(Object.keys(connection).every(key => ["itemRevision", "diagnostics"].includes(key)) && Object.hasOwn(connection, "itemRevision"), "STORE_UNAVAILABLE", "Invalid connection-check identity.");
        hardwareInteger(connection.itemRevision, "Connection-check item revision");
        if (connection.diagnostics !== undefined) { hardwareRecord(connection.diagnostics, "Connection-check diagnostics"); validateHardwareJson(connection.diagnostics); requireHardware(Buffer.byteLength(JSON.stringify(connection.diagnostics)) <= 64 * 1024, "STORE_UNAVAILABLE", "Connection-check diagnostics exceed their bound."); }
      }
      requireHardware(hold.kind === "system_check" && ["checking", "recovery_required"].includes(hold.state) && Array.isArray(hold.bindingRevisions) && hold.bindingRevisions.length <= 128 && (connection ? hold.bindingRevisions.length === 0 && item.typeId === "hardware.ssh" : hold.bindingRevisions.length > 0), "STORE_UNAVAILABLE", "Invalid checking hold.");
      for (const binding of hold.bindingRevisions) { hardwareId(binding.definitionId); hardwareInteger(binding.revision, "Checking binding revision"); }
    }
  }
  const requests = new Set<string>();
  for (const stored of state.receipts) {
    const owner = parseHardwareOwner(stored.owner), receipt = stored.receipt;
    hardwareId(receipt.requestId, "Request ID"); hardwareId(receipt.runId, "Run ID"); hardwareText(stored.action, "Receipt action", 128); timestamp(receipt.startedAt);
    if (receipt.finishedAt !== undefined) timestamp(receipt.finishedAt);
    requireHardware(receipt.state === "running" ? receipt.finishedAt === undefined : receipt.finishedAt !== undefined, "STORE_UNAVAILABLE", "Receipt completion requires a saved completion time.");
    if (receipt.reservation) { hardwareId(receipt.reservation.reservationId, "Receipt reservation ID"); hardwareInteger(receipt.reservation.generation, "Receipt generation"); }
    if (receipt.result !== undefined) validateHardwareJson(receipt.result);
    if (receipt.reconciliation !== undefined) {
      const reconciliation = hardwareRecord(receipt.reconciliation, "Reconciliation evidence");
      requireHardware(Object.keys(reconciliation).every(key => ["at", "state", "evidence", "result"].includes(key)) && reconciliation.state === "completed", "STORE_UNAVAILABLE", "Invalid reconciliation evidence.");
      timestamp(reconciliation.at); hardwareRecord(reconciliation.evidence); validateHardwareJson(reconciliation.evidence);
      if (reconciliation.result !== undefined) validateHardwareJson(reconciliation.result);
    }
    if (receipt.resolution !== undefined) {
      const resolution = hardwareRecord(receipt.resolution, "Unknown operation acknowledgement");
      requireHardware(Object.keys(resolution).length === 4 && resolution.kind === "user_acknowledged" && receipt.state === "unknown" && !receipt.reconciliation, "STORE_UNAVAILABLE", "Acknowledgement must preserve the original unknown outcome.");
      timestamp(resolution.at); hardwareId(resolution.requestId, "Acknowledgement request ID"); hardwareText(resolution.reason, "Acknowledgement reason", 2000);
    }
    if (stored.job !== undefined) {
      const job = hardwareRecord(stored.job, "Durable job"), identity = hardwareRecord(job.identity, "Durable job identity"), input = hardwareRecord(job.input, "Durable job input");
      requireHardware(Object.keys(job).every(key => ["identity", "input", "stage", "resume", "dispatched", "settled", "machineId", "environment", "preparationAttempt"].includes(key)) && Object.keys(identity).length === 2 && identity.id === receipt.runId && identity.binding === `${receipt.reservation?.reservationId}:${receipt.reservation?.generation}` && stored.action === "hardware.access.invoke" && receipt.reservation !== undefined, "STORE_UNAVAILABLE", "Durable job identity must match its receipt and reservation.");
      requireHardware(["original", "check", "prepare", "verify", "restart"].includes(String(job.stage)) && ["original", "restart"].includes(String(job.resume)) && typeof job.dispatched === "boolean" && typeof job.settled === "boolean", "STORE_UNAVAILABLE", "Invalid durable job stage.");
      const policy = parseHardwareJobPolicy(input.recovery);
      requireHardware(["original", "restart"].includes(String(job.stage)) || policy.preparation !== undefined, "STORE_UNAVAILABLE", "Preparation stages require declared scripts.");
      hardwareText(input.script, "Durable job script", 1024 * 1024); hardwareInteger(input.timeoutMs, "Durable job deadline", 1, 3_600_000); hardwareInteger(input.maxOutputBytes, "Durable job output", 1, 1024 * 1024);
      validateHardwareJson(input);
      if (job.preparationAttempt !== undefined) hardwareInteger(job.preparationAttempt, "Preparation attempt", 1, 8);
      if (job.machineId !== undefined) hardwareText(job.machineId, "Durable machine identity", 256);
      if (job.environment !== undefined) {
        const environment = hardwareRecord(job.environment, "Prepared environment");
        requireHardware(Object.keys(environment).length === 2, "STORE_UNAVAILABLE", "A prepared environment requires machine and boot identity.");
        hardwareText(environment.machineId, "Prepared machine identity", 256); hardwareText(environment.bootId, "Prepared boot identity", 256);
      }
    }
    if (receipt.outputPruned) { timestamp(receipt.outputPruned.at); requireHardware(["age", "count", "budget"].includes(receipt.outputPruned.reason) && (["succeeded", "failed"].includes(receipt.state) || !!receipt.reconciliation) && receipt.result === undefined && receipt.reconciliation?.result === undefined, "STORE_UNAVAILABLE", "Only completed receipt output can be pruned."); }
    if (stored.finalCleanupTarget !== undefined) {
      const target = hardwareRecord(stored.finalCleanupTarget, "Final cleanup target");
      requireHardware(stored.action === "hardware.forceRelease" && ["reservation", "system_check"].includes(String(target.kind)) && Object.keys(target).length === 3, "STORE_UNAVAILABLE", "Only an acknowledged override can reserve final cleanup capacity.");
      hardwareInteger(target.generation, "Final cleanup generation");
      hardwareId(target.kind === "reservation" ? target.reservationId : target.runId, "Final cleanup target ID");
      if (target.kind === "reservation") requireHardware(receipt.reservation && receipt.reservation.reservationId === target.reservationId && receipt.reservation.generation === target.generation, "STORE_UNAVAILABLE", "Final cleanup must match its recorded reservation generation.");
    }
    if (receipt.error) { hardwareText(receipt.error.code, "Receipt error code", 128); hardwareText(receipt.error.message, "Receipt error message", 4096); }
    const key = JSON.stringify([owner, receipt.requestId]); requireHardware(!requests.has(key) && /^[a-f0-9]{64}$/.test(stored.digest) && ["running", "succeeded", "failed", "unknown"].includes(receipt.state), "STORE_UNAVAILABLE", "Invalid operation receipt index."); requests.add(key);
  }
  unique(state.history);
  for (const event of state.history) { timestamp(event.at); hardwareText(event.kind, "History kind", 128); hardwareText(event.detail, "History detail", 4096, true); if (event.owner) parseHardwareOwner(event.owner); for (const id of [event.hardwareId, event.reservationId, event.runId]) if (id !== undefined) hardwareId(id, "History reference"); }
  return state;
}
