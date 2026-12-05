import { isSettledCiAdmissionRecovery, type ForgeCiAdmissionRecovery } from "./forgeCiAdmissionRecovery.js";
import { isCodexNativeError, type CodexNativeError } from "./codexNativeWork.js";
import type { ForgeCiAdmission, ForgeRepository, ForgeReviewComment, ForgeReviewPublication, ForgeReviewSubmission } from "./forge.js";

export const FORGE_PLUGIN_ID = "forge";
// Plugin metadata key on a tab that runs a Forge worker; holds { workerId }.
export const FORGE_WORKER_METADATA_KEY = "forge-workers";
export const MAX_FORGE_REVIEW_HISTORY = 1000;
export const MAX_FORGE_CONTINUATION_MESSAGE_LENGTH = 20_000;
export const MAX_FORGE_CANCELLED_CONTINUATIONS = 1000;
export const MAX_FORGE_BATCH_ISSUES = 50;
export const MAX_FORGE_CI_REPAIR_ATTEMPTS = 2;
export const MAX_FORGE_CI_RECOVERY_ATTEMPTS = 2;
export const MAX_FORGE_CI_DIAGNOSTIC_JOBS = 32;
export const MAX_FORGE_CI_JOB_LOG_LENGTH = 32_000;
export const MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH = 1_024_000;
export const MAX_FORGE_EXECUTION_FAILURE_CAUSES = 8;
export const MAX_FORGE_EXECUTION_FAILURE_FRAMES = 4;
export const FORGE_EXECUTION_ERROR_TYPES = [
  "Error", "AggregateError", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError",
  "AbortError", "TimeoutError", "PluginSessionNotStartedError", "PluginSessionOwnershipError", "AppServerOwnershipError", "ForgeExecutionOwnershipError", "PluginSessionLaunchCleanupError", "PluginSessionPreconditionError", "ForgeDiagnosticPersistenceError", "unknown",
] as const;
export const FORGE_EXECUTION_ERROR_CODES = [
  "EACCES", "EADDRINUSE", "ECONNREFUSED", "ECONNRESET", "EEXIST", "EIO", "EISDIR", "EMFILE", "ENOENT",
  "ENOSPC", "ENOTDIR", "ENOTEMPTY", "ENOTFOUND", "EPERM", "EPIPE", "ETIMEDOUT", "ABORT_ERR",
  "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE", "ERR_STREAM_DESTROYED",
] as const;
export const FORGE_EXECUTION_PRECONDITION_REASONS = ["claude_bypass_consent", "claude_bypass_disabled", "personality_template_missing"] as const;
export type ForgeExecutionPreconditionReason = typeof FORGE_EXECUTION_PRECONDITION_REASONS[number];
export interface ForgeExecutionFailure {
  attemptId?: string;
  occurredAt: string;
  causes: Array<{
    type: typeof FORGE_EXECUTION_ERROR_TYPES[number];
    code?: typeof FORGE_EXECUTION_ERROR_CODES[number];
    parent?: number;
    relation?: "cause" | "aggregate" | "cleanup";
    frames?: Array<{ path: string; line: number; column: number }>;
  }>;
  truncated: boolean;
  recovery?: "wait" | "restore_evidence" | "host_reboot" | "repository_settings";
  precondition?: ForgeExecutionPreconditionReason;
}
export interface ForgeCiDiagnostic {
  repository: ForgeRepository;
  changeNumber: number;
  sourceHeadSha: string;
  targetHeadSha: string;
  testedSha?: string;
  failureKey: string;
  state: "actionable" | "blocked" | "pending" | "obsolete";
  // Set only after the collector revalidates checkout, dependency and run identities.
  manualRepairEligible?: true;
  reason?: string;
  jobs: Array<{
    runId: string;
    runAttempt: number;
    jobId: string;
    name: string;
    url: string;
    conclusion: string;
    testedSha?: string;
    classification: "code" | "infrastructure" | "credentials" | "policy" | "unknown";
    retryableFailure?: "artifact_transport";
    failedStep?: { name: string; number: number };
    log?: string;
    requiredGate?: { jobId: string; name: string; url: string; log: string };
  }>;
}
export function hasManualCiRepairEvidence(diagnostic: ForgeCiDiagnostic): boolean {
  if (diagnostic.state !== "blocked" || diagnostic.manualRepairEligible !== true ||
      !diagnostic.jobs.some(job => job.classification === "unknown")) return false;
  const commonTestedSha = diagnostic.testedSha?.toLowerCase();
  const testedByRun = new Map<string, string>();
  return diagnostic.jobs.every(job => {
    const testedSha = job.testedSha?.toLowerCase();
    const run = JSON.stringify([job.runId, job.runAttempt]);
    const previous = testedByRun.get(run);
    if (!testedSha || commonTestedSha !== undefined && testedSha !== commonTestedSha ||
        previous !== undefined && testedSha !== previous ||
        !["code", "unknown"].includes(job.classification) || !["failure", "failed", "timed_out"].includes(job.conclusion) ||
        !job.failedStep || !job.log?.trim() || job.log.length > MAX_FORGE_CI_JOB_LOG_LENGTH) return false;
    testedByRun.set(run, testedSha);
    return true;
  });
}
export interface ForgeCiRecovery {
  actions: Array<{
    runId: string;
    runAttempt: number;
    phase: "requesting" | "waiting" | "observed";
    requestedAt: string;
    observedAttempt?: number;
    diagnostic: ForgeCiDiagnostic;
    reason?: string;
  }>;
}
export interface ForgeCiRepair {
  phase: "diagnosing" | "ready" | "launching" | "repairing" | "publishing" | "reviewing" | "blocked";
  attempts: number;
  attemptedHeads: string[];
  diagnostic?: ForgeCiDiagnostic;
  diagnosticStatus?: "current" | "stale" | "unavailable";
  diagnosticReason?: string;
  manual?: true;
  attemptId?: string;
  repairedHeadSha?: string;
  reason?: string;
}
export const MAX_FORGE_REVIEW_REPORT_BODY_LENGTH = 100_000;
// Drafts also contain Forge's scope summary, including up to four 64-character SHAs.
export const MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH = MAX_FORGE_REVIEW_REPORT_BODY_LENGTH + 512;
export type ForgeWorkerStatus =
  | "draft"
  | "starting"
  | "running"
  | "paused"
  | "waiting_for_answer"
  | "awaiting_publication"
  | "awaiting_review"
  | "awaiting_merge"
  | "stopped"
  | "completed"
  | "failed"
  | "cleanup_failed";
