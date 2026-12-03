import { describe, expect, it } from "vitest";
import { MAX_FORGE_CANCELLED_CONTINUATIONS, MAX_FORGE_CI_DIAGNOSTIC_JOBS, MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH, MAX_FORGE_CI_JOB_LOG_LENGTH, MAX_FORGE_CI_RECOVERY_ATTEMPTS, MAX_FORGE_CI_REPAIR_ATTEMPTS, MAX_FORGE_EXECUTION_FAILURE_CAUSES, MAX_FORGE_EXECUTION_FAILURE_FRAMES } from "@cloudx/shared";
import type { ForgeCiDiagnostic, ForgeCiRepair, ForgeIssueCompletionReport, ForgeReviewScope, ForgeWorker } from "@cloudx/shared";
import { completedRewriteHandoffDigest, parseReview, parseScopedReview, parseWorkerReport, parseWorkers } from "./ForgeWorkflowValidation.js";
import { reviewScopeSummary } from "./ForgeReviewScope.js";

const report: ForgeIssueCompletionReport = {
  kind: "issue",
  title: "Handle empty input",
  body: "Added validation and verified the empty-input case.",
  resolvedDiscussionIds: ["resolve-only"],
  discussionReplies: [
    { discussionId: "reply-one", body: "The input guard addresses this case." },
    { discussionId: "reply-two", body: "Added a regression test." }
  ]
};
const worker: ForgeWorker = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "issue",
  number: 7,
  title: report.title,
  repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "cloudx/example" },
  baseBranch: "main",
  templateId: "coding",
  status: "paused",
  autoPost: false,
  startedAt: "2026-09-08T00:00:00.000Z",
  updatedAt: "2026-09-08T00:00:00.000Z"
};
const headSha = "a".repeat(40);
const reviewWorkerId = "22222222-2222-4222-8222-222222222222";
const autoReview: NonNullable<ForgeWorker["autoReview"]> = {
  enabled: true, phase: "implementing", placement: { windowId: "window-1", paneId: "pane-1" }
};

