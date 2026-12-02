import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { Header, Parser, type EntryData, type ParseEvent } from "tar";
import type { DisposableResource, ForgeEvidenceManifest, ForgeResourceEvidence } from "@cloudx/shared";
import { JsonStateFile, requireSafeDirectory } from "../jsonStateFile.js";
import { isForgeDependencyOrBuildPath, isGeneratedForgePath } from "./ForgeGeneratedArtifacts.js";
import { evidenceLinkContents, ForgeEvidenceFiles, maxEvidenceBytes, maxEvidenceFiles, maxEvidenceCollectionBytes, maxEvidenceCollectionFiles } from "./ForgeEvidenceFiles.js";
import { retainForgeArchive, retainForgeArchiveStream } from "./ForgeArchiveAccess.js";

export type EvidenceSink = (filePath: string, data: AsyncIterable<Uint8Array>, expectedBytes: number, symbolicLink?: string) => Promise<void>;
export type ContainerEvidenceSource = (write: EvidenceSink) => Promise<void>;
interface EvidenceArchive { manifest: ForgeEvidenceManifest; contents?: Record<string, string> }
const namespace = "forge-evidence";
const legacyMaxEvidenceBytes = 16 * 1024 * 1024;
// Observed generated archives reach 265,222,144 serialized bytes; retain headroom
// without allowing the larger byte budget to expand empty-header work.
const maxGeneratedArchiveBytes = 512 * 1024 * 1024;
const maxGeneratedArchiveEntries = 65_536;

export function validEvidencePaths(value: unknown, allowEmpty = false): value is string[] {
  return validRecordedEvidencePaths(value, allowEmpty) && value.every(item => !generatedEvidencePath(item));
}

/** Saved receipts keep their path contract when the policy for future exports excludes more generated files. */
export function validRecordedEvidencePaths(value: unknown, allowEmpty = false): value is string[] {
  return Array.isArray(value) && (allowEmpty || value.length > 0) && value.length <= 32 && value.every(item =>
    typeof item === "string" && item.length <= 1024 && item.startsWith("/") && item !== "/" &&
    !item.includes("\\") && !/[\u0000-\u001f]/u.test(item) && path.posix.normalize(item) === item &&
    !item.endsWith("/") && !isForgeDependencyOrBuildPath(item) && !item.split("/").includes(".git")) &&
    value.every((item, index) => value.every((other, otherIndex) => index === otherIndex || item !== other && !item.startsWith(`${other}/`)));
}

/** Parse Docker stdout as data; links become inert records without extracting or following them. */
export async function readContainerEvidenceTar(source: string, tar: AsyncIterable<Uint8Array>, write: EvidenceSink): Promise<void> {
  if (!validEvidencePaths([source])) throw new Error("Evidence requires specific absolute container paths outside generated environments.");
  const keys = new Set<string>();
  const links = new Set<string>();
  let files = 0;
  let bytes = 0;
  const traversal = new ContainerEvidenceTraversal();
  const root = path.posix.basename(source);
  const events = containerTarEvents(tar, traversal);
  for await (const event of events) {
    if (event.type !== "entry") continue;
    const entry = event.entry;
    if (entry.ignore) throw new Error("Container evidence archive contains unsupported entries or oversized metadata.");
    const name = entry.path.replace(/^\.\//u, "").replace(/\/$/u, "");
    if (!name || name.length > 4096 || name.includes("\\") || /[\u0000-\u001f]/u.test(name) || path.posix.isAbsolute(name) || path.posix.normalize(name) !== name || name.split("/")[0] !== root)
      throw new Error("Container evidence archive contains an unsafe or unexpected path.");
    const filePath = source.slice(1) + name.slice(root.length);
    const discarded = generatedEvidencePath(filePath) || filePath.split("/").includes(".git");
    traversal.recordEntry(entry, discarded);
    if (hasLinkParent(filePath, links)) throw new Error("Container evidence archive contains a symbolic-link parent.");
    if (discarded) continue;
    if (keys.has(filePath)) throw new Error("Container evidence archive contains duplicate paths.");
    keys.add(filePath);
    if (entry.type === "Directory") continue;
    let linkData: Buffer | undefined;
    if (entry.type === "SymbolicLink") {
      if (entry.size !== 0 || [...keys].some(key => key.startsWith(`${filePath}/`))) throw new Error("Container evidence archive contains an invalid symbolic-link parent or body.");
      try { linkData = evidenceLinkContents(entry.linkpath!); } catch { throw new Error("Evidence symbolic-link metadata is invalid."); }
      links.add(filePath);
    } else if (!["File", "OldFile"].includes(entry.type) || entry.header.linkpath || entry.extended?.linkpath) {
      throw new Error("Container evidence archive contains links, special files or duplicate paths.");
    }
    const size = linkData?.length ?? entry.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > maxEvidenceBytes)
      throw new Error("Evidence exceeds the bounded storage limit (256 MiB per file); the environment was preserved.");
    if (bytes + size > maxEvidenceCollectionBytes || ++files > maxEvidenceCollectionFiles)
      throw new Error("Evidence exceeds the bounded collection limit (1 GiB / 4096 files); the environment was preserved.");
    bytes += size;
    await write(filePath, linkData ? Readable.from([linkData]) : containerEntryBody(events), size, linkData ? entry.linkpath : undefined);
  }
  if (!files) throw new Error(`Evidence source ${source} has no exportable files or fixture links; select specific valuable data.`);
}