export interface ForgeIssueCompletionReport {
  kind: "issue";
  title: string;
  body: string;
  resolvedDiscussionIds: string[];
  discussionReplies: Array<{ discussionId: string; body: string }>;
  issueResults?: ForgeBatchIssueResult[];
  handoff?: ForgeIssueHandoff;
  rebase?: {
    outcome: "resolved" | "blocked";
    validation: "passed" | "failed";
    details: string;
  };
}
export interface ForgeBatchIssueResult {
  number: number;
  status: "completed" | "blocked" | "unfinished";
  changes: string;
  validation: string;
  blocker?: string;
  blockerKind?: "decision" | "implementation" | "capability" | "execution";
  implementation?: { commits: string[]; dependsOn: number[] };
}
export interface ForgeIssueBatch {
  issues: Array<{ number: number; title: string; url: string; state: "open" | "closed" }>;
  results?: ForgeBatchIssueResult[];
  recovery?: {
    id: string;
    role: "retained" | "subset";
    peerWorkerId: string;
    sourceAttemptId: string;
    sourceHeadSha: string;
    selectedHeadSha: string;
    validatedHeadSha?: string;
    originalIssues: ForgeIssueBatch["issues"];
    originalResults: ForgeBatchIssueResult[];
  };
}
export interface ForgeIssueHandoff {
  headSha: string;
  status: "ready" | "needs_work";
  retainedPaths: string[];
  retainedEvidencePaths?: string[];
  disposableGeneratedPaths?: string[];
  details: string;
}
export interface ForgePublicationHandoff {
  headSha: string;
  retainedPaths: string[];
  retainedEvidencePaths?: string[];
  disposableGeneratedPaths?: string[];
}
export interface ForgeRetainedWorkspace {
  worktreePath: string;
  retainedPaths: string[];
  reason?: string;
}
export interface ForgeWorkerHistory {
  tabId: string;
  capturedAt: string;
  screen: { data: string; cols: number; rows: number };
}
export interface ForgeTurnCompletion {
  workerId: string;
  attemptId: string;
  threadId: string;
  turnId: string;
  status: "running" | "completed" | "interrupted" | "failed";
  error?: string;
  executionId?: string;
  nativeError?: { code: string };
  providerIncident?: CodexNativeError;
}
export const MAX_FORGE_MODEL_CAPACITY_RETRIES = 5;
export interface ForgeExecutionSettings {
  model: string;
  reasoningEffort: import("./index.js").CodexReasoningEffort;
  accountId?: string;
  claudeLaunchMode?: import("./claudeLaunchPolicy.js").ClaudeLaunchMode;
}
export interface ForgeWorkerCompletion {
  attemptId: string;
  deadlineAt: string;
  reviewScope?: ForgeReviewScope;
  readyAt?: string;
  turn?: ForgeTurnCompletion;
  report?: ForgeIssueCompletionReport | (ForgeReviewSubmission & { kind: "review" });
  reportError?: string;
  continuationRequired?: string;
}
export function isForgeTurnCompletion(value: unknown): value is ForgeTurnCompletion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const turn = value as Record<string, unknown>;
  return ["workerId", "attemptId", "threadId", "turnId"].every(key =>
    typeof turn[key] === "string" && turn[key].trim().length > 0 && turn[key].length <= 256) &&
    typeof turn.status === "string" && ["running", "completed", "interrupted", "failed"].includes(turn.status) &&
    (turn.error === undefined || typeof turn.error === "string" && turn.error.length <= 100_000) &&
    (turn.executionId === undefined || typeof turn.executionId === "string" && turn.executionId.trim().length > 0 && turn.executionId.length <= 256) &&
    (turn.nativeError === undefined || isForgeNativeError(turn.nativeError)) &&
    (turn.providerIncident === undefined || isCodexNativeError(turn.providerIncident) &&
      ["workerId", "attemptId", "executionId", "threadId", "turnId"].every(key =>
        (turn.providerIncident as Record<string, unknown>)[key] === turn[key]) &&
      (turn.nativeError === undefined || (turn.nativeError as { code: string }).code === turn.providerIncident.code) &&
      (turn.status !== "completed" || turn.providerIncident.kind !== "terminal"));
}
function isForgeNativeError(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const error = value as Record<string, unknown>;
  return typeof error.code === "string" && error.code.trim().length > 0 && error.code.length <= 256;
}
export const FORGE_PUBLICATION_CONFIRMATION_WINDOW_MS = 30 * 60_000;

