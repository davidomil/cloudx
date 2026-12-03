import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isDurableDirectoryIdentity, type DirectoryIdentity } from "../directoryIdentity.js";
import { openOwnedDirectoryNoFollow, requireSafeDirectory, type OwnedDirectory } from "../jsonStateFile.js";

import { DisposableRemovalHelper, type DisposableRemovalMetadata } from "./ForgeDisposableRemovalHelper.js";
import { ForgeDisposableRemovalJournal } from "./ForgeDisposableRemovalJournal.js";

interface DisposableEntry {
  path: string;
  kind: "file" | "directory";
  fingerprint: string;
  sha256?: string;
}

export interface DisposableOutput {
  path: string;
  parents: Array<{ path: string; fingerprint: string }>;
  contents: DisposableEntry[];
}

const maxEntries = 65_536;
const maxReadBytes = 512 * 1024 * 1024;
const maxInventoryBytes = 16 * 1024 * 1024;
const maxDurationMs = 60_000;

/** A disposition authorizes exact existing contents, never a directory name. */
export async function captureDisposableOutputs(identity: DirectoryIdentity, paths: string[], signal?: AbortSignal): Promise<DisposableOutput[]> {
  const roots = selectionRoots(paths);
  const budget = new InspectionBudget(signal);
  const root = await openOwnedDirectoryNoFollow(path.dirname(identity.path), identity.path, "Disposable output checkout", identity);
  try {
    const outputs = await inspectOutputs(root, roots, budget, false);
    if (!isDisposableOutputs(outputs)) throw preserved("captured inventory exceeds the safe serialized bounds");
    await root.assertCurrent();
    budget.check();
    return outputs;
  } finally { await root.close(); }
}

export function isDisposableOutputs(value: unknown): value is DisposableOutput[] {
  if (!Array.isArray(value) || value.length > maxEntries) return false;
  let entries = 0;
  let bytes = 2;
  const roots = new Set<string>();
  for (const output of value) {
    if (!output || !safePath(output.path) || roots.has(output.path) || !Array.isArray(output.parents) || !Array.isArray(output.contents) || !output.contents.length) return false;
    if (Object.keys(output).length !== 3) return false;
    roots.add(output.path);
    const parts = output.path.split("/");
    if (output.parents.length !== parts.length - 1 || output.parents.some((parent: unknown, index: number) => {
      const entry = parent as { path?: unknown; fingerprint?: unknown } | null;
      return !entry || Object.keys(entry).length !== 2 || entry.path !== parts.slice(0, index + 1).join("/") || !validFingerprint(entry.fingerprint);
    })) return false;
    const contents = new Map<string, DisposableEntry>();
    for (const entry of output.contents) {
      if (!entry || Object.keys(entry).length !== (entry.kind === "file" ? 4 : 3) || (entry.kind === "file" ? !validFingerprint(entry.sha256) : entry.sha256 !== undefined) || !safePath(entry.path) || entry.path !== output.path && !entry.path.startsWith(`${output.path}/`) ||
        entry.kind !== "file" && entry.kind !== "directory" || !validFingerprint(entry.fingerprint) || contents.has(entry.path) || ++entries > maxEntries) return false;
      contents.set(entry.path, entry);
    }
    if (!contents.has(output.path)) return false;
    const positions = new Map(output.contents.map((entry: DisposableEntry, index: number) => [entry.path, index]));
    for (const entry of contents.values()) {
      const parent = path.posix.dirname(entry.path);
      if (entry.path !== output.path && (contents.get(parent)?.kind !== "directory" || positions.get(entry.path)! > positions.get(parent)!)) return false;
    }
    bytes += Buffer.byteLength(JSON.stringify(output)) + 1;
    if (bytes > maxInventoryBytes) return false;
  }
  return [...roots].every(root => !selectedAncestor(root, roots));
}

export interface DisposableRemovalReceipt {
  stagePath: string;
  bindingSha256: string;
  state: "creating" | "ready" | "held" | "removed";
  directory?: DirectoryIdentity;
  journal?: { ino: string; birthtimeNs: string };
  reason?: string;
}

