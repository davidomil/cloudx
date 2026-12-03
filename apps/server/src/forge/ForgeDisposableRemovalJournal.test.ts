import { createHash } from "node:crypto";
import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForgeDisposableRemovalJournal, type DisposableRemovalPhase } from "./ForgeDisposableRemovalJournal.js";

const binding = createHash("sha256").update("worker + attempt + commit + disposition").digest("hex");
const handles: FileHandle[] = [];
let root: string;
let file: string;
let handle: FileHandle;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-removal-journal-"));
  file = path.join(root, "journal");
  handle = await fs.open(file, "wx+", 0o600);
  handles.push(handle);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(handles.splice(0).map(item => item.close()));
  await fs.rm(root, { recursive: true, force: true });
});

async function reopen(): Promise<FileHandle> {
  const opened = await fs.open(file, "r+");
  handles.push(opened);
  return opened;
}

function records(items: Array<[number, number, bigint]>, seed = binding): Buffer {
  let previous = Buffer.from(seed, "hex");
  return Buffer.concat(items.map(([index, phase, ctime]) => {
    const record = Buffer.alloc(48);
    record.writeUInt32BE(index, 0);
    record[4] = phase;
    record.writeBigInt64BE(ctime, 8);
    previous = createHash("sha256").update(previous).update(record.subarray(0, 16)).digest();
    previous.copy(record, 16);
    return record;
  }));
}

