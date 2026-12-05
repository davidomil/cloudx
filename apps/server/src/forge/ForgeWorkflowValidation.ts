import { parseCiAdmission, parseCiAdmissionRecovery } from "./ForgeCiAdmissionValidation.js";
import { isCodexNativeError, parseCodexNativeError } from "@cloudx/shared";
import { CLAUDE_LAUNCH_MODES, CODEX_REASONING_EFFORTS, FORGE_EXECUTION_ERROR_CODES, FORGE_EXECUTION_ERROR_TYPES, FORGE_EXECUTION_PRECONDITION_REASONS, FORGE_PUBLICATION_CONFIRMATION_WINDOW_MS, MAX_FORGE_BATCH_ISSUES, MAX_FORGE_CANCELLED_CONTINUATIONS, MAX_FORGE_CI_DIAGNOSTIC_JOBS, MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH, MAX_FORGE_CI_JOB_LOG_LENGTH, MAX_FORGE_CI_RECOVERY_ATTEMPTS, MAX_FORGE_CI_REPAIR_ATTEMPTS, MAX_FORGE_EXECUTION_FAILURE_CAUSES, MAX_FORGE_EXECUTION_FAILURE_FRAMES, MAX_FORGE_MODEL_CAPACITY_RETRIES, MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH, MAX_FORGE_REVIEW_HISTORY, MAX_FORGE_REVIEW_REPORT_BODY_LENGTH, hasManualCiRepairEvidence, isForgeTurnCompletion } from "@cloudx/shared";
import { createHash } from "node:crypto";
import type {
  ForgeAutoReview,
  ForgeBatchIssueResult,
  ForgeCiDiagnostic,
  ForgeCiRepair,
  ForgeExecutionFailure,
  ForgeIssueBatch,
  ForgeIssueCompletionReport,
  ForgePublicationHandoff,
  ForgePublicationObservation,
  ForgeReviewComment,
  ForgeReviewDraft,
  ForgeReviewPublication,
  ForgeReviewRevision,
  ForgeReviewScope,
  ForgeReviewSubmission,
  ForgeWorker,
} from "@cloudx/shared";
import { reviewScopeSummary } from "./ForgeReviewScope.js";

export const MAX_FORGE_WORKFLOW_TEXT_LENGTH = 100_000;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object.");
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, max = MAX_FORGE_WORKFLOW_TEXT_LENGTH): string {
  if (typeof value !== "string" || value.length > max)
    throw new Error(`Invalid ${name}.`);
  return value;
}
function nonblankText(value: unknown, name: string, max: number): string {
  const result = text(value, name, max);
  if (!result.trim()) throw new Error(`Invalid ${name}.`);
  return result;
}
function commitSha(value: unknown, name: string): string {
  const result = text(value, name, 64);
  if (![40, 64].includes(result.length) || /[^a-f0-9]/i.test(result))
    throw new Error(`Invalid ${name}.`);
  return result;
}
function retainedPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 10_000)
    throw new Error("Retained files must contain at most 10000 paths.");
  const paths = value.map(value => {
    const path = text(value, "retained file path", 4096);
    if (!path || path.includes("\\") || path.includes("\0") || /^[a-z]:/i.test(path) ||
      path.split("/").some(part => !part || part === "." || part === ".."))
      throw new Error("Retained file paths must be relative without dot segments.");
    return path;
  });
  if (new Set(paths).size !== paths.length)
    throw new Error("Retained file paths must be unique.");
  return paths;
}
function retainedEvidencePaths(value: unknown): string[] {
  const paths = retainedPaths(value);
  if (paths.some(path => path.split("/").includes(".git")))
    throw new Error("Retained evidence must not name Git metadata.");
  return paths;
}
function disposableGeneratedPaths(value: unknown): string[] {
  const paths = retainedEvidencePaths(value);
  if (paths.some(path => /[\u0000-\u001f\u007f-\u009f]/u.test(path)))
    throw new Error("Disposable generated paths must not contain control characters.");
  if (paths.some(root => paths.some(path => path.startsWith(`${root}/`))))
    throw new Error("Disposable generated paths must not overlap each other.");
  return paths;
}
function parseHandoffPaths(input: Record<string, unknown>): Omit<ForgePublicationHandoff, "headSha"> {
  const paths = {
    retainedPaths: retainedPaths(input.retainedPaths),
    ...(input.retainedEvidencePaths === undefined ? {} : { retainedEvidencePaths: retainedEvidencePaths(input.retainedEvidencePaths) }),
    ...(input.disposableGeneratedPaths === undefined ? {} : { disposableGeneratedPaths: disposableGeneratedPaths(input.disposableGeneratedPaths) }),
  };
  const retained = [...paths.retainedPaths, ...paths.retainedEvidencePaths ?? []];
  if (paths.disposableGeneratedPaths?.some(disposable => retained.some(path =>
    disposable === path || disposable.startsWith(`${path}/`) || path.startsWith(`${disposable}/`))))
    throw new Error("Disposable generated paths must not overlap retained paths or evidence.");
  return paths;
}
function parseIssueHandoff(value: unknown): NonNullable<ForgeIssueCompletionReport["handoff"]> {
  const input = object(value);
  if (input.status !== "ready" && input.status !== "needs_work")
    throw new Error("Invalid issue handoff status.");
  return {
    headSha: commitSha(input.headSha, "issue handoff commit"),
    status: input.status,
    ...parseHandoffPaths(input),
    details: nonblankText(input.details, "issue handoff details", 100_000),
  };
}
function isoTimestamp(value: unknown, name: string): string {
  const result = text(value, name, 24);
  const timestamp = Date.parse(result);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== result)
    throw new Error(`Invalid ${name}.`);
  return result;
}
function parseReviewRevision(value: unknown): ForgeReviewRevision {
  const input = object(value);
  return {
    headSha: commitSha(input.headSha, "review revision head"),
    baseSha: commitSha(input.baseSha, "review revision base"),
    mergeBaseSha: commitSha(input.mergeBaseSha, "review revision merge base"),
  };
}
function parseReviewScope(value: unknown): ForgeReviewScope {
  const input = object(value);
  const kind = input.kind;
  if (kind !== "initial" && kind !== "incremental" && kind !== "rewritten" && kind !== "unchanged")
    throw new Error("Invalid review comparison scope.");
  const current = parseReviewRevision(input.current);
  const previous = input.previous === undefined ? undefined : parseReviewRevision(input.previous);
  if ((kind === "initial") !== (previous === undefined) ||
      (kind === "incremental" || kind === "unchanged") && previous?.mergeBaseSha !== current.mergeBaseSha)
    throw new Error("Review comparison scope requires matching revision evidence.");
  return { kind, current, ...(previous ? { previous } : {}) };
}
function workerLink(value: unknown, ownerId: string): string {
  const id = text(value, "linked worker identity", 36);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) || id.toLowerCase() === ownerId.toLowerCase())
    throw new Error("Invalid linked worker identity.");
  return id;
}

function parseAutoReview(value: unknown, workerId: string): ForgeAutoReview {
  const input = object(value);
  if (typeof input.enabled !== "boolean" || typeof input.phase !== "string" || !["implementing", "reviewing", "merging"].includes(input.phase))
    throw new Error("Invalid automatic review state.");
  const placement = object(input.placement);
  const ciWait = input.ciWait === undefined ? undefined : object(input.ciWait);
  if (input.mergeAttempted !== undefined)
    throw new Error("Saved merge attempts must belong to the issue worker, independently of automatic review. Reconcile the existing attempt before loading it.");
  return {
    enabled: input.enabled,
    phase: input.phase as ForgeAutoReview["phase"],
    placement: {
      windowId: nonblankText(placement.windowId, "automatic review window", 128),
      paneId: nonblankText(placement.paneId, "automatic review pane", 128),
    },
    ...(input.reviewWorkerId !== undefined ? { reviewWorkerId: workerLink(input.reviewWorkerId, workerId) } : {}),
    ...(input.waitingSince !== undefined ? { waitingSince: isoTimestamp(input.waitingSince, "automatic review observation timestamp") } : {}),
    ...(ciWait ? { ciWait: {
      headSha: commitSha(ciWait.headSha, "CI wait source head"),
      ...(ciWait.targetHeadSha === undefined ? {} : { targetHeadSha: commitSha(ciWait.targetHeadSha, "CI wait target head") }),
      startedAt: isoTimestamp(ciWait.startedAt, "CI wait timestamp"),
    } } : {}),
  };
}

function parseReviewPublication(value: unknown): ForgeReviewPublication {
  const input = object(value);
  if (!Array.isArray(input.commentIds) || input.commentIds.length > 101)
    throw new Error("Invalid published review comment IDs.");
  const commentIds = input.commentIds.map(id => nonblankText(id, "published review comment ID", 256));
  if (new Set(commentIds).size !== commentIds.length)
    throw new Error("Published review comment IDs must be unique.");
  if (input.inlineReview === undefined) return { commentIds };
  const inline = object(input.inlineReview);
  if (!Number.isSafeInteger(inline.commentCount) || Number(inline.commentCount) < 1 || Number(inline.commentCount) > 100)
    throw new Error("Invalid published inline review comment count.");
  return { commentIds, inlineReview: { id: nonblankText(inline.id, "published inline review ID", 256), commentCount: Number(inline.commentCount) } };
}

function parseSavedReview(value: unknown): ForgeReviewDraft {
  const input = object(value);
  const id = nonblankText(input.id, "saved review identity", 36);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))
    throw new Error("Invalid saved review identity.");
  const startedAt = isoTimestamp(input.startedAt, "review start timestamp");
  const review = parseReview(input);
  if (typeof input.status !== "string" || !["draft", "posting", "posted", "post_failed"].includes(input.status))
    throw new Error("Invalid saved review state.");
  const status = input.status as ForgeReviewDraft["status"];
  if (input.publication === undefined && input.postedAt === undefined) return { id, startedAt, ...review, status };
  if (status !== "posted" || input.publication === undefined || input.postedAt === undefined)
    throw new Error("Review publication requires a posted review, receipt, and timestamp.");
  return { id, startedAt, ...review, status, publication: parseReviewPublication(input.publication), postedAt: isoTimestamp(input.postedAt, "review publication timestamp") };
}

function parseHistoricalReviewDraft(worker: Record<string, unknown>): ForgeReviewDraft {
  const draft = object(worker.draft);
  // Before review rounds, each worker owned one draft identified by the worker.
  if (draft.id === undefined && draft.startedAt === undefined &&
      worker.reviewHistory === undefined && worker.reviewBaseline === undefined && worker.completion === undefined)
    return parseSavedReview({ id: worker.id, startedAt: worker.startedAt, ...draft });
  return parseSavedReview(draft);
}

