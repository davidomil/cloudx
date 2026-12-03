import { createHash, timingSafeEqual } from "node:crypto";
import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";

export type DisposableRemovalPhase = "pending" | "claiming" | "claimed" | "purging" | "removed";
export interface DisposableRemovalState { phase: DisposableRemovalPhase; ctimeNs?: string }
type RecordedPhase = Exclude<DisposableRemovalPhase, "pending">;

const recordBytes = 48;
const maxEntries = 65_536;
const maxRecords = 4 * maxEntries;
const phases = ["pending", "claiming", "claimed", "purging", "removed"] as const;

/** The owner binds the named file and keeps its descriptor open for this journal's lifetime. */
export class ForgeDisposableRemovalJournal {
  private readonly entries: DisposableRemovalState[];
  private unclaimed: number;
  private records = 0;
  private appending = false;
  private failure?: Error;

  private constructor(private readonly handle: FileHandle, count: number, private previous: Buffer, private observed: BigIntStats) {
    this.entries = Array.from({ length: count }, () => ({ phase: "pending" }));
    this.unclaimed = count;
  }

  static async create(handle: FileHandle, entryCount: number, bindingSha256: string): Promise<ForgeDisposableRemovalJournal> {
    return this.load(handle, entryCount, bindingSha256, true);
  }

  static async open(handle: FileHandle, entryCount: number, bindingSha256: string): Promise<ForgeDisposableRemovalJournal> {
    return this.load(handle, entryCount, bindingSha256, false);
  }

  get states(): readonly DisposableRemovalState[] { return this.entries.map(entry => ({ ...entry })); }

  state(index: number): DisposableRemovalState {
    this.requireIndex(index);
    return { ...this.entries[index]! };
  }

  async append(index: number, phase: RecordedPhase, ctimeNs: string | bigint): Promise<void> {
    if (this.failure) throw new Error("Disposable removal journal is held after an uncertain operation.", { cause: this.failure });
    if (this.appending) throw new Error("Disposable removal journal permits one append at a time.");
    const ctime = parseCtime(ctimeNs);
    this.requireTransition(index, phase, String(ctime));
    if (this.records >= maxRecords) throw new Error("Disposable removal journal exceeds its record bound.");
    const record = Buffer.alloc(recordBytes);
    record.writeUInt32BE(index, 0);
    record[4] = phases.indexOf(phase);
    record.writeBigInt64BE(ctime, 8);
    const digest = hashRecord(this.previous, record);
    digest.copy(record, 16);
    this.appending = true;
    try {
      const before = await ownedStat(this.handle);
      requireUnchanged(this.observed, before);
      const position = this.records * recordBytes;
      let written = 0;
      while (written < recordBytes) {
        const result = await this.handle.write(record, written, recordBytes - written, position + written);
        if (!Number.isInteger(result.bytesWritten) || result.bytesWritten < 1 || result.bytesWritten > recordBytes - written) throw new Error("Disposable removal journal write made no valid progress.");
        written += result.bytesWritten;
      }
      await this.handle.sync();
      const after = await ownedStat(this.handle);
      requireSameFile(before, after);
      if (after.size !== BigInt(position + recordBytes)) throw new Error("Disposable removal journal changed during append.");
      this.advance(index, phase, String(ctime));
      this.previous = digest;
      this.observed = after;
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error("Disposable removal journal operation failed.", { cause: error });
      throw error;
    } finally { this.appending = false; }
  }

