import { isSettledCiAdmissionRecovery, type ForgeCiAdmission, type ForgeCiAdmissionLease, type ForgeCiAdmissionRecovery, type ForgeWorker } from "@cloudx/shared";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid CI admission record.");
  return value as Record<string, unknown>;
}
function text(value: unknown, name: string, limit = 4096): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`Invalid CI admission ${name}.`);
  return value;
}
function sha(value: unknown): string {
  const result = text(value, "commit", 64);
  if (!/^[a-f0-9]{40,64}$/i.test(result)) throw new Error("Invalid CI admission commit.");
  return result;
}
function digest(value: unknown): string {
  const result = text(value, "digest", 64);
  if (!/^[a-f0-9]{64}$/.test(result)) throw new Error("Invalid CI admission digest.");
  return result;
}
function timestamp(value: unknown): string {
  const result = text(value, "timestamp", 64);
  if (!Number.isFinite(Date.parse(result))) throw new Error("Invalid CI admission timestamp.");
  return result;
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error("Invalid CI admission numeric identity.");
  return Number(value);
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 1000) throw new Error("Invalid CI admission evidence list.");
  return value;
}

function runs(value: unknown): ForgeCiAdmission["runs"] {
  const result = array(value).map(raw => {
    const run = object(raw);
    if (typeof run.eligible !== "boolean") throw new Error("Invalid CI admission run eligibility.");
    const url = text(run.url, "run URL");
    if (!/^https?:\/\//.test(url)) throw new Error("Invalid CI admission run URL.");
    const runId = text(run.runId, "run identity", 32);
    const checkSuiteId = text(run.checkSuiteId, "check suite identity", 32);
    if (![runId, checkSuiteId].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))))
      throw new Error("Invalid CI admission run or check suite identity.");
    return { runId, checkSuiteId, runAttempt: positive(run.runAttempt), event: text(run.event, "event", 100),
      headSha: sha(run.headSha), status: text(run.status, "run status", 100), url, createdAt: timestamp(run.createdAt), eligible: run.eligible,
      ...(run.conclusion === undefined ? {} : { conclusion: text(run.conclusion, "conclusion", 100) }),
      ...(run.pullRequestNumber === undefined ? {} : { pullRequestNumber: positive(run.pullRequestNumber) }),
      ...(run.targetHeadSha === undefined ? {} : { targetHeadSha: sha(run.targetHeadSha) }),
    };
  });
  if (new Set(result.map(run => run.runId)).size !== result.length) throw new Error("Duplicate CI admission run identity.");
  return result;
}

export function parseCiAdmission(value: unknown): ForgeCiAdmission {
  const admission = object(value);
  const state = admission.state;
  if (state !== "missing" && state !== "validation_only" && state !== "eligible" && state !== "unknown")
    throw new Error("Invalid CI admission state.");
  return { state, sourceHeadSha: sha(admission.sourceHeadSha), targetHeadSha: sha(admission.targetHeadSha),
    reason: text(admission.reason, "reason"), action: text(admission.action, "action"), runs: runs(admission.runs),
    gates: array(admission.gates).map(raw => {
      const gate = object(raw);
      const state = gate.state;
      if (state !== "missing" && state !== "eligible" && state !== "unknown") throw new Error("Invalid CI admission gate.");
      return { context: text(gate.context, "required context", 256), state,
        ...(gate.appId === undefined ? {} : { appId: positive(gate.appId) }) };
    }),
  };
}