export function parseReview(value: unknown): ForgeReviewSubmission {
  const input = object(value);
  const headSha = text(input.headSha, "review head", 64);
  if (!/^[a-f0-9]{40,64}$/i.test(headSha))
    throw new Error("Invalid review head.");
  if (!["comment", "approve", "request_changes"].includes(String(input.event)))
    throw new Error("Invalid review event.");
  if (!Array.isArray(input.comments) || input.comments.length > 100)
    throw new Error("A review can contain at most 100 comments.");
  const comments: ForgeReviewComment[] = input.comments.map((raw) => {
    const comment = object(raw);
    const body = text(comment.body, "comment body", 20_000);
    if (!body.trim()) throw new Error("Review comments must not be empty.");
    if (comment.path === undefined) {
      if (
        comment.line !== undefined ||
        comment.side !== undefined ||
        comment.oldPath !== undefined
      )
        throw new Error("Inline comment fields require a file path.");
      return { body };
    }
    const file = text(comment.path, "comment path", 4096);
    if (
      !file ||
      file.startsWith("/") ||
      file.includes("\\") ||
      file.split("/").some((part) => part === ".." || part === ".") ||
      /[\x00-\x1f]/.test(file)
    )
      throw new Error("Review file paths must be relative.");
    if (!Number.isSafeInteger(comment.line) || Number(comment.line) < 1)
      throw new Error("Inline comments need a positive line number.");
    if (
      comment.side !== undefined &&
      comment.side !== "LEFT" &&
      comment.side !== "RIGHT"
    )
      throw new Error("Invalid comment side.");
    return {
      body,
      path: file,
      line: Number(comment.line),
      ...(comment.side ? { side: comment.side as "LEFT" | "RIGHT" } : {}),
      ...(comment.oldPath !== undefined
        ? { oldPath: text(comment.oldPath, "old path", 4096) }
        : {}),
    };
  });
  const body = text(input.body, "review body", MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH);
  if (!body.trim() && !comments.length)
    throw new Error("A review must contain a summary or comments.");
  return {
    headSha,
    event: input.event as ForgeReviewSubmission["event"],
    body,
    comments,
  };
}
export function parseScopedReview(report: ForgeReviewSubmission, scope: ForgeReviewScope | undefined): ForgeReviewSubmission {
  if (!scope || scope.current.headSha !== report.headSha)
    throw new Error("Completed review comparison evidence is missing or does not match its report. The review baseline was preserved.");
  return parseReview({ ...report, body: `${reviewScopeSummary(scope)}\n\n${report.body}` });
}
export function parseWorkerReport(
  value: unknown,
):
  | ForgeIssueCompletionReport
  | ({ kind: "review" } & ForgeReviewSubmission) {
  const report = object(value);
  if (report.kind === "review") {
    if (report.issueResults !== undefined)
      throw new Error("Only issue reports can include batch issue results.");
    if (report.handoff !== undefined)
      throw new Error("Only issue reports can include a publication handoff.");
    if (report.rebase !== undefined)
      throw new Error("Only issue reports can report a rebase resolution.");
    text(report.body, "review body", MAX_FORGE_REVIEW_REPORT_BODY_LENGTH);
    return { kind: "review", ...parseReview(report) };
  }
  if (report.kind !== "issue")
    throw new Error("Completion report must identify issue or review work.");
  const title = text(report.title, "change title", 256);
  const body = text(report.body, "change body");
  if (!title.trim() || !body.trim())
    throw new Error("Issue completion requires a title and summary.");
  const ids = report.resolvedDiscussionIds ?? [];
  if (
    !Array.isArray(ids) ||
    ids.length > 100 ||
    ids.some((id) => typeof id !== "string" || !id || id.length > 256)
  )
    throw new Error("Invalid resolved discussion IDs.");
  const replies =
    report.discussionReplies === undefined ? [] : report.discussionReplies;
  if (!Array.isArray(replies) || replies.length > 100)
    throw new Error("An issue report can contain at most 100 discussion replies.");
  const discussionIds = new Set<string>();
  const discussionReplies = replies.map(raw => {
    const reply = object(raw);
    const discussionId = text(reply.discussionId, "reply discussion ID", 256);
    if (!discussionId.trim() || discussionIds.has(discussionId))
      throw new Error("Reply discussion IDs must be nonblank and unique.");
    discussionIds.add(discussionId);
    const body = text(reply.body, "discussion reply body", 20_000);
    if (!body.trim()) throw new Error("Discussion replies must not be empty.");
    return { discussionId, body };
  });
  return {
    kind: "issue",
    title,
    body,
    resolvedDiscussionIds: [...new Set(ids)] as string[],
    discussionReplies,
    ...(report.issueResults !== undefined ? { issueResults: parseBatchIssueResults(report.issueResults) } : {}),
    ...(report.handoff !== undefined ? { handoff: parseIssueHandoff(report.handoff) } : {}),
    ...(report.rebase !== undefined ? { rebase: parseRebaseReport(report.rebase) } : {}),
  };
}

function batchIssueNumber(value: unknown, field?: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw new Error(`${field ? `${field}: ` : ""}Batch issues need positive issue numbers.`);
  return Number(value);
}

function batchEntries(value: unknown, field = "issues"): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_FORGE_BATCH_ISSUES)
    throw new Error(`${field}: A batch must contain 1–${MAX_FORGE_BATCH_ISSUES} issues.`);
  const numbers = new Set<number>();
  const entries = value.map((value, index) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`${field}[${index}] must be a JSON object.`);
    const entry = value as Record<string, unknown>;
    const number = batchIssueNumber(entry.number, `${field}[${index}].number`);
    if (numbers.has(number)) throw new Error(`${field}[${index}].number: Batch issue numbers must be unique.`);
    numbers.add(number);
    return entry;
  });
  return entries;
}

function parseBatchIssueResults(value: unknown, allowedMembers?: Set<number>): ForgeBatchIssueResult[] {
  const entries = batchEntries(value, "issueResults");
  return entries.map((result, index) => {
    const field = (name: string) => `issueResults[${index}].${name} (issue #${result.number})`;
    const status = result.status;
    if (status !== "completed" && status !== "blocked" && status !== "unfinished")
      throw new Error(`${field("status")} must be completed, blocked or unfinished.`);
    const blocker = result.blocker === undefined ? undefined : nonblankText(result.blocker, `${field("blocker")}: provide a nonblank blocker and required action`, 20_000);
    if (status === "completed" && blocker)
      throw new Error(`${field("blocker")}: A completed batch issue cannot have a blocker. Omit this field.`);
    if (status !== "completed" && !blocker)
      throw new Error(`${field("blocker")}: Incomplete batch issues must explain their blocker or remaining work. Add the literal blocker field with the concrete reason and required action.`);
    const blockerKind = result.blockerKind;
    if (blockerKind !== undefined && (typeof blockerKind !== "string" || !["decision", "implementation", "capability", "execution"].includes(blockerKind)))
      throw new Error(`${field("blockerKind")} must be decision, implementation, capability or execution.`);
    if (status === "completed" && blockerKind !== undefined)
      throw new Error(`${field("blockerKind")}: A completed batch issue cannot have a blocker category. Omit this field.`);
    const implementation = result.implementation === undefined ? undefined : parseBatchImplementation(result.implementation, `issueResults[${index}].implementation`, Number(result.number), allowedMembers);
    return {
      number: batchIssueNumber(result.number),
      status,
      changes: nonblankText(result.changes, field("changes"), 20_000),
      validation: nonblankText(result.validation, field("validation"), 20_000),
      ...(blocker ? { blocker } : {}),
      ...(blockerKind ? { blockerKind: blockerKind as NonNullable<ForgeBatchIssueResult["blockerKind"]> } : {}),
      ...(implementation ? { implementation } : {}),
    };
  });
}