  private static async load(handle: FileHandle, count: number, binding: string, empty: boolean): Promise<ForgeDisposableRemovalJournal> {
    if (!Number.isInteger(count) || count < 0 || count > maxEntries) throw new Error("Disposable removal journal entry count must be between 0 and 65536.");
    if (typeof binding !== "string" || !/^[a-f0-9]{64}$/u.test(binding)) throw new Error("Disposable removal journal requires a SHA-256 binding.");
    const before = await ownedStat(handle);
    if (empty && before.size !== 0n) throw new Error("A new disposable removal journal must be empty.");
    if (before.size < 0n || before.size > BigInt(Math.min(maxRecords, count * 4) * recordBytes)) throw new Error("Disposable removal journal exceeds its replay bound.");
    if (before.size % BigInt(recordBytes) !== 0n) throw new Error("Disposable removal journal contains a partial record; preserve it for recovery.");
    const journal = new ForgeDisposableRemovalJournal(handle, count, Buffer.from(binding, "hex"), before);
    const data = Buffer.alloc(Number(before.size));
    let read = 0;
    while (read < data.length) {
      const result = await handle.read(data, read, data.length - read, read);
      if (!Number.isInteger(result.bytesRead) || result.bytesRead < 1 || result.bytesRead > data.length - read) throw new Error("Disposable removal journal reached an unexpected end during replay.");
      read += result.bytesRead;
    }
    for (let offset = 0; offset < data.length; offset += recordBytes) {
      const record = data.subarray(offset, offset + recordBytes);
      const digest = hashRecord(journal.previous, record);
      if (!timingSafeEqual(digest, record.subarray(16))) throw new Error("Disposable removal journal hash chain does not match its bound disposition.");
      const phase = phases[record[4]!];
      if (!phase || phase === "pending" || record[5] !== 0 || record[6] !== 0 || record[7] !== 0) throw new Error("Disposable removal journal contains an invalid record.");
      const index = record.readUInt32BE(0);
      const ctime = String(record.readBigInt64BE(8));
      journal.requireTransition(index, phase, ctime);
      journal.advance(index, phase, ctime);
      journal.previous = digest;
    }
    requireUnchanged(before, await ownedStat(handle));
    // A complete but previously unconfirmed write must be durable before it can authorize an effect.
    await handle.sync();
    const after = await ownedStat(handle);
    requireUnchanged(before, after);
    journal.observed = after;
    return journal;
  }

  private requireIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.entries.length) throw new Error("Disposable removal journal entry index is out of bounds.");
  }

  private requireTransition(index: number, phase: RecordedPhase, ctime: string): void {
    this.requireIndex(index);
    if (phases.indexOf(phase) < 1) throw new Error("Disposable removal journal phase is invalid.");
    const entry = this.entries[index]!;
    if (phases.indexOf(phase) !== phases.indexOf(entry.phase) + 1) throw new Error("Disposable removal journal transition must move forward by one phase.");
    if (entry.ctimeNs !== undefined && entry.ctimeNs !== ctime) throw new Error("Disposable removal journal original ctime cannot change.");
    if (phase === "purging" && this.unclaimed !== 0) throw new Error("Disposable removal journal must claim all entries before any purge.");
  }

  private advance(index: number, phase: RecordedPhase, ctimeNs: string): void {
    this.entries[index] = { phase, ctimeNs };
    if (phase === "claimed") this.unclaimed--;
    this.records++;
  }
}

function parseCtime(value: string | bigint): bigint {
  if (typeof value !== "bigint" && (typeof value !== "string" || value.length > 20 || !/^-?\d+$/u.test(value))) throw new Error("Disposable removal journal ctime must be a signed 64-bit integer.");
  const parsed = BigInt(value);
  if (parsed < -(2n ** 63n) || parsed > 2n ** 63n - 1n) throw new Error("Disposable removal journal ctime exceeds its signed 64-bit bound.");
  return parsed;
}

function hashRecord(previous: Buffer, record: Buffer): Buffer {
  return createHash("sha256").update(previous).update(record.subarray(0, 16)).digest();
}

async function ownedStat(handle: FileHandle): Promise<BigIntStats> {
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !process.getuid || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o7777n) !== 0o600n) {
    throw new Error("Disposable removal journal must be an owned private regular file with one link and mode 0600.");
  }
  return stat;
}

function requireSameFile(before: BigIntStats, after: BigIntStats): void {
  if (before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs || before.uid !== after.uid || before.gid !== after.gid || before.mode !== after.mode || before.nlink !== after.nlink) {
    throw new Error("Disposable removal journal identity changed.");
  }
}

function requireUnchanged(before: BigIntStats, after: BigIntStats): void {
  requireSameFile(before, after);
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error("Disposable removal journal changed outside its append operation.");
}
