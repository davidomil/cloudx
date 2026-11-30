import path from "node:path";
import type { ForgeWorker } from "@cloudx/shared";
import { parseWorkerReport } from "./ForgeWorkflowValidation.js";

export const FORGE_BATCH_RESULT_SCHEMA = {
  type: "object",
  required: ["number", "status", "changes", "validation"],
  properties: {
    number: { type: "integer", minimum: 1 },
    status: { enum: ["completed", "blocked", "unfinished"] },
    changes: { type: "string", minLength: 1 },
    validation: { type: "string", minLength: 1 },
    blocker: { type: "string", minLength: 1, pattern: "\\S" },
  },
  allOf: [{
    if: { properties: { status: { enum: ["blocked", "unfinished"] } }, required: ["status"] },
    then: { required: ["blocker"] },
    else: { not: { required: ["blocker"] } },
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
    if (results.some(result => result.status !== "completed") && report.handoff.status !== "needs_work")
      throw new Error("Incomplete batch issues require handoff status needs_work.");
  }
  return report;
}

export function forgeWorkerReportInstructions(worker: ForgeWorker, reportPath: string): string {
  const helper = path.resolve(import.meta.dirname, "../../../../scripts/forge-report.mjs");
  const command = `node '${helper.replaceAll("'", "'\\''")}' ${worker.id} ${worker.attemptId} '<candidate JSON file>'`;
  return [
    `Write the candidate report to a JSON file, then submit it through ${command}, with CLOUDX_SERVER_URL already provided. The helper validates the current attempt, report and batch results before atomically saving ${JSON.stringify(reportPath)}. Correct validation errors before finishing the turn. Do not write the completion path directly.`,
    worker.batch && worker.kind === "issue"
      ? `Each issueResults entry must satisfy this JSON Schema: ${JSON.stringify(FORGE_BATCH_RESULT_SCHEMA)}. For status blocked or unfinished, the literal blocker field is required; it must explain the concrete blocker and required action. Prose in changes, validation or handoff.details does not replace blocker. Example: {"number":${worker.batch.issues[0].number},"status":"unfinished","changes":"Proposal committed; implementation remains.","validation":"Proposal reviewed; implementation not tested.","blocker":"Approve or revise the specified proposal before implementation."}. Use handoff.status needs_work for any incomplete issue. A user decision must use the structured CloudX request path before ending the turn; it is not a completed issue or a ready handoff.`
      : "",
    "After successful report submission, give your final response and finish the turn. CloudX waits for native turn completion before stopping this tab and retains the report.",
  ].filter(Boolean).join(" ");
}