describe("Persisted execution failures", () => {
  const failure = { attemptId: reviewWorkerId, occurredAt: worker.updatedAt, truncated: false, recovery: "restore_evidence" as const,
    causes: [{ type: "Error" as const, frames: [{ path: "apps/server/src/forge/ForgeRuntime.ts", line: 20, column: 5 }] },
      { type: "TypeError" as const, code: "ENOENT" as const, parent: 0, relation: "cause" as const }] };

  it("preserves launch and cleanup separately after the report owner is retired", () => {
    const saved = { ...worker, executionFailures: { launch: failure, cleanup: { ...failure, recovery: "wait" as const } } };
    const parsed = parseWorkers([saved])[0];
    expect(parsed).toEqual(saved);
    expect(parsed.executionFailures).not.toBe(saved.executionFailures);
    expect(parseWorkers([parsed])).toEqual([saved]);
  });

  it.each([
    null, {}, { ...failure, message: "private" }, { ...failure, stack: "private" }, { ...failure, truncated: 1 },
    { ...failure, attemptId: "private" }, { ...failure, attemptId: [reviewWorkerId] }, { ...failure, attemptId: "-".repeat(36) },
    { ...failure, precondition: "private action" }, { ...failure, precondition: ["claude_bypass_consent"] },
    { ...failure, occurredAt: "tomorrow" }, { ...failure, recovery: "ignore_ownership" }, { ...failure, recovery: ["wait"] },
    { ...failure, causes: [] }, { ...failure, causes: Array(MAX_FORGE_EXECUTION_FAILURE_CAUSES + 1).fill({ type: "Error" }) },
    { ...failure, causes: [{ type: "PrivateToken" }] }, { ...failure, causes: [{ type: "Error", code: "PRIVATE_TOKEN" }] },
    { ...failure, causes: [{ type: "Error", message: "private" }] }, { ...failure, causes: [{ type: "Error", parent: 0, relation: "cause" }] },
    { ...failure, causes: [{ type: "Error" }, { type: "Error", parent: 1, relation: "cause" }] },
    { ...failure, causes: [{ type: "Error" }, { type: "Error", parent: 0 }] },
    { ...failure, causes: [{ type: "Error" }, { type: "Error", parent: 0, relation: ["cause"] }] },
    { ...failure, causes: [{ type: "Error", frames: Array(MAX_FORGE_EXECUTION_FAILURE_FRAMES + 1).fill(failure.causes[0].frames![0]) }] },
    ...["/private/home/token.ts", "apps/server/src/../token.ts", "apps/server/src/./token.ts", "apps/server/src//token.ts"].map(path =>
      ({ ...failure, causes: [{ type: "Error", frames: [{ path, line: 1, column: 2 }] }] })),
    ...[0, -1, 1.5, 10_000_000].map(line => ({ ...failure, causes: [{ type: "Error", frames: [{ ...failure.causes[0].frames![0], line }] }] })),
  ])("rejects unbounded, unsafe or malformed failure evidence %#", launch => {
    expect(() => parseWorkers([{ ...worker, executionFailures: { launch } }])).toThrow();
  });

  it.each(["claude_bypass_consent", "claude_bypass_disabled", "personality_template_missing"] as const)("preserves bounded %s preconditions", precondition => {
    const saved = { ...worker, executionFailures: { launch: { ...failure, precondition } } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it("preserves independent cleanup observations and validates their phase and root links", () => {
    const cleanup = { ...failure, causes: [...failure.causes,
      { type: "Error" as const, code: "EACCES" as const, parent: 0, relation: "cleanup" as const }] };
    expect(parseWorkers([{ ...worker, executionFailures: { cleanup } }])[0].executionFailures?.cleanup).toEqual(cleanup);
    expect(() => parseWorkers([{ ...worker, executionFailures: { launch: cleanup } }])).toThrow();
    for (const parent of [1, -1, 2])
      expect(() => parseWorkers([{ ...worker, executionFailures: { cleanup: { ...cleanup, causes: [...failure.causes,
        { type: "Error", parent, relation: "cleanup" }] } } }])).toThrow();
  });

  it("rejects arbitrary fields outside the phase records", () => {
    expect(() => parseWorkers([{ ...worker, executionFailures: { launch: failure, message: "private" } }])).toThrow();
    expect(() => parseWorkers([{ ...worker, executionFailures: { launch: undefined } }])).toThrow();
  });
});

describe("Cancelled continuation history", () => {
  const cancelled = { cancelledAt: worker.updatedAt, continuation: { message: "Repair current CI.", ciRepair: true as const,
    previousError: "Runner setup failed." }, attemptId: reviewWorkerId, error: "CI evidence is blocked.",
    ciRepair: { phase: "blocked" as const, attempts: 1, attemptedHeads: [headSha], reason: "Runner setup failed." } };

  it("retains cancelled messages, diagnostics and accounting independently of later continuations", () => {
    const saved = { ...worker, changeNumber: 12, cancelledContinuations: [cancelled], pendingContinuation: { message: "Address the review." } };
    const parsed = parseWorkers([saved])[0];
    expect(parsed).toEqual(saved);
    expect(parsed.cancelledContinuations).not.toBe(saved.cancelledContinuations);
    expect(parsed.cancelledContinuations![0].ciRepair).not.toBe(cancelled.ciRepair);
  });

  it.each([
    null, {}, [null], [{ ...cancelled, cancelledAt: "tomorrow" }], [{ ...cancelled, attemptId: "invalid" }],
    [{ ...cancelled, continuation: { message: "" } }], [{ ...cancelled, continuation: { message: "x".repeat(20_001) } }],
    [{ ...cancelled, continuation: { message: "Saved", deliveryAttemptId: reviewWorkerId } }],
    [{ ...cancelled, continuation: { message: "Saved", humanRequests: [{ requestId: "request", submissionId: "answer", scopeKey: "scope" }] } }],
    [{ ...cancelled, ciRepair: { ...cancelled.ciRepair, phase: "launching" } }],
    [{ ...cancelled, ciRepair: { ...cancelled.ciRepair, attempts: 0 } }],
    [{ ...cancelled, error: {} }], [{ ...cancelled, ignored: true }],
    Array.from({ length: MAX_FORGE_CANCELLED_CONTINUATIONS + 1 }, () => cancelled),
  ])("rejects malformed or potentially delivered cancellation history %#", cancelledContinuations => {
    expect(() => parseWorkers([{ ...worker, changeNumber: 12, cancelledContinuations }])).toThrow();
  });

  it("preserves stable identities for current and cancelled intents across repeated parsing", () => {
    const saved = { ...worker, pendingContinuation: { id: reviewWorkerId, message: "Repair current CI." },
      cancelledContinuations: [{ ...cancelled, ciRepair: undefined, continuation: { ...cancelled.continuation, id: worker.id } }] };
    const parsed = parseWorkers([saved]);
    expect(parsed).toEqual([saved]);
    expect(parseWorkers(parsed)).toEqual(parsed);
  });

  it.each([null, "", "invalid", 7, `${reviewWorkerId}\n`])("rejects a malformed saved intent identity %j", id => {
    const continuation = { id, message: "Repair current CI." };
    expect(() => parseWorkers([{ ...worker, pendingContinuation: continuation }])).toThrow(/continuation identity/);
    expect(() => parseWorkers([{ ...worker, cancelledContinuations: [{ ...cancelled, ciRepair: undefined, continuation }] }]))
      .toThrow(/continuation identity/);
  });

  it.each([false, true])("rejects reuse of a cancelled intent identity by another saved intent %s", pending => {
    const archived = { ...cancelled, ciRepair: undefined, continuation: { ...cancelled.continuation, id: reviewWorkerId } };
    expect(() => parseWorkers([{ ...worker,
      cancelledContinuations: pending ? [archived] : [archived, archived],
      ...(pending ? { pendingContinuation: { id: reviewWorkerId, message: "New instructions." } } : {}),
    }])).toThrow(/continuation identities.*unique/);
  });
});

describe("Persisted CI repair evidence", () => {
  const diagnostic: ForgeCiDiagnostic = {
    repository: worker.repository, changeNumber: 12, sourceHeadSha: headSha,
    targetHeadSha: "b".repeat(40), testedSha: "c".repeat(40), failureKey: "run-1:1:job-1",
    state: "actionable", jobs: [{
      runId: "run-1", runAttempt: 1, jobId: "job-1", name: "Unit tests",
      url: "https://github.com/cloudx/example/actions/runs/1/job/1", conclusion: "failure",
      testedSha: "c".repeat(40), classification: "code", log: "Expected true, received false.",
    }],
  };
  const ready: ForgeCiRepair = { phase: "ready", attempts: 0, attemptedHeads: [], diagnostic };
  const active: ForgeCiRepair = { ...ready, phase: "repairing", attempts: 1, attemptedHeads: [headSha], attemptId: reviewWorkerId };
  const owned = { ...worker, changeNumber: 12, headSha };
  const parse = (ciRepair: unknown) => parseWorkers([{ ...owned, ciRepair }])[0].ciRepair;

  it("retains bounded diagnostics and completed attempts independently of the active worker attempt", () => {
    const reviewing: ForgeCiRepair = { ...active, phase: "reviewing", repairedHeadSha: "d".repeat(40) };
    for (const ciRepair of [ready, active, reviewing, { ...reviewing, phase: "diagnosing", diagnostic: undefined }]) {
      expect(parse(ciRepair)).toEqual(ciRepair);
      expect(parse(ciRepair)).not.toBe(ciRepair);
    }
    expect(parseWorkers([{ ...owned, attemptId: worker.id, ciRepair: reviewing }])[0].ciRepair).toEqual(reviewing);
  });

  it("retains a manual repair beyond the automatic budget without inventing an automatic attempted head", () => {
    const ciRepair = { ...active, manual: true, attempts: 2, attemptedHeads: ["d".repeat(40), "e".repeat(40)],
      diagnosticStatus: "current", diagnosticReason: "Current producer evidence is pinned." };
    expect(parse(ciRepair)).toEqual(ciRepair);
    expect(() => parse({ ...ciRepair, manual: false })).toThrow();
    expect(() => parse({ ...ciRepair, attempts: 3 })).toThrow();
  });

  const inspectable: ForgeCiDiagnostic = { ...diagnostic, state: "blocked", manualRepairEligible: true,
    jobs: [{ ...diagnostic.jobs[0], classification: "unknown", failedStep: { name: "Run tests", number: 4 } }] };

  it("retains a proved unknown producer alongside proved code failures for manual inspection", () => {
    const mixed = { ...inspectable, jobs: [...inspectable.jobs,
      { ...diagnostic.jobs[0], jobId: "job-2", failedStep: { name: "Check types", number: 5 } }] };
    const ciRepair = { ...active, manual: true, diagnostic: mixed };
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  const independentWorkflowFailures = ([
    ["unknown", "code"], ["code", "unknown"], ["unknown", "unknown"],
  ] as const).flatMap(([sourceClassification, mergeClassification]) => [false, true].map(reverse => ({
    sourceClassification, mergeClassification, reverse,
  })));

  function independentWorkflowDiagnostic(sourceClassification: "code" | "unknown", mergeClassification: "code" | "unknown", reverse = false): ForgeCiDiagnostic {
    const jobs: ForgeCiDiagnostic["jobs"] = [
      { ...inspectable.jobs[0], runId: "source-run", classification: sourceClassification, testedSha: headSha },
      { ...inspectable.jobs[0], runId: "merge-run", jobId: "job-2", classification: mergeClassification },
    ];
    return { ...inspectable, testedSha: undefined, jobs: reverse ? jobs.reverse() : jobs };
  }

  it.each(independentWorkflowFailures)(
    "retains manual $sourceClassification/$mergeClassification workflow revisions without a common commit (reversed: $reverse)",
    ({ sourceClassification, mergeClassification, reverse }) => {
      const diagnostic = independentWorkflowDiagnostic(sourceClassification, mergeClassification, reverse);
      for (const phase of ["blocked", "launching", "repairing", "publishing", "reviewing"] as const) {
        const ciRepair = { ...active, phase, manual: true as const, diagnostic,
          attempts: 2, attemptedHeads: ["d".repeat(40), "e".repeat(40)],
          ...(["publishing", "reviewing"].includes(phase) ? { repairedHeadSha: "f".repeat(40) } : {}) };
        expect(parse(ciRepair)).toEqual(ciRepair);
        expect(parse(parse(ciRepair))).toEqual(ciRepair);
        if (phase !== "blocked") expect(() => parse({ ...ciRepair, manual: undefined })).toThrow();
      }
    });

  it.each(["one run with mixed revisions", "mismatched common commit", "missing checkout", "missing step", "missing logs"])(
    "rejects manual independent workflow evidence with %s", mismatch => {
      const diagnostic = independentWorkflowDiagnostic("unknown", "code");
      if (mismatch === "one run with mixed revisions") diagnostic.jobs[1].runId = diagnostic.jobs[0].runId;
      if (mismatch === "mismatched common commit") diagnostic.testedSha = diagnostic.jobs[0].testedSha;
      if (mismatch === "missing checkout") delete diagnostic.jobs[1].testedSha;
      if (mismatch === "missing step") delete diagnostic.jobs[1].failedStep;
      if (mismatch === "missing logs") delete diagnostic.jobs[1].log;
      expect(() => parse({ ...active, manual: true, diagnostic })).toThrow(/complete pinned unknown failure evidence/);
    });

  it("retains an explicitly requested unknown repair before any automatic attempt", () => {
    const ciRepair = { ...active, manual: true, diagnostic: inspectable, attempts: 0, attemptedHeads: [] };
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  it.each(["blocked", "launching", "repairing", "publishing", "reviewing"] as const)(
    "retains manual-only unknown evidence during %s without resetting automatic history", phase => {
      const ciRepair = { ...active, phase, manual: true as const, diagnostic: inspectable,
        attempts: 2, attemptedHeads: ["d".repeat(40), "e".repeat(40)],
        ...(["publishing", "reviewing"].includes(phase) ? { repairedHeadSha: "f".repeat(40) } : {}) };
      expect(parse(ciRepair)).toEqual(ciRepair);
      expect(parse(parse(ciRepair))).toEqual(ciRepair);
      if (phase !== "blocked") expect(() => parse({ ...ciRepair, manual: undefined })).toThrow();
    });

  it.each([
    { manualRepairEligible: false }, { manualRepairEligible: "true" },
    ...["actionable", "pending", "obsolete"].map(state => ({ state })),
    { jobs: [] },
    ...[
      { failedStep: undefined }, { log: undefined }, { log: " " }, { testedSha: undefined }, { testedSha: headSha },
      ...["success", "cancelled", "skipped"].map(conclusion => ({ conclusion })),
      ...["code", "infrastructure", "credentials", "policy"].map(classification => ({ classification })),
    ].map(patch => ({ jobs: [{ ...inspectable.jobs[0], ...patch }] })),
  ])("rejects an invalid manual-only eligibility marker %#", patch => {
    expect(() => parse({ ...active, phase: "blocked", diagnostic: { ...inspectable, ...patch } })).toThrow();
  });

  it("retains the historical snapshot while refreshing and rejects invalid freshness", () => {
    const refreshing = { ...active, phase: "diagnosing", diagnosticStatus: "stale", diagnosticReason: "Refreshing current evidence." };
    expect(parse(refreshing)).toEqual(refreshing);
    expect(() => parse({ ...refreshing, diagnosticStatus: "current" })).toThrow();
    expect(() => parse({ ...refreshing, diagnosticStatus: "unknown" })).toThrow();
    expect(() => parse({ phase: "blocked", attempts: 0, attemptedHeads: [], diagnosticStatus: "current" })).toThrow();
  });

  it("retains the required aggregate gate alongside its proved producer", () => {
    const requiredGate = { jobId: "gate-1", name: "CI aggregate", url: "https://github.com/cloudx/example/actions/runs/1/job/2", log: "UPGRADE_RESULT: failure" };
    const repair = { ...ready, diagnostic: { ...diagnostic, jobs: [{ ...diagnostic.jobs[0], requiredGate }] } };
    expect(parse(repair)).toEqual(repair);
    for (const patch of [{ jobId: "job-1" }, { jobId: "" }, { name: "" }, { url: "javascript:alert(1)" }, { log: "x".repeat(32_001) }]) {
      expect(() => parse({ ...repair, diagnostic: { ...repair.diagnostic, jobs: [{ ...repair.diagnostic.jobs[0], requiredGate: { ...requiredGate, ...patch } }] } })).toThrow();
    }
  });

  it("keeps the prelaunch checkpoint before a coding attempt has been allocated", () => {
    const launching = { ...active, phase: "launching", attemptId: undefined };
    expect(parse(launching)).toEqual(launching);
  });

  it("retains individual tested identities when workflows do not share one tested commit", () => {
    const ciRepair = { ...ready, diagnostic: { ...diagnostic, testedSha: undefined, jobs: [diagnostic.jobs[0], { ...diagnostic.jobs[0], runId: "run-2", jobId: "job-2", testedSha: "e".repeat(40) }] } };
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  it.each(["blocked", "pending", "obsolete"] as const)("retains %s diagnosis without launchable logs", state => {
    const ciRepair = { phase: state === "blocked" ? "blocked" : "diagnosing", attempts: 0, attemptedHeads: [], diagnostic: { ...diagnostic, state, reason: "CI identity or runner needs attention.", jobs: [] } };
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  it.each(["blocked", "pending", "obsolete"] as const)("preserves %s jobs whose tested commit could not be verified", state => {
    const ciRepair = { ...ready, phase: state === "blocked" ? "blocked" : "diagnosing", diagnostic: { ...diagnostic, state, testedSha: undefined, jobs: [{ ...diagnostic.jobs[0], testedSha: undefined }] } };
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  it.each([undefined, "c".repeat(40)])("requires every actionable job's tested commit even when the aggregate identity is %s", testedSha => {
    const ciRepair = { ...ready, diagnostic: { ...diagnostic, testedSha, jobs: [{ ...diagnostic.jobs[0], testedSha: undefined }] } };
    expect(() => parse(ciRepair)).toThrow(/Actionable CI diagnostics/);
  });

  it("accepts the exact repair budget, SHA-256 identities and evidence bounds", () => {
    const ciRepair = {
      ...active, phase: "blocked", attempts: MAX_FORGE_CI_REPAIR_ATTEMPTS,
      attemptedHeads: [headSha, "d".repeat(64)], repairedHeadSha: "e".repeat(64), reason: "r".repeat(4096),
      diagnostic: { ...diagnostic, failureKey: "f".repeat(4096), reason: "r".repeat(4096),
        jobs: Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS }, (_, index) => ({ ...diagnostic.jobs[0], jobId: String(index), log: "l".repeat(MAX_FORGE_CI_JOB_LOG_LENGTH) })) },
    };
    expect(ciRepair.diagnostic.jobs.reduce((length, job) => length + job.log.length, 0)).toBe(MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH);
    expect(parse(ciRepair)).toEqual(ciRepair);
  });

  it.each([14, MAX_FORGE_CI_DIAGNOSTIC_JOBS])("retains all %s independently identified failures across repeated parsing", count => {
    const ciRepair = { ...ready, diagnostic: { ...diagnostic,
      jobs: Array.from({ length: count }, (_, index) => ({ ...diagnostic.jobs[0], jobId: String(index), name: `Required leaf ${index}` })) } };
    expect(parse(ciRepair)).toEqual(ciRepair);
    expect(parse(parse(ciRepair))).toEqual(ciRepair);
  });

  it("counts required gate excerpts in the aggregate retained log budget", () => {
    const jobs = Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS }, (_, index) => ({
      ...diagnostic.jobs[0], jobId: String(index), log: "l".repeat(MAX_FORGE_CI_JOB_LOG_LENGTH - 1),
      requiredGate: { jobId: "aggregate", name: "CI aggregate", url: "https://ci.test/jobs/aggregate", log: "f" },
    }));
    const ciRepair = { ...ready, diagnostic: { ...diagnostic, jobs } };
    expect(parse(ciRepair)).toEqual(ciRepair);
    for (const state of ["actionable", "blocked", "pending", "obsolete"] as const) {
      const oversized = { ...ciRepair, phase: state === "actionable" ? "ready" : state === "blocked" ? "blocked" : "diagnosing",
        diagnostic: { ...ciRepair.diagnostic, state, jobs: jobs.map((job, index) => index ? job : { ...job, requiredGate: { ...job.requiredGate, log: "ff" } }) } };
      expect(() => parse(oversized)).toThrow(/CI diagnostic logs.*characters in total/);
    }
  });

  it.each([
    null, {}, [], { ...ready, phase: "unknown" }, { ...ready, phase: ["ready"] },
    ...[-1, 0.5, "1", MAX_FORGE_CI_REPAIR_ATTEMPTS + 1].map(attempts => ({ ...ready, attempts })),
    { ...active, attemptedHeads: [] }, { ...ready, attemptedHeads: [headSha] },
    { ...active, attemptedHeads: ["a".repeat(41)] }, { ...active, attemptedHeads: null },
    { ...active, attempts: 2, attemptedHeads: [headSha, headSha.toUpperCase()] },
    { ...active, attemptedHeads: ["b".repeat(40)] },
    { ...active, attemptId: "1".repeat(36) }, { ...active, attemptId: 7 },
    { ...ready, attemptId: reviewWorkerId }, { ...active, repairedHeadSha: "bad" },
    { ...active, reason: " " }, { ...active, reason: "r".repeat(4097) },
    { ...ready, diagnostic: undefined }, { ...ready, diagnostic: { ...diagnostic, state: "blocked" } },
    { ...ready, diagnostic: { ...diagnostic, state: "pending" } },
    { ...ready, phase: "diagnosing" }, { ...active, attemptId: undefined },
    { ...active, phase: "publishing", attemptId: undefined },
    { ...active, phase: "reviewing", attemptId: undefined },
    { ...active, phase: "publishing" }, { ...active, phase: "reviewing" },
    { ...active, repairedHeadSha: headSha }, { ...ready, phase: "launching" },
    { ...ready, attempts: MAX_FORGE_CI_REPAIR_ATTEMPTS, attemptedHeads: [headSha, "d".repeat(40)] },
  ])("rejects malformed, unbounded or contradictory repair state %#", ciRepair => {
    expect(() => parse(ciRepair)).toThrow();
  });

  it.each([
    null, {}, [], { ...diagnostic, state: "failed" }, { ...diagnostic, state: ["actionable"] },
    { ...diagnostic, sourceHeadSha: "a".repeat(41) }, { ...diagnostic, targetHeadSha: "g".repeat(40) },
    { ...diagnostic, testedSha: "bad" },
    { ...diagnostic, failureKey: " " }, { ...diagnostic, failureKey: "f".repeat(4097) },
    { ...diagnostic, reason: " " }, { ...diagnostic, reason: "r".repeat(4097) },
    { ...diagnostic, jobs: null }, { ...diagnostic, jobs: [] },
    { ...diagnostic, jobs: Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS + 1 }, (_, index) => ({ ...diagnostic.jobs[0], jobId: String(index) })) },
    { ...diagnostic, jobs: [diagnostic.jobs[0], diagnostic.jobs[0]] },
    ...[
      null, {}, { ...diagnostic.jobs[0], runId: " " }, { ...diagnostic.jobs[0], runId: "r".repeat(257) },
      { ...diagnostic.jobs[0], runAttempt: 0 }, { ...diagnostic.jobs[0], runAttempt: 1.5 },
      { ...diagnostic.jobs[0], runAttempt: "1" }, { ...diagnostic.jobs[0], jobId: undefined },
      { ...diagnostic.jobs[0], name: " " }, { ...diagnostic.jobs[0], conclusion: " " },
      ...["success", "cancelled", "skipped", "pending", "unknown"].map(conclusion => ({ ...diagnostic.jobs[0], conclusion })),
      { ...diagnostic.jobs[0], classification: "other" }, { ...diagnostic.jobs[0], testedSha: "bad" },
      { ...diagnostic.jobs[0], testedSha: headSha }, { ...diagnostic.jobs[0], url: "javascript:alert(1)" },
      { ...diagnostic.jobs[0], url: "relative" }, { ...diagnostic.jobs[0], url: "u".repeat(4097) },
      { ...diagnostic.jobs[0], log: 1 }, { ...diagnostic.jobs[0], log: "l".repeat(32_001) },
      { ...diagnostic.jobs[0], log: undefined }, { ...diagnostic.jobs[0], log: " " },
      ...["infrastructure", "credentials", "policy", "unknown"].map(classification => ({ ...diagnostic.jobs[0], classification })),
    ].map(job => ({ ...diagnostic, jobs: [job] })),
  ])("rejects malformed or nonactionable failure evidence marked actionable %#", diagnostic => {
    expect(() => parse({ ...ready, diagnostic })).toThrow();
  });

  it("binds diagnostics to the issue repository and published request", () => {
    for (const repository of [
      { ...worker.repository, provider: "gitlab" }, { ...worker.repository, apiUrl: "https://other.example" },
      { ...worker.repository, projectPath: "other/repository" }, null,
    ]) expect(() => parse({ ...ready, diagnostic: { ...diagnostic, repository } })).toThrow();
    for (const changeNumber of [0, 1.5, "12", 13])
      expect(() => parse({ ...ready, diagnostic: { ...diagnostic, changeNumber } })).toThrow();
    expect(() => parseWorkers([{ ...owned, changeNumber: undefined, ciRepair: ready }])).toThrow();
    expect(() => parseWorkers([{ ...owned, kind: "review", ciRepair: ready }])).toThrow(/issue/i);
  });
});

describe("Persisted CI transport recovery", () => {
  const testedSha = "c".repeat(40);
  const diagnostic: ForgeCiDiagnostic = {
    repository: worker.repository, changeNumber: 12, sourceHeadSha: headSha, targetHeadSha: "b".repeat(40), testedSha,
    failureKey: "run-1:1:job-1", state: "blocked", reason: "Artifact download failed: ECONNRESET",
    jobs: [{ runId: "run-1", runAttempt: 1, jobId: "job-1", name: "Isolated full verifier",
      url: "https://github.com/cloudx/example/actions/runs/1/job/1", conclusion: "failure", testedSha,
      classification: "infrastructure", retryableFailure: "artifact_transport", failedStep: { name: "Download artifacts", number: 4 },
      log: "Unable to download artifact(s): Failed to GetSignedArtifactURL: Unable to make request: ECONNRESET" }],
  };
  const action = { runId: "run-1", runAttempt: 1, phase: "requesting", requestedAt: "2026-11-04T19:20:46.000Z", diagnostic };
  const owned = { ...worker, changeNumber: 12, headSha };
  const parse = (ciRecovery: unknown) => parseWorkers([{ ...owned, ciRecovery }])[0].ciRecovery;
  const parseDiagnostic = (value: unknown) => parseWorkers([{ ...owned,
    ciRepair: { phase: "blocked", attempts: 0, attemptedHeads: [], diagnostic: value } }])[0].ciRepair?.diagnostic;

  it("retains trusted transport evidence and historical recovery independently of source repair", () => {
    for (const phase of ["requesting", "waiting", "observed"]) {
      const recovery = { actions: [{ ...action, phase, ...(phase === "observed" ? { observedAttempt: 2 } : {}) }] };
      expect(parse(recovery)).toEqual(recovery);
      expect(parse(recovery)).not.toBe(recovery);
      expect(parseWorkers([{ ...owned, headSha: "d".repeat(40), ciRecovery: recovery }])[0].ciRecovery).toEqual(recovery);
    }
    expect(parseDiagnostic(diagnostic)).toEqual(diagnostic);
    for (const phase of ["requesting", "waiting"]) {
      const propagated = { actions: [{ ...action, phase, observedAttempt: 2 }] };
      expect(parse(propagated)).toEqual(propagated);
    }
    const recovery = { actions: [{ ...action, phase: "observed", observedAttempt: 2 },
      { ...action, runAttempt: 2, phase: "waiting", diagnostic: { ...diagnostic, jobs: [{ ...diagnostic.jobs[0], runAttempt: 2 }] } }] };
    expect(recovery.actions).toHaveLength(MAX_FORGE_CI_RECOVERY_ATTEMPTS);
    expect(parse(recovery)).toEqual(recovery);
  });

  it.each([
    { retryableFailure: "unknown" }, { classification: "code" }, { classification: "credentials" },
    { log: undefined }, { log: " " }, { testedSha: undefined }, { failedStep: undefined }, { conclusion: "success" },
    { failedStep: null }, { failedStep: {} }, { failedStep: { name: " ", number: 4 } },
    { failedStep: { name: "x".repeat(4097), number: 4 } },
    ...[0, -1, 1.5, "4"].map(number => ({ failedStep: { name: "Download artifacts", number } })),
  ])("rejects unsupported transport evidence %#", patch => {
    expect(() => parseDiagnostic({ ...diagnostic, jobs: [{ ...diagnostic.jobs[0], ...patch }] })).toThrow();
  });

  it.each([
    null, {}, { actions: [] }, { actions: null }, { actions: Array.from({ length: 3 }, () => action) },
    ...[0, -1, 1.5, "1"].map(runAttempt => ({ actions: [{ ...action, runAttempt }] })),
    { actions: [{ ...action, runId: " " }] }, { actions: [{ ...action, runId: "r".repeat(257) }] },
    { actions: [{ ...action, phase: "unknown" }] }, { actions: [{ ...action, requestedAt: "2026-11-04" }] },
    { actions: [{ ...action, requestedAt: "2026-02-31T00:00:00.000Z" }] },
    { actions: [{ ...action, reason: " " }] }, { actions: [{ ...action, reason: "r".repeat(4097) }] },
    { actions: [{ ...action, phase: "observed" }] },
    ...[0, 1, 1.5, "2"].map(observedAttempt => ({ actions: [{ ...action, phase: "observed", observedAttempt }] })),
    { actions: [action, { ...action, runAttempt: 2 }] },
    { actions: [{ ...action, phase: "observed", observedAttempt: 2 }, { ...action, phase: "waiting" }] },
  ])("rejects unbounded or contradictory recovery history %#", recovery => {
    expect(() => parse(recovery)).toThrow();
  });

  it.each([
    { state: "pending" }, { testedSha: undefined }, { testedSha: "d".repeat(40) }, { jobs: [] },
    { repository: { ...worker.repository, projectPath: "other/repo" } }, { changeNumber: 13 },
    ...[{ runId: "other-run" }, { runAttempt: 2 }, { retryableFailure: undefined }, { classification: "unknown", retryableFailure: undefined }]
      .map(patch => ({ jobs: [{ ...diagnostic.jobs[0], ...patch }] })),
  ])("binds each recovery to its one trusted run and tested identity %#", patch => {
    expect(() => parse({ actions: [{ ...action, diagnostic: { ...diagnostic, ...patch } }] })).toThrow();
  });

  it("requires an issue owner and published request", () => {
    const ciRecovery = { actions: [action] };
    expect(() => parseWorkers([{ ...owned, kind: "review", ciRecovery }])).toThrow(/issue/i);
    expect(() => parseWorkers([{ ...owned, changeNumber: undefined, ciRecovery }])).toThrow();
  });
});

describe("Review body limits", () => {
  const review = { kind: "review" as const, headSha, event: "approve" as const, comments: [], body: "x".repeat(100_000) };

  it.each([99_999, 100_000])("accepts a %i-character worker report", length => {
    const input = { ...review, body: "x".repeat(length) };
    expect(parseWorkerReport(input)).toEqual(input);
  });

  it("reserves scope space for drafts without increasing worker report limits", () => {
    expect(() => parseWorkerReport({ ...review, body: `${review.body}x` })).toThrow("Invalid review body.");
    const draft = { ...review, body: "x".repeat(100_512) };
    expect(parseReview(draft).body.length).toBe(100_512);
    expect(() => parseReview({ ...draft, body: `${draft.body}x` })).toThrow("Invalid review body.");
    expect(() => parseWorkerReport({ ...report, body: "x".repeat(100_001) })).toThrow("Invalid change body.");
  });

  it.each(["initial", "incremental", "rewritten", "unchanged"] as const)("fits a maximum-length %s report and 64-character revision evidence in a draft", kind => {
    const previous = { headSha: "b".repeat(64), baseSha: "c".repeat(64), mergeBaseSha: "d".repeat(64) };
    const current = { ...previous, headSha: "a".repeat(64) };
    const scope: ForgeReviewScope = { kind, current, ...(kind === "initial" ? {} : { previous }) };
    const report = parseWorkerReport({ ...review, headSha: current.headSha });
    if (report.kind !== "review") throw new Error("Expected a review report.");
    const draft = parseScopedReview(report, scope);
    expect(draft.body).toBe(`${reviewScopeSummary(scope)}\n\n${review.body}`);
    expect(draft.body.length).toBeLessThanOrEqual(100_512);
    expect(draft.headSha).toBe(current.headSha);
  });

  it("rejects missing or mismatched comparison evidence before building a draft", () => {
    expect(() => parseScopedReview(review, undefined)).toThrow(/comparison evidence/);
    expect(() => parseScopedReview(review, { kind: "initial", current: { headSha: "b".repeat(40), baseSha: headSha, mergeBaseSha: headSha } })).toThrow(/comparison evidence/);
  });
});

describe("Saved review comparison evidence", () => {
  const revision = { headSha, baseSha: "b".repeat(40), mergeBaseSha: "c".repeat(40) };
  const draft = { id: reviewWorkerId, startedAt: worker.startedAt, headSha, body: "Reviewed.", comments: [], event: "approve", status: "draft" };
  const reviewed = { ...worker, kind: "review", headSha, draft, reviewBaseline: { reviewId: draft.id, revision } };

  it("retains the last completed revision independently of the active attempt and editable report", () => {
    const saved = { ...reviewed, headSha: "d".repeat(40), draft: undefined, reviewHistory: [draft] };
    expect(parseWorkers([saved])[0]).toEqual(saved);
    expect(parseWorkers([saved])[0].reviewBaseline).not.toBe(saved.reviewBaseline);
  });

  it.each([
    null, {}, { reviewId: draft.id },
    { reviewId: worker.id, revision },
    { reviewId: draft.id, revision: { ...revision, headSha: "d".repeat(40) } },
    { reviewId: draft.id, revision: { ...revision, baseSha: "b".repeat(41) } },
    { reviewId: draft.id, revision: { ...revision, mergeBaseSha: undefined } },
  ])("rejects missing or mismatched completed baseline evidence %#", reviewBaseline => {
    expect(() => parseWorkers([{ ...reviewed, reviewBaseline }])).toThrow();
  });

  it("rejects a baseline without its completed review or attached to an issue", () => {
    expect(() => parseWorkers([{ ...reviewed, draft: undefined }])).toThrow(/most recent completed/);
    expect(() => parseWorkers([{ ...reviewed, kind: "issue" }])).toThrow(/Only review/);
    const newer = { ...draft, id: worker.id, headSha: "d".repeat(40) };
    expect(() => parseWorkers([{ ...reviewed, draft: newer, reviewHistory: [draft] }])).toThrow(/most recent completed/);
  });

  const completion = { attemptId: reviewWorkerId, deadlineAt: "2026-09-08T01:00:00.000Z", reviewScope: { kind: "initial", current: revision } };
  it.each(["initial", "incremental", "rewritten", "unchanged"])("round-trips %s attempt scope without promoting it to a baseline", kind => {
    const reviewScope = { kind, current: revision, ...(kind === "initial" ? {} : { previous: revision }) };
    const saved = { ...worker, kind: "review", headSha, attemptId: reviewWorkerId, completion: { ...completion, reviewScope } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed.completion).toEqual(saved.completion);
    expect(parsed.reviewBaseline).toBeUndefined();
  });

  it.each([
    null, {}, { kind: "unknown", current: revision },
    { kind: "initial", current: revision, previous: revision },
    { kind: "incremental", current: revision },
    { kind: "unchanged", current: revision, previous: { ...revision, mergeBaseSha: "d".repeat(40) } },
    { kind: "initial", current: { ...revision, headSha: "d".repeat(40) } },
    { kind: "rewritten", current: revision, previous: { ...revision, baseSha: "bad" } },
  ])("rejects malformed or inconsistent attempt scope %#", reviewScope => {
    expect(() => parseWorkers([{ ...worker, kind: "review", headSha, attemptId: reviewWorkerId, completion: { ...completion, reviewScope } }])).toThrow();
  });

  it("requires scope to belong to a review and match its saved report even after retirement", () => {
    expect(() => parseWorkers([{ ...worker, completion }])).toThrow(/review attempt/);
    const report = { kind: "review", headSha: "d".repeat(40), event: "approve", comments: [], body: "Done." };
    expect(() => parseWorkers([{ ...reviewed, completion: { ...completion, report } }])).toThrow(/review attempt/);
  });
});

describe("Issue completion reports", () => {
  it("keeps discussion replies separate from requested resolutions", () => {
    expect(parseWorkerReport(report)).toEqual(report);
    expect(parseWorkerReport({ ...report, discussionReplies: undefined })).toEqual({ ...report, discussionReplies: [] });
  });

  it("accepts 100 replies and the maximum discussion ID and body lengths", () => {
    const discussionReplies = Array.from({ length: 100 }, (_, index) => ({ discussionId: `discussion-${index}`, body: "Addressed." }));
    discussionReplies[0] = { discussionId: "d".repeat(256), body: "b".repeat(20_000) };
    expect(parseWorkerReport({ ...report, discussionReplies })).toEqual({ ...report, discussionReplies });
  });

  it.each([
    ["null replies", null],
    ["non-array replies", {}],
    ["too many replies", Array.from({ length: 101 }, (_, index) => ({ discussionId: `reply-${index}`, body: "Fixed." }))],
    ["duplicate discussions", [report.discussionReplies[0], report.discussionReplies[0]]],
    ["missing discussion ID", [{ body: "Fixed." }]],
    ["numeric discussion ID", [{ discussionId: 7, body: "Fixed." }]],
    ["empty discussion ID", [{ discussionId: "", body: "Fixed." }]],
    ["blank discussion ID", [{ discussionId: " \n", body: "Fixed." }]],
    ["oversized discussion ID", [{ discussionId: "d".repeat(257), body: "Fixed." }]],
    ["missing body", [{ discussionId: "reply-one" }]],
    ["numeric body", [{ discussionId: "reply-one", body: 7 }]],
    ["empty body", [{ discussionId: "reply-one", body: "" }]],
    ["blank body", [{ discussionId: "reply-one", body: " \n" }]],
    ["oversized body", [{ discussionId: "reply-one", body: "b".repeat(20_001) }]],
    ["non-object reply", [null]]
  ])("rejects %s", (_name, discussionReplies) => {
    expect(() => parseWorkerReport({ ...report, discussionReplies })).toThrow();
  });

  it("continues to parse review completion reports", () => {
    const review = { kind: "review", headSha, event: "comment", body: "Looks sound.", comments: [] };
    expect(parseWorkerReport(review)).toEqual(review);
  });
});

describe("Issue working-file handoffs", () => {
  const handoff = { headSha, status: "ready" as const, retainedPaths: ["debug_tooling/notes.txt", "src/experiment.ts"], details: "Diagnostics and an unrelated experiment remain in the checkout." };

  it.each(["ready", "needs_work"])("preserves a %s handoff and independent remaining files", status => {
    const completed = { ...report, handoff: { ...handoff, status } };
    expect(parseWorkerReport(completed)).toEqual(completed);
  });

  it("accepts exact SHA-256 commits, literal whitespace names, and an empty remaining-file list", () => {
    for (const retainedPaths of [[], ["notes with spaces.txt", "line\nbreak.txt"], ["p".repeat(4096)], Array.from({ length: 10_000 }, (_, i) => `file-${i}`)]) {
      const completed = { ...report, handoff: { ...handoff, headSha: "A".repeat(64), retainedPaths } };
      expect(parseWorkerReport(completed)).toEqual(completed);
    }
  });

  it("persists ignored evidence separately from the exact working-file inventory", () => {
    const completed = { ...report, handoff: { ...handoff, retainedEvidencePaths: [".cache/evidence.log", "dist/research"] } };
    const pendingPublication = { report: completed, handoff: { headSha, retainedPaths: handoff.retainedPaths, retainedEvidencePaths: ["dist/research", ".cache/evidence.log"] }, repliedDiscussionIds: [] };
    expect(parseWorkerReport(completed)).toEqual(completed);
    expect(parseWorkers([{ ...worker, pendingPublication }])[0].pendingPublication).toEqual(pendingPublication);
    for (const retainedEvidencePaths of [undefined, [], [".cache/evidence.log"], ["dist/other"]])
      expect(() => parseWorkers([{ ...worker, pendingPublication: { ...pendingPublication, handoff: { ...pendingPublication.handoff, retainedEvidencePaths } } }])).toThrow(/handoff/);
  });

  it.each([null, {}, ["same", "same"], [1], [""], ["/absolute"], ["../parent"], ["a/../b"], ["a/./b"], ["a//b"], ["a/"], ["a\\b"], ["a\0b"], ["C:/outside"], [".git"], ["a/.git/config"], ["p".repeat(4097)]])("rejects malformed ignored evidence %#", retainedEvidencePaths => {
    expect(() => parseWorkerReport({ ...report, handoff: { ...handoff, retainedEvidencePaths } })).toThrow();
  });

  it("persists explicit disposable generated paths and requires the same publication selection", () => {
    const disposableGeneratedPaths = ["test-results/coverage-html", "test-results/repeated-coverage"];
    const completed = { ...report, handoff: { ...handoff, retainedEvidencePaths: ["test-results/validation.log"], disposableGeneratedPaths } };
    const captured = { headSha, retainedPaths: handoff.retainedPaths, retainedEvidencePaths: completed.handoff.retainedEvidencePaths,
      disposableGeneratedPaths: [...disposableGeneratedPaths].reverse() };
    const pendingPublication = { report: completed, handoff: captured, repliedDiscussionIds: [] };
    expect(parseWorkerReport(completed)).toEqual(completed);
    expect(parseWorkers([{ ...worker, pendingPublication }])[0].pendingPublication).toEqual(pendingPublication);
    for (const disposableGeneratedPaths of [undefined, [], ["test-results/coverage-html"], ["test-results/other"]])
      expect(() => parseWorkers([{ ...worker, pendingPublication: { ...pendingPublication, handoff: { ...captured, disposableGeneratedPaths } } }])).toThrow(/handoff/);
    expect(() => parseWorkers([{ ...worker, pendingPublication: { ...pendingPublication,
      report: { ...report, handoff: { ...completed.handoff, disposableGeneratedPaths: undefined } } } }])).toThrow(/handoff/);
  });

  it.each([null, {}, ["same", "same"], [1], [""], ["/absolute"], ["../parent"], ["a/../b"], ["a/./b"], ["a//b"], ["a/"], ["a\\b"],
    ["a\0b"], ["a\nb"], ["a\rb"], ["a\tb"], ["a\u001fb"], ["a\u007fb"], ["a\u0085b"], ["C:/outside"], [".git"], ["a/.git/config"],
    ["p".repeat(4097)], Array.from({ length: 10_001 }, (_, i) => `file-${i}`)])("rejects malformed disposable generated paths %#", disposableGeneratedPaths => {
    expect(() => parseWorkerReport({ ...report, handoff: { ...handoff, disposableGeneratedPaths } })).toThrow();
    const pendingPublication = { report, handoff: { headSha, retainedPaths: [], disposableGeneratedPaths }, repliedDiscussionIds: [] };
    expect(() => parseWorkers([{ ...worker, pendingPublication }])).toThrow();
  });

  it.each(["retainedPaths", "retainedEvidencePaths"])("protects %s from exact, parent, and child disposal selections", retainedField => {
    for (const disposable of ["test-results/coverage", "test-results", "test-results/coverage/index.html"]) {
      const paths = { retainedPaths: [], [retainedField]: ["test-results/coverage"], disposableGeneratedPaths: [disposable] };
      expect(() => parseWorkerReport({ ...report, handoff: { ...handoff, ...paths } })).toThrow(/overlap/);
      const pendingPublication = { report, handoff: { headSha, ...paths }, repliedDiscussionIds: [] };
      expect(() => parseWorkers([{ ...worker, pendingPublication }])).toThrow(/overlap/);
    }
  });

  it.each([
    ["test-results/coverage", "test-results/coverage/nested"],
    ["test-results/coverage/nested", "test-results/coverage"],
  ])("rejects overlapping disposable generated roots %j and %j", (...disposableGeneratedPaths) => {
    expect(() => parseWorkerReport({ ...report, handoff: { ...handoff, disposableGeneratedPaths } })).toThrow(/overlap/);
    const pendingPublication = { report, handoff: { headSha, retainedPaths: [], disposableGeneratedPaths }, repliedDiscussionIds: [] };
    expect(() => parseWorkers([{ ...worker, pendingPublication }])).toThrow(/overlap/);
  });

  it("accepts sibling generated paths and an empty disposable selection", () => {
    for (const disposableGeneratedPaths of [[], ["test-results/coverage-generated"]]) {
      const completed = { ...report, handoff: { ...handoff, retainedEvidencePaths: ["test-results/coverage"], disposableGeneratedPaths } };
      expect(parseWorkerReport(completed)).toEqual(completed);
    }
  });

  it.each([
    null, {}, [],
    { ...handoff, status: "done" }, { ...handoff, status: ["ready"] },
    ...["a".repeat(39), "a".repeat(41), "a".repeat(63), "g".repeat(40), `${headSha}\n`].map(headSha => ({ ...handoff, headSha })),
    { ...handoff, details: " " }, { ...handoff, details: "d".repeat(100_001) },
    ...[null, {}, ["same", "same"], [1], [""], ["/absolute"], ["../parent"], ["a/../b"], ["a/./b"], ["a//b"], ["a/"], ["a\\b"], ["a\0b"], ["C:/outside"], ["p".repeat(4097)], Array.from({ length: 10_001 }, (_, i) => `file-${i}`)].map(retainedPaths => ({ ...handoff, retainedPaths })),
  ])("rejects malformed or unsafe handoff evidence %#", handoff => {
    expect(() => parseWorkerReport({ ...report, handoff })).toThrow();
  });

  it("rejects publication handoffs on review reports", () => {
    expect(() => parseWorkerReport({ kind: "review", headSha, event: "comment", body: "Review", comments: [], handoff })).toThrow(/issue/);
  });

  it("persists the captured commit and paths before and after pushing the same commit", () => {
    for (const head of [undefined, headSha]) {
      const pendingPublication = { report: { ...report, handoff }, handoff: { headSha, retainedPaths: [...handoff.retainedPaths].reverse() }, ...(head ? { headSha: head } : {}), repliedDiscussionIds: [] };
      expect(parseWorkers([{ ...worker, pendingPublication }])[0].pendingPublication).toEqual(pendingPublication);
    }
  });

  it.each([
    { handoff: undefined },
    { handoff: { headSha: "b".repeat(40), retainedPaths: handoff.retainedPaths } },
    { handoff: { headSha, retainedPaths: [handoff.retainedPaths[0]] } },
    { handoff: { headSha, retainedPaths: ["other.txt", handoff.retainedPaths[0]] } },
    { handoff: { headSha: "a".repeat(41), retainedPaths: handoff.retainedPaths } },
    { headSha: "b".repeat(40) },
    { report: { ...report, handoff: { ...handoff, status: "needs_work" } } },
    { baseUpdate: { expectedHeadSha: headSha, baseBranch: "main" } },
  ])("rejects publication that changes or omits the ready handoff %#", fields => {
    const pendingPublication = { report: { ...report, handoff }, handoff: { headSha, retainedPaths: handoff.retainedPaths }, repliedDiscussionIds: [], ...fields };
    expect(() => parseWorkers([{ ...worker, pendingPublication }])).toThrow(/handoff/);
  });

  it("retains a runtime-captured clean handoff for a report without explicit working files", () => {
    const pendingPublication = { report, handoff: { headSha, retainedPaths: [] }, repliedDiscussionIds: [] };
    expect(parseWorkers([{ ...worker, pendingPublication }])[0].pendingPublication).toEqual(pendingPublication);
  });
});

describe("Saved cleanup notifications", () => {
  it("preserves the announced blocker independently of the current error", () => {
    const saved = { ...worker, status: "completed" as const, resourceCleanupNotificationDigest: "a".repeat(64) };
    expect(parseWorkers([saved])[0]).toEqual(saved);
  });

  it.each([null, 42, "", "a".repeat(63), "a".repeat(65), "x".repeat(64)])("rejects a malformed announced blocker %#", resourceCleanupNotificationDigest => {
    expect(() => parseWorkers([{ ...worker, resourceCleanupNotificationDigest }])).toThrow("Invalid disposable cleanup notification digest.");
  });
});

describe("Saved retained checkouts", () => {
  const retainedWorkspace = { worktreePath: "/owned/checkout", retainedPaths: ["notes.txt", "src/experiment.ts"] };

  it.each(["completed", "cleanup_failed", "failed", "paused"])("preserves the recovery path and file names while %s", status => {
    const saved = { ...worker, status, retainedWorkspace };
    const parsed = parseWorkers([saved])[0];
    expect(parsed).toEqual(saved);
    expect(parsed.retainedWorkspace).not.toBe(retainedWorkspace);
  });

  it.each([
    null, {}, { ...retainedWorkspace, worktreePath: " " }, { ...retainedWorkspace, worktreePath: "bad\0path" },
    { ...retainedWorkspace, worktreePath: "p".repeat(4097) }, { ...retainedWorkspace, retainedPaths: ["../outside"] },
    { ...retainedWorkspace, retainedPaths: ["same", "same"] },
    { ...retainedWorkspace, reason: " " }, { ...retainedWorkspace, reason: 42 }, { ...retainedWorkspace, reason: "x".repeat(4097) },
  ])("rejects malformed recovery information %#", retainedWorkspace => {
    expect(() => parseWorkers([{ ...worker, retainedWorkspace }])).toThrow();
  });

  it("persists a specific unpublished-work retention reason", () => {
    const retained = { ...retainedWorkspace, retainedPaths: [".git"], reason: "Unpublished commits need recovery." };
    expect(parseWorkers([{ ...worker, status: "completed", retainedWorkspace: retained }])[0].retainedWorkspace).toEqual(retained);
  });

  it("requires any still-owned checkout to match the retained location", () => {
    expect(parseWorkers([{ ...worker, worktreePath: retainedWorkspace.worktreePath, retainedWorkspace }])[0].retainedWorkspace).toEqual(retainedWorkspace);
    expect(() => parseWorkers([{ ...worker, worktreePath: "/another/checkout", retainedWorkspace }])).toThrow(/match/);
  });
});

describe("Rebase completion reports", () => {
  const rebase = { outcome: "resolved", validation: "passed", details: "Resolved both edits and ran the affected tests." };

  it.each([
    { outcome: "resolved", validation: "passed" },
    { outcome: "resolved", validation: "failed" },
    { outcome: "blocked", validation: "passed" },
    { outcome: "blocked", validation: "failed" },
    { details: "d".repeat(100_000) },
  ])("preserves the reported resolution and validation for the workflow decision %#", result => {
    const completed = { ...report, rebase: { ...rebase, ...result } };
    expect(parseWorkerReport(completed)).toEqual(completed);
    expect(parseWorkers([{ ...worker, pendingPublication: { report: completed, repliedDiscussionIds: [] } }])[0].pendingPublication!.report).toEqual(completed);
  });

  it.each([
    null, [], "resolved", {},
    { ...rebase, outcome: undefined }, { ...rebase, outcome: ["resolved"] },
    { ...rebase, outcome: "complete" }, { ...rebase, outcome: true },
    { ...rebase, validation: undefined }, { ...rebase, validation: ["passed"] },
    { ...rebase, validation: "unknown" }, { ...rebase, validation: true },
    { ...rebase, details: undefined }, { ...rebase, details: 7 },
    { ...rebase, details: " \n" }, { ...rebase, details: "d".repeat(100_001) },
  ])("rejects malformed live and saved resolution evidence %#", rebase => {
    const completed = { ...report, rebase };
    expect(() => parseWorkerReport(completed)).toThrow();
    expect(() => parseWorkers([{ ...worker, pendingPublication: { report: completed, repliedDiscussionIds: [] } }])).toThrow();
  });

  it("rejects rebase results submitted by a review worker", () => {
    expect(() => parseWorkerReport({ kind: "review", headSha, event: "comment", body: "Review", comments: [], rebase })).toThrow(/issue/);
  });
});

describe("Saved merge conflicts", () => {
  const conflict = { headSha, targetHeadSha: "b".repeat(40) };
  const conflicted = { ...worker, headSha, changeNumber: 7, mergeConflict: conflict };

  it("retains the exact published and target revision across persistence", () => {
    const parsed = parseWorkers([conflicted])[0];
    expect(parsed.mergeConflict).toEqual(conflict);
    expect(parsed.mergeConflict).not.toBe(conflict);
  });

  it.each([null, [], {}, { ...conflict, headSha: "bad" }, { ...conflict, targetHeadSha: "b".repeat(41) },
    { ...conflict, headSha: "c".repeat(40) }, { ...conflict, targetHeadSha: null }])("rejects invalid conflict evidence %#", mergeConflict => {
    expect(() => parseWorkers([{ ...conflicted, mergeConflict }])).toThrow();
  });

  it.each([{ kind: "review" }, { changeNumber: undefined }, { headSha: undefined }])("requires an issue with the matching published head %#", fields => {
    expect(() => parseWorkers([{ ...conflicted, ...fields }])).toThrow(/matching published issue/);
  });
});

describe("Saved rebase recovery", () => {
  const resultHeadSha = "b".repeat(40);
  const recovery: NonNullable<ForgeWorker["rebaseRecovery"]> = {
    branch: "cloudx/forge/worker", baseBranch: "main",
    expectedHeadSha: headSha, originalHeadSha: "c".repeat(40), targetHeadSha: "d".repeat(40), phase: "resolving",
  };
  const recovering = {
    ...worker, changeNumber: 12, headSha,
    repositoryPath: "/owned/repository", worktreePath: "/owned/checkout", branch: recovery.branch,
    rebaseRecovery: recovery,
  };

  it.each([
    { phase: "resolving" },
    { phase: "publishing", headSha: resultHeadSha },
    { phase: "reviewing", headSha: resultHeadSha },
  ])("round-trips the published lease, unpublished original work, target and recovery progress %#", progress => {
    const saved = { ...recovering, rebaseRecovery: { ...recovery, ...progress } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.rebaseRecovery).not.toBe(saved.rebaseRecovery);
  });

  it.each(["publishing", "reviewing"])("accepts the confirmed result as the worker head while %s", phase => {
    const saved = { ...recovering, headSha: resultHeadSha, rebaseRecovery: { ...recovery, phase, headSha: resultHeadSha } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it("accepts exact SHA-256 commits and preserves their spelling", () => {
    const saved = { ...recovering, headSha: "A".repeat(64), rebaseRecovery: {
      ...recovery, expectedHeadSha: "A".repeat(64), originalHeadSha: "B".repeat(64), targetHeadSha: "C".repeat(64),
      phase: "publishing", headSha: "D".repeat(64),
    } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it.each(["prepared", "dispatching", "dispatched"] as const)("retains a bound %s launch checkpoint", state => {
    const attemptId = "22222222-2222-4222-8222-222222222222";
    const saved = { ...recovering, attemptId, completion: { attemptId, deadlineAt: "2026-12-02T03:00:00.000Z" },
      rebaseRecovery: { ...recovery, launch: { repository: { ...worker.repository }, changeNumber: 12, state,
        ...(state === "prepared" ? {} : { attemptId }), modelCapacityRecovery: "continuation" } } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.rebaseRecovery!.launch!.repository).not.toBe(saved.rebaseRecovery.launch.repository);
  });

  it.each([
    { state: "unknown" }, { changeNumber: 99 },
    { repository: { ...worker.repository, projectPath: "other/repository" } },
    { state: "prepared", attemptId: "22222222-2222-4222-8222-222222222222" },
    { state: "dispatching", attemptId: "22222222-2222-4222-8222-222222222222" },
    { state: "dispatched" }, { modelCapacityRecovery: "retry" },
  ])("rejects inconsistent launch proof %#", patch => {
    expect(() => parseWorkers([{ ...recovering, rebaseRecovery: { ...recovery, launch: {
      repository: worker.repository, changeNumber: 12, state: "prepared", ...patch,
    } } }])).toThrow(/launch/);
  });

  it.each([{ tabId: "tab" }, { pendingContinuation: { message: "Retained", deliveryAttemptId: reviewWorkerId } }])("rejects prepared proof with possible native ownership %#", patch => {
    expect(() => parseWorkers([{ ...recovering, ...patch, rebaseRecovery: { ...recovery, launch: {
      repository: worker.repository, changeNumber: 12, state: "prepared",
    } } }])).toThrow(/launch/);
  });

  it.each(["expectedHeadSha", "originalHeadSha", "targetHeadSha", "headSha"])("rejects inexact or malformed %s commits", field => {
    for (const invalid of [null, 7, "", "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), `${headSha}\n`, `${"a".repeat(63)}\n`, "g".repeat(40)]) {
      expect(() => parseWorkers([{ ...recovering, rebaseRecovery: {
        ...recovery, phase: "publishing", headSha: resultHeadSha, [field]: invalid,
      } }]), `invalid ${field}: ${JSON.stringify(invalid)}`).toThrow(/rebase/);
    }
  });

  it.each([
    null, [], "resolving", {},
    { ...recovery, expectedHeadSha: undefined }, { ...recovery, originalHeadSha: undefined },
    { ...recovery, targetHeadSha: undefined },
    { ...recovery, branch: undefined }, { ...recovery, branch: " " },
    { ...recovery, branch: "different" }, { ...recovery, branch: "b".repeat(1025) },
    { ...recovery, baseBranch: undefined }, { ...recovery, baseBranch: " " },
    { ...recovery, baseBranch: "different" }, { ...recovery, baseBranch: "b".repeat(1025) },
    { ...recovery, phase: undefined }, { ...recovery, phase: "complete" },
    { ...recovery, phase: ["resolving"] }, { ...recovery, headSha: resultHeadSha },
    { ...recovery, phase: "publishing" }, { ...recovery, phase: "reviewing" },
    { ...recovery, phase: "publishing", headSha },
    { ...recovery, phase: "reviewing", headSha: headSha.toUpperCase() },
  ])("rejects a malformed recovery checkpoint %#", rebaseRecovery => {
    expect(() => parseWorkers([{ ...recovering, rebaseRecovery }])).toThrow();
  });

  it.each([
    { kind: "review" }, { changeNumber: undefined },
    { repositoryPath: undefined }, { repositoryPath: " " },
    { worktreePath: undefined }, { worktreePath: " " },
    { branch: undefined }, { branch: "different" }, { baseBranch: "different" },
    { headSha: undefined }, { headSha: "unverified" }, { headSha: resultHeadSha },
  ])("rejects recovery detached from its owned issue and observed published commit %#", invalid => {
    expect(() => parseWorkers([{ ...recovering, ...invalid }])).toThrow(/rebase recovery/i);
  });
});

describe("Saved provider retry deadlines", () => {
  const scheduled = { ...worker, autoReview, providerRetryAt: "2026-09-10T18:00:00.000Z" };
  it("preserves a canonical provider retry deadline", () => {
    expect(parseWorkers([scheduled])).toEqual([scheduled]);
  });

  it.each([null, 7, "", "tomorrow", "2026-09-10T18:00:00Z", "2026-02-30T18:00:00.000Z"])("rejects an invalid provider retry deadline %j", providerRetryAt => {
    expect(() => parseWorkers([{ ...worker, providerRetryAt }])).toThrow(/provider retry deadline/);
  });

  it.each([
    { kind: "review", autoReview: undefined }, { status: "running" }, { status: "stopped" },
    { autoReview: undefined }, { autoReview: { ...autoReview, enabled: false } },
    { mergeAttempted: true, changeNumber: 12, headSha },
    { publicationState: "creating" }, { publicationState: "uncertain" },
    { pendingPublication: { report, headSha, repliedDiscussionIds: [] } },
    { pendingPublication: { report, headSha, confirmed: true, repliedDiscussionIds: [], replyingToDiscussionId: "reply-one" } },
  ])("rejects a scheduled resume without a safe paused issue loop %#", invalid => {
    expect(() => parseWorkers([{ ...scheduled, ...invalid }])).toThrow(/provider retry deadline/);
  });
});

describe("Saved issue merge attempts", () => {
  it.each([undefined, { ...autoReview, enabled: false }, autoReview])("preserves an issue merge attempt independently of automatic review %#", loop => {
    const saved = { ...worker, changeNumber: 12, headSha, mergeAttempted: true, autoReview: loop };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it.each([
    { mergeAttempted: false }, { mergeAttempted: "true" }, { mergeAttempted: null },
    { kind: "review" }, { changeNumber: undefined }, { headSha: undefined },
    { headSha: "invalid" }, { headSha: "a".repeat(41) }, { headSha: `${headSha}\n` },
    { headSha: `${"a".repeat(63)}\n` },
  ])("rejects a merge attempt without a valid published issue head %#", invalid => {
    expect(() => parseWorkers([{ ...worker, changeNumber: 12, headSha, mergeAttempted: true, ...invalid }])).toThrow(/merge attempt/);
  });

  it("rejects a merge attempt stored inside automatic review instead of silently dropping it", () => {
    expect(() => parseWorkers([{ ...worker, changeNumber: 12, headSha, autoReview: { ...autoReview, phase: "merging", mergeAttempted: true } }])).toThrow(/merge attempt/);
  });
});

describe("Saved issue publication checkpoints", () => {
  const updateReport = { ...report, discussionReplies: [], resolvedDiscussionIds: [] };
  const baseUpdate = { expectedHeadSha: headSha, baseBranch: "main" };
  const updatedHeadSha = "b".repeat(40);
  it.each([
    { baseUpdate },
    { baseUpdate: { ...baseUpdate, headSha: updatedHeadSha } },
    { baseUpdate: { ...baseUpdate, headSha: updatedHeadSha }, headSha: updatedHeadSha },
  ])("preserves base update intent, local commit and pushed commit separately %#", progress => {
    const saved = { ...worker, changeNumber: 7, headSha, pendingPublication: { report: updateReport, repliedDiscussionIds: [], ...progress } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it.each([
    { baseUpdate: null },
    { baseUpdate: { baseBranch: "main" } },
    { baseUpdate: { ...baseUpdate, expectedHeadSha: "unverified" } },
    { baseUpdate: { ...baseUpdate, baseBranch: "" } },
    { baseUpdate: { ...baseUpdate, baseBranch: "different" } },
    { baseUpdate: { ...baseUpdate, headSha: "unverified" } },
    { baseUpdate: { ...baseUpdate, headSha } },
    { baseUpdate, headSha: updatedHeadSha },
    { baseUpdate: { ...baseUpdate, headSha: updatedHeadSha }, headSha: "c".repeat(40) },
    { baseUpdate, report },
  ])("rejects an invalid base update checkpoint %#", progress => {
    expect(() => parseWorkers([{ ...worker, changeNumber: 7, headSha, pendingPublication: { report: updateReport, repliedDiscussionIds: [], ...progress } }])).toThrow();
  });

  it("rejects a base update that has no matching published request", () => {
    const pendingPublication = { report: updateReport, repliedDiscussionIds: [], baseUpdate };
    expect(() => parseWorkers([{ ...worker, headSha, pendingPublication }])).toThrow(/published request/);
    expect(() => parseWorkers([{ ...worker, headSha: updatedHeadSha, changeNumber: 7, pendingPublication }])).toThrow(/published request/);
  });

  it.each([
    { report, repliedDiscussionIds: [] },
    { report, previousHeadSha: headSha, repliedDiscussionIds: [] },
    { report, headSha, repliedDiscussionIds: [] },
    { report, headSha, previousHeadSha: "b".repeat(40), confirmationStartedAt: worker.startedAt, repliedDiscussionIds: [] },
    { report, headSha, confirmed: true, repliedDiscussionIds: [] },
    { report, headSha: "F".repeat(64), repliedDiscussionIds: ["reply-one"] },
    { report, headSha, repliedDiscussionIds: [], replyingToDiscussionId: "reply-one" },
    { report, headSha, repliedDiscussionIds: ["reply-one"], replyingToDiscussionId: "reply-two" },
    { report, headSha, repliedDiscussionIds: ["reply-one", "reply-two"] }
  ])("preserves valid completion and publication progress %#", pendingPublication => {
    const saved = { ...worker, pendingPublication };
    expect(parseWorkers([saved])).toEqual([saved]);
    expect(parseWorkers([saved])[0].pendingPublication).not.toBe(pendingPublication);
  });

  it("normalizes an omitted optional reply list in the saved report", () => {
    const pendingPublication = { report: { ...report, discussionReplies: undefined }, repliedDiscussionIds: [] };
    expect(parseWorkers([{ ...worker, pendingPublication }])[0].pendingPublication).toEqual({ report: { ...report, discussionReplies: [] }, repliedDiscussionIds: [] });
  });

  it("rejects an issue checkpoint attached to a review worker", () => {
    expect(() => parseWorkers([{ ...worker, kind: "review", pendingPublication: { report, repliedDiscussionIds: [] } }])).toThrow();
  });

  it.each([
    ["null checkpoint", null],
    ["non-object checkpoint", []],
    ["missing report", { repliedDiscussionIds: [] }],
    ["review report", { report: { kind: "review", headSha, event: "comment", body: "Review", comments: [] }, repliedDiscussionIds: [] }],
    ["invalid issue report", { report: { ...report, body: "" }, repliedDiscussionIds: [] }],
    ["invalid saved replies", { report: { ...report, discussionReplies: [{ discussionId: "reply-one", body: "" }] }, repliedDiscussionIds: [] }],
    ["missing progress", { report }],
    ["null progress", { report, repliedDiscussionIds: null }],
    ["non-array progress", { report, repliedDiscussionIds: "reply-one" }],
    ["duplicate progress", { report, headSha, repliedDiscussionIds: ["reply-one", "reply-one"] }],
    ["unreported progress", { report, headSha, repliedDiscussionIds: ["unknown"] }],
    ["resolution ID as reply progress", { report, headSha, repliedDiscussionIds: ["resolve-only"] }],
    ["invalid progress ID", { report, headSha, repliedDiscussionIds: [7] }],
    ["progress before push", { report, repliedDiscussionIds: ["reply-one"] }],
    ["in-flight reply before push", { report, repliedDiscussionIds: [], replyingToDiscussionId: "reply-one" }],
    ["unknown in-flight reply", { report, headSha, repliedDiscussionIds: [], replyingToDiscussionId: "unknown" }],
    ["already replied in-flight reply", { report, headSha, repliedDiscussionIds: ["reply-one"], replyingToDiscussionId: "reply-one" }],
    ["null in-flight reply", { report, headSha, repliedDiscussionIds: [], replyingToDiscussionId: null }],
    ["blank in-flight reply", { report, headSha, repliedDiscussionIds: [], replyingToDiscussionId: " " }],
    ["short SHA", { report, headSha: "a".repeat(39), repliedDiscussionIds: [] }],
    ["oversized SHA", { report, headSha: "a".repeat(65), repliedDiscussionIds: [] }],
    ["nonhex SHA", { report, headSha: "z".repeat(40), repliedDiscussionIds: [] }],
    ["null SHA", { report, headSha: null, repliedDiscussionIds: [] }],
    ["numeric SHA", { report, headSha: 1, repliedDiscussionIds: [] }],
    ["invalid previous head", { report, previousHeadSha: "wrong", repliedDiscussionIds: [] }],
    ["invalid confirmation timestamp", { report, headSha, confirmationStartedAt: "yesterday", repliedDiscussionIds: [] }],
    ["confirmation before push", { report, confirmationStartedAt: worker.startedAt, repliedDiscussionIds: [] }],
    ["confirmed before push", { report, confirmed: true, repliedDiscussionIds: [] }],
    ["invalid confirmation flag", { report, headSha, confirmed: "true", repliedDiscussionIds: [] }]
  ])("rejects %s", (_name, pendingPublication) => {
    expect(() => parseWorkers([{ ...worker, pendingPublication }])).toThrow();
  });

  const waiting: ForgeWorker = {
    ...worker, status: "awaiting_publication", changeNumber: 7,
    repositoryPath: "/owned", worktreePath: "/owned", branch: "cloudx/forge/worker",
    pendingPublication: { report, headSha, previousHeadSha: "b".repeat(40), confirmationStartedAt: worker.startedAt, repliedDiscussionIds: [] },
  };

  it("preserves a publication confirmation checkpoint across storage", () => {
    expect(parseWorkers([waiting])).toEqual([waiting]);
  });

  const observation = {
    observedAt: worker.startedAt, source: "change", reason: "mixed_heads",
    heads: [{ source: "github.rest.pull", headSha }, { source: "github.graphql.readiness", headSha: "b".repeat(40) }],
  };
  const confirmation = {
    ...waiting.pendingPublication,
    nextConfirmationAt: "2026-09-08T00:03:00.000Z", confirmationObservations: [observation],
  };

  it("round-trips bounded endpoint observations and the next check without sharing references", () => {
    const saved = { ...waiting, pendingPublication: confirmation };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.pendingPublication!.confirmationObservations![0].heads).not.toBe(observation.heads);
  });

  it.each([
    { nextConfirmationAt: "yesterday" }, { nextConfirmationAt: null }, { nextConfirmationAt: 123 },
    { nextConfirmationAt: "2026-02-30T00:00:00.000Z" },
    { nextConfirmationAt: "2026-09-07T00:00:00.000Z" },
    { nextConfirmationAt: "2026-09-08T00:30:00.001Z" },
    { confirmationStartedAt: undefined }, { headSha: undefined },
    { confirmationObservations: null }, { confirmationObservations: {} },
    { confirmationObservations: Array(9).fill(observation) },
    ...[
      null, { ...observation, observedAt: "yesterday" }, { ...observation, source: "unknown" },
      { ...observation, reason: "arbitrary error body" }, { ...observation, heads: null },
      { ...observation, heads: Array(17).fill(observation.heads[0]) },
      { ...observation, heads: [{ source: "https://endpoint?token=secret", headSha }] },
      { ...observation, heads: [{ source: "github.rest.pull", headSha: "invalid" }] },
    ].map(invalid => ({ confirmationObservations: [invalid] })),
  ])("rejects malformed confirmation scheduling and diagnostics %#", invalid => {
    expect(() => parseWorkers([{ ...waiting, pendingPublication: { ...confirmation, ...invalid } }])).toThrow();
  });

  it.each([
    { kind: "review" }, { changeNumber: undefined }, { repositoryPath: undefined },
    { worktreePath: undefined }, { branch: "" }, { pendingPublication: undefined },
    { pendingPublication: { ...waiting.pendingPublication, headSha: undefined } },
    { pendingPublication: { ...waiting.pendingPublication, confirmationStartedAt: undefined } },
    { pendingPublication: { ...waiting.pendingPublication, replyingToDiscussionId: "reply-one" } },
    { pendingPublication: { ...waiting.pendingPublication, repliedDiscussionIds: ["reply-one"] } },
    { pendingPublication: { ...waiting.pendingPublication, confirmed: true } },
  ])("rejects an incomplete or already mutating automatic confirmation state %#", invalid => {
    expect(() => parseWorkers([{ ...waiting, ...invalid }])).toThrow();
  });
});

describe("Saved automatic review loops", () => {
  it.each(["implementing", "reviewing", "merging"] as const)("round-trips a %s loop with its saved placement and observation time", phase => {
    const saved = { ...worker, autoReview: { ...autoReview, phase, reviewWorkerId, waitingSince: worker.startedAt } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.autoReview).not.toBe(saved.autoReview);
    expect(parsed.autoReview!.placement).not.toBe(saved.autoReview.placement);
    expect(parseWorkers([parsed])[0].autoReview!.waitingSince).toBe(worker.startedAt);
  });

  it.each([undefined, "b".repeat(40)])("round-trips a CI deadline scoped to the source and target %s", targetHeadSha => {
    const ciWait = { headSha, ...(targetHeadSha ? { targetHeadSha } : {}), startedAt: worker.startedAt };
    const saved = { ...worker, autoReview: { ...autoReview, ciWait } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.autoReview!.ciWait).not.toBe(ciWait);
  });

  it.each([
    null, [], {}, { headSha: "invalid", startedAt: worker.startedAt },
    { headSha, targetHeadSha: "invalid", startedAt: worker.startedAt },
    { headSha, startedAt: "yesterday" }, { headSha, startedAt: "2026-09-08T00:00:00Z" },
    { headSha, startedAt: 7 },
  ])("rejects a malformed saved CI wait %#", ciWait => {
    expect(() => parseWorkers([{ ...worker, autoReview: { ...autoReview, ciWait } }])).toThrow();
  });

  it.each(["paused", "failed", "cleanup_failed", "stopped"] as const)("keeps a %s loop's disabled preference, review link, and merge latch", status => {
    const saved = { ...worker, status, changeNumber: 12, headSha, mergeAttempted: true, autoReview: { ...autoReview, enabled: false, phase: "merging", reviewWorkerId } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it("accepts a persisted child review after its parent has been removed during cleanup", () => {
    const child = { ...worker, id: reviewWorkerId, kind: "review", issueWorkerId: worker.id };
    expect(parseWorkers([child])).toEqual([child]);
    expect(parseWorkers([{ ...worker, autoReview: { ...autoReview, reviewWorkerId } }])[0].autoReview!.reviewWorkerId).toBe(reviewWorkerId);
  });

  it("accepts the maximum saved placement id lengths", () => {
    const saved = { ...worker, autoReview: { ...autoReview, placement: { windowId: "w".repeat(128), paneId: "p".repeat(128) } } };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it.each([
    ["null loop", null],
    ["array loop", []],
    ["missing opt-in", { ...autoReview, enabled: undefined }],
    ["string opt-in", { ...autoReview, enabled: "true" }],
    ["missing phase", { ...autoReview, phase: undefined }],
    ["unknown phase", { ...autoReview, phase: "waiting" }],
    ["array phase", { ...autoReview, phase: ["reviewing"] }],
    ["missing placement", { ...autoReview, placement: undefined }],
    ["null placement", { ...autoReview, placement: null }],
    ["missing window", { ...autoReview, placement: { paneId: "pane-1" } }],
    ["blank window", { ...autoReview, placement: { windowId: " \n", paneId: "pane-1" } }],
    ["oversized window", { ...autoReview, placement: { windowId: "w".repeat(129), paneId: "pane-1" } }],
    ["missing pane", { ...autoReview, placement: { windowId: "window-1" } }],
    ["numeric pane", { ...autoReview, placement: { windowId: "window-1", paneId: 7 } }],
    ["blank pane", { ...autoReview, placement: { windowId: "window-1", paneId: "\t" } }],
    ["oversized pane", { ...autoReview, placement: { windowId: "window-1", paneId: "p".repeat(129) } }],
    ["numeric review link", { ...autoReview, reviewWorkerId: 7 }],
    ["malformed review UUID", { ...autoReview, reviewWorkerId: "1".repeat(36) }],
    ["self review link", { ...autoReview, reviewWorkerId: worker.id }],
    ["relative waiting date", { ...autoReview, waitingSince: "yesterday" }],
    ["noncanonical waiting date", { ...autoReview, waitingSince: "2026-09-08T00:00:00Z" }],
    ["normalized invalid waiting date", { ...autoReview, waitingSince: "2026-02-30T00:00:00.000Z" }],
    ["numeric waiting date", { ...autoReview, waitingSince: 7 }],
    ["false merge latch", { ...autoReview, phase: "merging", mergeAttempted: false }],
    ["string merge latch", { ...autoReview, phase: "merging", mergeAttempted: "true" }],
    ["merge latch during implementation", { ...autoReview, mergeAttempted: true }],
    ["merge latch during review", { ...autoReview, phase: "reviewing", mergeAttempted: true }]
  ])("rejects %s", (_name, invalid) => {
    expect(() => parseWorkers([{ ...worker, autoReview: invalid }])).toThrow();
  });

  it("rejects an automatic issue loop attached to a review worker", () => {
    expect(() => parseWorkers([{ ...worker, kind: "review", autoReview }])).toThrow(/issue/i);
  });

  it.each([
    { kind: "issue", issueWorkerId: reviewWorkerId },
    { kind: "review", issueWorkerId: worker.id },
    { kind: "review", issueWorkerId: "1".repeat(36) },
    { kind: "review", issueWorkerId: null },
    { kind: "review", issueWorkerId: 7 }
  ])("rejects an invalid parent issue link %#", invalid => {
    expect(() => parseWorkers([{ ...worker, ...invalid }])).toThrow();
  });

  const merging: ForgeWorker = {
    ...worker, status: "awaiting_merge", changeNumber: 12, headSha,
    repositoryPath: "/owned", worktreePath: "/owned", branch: "cloudx/forge/worker",
    autoReview: { ...autoReview, phase: "merging", reviewWorkerId, waitingSince: worker.startedAt }
  };
  it.each([{}, { mergeAttempted: true as const }])("round-trips a merge checkpoint before or after its single mutation attempt %#", checkpoint => {
    const saved = { ...merging, ...checkpoint };
    expect(parseWorkers([saved])).toEqual([saved]);
  });

  it.each([
    { kind: "review" }, { autoReview: undefined },
    { autoReview: { ...merging.autoReview, enabled: false } },
    { autoReview: { ...merging.autoReview, phase: "reviewing" } },
    { changeNumber: undefined }, { headSha: undefined }, { headSha: "wrong" },
    { repositoryPath: undefined }, { repositoryPath: " " },
    { worktreePath: undefined }, { worktreePath: "" },
    { branch: undefined }, { branch: "\n" }
  ])("rejects an incomplete automatic merge state %#", invalid => {
    expect(() => parseWorkers([{ ...merging, ...invalid }])).toThrow();
  });
});

describe("Saved review publication receipts", () => {
  const draft = { id: "33333333-3333-4333-8333-333333333333", startedAt: worker.startedAt, headSha, body: "Review finished.", event: "comment", comments: [], status: "posted" };
  const reviewer = { ...worker, id: reviewWorkerId, kind: "review", draft };
  const publication = { commentIds: ["review-42"], inlineReview: { id: "42", commentCount: 1 } };

  it("keeps existing posted manual reviews without a receipt or timestamp", () => {
    expect(parseWorkers([reviewer])).toEqual([reviewer]);
  });

  it.each([
    { commentIds: [] },
    { commentIds: ["note-1"] },
    publication,
    { commentIds: Array.from({ length: 101 }, (_, index) => String(index)), inlineReview: { id: "r".repeat(256), commentCount: 100 } },
    { commentIds: ["n".repeat(256)] }
  ])("preserves published identities and their immutable timestamp %#", publication => {
    const saved = { ...reviewer, draft: { ...draft, publication, postedAt: worker.startedAt } };
    const [parsed] = parseWorkers([saved]);
    expect(parsed).toEqual(saved);
    expect(parsed.draft!.publication).not.toBe(publication);
    expect(parseWorkers([{ ...parsed, updatedAt: "2026-09-09T00:00:00.000Z" }])[0].draft!.postedAt).toBe(worker.startedAt);
  });

  it.each(["draft", "posting", "post_failed"])("rejects a publication receipt on a %s review", status => {
    expect(() => parseWorkers([{ ...reviewer, draft: { ...draft, status, publication, postedAt: worker.startedAt } }])).toThrow(/posted/i);
  });

  it("rejects a non-string saved review status", () => {
    expect(() => parseWorkers([{ ...reviewer, draft: { ...draft, status: ["posted"] } }])).toThrow(/review state/i);
  });

  it.each([
    ["null receipt", null],
    ["missing comment list", {}],
    ["non-array comment list", { commentIds: "note-1" }],
    ["too many comments", { commentIds: Array.from({ length: 102 }, (_, index) => String(index)) }],
    ["duplicate comment IDs", { commentIds: ["note-1", "note-1"] }],
    ["numeric comment ID", { commentIds: [7] }],
    ["blank comment ID", { commentIds: [" \n"] }],
    ["oversized comment ID", { commentIds: ["x".repeat(257)] }],
    ["null inline review", { commentIds: [], inlineReview: null }],
    ["missing inline ID", { commentIds: [], inlineReview: { commentCount: 1 } }],
    ["blank inline ID", { commentIds: [], inlineReview: { id: " ", commentCount: 1 } }],
    ["oversized inline ID", { commentIds: [], inlineReview: { id: "x".repeat(257), commentCount: 1 } }],
    ["numeric inline ID", { commentIds: [], inlineReview: { id: 7, commentCount: 1 } }],
    ["missing inline count", { commentIds: [], inlineReview: { id: "42" } }],
    ["zero inline count", { commentIds: [], inlineReview: { id: "42", commentCount: 0 } }],
    ["negative inline count", { commentIds: [], inlineReview: { id: "42", commentCount: -1 } }],
    ["fractional inline count", { commentIds: [], inlineReview: { id: "42", commentCount: 1.5 } }],
    ["string inline count", { commentIds: [], inlineReview: { id: "42", commentCount: "1" } }],
    ["oversized inline count", { commentIds: [], inlineReview: { id: "42", commentCount: 101 } }]
  ])("rejects %s", (_name, publication) => {
    expect(() => parseWorkers([{ ...reviewer, draft: { ...draft, publication, postedAt: worker.startedAt } }])).toThrow();
  });

  it.each([
    { publication },
    { postedAt: worker.startedAt },
    { publication, postedAt: "2026-09-08" },
    { publication, postedAt: "2026-09-08T00:00:00Z" },
    { publication, postedAt: "2026-02-30T00:00:00.000Z" },
    { publication, postedAt: 7 },
    { publication, postedAt: null }
  ])("rejects missing, unpaired, or invalid publication timestamps %#", invalid => {
    expect(() => parseWorkers([{ ...reviewer, draft: { ...draft, ...invalid } }])).toThrow();
  });
});

describe("Saved review rounds", () => {
  const draft = { id: "33333333-3333-4333-8333-333333333333", startedAt: worker.startedAt, headSha, body: "Current finding.", event: "comment", comments: [], status: "draft" };
  const previous = { ...draft, id: "44444444-4444-4444-8444-444444444444", startedAt: "2026-09-07T00:00:00.000Z", body: "Previous finding.", status: "posted", publication: { commentIds: ["posted-1"] }, postedAt: worker.startedAt };
  const reviewer = { ...worker, id: reviewWorkerId, kind: "review", draft, reviewHistory: [previous] };

  it("round-trips independent current and archived messages and publication receipts", () => {
    const [parsed] = parseWorkers([reviewer]);
    expect(parsed).toEqual(reviewer);
    expect(parsed.draft).not.toBe(draft);
    expect(parsed.reviewHistory![0]).not.toBe(previous);
    expect(parsed.reviewHistory![0].publication).not.toBe(previous.publication);
  });

  it("keeps a running reviewer history before its next draft exists", () => {
    const running = { ...reviewer, status: "running", draft: undefined };
    expect(parseWorkers([running])).toEqual([running]);
  });

  it.each([
    ["missing identity", { id: undefined }], ["non-string identity", { id: 7 }],
    ["blank identity", { id: " " }], ["invalid identity", { id: "review" }],
    ["trailing newline", { id: "33333333-3333-4333-8333-333333333333\n" }],
    ["missing timestamp", { startedAt: undefined }], ["non-string timestamp", { startedAt: 7 }],
    ["invalid timestamp", { startedAt: "2026-02-30T00:00:00.000Z" }], ["noncanonical timestamp", { startedAt: "2026-09-08" }]
  ])("rejects %s in current and archived review rounds", (_name, invalid) => {
    expect(() => parseWorkers([{ ...reviewer, draft: { ...draft, ...invalid } }])).toThrow(/review/i);
    expect(() => parseWorkers([{ ...reviewer, reviewHistory: [{ ...previous, ...invalid }] }])).toThrow(/review/i);
  });

  it.each([null, {}, "reviews", Array.from({ length: 1001 }, () => previous)].map(reviewHistory => ({ reviewHistory })))("rejects an invalid or unbounded history %#", ({ reviewHistory }) => {
    expect(() => parseWorkers([{ ...reviewer, reviewHistory }])).toThrow(/history/i);
  });

  it("accepts the full history bound without dropping saved rounds", () => {
    const reviewHistory = Array.from({ length: 1000 }, (_, index) => ({ ...previous, id: `44444444-4444-4444-8444-${index.toString(16).padStart(12, "0")}` }));
    expect(parseWorkers([{ ...reviewer, reviewHistory }])[0].reviewHistory).toEqual(reviewHistory);
  });

  it.each([[previous, previous], [draft], [{ ...previous, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, { ...previous, id: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" }]].map(reviewHistory => ({ reviewHistory })))("rejects duplicate round identities within the worker %#", ({ reviewHistory }) => {
    expect(() => parseWorkers([{ ...reviewer, reviewHistory }])).toThrow(/duplicate.*review/i);
  });

  it.each([{ draft }, { reviewHistory: [] }, { reviewHistory: [previous] }])("rejects review fields on an issue worker %#", fields => {
    expect(() => parseWorkers([{ ...worker, ...fields }])).toThrow(/review worker/i);
  });

  it("validates archived review publication receipts", () => {
    expect(() => parseWorkers([{ ...reviewer, reviewHistory: [{ ...previous, status: "draft" }] }])).toThrow(/posted/i);
    expect(() => parseWorkers([{ ...reviewer, reviewHistory: [{ ...previous, publication: { commentIds: ["same", "same"] } }] }])).toThrow(/unique/i);
  });
});

describe("Historical single-review workers", () => {
  const draft = { headSha, body: "Original finding.", event: "comment", comments: [], status: "posted",
    publication: { commentIds: ["posted-original"] }, postedAt: worker.startedAt };
  const reviewer = { ...worker, id: reviewWorkerId, kind: "review", status: "completed", draft };

  it("uses the original worker identity and timestamp without changing publication or inventing comparison evidence", () => {
    const parsed = parseWorkers([reviewer])[0];
    expect(parsed).toEqual({ ...reviewer, draft: { id: reviewer.id, startedAt: reviewer.startedAt, ...draft } });
    expect(parseWorkers([parsed])[0]).toEqual(parsed);
    expect(reviewer.draft).toEqual(draft);
    expect(parsed.reviewBaseline).toBeUndefined();
  });

  it.each([
    { draft: { ...draft, id: reviewWorkerId } },
    { draft: { ...draft, startedAt: worker.startedAt } },
    { draft: { ...draft, id: null } },
    { reviewHistory: [] },
    { reviewBaseline: { reviewId: reviewWorkerId, revision: { headSha, baseSha: headSha, mergeBaseSha: headSha } } },
    { completion: { attemptId: reviewWorkerId, deadlineAt: worker.startedAt } },
    { id: "1".repeat(36) },
    { startedAt: "2026-09-08" },
    { draft: { ...draft, status: "draft" } },
  ])("rejects partial identities, modern metadata and malformed historical evidence %#", changes => {
    expect(() => parseWorkers([{ ...reviewer, ...changes }])).toThrow();
  });
});

describe("Saved native worker completion", () => {
  const attemptId = "33333333-3333-4333-8333-333333333333";
  const turn = { workerId: worker.id, attemptId, threadId: "native-thread", turnId: "native-turn", status: "completed" };
  const completion = { attemptId, deadlineAt: "2026-09-21T07:00:00.000Z", turn, report };

  it("preserves why a completed issue needs a new worker turn", () => {
    const saved = { ...worker, completion: { ...completion, continuationRequired: "Commit the unfinished implementation and submit a ready handoff." } };
    expect(parseWorkers([saved])[0]).toEqual(saved);
  });

  const reviewReport = { kind: "review", headSha, event: "approve", body: "Review passed", comments: [] };
  const reviewScope = { kind: "initial", current: { headSha, baseSha: "b".repeat(40), mergeBaseSha: "b".repeat(40) } };
  const reviewer = { ...worker, kind: "review", headSha, attemptId,
    completion: { ...completion, report: reviewReport, reviewScope, continuationRequired: "Produce the missing /work/evidence/focused-tests.log before completing this review." } };

  it.each(["running", "failed"])("preserves required evidence recovery for a %s reviewer at its successful pinned revision", status => {
    const saved = { ...reviewer, status };
    expect(parseWorkers([saved])[0]).toEqual(saved);
  });

  it.each([
    { headSha: "c".repeat(40) },
    { completion: { ...reviewer.completion, reviewScope: undefined } },
    { completion: { ...reviewer.completion, reviewScope: { ...reviewScope, current: { ...reviewScope.current, headSha: "c".repeat(40) } } } },
    { completion: { ...reviewer.completion, turn: { ...turn, status: "interrupted" } } },
    { completion: { ...reviewer.completion, report: undefined } },
    { completion: { ...reviewer.completion, report } },
    { completion: { ...reviewer.completion, reportError: "Malformed report" } },
    { pendingPublication: { report, repliedDiscussionIds: [] } },
  ])("rejects reviewer recovery without matching successful turn, report and comparison evidence %#", fields => {
    expect(() => parseWorkers([{ ...reviewer, ...fields }])).toThrow();
  });

  it.each([
    { completion: { ...completion, continuationRequired: " " } },
    { completion: { ...completion, continuationRequired: "x".repeat(100_001) } },
    { completion: { ...completion, continuationRequired: "Finish", turn: undefined } },
    { completion: { ...completion, continuationRequired: "Finish", turn: { ...turn, status: "interrupted" } } },
    { completion: { ...completion, continuationRequired: "Finish", report: undefined } },
    { completion: { ...completion, continuationRequired: "Finish" }, pendingPublication: { report, repliedDiscussionIds: [] } },
    { kind: "review", completion: { ...completion, continuationRequired: "Finish", report: { kind: "review", headSha, event: "comment", body: "Review", comments: [] } } },
  ])("rejects a continuation blocker without successful evidence or with publication underway %#", fields => {
    expect(() => parseWorkers([{ ...worker, ...fields }])).toThrow(/continuation/);
  });

  it.each(["running", "completed", "interrupted", "failed"])("preserves %s separately from the report across persistence", status => {
    const saved = { ...worker, attemptId, completion: { ...completion, turn: { ...turn, status } } };
    expect(parseWorkers([saved])[0]).toEqual(saved);
  });

  it("persists either signal before the other and keeps proof after report-file cleanup", () => {
    for (const checkpoint of [{ ...completion, turn: undefined }, { ...completion, report: undefined }, completion]) {
      expect(parseWorkers([{ ...worker, completion: checkpoint }])[0].completion).toEqual(checkpoint);
    }
  });

  it.each([
    { ...completion, attemptId: "invalid" },
    { ...completion, attemptId: reviewWorkerId },
    { ...completion, deadlineAt: "tomorrow" },
    { ...completion, turn: { ...turn, workerId: reviewWorkerId } },
    { ...completion, turn: { ...turn, attemptId: reviewWorkerId } },
    { ...completion, turn: { ...turn, threadId: "" } },
    { ...completion, turn: { ...turn, turnId: undefined } },
    { ...completion, turn: { ...turn, status: "inProgress" } },
    { ...completion, turn: { ...turn, status: ["completed"] } },
    { ...completion, turn: { ...turn, error: {} } },
    { ...completion, report: { kind: "issue" } },
    { ...completion, report: { kind: "review", headSha, event: "approve", body: "Reviewed", comments: [] } },
  ])("rejects mismatched or malformed evidence %#", completion => {
    expect(() => parseWorkers([{ ...worker, attemptId, completion }])).toThrow();
  });

  it("binds review completion evidence to the reviewed revision", () => {
    const review = { kind: "review", headSha, event: "approve", body: "Reviewed", comments: [] };
    const saved = { ...worker, kind: "review", attemptId, headSha, completion: { ...completion, report: review } };
    expect(parseWorkers([saved])[0].completion?.report).toEqual(review);
    expect(() => parseWorkers([{ ...saved, headSha: "b".repeat(40) }])).toThrow(/revision/);
  });
});

describe("Completion deadline evidence", () => {
  const attemptId = "33333333-3333-4333-8333-333333333333";
  const turn = { workerId: worker.id, attemptId, threadId: "thread", turnId: "turn", status: "completed" };
  const completion = { attemptId, deadlineAt: "2026-09-21T07:00:00.000Z", readyAt: "2026-09-21T06:59:59.000Z", report, turn };

  it("keeps the successful handoff timestamp for publication retry after its deadline", () => {
    expect(parseWorkers([{ ...worker, completion }])[0].completion).toEqual(completion);
  });

  it.each([
    { ...completion, readyAt: completion.deadlineAt },
    { ...completion, readyAt: "2026-09-21T07:00:01.000Z" },
    { ...completion, readyAt: "invalid" },
    { ...completion, report: undefined },
    { ...completion, turn: undefined },
    { ...completion, turn: { ...turn, status: "interrupted" } },
    { ...completion, reportError: "Invalid JSON" },
  ])("rejects a handoff without both successful signals before the deadline %#", completion => {
    expect(() => parseWorkers([{ ...worker, completion }])).toThrow();
  });

  it("retains the invalid report reason independently of native completion", () => {
    const failed = { attemptId, deadlineAt: completion.deadlineAt, turn, reportError: "Invalid completion report: Expected a JSON object." };
    expect(parseWorkers([{ ...worker, completion: failed }])[0].completion).toEqual(failed);
  });
});

describe("Persisted issue batches", () => {
  const issues = [7, 8].map(number => ({ number, title: `Issue ${number}`, url: `https://github.com/cloudx/example/issues/${number}`, state: "open" as const }));
  const results = issues.map(({ number }) => ({ number, status: "completed" as const, changes: "Validated input before launch.", validation: "Concurrent starts create one worker." }));
  const draft = { ...worker, status: "draft" as const, batch: { issues } };

  it("round-trips editable drafts and completed member results without losing issue identity", () => {
    expect(parseWorkers([draft])).toEqual([draft]);
    const active = { ...worker, batch: { issues, results } };
    expect(parseWorkers([active])).toEqual([active]);
    expect(parseWorkerReport({ ...report, issueResults: results })).toEqual({ ...report, issueResults: results });
  });

  it.each([
    null, {}, { issues: [] }, { issues: [issues[0], issues[0]] },
    { issues: [{ ...issues[0], number: 0 }] }, { issues: [{ ...issues[0], number: 1.5 }] },
    { issues: [{ ...issues[0], title: " " }] }, { issues: [{ ...issues[0], state: "merged" }] },
    { issues: [{ ...issues[0], url: "javascript:alert(1)" }] },
    { issues: [{ ...issues[0], url: "relative" }] },
    { issues: Array.from({ length: 51 }, (_, i) => ({ ...issues[0], number: i + 1 })) },
    { issues, results: [results[0]] }, { issues, results: [results[0], { ...results[1], number: 9 }] },
  ])("rejects malformed membership or saved results %#", batch => {
    expect(() => parseWorkers([{ ...worker, batch }])).toThrow();
  });

  it("rejects review-owned batches, mismatched primary members and invalid draft names", () => {
    expect(() => parseWorkers([{ ...draft, kind: "review" }])).toThrow(/Only issue/);
    expect(() => parseWorkers([{ ...draft, number: 8 }])).toThrow(/first member/);
    expect(() => parseWorkers([{ ...draft, title: " " }])).toThrow(/batch name/);
    expect(() => parseWorkers([{ ...draft, title: "x".repeat(201) }])).toThrow(/batch name/);
    expect(() => parseWorkers([{ ...draft, batch: undefined }])).toThrow(/draft batch/);
  });

  it.each([
    { worktreePath: "/repo/work" }, { tabId: "tab" }, { attemptId: reviewWorkerId },
    { changeNumber: 9 }, { publicationState: "creating" }, { pendingPublication: {} },
    { completion: {} }, { retainedWorkspace: {} }, { batch: { issues, results } },
  ])("rejects execution state on editable drafts %#", fields => {
    expect(() => parseWorkers([{ ...draft, ...fields }])).toThrow(/draft batch/);
  });

  it("retains incomplete reports with explicit remaining work for continuation", () => {
    const issueResults = [results[0], { ...results[1], status: "blocked", blocker: "Need a reproducible failing fixture." }];
    expect(parseWorkerReport({ ...report, issueResults })).toMatchObject({ issueResults });
    expect(parseWorkers([{ ...worker, batch: { issues, results: issueResults } }])[0].batch?.results).toEqual(issueResults);
  });

  const recovery = {
    id: "44444444-4444-4444-8444-444444444444", role: "retained" as const, peerWorkerId: reviewWorkerId,
    sourceAttemptId: "33333333-3333-4333-8333-333333333333", sourceHeadSha: headSha, selectedHeadSha: "b".repeat(40),
    originalIssues: issues,
    originalResults: [results[0]!, { ...results[1]!, status: "unfinished" as const, blocker: "Approve ADR 304.", blockerKind: "decision" as const,
      implementation: { commits: [headSha], dependsOn: [7] } }],
  };

  it("restores both ownership records and keeps a retained issue's dependency on a transferred completed member", () => {
    const retained = { ...worker, number: 8, batch: { issues: [issues[1]!], results: [recovery.originalResults[1]!], recovery } };
    const subset = { ...worker, id: reviewWorkerId, batch: { issues: [issues[0]!], results: [results[0]!],
      recovery: { ...recovery, role: "subset", peerWorkerId: worker.id } } };
    expect(parseWorkers([retained, subset])).toEqual([retained, subset]);
    expect(() => parseWorkers([{ ...retained, batch: { ...retained.batch, recovery: undefined } }])).toThrow("issueResults[0].implementation.dependsOn[0]");
  });

  it.each([
    { id: "bad" }, { sourceAttemptId: "bad" }, { peerWorkerId: worker.id }, { peerWorkerId: "bad" }, { role: "other" },
    { sourceHeadSha: "abc" }, { selectedHeadSha: "abc" },
    { originalResults: undefined }, { originalResults: [results[0]] },
    { originalResults: [results[0], { ...recovery.originalResults[1], implementation: { commits: [], dependsOn: [999] } }] },
    { originalIssues: [issues[0]], originalResults: [results[0]] },
  ])("rejects malformed or unbound batch recovery ledger fields %#", fields => {
    const batch = { issues: [issues[0]!], results: [results[0]!], recovery: { ...recovery, ...fields } };
    expect(() => parseWorkers([{ ...worker, batch }])).toThrow();
  });

  it("rejects full membership and originally incomplete members in a publication subset", () => {
    expect(() => parseWorkers([{ ...worker, batch: { issues, results, recovery } }])).toThrow("proper subset");
    expect(() => parseWorkers([{ ...worker, number: 8, batch: { issues: [issues[1]!], recovery: { ...recovery, role: "subset" } } }])).toThrow("originally completed");
    expect(() => parseWorkers([{ ...draft, batch: { issues: [issues[0]!], recovery } }])).toThrow("draft batch");
  });

  it("retains a blocked member without commits when the completed subset owns the full source head", () => {
    const batch = { issues: [issues[1]!], recovery: { ...recovery, selectedHeadSha: headSha } };
    expect(parseWorkers([{ ...worker, number: 8, batch }])[0]!.batch).toEqual(batch);
  });

  it.each([
    [], null, [results[0], results[0]], [{ ...results[0], number: "7" }],
    [{ ...results[0], status: "done" }], [{ ...results[0], status: "blocked" }],
    [{ ...results[0], status: "unfinished", blocker: " " }],
    [{ ...results[0], status: "completed", blocker: "Runner unavailable" }],
    [{ ...results[0], changes: " " }], [{ ...results[0], validation: " " }],
    [{ ...results[0], validation: "v".repeat(20_001) }],
  ])("rejects malformed member completion evidence %#", issueResults => {
    expect(() => parseWorkerReport({ ...report, issueResults })).toThrow();
  });

  it("requires complete member coverage before restoring a pending publication", () => {
    const publication = (issueResults?: unknown) => ({ report: { ...report, issueResults }, repliedDiscussionIds: [] });
    const active = { ...worker, batch: { issues, results } };
    expect(parseWorkers([{ ...active, pendingPublication: publication(results) }])[0].pendingPublication?.report.issueResults).toEqual(results);
    for (const issueResults of [undefined, [results[0]], [results[0], { ...results[1], number: 9 }], [results[0], { ...results[1], status: "unfinished", blocker: "Needs regression validation." }], [results[0], { ...results[1], blocker: "Runner unavailable" }]]) {
      expect(() => parseWorkers([{ ...active, pendingPublication: publication(issueResults) }])).toThrow(/batch|Batch/);
    }
  });

  it("keeps batch results out of review reports", () => {
    expect(() => parseWorkerReport({ kind: "review", headSha, event: "approve", body: "Done", comments: [], issueResults: results })).toThrow(/Only issue/);
  });
});


describe("Persisted publication recovery evidence", () => {
  const failure = {
    repository: worker.repository, occurredAt: worker.startedAt, operation: "request", method: "POST",
    path: "/repos/{owner}/{repo}/pulls", phase: "fetch", failure: "connection", causeCodes: ["EAI_AGAIN"],
    dispatch: "unknown", elapsedMs: 10_065,
  };
  const recovery = {
    id: reviewWorkerId, repository: worker.repository, headBranch: "cloudx/forge/owned", baseBranch: "main", headSha,
    handoffDigest: "d".repeat(64), checkedAt: worker.startedAt, phase: "absent",
  };
  it("roundtrips first-cause evidence and one-use recovery decisions", () => {
    for (const publicationState of ["uncertain", "creating", "not_started", "rejected"] as const) {
      const saved = { ...worker, publicationState, publicationFailure: failure, publicationRecovery: recovery };
      const parsed = parseWorkers([saved])[0];
      expect(parsed).toEqual(saved);
      expect(parsed.publicationFailure).not.toBe(saved.publicationFailure);
      expect(parsed.publicationRecovery).not.toBe(saved.publicationRecovery);
    }
    const saved = { ...worker, publicationRecovery: { ...recovery, phase: "dispatching", dispatchedAt: worker.startedAt } };
    expect(parseWorkers([saved])[0]).toEqual(saved);
  });
  it.each([
    { operation: "private arbitrary text" }, { method: "private request" }, { phase: "unknown" }, { failure: "oops" },
    { dispatch: "never sent because DNS" }, { causeCodes: ["credential=private"] }, { causeCodes: Array(33).fill("EAI_AGAIN") },
    { elapsedMs: -1 }, { elapsedMs: Infinity }, { httpStatus: 4090 }, { httpStatus: 0 },
    { occurredAt: "bad date" }, { path: "/pulls?secret=private" },
    { repository: { ...worker.repository, projectPath: "other/repo" } },
  ])("rejects malformed saved failure evidence %#", patch => {
    expect(() => parseWorkers([{ ...worker, publicationFailure: { ...failure, ...patch } }])).toThrow();
  });
  it.each([
    { id: "not-an-identity" }, { phase: "complete" }, { phase: "dispatching" }, { phase: "uncertain" },
    { handoffDigest: "changed" }, { headSha: "missing" }, { checkedAt: "bad date" },
    { dispatchedAt: "bad date" }, { repository: { ...worker.repository, apiUrl: "https://other.example" } },
  ])("rejects malformed saved recovery decisions %#", patch => {
    expect(() => parseWorkers([{ ...worker, publicationRecovery: { ...recovery, ...patch } }])).toThrow();
  });
});

describe("Completed rewrite recovery checkpoints", () => {
  function checkpoint(phase: "blocked" | "publishing" | "reviewing" = "blocked"): ForgeWorker {
    const attemptId = reviewWorkerId;
    const handoff = { headSha: "c".repeat(40), retainedPaths: [] };
    const completionReport: ForgeIssueCompletionReport = { ...report, handoff: { ...handoff, status: "ready", details: "Focused regression passed." } };
    const completed: ForgeWorker = { ...worker, branch: "cloudx/forge/7", changeNumber: 12,
      headSha, repositoryPath: "/owned/checkout", worktreePath: "/owned/checkout",
      completion: { attemptId, deadlineAt: "2026-09-08T01:00:00.000Z", readyAt: "2026-09-08T00:01:00.000Z", report: completionReport,
        turn: { workerId: worker.id, attemptId, threadId: "thread", turnId: "turn", status: "completed" } },
      pendingPublication: { report: completionReport, handoff, previousHeadSha: headSha, repliedDiscussionIds: [] } };
    completed.completedRewrite = { repository: { ...worker.repository }, branch: completed.branch!, changeNumber: 12, attemptId,
      previousHeadSha: headSha, headSha: handoff.headSha, phase,
      handoffDigest: completedRewriteHandoffDigest(completed) };
    return completed;
  }

  it.each(["blocked", "publishing", "reviewing"] as const)("retains the exact %s selection through restart", phase => {
    const saved = checkpoint(phase);
    const parsed = parseWorkers([saved]);
    expect(parsed[0].completedRewrite).toEqual(saved.completedRewrite);
    expect(parseWorkers(parsed)).toEqual(parsed);
  });

  it.each(["repository", "branch", "changeNumber", "attemptId", "previousHeadSha", "headSha", "phase", "handoffDigest"] as const)("rejects changed selection %s", key => {
    const saved = checkpoint();
    const rewrite = saved.completedRewrite!;
    const invalid = { repository: { ...worker.repository, projectPath: "other/repository" }, branch: "other", changeNumber: 13,
      attemptId: worker.id, previousHeadSha: "d".repeat(40), headSha: "d".repeat(40), phase: "unknown", handoffDigest: "f".repeat(64) };
    Object.assign(rewrite, { [key]: invalid[key] });
    expect(() => parseWorkers([saved])).toThrow(/rewrite|repository/);
  });

  it.each(["missing handoff", "missing completion", "unfinished turn", "changed report", "missing checkout", "base update"])("rejects %s", missing => {
    const saved = checkpoint();
    if (missing === "missing handoff") saved.pendingPublication!.handoff = undefined;
    if (missing === "missing completion") saved.completion = undefined;
    if (missing === "unfinished turn") { saved.completion!.readyAt = undefined; saved.completion!.turn!.status = "running"; }
    if (missing === "changed report") saved.pendingPublication!.report = { ...report, body: "Unvalidated replacement" };
    if (missing === "missing checkout") saved.worktreePath = undefined;
    if (missing === "base update") saved.pendingPublication!.baseUpdate = { expectedHeadSha: headSha, baseBranch: "main" };
    expect(() => parseWorkers([saved])).toThrow(/rewrite|handoff/);
  });

  it("keeps the original recovery evidence during later review-fix attempts and retained cleanup", () => {
    const saved = checkpoint("reviewing");
    saved.completion = undefined;
    saved.pendingPublication = undefined;
    saved.headSha = "d".repeat(40);
    saved.worktreePath = undefined;
    saved.branch = undefined;
    saved.status = "completed";
    expect(parseWorkers([saved])[0].completedRewrite).toEqual(saved.completedRewrite);
  });

  function retiredCheckpoint(status: "completed" | "cleanup_failed" = "completed"): ForgeWorker {
    const saved = checkpoint();
    saved.completedRewrite!.phase = "retired";
    saved.status = status;
    saved.retainedWorkspace = { worktreePath: saved.worktreePath!, retainedPaths: [".git", "validation.log"] };
    saved.worktreePath = undefined;
    saved.branch = undefined;
    saved.pendingPublication = undefined;
    return saved;
  }

  it.each(["completed", "cleanup_failed"] as const)("reloads retired identities and retained work during %s", status => {
    const saved = retiredCheckpoint(status);
    expect(parseWorkers(parseWorkers([saved]))[0]).toMatchObject({
      status, completedRewrite: saved.completedRewrite, retainedWorkspace: saved.retainedWorkspace,
    });
  });

  it("accepts the exact retained workspace while terminal cleanup is retried", () => {
    const saved = retiredCheckpoint("cleanup_failed");
    saved.branch = saved.completedRewrite!.branch;
    saved.worktreePath = saved.retainedWorkspace!.worktreePath;
    expect(parseWorkers([saved])[0]).toMatchObject({ completedRewrite: saved.completedRewrite, worktreePath: saved.worktreePath });
  });

  it("retains historical identities after all checkout evidence has been archived", () => {
    const saved = retiredCheckpoint();
    saved.retainedWorkspace = undefined;
    saved.repositoryPath = undefined;
    expect(parseWorkers([saved])[0].completedRewrite).toEqual(saved.completedRewrite);
  });

  it.each(["live status", "publication", "branch", "workspace", "partial attachment"])("rejects a retired checkpoint with %s", changed => {
    const saved = retiredCheckpoint("cleanup_failed");
    if (changed === "live status") saved.status = "starting";
    if (changed === "publication") saved.pendingPublication = checkpoint().pendingPublication;
    if (changed === "branch" || changed === "workspace") {
      saved.branch = changed === "branch" ? "other" : saved.completedRewrite!.branch;
      saved.worktreePath = changed === "workspace" ? "/other/checkout" : saved.retainedWorkspace!.worktreePath;
    }
    if (changed === "partial attachment") saved.branch = saved.completedRewrite!.branch;
    expect(() => parseWorkers([saved])).toThrow(/retired|retained checkout/i);
  });
});