export interface ForgePublicationObservation {
  observedAt: string;
  source: "status" | "change" | "confirmation";
  heads: { source: string; headSha: string }[];
  reason: "snapshot" | "mixed_heads" | "waiting" | "deferred" | "confirmed" | "exhausted" | "provider_error" | "rejected";
}

export interface ForgePublicationFailure {
  repository: ForgeRepository;
  occurredAt: string;
  operation: "request" | "authentication";
  method: string;
  path: string;
  phase: "prepare" | "fetch" | "response";
  failure: "timeout" | "cancelled" | "connection" | "unreadable_response" | "tls" | "redirect" | "invalid_request" | "rate_limited" | "service_unavailable" | "rejected" | "unknown";
  causeCodes: string[];
  dispatch: "not_started" | "unknown" | "rejected";
  httpStatus?: number;
  elapsedMs: number;
}

export interface ForgePublicationRecovery {
  id: string;
  repository: ForgeRepository;
  headBranch: string;
  baseBranch: string;
  headSha: string;
  handoffDigest: string;
  checkedAt: string;
  phase: "absent" | "dispatching" | "uncertain" | "adopted";
  dispatchedAt?: string;
}

export interface ForgeWorker {
  id: string;
  kind: "issue" | "review";
  number: number;
  title: string;
  batch?: ForgeIssueBatch;
  repository: ForgeRepository;
  repositoryPath?: string;
  baseBranch: string;
  templateId: string;
  placement?: ForgePlacement;
  status: ForgeWorkerStatus;
  /** Live operation diagnostics; not persisted across process restarts. */
  activity?: { phase: string; since: string; elapsedMs: number; queueDelayMs: number };
  worktreePath?: string;
  branch?: string;
  tabId?: string;
  attemptId?: string;
  completion?: ForgeWorkerCompletion;
  executionSettings?: ForgeExecutionSettings;
  /** Latest provider access incident survives subsequent attempts and terminal cleanup. */
  providerIncident?: CodexNativeError;
  providerIncidentResolvedByTurnId?: string;
  /** Safe launch and cleanup evidence retained independently across service restarts. */
  executionFailures?: { launch?: ForgeExecutionFailure; cleanup?: ForgeExecutionFailure };
  modelCapacityRecovery?: {
    retries: number;
    retryAt?: string;
    failedAttemptId: string;
    threadId: string;
    turnId: string;
    executionId?: string;
  };
  retainedWorkspace?: ForgeRetainedWorkspace;
  publicationState?: "creating" | "uncertain" | "created" | "not_started" | "rejected";
  publicationFailure?: ForgePublicationFailure;
  publicationRecovery?: ForgePublicationRecovery;
  completedRewrite?: {
    repository: ForgeRepository;
    branch: string;
    changeNumber: number;
    attemptId: string;
    previousHeadSha: string;
    headSha: string;
    handoffDigest: string;
    phase: "blocked" | "publishing" | "reviewing" | "retired";
  };
  mergeConflict?: {
    headSha: string;
    targetHeadSha: string;
  };
  ciRepair?: ForgeCiRepair;
  ciRecovery?: ForgeCiRecovery;
  ciAdmission?: ForgeCiAdmission;
  ciAdmissionRecovery?: ForgeCiAdmissionRecovery;
  rebaseRecovery?: {
    branch: string;
    baseBranch: string;
    expectedHeadSha: string;
    originalHeadSha: string;
    targetHeadSha: string;
    phase: "resolving" | "publishing" | "reviewing";
    headSha?: string;
    launch?: {
      repository: ForgeRepository;
      changeNumber: number;
      state: "prepared" | "dispatching" | "dispatched";
      attemptId?: string;
      modelCapacityRecovery?: "automatic" | "manual" | "continuation";
    };
  };
  pendingPublication?: {
    report: ForgeIssueCompletionReport;
    handoff?: ForgePublicationHandoff;
    baseUpdate?: {
      expectedHeadSha: string;
      baseBranch: string;
      headSha?: string;
    };
    headSha?: string;
    previousHeadSha?: string;
    confirmationStartedAt?: string;
    nextConfirmationAt?: string;
    confirmationObservations?: ForgePublicationObservation[];
    confirmed?: true;
    repliedDiscussionIds: string[];
    replyingToDiscussionId?: string;
  };
  changeNumber?: number;
  changeUrl?: string;
  headSha?: string;
  mergeAttempted?: true;
  mergeRejectionPending?: { observedAt: string; reason: string };
  mergeQueue?: {
    sequence: number;
    enteredAt: string;
    phase: "queued" | "updating" | "resolving" | "reviewing" | "waiting_ci" | "merging" | "blocked";
    active: boolean;
    position: number;
    activeWorkerId?: string;
    reason?: string;
    candidate?: { headSha: string; targetHeadSha: string; prepared?: true; reviewId?: string; checksUrl?: string };
    outcome?: "uncertain" | "merged";
  };
  humanWait?: { since: string; remainingMs: number };
  humanContinuation?: {
    requestId: string;
    submissionId: string;
    originAttemptId: string;
    answers: Array<{ requestId: string; submissionId: string }>;
    deliveryAttemptId?: string;
    state: "preparing" | "launching" | "delivered";
  };
  pendingContinuation?: {
    id?: string;
    message: string;
    previousError?: string;
    deliveryAttemptId?: string;
    ciRepair?: true;
    humanRequests?: { requestId: string; submissionId: string; scopeKey: string }[];
  };
  cancelledContinuations?: Array<{
    cancelledAt: string;
    continuation: NonNullable<ForgeWorker["pendingContinuation"]>;
    ciRepair?: ForgeCiRepair;
    error?: string;
    attemptId?: string;
  }>;
  recoveryContext?: {
    operation: "branch_update";
    reason: string;
    baseUpdate: { expectedHeadSha: string; baseBranch: string; headSha?: string };
  };
  feedbackDigest?: string;
  autoPost: boolean;
  autoReview?: ForgeAutoReview;
  issueWorkerId?: string;
  draft?: ForgeReviewDraft;
  reviewHistory?: ForgeReviewDraft[];
  reviewBaseline?: { reviewId: string; revision: ForgeReviewRevision };
  error?: string;
  /** Last announced disposable-cleanup blocker; persisted independently of the visible error. */
  resourceCleanupNotificationDigest?: string;
  providerRetryAt?: string;
  startedAt: string;
  updatedAt: string;
}
export interface ForgeReviewRevision {
  headSha: string;
  baseSha: string;
  mergeBaseSha: string;
}
export interface ForgeReviewScope {
  kind: "initial" | "incremental" | "rewritten" | "unchanged";
  current: ForgeReviewRevision;
  previous?: ForgeReviewRevision;
}
export interface ForgeReviewDraft {
  id: string;
  startedAt: string;
  headSha: string;
  body: string;
  comments: ForgeReviewComment[];
  event: "comment" | "approve" | "request_changes";
  status: "draft" | "posting" | "posted" | "post_failed";
  publication?: ForgeReviewPublication;
  postedAt?: string;
}
export interface ForgeAutoReview {
  enabled: boolean;
  phase: "implementing" | "reviewing" | "merging";
  placement: ForgePlacement;
  reviewWorkerId?: string;
  waitingSince?: string;
  ciWait?: { headSha: string; targetHeadSha?: string; startedAt: string };
}
export interface ForgeDashboard {
  configured: boolean;
  configurationError?: string;
  repository?: ForgeRepository;
  workers: ForgeWorker[];
}
export interface ForgePlacement {
  windowId: string;
  paneId: string;
}

