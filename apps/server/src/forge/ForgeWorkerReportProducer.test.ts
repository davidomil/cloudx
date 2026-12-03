import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForgeBatchIssueResult, ForgeWorker } from "@cloudx/shared";
import type { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports } from "./ForgeWorkflowStore.js";
import { registerForgeWorkerReportRoutes } from "./ForgeWorkerReportRoutes.js";
import { FORGE_BATCH_RESULT_SCHEMA, forgeIssueReportExamples, forgeWorkerReportInstructions, validateProducedWorkerReport } from "./ForgeWorkerReportProducer.js";
import { parseWorkerReport } from "./ForgeWorkflowValidation.js";

const headSha = "a".repeat(40);
const worker: ForgeWorker = {
  id: randomUUID(), attemptId: randomUUID(), kind: "issue", number: 303, title: "Improvements",
  repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "example/project" },
  baseBranch: "main", templateId: "coding", status: "running", autoPost: false,
  startedAt: "2026-11-27T00:00:00.000Z", updatedAt: "2026-11-27T00:00:00.000Z",
  batch: { issues: [{ number: 303, title: "Updater", url: "https://example.test/issues/303", state: "open" }, { number: 304, title: "Architecture", url: "https://example.test/issues/304", state: "open" }] },
};
const completed = { number: 303, status: "completed" as const, changes: "Updater fixed.", validation: "Updater regression passes." };
const approval = { number: 304, status: "unfinished" as const, changes: "ADR committed; implementation needs approval.", validation: "Proposal reviewed; cutover not implemented." };
const candidate = {
  kind: "issue", title: "Updater and architecture proposal", body: "Updater fix validated. Approval is required for the architecture proposal.",
  issueResults: [completed, approval], discussionReplies: [], resolvedDiscussionIds: [],
  handoff: { headSha, status: "needs_work", retainedPaths: [], details: "Approve or revise the proposed cutover." },
};
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

function recoveredSubset() {
  const owner: ForgeWorker = { ...worker, id: randomUUID(), attemptId: randomUUID(), batch: { issues: [worker.batch!.issues[0]!], recovery: {
    id: randomUUID(), role: "subset", peerWorkerId: worker.id, sourceAttemptId: worker.attemptId!,
    sourceHeadSha: "b".repeat(40), selectedHeadSha: headSha, originalIssues: worker.batch!.issues,
    originalResults: [completed, { ...approval, blocker: "Approve ADR 304." }],
  } } };
  const ready = { ...candidate, issueResults: [{ ...completed, implementation: { commits: [headSha], dependsOn: [] as number[] } }],
    handoff: { ...candidate.handoff, status: "ready" } };
  return { owner, ready };
}