/** Feed headers separately so metadata keeps its exact count and byte budgets. */
async function* containerTarEvents(tar: AsyncIterable<Uint8Array>, traversal: ContainerEvidenceTraversal): AsyncGenerator<ParseEvent> {
  const input = tar[Symbol.asyncIterator]();
  const parser = new Parser({ strict: true });
  let chunk: Uint8Array = new Uint8Array();
  let offset = 0;
  let archiveBytes = 0;
  let archiveComplete = false;
  const read = async (maximum: number): Promise<Uint8Array | undefined> => {
    while (offset === chunk.length) {
      const next = await input.next();
      if (next.done) return undefined;
      chunk = next.value;
      offset = 0;
      archiveBytes += chunk.length;
      if (archiveBytes > maxEvidenceCollectionBytes * 2 + 8 * 1024 * 1024)
        throw new Error("Container evidence tar exceeds its bounded input limit; the environment was preserved.");
      traversal.checkTime();
    }
    const part = chunk.subarray(offset, offset + Math.min(maximum, 64 * 1024));
    offset += part.length;
    return part;
  };
  function* available(): Generator<ParseEvent> {
    for (let event; (event = parser.next()); ) {
      traversal.checkTime();
      if (event.type === "end") archiveComplete = true;
      yield event;
    }
  }
  try {
    while (!archiveComplete) {
      let block = await read(512);
      if (!block) break;
      if (block.length < 512) {
        const joined = new Uint8Array(512);
        joined.set(block);
        let length = block.length;
        while (length < 512) {
          const part = await read(512 - length);
          if (!part) break;
          joined.set(part, length);
          length += part.length;
        }
        block = joined.subarray(0, length);
      }
      parser.push(block);
      let entry: EntryData | undefined;
      for (const event of available()) {
        if (event.type === "entry") entry = event.entry;
        yield event;
      }
      if (archiveComplete || block.length < 512) break;
      // Only metadata framing uses the raw header. Ordinary body sizes come
      // from the parser's effective entry, including its PAX size override.
      const metadata = entry ? undefined : new Header(block);
      if (metadata) traversal.recordMetadata(metadata.size ?? 0);
      let remaining = Math.ceil((entry?.size ?? metadata?.size ?? 0) / 512) * 512;
      while (remaining > 0) {
        const part = await read(remaining);
        if (!part) break;
        parser.push(part);
        remaining -= part.length;
        yield* available();
      }
    }
    parser.end();
    yield* available();
    // Keep charging trailing producer data, without feeding or retaining it.
    while (await read(64 * 1024)) { /* Drain the bounded source. */ }
  } finally {
    await input.return?.();
  }
}

async function* containerEntryBody(events: AsyncIterator<ParseEvent>): AsyncGenerator<Uint8Array> {
  for (;;) {
    const next = await events.next();
    if (next.done || next.value.type === "entryEnd") return;
    if (next.value.type !== "body") throw new Error("Container evidence archive has an incomplete entry body.");
    yield next.value.data;
  }
}

/** Docker's stopped-container archive API cannot exclude paths at the producer. */
class ContainerEvidenceTraversal {
  private readonly deadline = performance.now() + 60_000;
  private entries = 0;
  private generatedBytes = 0;
  private generatedEntries = 0;
  private metadataBytes = 0;
  private metadataEntries = 0;

  recordMetadata(size: number): void {
    this.checkTime();
    this.metadataBytes += 512 + Math.ceil(size / 512) * 512;
    this.metadataEntries++;
    if (this.metadataBytes > 8 * 1024 * 1024) throw new Error("Container evidence tar exceeds its metadata traversal limit; select narrower paths.");
  }