export function hasUnconfirmedPublication(worker: ForgeWorker): boolean {
  return worker.kind === "issue" && Boolean(worker.pendingPublication?.headSha) &&
    worker.pendingPublication!.confirmed !== true;
}

export function forgeWorkerIssueNumbers(worker: ForgeWorker): number[] {
  return worker.kind === "issue" ? worker.batch?.issues.map(issue => issue.number) ?? [worker.number] : [];
}

export function forgeWorkerContinuationBlocker(worker: ForgeWorker, workers: readonly ForgeWorker[]): string | undefined {
  if (worker.activity) return `${worker.activity.phase}. Wait for this action to finish before continuing.`;
  const blocker = continuationStateBlocker(worker);
  if (blocker) return blocker;
  if (worker.rebaseRecovery && worker.rebaseRecovery.phase !== "resolving")
    return "Finish publishing and reviewing the preserved rebase before continuing with a message.";
  const related = workers.filter(candidate => candidate.repository.provider === worker.repository.provider &&
    candidate.repository.apiUrl === worker.repository.apiUrl && candidate.repository.projectPath === worker.repository.projectPath);
  if (worker.kind === "issue") {
    const reviews = related.filter(candidate => candidate.kind === "review" && candidate.number === worker.changeNumber);
    if (reviews.some(review => review.status !== "completed" || uncertainReview(review)))
      return "Finish the existing review and reconcile its submission before continuing the issue worker.";
  } else {
    const issues = related.filter(candidate => candidate.kind === "issue" && candidate.changeNumber === worker.number);
    if (issues.some(issue => continuationStateBlocker(issue) || issue.pendingPublication || issue.mergeAttempted || ["creating", "uncertain"].includes(issue.publicationState ?? "") || issue.rebaseRecovery && issue.rebaseRecovery.phase !== "reviewing"))
      return "Pause the issue worker and reconcile its publication or merge before continuing this review.";
    if (worker.issueWorkerId && !issues.some(issue => issue.id === worker.issueWorkerId && issue.autoReview?.reviewWorkerId === worker.id))
      return "Restore this review's issue loop before continuing.";
    if (related.some(candidate => candidate.id !== worker.id && candidate.kind === "review" && candidate.number === worker.number &&
      (candidate.status !== "completed" || uncertainReview(candidate))))
      return "Finish the other review and reconcile its submission before continuing.";
  }
}

