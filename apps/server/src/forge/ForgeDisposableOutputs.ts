import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { DirectoryIdentity } from "../directoryIdentity.js";
import { openOwnedDirectoryNoFollow, type OwnedDirectory } from "../jsonStateFile.js";

interface DisposableEntry {
  path: string;
  kind: "file" | "directory";
  fingerprint: string;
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
      if (!entry || Object.keys(entry).length !== 3 || !safePath(entry.path) || entry.path !== output.path && !entry.path.startsWith(`${output.path}/`) ||
        entry.kind !== "file" && entry.kind !== "directory" || !validFingerprint(entry.fingerprint) || contents.has(entry.path) || ++entries > maxEntries) return false;
      contents.set(entry.path, entry);
    }
    if (!contents.has(output.path)) return false;
    for (const entry of contents.values()) {
      if (entry.path !== output.path && contents.get(path.posix.dirname(entry.path))?.kind !== "directory") return false;
    }
    bytes += Buffer.byteLength(JSON.stringify(output)) + 1;
    if (bytes > maxInventoryBytes) return false;
  }
  return [...roots].every(root => !selectedAncestor(root, roots));
}

/** Verify all surviving outputs before deleting any exact inventory entry. Missing entries permit resumption. */
export async function removeDisposableOutputs(identity: DirectoryIdentity, outputs: DisposableOutput[], protectedPaths: string[], signal?: AbortSignal): Promise<void> {
  if (!isDisposableOutputs(outputs)) throw preserved("has an invalid recorded inventory");
  if (!Array.isArray(protectedPaths) || protectedPaths.some(relative => !safeProtectedPath(relative))) throw preserved("has invalid protected paths");
  const protectedRoots = new Set(protectedPaths);
  const disposableRoots = new Set(outputs.map(output => output.path));
  const retainedAbove = outputs.find(output => protectedRoots.has(output.path) || selectedAncestor(output.path, protectedRoots));
  const retainedBelow = protectedPaths.map(relative => selectedAncestor(relative, disposableRoots)).find(Boolean);
  if (retainedAbove || retainedBelow) throw preserved(`overlaps retained content at ${JSON.stringify(retainedAbove?.path ?? retainedBelow)}`);
  const budget = new InspectionBudget(signal);
  const root = await openOwnedDirectoryNoFollow(path.dirname(identity.path), identity.path, "Disposable output checkout", identity);
  try {
    const verified = new Map<string, BigIntStats>();
    const current = await inspectOutputs(root, outputs.map(output => output.path), budget, true, verified);
    for (const [index, output] of current.entries()) {
      const expected = outputs[index]!;
      const parents = new Map(expected.parents.map(parent => [parent.path, parent.fingerprint]));
      const contents = new Map(expected.contents.map(entry => [entry.path, entry]));
      for (const parent of output.parents) {
        if (parents.get(parent.path) !== parent.fingerprint) throw preserved(`parent changed at ${JSON.stringify(parent.path)}`);
      }
      for (const entry of output.contents) {
        const authorized = contents.get(entry.path);
        if (!authorized || authorized.kind !== entry.kind || authorized.fingerprint !== entry.fingerprint)
          throw preserved(`contents changed at ${JSON.stringify(entry.path)}`);
      }
    }
    await root.assertCurrent();
    for (const output of outputs) await removeOutput(root, output, verified, budget);
    await root.assertCurrent();
    budget.check();
  } finally { await root.close(); }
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

async function inspectOutputs(root: OwnedDirectory, paths: string[], budget: InspectionBudget, allowMissing: boolean, verified?: Map<string, BigIntStats>): Promise<DisposableOutput[]> {
  const outputs: DisposableOutput[] = [];
  for (const relative of paths) {
    await withParents(root, relative, budget, allowMissing, async (target, parents, assertParents) => {
      const output: DisposableOutput = { path: relative, parents: parents.map(parent => ({ path: parent.relative, fingerprint: fingerprint(parent.stat) })), contents: [] };
      budget.metadata({ path: output.path, parents: output.parents });
      if (target) await inspectEntry(root, target, relative, budget, allowMissing, assertParents, (entry, stat) => { output.contents.push(entry); verified?.set(entry.path, stat); });
      await assertParents();
      outputs.push(output);
    });
  }
  return outputs;
}

async function inspectEntry(root: OwnedDirectory, target: string, relative: string, budget: InspectionBudget, allowMissing: boolean,
  assertParents: () => Promise<void>, record: (entry: DisposableEntry, stat: BigIntStats) => void): Promise<void> {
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
      for (const name of names) await inspectEntry(root, `${directory}/${name}`, `${relative}/${name}`, budget, allowMissing, assertDirectory, record);
      if (JSON.stringify(names) !== JSON.stringify(await directoryNames(directory, relative, budget))) throw preserved(`contents changed at ${JSON.stringify(relative)}`);
    } else content = await hashFile(handle, before, relative, budget);
    assertSameEntry(before, await handle.stat({ bigint: true }), relative);
    assertSameEntry(before, await fs.lstat(target, { bigint: true }), relative);
    await assertParents();
    const entry: DisposableEntry = { path: relative, kind: before.isDirectory() ? "directory" : "file", fingerprint: fingerprint(before, content) };
    budget.entry(entry);
    record(entry, before);
  } finally { await handle.close(); }
}