export function parseCiAdmissionRecovery(value: unknown, worker: ForgeWorker): ForgeCiAdmissionRecovery {
  const input = object(value);
  if (worker.kind !== "issue" || worker.repository.provider !== "github" || !worker.changeNumber)
    throw new Error("CI admission recovery requires an owning GitHub issue worker.");
  const savedLease = object(input.lease);
  const repository = object(savedLease.repository);
  if (Object.keys(worker.repository).some(key => repository[key] !== worker.repository[key as keyof typeof worker.repository]) ||
      savedLease.changeNumber !== worker.changeNumber)
    throw new Error("The saved CI admission lease does not match its owner.");
  const lease: ForgeCiAdmissionLease = { repository: { ...worker.repository }, changeNumber: worker.changeNumber,
    headSha: sha(savedLease.headSha), targetHeadSha: sha(savedLease.targetHeadSha),
    headBranch: text(savedLease.headBranch, "source branch", 1024), baseBranch: text(savedLease.baseBranch, "target branch", 1024) };
  const phase = input.phase;
  if (phase !== "closing" && phase !== "closed" && phase !== "reopening" && phase !== "waiting" && phase !== "observed" && phase !== "superseded" && phase !== "blocked")
    throw new Error("Invalid CI admission recovery phase.");
  function mutation(value: unknown): ForgeCiAdmissionRecovery["close"] {
    const raw = object(value);
    const outcome = raw.outcome;
    if (outcome !== "requesting" && outcome !== "confirmed" && outcome !== "unknown" && outcome !== "rejected")
      throw new Error("Invalid CI admission mutation outcome.");
    if (outcome === "confirmed" && raw.completedAt === undefined) throw new Error("A confirmed CI mutation requires its receipt time.");
    return { outcome, ...(raw.completedAt === undefined ? {} : { completedAt: timestamp(raw.completedAt) }) };
  }
  const close = mutation(input.close);
  const reopen = input.reopen === undefined ? undefined : mutation(input.reopen);
  const observed = runs(input.runs);
  const baselineRunIds = array(input.baselineRunIds).map(value => text(value, "baseline run", 32));
  if (new Set(baselineRunIds).size !== baselineRunIds.length || baselineRunIds.some(value => !/^[1-9]\d*$/.test(value)))
    throw new Error("Invalid CI admission baseline run identity.");
  if (phase === "closing" && (close.outcome === "confirmed" || reopen) ||
      phase === "closed" && (close.outcome !== "confirmed" || reopen) ||
      ["reopening", "waiting"].includes(phase) && (close.outcome !== "confirmed" || !reopen) ||
      phase === "waiting" && reopen?.outcome !== "confirmed" || phase === "observed" && !observed.length ||
      observed.some(run => !run.eligible || run.event !== "pull_request" || run.pullRequestNumber !== lease.changeNumber ||
        run.headSha !== lease.headSha || run.targetHeadSha !== lease.targetHeadSha || baselineRunIds.includes(run.runId) ||
        Date.parse(run.createdAt) < Math.floor(Date.parse(timestamp(input.requestedAt)) / 1000) * 1000))
    throw new Error("CI admission phase or returned CI identity does not match the saved operation.");
  const superseded = input.supersededBy === undefined ? undefined : object(input.supersededBy);
  const supersededBy = superseded ? { headSha: sha(superseded.headSha), targetHeadSha: sha(superseded.targetHeadSha), observedAt: timestamp(superseded.observedAt) } : undefined;
  if ((phase === "superseded") !== (supersededBy !== undefined) || phase === "superseded" &&
      (close.outcome !== "confirmed" || reopen?.outcome !== "confirmed") || supersededBy &&
      supersededBy.headSha === lease.headSha && supersededBy.targetHeadSha === lease.targetHeadSha)
    throw new Error("A superseded CI recovery requires the observed changed request identity.");
  const id = text(input.id, "operation identity", 36);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error("Invalid CI admission operation identity.");
  const recovery: ForgeCiAdmissionRecovery = { id, requestedAt: timestamp(input.requestedAt), quiescentAt: timestamp(input.quiescentAt),
    lease, bindingsDigest: digest(input.bindingsDigest), reviewsDigest: digest(input.reviewsDigest), phase, close,
    ...(reopen ? { reopen } : {}), ...(supersededBy ? { supersededBy } : {}), baselineRunIds, runs: observed,
    ...(input.reason === undefined ? {} : { reason: text(input.reason, "recovery reason") }) };
  if (!isSettledCiAdmissionRecovery(recovery) && (lease.headBranch !== worker.branch || lease.baseBranch !== worker.baseBranch))
    throw new Error("The saved CI admission lease does not match its owner.");
  return recovery;
}