describe("Forge report producer boundary", () => {
  it.each(["blocked", "unfinished"])("identifies the exact %s member field for missing, empty and whitespace blockers", status => {
    for (const blocker of [undefined, "", " ", "\t\n"]) {
      const invalid = { ...candidate, issueResults: [completed, { ...approval, status, blocker }] };
      expect(() => validateProducedWorkerReport(invalid, worker)).toThrow(/issueResults\[1\]\.blocker.*#304/);
      expect(() => parseWorkerReport(invalid)).toThrow(/issueResults\[1\]\.blocker/);
    }
  });

  it("identifies issue324's missing blocker without substituting its handoff prose", () => {
    const owner = { ...worker, number: 324, batch: { issues: [{ ...worker.batch!.issues[0]!, number: 324 }] } };
    const invalid = { ...candidate, issueResults: [{ ...approval, number: 324, status: "blocked" }] };
    expect(() => validateProducedWorkerReport(invalid, owner)).toThrow(/issueResults\[0\]\.blocker.*#324/);
    expect(invalid.issueResults[0]).not.toHaveProperty("blocker");
    expect(invalid.handoff.status).toBe("needs_work");
  });

  it.each([
    [null, "issueResults[0]"],
    [{ ...completed, number: "303" }, "issueResults[0].number"],
    [{ ...completed, implementation: null }, "issueResults[0].implementation"],
    [{ ...completed, implementation: { commits: ["abc"], dependsOn: [] } }, "issueResults[0].implementation.commits[0]"],
    [{ ...completed, implementation: { commits: [headSha, headSha.toUpperCase()], dependsOn: [] } }, "issueResults[0].implementation.commits"],
    [{ ...completed, implementation: { commits: [], dependsOn: [303] } }, "issueResults[0].implementation.dependsOn[0]"],
    [{ ...completed, implementation: { commits: [], dependsOn: [304, 304] } }, "issueResults[0].implementation.dependsOn"],
    [{ ...completed, implementation: { commits: [], dependsOn: [999] } }, "issueResults[0].implementation.dependsOn[0]"],
    [{ ...completed, blockerKind: "implementation" }, "issueResults[0].blockerKind"],
  ] as const)("names the field for malformed recovery metadata %#", (result, field) => {
    expect(() => validateProducedWorkerReport({ ...candidate, issueResults: [result, { ...approval, blocker: "Approve ADR 304." }] }, worker)).toThrow(field);
  });

  it("preserves explicit recovery categories, commit ownership and dependencies", () => {
    const issueResults = [
      { ...completed, implementation: { commits: [headSha], dependsOn: [] } },
      { ...approval, blocker: "Approve ADR 304.", blockerKind: "decision", implementation: { commits: ["b".repeat(64)], dependsOn: [303] } },
    ];
    expect(validateProducedWorkerReport({ ...candidate, issueResults }, worker)).toMatchObject({ issueResults });
    for (const blockerKind of ["other", ["decision"], null]) {
      expect(() => validateProducedWorkerReport({ ...candidate, issueResults: [issueResults[0], { ...issueResults[1], blockerKind }] }, worker)).toThrow("issueResults[1].blockerKind");
    }
  });

  it("bounds the retained commit and dependency inventories", () => {
    const result: ForgeBatchIssueResult = { ...completed, implementation: { commits: Array(1001).fill(headSha), dependsOn: [] } };
    expect(() => parseWorkerReport({ ...candidate, issueResults: [result] })).toThrow("at most 1000 full commit SHAs");
    result.implementation = { commits: [], dependsOn: Array(51).fill(304) };
    expect(() => parseWorkerReport({ ...candidate, issueResults: [result] })).toThrow("at most 50 batch issue numbers");
  });

  it("allows a retained issue to depend on a completed member preserved by its recovery record", () => {
    const owner = { ...worker, number: 304, batch: { issues: [worker.batch!.issues[1]!], recovery: {
      id: randomUUID(), role: "retained" as const, peerWorkerId: randomUUID(), sourceAttemptId: worker.attemptId!,
      sourceHeadSha: "b".repeat(40), selectedHeadSha: headSha, originalIssues: worker.batch!.issues,
      originalResults: [completed, { ...approval, status: "unfinished" as const, blocker: "Approve ADR 304." }],
    } } };
    const issueResults = [{ ...approval, blocker: "Approve ADR 304.", implementation: { commits: [], dependsOn: [303] } }];
    expect(validateProducedWorkerReport({ ...candidate, issueResults }, owner)).toMatchObject({ issueResults });
    expect(() => validateProducedWorkerReport({ ...candidate, issueResults }, { ...owner, batch: { issues: owner.batch.issues } })).toThrow("dependsOn[0]");
  });

  it("rejects a fresh subset handoff that depends on a deferred original member", () => {
    const { owner, ready } = recoveredSubset();
    const dependent = { ...ready, issueResults: [{ ...ready.issueResults[0]!, implementation: { commits: [headSha], dependsOn: [304] } }] };
    expect(() => validateProducedWorkerReport(dependent, owner)).toThrow("issueResults[0].implementation.dependsOn[0]");
    expect(validateProducedWorkerReport(ready, owner)).toMatchObject({ issueResults: ready.issueResults, handoff: { status: "ready" } });
  });

  it("allows a fresh subset handoff to depend on another selected member", () => {
    const { owner, ready } = recoveredSubset();
    const selected = { ...worker.batch!.issues[0]!, number: 305 };
    const result = { ...completed, number: selected.number, implementation: { commits: ["c".repeat(40)], dependsOn: [] } };
    owner.batch!.issues.push(selected);
    owner.batch!.recovery!.originalIssues = [...owner.batch!.recovery!.originalIssues, selected];
    owner.batch!.recovery!.originalResults = [...owner.batch!.recovery!.originalResults, result];
    const issueResults = [{ ...ready.issueResults[0]!, implementation: { commits: [headSha], dependsOn: [305] } }, result];
    expect(validateProducedWorkerReport({ ...ready, issueResults }, owner)).toMatchObject({ issueResults });
  });

  it("regresses the original issue334 report without inferring its blocker from prose", async () => {
    const report = JSON.parse(await fs.readFile(new URL("./fixtures/issue-334-incomplete-report.json", import.meta.url), "utf8"));
    const owner = { ...worker, number: 334, batch: { issues: [{ ...worker.batch!.issues[0]!, number: 334 }] } };
    expect(report.handoff.status).toBe("needs_work");
    expect(report.body).toContain("BLOCKER AND REQUIRED ACTION");
    expect(() => validateProducedWorkerReport(report, owner)).toThrow(/issueResults\[0\]\.blocker.*#334/);
    report.issueResults[0].blocker = "Obtain the maintained registered-container profile and pass baseline, changed recovery and browser-1 validation.";
    expect(validateProducedWorkerReport(report, owner)).toMatchObject({ handoff: { status: "needs_work" }, issueResults: [{ status: "blocked" }] });
  });

  it.each([1, 2])("generates consumer-valid completed, blocked and unfinished report examples for %i members", count => {
    const owner = { ...worker, batch: { issues: worker.batch!.issues.slice(0, count) } };
    const examples = forgeIssueReportExamples(owner);
    expect(Object.keys(examples)).toEqual(["completed", "blocked", "unfinished"]);
    for (const [outcome, report] of Object.entries(examples)) {
      expect(parseWorkerReport(report)).toEqual(report);
      expect(validateProducedWorkerReport(report, owner)).toEqual(report);
      expect(report.issueResults!.at(-1)!.status).toBe(outcome);
      expect(report.handoff!.status).toBe(outcome === "completed" ? "ready" : "needs_work");
    }
  });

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
    expect(instructions).toContain("implementation:{commits:[full commit SHAs],dependsOn:[other batch issue numbers]}");
    expect(instructions).toContain("preserve the original report and submit a fresh report for this attempt");
    expect(instructions).toContain("do not overwrite the prior attempt or invent a completed native receipt");
  });

  it("keeps the published batch schema aligned with the consumer's member rules", () => {
    const validate = new Ajv2020().compile(FORGE_BATCH_RESULT_SCHEMA);
    const cases = [completed, { ...approval, blocker: "Run validation." },
      ...["blocked", "unfinished"].flatMap(status => [undefined, "", " \t\n", "x".repeat(20_001)].map(blocker => ({ ...approval, status, blocker }))),
      { ...completed, blocker: "Unexpected" }, { ...completed, number: Number.MAX_SAFE_INTEGER + 1 },
      { ...completed, blockerKind: "implementation" }, { ...approval, blocker: "Waiting.", blockerKind: "decision" },
      ...[null, [], {}, { commits: [], dependsOn: [] }, { commits: [headSha], dependsOn: [] },
        { commits: [headSha, headSha], dependsOn: [] }, { commits: ["abc"], dependsOn: [] },
        { commits: [], dependsOn: [304] }, { commits: [], dependsOn: [304, 304] },
      ].map(implementation => ({ ...completed, implementation })),
      ...["changes", "validation"].flatMap(field => [" ", "x".repeat(20_001)].map(value => ({ ...completed, [field]: value }))),
    ];
    for (const result of cases) {
      let accepted = true;
      try { parseWorkerReport({ ...candidate, issueResults: [result] }); } catch { accepted = false; }
      expect(validate(result), JSON.stringify(result).slice(0, 120)).toBe(accepted);
    }
  });

  it("exposes a complete report only after atomic submission and preserves an original malformed report", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-report-atomic-")); roots.push(root);
    const reports = new ForgeWorkerReports(root);
    const { reportPath } = await reports.prepare(worker.attemptId!, {});
    await reports.recordOwner(worker.attemptId!, worker.id);
    const corrected = { ...candidate, issueResults: [completed, { ...approval, blocker: "Run validation." }] };
    let release!: () => void;
    let reachedRename!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { reachedRename = resolve; });
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (String(target) === reportPath) { reachedRename(); await held; }
      return rename(source, target);
    });
    const submission = reports.submit(worker, corrected);
    try {
      await reached;
      expect(await reports.read(worker.attemptId!)).toBeUndefined();
      release();
      await submission;
      expect(await reports.read(worker.attemptId!)).toEqual(corrected);
    } finally { release(); await submission; spy.mockRestore(); }
    const original = '{"kind":"issue","issueResults":';
    await fs.writeFile(reportPath, original);
    await expect(reports.submit(worker, corrected)).rejects.toThrow();
    expect(await fs.readFile(reportPath, "utf8")).toBe(original);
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
      expect(malformed.statusCode).toBe(400); expect(malformed.json().error).toContain("issueResults[1].blocker");
      expect(await reports.read(worker.attemptId!)).toBeUndefined();
      expect(worker).toMatchObject({ status: "running", attemptId: worker.attemptId });
      expect(worker.completion).toBeUndefined();
      const corrected = { ...candidate, issueResults: [completed, { ...approval, blocker: "Approve or revise ADR 304." }] };
      expect((await submit(corrected)).statusCode).toBe(200);
      expect((await submit(corrected)).statusCode).toBe(200);
      expect(await reports.read(worker.attemptId!)).toEqual(corrected);
      expect(worker.status).toBe("running");
      expect(worker.completion).toBeUndefined();
      expect((await submit({ ...corrected, body: "Changed report." })).statusCode).toBe(400);
      expect(await reports.read(worker.attemptId!)).toEqual(corrected);
      expect((await submit(corrected, randomUUID())).statusCode).toBe(409);
      expect((await submit(corrected, worker.attemptId!, "http://untrusted")).statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it("blocks deferred dependencies at subset report submission before saving or completing its native turn", async () => {
    const { owner, ready } = recoveredSubset();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-subset-report-")); roots.push(root);
    const reports = new ForgeWorkerReports(root);
    const { reportPath } = await reports.prepare(owner.attemptId!, {});
    await reports.recordOwner(owner.attemptId!, owner.id);
    const app = Fastify();
    const workflow = { withRunningWorkerResources: async (id: string, attemptId: string, operation: (worker: ForgeWorker) => Promise<unknown>) => {
      if (id !== owner.id || attemptId !== owner.attemptId) throw new Error("Current worker attempt required.");
      return operation(owner);
    } } as ForgeWorkflowService;
    registerForgeWorkerReportRoutes(app, reports, workflow, ["http://localhost"]);
    const submit = (report: unknown) => app.inject({ method: "POST", url: `/api/forge/workers/${owner.id}/report`, headers: { origin: "http://localhost" }, payload: { attemptId: owner.attemptId, report } });
    const dependent = { ...ready, issueResults: [{ ...ready.issueResults[0]!, implementation: { commits: [headSha], dependsOn: [304] } }] };
    try {
      const rejected = await submit(dependent);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error).toContain("issueResults[0].implementation.dependsOn[0]");
      expect(rejected.json().error).toContain("issue #304 outside this selected subset");
      expect(await reports.read(owner.attemptId!)).toBeUndefined();
      await expect(fs.stat(reportPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(owner.status).toBe("running");
      expect(owner.completion).toBeUndefined();
      expect((await submit(ready)).statusCode).toBe(200);
      expect(await reports.read(owner.attemptId!)).toEqual(ready);
      expect(owner.status).toBe("running");
      expect(owner.completion).toBeUndefined();
    } finally { await app.close(); }
  });
});