  recordEntry(entry: EntryData, discarded: boolean): void {
    this.checkTime();
    if (discarded) {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error("Container evidence tar contains an invalid generated entry size.");
      this.generatedEntries += 1 + this.metadataEntries;
      if (this.generatedEntries > maxGeneratedArchiveEntries) throw new Error("Container evidence tar exceeds its generated archive entry limit (65536 headers); select narrower evidence paths. The environment was preserved.");
      this.generatedBytes += 512 + Math.ceil(entry.size / 512) * 512 + this.metadataBytes;
      if (this.generatedBytes > maxGeneratedArchiveBytes) throw new Error("Container evidence tar exceeds its generated archive traversal limit (512 MiB including headers); select narrower evidence paths. The environment was preserved.");
    } else {
      this.entries += 1 + this.metadataEntries;
      if (this.entries > 8192) throw new Error("Container evidence tar has too many entries; select narrower paths.");
    }
    this.metadataBytes = 0;
    this.metadataEntries = 0;
  }

  checkTime(): void {
    if (performance.now() > this.deadline) throw new Error("Container evidence tar traversal timed out after 60 seconds; the environment was preserved.");
  }
}

function hasLinkParent(filePath: string, links: Set<string>): boolean {
  for (let end = filePath.lastIndexOf("/"); end > 0; end = filePath.lastIndexOf("/", end - 1)) {
    if (links.has(filePath.slice(0, end))) return true;
  }
  return false;
}

export class ForgeContainerEvidence {
  private readonly storage: ForgeEvidenceFiles;
  constructor(private readonly dataDir: string) { this.storage = new ForgeEvidenceFiles(dataDir); }

  async export(resource: DisposableResource, source: ContainerEvidenceSource, recordIntent: (receipt: ForgeResourceEvidence) => Promise<void>): Promise<ForgeResourceEvidence> {
    const evidence = resource.evidence;
    if (!evidence || !validEvidencePaths(evidence.paths) || !resource.containerId || !resource.created) throw new Error("Evidence export requires exact source and container provenance.");
    const writer = await this.storage.beginCollection(namespace, resource.id);
    try {
      await source(async (filePath, data, expectedBytes, symbolicLink) => {
        if (!selectedEvidenceKey(filePath, evidence.paths) || generatedEvidencePath(filePath)) throw new Error("Evidence source returned a path outside its declared selection.");
        await writer.add(filePath, data, expectedBytes, symbolicLink);
      });
      const files = writer.files.sort((left, right) => left.path.localeCompare(right.path));
      const manifest: ForgeEvidenceManifest = {
        resourceId: resource.id, owner: resource.owner, consumers: resource.consumers, engineId: resource.engineId,
        containerId: resource.containerId, created: resource.created, reason: resource.retentionReason, paths: evidence.paths,
        commitSha: evidence.commitSha, commitSource: evidence.commitSource, exportedAt: new Date().toISOString(), files, bytes: writer.bytes,
        batches: writer.batches,
      };
      const receipt: ForgeResourceEvidence = { ...evidence, state: "verified", archivePath: archivePath(resource.id), manifestSha256: sha256(JSON.stringify(manifest)), files, bytes: writer.bytes, exportedAt: manifest.exportedAt };
      // The full selection must stream successfully before its durable export intent is accepted.
      await writer.commit(manifest, () => recordIntent({ ...receipt, state: "exporting" }));
      await this.read({ ...resource, evidence: receipt });
      return receipt;
    } finally { await writer.abort(); }
  }

  async recover(resource: DisposableResource): Promise<ForgeResourceEvidence | undefined> {
    const archive = await this.readArchive(resource);
    if (!archive) return undefined;
    if (!resource.evidence?.manifestSha256 || sha256(JSON.stringify(archive.manifest)) !== resource.evidence.manifestSha256) throw new Error("Evidence archive does not match its durable export intent; review is required before releasing the environment.");
    const evidence: ForgeResourceEvidence = { ...resource.evidence, state: "verified", files: archive.manifest.files, bytes: archive.manifest.bytes, exportedAt: archive.manifest.exportedAt };
    await this.read({ ...resource, evidence });
    return evidence;
  }