export interface DisposableRemovalOwner {
  rootPath: string;
  stageParent: string;
  workerId: string;
  attemptId: string;
  commitSha: string;
  receipt?: DisposableRemovalReceipt;
  save(receipt: DisposableRemovalReceipt): Promise<void>;
}

export function isDisposableRemovalReceipt(value: unknown, stageParent: string): value is DisposableRemovalReceipt {
  if (!value || typeof value !== "object") return false;
  const item = value as DisposableRemovalReceipt;
  return Object.keys(item).every(key => ["stagePath", "bindingSha256", "state", "directory", "journal", "reason"].includes(key)) &&
    typeof item.stagePath === "string" && path.dirname(item.stagePath) === stageParent && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(path.basename(item.stagePath)) &&
    validFingerprint(item.bindingSha256) && ["creating", "ready", "held", "removed"].includes(item.state) &&
    (item.reason === undefined || typeof item.reason === "string" && item.reason.length <= 4096) &&
    (item.directory === undefined || Boolean(item.directory && typeof item.directory === "object") && item.directory.path === item.stagePath && typeof item.directory.dev === "string" && typeof item.directory.ino === "string" && /^\d+$/u.test(item.directory.dev) && /^\d+$/u.test(item.directory.ino) && isDurableDirectoryIdentity(item.directory.durable)) &&
    (item.journal === undefined || Boolean(item.journal && typeof item.journal === "object") && Object.keys(item.journal).length === 2 && typeof item.journal.ino === "string" && typeof item.journal.birthtimeNs === "string" && /^\d+$/u.test(item.journal.ino) && /^\d+$/u.test(item.journal.birthtimeNs)) &&
    (item.state === "creating" || item.state === "held" || Boolean(item.directory && item.journal));
}