describe("Disposable removal journal", () => {
  it("durably records every claim before permitting any purge and replays the exact original ctime", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 2, binding);
    expect(journal.states).toEqual([{ phase: "pending" }, { phase: "pending" }]);
    await journal.append(0, "claiming", "1234567890123456789");
    await journal.append(1, "claiming", -5n);
    await journal.append(1, "claimed", -5n);
    await journal.append(0, "claimed", "1234567890123456789");
    await journal.append(1, "purging", -5n);
    await journal.append(1, "removed", -5n);
    await journal.append(0, "purging", "1234567890123456789");
    await journal.append(0, "removed", "1234567890123456789");
    expect((await handle.stat()).size).toBe(8 * 48);
    const resumed = await ForgeDisposableRemovalJournal.open(await reopen(), 2, binding);
    expect(resumed.states).toEqual([
      { phase: "removed", ctimeNs: "1234567890123456789" },
      { phase: "removed", ctimeNs: "-5" }
    ]);
    expect(resumed.state(1)).toEqual({ phase: "removed", ctimeNs: "-5" });
  });

  it("keeps state snapshots separate from its authority", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    const snapshot = journal.states;
    Object.assign(snapshot[0]!, { phase: "removed", ctimeNs: "0" });
    Object.assign(journal.state(0), { phase: "claimed" });
    expect(journal.state(0)).toEqual({ phase: "pending" });
    await journal.append(0, "claiming", 0n);
    expect(snapshot).toEqual([{ phase: "removed", ctimeNs: "0" }]);
  });

  it("reopens a durable interrupted claim and continues forward", async () => {
    await handle.writeFile(records([[0, 1, 123n]]));
    const journal = await ForgeDisposableRemovalJournal.open(handle, 1, binding);
    expect(journal.state(0)).toEqual({ phase: "claiming", ctimeNs: "123" });
    await journal.append(0, "claimed", 123n);
    expect((await ForgeDisposableRemovalJournal.open(await reopen(), 1, binding)).state(0)).toEqual({ phase: "claimed", ctimeNs: "123" });
  });

  it.each([-(2n ** 63n), 2n ** 63n - 1n])("preserves signed 64-bit ctime %s", async ctime => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    await journal.append(0, "claiming", ctime);
    expect((await ForgeDisposableRemovalJournal.open(await reopen(), 1, binding)).state(0).ctimeNs).toBe(String(ctime));
  });

  it("accepts zero entries and the entry bound without allocating unbounded state", async () => {
    expect((await ForgeDisposableRemovalJournal.create(handle, 0, binding)).states).toEqual([]);
    expect((await ForgeDisposableRemovalJournal.open(handle, 65_536, binding)).states).toHaveLength(65_536);
  });

  it.each([-1, 65_537, 0.5, NaN, Infinity])("rejects invalid entry count %s", async count => {
    await expect(ForgeDisposableRemovalJournal.create(handle, count, binding)).rejects.toThrow("entry count");
    await expect(ForgeDisposableRemovalJournal.open(handle, count, binding)).rejects.toThrow("entry count");
  });

  it.each(["", "g".repeat(64), "a".repeat(63), "A".repeat(64)])("rejects invalid binding digest %s", async digest => {
    await expect(ForgeDisposableRemovalJournal.create(handle, 1, digest)).rejects.toThrow("binding");
  });

  it("rejects a journal from another bound disposition", async () => {
    await handle.writeFile(records([[0, 1, 1n]]));
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, "a".repeat(64))).rejects.toThrow("chain");
    expect(await fs.readFile(file)).toEqual(records([[0, 1, 1n]]));
  });

  it("refuses to initialize over existing content", async () => {
    await handle.writeFile("existing evidence");
    await expect(ForgeDisposableRemovalJournal.create(handle, 1, binding)).rejects.toThrow("empty");
    expect(await fs.readFile(file, "utf8")).toBe("existing evidence");
  });

  it.each([
    [[0, 2, 1n]],
    [[0, 1, 1n], [0, 1, 1n]],
    [[0, 1, 1n], [0, 3, 1n]],
    [[0, 1, 1n], [0, 2, 2n]],
    [[0, 1, 1n], [0, 2, 1n], [0, 3, 1n]],
    [[0, 9, 1n]],
    [[2, 1, 1n]]
  ] satisfies Array<Array<[number, number, bigint]>>)("rejects a correctly chained invalid transition %#", async (...items) => {
    await handle.writeFile(records(items));
    const before = await fs.readFile(file);
    await expect(ForgeDisposableRemovalJournal.open(handle, 2, binding)).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(before);
  });

  it("checks record padding independently of its hash chain", async () => {
    const record = records([[0, 1, 1n]]);
    record[5] = 1;
    createHash("sha256").update(Buffer.from(binding, "hex")).update(record.subarray(0, 16)).digest().copy(record, 16);
    await handle.writeFile(record);
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow("record");
  });

  it.each([0, 12, 16, 47])("rejects corrupted byte %i without repairing the journal", async offset => {
    const record = records([[0, 1, 1n]]);
    record[offset] = record[offset]! ^ 1;
    await handle.writeFile(record);
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(record);
  });

  it.each([1, 15, 47])("holds an interrupted %i-byte append without truncation", async length => {
    const partial = Buffer.concat([records([[0, 1, 1n]]), Buffer.alloc(length)]);
    await handle.writeFile(partial);
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow("partial");
    expect(await fs.readFile(file)).toEqual(partial);
  });

  it.each([[1, 5 * 48], [65_536, 4 * 65_536 * 48 + 48]])("bounds replay before reading an oversized journal (%i entries)", async (count, size) => {
    await handle.truncate(size);
    const read = vi.spyOn(handle, "read");
    await expect(ForgeDisposableRemovalJournal.open(handle, count, binding)).rejects.toThrow("bound");
    expect(read).not.toHaveBeenCalled();
    expect((await handle.stat()).size).toBe(size);
  });

  it.each([0o644, 0o400, 0o4600])("rejects journal mode %o", async mode => {
    await handle.chmod(mode);
    await expect(ForgeDisposableRemovalJournal.create(handle, 1, binding)).rejects.toThrow("owned private");
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow("owned private");
  });

  it("rejects a hard-linked journal", async () => {
    await fs.link(file, path.join(root, "other"));
    await expect(ForgeDisposableRemovalJournal.create(handle, 1, binding)).rejects.toThrow("owned private");
  });

  it("rejects a directory descriptor", async () => {
    const directory = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY);
    handles.push(directory);
    await expect(ForgeDisposableRemovalJournal.open(directory, 1, binding)).rejects.toThrow("owned private");
  });

  it("rejects another owner even on a regular private file", async () => {
    const stat = await handle.stat({ bigint: true });
    vi.spyOn(handle, "stat").mockResolvedValue(Object.assign(stat, { uid: stat.uid + 1n }) as never);
    await expect(ForgeDisposableRemovalJournal.create(handle, 1, binding)).rejects.toThrow("owned private");
  });

  it("rejects invalid appends without advancing memory or bytes", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 2, binding);
    for (const index of [-1, 2, 0.5, NaN]) await expect(journal.append(index, "claiming", 1n)).rejects.toThrow("index");
    for (const value of ["", "1.5", "1e9", " 1", "1".repeat(100), String(-(2n ** 63n) - 1n), String(2n ** 63n)]) {
      await expect(journal.append(0, "claiming", value)).rejects.toThrow("ctime");
    }
    await expect(journal.append(0, "unknown" as Exclude<DisposableRemovalPhase, "pending">, 1n)).rejects.toThrow("phase");
    await expect(journal.append(0, "claimed", 1n)).rejects.toThrow("transition");
    expect((await handle.stat()).size).toBe(0);
    await journal.append(0, "claiming", 1n);
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("transition");
    await expect(journal.append(0, "claimed", 2n)).rejects.toThrow("ctime");
    await journal.append(0, "claimed", 1n);
    await expect(journal.append(0, "purging", 1n)).rejects.toThrow("all entries");
    expect((await handle.stat()).size).toBe(2 * 48);
    expect(journal.state(0)).toEqual({ phase: "claimed", ctimeNs: "1" });
  });

  it("handles partial reads without changing the descriptor cursor", async () => {
    await handle.writeFile(records([[0, 1, 1n], [0, 2, 1n]]));
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(((buffer: Buffer, offset: number, length: number, position: number) => read(buffer, offset, Math.min(7, length), position)) as never);
    expect((await ForgeDisposableRemovalJournal.open(handle, 1, binding)).state(0)).toEqual({ phase: "claimed", ctimeNs: "1" });
    const byte = Buffer.alloc(1);
    expect((await handle.read(byte, 0, 1, null)).bytesRead).toBe(0);
  });

  it("rejects an unexpected end while replaying", async () => {
    await handle.writeFile(records([[0, 1, 1n]]));
    vi.spyOn(handle, "read").mockResolvedValue({ bytesRead: 0, buffer: Buffer.alloc(0) } as never);
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow("end");
  });

  it("handles partial writes and fsyncs each completed record before advancing state", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    const write = handle.write.bind(handle);
    vi.spyOn(handle, "write").mockImplementation(((buffer: Buffer, offset: number, length: number, position: number) => write(buffer, offset, Math.min(7, length), position)) as never);
    const sync = vi.spyOn(handle, "sync");
    await journal.append(0, "claiming", 3n);
    expect(sync).toHaveBeenCalledOnce();
    expect(await fs.readFile(file)).toEqual(records([[0, 1, 3n]]));
    expect(journal.state(0)).toEqual({ phase: "claiming", ctimeNs: "3" });
  });

  it("exposes no append state until sync completes and rejects concurrent appends", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    let finish!: () => void;
    let entered!: () => void;
    const syncing = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(handle, "sync").mockImplementation(async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); });
    const first = journal.append(0, "claiming", 1n);
    await syncing;
    expect(journal.state(0)).toEqual({ phase: "pending" });
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("one append");
    finish();
    await first;
    expect(journal.state(0).phase).toBe("claiming");
  });

  it("holds a failed fsync without exposing state or permitting a retry", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    vi.spyOn(handle, "sync").mockRejectedValue(new Error("disk sync failure"));
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("disk sync failure");
    expect(journal.state(0)).toEqual({ phase: "pending" });
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("held");
    expect((await handle.stat()).size).toBe(48);
  });

  it("leaves an interrupted write intact and makes its instance unusable", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    const write = handle.write.bind(handle);
    vi.spyOn(handle, "write").mockImplementationOnce(((buffer: Buffer, offset: number, _length: number, position: number) => write(buffer, offset, 7, position)) as never)
      .mockRejectedValue(new Error("disk write failure"));
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("disk write failure");
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("held");
    expect(journal.state(0)).toEqual({ phase: "pending" });
    expect((await handle.stat()).size).toBe(7);
    await expect(ForgeDisposableRemovalJournal.open(await reopen(), 1, binding)).rejects.toThrow("partial");
  });

  it("rejects a stalled write instead of spinning", async () => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    vi.spyOn(handle, "write").mockResolvedValue({ bytesWritten: 0, buffer: Buffer.alloc(0) } as never);
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("progress");
    await expect(journal.append(0, "claiming", 1n)).rejects.toThrow("held");
  });

  it.each(["append", "truncate", "rewrite", "chmod", "link"])("holds external journal mutation by %s before the next append", async mutation => {
    const journal = await ForgeDisposableRemovalJournal.create(handle, 1, binding);
    await journal.append(0, "claiming", 1n);
    if (mutation === "append") await fs.appendFile(file, "unknown");
    if (mutation === "truncate") await handle.truncate(0);
    if (mutation === "rewrite") await handle.write(Buffer.from("changed"), 0, 7, 0);
    if (mutation === "chmod") await handle.chmod(0o644);
    if (mutation === "link") await fs.link(file, path.join(root, "new-link"));
    const before = await fs.readFile(file);
    await expect(journal.append(0, "claimed", 1n)).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(before);
    expect(journal.state(0).phase).toBe("claiming");
    await expect(journal.append(0, "claimed", 1n)).rejects.toThrow("held");
  });

  it("detects a journal changing during replay", async () => {
    await handle.writeFile(records([[0, 1, 1n]]));
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce(async (...args: any[]) => {
      const result = await (read as any)(...args);
      await handle.write(Buffer.from("x"), 0, 1, 0);
      return result;
    });
    await expect(ForgeDisposableRemovalJournal.open(handle, 1, binding)).rejects.toThrow("changed");
  });

  it.each(["create", "open"] as const)("requires a successful fsync when opening with %s", async operation => {
    vi.spyOn(handle, "sync").mockRejectedValue(new Error("sync failed"));
    await expect(ForgeDisposableRemovalJournal[operation](handle, 1, binding)).rejects.toThrow("sync failed");
    expect((await handle.stat()).size).toBe(0);
  });
});