  async read(resource: DisposableResource): Promise<EvidenceArchive> {
    const evidence = resource.evidence;
    if (evidence?.state !== "verified" || ![archivePath(resource.id), legacyArchivePath(resource.id)].includes(evidence.archivePath ?? "") || !evidence.manifestSha256) throw new Error("No verified durable evidence archive is available.");
    const archive = await this.readArchive(resource);
    if (!archive) throw new Error("The verified evidence archive is missing. The environment remains protected.");
    const manifest = archive.manifest;
    if (!manifest || sha256(JSON.stringify(manifest)) !== evidence.manifestSha256 || manifest.resourceId !== resource.id || manifest.engineId !== resource.engineId ||
      manifest.containerId !== resource.containerId || manifest.created !== resource.created || manifest.reason !== resource.retentionReason || JSON.stringify(manifest.owner) !== JSON.stringify(resource.owner) ||
      JSON.stringify(manifest.consumers) !== JSON.stringify(resource.consumers) || JSON.stringify(manifest.paths) !== JSON.stringify(evidence.paths) ||
      manifest.commitSha !== evidence.commitSha || manifest.commitSource !== evidence.commitSource || !Number.isFinite(Date.parse(manifest.exportedAt)) ||
      !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > (manifest.batches ? maxEvidenceCollectionFiles : maxEvidenceFiles) || manifest.files.some(file => !file || !selectedEvidenceKey(file.path, evidence.paths)))
      throw new Error("Evidence manifest does not match its ownership and export receipt.");
    if (JSON.stringify(manifest.files) !== JSON.stringify(evidence.files) || manifest.bytes !== evidence.bytes || manifest.exportedAt !== evidence.exportedAt ||
      manifest.bytes !== manifest.files.reduce((sum, file) => sum + file.bytes, 0)) throw new Error("Evidence archive size or file inventory changed.");
    if (archive.contents) verifyLegacyContents(archive);
    else if (manifest.batches) await this.storage.verifyCollection(namespace, resource.id, manifest.batches, manifest.files);
    else await this.storage.verify(namespace, resource.id, manifest.files);
    return archive;
  }

  async fileStream(resource: DisposableResource, filePath: string) {
    const location = resource.evidence?.archivePath === legacyArchivePath(resource.id) ? legacyArchivePath(resource.id) : `${namespace}/${resource.id}`;
    const release = retainForgeArchive(path.resolve(this.dataDir, location));
    try {
      const archive = await this.read(resource);
      if (!archive.manifest.files.some(file => file.path === filePath)) throw new Error("Unknown evidence file.");
      const stream = archive.contents ? Readable.from([Buffer.from(archive.contents[filePath]!, "base64")])
        : await this.storage.fileStream(namespace, resource.id, filePath,
          archive.manifest.batches?.findIndex(batch => batch.files.some(file => file.path === filePath)));
      return retainForgeArchiveStream(stream, release);
    } catch (error) { release(); throw error; }
  }

  private async readArchive(resource: DisposableResource): Promise<EvidenceArchive | undefined> {
    if (resource.evidence?.archivePath === legacyArchivePath(resource.id)) {
      const directory = path.resolve(this.dataDir, namespace);
      if (!await requireSafeDirectory(this.dataDir, directory, { create: false, label: "Forge evidence archive directory" })) return undefined;
      if (await fs.realpath(directory) !== directory) throw new Error("Forge evidence archive must not have symbolic-link parents.");
      const location = path.join(this.dataDir, legacyArchivePath(resource.id));
      const stat = await fs.lstat(location).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; });
      if (!stat) return undefined;
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > legacyMaxEvidenceBytes * 2 + 1_000_000) throw new Error("Legacy evidence archive must be a bounded regular file.");
      return new JsonStateFile(this.dataDir, legacyArchivePath(resource.id), "Forge container evidence").read<EvidenceArchive>();
    }
    const manifest = await this.storage.readManifest<ForgeEvidenceManifest>(namespace, resource.id);
    return manifest ? { manifest } : undefined;
  }
}

function verifyLegacyContents(archive: EvidenceArchive): void {
  let bytes = 0;
  const keys = new Set<string>();
  for (const file of archive.manifest.files) {
    if (keys.has(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || typeof archive.contents![file.path] !== "string") throw new Error("Evidence file manifest is invalid.");
    keys.add(file.path);
    const data = Buffer.from(archive.contents![file.path]!, "base64");
    bytes += data.length;
    if (data.length !== file.bytes || sha256(data) !== file.sha256 || bytes > legacyMaxEvidenceBytes) throw new Error("Durable evidence verification failed; the environment remains protected.");
  }
  if (bytes !== archive.manifest.bytes || keys.size !== Object.keys(archive.contents!).length) throw new Error("Evidence archive size or file inventory changed.");
}
function generatedEvidencePath(value: string): boolean { return isGeneratedForgePath(value) || /(?:^|\/)[^/]+\.tsbuildinfo$/u.test(value); }
function selectedEvidenceKey(value: unknown, selections: string[]): value is string { return typeof value === "string" && value.length <= 4096 && validRecordedEvidencePaths([`/${value}`]) && selections.some(source => value === source.slice(1) || value.startsWith(`${source.slice(1)}/`)); }
function archivePath(id: string): string { validId(id); return `${namespace}/${id}/manifest.json`; }
function legacyArchivePath(id: string): string { validId(id); return `${namespace}/${id}.json`; }
function validId(id: string): void { if (!/^[a-f0-9-]{36}$/u.test(id)) throw new Error("Evidence resource identity is invalid."); }
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