function parseBatchImplementation(value: unknown, path: string, issueNumber: number, members?: Set<number>): NonNullable<ForgeBatchIssueResult["implementation"]> {
  const field = (suffix = "") => `${path}${suffix} (issue #${issueNumber})`;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${field()} must be an object with commits and dependsOn arrays.`);
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.commits) || input.commits.length > 1000)
    throw new Error(`${field(".commits")} must contain at most 1000 full commit SHAs.`);
  const commits = input.commits.map((sha, index) => commitSha(sha, field(`.commits[${index}]`)).toLowerCase());
  if (new Set(commits).size !== commits.length)
    throw new Error(`${field(".commits")} must contain unique commit SHAs.`);
  if (!Array.isArray(input.dependsOn) || input.dependsOn.length > MAX_FORGE_BATCH_ISSUES)
    throw new Error(`${field(".dependsOn")} must contain at most ${MAX_FORGE_BATCH_ISSUES} batch issue numbers.`);
  const dependsOn = input.dependsOn.map((number, index) => {
    if (!Number.isSafeInteger(number) || Number(number) < 1 || number === issueNumber || members && !members.has(Number(number)))
      throw new Error(`${field(`.dependsOn[${index}]`)} must name another issue${members ? " in this batch" : ""}.`);
    return Number(number);
  });
  if (new Set(dependsOn).size !== dependsOn.length)
    throw new Error(`${field(".dependsOn")} must contain unique batch issue numbers.`);
  return { commits, dependsOn };
}

function parseBatch(value: unknown, ownerId?: string): ForgeIssueBatch {
  const input = object(value);
  const issues = batchEntries(input.issues).map(issue => {
    if (issue.state !== "open" && issue.state !== "closed")
      throw new Error("Invalid batch issue state.");
    const url = nonblankText(issue.url, "batch issue URL", 4096);
    if (!["http:", "https:"].includes(new URL(url).protocol))
      throw new Error("Batch issue links must use HTTP or HTTPS.");
    return {
      number: batchIssueNumber(issue.number),
      title: nonblankText(issue.title, "batch issue title", 4096),
      url,
      state: issue.state,
    } as ForgeIssueBatch["issues"][number];
  });
  const recovery = input.recovery === undefined ? undefined : parseBatchRecovery(input.recovery, issues, ownerId);
  const dependencyMembers = new Set((recovery?.originalIssues ?? issues).map(issue => issue.number));
  const results = input.results === undefined ? undefined : parseBatchIssueResults(input.results, dependencyMembers);
  if (results) requireBatchCoverage(issues, results);
  return { issues, ...(results ? { results } : {}), ...(recovery ? { recovery } : {}) };
}

function parseBatchRecovery(value: unknown, issues: ForgeIssueBatch["issues"], ownerId?: string): NonNullable<ForgeIssueBatch["recovery"]> {
  const input = object(value);
  const uuid = (value: unknown, field: string) => {
    const id = nonblankText(value, `batch.recovery.${field}`, 36);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)) throw new Error(`Invalid batch.recovery.${field}.`);
    return id;
  };
  const id = uuid(input.id, "id");
  const peerWorkerId = uuid(input.peerWorkerId, "peerWorkerId");
  const sourceAttemptId = uuid(input.sourceAttemptId, "sourceAttemptId");
  if (ownerId?.toLowerCase() === peerWorkerId.toLowerCase())
    throw new Error("batch.recovery.peerWorkerId must name another worker.");
  const role = input.role;
  if (role !== "retained" && role !== "subset") throw new Error("batch.recovery.role must be retained or subset.");
  const original = parseBatch({ issues: input.originalIssues, results: input.originalResults });
  if (!original.results) throw new Error("batch.recovery.originalResults must preserve every original member result.");
  const members = new Set(original.issues.map(issue => issue.number));
  if (issues.length >= members.size || issues.some(issue => !members.has(issue.number)))
    throw new Error("A recovered batch must retain a nonempty proper subset of its original members.");
  if (role === "subset" && issues.some(issue => original.results!.find(result => result.number === issue.number)!.status !== "completed"))
    throw new Error("A publication subset must contain only originally completed issues.");
  const sourceHeadSha = commitSha(input.sourceHeadSha, "batch.recovery.sourceHeadSha");
  const selectedHeadSha = commitSha(input.selectedHeadSha, "batch.recovery.selectedHeadSha");
  return { id, role, peerWorkerId, sourceAttemptId, sourceHeadSha, selectedHeadSha, ...(input.validatedHeadSha === undefined ? {} : { validatedHeadSha: commitSha(input.validatedHeadSha, "batch.recovery.validatedHeadSha") }), originalIssues: original.issues, originalResults: original.results };
}

function requireBatchCoverage(issues: ForgeIssueBatch["issues"], results: ForgeBatchIssueResult[]): void {
  if (issues.length !== results.length || issues.some(issue => !results.some(result => result.number === issue.number)))
    throw new Error("Batch results must cover every member exactly once.");
}

function parseRebaseReport(value: unknown): NonNullable<ForgeIssueCompletionReport["rebase"]> {
  const input = object(value);
  if (input.outcome !== "resolved" && input.outcome !== "blocked")
    throw new Error("Invalid rebase outcome.");
  if (input.validation !== "passed" && input.validation !== "failed")
    throw new Error("Invalid rebase validation result.");
  return {
    outcome: input.outcome,
    validation: input.validation,
    details: nonblankText(input.details, "rebase details", 100_000),
  };
}

function parseRebaseRecovery(value: unknown, worker: ForgeWorker): NonNullable<ForgeWorker["rebaseRecovery"]> {
  const input = object(value);
  const branch = nonblankText(input.branch, "rebase recovery branch", 1024);
  const baseBranch = nonblankText(input.baseBranch, "rebase recovery base branch", 1024);
  const expectedHeadSha = commitSha(input.expectedHeadSha, "rebase recovery published head");
  const originalHeadSha = commitSha(input.originalHeadSha, "rebase recovery original head");
  const targetHeadSha = commitSha(input.targetHeadSha, "rebase recovery target head");
  const headSha = input.headSha === undefined ? undefined : commitSha(input.headSha, "rebase recovery result head");
  const phase = input.phase;
  if (phase !== "resolving" && phase !== "publishing" && phase !== "reviewing" ||
    (phase === "resolving") !== (headSha === undefined) ||
    headSha?.toLowerCase() === expectedHeadSha.toLowerCase())
    throw new Error("Invalid rebase recovery phase or result head.");
  if (worker.kind !== "issue" || !worker.changeNumber ||
    !worker.repositoryPath?.trim() || !worker.worktreePath?.trim() ||
    worker.branch !== branch || worker.baseBranch !== baseBranch ||
    !worker.headSha || ![expectedHeadSha.toLowerCase(), headSha?.toLowerCase()].includes(worker.headSha.toLowerCase()))
    throw new Error("Rebase recovery requires the matching owned issue checkout, published request, and commit.");
  let launch: NonNullable<ForgeWorker["rebaseRecovery"]>["launch"];
  if (input.launch !== undefined) {
    const saved = object(input.launch);
    const repository = object(saved.repository);
    if (repository.provider !== worker.repository.provider || repository.apiUrl !== worker.repository.apiUrl ||
        repository.projectPath !== worker.repository.projectPath || saved.changeNumber !== worker.changeNumber ||
        !["prepared", "dispatching", "dispatched"].includes(String(saved.state)) ||
        saved.state !== "dispatched" && phase !== "resolving" ||
        saved.state === "prepared" && (saved.attemptId !== undefined || worker.tabId !== undefined || worker.pendingContinuation?.deliveryAttemptId !== undefined) ||
        saved.state === "dispatching" && (saved.attemptId !== worker.attemptId || saved.attemptId !== worker.completion?.attemptId) ||
        saved.modelCapacityRecovery !== undefined && !["automatic", "manual", "continuation"].includes(String(saved.modelCapacityRecovery)) ||
        saved.state !== "prepared" && (typeof saved.attemptId !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(saved.attemptId)))
      throw new Error("Invalid rebase recovery launch identity.");
    launch = { repository: { ...worker.repository }, changeNumber: worker.changeNumber,
      state: saved.state as NonNullable<typeof launch>["state"],
      ...(saved.attemptId === undefined ? {} : { attemptId: saved.attemptId as string }),
      ...(saved.modelCapacityRecovery === undefined ? {} : { modelCapacityRecovery: saved.modelCapacityRecovery as NonNullable<typeof launch>["modelCapacityRecovery"] }) };
  }
  return { branch, baseBranch, expectedHeadSha, originalHeadSha, targetHeadSha, phase,
    ...(headSha ? { headSha } : {}), ...(launch ? { launch } : {}) };
}

function parseCiDiagnostic(value: unknown, worker: ForgeWorker): ForgeCiDiagnostic {
  const input = object(value);
  const repository = object(input.repository);
  if (repository.provider !== worker.repository.provider ||
    repository.apiUrl !== worker.repository.apiUrl || repository.projectPath !== worker.repository.projectPath ||
    input.changeNumber !== worker.changeNumber)
    throw new Error("CI diagnostics must match the owning issue repository and published request.");
  const state = input.state;
  if (state !== "actionable" && state !== "blocked" && state !== "pending" && state !== "obsolete")
    throw new Error("Invalid CI diagnostic state.");
  const testedSha = input.testedSha === undefined ? undefined : commitSha(input.testedSha, "CI tested commit");
  if (!Array.isArray(input.jobs) || input.jobs.length > MAX_FORGE_CI_DIAGNOSTIC_JOBS)
    throw new Error(`CI diagnostics can contain at most ${MAX_FORGE_CI_DIAGNOSTIC_JOBS} failing jobs.`);
  const jobs: ForgeCiDiagnostic["jobs"] = input.jobs.map(raw => {
    const job = object(raw);
    if (!Number.isSafeInteger(job.runAttempt) || Number(job.runAttempt) < 1)
      throw new Error("CI jobs require a positive run attempt.");
    const classification = job.classification;
    if (classification !== "code" && classification !== "infrastructure" && classification !== "credentials" &&
      classification !== "policy" && classification !== "unknown")
      throw new Error("Invalid CI failure classification.");
    const url = nonblankText(job.url, "CI job URL", 4096);
    if (!["http:", "https:"].includes(new URL(url).protocol))
      throw new Error("CI job links must use HTTP or HTTPS.");
    let requiredGate: ForgeCiDiagnostic["jobs"][number]["requiredGate"];
    if (job.requiredGate !== undefined) {
      const gate = object(job.requiredGate);
      const gateUrl = nonblankText(gate.url, "CI required gate URL", 4096);
      if (new URL(gateUrl).protocol !== "https:") throw new Error("CI required gate links must use HTTPS.");
      requiredGate = {
        jobId: nonblankText(gate.jobId, "CI required gate identity", 256),
        name: nonblankText(gate.name, "CI required gate name", 4096), url: gateUrl,
        log: nonblankText(gate.log, "CI required gate log", MAX_FORGE_CI_JOB_LOG_LENGTH),
      };
      if (requiredGate.jobId === job.jobId) throw new Error("CI producers must differ from their required gate.");
    }
    let failedStep: ForgeCiDiagnostic["jobs"][number]["failedStep"];
    if (job.failedStep !== undefined) {
      const step = object(job.failedStep);
      if (!Number.isSafeInteger(step.number) || Number(step.number) < 1)
        throw new Error("CI failed steps require a positive step number.");
      failedStep = { name: nonblankText(step.name, "CI failed step name", 4096), number: Number(step.number) };
    }
    if (job.retryableFailure !== undefined && (job.retryableFailure !== "artifact_transport" ||
      classification !== "infrastructure" || !job.testedSha || !failedStep ||
      typeof job.log !== "string" || !job.log.trim() || !["failure", "failed", "timed_out"].includes(String(job.conclusion))))
      throw new Error("Retryable CI failures require infrastructure, tested identity, failed step and original failure logs.");
    return {
      runId: nonblankText(job.runId, "CI run identity", 256), runAttempt: Number(job.runAttempt),
      jobId: nonblankText(job.jobId, "CI job identity", 256), name: nonblankText(job.name, "CI job name", 4096),
      url, conclusion: nonblankText(job.conclusion, "CI job conclusion", 128),
      ...(job.testedSha === undefined ? {} : { testedSha: commitSha(job.testedSha, "CI job tested commit") }), classification,
      ...(job.log === undefined ? {} : { log: text(job.log, "CI job log", MAX_FORGE_CI_JOB_LOG_LENGTH) }),
      ...(requiredGate ? { requiredGate } : {}),
      ...(failedStep ? { failedStep } : {}),
      ...(job.retryableFailure === undefined ? {} : { retryableFailure: "artifact_transport" as const }),
    };
  });
  if (jobs.reduce((length, job) => length + (job.log?.length ?? 0) + (job.requiredGate?.log.length ?? 0), 0) > MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH)
    throw new Error(`CI diagnostic logs can contain at most ${MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH} characters in total.`);
  const jobIdentities = jobs.map(job => JSON.stringify([job.runId, job.runAttempt, job.jobId]));
  if (new Set(jobIdentities).size !== jobIdentities.length)
    throw new Error("CI job attempt identities must be unique.");
  if (state === "actionable" && (!jobs.length || jobs.some(job => !job.testedSha || job.classification !== "code" || !job.log?.trim() ||
    !["failure", "failed", "timed_out"].includes(job.conclusion) ||
    testedSha !== undefined && job.testedSha.toLowerCase() !== testedSha.toLowerCase())))
    throw new Error("Actionable CI diagnostics require code failures, bounded logs and matching tested commits.");
  const diagnostic: ForgeCiDiagnostic = {
    repository: { ...worker.repository }, changeNumber: worker.changeNumber!,
    sourceHeadSha: commitSha(input.sourceHeadSha, "CI source head"), targetHeadSha: commitSha(input.targetHeadSha, "CI target head"),
    ...(testedSha === undefined ? {} : { testedSha }), failureKey: nonblankText(input.failureKey, "CI failure identity", 4096),
    state, ...(input.reason === undefined ? {} : { reason: nonblankText(input.reason, "CI diagnostic reason", 4096) }), jobs,
    ...(input.manualRepairEligible === true ? { manualRepairEligible: true } : {}),
  };
  if (input.manualRepairEligible !== undefined && (input.manualRepairEligible !== true || !hasManualCiRepairEvidence(diagnostic)))
    throw new Error("Manual CI repair eligibility requires complete pinned unknown failure evidence.");
  return diagnostic;
}

function parseCiRecovery(value: unknown, worker: ForgeWorker): NonNullable<ForgeWorker["ciRecovery"]> {
  const input = object(value);
  if (worker.kind !== "issue" || !worker.changeNumber)
    throw new Error("CI recovery requires an owning issue worker and published request.");
  if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > MAX_FORGE_CI_RECOVERY_ATTEMPTS)
    throw new Error("CI recovery actions must fit the bounded recovery budget.");
  const rawActions = input.actions;
  const actions: NonNullable<ForgeWorker["ciRecovery"]>["actions"] = rawActions.map((raw, index) => {
    const action = object(raw);
    const runId = nonblankText(action.runId, "CI recovery run identity", 256);
    const runAttempt = action.runAttempt;
    if (!Number.isSafeInteger(runAttempt) || Number(runAttempt) < 1)
      throw new Error("CI recovery requires a positive run attempt.");
    const phase = action.phase;
    if (phase !== "requesting" && phase !== "waiting" && phase !== "observed" ||
      phase !== "observed" && index !== rawActions.length - 1)
      throw new Error("CI recovery phase must preserve one final pending action.");
    const observedAttempt = action.observedAttempt;
    if (phase === "observed" && observedAttempt === undefined || observedAttempt !== undefined &&
      (!Number.isSafeInteger(observedAttempt) || Number(observedAttempt) <= Number(runAttempt)))
      throw new Error("Observed CI recovery requires a newer completed run attempt.");
    const diagnostic = parseCiDiagnostic(action.diagnostic, worker);
    if (diagnostic.state !== "blocked" || !diagnostic.testedSha || !diagnostic.jobs.length || diagnostic.jobs.some(job =>
      job.runId !== runId || job.runAttempt !== runAttempt || job.retryableFailure !== "artifact_transport" ||
      job.testedSha?.toLowerCase() !== diagnostic.testedSha!.toLowerCase()))
      throw new Error("CI recovery must retain the matching trusted artifact transport diagnostic.");
    return { runId, runAttempt: Number(runAttempt), phase, requestedAt: isoTimestamp(action.requestedAt, "CI recovery request timestamp"), diagnostic,
      ...(observedAttempt === undefined ? {} : { observedAttempt: Number(observedAttempt) }),
      ...(action.reason === undefined ? {} : { reason: nonblankText(action.reason, "CI recovery reason", 4096) }),
    };
  });
  if (new Set(actions.map(action => JSON.stringify([action.runId, action.runAttempt]))).size !== actions.length)
    throw new Error("CI recovery run attempt actions must be unique.");
  return { actions };
}

function parseContinuation(value: unknown): NonNullable<ForgeWorker["pendingContinuation"]> {
  const continuation = object(value);
  const id = continuation.id === undefined ? undefined : text(continuation.id, "saved continuation identity", 36);
  if (id !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id))
    throw new Error("Invalid saved continuation identity.");
  if (continuation.ciRepair !== undefined && continuation.ciRepair !== true)
    throw new Error("Invalid CI repair continuation intent.");
  let humanRequests: NonNullable<ForgeWorker["pendingContinuation"]>["humanRequests"];
  if (continuation.humanRequests !== undefined) {
    if (!Array.isArray(continuation.humanRequests) || !continuation.humanRequests.length || continuation.humanRequests.length > 100)
      throw new Error("A saved human continuation must identify its scoped requests.");
    humanRequests = continuation.humanRequests.map(value => {
      const request = object(value);
      if (Object.keys(request).some(key => !["requestId", "submissionId", "scopeKey"].includes(key)))
        throw new Error("Invalid saved human continuation scope.");
      return { requestId: nonblankText(request.requestId, "saved human request", 256),
        submissionId: nonblankText(request.submissionId, "saved human submission", 256),
        scopeKey: nonblankText(request.scopeKey, "saved human scope", 4096) };
    });
    if (new Set(humanRequests.map(request => request.requestId)).size !== humanRequests.length)
      throw new Error("A saved human continuation must identify each request once.");
  }
  return {
    ...(id === undefined ? {} : { id }),
    message: nonblankText(continuation.message, "pending recovery message", 20_000),
    ...(humanRequests ? { humanRequests } : {}),
    ...(continuation.ciRepair === true ? { ciRepair: true as const } : {}),
    ...(continuation.deliveryAttemptId === undefined ? {} : { deliveryAttemptId: nonblankText(continuation.deliveryAttemptId, "recovery delivery attempt", 36) }),
    ...(continuation.previousError === undefined ? {} : { previousError: text(continuation.previousError, "recovery error") }),
  };
}

function parseCiRepair(value: unknown, worker: ForgeWorker): ForgeCiRepair {
  const input = object(value);
  if (worker.kind !== "issue" || !worker.changeNumber)
    throw new Error("CI repair requires an owning issue worker and published request.");
  const phase = input.phase;
  if (phase !== "diagnosing" && phase !== "ready" && phase !== "launching" && phase !== "repairing" &&
    phase !== "publishing" && phase !== "reviewing" && phase !== "blocked")
    throw new Error("Invalid CI repair phase.");
  const attempts = input.attempts;
  if (!Number.isSafeInteger(attempts) || Number(attempts) < 0 || Number(attempts) > MAX_FORGE_CI_REPAIR_ATTEMPTS ||
    !Array.isArray(input.attemptedHeads) || input.attemptedHeads.length !== attempts)
    throw new Error("CI repair history must match its bounded attempt count.");
  const attemptedHeads = input.attemptedHeads.map(head => commitSha(head, "CI repair attempted head"));
  if (new Set(attemptedHeads.map(head => head.toLowerCase())).size !== attemptedHeads.length)
    throw new Error("CI repair attempted heads must be unique.");
  const diagnostic = input.diagnostic === undefined ? undefined : parseCiDiagnostic(input.diagnostic, worker);
  if (input.manual !== undefined && input.manual !== true) throw new Error("Invalid manual CI repair intent.");
  const manual = input.manual === true;
  const diagnosticStatus = input.diagnosticStatus;
  if (diagnosticStatus !== undefined && diagnosticStatus !== "current" && diagnosticStatus !== "stale" && diagnosticStatus !== "unavailable")
    throw new Error("Invalid CI diagnostic freshness.");
  if (diagnosticStatus === "current" && !diagnostic || diagnosticStatus === "stale" && !diagnostic)
    throw new Error("Current or historical CI evidence requires a diagnostic snapshot.");
  const attemptId = input.attemptId === undefined ? undefined : nonblankText(input.attemptId, "CI repair attempt identity", 36);
  if (attemptId !== undefined && (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(attemptId) || !attempts && !manual))
    throw new Error("Invalid CI repair attempt identity.");
  const repairedHeadSha = input.repairedHeadSha === undefined ? undefined : commitSha(input.repairedHeadSha, "CI repaired head");
  if (phase !== "diagnosing" && phase !== "blocked" && diagnostic?.state !== "actionable" && !(manual && diagnostic && hasManualCiRepairEvidence(diagnostic)) ||
    phase === "diagnosing" && diagnostic?.state === "actionable" && diagnosticStatus !== "stale" ||
    ["launching", "repairing", "publishing", "reviewing"].includes(phase) && !attempts && !manual ||
    ["launching", "repairing", "publishing", "reviewing"].includes(phase) && !manual &&
      diagnostic!.sourceHeadSha.toLowerCase() !== attemptedHeads.at(-1)?.toLowerCase() ||
    ["repairing", "publishing", "reviewing"].includes(phase) && !attemptId ||
    ["publishing", "reviewing"].includes(phase) && !repairedHeadSha ||
    phase === "ready" && attempts === MAX_FORGE_CI_REPAIR_ATTEMPTS && !manual ||
    repairedHeadSha !== undefined && (!attempts && !manual || repairedHeadSha.toLowerCase() === diagnostic?.sourceHeadSha.toLowerCase()))
    throw new Error("CI repair phase must match its diagnostic and attempt evidence.");
  return {
    phase, attempts: Number(attempts), attemptedHeads,
    ...(manual ? { manual: true as const } : {}),
    ...(diagnosticStatus === undefined ? {} : { diagnosticStatus }),
    ...(input.diagnosticReason === undefined ? {} : { diagnosticReason: nonblankText(input.diagnosticReason, "CI diagnostic freshness reason", 4096) }),
    ...(diagnostic === undefined ? {} : { diagnostic }), ...(attemptId === undefined ? {} : { attemptId }),
    ...(repairedHeadSha === undefined ? {} : { repairedHeadSha }),
    ...(input.reason === undefined ? {} : { reason: nonblankText(input.reason, "CI repair reason", 4096) }),
  };
}

function publicationTimestamp(value: unknown): string {
  const timestamp = text(value, "publication timestamp", 24);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) ||
    !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp)
    throw new Error("Invalid publication timestamp.");
  return timestamp;
}

function parsePublicationObservations(value: unknown): ForgePublicationObservation[] {
  if (!Array.isArray(value) || value.length > 8)
    throw new Error("Invalid publication observation history.");
  return value.map(raw => {
    const input = object(raw);
    const observedAt = publicationTimestamp(input.observedAt);
    const source = input.source;
    const reason = input.reason as ForgePublicationObservation["reason"];
    if (source !== "status" && source !== "change" && source !== "confirmation" ||
      !["snapshot", "mixed_heads", "waiting", "deferred", "confirmed", "exhausted", "provider_error", "rejected"].includes(reason) ||
      !Array.isArray(input.heads) || input.heads.length > 16)
      throw new Error("Invalid publication observation.");
    const heads = input.heads.map(raw => {
      const head = object(raw);
      const source = text(head.source, "publication endpoint", 80);
      const headSha = text(head.headSha, "observed publication head", 64);
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(source) || !/^[a-f0-9]{40,64}$/i.test(headSha))
        throw new Error("Invalid publication endpoint or observed head.");
      return { source, headSha };
    });
    return { observedAt, source, heads, reason };
  });
}

function parsePendingPublication(
  value: unknown,
): NonNullable<ForgeWorker["pendingPublication"]> {
  const input = object(value);
  const report = parseWorkerReport(input.report);
  if (report.kind !== "issue")
    throw new Error("Pending publication requires an issue completion report.");
  const headSha = input.headSha === undefined
    ? undefined
    : text(input.headSha, "published head", 64);
  if (headSha !== undefined && !/^[a-f0-9]{40,64}$/i.test(headSha))
    throw new Error("Invalid published head.");
  let handoff: NonNullable<ForgeWorker["pendingPublication"]>["handoff"];
  if (input.handoff !== undefined) {
    const saved = object(input.handoff);
    handoff = { headSha: commitSha(saved.headSha, "publication handoff commit"), ...parseHandoffPaths(saved) };
    if (input.baseUpdate !== undefined || headSha !== undefined && headSha.toLowerCase() !== handoff.headSha.toLowerCase())
      throw new Error("Publication must preserve the handoff commit.");
  }
  const capturedPaths = new Set(handoff?.retainedPaths);
  const capturedEvidence = new Set(handoff?.retainedEvidencePaths);
  const capturedDisposable = new Set(handoff?.disposableGeneratedPaths);
  if (report.handoff && (report.handoff.status !== "ready" || !handoff ||
    report.handoff.headSha.toLowerCase() !== handoff.headSha.toLowerCase() ||
    report.handoff.retainedPaths.length !== handoff.retainedPaths.length ||
    report.handoff.retainedPaths.some(path => !capturedPaths.has(path)) ||
    (report.handoff.retainedEvidencePaths ?? []).length !== capturedEvidence.size ||
    report.handoff.retainedEvidencePaths?.some(path => !capturedEvidence.has(path)) ||
    (report.handoff.disposableGeneratedPaths ?? []).length !== capturedDisposable.size ||
    report.handoff.disposableGeneratedPaths?.some(path => !capturedDisposable.has(path))))
    throw new Error("Publication handoff must match the ready issue report.");
  let baseUpdate: NonNullable<ForgeWorker["pendingPublication"]>["baseUpdate"];
  if (input.baseUpdate !== undefined) {
    const update = object(input.baseUpdate);
    const expectedHeadSha = text(update.expectedHeadSha, "base update source head", 64);
    const baseBranch = text(update.baseBranch, "base update branch", 1024);
    const updatedHeadSha = update.headSha === undefined ? undefined : text(update.headSha, "base update head", 64);
    if (!/^[a-f0-9]{40,64}$/i.test(expectedHeadSha) ||
      updatedHeadSha !== undefined && (!/^[a-f0-9]{40,64}$/i.test(updatedHeadSha) || updatedHeadSha === expectedHeadSha) ||
      headSha !== undefined && headSha !== updatedHeadSha ||
      report.discussionReplies.length || report.resolvedDiscussionIds.length)
      throw new Error("Invalid base update publication checkpoint.");
    baseUpdate = { expectedHeadSha, baseBranch, ...(updatedHeadSha ? { headSha: updatedHeadSha } : {}) };
  }
  const previousHeadSha = input.previousHeadSha === undefined
    ? undefined
    : text(input.previousHeadSha, "previous request head", 64);
  if (previousHeadSha !== undefined && !/^[a-f0-9]{40,64}$/i.test(previousHeadSha))
    throw new Error("Invalid previous request head.");
  const confirmationStartedAt = input.confirmationStartedAt === undefined
    ? undefined
    : text(input.confirmationStartedAt, "publication confirmation timestamp", 24);
  if (confirmationStartedAt !== undefined && (!headSha ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(confirmationStartedAt) ||
      !Number.isFinite(Date.parse(confirmationStartedAt))))
    throw new Error("Publication confirmation requires a pushed head and a valid timestamp.");
  const nextConfirmationAt = input.nextConfirmationAt === undefined ? undefined : publicationTimestamp(input.nextConfirmationAt);
  const confirmationObservations = input.confirmationObservations === undefined ? undefined : parsePublicationObservations(input.confirmationObservations);
  if ((nextConfirmationAt || confirmationObservations) && !confirmationStartedAt ||
    nextConfirmationAt && (Date.parse(nextConfirmationAt) < Date.parse(confirmationStartedAt!) ||
      Date.parse(nextConfirmationAt) > Date.parse(confirmationStartedAt!) + FORGE_PUBLICATION_CONFIRMATION_WINDOW_MS))
    throw new Error("Publication observations and scheduling require a confirmation window.");
  if (input.confirmed !== undefined && (input.confirmed !== true || !headSha))
    throw new Error("Publication confirmation requires a published head.");
  const replyIds = new Set(report.discussionReplies.map(reply => reply.discussionId));
  const replied = input.repliedDiscussionIds;
  if (
    !Array.isArray(replied) ||
    replied.length > 100 ||
    replied.some(id => typeof id !== "string" || !replyIds.has(id)) ||
    new Set(replied).size !== replied.length
  )
    throw new Error("Published reply IDs must be unique and belong to the completion report.");
  const replyingTo = input.replyingToDiscussionId;
  if (
    replyingTo !== undefined &&
    (typeof replyingTo !== "string" || !replyIds.has(replyingTo) || replied.includes(replyingTo))
  )
    throw new Error("The in-flight reply must belong to the report and must not already be published.");
  if ((replied.length || replyingTo !== undefined) && headSha === undefined)
    throw new Error("Discussion reply progress requires a published head.");
  return {
    report,
    ...(handoff ? { handoff } : {}),
    ...(baseUpdate ? { baseUpdate } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(previousHeadSha !== undefined ? { previousHeadSha } : {}),
    ...(confirmationStartedAt !== undefined ? { confirmationStartedAt } : {}),
    ...(nextConfirmationAt !== undefined ? { nextConfirmationAt } : {}),
    ...(confirmationObservations !== undefined ? { confirmationObservations } : {}),
    ...(input.confirmed === true ? { confirmed: true as const } : {}),
    repliedDiscussionIds: [...replied] as string[],
    ...(replyingTo !== undefined ? { replyingToDiscussionId: replyingTo as string } : {}),
  };
}

function parseExecutionFailure(value: unknown, phase: "launch" | "cleanup"): ForgeExecutionFailure {
  const input = object(value);
  if (Object.keys(input).some(key => !["attemptId", "occurredAt", "causes", "truncated", "recovery", "precondition"].includes(key)) ||
      typeof input.truncated !== "boolean" || !Array.isArray(input.causes) || !input.causes.length || input.causes.length > MAX_FORGE_EXECUTION_FAILURE_CAUSES ||
      input.attemptId !== undefined && (typeof input.attemptId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.attemptId)) ||
      input.precondition !== undefined && !FORGE_EXECUTION_PRECONDITION_REASONS.includes(input.precondition as NonNullable<ForgeExecutionFailure["precondition"]>) ||
      input.recovery !== undefined && input.recovery !== "wait" && input.recovery !== "restore_evidence" && input.recovery !== "host_reboot" && input.recovery !== "repository_settings")
    throw new Error("Invalid saved execution failure.");
  const causes: ForgeExecutionFailure["causes"] = input.causes.map((raw, index) => {
    const cause = object(raw);
    if (Object.keys(cause).some(key => !["type", "code", "parent", "relation", "frames"].includes(key)) ||
        !FORGE_EXECUTION_ERROR_TYPES.includes(cause.type as ForgeExecutionFailure["causes"][number]["type"]) ||
        cause.code !== undefined && !FORGE_EXECUTION_ERROR_CODES.includes(cause.code as NonNullable<ForgeExecutionFailure["causes"][number]["code"]>) ||
        index === 0 && (cause.parent !== undefined || cause.relation !== undefined) ||
        index > 0 && (!Number.isSafeInteger(cause.parent) || Number(cause.parent) < 0 || Number(cause.parent) >= index || cause.relation !== "cause" && cause.relation !== "aggregate" && (phase !== "cleanup" || cause.relation !== "cleanup" || cause.parent !== 0)))
      throw new Error("Invalid saved execution failure cause.");
    if (cause.frames !== undefined) {
      if (!Array.isArray(cause.frames) || cause.frames.length > MAX_FORGE_EXECUTION_FAILURE_FRAMES)
        throw new Error("Invalid saved execution failure frames.");
      for (const rawFrame of cause.frames) {
        const frame = object(rawFrame);
        if (Object.keys(frame).some(key => !["path", "line", "column"].includes(key)) ||
            typeof frame.path !== "string" || frame.path.length > 512 || !/^(apps|packages)\/[a-zA-Z0-9_-]+\/(src|dist)\/[a-zA-Z0-9_./-]+\.[cm]?[jt]sx?$/.test(frame.path) || frame.path.split("/").some(part => !part || part === "." || part === "..") ||
            !Number.isSafeInteger(frame.line) || Number(frame.line) < 1 || Number(frame.line) > 9_999_999 ||
            !Number.isSafeInteger(frame.column) || Number(frame.column) < 1 || Number(frame.column) > 9_999_999)
          throw new Error("Invalid saved execution failure frame.");
      }
    }
    return structuredClone(cause) as unknown as ForgeExecutionFailure["causes"][number];
  });
  return { ...(input.attemptId ? { attemptId: String(input.attemptId) } : {}), occurredAt: isoTimestamp(input.occurredAt, "execution failure timestamp"), causes,
    truncated: input.truncated, ...(input.precondition ? { precondition: input.precondition as ForgeExecutionFailure["precondition"] } : {}), ...(input.recovery ? { recovery: input.recovery as ForgeExecutionFailure["recovery"] } : {}) };
}

export function parseWorkers(value: unknown): ForgeWorker[] {
  if (!Array.isArray(value) || value.length > 10_000)
    throw new Error("Invalid saved Forge worker list.");
  const ids = new Set<string>();
  return value.map((raw) => {
    const worker = object(raw);
    for (const key of [
      "id",
      "title",
      "baseBranch",
      "templateId",
      "startedAt",
      "updatedAt",
    ])
      text(worker[key], `worker ${key}`);
    if (
      !/^[a-f0-9-]{36}$/.test(String(worker.id)) ||
      ids.has(String(worker.id))
    )
      throw new Error("Invalid or duplicate worker identity.");
    ids.add(String(worker.id));
    if (
      !["issue", "review"].includes(String(worker.kind)) ||
      ![
        "draft",
        "starting",
        "running",
        "paused",
        "waiting_for_answer",
        "awaiting_publication",
        "awaiting_review",
        "awaiting_merge",
        "stopped",
        "completed",
        "failed",
        "cleanup_failed",
      ].includes(String(worker.status))
    )
      throw new Error("Invalid worker state.");
    if (
      !Number.isSafeInteger(worker.number) ||
      Number(worker.number) < 1 ||
      typeof worker.autoPost !== "boolean"
    )
      throw new Error("Invalid worker fields.");
    if (
      !Number.isFinite(Date.parse(String(worker.startedAt))) ||
      !Number.isFinite(Date.parse(String(worker.updatedAt)))
    )
      throw new Error("Invalid worker timestamps.");
    const repository = object(worker.repository);
    if (!["github", "gitlab"].includes(String(repository.provider)))
      throw new Error("Invalid saved repository provider.");
    text(repository.apiUrl, "repository URL", 4096);
    text(repository.projectPath, "repository path", 4096);
    for (const key of [
      "repositoryPath",
      "worktreePath",
      "branch",
      "tabId",
      "attemptId",
      "changeUrl",
      "headSha",
      "feedbackDigest",
      "error",
    ])
      if (worker[key] !== undefined) text(worker[key], key);
    if (worker.attemptId && !/^[a-f0-9-]{36}$/.test(String(worker.attemptId)))
      throw new Error("Invalid report identity.");
    if (
      worker.publicationState !== undefined &&
      !["creating", "uncertain", "created", "not_started", "rejected"].includes(
        String(worker.publicationState),
      )
    )
      throw new Error("Invalid publication state.");
    if (
      worker.changeNumber !== undefined &&
      (!Number.isSafeInteger(worker.changeNumber) ||
        Number(worker.changeNumber) < 1)
    )
      throw new Error("Invalid change request number.");
    if (worker.mergeAttempted !== undefined && (
      worker.mergeAttempted !== true || worker.kind !== "issue" || !worker.changeNumber ||
      typeof worker.headSha !== "string" || ![40, 64].includes(worker.headSha.length) || /[^a-f0-9]/i.test(worker.headSha)
    ))
      throw new Error("A saved merge attempt requires an issue worker with a published request and commit.");
    const parsed = structuredClone(worker) as unknown as ForgeWorker;
    if (worker.executionFailures !== undefined) {
      const failures = object(worker.executionFailures);
      if (!Object.values(failures).some(value => value !== undefined) || Object.keys(failures).some(key => !["launch", "cleanup"].includes(key)))
        throw new Error("Invalid saved execution failures.");
      parsed.executionFailures = {
        ...(failures.launch !== undefined ? { launch: parseExecutionFailure(failures.launch, "launch") } : {}),
        ...(failures.cleanup !== undefined ? { cleanup: parseExecutionFailure(failures.cleanup, "cleanup") } : {}),
      };
    }
    if (worker.humanWait !== undefined) {
      const wait = object(worker.humanWait);
      if (!Number.isSafeInteger(wait.remainingMs) || Number(wait.remainingMs) < 0 ||
          Object.keys(wait).some(key => !["since", "remainingMs"].includes(key)) ||
          worker.status !== "waiting_for_answer" || !worker.attemptId || !worker.completion || worker.pendingPublication !== undefined)
        throw new Error("A human wait requires its current attempt, remaining active-work budget and no publication.");
      parsed.humanWait = { since: isoTimestamp(wait.since, "human wait start"), remainingMs: Number(wait.remainingMs) };
    }
    if (worker.status === "waiting_for_answer" && worker.humanWait === undefined)
      throw new Error("A worker waiting for an answer must retain its active-work budget.");
    if (worker.humanContinuation !== undefined) {
      const continuation = object(worker.humanContinuation);
      const originAttemptId = nonblankText(continuation.originAttemptId, "human request origin attempt", 36);
      const deliveryAttemptId = continuation.deliveryAttemptId === undefined ? undefined : nonblankText(continuation.deliveryAttemptId, "human answer delivery attempt", 36);
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
      if (!Array.isArray(continuation.answers) || !continuation.answers.length || continuation.answers.length > 100)
        throw new Error("A human continuation must identify every accepted answer.");
      const answers = continuation.answers.map(value => {
        const answer = object(value);
        if (Object.keys(answer).some(key => !["requestId", "submissionId"].includes(key)))
          throw new Error("Invalid human continuation answer identity.");
        return { requestId: nonblankText(answer.requestId, "continued human request", 256),
          submissionId: nonblankText(answer.submissionId, "continued human answer", 256) };
      });
      if (new Set(answers.map(answer => answer.requestId)).size !== answers.length ||
          !answers.some(answer => answer.requestId === continuation.requestId && answer.submissionId === continuation.submissionId))
        throw new Error("The human continuation must include its primary answer exactly once.");
      if (!uuid.test(originAttemptId) || deliveryAttemptId !== undefined && !uuid.test(deliveryAttemptId) ||
          !["preparing", "launching", "delivered"].includes(String(continuation.state)) ||
          (continuation.state === "preparing") !== (deliveryAttemptId === undefined) ||
          Object.keys(continuation).some(key => !["requestId", "submissionId", "answers", "originAttemptId", "deliveryAttemptId", "state"].includes(key)))
        throw new Error("A human answer continuation must retain its exact origin and delivery attempts.");
      parsed.humanContinuation = {
        requestId: nonblankText(continuation.requestId, "human request identity", 256),
        submissionId: nonblankText(continuation.submissionId, "human answer submission", 256),
        answers,
        originAttemptId, ...(deliveryAttemptId ? { deliveryAttemptId } : {}),
        state: continuation.state as NonNullable<ForgeWorker["humanContinuation"]>["state"],
      };
    }
    if (worker.resourceCleanupNotificationDigest !== undefined &&
        (typeof worker.resourceCleanupNotificationDigest !== "string" || !/^[a-f0-9]{64}$/u.test(worker.resourceCleanupNotificationDigest)))
      throw new Error("Invalid disposable cleanup notification digest.");
    if (worker.placement !== undefined) {
      const placement = object(worker.placement);
      parsed.placement = { windowId: nonblankText(placement.windowId, "worker window", 128), paneId: nonblankText(placement.paneId, "worker pane", 128) };
    }
    if (worker.mergeRejectionPending !== undefined) {
      const rejection = object(worker.mergeRejectionPending);
      if (!worker.mergeAttempted) throw new Error("Merge rejection reconciliation requires the original attempted merge.");
      parsed.mergeRejectionPending = { observedAt: isoTimestamp(rejection.observedAt, "merge rejection observation"), reason: text(rejection.reason, "merge rejection reason") };
    }
    if (worker.pendingContinuation !== undefined) parsed.pendingContinuation = parseContinuation(worker.pendingContinuation);
    if (worker.cancelledContinuations !== undefined) {
      if (!Array.isArray(worker.cancelledContinuations) || worker.cancelledContinuations.length > MAX_FORGE_CANCELLED_CONTINUATIONS)
        throw new Error("Invalid cancelled continuation history.");
      parsed.cancelledContinuations = worker.cancelledContinuations.map(value => {
        const cancelled = object(value);
        const continuation = parseContinuation(cancelled.continuation);
        const ciRepair = cancelled.ciRepair === undefined ? undefined : parseCiRepair(cancelled.ciRepair, parsed);
        const attemptId = cancelled.attemptId === undefined ? undefined : nonblankText(cancelled.attemptId, "cancelled continuation attempt", 36);
        if (continuation.deliveryAttemptId || continuation.humanRequests || ciRepair?.phase === "launching" ||
            attemptId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(attemptId) ||
            Object.keys(cancelled).some(key => !["cancelledAt", "continuation", "ciRepair", "error", "attemptId"].includes(key)))
          throw new Error("Cancelled continuation history must preserve an undelivered request.");
        return {
          cancelledAt: isoTimestamp(cancelled.cancelledAt, "continuation cancellation"), continuation,
          ...(ciRepair ? { ciRepair } : {}), ...(attemptId ? { attemptId } : {}),
          ...(cancelled.error === undefined ? {} : { error: text(cancelled.error, "cancelled continuation error") }),
        };
      });
    }
    const continuationIds = [parsed.pendingContinuation, ...(parsed.cancelledContinuations ?? []).map(cancelled => cancelled.continuation)]
      .flatMap(continuation => continuation?.id ? [continuation.id.toLowerCase()] : []);
    if (new Set(continuationIds).size !== continuationIds.length)
      throw new Error("Saved continuation identities must be unique.");
    if (worker.recoveryContext !== undefined) {
      const recovery = object(worker.recoveryContext);
      const update = object(recovery.baseUpdate);
      if (worker.kind !== "issue" || recovery.operation !== "branch_update") throw new Error("Invalid local recovery operation.");
      parsed.recoveryContext = {
        operation: "branch_update", reason: nonblankText(recovery.reason, "local recovery reason", 100_000),
        baseUpdate: { expectedHeadSha: commitSha(update.expectedHeadSha, "recovery source"),
          baseBranch: nonblankText(update.baseBranch, "recovery base branch", 1024),
          ...(update.headSha === undefined ? {} : { headSha: commitSha(update.headSha, "recovery local head") }) },
      };
    }
    if (worker.mergeQueue !== undefined) {
      const queue = object(worker.mergeQueue);
      if (worker.kind !== "issue" || !worker.changeNumber ||
          !Number.isSafeInteger(queue.sequence) || Number(queue.sequence) < 1 ||
          !Number.isSafeInteger(queue.position) || Number(queue.position) < 0 || typeof queue.active !== "boolean" ||
          !["queued", "updating", "resolving", "reviewing", "waiting_ci", "merging", "blocked"].includes(String(queue.phase)) ||
          queue.outcome !== undefined && !["uncertain", "merged"].includes(String(queue.outcome)) || queue.active && queue.phase === "blocked")
        throw new Error("Invalid saved merge queue entry.");
      parsed.mergeQueue = {
        sequence: Number(queue.sequence), enteredAt: isoTimestamp(queue.enteredAt, "queue admission"),
        phase: queue.phase as NonNullable<ForgeWorker["mergeQueue"]>["phase"], active: queue.active,
        position: Number(queue.position),
        ...(queue.activeWorkerId === undefined ? {} : { activeWorkerId: nonblankText(queue.activeWorkerId, "active merge worker", 36) }),
        ...(queue.reason === undefined ? {} : { reason: text(queue.reason, "merge queue reason") }),
        ...(queue.outcome === undefined ? {} : { outcome: queue.outcome as "uncertain" | "merged" }),
      };
      if (queue.candidate !== undefined) {
        const candidate = object(queue.candidate);
        if (candidate.prepared !== undefined && candidate.prepared !== true) throw new Error("Invalid prepared merge candidate.");
        parsed.mergeQueue.candidate = {
          ...(candidate.prepared ? { prepared: true } : {}),
          headSha: commitSha(candidate.headSha, "merge candidate head"), targetHeadSha: commitSha(candidate.targetHeadSha, "merge candidate target"),
          ...(candidate.reviewId === undefined ? {} : { reviewId: nonblankText(candidate.reviewId, "merge candidate review", 36) }),
          ...(candidate.checksUrl === undefined ? {} : { checksUrl: text(candidate.checksUrl, "merge candidate checks", 4096) }),
        };
      }
    }
    if (worker.batch !== undefined) {
      if (worker.kind !== "issue") throw new Error("Only issue workers can own a batch.");
      parsed.batch = parseBatch(worker.batch, parsed.id);
      nonblankText(worker.title, "batch name", 200);
      if (parsed.batch.issues[0].number !== worker.number)
        throw new Error("Batch primary issue must match its first member.");
    }
    if (worker.status === "draft" && (!parsed.batch || [
      "repositoryPath", "worktreePath", "branch", "tabId", "attemptId", "completion", "retainedWorkspace",
      "publicationState", "publicationFailure", "publicationRecovery", "completedRewrite", "pendingPublication", "changeNumber", "changeUrl", "headSha", "mergeAttempted",
      "mergeConflict", "ciRepair", "ciRecovery", "ciAdmission", "ciAdmissionRecovery", "rebaseRecovery", "issueWorkerId", "providerRetryAt", "resourceCleanupNotificationDigest", "executionSettings", "modelCapacityRecovery", "providerIncident", "providerIncidentResolvedByTurnId", "humanWait", "humanContinuation",
    ].some(key => worker[key] !== undefined) || parsed.batch.results !== undefined || parsed.batch.recovery !== undefined))
      throw new Error("A draft batch cannot own execution or publication state.");
    if (worker.completion !== undefined) {
      const completion = object(worker.completion);
      const attemptId = nonblankText(completion.attemptId, "completion attempt", 36);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(attemptId) ||
        worker.attemptId !== undefined && worker.attemptId !== attemptId)
        throw new Error("Completion evidence must match the worker attempt.");
      const deadlineAt = isoTimestamp(completion.deadlineAt, "completion deadline");
      const turn = completion.turn;
      if (turn !== undefined && (!isForgeTurnCompletion(turn) || turn.workerId !== worker.id || turn.attemptId !== attemptId))
        throw new Error("Native turn completion must match the worker and attempt.");
      const report = completion.report === undefined ? undefined : parseWorkerReport(completion.report);
      const reportError = completion.reportError === undefined ? undefined : nonblankText(completion.reportError, "completion report error", 100_000);
      const readyAt = completion.readyAt === undefined ? undefined : isoTimestamp(completion.readyAt, "completion handoff timestamp");
      const continuationRequired = completion.continuationRequired === undefined ? undefined : nonblankText(completion.continuationRequired, "required worker continuation", MAX_FORGE_WORKFLOW_TEXT_LENGTH);
      if (continuationRequired && (!report || !isForgeTurnCompletion(turn) || turn.status !== "completed" || worker.pendingPublication !== undefined))
        throw new Error("Required continuation needs a successful worker completion without pending publication.");
      if (report && reportError || readyAt && (!report || !isForgeTurnCompletion(turn) || turn.status !== "completed" || Date.parse(readyAt) >= Date.parse(deadlineAt)))
        throw new Error("A completion handoff requires a valid report and successful native turn before its deadline.");
      if (report && (report.kind !== worker.kind || worker.attemptId !== undefined && report.kind === "review" && report.headSha !== worker.headSha))
        throw new Error("Saved completion report must match the worker revision.");
      parsed.completion = { attemptId, deadlineAt, ...(readyAt ? { readyAt } : {}), ...(turn === undefined ? {} : { turn: {
        ...turn as NonNullable<NonNullable<ForgeWorker["completion"]>["turn"]>,
        ...(isForgeTurnCompletion(turn) && turn.providerIncident ? { providerIncident: parseCodexNativeError(turn.providerIncident) } : {})
      } }), ...(report ? { report } : {}), ...(reportError ? { reportError } : {}), ...(continuationRequired ? { continuationRequired } : {}) };
      if (completion.reviewScope !== undefined) {
        const scope = parseReviewScope(completion.reviewScope);
        if (worker.kind !== "review" || worker.attemptId !== undefined && scope.current.headSha !== worker.headSha ||
            report?.kind === "review" && scope.current.headSha !== report.headSha)
          throw new Error("Saved review scope must match the review attempt and report.");
        parsed.completion.reviewScope = scope;
      }
      if (continuationRequired && worker.kind === "review" && (!parsed.completion.reviewScope || report?.kind !== "review" ||
          report.headSha !== worker.headSha || parsed.completion.reviewScope.current.headSha !== worker.headSha))
        throw new Error("Required reviewer continuation needs a report and comparison matching the pinned review revision.");
    }
    if (worker.retainedWorkspace !== undefined) {
      const retained = object(worker.retainedWorkspace);
      const worktreePath = nonblankText(retained.worktreePath, "retained checkout path", 4096);
      if (worktreePath.includes("\0") || worker.worktreePath !== undefined && worker.worktreePath !== worktreePath)
        throw new Error("Retained checkout must match the worker checkout.");
      parsed.retainedWorkspace = { worktreePath, retainedPaths: retainedPaths(retained.retainedPaths),
        ...(retained.reason === undefined ? {} : { reason: nonblankText(retained.reason, "retention reason", 4096) }) };
    }
    if (worker.mergeConflict !== undefined) {
      const conflict = object(worker.mergeConflict);
      const headSha = commitSha(conflict.headSha, "conflict head");
      const targetHeadSha = commitSha(conflict.targetHeadSha, "conflict target head");
      if (parsed.kind !== "issue" || !parsed.changeNumber || parsed.headSha !== headSha)
        throw new Error("A merge conflict requires the matching published issue revision.");
      parsed.mergeConflict = { headSha, targetHeadSha };
    }
    if (worker.providerRetryAt !== undefined)
      parsed.providerRetryAt = isoTimestamp(worker.providerRetryAt, "provider retry deadline");
    if (worker.executionSettings !== undefined) {
      const settings = object(worker.executionSettings);
      if (!CODEX_REASONING_EFFORTS.includes(settings.reasoningEffort as never) ||
          settings.claudeLaunchMode !== undefined && !CLAUDE_LAUNCH_MODES.includes(settings.claudeLaunchMode as never))
        throw new Error("Invalid saved worker model settings.");
      parsed.executionSettings = {
        model: nonblankText(settings.model, "worker model", 256),
        reasoningEffort: settings.reasoningEffort as NonNullable<ForgeWorker["executionSettings"]>["reasoningEffort"],
        ...(settings.accountId === undefined ? {} : { accountId: nonblankText(settings.accountId, "worker account", 256) }),
        ...(settings.claudeLaunchMode === undefined ? {} : { claudeLaunchMode: settings.claudeLaunchMode as NonNullable<ForgeWorker["executionSettings"]>["claudeLaunchMode"] }),
      };
    }
    if (worker.providerIncident !== undefined) {
      if (!isCodexNativeError(worker.providerIncident) || worker.providerIncident.workerId !== parsed.id ||
          !["policy", "access", "unclassified"].includes(worker.providerIncident.classification ?? ""))
        throw new Error("Invalid saved provider incident.");
      parsed.providerIncident = parseCodexNativeError(worker.providerIncident);
    }
    if (worker.providerIncidentResolvedByTurnId !== undefined) {
      if (!parsed.providerIncident || typeof worker.providerIncidentResolvedByTurnId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,128}$/u.test(worker.providerIncidentResolvedByTurnId))
        throw new Error("Invalid saved provider incident completion.");
      parsed.providerIncidentResolvedByTurnId = worker.providerIncidentResolvedByTurnId;
    }
    if (worker.modelCapacityRecovery !== undefined) {
      const recovery = object(worker.modelCapacityRecovery);
      const retries = recovery.retries;
      if (!Number.isSafeInteger(retries) || Number(retries) < 0 || Number(retries) > MAX_FORGE_MODEL_CAPACITY_RETRIES || !parsed.executionSettings)
        throw new Error("Invalid saved model-capacity recovery count or settings.");
      const failedAttemptId = nonblankText(recovery.failedAttemptId, "capacity attempt", 36);
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(failedAttemptId)) throw new Error("Invalid capacity attempt identity.");
      const threadId = nonblankText(recovery.threadId, "capacity conversation", 256);
      const turnId = nonblankText(recovery.turnId, "capacity turn", 256);
      const executionId = recovery.executionId === undefined ? undefined : nonblankText(recovery.executionId, "capacity execution", 256);
      const retryAt = recovery.retryAt === undefined ? undefined : isoTimestamp(recovery.retryAt, "capacity retry deadline");
      const turn = parsed.completion?.turn;
      if (retryAt && (!["paused", "starting"].includes(parsed.status) || Number(retries) >= MAX_FORGE_MODEL_CAPACITY_RETRIES ||
          !executionId || parsed.attemptId !== failedAttemptId || !turn || turn.status !== "failed" || turn.threadId !== threadId || turn.turnId !== turnId || turn.executionId !== executionId ||
          !["serverOverloaded", "server_overloaded"].includes(turn.nativeError?.code ?? "") || parsed.completion?.reportError ||
          parsed.pendingPublication || parsed.mergeAttempted || !parsed.worktreePath || !parsed.placement))
        throw new Error("Automatic capacity recovery requires its paused, owned, terminal native failure.");
      parsed.modelCapacityRecovery = { retries: Number(retries), failedAttemptId, threadId, turnId,
        ...(executionId ? { executionId } : {}), ...(retryAt ? { retryAt } : {}) };
    }
    if (worker.kind !== "review" && (worker.draft !== undefined || worker.reviewHistory !== undefined || worker.reviewBaseline !== undefined))
      throw new Error("Only review workers can have review drafts or history.");
    if (worker.draft !== undefined) parsed.draft = parseHistoricalReviewDraft(worker);
    if (worker.reviewHistory !== undefined) {
      if (!Array.isArray(worker.reviewHistory) || worker.reviewHistory.length > MAX_FORGE_REVIEW_HISTORY)
        throw new Error(`Review history must contain at most ${MAX_FORGE_REVIEW_HISTORY} drafts.`);
      parsed.reviewHistory = worker.reviewHistory.map(parseSavedReview);
      const reviewIds = [...parsed.reviewHistory, ...(parsed.draft ? [parsed.draft] : [])].map(draft => draft.id.toLowerCase());
      if (new Set(reviewIds).size !== reviewIds.length)
        throw new Error("Duplicate saved review identity.");
    }
    if (worker.reviewBaseline !== undefined) {
      const baseline = object(worker.reviewBaseline);
      const revision = parseReviewRevision(baseline.revision);
      const reviewId = nonblankText(baseline.reviewId, "completed review identity", 36);
      const latest = parsed.draft ?? parsed.reviewHistory?.at(-1);
      if (!latest || latest.id !== reviewId || latest.headSha !== revision.headSha)
        throw new Error("The review baseline must identify the most recent completed review.");
      parsed.reviewBaseline = { reviewId, revision };
    }
    if (worker.autoReview !== undefined) {
      if (worker.kind !== "issue") throw new Error("Only issue workers can have an automatic review loop.");
      parsed.autoReview = parseAutoReview(worker.autoReview, parsed.id);
    }
    if (worker.issueWorkerId !== undefined) {
      if (worker.kind !== "review") throw new Error("Only review workers can link to an issue worker.");
      parsed.issueWorkerId = workerLink(worker.issueWorkerId, parsed.id);
    }
    if (worker.pendingPublication !== undefined) {
      if (worker.kind !== "issue")
        throw new Error("Only issue workers can have pending publication.");
      parsed.pendingPublication = parsePendingPublication(worker.pendingPublication);
      if (parsed.batch) {
        const results = parsed.pendingPublication.report.issueResults;
        if (!results) throw new Error("Batch publication requires every member's results.");
        requireBatchCoverage(parsed.batch.issues, results);
        if (results.some(result => result.status !== "completed"))
          throw new Error("Incomplete batch issues cannot be published.");
      }
      const update = parsed.pendingPublication.baseUpdate;
      if (update && (!parsed.changeNumber || update.baseBranch !== parsed.baseBranch ||
        parsed.headSha !== update.expectedHeadSha && parsed.headSha !== update.headSha))
        throw new Error("Base update checkpoint must match the worker's published request and base branch.");
    }
    if (worker.publicationFailure !== undefined) parsed.publicationFailure = parsePublicationFailure(worker.publicationFailure, parsed);
    if (worker.publicationRecovery !== undefined) parsed.publicationRecovery = parsePublicationRecovery(worker.publicationRecovery, parsed);
    if (worker.rebaseRecovery !== undefined)
      parsed.rebaseRecovery = parseRebaseRecovery(worker.rebaseRecovery, parsed);
    if (worker.ciRepair !== undefined)
      parsed.ciRepair = parseCiRepair(worker.ciRepair, parsed);
    if (worker.ciRecovery !== undefined)
      parsed.ciRecovery = parseCiRecovery(worker.ciRecovery, parsed);
    if (worker.ciAdmission !== undefined) parsed.ciAdmission = parseCiAdmission(worker.ciAdmission);
    if (worker.ciAdmissionRecovery !== undefined) parsed.ciAdmissionRecovery = parseCiAdmissionRecovery(worker.ciAdmissionRecovery, parsed);
    if (worker.completedRewrite !== undefined)
      parsed.completedRewrite = parseCompletedRewrite(worker.completedRewrite, parsed);
    if (parsed.providerRetryAt && (
      parsed.kind !== "issue" || parsed.status !== "paused" || !parsed.autoReview?.enabled ||
      parsed.mergeAttempted || ["creating", "uncertain"].includes(parsed.publicationState ?? "") ||
      parsed.pendingPublication?.headSha || parsed.pendingPublication?.replyingToDiscussionId
    ))
      throw new Error("A provider retry deadline requires a paused automatic issue loop without an uncertain publication or merge.");
    if (parsed.status === "awaiting_publication" && (
      parsed.kind !== "issue" || !parsed.changeNumber || !parsed.repositoryPath ||
      !parsed.worktreePath || !parsed.branch || !parsed.pendingPublication?.headSha ||
      !parsed.pendingPublication.confirmationStartedAt ||
      parsed.pendingPublication.confirmed ||
      parsed.pendingPublication.replyingToDiscussionId || parsed.pendingPublication.repliedDiscussionIds.length
    ))
      throw new Error("Automatic publication confirmation requires an owned issue checkout and a pushed checkpoint without discussion mutations.");
    if (parsed.status === "awaiting_merge" && (
      parsed.kind !== "issue" || !parsed.autoReview?.enabled || parsed.autoReview.phase !== "merging" ||
      !parsed.changeNumber || !parsed.headSha || !/^[a-f0-9]{40,64}$/i.test(parsed.headSha) ||
      !parsed.repositoryPath?.trim() || !parsed.worktreePath?.trim() || !parsed.branch?.trim()
    ))
      throw new Error("Automatic merge requires an enabled merging issue loop with a published request and an owned checkout.");
    return parsed;
  });
}

function requirePublicationRepository(value: unknown, worker: ForgeWorker): void {
  const repository = object(value);
  if (repository.provider !== worker.repository.provider || repository.apiUrl !== worker.repository.apiUrl || repository.projectPath !== worker.repository.projectPath)
    throw new Error("Publication recovery evidence must belong to the worker repository.");
}

export function completedRewriteHandoffDigest(worker: ForgeWorker): string {
  const handoff = worker.pendingPublication?.handoff;
  return createHash("sha256").update(JSON.stringify({
    attemptId: worker.completion?.attemptId,
    report: worker.completion?.report && parseWorkerReport(worker.completion.report),
    handoff: handoff && { headSha: handoff.headSha, retainedPaths: handoff.retainedPaths,
      ...(handoff.retainedEvidencePaths === undefined ? {} : { retainedEvidencePaths: handoff.retainedEvidencePaths }) },
  })).digest("hex");
}

function parseCompletedRewrite(value: unknown, worker: ForgeWorker): NonNullable<ForgeWorker["completedRewrite"]> {
  const input = object(value);
  requirePublicationRepository(input.repository, worker);
  const phase = input.phase;
  const branch = nonblankText(input.branch, "completed rewrite branch", 1024);
  const attemptId = nonblankText(input.attemptId, "completed rewrite attempt", 36);
  const previousHeadSha = commitSha(input.previousHeadSha, "completed rewrite original head");
  const headSha = commitSha(input.headSha, "completed rewrite handoff head");
  const handoffDigest = nonblankText(input.handoffDigest, "completed rewrite handoff digest", 64);
  if (worker.kind !== "issue" || !Number.isSafeInteger(input.changeNumber) || Number(input.changeNumber) < 1 ||
      input.changeNumber !== worker.changeNumber || !["blocked", "publishing", "reviewing", "retired"].includes(String(phase)) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(attemptId) || !/^[a-f0-9]{64}$/.test(handoffDigest) || headSha === previousHeadSha)
    throw new Error("Invalid completed rewrite recovery identity.");
  if (phase === "retired") {
    const attached = worker.worktreePath !== undefined || worker.branch !== undefined;
    if (!["completed", "cleanup_failed"].includes(worker.status) || worker.pendingPublication ||
        attached && (!worker.repositoryPath || worker.branch !== branch ||
          !worker.worktreePath || worker.worktreePath !== worker.retainedWorkspace?.worktreePath))
      throw new Error("A retired completed rewrite can only retain historical evidence or its matching workspace for terminal cleanup.");
  } else if (phase !== "reviewing") {
    const publication = worker.pendingPublication;
    const completion = worker.completion;
    const digest = completedRewriteHandoffDigest(worker);
    if (!worker.repositoryPath || !worker.worktreePath || worker.branch !== branch ||
        !completion?.readyAt || completion.turn?.status !== "completed" || completion.report?.kind !== "issue" ||
        completion.reportError || completion.continuationRequired || completion.attemptId !== attemptId ||
        publication?.handoff?.headSha !== headSha || publication.previousHeadSha !== previousHeadSha ||
        !publication.headSha && JSON.stringify(parseWorkerReport(publication.report)) !== JSON.stringify(parseWorkerReport(completion.report)) ||
        publication.headSha && publication.headSha !== headSha || publication.baseUpdate || digest !== handoffDigest ||
        worker.rebaseRecovery && worker.rebaseRecovery.phase !== "reviewing" ||
        worker.ciRepair && ["launching", "repairing", "publishing"].includes(worker.ciRepair.phase))
      throw new Error("Completed rewrite recovery must match the owned checkout and exact saved completion handoff.");
  }
  return { repository: { ...worker.repository }, branch, changeNumber: Number(input.changeNumber), attemptId,
    previousHeadSha, headSha, handoffDigest, phase: phase as NonNullable<ForgeWorker["completedRewrite"]>["phase"] };
}

function parsePublicationFailure(value: unknown, worker: ForgeWorker): NonNullable<ForgeWorker["publicationFailure"]> {
  const failure = object(value);
  requirePublicationRepository(failure.repository, worker);
  if (worker.kind !== "issue" || !["request", "authentication"].includes(String(failure.operation)) ||
      !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "OTHER"].includes(String(failure.method)) ||
      !["prepare", "fetch", "response"].includes(String(failure.phase)) ||
      !["timeout", "cancelled", "connection", "unreadable_response", "tls", "redirect", "invalid_request", "rate_limited", "service_unavailable", "rejected", "unknown"].includes(String(failure.failure)) ||
      !["not_started", "unknown", "rejected"].includes(String(failure.dispatch)) ||
      !Array.isArray(failure.causeCodes) || failure.causeCodes.length > 32 ||
      failure.causeCodes.some(code => typeof code !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) ||
      !Number.isSafeInteger(failure.elapsedMs) || Number(failure.elapsedMs) < 0 ||
      failure.httpStatus !== undefined && (!Number.isInteger(failure.httpStatus) || Number(failure.httpStatus) < 100 || Number(failure.httpStatus) > 599))
    throw new Error("Invalid publication failure diagnostic.");
  const diagnosticPath = nonblankText(failure.path, "publication operation path", 256);
  if (!/^\/[A-Za-z0-9_{}/<>-]+$/.test(diagnosticPath)) throw new Error("Invalid publication diagnostic path.");
  return {
    repository: { ...worker.repository }, occurredAt: isoTimestamp(failure.occurredAt, "publication failure time"),
    operation: failure.operation as "request" | "authentication", method: String(failure.method), path: diagnosticPath,
    phase: failure.phase as "prepare" | "fetch" | "response", failure: failure.failure as NonNullable<ForgeWorker["publicationFailure"]>["failure"],
    dispatch: failure.dispatch as "not_started" | "unknown" | "rejected", causeCodes: [...failure.causeCodes] as string[], elapsedMs: Number(failure.elapsedMs),
    ...(failure.httpStatus === undefined ? {} : { httpStatus: Number(failure.httpStatus) }),
  };
}

function parsePublicationRecovery(value: unknown, worker: ForgeWorker): NonNullable<ForgeWorker["publicationRecovery"]> {
  const recovery = object(value);
  requirePublicationRepository(recovery.repository, worker);
  const id = nonblankText(recovery.id, "publication recovery ID", 36);
  const digest = nonblankText(recovery.handoffDigest, "publication handoff digest", 64);
  if (worker.kind !== "issue" || !/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(digest) ||
      !["absent", "dispatching", "uncertain", "adopted"].includes(String(recovery.phase)))
    throw new Error("Invalid publication recovery checkpoint.");
  const result: NonNullable<ForgeWorker["publicationRecovery"]> = {
    id, repository: { ...worker.repository }, headBranch: nonblankText(recovery.headBranch, "recovery head branch", 1024),
    baseBranch: nonblankText(recovery.baseBranch, "recovery base branch", 1024), headSha: commitSha(recovery.headSha, "recovery pushed commit"),
    handoffDigest: digest, checkedAt: isoTimestamp(recovery.checkedAt, "publication check time"),
    phase: recovery.phase as NonNullable<ForgeWorker["publicationRecovery"]>["phase"],
    ...(recovery.dispatchedAt === undefined ? {} : { dispatchedAt: isoTimestamp(recovery.dispatchedAt, "publication dispatch time") }),
  };
  if (["dispatching", "uncertain"].includes(String(recovery.phase)) && !result.dispatchedAt)
    throw new Error("A consumed publication recovery requires its dispatch time.");
  return result;
}