export function forgeWorkerContinuationCancellationBlocker(worker: ForgeWorker): string | undefined {
  if (worker.activity) return `${worker.activity.phase}. Wait for this action to finish before cancelling the saved continuation.`;
  if (worker.ciAdmissionRecovery && !isSettledCiAdmissionRecovery(worker.ciAdmissionRecovery))
    return "Reconcile the saved PR CI admission recovery before cancelling its saved continuation.";
  if (!worker.pendingContinuation) return "This worker has no saved continuation to cancel.";
  if (worker.pendingContinuation.humanRequests || worker.humanContinuation)
    return "Use the scoped human request controls to cancel its saved answer continuation.";
  if (worker.pendingContinuation.deliveryAttemptId || worker.ciRepair?.phase === "launching" || worker.rebaseRecovery?.launch?.state === "dispatching")
    return "The saved continuation may have reached the native turn. Reconcile its matching native identity before cancelling or starting another turn.";
  if (!worker.pendingContinuation.id)
    return "This saved continuation has no selection identity. It cannot be cancelled.";
  if (!["paused", "stopped", "failed", "awaiting_review", "awaiting_merge"].includes(worker.status))
    return "Pause this worker and reconcile its native turn before cancelling the saved continuation.";
  if ((worker.cancelledContinuations?.length ?? 0) >= MAX_FORGE_CANCELLED_CONTINUATIONS)
    return "The cancelled continuation history limit has been reached. Inspect this worker before cancelling another message.";
}