async function removeOutput(root: OwnedDirectory, output: DisposableOutput, verified: Map<string, BigIntStats>, budget: InspectionBudget): Promise<void> {
  const expectedParents = new Map(output.parents.map(parent => [parent.path, parent.fingerprint]));
  const expected = new Map(output.contents.map(entry => [entry.path, entry]));
  await withParents(root, output.path, budget, true, async (target, parents, assertParents) => {
    for (const parent of parents) if (expectedParents.get(parent.relative) !== fingerprint(parent.stat)) throw preserved(`parent changed at ${JSON.stringify(parent.relative)}`);
    if (!target) return;
    const remove = async (currentTarget: string, relative: string, assertAncestors: () => Promise<void>): Promise<void> => {
      budget.check();
      const before = await optionalStat(currentTarget, true);
      if (!before) return;
      requireSupported(before, root, relative);
      const authorized = expected.get(relative);
      const inspected = verified.get(relative);
      if (!authorized || !inspected) throw preserved(`new contents appeared at ${JSON.stringify(relative)}`);
      assertSameEntry(inspected, before, relative, before.isDirectory());
      const handle = await fs.open(currentTarget, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (before.isDirectory() ? constants.O_DIRECTORY : 0));
      try {
        assertSameEntry(before, await handle.stat({ bigint: true }), relative);
        if (before.isDirectory()) {
          if (authorized.kind !== "directory" || authorized.fingerprint !== fingerprint(before)) throw preserved(`directory changed at ${JSON.stringify(relative)}`);
          const directory = `/proc/self/fd/${handle.fd}`;
          const assertDirectory = async () => { await assertAncestors(); assertSameEntry(before, await fs.lstat(currentTarget, { bigint: true }), relative, true); };
          for (const name of await directoryNames(directory, relative, budget)) await remove(`${directory}/${name}`, `${relative}/${name}`, assertDirectory);
          await assertDirectory();
          if ((await directoryNames(directory, relative, budget)).length) throw preserved(`new contents appeared at ${JSON.stringify(relative)}`);
          await fs.rmdir(currentTarget);
        } else {
          if (authorized.kind !== "file") throw preserved(`file changed at ${JSON.stringify(relative)}`);
          await assertAncestors();
          assertSameEntry(before, await handle.stat({ bigint: true }), relative);
          assertSameEntry(before, await fs.lstat(currentTarget, { bigint: true }), relative);
          budget.check();
          await fs.unlink(currentTarget);
        }
      } finally { await handle.close(); }
    };
    await remove(target, output.path, assertParents);
  });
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

function fingerprint(stat: BigIntStats, content?: string): string {
  // The owned root proves filesystem identity; device numbers can change after remount.
  // Removing recorded children changes directory times, size and link count.
  const metadata = [stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid,
    ...(stat.isDirectory() ? [] : [stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs])].map(String);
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
