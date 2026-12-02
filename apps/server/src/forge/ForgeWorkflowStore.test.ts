import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FORGE_CI_DIAGNOSTIC_JOBS, MAX_FORGE_CI_JOB_LOG_LENGTH } from "@cloudx/shared";
import type { ForgeCiDiagnostic, ForgeWorker } from "@cloudx/shared";
import {
  ForgeWorkerReports,
  ForgeWorkflowStore,
} from "./ForgeWorkflowStore.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { parseReview, parseWorkers } from "./ForgeWorkflowValidation.js";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-reports-"));
  roots.push(root);
  return root;
}
describe("Forge completion reports and state validation", () => {
  it("reads only the current attempt and removes its report", async () => {
    const reports = new ForgeWorkerReports(await temp());
    const id = randomUUID();
    const { reportPath: file } = await reports.prepare(id, {});
    expect(await reports.read(id)).toBeUndefined();
    await fs.writeFile(
      file,
      JSON.stringify({ kind: "issue", title: "Fix", body: "Tested" }),
    );
    expect(await reports.read(id)).toEqual({
      kind: "issue",
      title: "Fix",
      body: "Tested",
    });
    expect(await reports.read(randomUUID())).toBeUndefined();
    await reports.remove(id);
    expect(await reports.read(id)).toBeUndefined();
  });
  it("rejects symlink reports and oversized or invalid JSON", async () => {
    const root = await temp();
    const reports = new ForgeWorkerReports(root);
    const id = randomUUID();
    const { reportPath: file } = await reports.prepare(id, {});
    const target = path.join(root, "target");
    await fs.writeFile(target, "{}");
    await fs.symlink(target, file);
    await expect(reports.read(id)).rejects.toThrow();
    await reports.remove(id);
    await fs.writeFile(file, "x".repeat(1_000_001));
    await expect(reports.read(id)).rejects.toThrow(/1 MB/);
    await fs.writeFile(file, "not json");
    await expect(reports.read(id)).rejects.toThrow();
  });
  it("rejects path traversal and substituted report directories", async () => {
    const root = await temp();
    const reports = new ForgeWorkerReports(root);
    await expect(reports.prepare("../escape", {})).rejects.toThrow(/attempt/);
    await fs.rmdir(path.join(root, "forge-reports"));
    await fs.symlink(await temp(), path.join(root, "forge-reports"));
    await expect(reports.read(randomUUID())).rejects.toThrow();
  });
  it("rejects corrupt persistent state instead of dropping workers", async () => {
    const data = new PluginDataStore(await temp());
    const store = new ForgeWorkflowStore(data);
    expect(await store.read()).toEqual([]);
    await data.write("forge", [{ id: "invalid" }]);
    await expect(store.read()).rejects.toThrow();
    expect(() => parseWorkers({})).toThrow();
  });

  it.each([14, MAX_FORGE_CI_DIAGNOSTIC_JOBS])("restores all %s CI failures, stale evidence and cancelled intent accounting from disk", async count => {
    const directory = await temp();
    const data = new PluginDataStore(directory);
    const store = new ForgeWorkflowStore(data);
    const sourceHeadSha = "a".repeat(40);
    const testedSha = "c".repeat(40);
    const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "a/b" };
    const diagnostic: ForgeCiDiagnostic = { repository, changeNumber: 7, sourceHeadSha, targetHeadSha: "b".repeat(40), testedSha,
      failureKey: "complete-required-set", state: "actionable", jobs: Array.from({ length: count }, (_, index) => ({
        runId: "42", runAttempt: 2, jobId: String(index), name: `Required leaf ${index}`, url: `https://ci.test/jobs/${index}`,
        testedSha, conclusion: "failure", classification: "code", log: "l".repeat(MAX_FORGE_CI_JOB_LOG_LENGTH),
      })) };
    const ciRepair = { phase: "blocked" as const, attempts: 1, attemptedHeads: [sourceHeadSha], diagnostic,
      diagnosticStatus: "stale" as const, diagnosticReason: "The target changed after diagnosis." };
    const saved: ForgeWorker = { id: randomUUID(), kind: "issue", number: 1, title: "Keep complete CI evidence", repository,
      baseBranch: "main", templateId: "coding", status: "paused", autoPost: false, changeNumber: 7, headSha: sourceHeadSha,
      startedAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z", ciRepair,
      pendingContinuation: { id: randomUUID(), message: "Inspect the changed target before continuing.", ciRepair: true },
      cancelledContinuations: [{ cancelledAt: "2026-12-02T00:00:00.000Z", continuation: { id: randomUUID(), message: "Repair previous CI.", ciRepair: true }, ciRepair }] };
    await store.write([saved]);
    const restored = await new ForgeWorkflowStore(new PluginDataStore(directory)).read();
    expect(restored).toEqual([saved]);
    expect(restored[0].ciRepair!.diagnostic!.jobs.map(job => [job.runId, job.runAttempt, job.jobId, job.testedSha]))
      .toEqual(diagnostic.jobs.map(job => [job.runId, job.runAttempt, job.jobId, job.testedSha]));
    const { contextPath } = await new ForgeWorkerReports(directory).prepare(randomUUID(), { ciRepair: restored[0].ciRepair });
    expect(JSON.parse(await fs.readFile(contextPath, "utf8"))).toEqual({ ciRepair });
    const extraJob = { ...diagnostic.jobs[0], jobId: "extra" };
    const oversized = { ...saved, ciRepair: { ...ciRepair, diagnostic: { ...diagnostic,
      jobs: Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS }, (_, index) => ({ ...extraJob, jobId: String(index) })).concat(extraJob) } } };
    await expect(store.write([oversized])).rejects.toThrow(/at most 32 failing jobs/);
    expect(await store.read()).toEqual([saved]);
  });
  it("rejects invalid inline comments and empty reports", () => {
    const review = {
      headSha: "a".repeat(40),
      event: "comment",
      body: "Review",
      comments: [{ body: "Fix this", path: "../outside", line: 1 }],
    };
    expect(() => parseReview(review)).toThrow(/relative/);
    expect(() =>
      parseReview({ ...review, comments: [{ body: "Fix", line: 1 }] }),
    ).toThrow(/path/);
    expect(() =>
      parseReview({ ...review, comments: [], headSha: "bad" }),
    ).toThrow(/head/);
    expect(() => parseReview({ ...review, comments: [], body: "" })).toThrow(
      /summary/,
    );
  });
});
