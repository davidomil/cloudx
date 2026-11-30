import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";
import type { ForgeWorker } from "@cloudx/shared";
import type { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports } from "./ForgeWorkflowStore.js";
import { registerForgeWorkerReportRoutes } from "./ForgeWorkerReportRoutes.js";
import { FORGE_BATCH_RESULT_SCHEMA, forgeWorkerReportInstructions, validateProducedWorkerReport } from "./ForgeWorkerReportProducer.js";

const headSha = "a".repeat(40);
const worker: ForgeWorker = {
  id: randomUUID(), attemptId: randomUUID(), kind: "issue", number: 303, title: "Improvements",
  repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "example/project" },
  baseBranch: "main", templateId: "coding", status: "running", autoPost: false,
  startedAt: "2026-11-27T00:00:00.000Z", updatedAt: "2026-11-27T00:00:00.000Z",
  batch: { issues: [{ number: 303, title: "Updater", url: "https://example.test/issues/303", state: "open" }, { number: 304, title: "Architecture", url: "https://example.test/issues/304", state: "open" }] },
};
const completed = { number: 303, status: "completed", changes: "Updater fixed.", validation: "Updater regression passes." };
const approval = { number: 304, status: "unfinished", changes: "ADR committed; implementation needs approval.", validation: "Proposal reviewed; cutover not implemented." };
const candidate = {
  kind: "issue", title: "Updater and architecture proposal", body: "Updater fix validated. Approval is required for the architecture proposal.",
  issueResults: [completed, approval], discussionReplies: [], resolvedDiscussionIds: [],
  handoff: { headSha, status: "needs_work", retainedPaths: [], details: "Approve or revise the proposed cutover." },
};
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

describe("Forge report producer boundary", () => {
  it.each(["blocked", "unfinished"])("rejects an incident-style %s result before saving it", status => {
    expect(() => validateProducedWorkerReport({ ...candidate, issueResults: [completed, { ...approval, status }] }, worker))
      .toThrow("Incomplete batch issues must explain their blocker or remaining work.");
  });

  it("keeps the completed updater result and explicit architecture blocker without declaring a ready batch", () => {
    const issueResults = [completed, { ...approval, blocker: "Approve or revise ADR 304 before its breaking cutover." }];
    expect(validateProducedWorkerReport({ ...candidate, issueResults }, worker)).toMatchObject({ issueResults, handoff: { status: "needs_work" } });
    expect(() => validateProducedWorkerReport({ ...candidate, issueResults, handoff: { ...candidate.handoff, status: "ready" } }, worker)).toThrow("Incomplete batch issues require handoff status needs_work.");
    expect(() => validateProducedWorkerReport({ ...candidate, issueResults: [completed] }, worker)).toThrow("exactly one issueResults");
  });

  it("supplies an executable conditional schema and explicit blocker-field instructions", () => {
    const valid = new Ajv2020().compile(FORGE_BATCH_RESULT_SCHEMA);
    expect(valid(completed)).toBe(true);
    expect(valid(approval)).toBe(false);
    expect(valid({ ...approval, blocker: "Approve ADR 304." })).toBe(true);
    expect(valid({ ...approval, blocker: " " })).toBe(false);
    expect(valid({ ...completed, blocker: "Approve ADR 304." })).toBe(false);
    const instructions = forgeWorkerReportInstructions(worker, "/reports/current.json");
    expect(instructions).toContain("forge-report.mjs");
    expect(instructions).toContain("literal blocker field is required");
    expect(instructions).toContain('"required":["blocker"]');
    expect(instructions).toContain("Do not write the completion path directly");
  });

  it("leaves malformed reports unsaved, accepts a corrected report and preserves it on conflicting resubmission", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-report-producer-")); roots.push(root);
    const reports = new ForgeWorkerReports(root);
    await reports.prepare(worker.attemptId!, {}); await reports.recordOwner(worker.attemptId!, worker.id);
    const app = Fastify();
    const workflow = { withRunningWorkerResources: async (id: string, attemptId: string, operation: (worker: ForgeWorker) => Promise<unknown>) => {
      if (id !== worker.id || attemptId !== worker.attemptId) throw new Error("Current worker attempt required.");
      return operation(worker);
    } } as ForgeWorkflowService;
    registerForgeWorkerReportRoutes(app, reports, workflow, ["http://localhost"]);
    const submit = (report: unknown, attemptId = worker.attemptId!, origin = "http://localhost") => app.inject({ method: "POST", url: `/api/forge/workers/${worker.id}/report`, headers: { origin }, payload: { attemptId, report } });
    try {
      const malformed = await submit(candidate);
      expect(malformed.statusCode).toBe(400); expect(malformed.json().error).toContain("Incomplete batch issues");
      expect(await reports.read(worker.attemptId!)).toBeUndefined();
      const corrected = { ...candidate, issueResults: [completed, { ...approval, blocker: "Approve or revise ADR 304." }] };
      expect((await submit(corrected)).statusCode).toBe(200);
      expect((await submit(corrected)).statusCode).toBe(200);
      expect(await reports.read(worker.attemptId!)).toEqual(corrected);
      expect((await submit({ ...corrected, body: "Changed report." })).statusCode).toBe(400);
      expect(await reports.read(worker.attemptId!)).toEqual(corrected);
      expect((await submit(corrected, randomUUID())).statusCode).toBe(409);
      expect((await submit(corrected, worker.attemptId!, "http://untrusted")).statusCode).toBe(403);
    } finally { await app.close(); }
  });
});