/** Claim source entries atomically. Only verified occupants of private slots can be purged. */
export async function removeDisposableOutputs(identity: DirectoryIdentity, outputs: DisposableOutput[], protectedPaths: string[], owner: DisposableRemovalOwner, signal?: AbortSignal): Promise<void> {
  if (!isDisposableOutputs(outputs)) throw preserved("has an invalid recorded inventory");
  if (!Array.isArray(protectedPaths) || protectedPaths.some(relative => !safeProtectedPath(relative))) throw preserved("has invalid protected paths");
  const protectedRoots = new Set(protectedPaths);
  const disposableRoots = new Set(outputs.map(output => output.path));
  const retainedAbove = outputs.find(output => protectedRoots.has(output.path) || selectedAncestor(output.path, protectedRoots));
  const retainedBelow = protectedPaths.map(relative => selectedAncestor(relative, disposableRoots)).find(Boolean);
  if (retainedAbove || retainedBelow) throw preserved(`overlaps retained content at ${JSON.stringify(retainedAbove?.path ?? retainedBelow)}`);
  const budget = new InspectionBudget(signal);
  if (!outputs.length) return;
  const bindingSha256 = createHash("sha256").update(JSON.stringify([owner.workerId, owner.attemptId, owner.commitSha, identity, outputs])).digest("hex");
  let receipt = owner.receipt;
  if (receipt && (!isDisposableRemovalReceipt(receipt, owner.stageParent) || receipt.bindingSha256 !== bindingSha256)) throw preserved("removal ownership differs from its commit, attempt, checkout or disposition");
  if (receipt?.state === "held" || receipt?.state === "creating") throw preserved(`removal is held at ${JSON.stringify(receipt.stagePath)}; review its recorded source and private slots before recovery`);
  const root = await openOwnedDirectoryNoFollow(path.dirname(identity.path), identity.path, "Disposable output checkout", identity);
  let stage: OwnedDirectory | undefined;
  let stageHandle: FileHandle | undefined;
  let journalHandle: FileHandle | undefined;
  let helper: DisposableRemovalHelper | undefined;
  try {
    const entries = outputs.flatMap(output => output.contents);
    const expected = new Map(entries.map(entry => [entry.path, entry]));
    const parentProofs = new Map(outputs.flatMap(output => [...output.parents, ...output.contents.filter(entry => entry.kind === "directory")]).map(entry => [entry.path, entry.fingerprint]));
    // Metadata preflight does not reread content. Each claimed file is hashed once under its exclusive lease.
    const current = await inspectOutputs(root, outputs.map(output => output.path), budget, true, expected);
    for (const [index, output] of current.entries()) {
      const authorized = outputs[index]!;
      if (!receipt && (output.parents.length !== authorized.parents.length || output.contents.length !== authorized.contents.length)) throw preserved(`contents changed at ${JSON.stringify(output.path)}`);
      const parents = new Map(authorized.parents.map(parent => [parent.path, parent.fingerprint]));
      for (const parent of output.parents) if (parents.get(parent.path) !== parent.fingerprint) throw preserved(`parent changed at ${JSON.stringify(parent.path)}`);
      for (const entry of output.contents) if (expected.get(entry.path)?.fingerprint !== entry.fingerprint) throw preserved(`contents changed at ${JSON.stringify(entry.path)}`);
    }
    if (!receipt) {
      await requireSafeDirectory(owner.rootPath, owner.stageParent, { create: true, label: "Disposable removal owner" });
      receipt = { stagePath: path.join(owner.stageParent, randomUUID()), bindingSha256, state: "creating" };
      await owner.save(receipt);
      stage = await openOwnedDirectoryNoFollow(owner.stageParent, receipt.stagePath, "Disposable removal slots");
      journalHandle = await fs.open(`${receipt.stagePath}.journal`, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      await journalHandle.sync();
      await syncParents(owner.stageParent, owner.rootPath);
      const stat = await journalHandle.stat({ bigint: true });
      receipt = { ...receipt, state: "ready", directory: stage.identity, journal: { ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) } };
      await owner.save(receipt);
    } else {
      if (!await requireSafeDirectory(owner.rootPath, owner.stageParent, { create: false, label: "Disposable removal owner" })) throw preserved("private removal parent is missing");
      stage = await openOwnedDirectoryNoFollow(owner.stageParent, receipt.stagePath, "Disposable removal slots", receipt.directory!);
      journalHandle = await fs.open(`${receipt.stagePath}.journal`, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    const journalStat = await journalHandle.stat({ bigint: true });
    if (String(journalStat.ino) !== receipt.journal!.ino || String(journalStat.birthtimeNs) !== receipt.journal!.birthtimeNs ||
      journalStat.dev.toString() !== stage.identity.dev || !journalStat.isFile() || journalStat.nlink !== 1n || journalStat.uid !== BigInt(process.getuid!()) || (journalStat.mode & 0o777n) !== 0o600n)
      throw preserved("private removal journal ownership changed");
    const journal = await ForgeDisposableRemovalJournal.open(journalHandle, entries.length, bindingSha256);
    const stageNames = async () => directoryNames(path.dirname(stage!.childPath("unused")), "private removal slots", budget);
    const assertSlots = async () => {
      await stage!.assertCurrent();
      for (const name of await stageNames()) {
        const match = /^entry-(0|[1-9][0-9]*)$/u.exec(name);
        if (!match || Number(match[1]) >= entries.length || ["pending", "removed"].includes(journal.state(Number(match[1])).phase)) throw preserved(`unknown private slot ${JSON.stringify(name)}`);
      }
    };
    await assertSlots();
    if (receipt.state === "removed" && journal.states.some(state => state.phase !== "removed")) throw preserved("completed removal journal is inconsistent");
    for (const [index, entry] of entries.entries()) {
      budget.check();
      const slot = `entry-${index}`;
      const state = journal.state(index);
      const occupied = await optionalStat(stage.childPath(slot), true);
      if (state.phase === "removed") {
        if (occupied) throw preserved(`removed private slot reappeared at ${JSON.stringify(entry.path)}`);
        continue;
      }
      if (occupied && state.phase === "pending") throw preserved(`unclaimed private slot exists at ${JSON.stringify(entry.path)}`);
      if (occupied) continue;
      if (state.phase === "purging") { await journal.append(index, "removed", state.ctimeNs!); continue; }
      if (state.phase === "claimed") throw preserved(`claimed private slot is missing at ${JSON.stringify(entry.path)}`);
      await withParents(root, entry.path, budget, false, async (target, parents, assertParents) => {
        const before = await fs.lstat(target!, { bigint: true });
        requireSupported(before, root, entry.path);
        if (entry.fingerprint !== fingerprint(before, entry.sha256)) throw preserved(`contents changed at ${JSON.stringify(entry.path)}`);
        for (const parent of parents) if (parentProofs.get(parent.relative) !== fingerprint(parent.stat)) throw preserved(`parent changed at ${JSON.stringify(parent.relative)}`);
        if (state.phase === "pending") await journal.append(index, "claiming", before.ctimeNs);
        else if (state.ctimeNs !== String(before.ctimeNs)) throw preserved(`interrupted claim source changed at ${JSON.stringify(entry.path)}`);
        await assertParents();
        helper ??= await openHelper(stage!, signal);
        const source = /^\/proc\/self\/fd\/([0-9]+)\/([^/]+)$/u.exec(target!);
        if (!source) throw preserved("source parent descriptor is unavailable");
        await helper.claim(Number(source[1]), source[2]!, slot);
        await assertParents();
        await stage!.assertCurrent();
        await journal.append(index, "claimed", before.ctimeNs);
      });
    }
    // Claims are non-destructive. A bad last occupant or lease leaves every private slot available for recovery.
    await assertSourcesAbsent(root, outputs, budget);
    await assertSlots();
    if (!helper) {
      stageHandle = await fs.open(`${path.dirname(stage.childPath("unused"))}/.`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      helper = await DisposableRemovalHelper.open(stageHandle, signal);
    }
    for (const [index, entry] of entries.entries()) {
      const state = journal.state(index);
      if (state.phase === "removed") continue;
      const stat = await fs.lstat(stage.childPath(`entry-${index}`), { bigint: true });
      requireSupported(stat, root, entry.path);
      if (entry.kind === "directory") {
        if (!stat.isDirectory() || entry.fingerprint !== fingerprint(stat) || (await directoryNames(stage.childPath(`entry-${index}`), entry.path, budget)).length) throw preserved(`claimed directory changed at ${JSON.stringify(entry.path)}`);
      } else {
        if (!stat.isFile()) throw preserved(`claimed file changed at ${JSON.stringify(entry.path)}`);
        await helper.lease(`entry-${index}`);
      }
      if (state.phase === "claiming") await journal.append(index, "claimed", state.ctimeNs!);
    }
    const verified = new Map<number, DisposableRemovalMetadata>();
    for (const [index, entry] of entries.entries()) {
      const state = journal.state(index);
      if (state.phase === "removed") continue;
      const stat = await fs.lstat(stage.childPath(`entry-${index}`), { bigint: true });
      let sha256: string | undefined;
      if (entry.kind === "file") {
        budget.requireReadable(stat.size);
        const inspection = await helper.inspect(`entry-${index}`);
        budget.read(Number(stat.size));
        sha256 = inspection.sha256;
        if (Object.entries(metadata(stat)).some(([key, value]) => inspection.metadata[key as keyof DisposableRemovalMetadata] !== value)) throw preserved(`claimed metadata changed at ${JSON.stringify(entry.path)}`);
      }
      if (entry.fingerprint !== fingerprint(stat, sha256, BigInt(state.ctimeNs!))) throw preserved(`claimed contents changed at ${JSON.stringify(entry.path)}`);
      verified.set(index, metadata(stat));
    }
    await helper.assertLeases();
    for (const [index, entry] of entries.entries()) {
      const state = journal.state(index);
      if (state.phase === "removed") continue;
      budget.check();
      await root.assertCurrent();
      await stage.assertCurrent();
      await helper.assertLeases();
      if (state.phase !== "purging") await journal.append(index, "purging", state.ctimeNs!);
      await helper.purge(`entry-${index}`, entry.kind, verified.get(index)!);
      await journal.append(index, "removed", state.ctimeNs!);
    }
    await assertSlots();
    await assertSourcesAbsent(root, outputs, budget);
    receipt = { ...receipt, state: "removed" };
    await owner.save(receipt);
  } catch (error) {
    if (receipt && !signal?.aborted) {
      receipt = { ...receipt, state: "held", reason: String(error).slice(0, 4096) };
      await owner.save(receipt);
    }
    throw new Error(`${String(error)} Private removal state: ${receipt?.stagePath ?? "not created"}. Source successors and surviving slots were preserved.`, { cause: error });
  } finally {
    await helper?.close();
    await stageHandle?.close();
    await journalHandle?.close();
    await stage?.close();
    await root.close();
  }
}

async function openHelper(stage: OwnedDirectory, signal?: AbortSignal): Promise<DisposableRemovalHelper> {
  const handle = await fs.open(`${path.dirname(stage.childPath("unused"))}/.`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { return await DisposableRemovalHelper.open(handle, signal); }
  finally { await handle.close(); }
}

async function assertSourcesAbsent(root: OwnedDirectory, outputs: DisposableOutput[], budget: InspectionBudget): Promise<void> {
  for (const output of outputs) await withParents(root, output.path, budget, true, async (target, parents) => {
    if (parents.length !== output.parents.length || parents.some((parent, index) => fingerprint(parent.stat) !== output.parents[index]!.fingerprint)) throw preserved(`parent changed at ${JSON.stringify(output.path)}`);
    if (target && await optionalStat(target, true)) throw preserved(`source successor appeared at ${JSON.stringify(output.path)}`);
  });
}

function metadata(stat: BigIntStats): DisposableRemovalMetadata {
  return Object.fromEntries(["ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"].map(key => [key, String(stat[key as keyof BigIntStats])])) as unknown as DisposableRemovalMetadata;
}

async function syncParents(directory: string, root: string): Promise<void> {
  for (let current = directory;; current = path.dirname(current)) {
    const handle = await fs.open(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
    if (current === root) break;
    if (path.dirname(current) === current || !current.startsWith(`${root}/`)) throw preserved("private owner escaped its data directory");
  }
}

class InspectionBudget {
  private readonly started = performance.now();
  private entries = 0;
  private bytes = 0;
  private inventoryBytes = 2;
  readonly buffer = Buffer.alloc(64 * 1024);

  constructor(private readonly signal?: AbortSignal) { this.check(); }

  check(): void {
    this.signal?.throwIfAborted();
    if (performance.now() - this.started > maxDurationMs) throw preserved("inspection exceeded 60 seconds");
  }

  entry(entry: DisposableEntry): void {
    this.check();
    if (++this.entries > maxEntries) throw preserved("inventory exceeds 65536 entries");
    this.metadata(entry);
  }

  requireReadable(bytes: bigint): void {
    this.check();
    if (bytes < 0n || bytes > BigInt(maxReadBytes - this.bytes)) throw preserved("inspection exceeds 512 MiB");
  }

  metadata(value: unknown): void {
    this.inventoryBytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (this.inventoryBytes > maxInventoryBytes) throw preserved("inventory exceeds 16 MiB");
  }

  read(bytes: number): void {
    this.check();
    this.bytes += bytes;
    if (this.bytes > maxReadBytes) throw preserved("inspection exceeds 512 MiB");
  }
}

interface ParentHandle {
  handle: FileHandle;
  target: string;
  stat: BigIntStats;
  relative: string;
}

async function withParents<T>(root: OwnedDirectory, relative: string, budget: InspectionBudget, allowMissing: boolean,
  visit: (target: string | undefined, parents: ParentHandle[], assertParents: () => Promise<void>) => Promise<T>): Promise<T> {
  const opened: ParentHandle[] = [];
  const parts = relative.split("/");
  let target: string | undefined = root.childPath(parts[0]!);
  const assertParents = async () => {
    budget.check();
    await root.assertCurrent();
    for (const parent of opened) assertSameEntry(parent.stat, await fs.lstat(parent.target, { bigint: true }), parent.relative, true);
    budget.check();
  };
  try {
    for (let index = 1; index < parts.length; index++) {
      budget.check();
      const stat = await optionalStat(target!, allowMissing);
      if (!stat) { target = undefined; break; }
      requireDirectory(stat, root, parts.slice(0, index).join("/"));
      const handle = await fs.open(target!, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const parent = { handle, target: target!, stat, relative: parts.slice(0, index).join("/") };
      opened.push(parent);
      assertSameEntry(stat, await handle.stat({ bigint: true }), parent.relative);
      await directoryNames(`/proc/self/fd/${handle.fd}`, parent.relative, budget, false);
      target = `/proc/self/fd/${handle.fd}/${parts[index]}`;
    }
    await assertParents();
    return await visit(target, opened, assertParents);
  } finally { for (const parent of opened.reverse()) await parent.handle.close(); }
}

async function inspectOutputs(root: OwnedDirectory, paths: string[], budget: InspectionBudget, allowMissing: boolean, expected?: Map<string, DisposableEntry>): Promise<DisposableOutput[]> {
  const outputs: DisposableOutput[] = [];
  for (const relative of paths) {
    await withParents(root, relative, budget, allowMissing, async (target, parents, assertParents) => {
      const output: DisposableOutput = { path: relative, parents: parents.map(parent => ({ path: parent.relative, fingerprint: fingerprint(parent.stat) })), contents: [] };
      budget.metadata({ path: output.path, parents: output.parents });
      if (target) await inspectEntry(root, target, relative, budget, allowMissing, assertParents, entry => { output.contents.push(entry); }, expected);
      await assertParents();
      outputs.push(output);
    });
  }
  return outputs;
}

async function inspectEntry(root: OwnedDirectory, target: string, relative: string, budget: InspectionBudget, allowMissing: boolean,
  assertParents: () => Promise<void>, record: (entry: DisposableEntry, stat: BigIntStats) => void, expected?: Map<string, DisposableEntry>): Promise<void> {
  budget.check();
  if (!safePath(relative)) throw preserved(`has an unsafe or excessive path at ${JSON.stringify(relative)}`);
  const before = await optionalStat(target, allowMissing);
  if (!before) return;
  requireSupported(before, root, relative);
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (before.isDirectory() ? constants.O_DIRECTORY : 0));
  try {
    assertSameEntry(before, await handle.stat({ bigint: true }), relative);
    let content: string | undefined;
    if (before.isDirectory()) {
      const directory = `/proc/self/fd/${handle.fd}`;
      const names = await directoryNames(directory, relative, budget);
      const assertDirectory = async () => { await assertParents(); assertSameEntry(before, await fs.lstat(target, { bigint: true }), relative, true); };
      for (const name of names) await inspectEntry(root, `${directory}/${name}`, `${relative}/${name}`, budget, allowMissing, assertDirectory, record, expected);
      if (JSON.stringify(names) !== JSON.stringify(await directoryNames(directory, relative, budget))) throw preserved(`contents changed at ${JSON.stringify(relative)}`);
    } else content = expected ? expected.get(relative)?.sha256 : await hashFile(handle, before, relative, budget);
    assertSameEntry(before, await handle.stat({ bigint: true }), relative);
    assertSameEntry(before, await fs.lstat(target, { bigint: true }), relative);
    await assertParents();
    const entry: DisposableEntry = { path: relative, kind: before.isDirectory() ? "directory" : "file", fingerprint: fingerprint(before, content), ...(content ? { sha256: content } : {}) };
    budget.entry(entry);
    record(entry, before);
  } finally { await handle.close(); }
}

async function hashFile(handle: FileHandle, before: BigIntStats, relative: string, budget: InspectionBudget): Promise<string> {
  budget.requireReadable(before.size);
  const hash = createHash("sha256");
  let bytes = 0n;
  while (bytes < before.size) {
    budget.check();
    const { bytesRead } = await handle.read(budget.buffer, 0, Math.min(budget.buffer.length, Number(before.size - bytes)), null);
    if (!bytesRead) break;
    budget.read(bytesRead);
    bytes += BigInt(bytesRead);
    if (bytes > before.size) throw preserved(`file grew while reading ${JSON.stringify(relative)}`);
    hash.update(budget.buffer.subarray(0, bytesRead));
  }
  if (bytes !== before.size) throw preserved(`file changed while reading ${JSON.stringify(relative)}`);
  return hash.digest("hex");
}

async function directoryNames(directory: string, relative: string, budget: InspectionBudget, requireSafeNames = true): Promise<string[]> {
  budget.check();
  const names: string[] = [];
  const handle = await fs.opendir(directory, { encoding: "latin1", bufferSize: 64 });
  try {
    for (;;) {
      budget.check();
      const entry = await handle.read();
      if (!entry) break;
      const raw = Buffer.from(entry.name, "latin1");
      const name = raw.toString("utf8");
      if (name === ".git") throw preserved(`contains repository history at ${JSON.stringify(relative)}`);
      if (requireSafeNames && (!Buffer.from(name).equals(raw) || !safePath(name))) throw preserved(`has an unsafe file name under ${JSON.stringify(relative)}`);
      if (names.length >= maxEntries) throw preserved(`directory exceeds 65536 entries at ${JSON.stringify(relative)}`);
      names.push(name);
    }
  } finally { await handle.close(); }
  if (["HEAD", "objects", "refs"].every(name => names.includes(name))) throw preserved(`contains repository history at ${JSON.stringify(relative)}`);
  return names.sort();
}

function fingerprint(stat: BigIntStats, content?: string, ctimeNs = stat.ctimeNs): string {
  // The owned root proves filesystem identity; device numbers can change after remount.
  // Removing recorded children changes directory times, size and link count.
  const metadata = [stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid,
    ...(stat.isDirectory() ? [] : [stat.nlink, stat.size, stat.mtimeNs, ctimeNs])].map(String);
  return createHash("sha256").update(JSON.stringify([metadata, content])).digest("hex");
}

function requireDirectory(stat: BigIntStats, root: OwnedDirectory, relative: string): void {
  if (!stat.isDirectory() || stat.dev.toString() !== root.identity.dev) throw preserved(`parent is not a directory on the owned filesystem at ${JSON.stringify(relative)}`);
}

function requireSupported(stat: BigIntStats, root: OwnedDirectory, relative: string): void {
  if (stat.dev.toString() !== root.identity.dev) throw preserved(`crosses a filesystem boundary at ${JSON.stringify(relative)}`);
  if (!stat.isDirectory() && !stat.isFile() || stat.isFile() && stat.nlink !== 1n) throw preserved(`contains a link or special file at ${JSON.stringify(relative)}`);
}

function assertSameEntry(before: BigIntStats, after: BigIntStats, relative: string, allowChildRemoval = false): void {
  if (before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs || before.mode !== after.mode ||
    before.uid !== after.uid || before.gid !== after.gid || !allowChildRemoval && (before.nlink !== after.nlink || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs))
    throw preserved(`identity or contents changed at ${JSON.stringify(relative)}`);
}

async function optionalStat(target: string, allowMissing: boolean): Promise<BigIntStats | undefined> {
  try { return await fs.lstat(target, { bigint: true }); }
  catch (error) { if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function selectionRoots(paths: string[]): string[] {
  if (!Array.isArray(paths) || paths.length > maxEntries || paths.some(relative => !safePath(relative))) throw preserved("requires safe repository-relative paths without Git metadata");
  return collapseRoots(paths);
}

function collapseRoots(paths: string[]): string[] {
  const roots = new Set(paths);
  return [...roots].filter(relative => !selectedAncestor(relative, roots)).sort();
}

function selectedAncestor(relative: string, roots: Set<string>): string | undefined {
  for (let separator = relative.indexOf("/"); separator !== -1; separator = relative.indexOf("/", separator + 1)) {
    const parent = relative.slice(0, separator);
    if (roots.has(parent)) return parent;
  }
  return undefined;
}

function safeProtectedPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0") && !value.includes("\\") &&
    !/^[a-z]:/iu.test(value) && !path.posix.isAbsolute(value) && value.split("/").every(part => part && part !== "." && part !== "..");
}

function safePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\\") && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) &&
    !/^[a-z]:/iu.test(value) && !path.posix.isAbsolute(value) && path.posix.normalize(value) === value && value.split("/").every(part => !["", ".", "..", ".git"].includes(part));
}
function validFingerprint(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function preserved(reason: string): Error { return new Error(`Disposable output ${reason}; its contents were preserved. Review the explicit disposition before retrying.`); }
