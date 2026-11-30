import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ForgeWorker } from "@cloudx/shared";
import {
  requireSafeDirectory,
  JsonStateFile,
  writeNewTextFileNoFollow,
} from "../jsonStateFile.js";
import type { PluginDataStore } from "../plugins/PluginDataStore.js";
import { ForgeWriterLease } from "./ForgeWriterLease.js";
import { parseWorkers } from "./ForgeWorkflowValidation.js";
import { validateProducedWorkerReport } from "./ForgeWorkerReportProducer.js";

export class ForgeWorkflowStore {
  private readonly writer = new ForgeWriterLease();
  private claimed = false;
  constructor(private readonly data: PluginDataStore) {}
  async claimWriter(): Promise<void> {
    if (this.claimed) { this.writer.assertHeld(); return; }
    await this.writer.acquire(await this.data.writerLockPath("forge"));
    this.claimed = true;
  }
  async releaseWriter(): Promise<void> {
    await this.writer.release();
    this.claimed = false;
  }
  async read(): Promise<ForgeWorker[]> {
    return parseWorkers((await this.data.read("forge")) ?? []);
  }
  async write(workers: ForgeWorker[]): Promise<void> {
    const temporaryOwner = !this.claimed;
    await this.claimWriter();
    try {
      this.writer.assertHeld();
      await this.data.write("forge", parseWorkers(workers));
    } finally {
      if (temporaryOwner) await this.releaseWriter();
    }
  }
}
export class ForgeWorkerReports {
  private readonly directory: string;
  constructor(private readonly dataDir: string) {
    this.directory = path.join(dataDir, "forge-reports");
  }
  async prepare(
    attemptId: string,
    context: unknown,
  ): Promise<{ reportPath: string; contextPath: string }> {
    await requireSafeDirectory(this.dataDir, this.directory, {
      create: true,
      label: "Forge completion reports",
    });
    const reportPath = this.filePath(attemptId);
    try {
      await fs.lstat(reportPath);
      throw new Error("A completion report already exists for this attempt.");
    } catch (error) {
      if (!notFound(error)) throw error;
    }
    const contextPath = this.contextPath(attemptId);
    const content = JSON.stringify(context);
    if (!content || Buffer.byteLength(content) > 12_000_000)
      throw new Error("Worker context exceeds the 12 MB limit.");
    await writeNewTextFileNoFollow(
      this.dataDir,
      contextPath,
      content,
      "Forge task context",
    );
    return { reportPath, contextPath };
  }
  async recordOwner(attemptId: string, workerId: string): Promise<void> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/u.test(workerId)) throw new Error("Invalid Forge report owner.");
    await writeNewTextFileNoFollow(this.dataDir, this.ownershipPath(attemptId), JSON.stringify({
      version: 1, workerId, attemptId, reason: "Forge task context and completion report", createdAt: new Date().toISOString(),
    }), "Forge report ownership");
  }
  async submit(worker: ForgeWorker, candidate: unknown): Promise<void> {
    if (!worker.attemptId) throw new Error("A current Forge attempt is required.");
    const report = validateProducedWorkerReport(candidate, worker);
    const content = JSON.stringify(report);
    if (Buffer.byteLength(content) > 1_000_000) throw new Error("Completion report exceeds 1 MB.");
    const owner = await new JsonStateFile(this.dataDir, path.relative(this.dataDir, this.ownershipPath(worker.attemptId)), "Forge report ownership").read<{ workerId: string; attemptId: string }>();
    if (owner?.workerId !== worker.id || owner.attemptId !== worker.attemptId) throw new Error("The report owner does not match the current Forge attempt.");
    const existing = await this.read(worker.attemptId);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== content) throw new Error("A different completion report already exists for this attempt. Its original file was preserved.");
      return;
    }
    await new JsonStateFile(this.dataDir, path.relative(this.dataDir, this.filePath(worker.attemptId)), "Forge completion report").write(report);
  }
  async read(attemptId: string): Promise<unknown | undefined> {
    if (
      !(await requireSafeDirectory(this.dataDir, this.directory, {
        create: false,
        label: "Forge completion reports",
      }))
    )
      return undefined;
    let handle;
    try {
      handle = await fs.open(
        this.filePath(attemptId),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    } catch (error) {
      if (notFound(error)) return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1_000_000)
        throw new Error(
          "Completion report must be a regular file no larger than 1 MB.",
        );
      const buffer = Buffer.alloc(1_000_001);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 1_000_000)
        throw new Error("Completion report exceeds 1 MB.");
      return JSON.parse(
        buffer.subarray(0, bytesRead).toString("utf8"),
      ) as unknown;
    } finally {
      await handle.close();
    }
  }
  async remove(attemptId: string): Promise<void> {
    if (
      !(await requireSafeDirectory(this.dataDir, this.directory, {
        create: false,
        label: "Forge completion reports",
      }))
    )
      return;
    for (const file of [this.filePath(attemptId), this.contextPath(attemptId), this.ownershipPath(attemptId)])
      await fs.unlink(file).catch((error) => {
        if (!notFound(error)) throw error;
      });
  }
  private contextPath(id: string): string {
    return this.filePath(id).replace(/\.json$/, ".context.json");
  }
  private ownershipPath(id: string): string { return this.filePath(id).replace(/\.json$/, ".ownership.json"); }
  private filePath(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid report attempt.");
    return path.join(this.directory, `${id}.json`);
  }
}
function notFound(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
