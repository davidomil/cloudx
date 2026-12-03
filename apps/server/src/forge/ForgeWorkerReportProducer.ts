import path from "node:path";
import { MAX_FORGE_BATCH_ISSUES } from "@cloudx/shared";
import type { ForgeBatchIssueResult, ForgeIssueCompletionReport, ForgeWorker } from "@cloudx/shared";
import { parseWorkerReport } from "./ForgeWorkflowValidation.js";

export const FORGE_BATCH_RESULT_SCHEMA = {
  type: "object",
  required: ["number", "status", "changes", "validation"],
  properties: {
    number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    status: { enum: ["completed", "blocked", "unfinished"] },
    changes: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" },
    validation: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" },
    blocker: { type: "string", minLength: 1, maxLength: 20_000, pattern: "\\S" },
    blockerKind: { enum: ["decision", "implementation", "capability", "execution"] },
    implementation: {
      type: "object", required: ["commits", "dependsOn"],
      properties: {
        commits: { type: "array", maxItems: 1000, uniqueItems: true, items: { type: "string", pattern: "^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$" } },
        dependsOn: { type: "array", maxItems: MAX_FORGE_BATCH_ISSUES, uniqueItems: true, items: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
      },
    },
  },
  allOf: [{
    if: { properties: { status: { enum: ["blocked", "unfinished"] } }, required: ["status"] },
    then: { required: ["blocker"] },
    else: { not: { anyOf: [{ required: ["blocker"] }, { required: ["blockerKind"] }] } },
  }],
} as const;

export function validateProducedWorkerReport(value: unknown, worker: ForgeWorker): ReturnType<typeof parseWorkerReport> {
  const report = parseWorkerReport(value);
  if (report.kind !== worker.kind) throw new Error("The report kind must match the owning worker.");
  if (report.kind === "review") {
    if (report.headSha !== worker.headSha) throw new Error("The review report must match the owning worker's revision.");
    return report;
  }
  if (!report.handoff) throw new Error("An issue completion report must include its publication handoff.");
  if (worker.batch) {
    const members = new Set(worker.batch.issues.map(issue => issue.number));
    const results = report.issueResults;
    if (!results || results.length !== members.size || results.some(result => !members.has(result.number)))
      throw new Error("A batch completion report must include exactly one issueResults entry for every member issue.");
    const dependencyIssues = worker.batch.recovery?.role === "retained" ? worker.batch.recovery.originalIssues : worker.batch.issues;
    const dependencies = new Set(dependencyIssues.map(issue => issue.number));
    const scope = worker.batch.recovery?.role === "subset" ? "selected subset" : "batch or its recovery record";
    results.forEach((result, index) => {
      const dependsOn = result.implementation?.dependsOn ?? [];
      const invalid = dependsOn.findIndex(number => !dependencies.has(number));
      if (invalid >= 0)
        throw new Error(`issueResults[${index}].implementation.dependsOn[${invalid}] (issue #${result.number}) references issue #${dependsOn[invalid]} outside this ${scope}.`);
    });
    if (results.some(result => result.status !== "completed") && report.handoff.status !== "needs_work")
      throw new Error("Incomplete batch issues require handoff status needs_work.");
  }
  return report;
}

export function forgeIssueReportExamples(worker: ForgeWorker): Record<ForgeBatchIssueResult["status"], ForgeIssueCompletionReport> {
  const example = (status: ForgeBatchIssueResult["status"]): ForgeIssueCompletionReport => {
    const incomplete = status !== "completed";
    return {
      kind: "issue", title: "Change title", body: "Summary of changes and actual validation performed.",
      discussionReplies: [], resolvedDiscussionIds: [],
      ...(worker.batch ? { issueResults: worker.batch.issues.map((issue, index) => {
        const outcome = index === worker.batch!.issues.length - 1 ? status : "completed";
        return { number: issue.number, status: outcome,
          changes: outcome === "completed" ? "Implementation committed." : "Describe the committed work and remaining implementation.",
          validation: outcome === "completed" ? "Affected regression passes; record its actual command and outcome." : "Describe actual validation and the checks that remain.",
          implementation: { commits: [(index + 1).toString(16).padStart(40, "0")], dependsOn: [] },
          ...(outcome !== "completed" ? { blocker: outcome === "blocked"
            ? "The required validation environment is unavailable. Provide that environment and run the affected regression."
            : "Implementation and validation remain. Finish the implementation and run the affected regression.",
          blockerKind: outcome === "blocked" ? "capability" as const : "implementation" as const } : {}),
        };
      }) } : {}),
      handoff: { headSha: "a".repeat(40), status: incomplete ? "needs_work" : "ready", retainedPaths: [], retainedEvidencePaths: [],
        details: incomplete ? "Describe the remaining work, required action, retained files and validation gaps."
          : "Describe validation of the intended commit and why any remaining files are retained.",
      },
      ...(worker.rebaseRecovery?.phase === "resolving" ? { rebase: {
        outcome: incomplete ? "blocked" : "resolved", validation: incomplete ? "failed" : "passed",
        details: "Describe the resolution and actual test outcomes, or the blocker and required action.",
      } } : {}),
    };
  };
  return { completed: example("completed"), blocked: example("blocked"), unfinished: example("unfinished") };
}

export function forgeWorkerReportInstructions(worker: ForgeWorker, reportPath: string): string {
  const helper = path.resolve(import.meta.dirname, "../../../../scripts/forge-report.mjs");
  const command = `node '${helper.replaceAll("'", "'\\''")}' ${worker.id} ${worker.attemptId} '<candidate JSON file>'`;
  return [
    `Write the candidate report to a JSON file, then submit it through ${command}, with CLOUDX_SERVER_URL already provided. The helper validates the current attempt, report and batch results before atomically saving ${JSON.stringify(reportPath)}. Correct validation errors before finishing the turn. Do not write the completion path directly.`,
    worker.batch && worker.kind === "issue"
      ? `Each issueResults entry must satisfy this JSON Schema: ${JSON.stringify(FORGE_BATCH_RESULT_SCHEMA)}. For status blocked or unfinished, the literal blocker field is required; it must explain the concrete blocker and required action. Prose in changes, validation or handoff.details does not replace blocker. Set blockerKind to decision, implementation, capability or execution to identify what prevents completion. Omit blocker and blockerKind for completed members. Include implementation:{commits:[full commit SHAs],dependsOn:[other batch issue numbers]} for every member so CloudX can verify independent publication. List every unpublished implementation commit under the issues it affects. Shared commits and dependencies must be explicit; do not claim independent work when it changes the same files or requires a deferred issue. Use handoff.status needs_work for any incomplete issue. A user decision must use the structured CloudX request path before ending the turn; it is not a completed issue or a ready handoff.`
      : "",
    worker.kind === "issue" ? `Report examples: ${JSON.stringify(forgeIssueReportExamples(worker))}. Replace example text and commit SHAs with the actual work and validation. Set handoff.headSha to the full intended commit from git rev-parse HEAD; example SHAs are illustrative.` : "",
    "If report validation fails, correct the named field in the candidate and submit it again before finishing. Validation does not complete the native turn. If this is a schema-correction continuation, preserve the original report and submit a fresh report for this attempt; do not overwrite the prior attempt or invent a completed native receipt.",
    "After successful report submission, give your final response and finish the turn. CloudX waits for native turn completion before stopping this tab and retains the report.",
  ].filter(Boolean).join(" ");
}