function continuationStateBlocker(worker: ForgeWorker): string | undefined {
  if (worker.ciAdmissionRecovery && !isSettledCiAdmissionRecovery(worker.ciAdmissionRecovery))
    return "Reconcile the saved PR CI admission recovery before continuing. The saved continuation remains undelivered.";
  if (worker.retainedWorkspace)
    return "This completed checkout is retained for file recovery. Start a new worker to do further work.";
  if (["starting", "running"].includes(worker.status))
    return "Pause this worker before continuing with a message.";
  if (!["paused", "stopped", "failed", "awaiting_review", "awaiting_merge"].includes(worker.status) &&
    !(worker.kind === "review" && worker.status === "completed"))
    return "This worker is not ready to continue with a message. Use Resume to recover unfinished cleanup.";
  if (worker.kind !== "issue" && (worker.pendingPublication || worker.mergeAttempted || ["creating", "uncertain"].includes(worker.publicationState ?? "")))
    return "Reconcile the pending publication or merge using Resume before continuing with a message.";
  if (uncertainReview(worker))
    return "Reconcile the previous review submission before continuing with a message.";
  if (worker.kind === "review" && worker.draft && (worker.reviewHistory?.length ?? 0) >= MAX_FORGE_REVIEW_HISTORY)
    return "The review history limit has been reached. Inspect this worker before continuing.";
}

function uncertainReview(worker: ForgeWorker): boolean {
  return !!worker.draft && ["posting", "post_failed"].includes(worker.draft.status);
}
