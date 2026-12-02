import { createHash, randomUUID } from "node:crypto";
import { isSettledCiAdmissionRecovery, type ForgeCiAdmissionLease, type ForgeWorker } from "@cloudx/shared";
import type { ForgeProvider } from "./providers/ForgeProvider.js";

// Bind recovery to the saved work, independently of its error and observation fields.
export function ciAdmissionBindings(workers: readonly ForgeWorker[]): string {
  const bindings = workers.map(worker => ({
    id: worker.id, kind: worker.kind, attemptId: worker.attemptId, headSha: worker.headSha,
    branch: worker.branch, baseBranch: worker.baseBranch, completion: worker.completion,
    pendingContinuation: worker.pendingContinuation, cancelledContinuations: worker.cancelledContinuations,
    humanContinuation: worker.humanContinuation, draft: worker.draft, autoReview: worker.autoReview,
    modelCapacityRecovery: worker.modelCapacityRecovery, ciRepair: worker.ciRepair, ciRecovery: worker.ciRecovery, rebaseRecovery: worker.rebaseRecovery,
    pendingPublication: worker.pendingPublication, feedbackDigest: worker.feedbackDigest,
    mergeSequence: worker.mergeQueue?.sequence,
  })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(canonical(bindings))).digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]));
  return value;
}

export class ForgeCiAdmissionOperation {
  constructor(
    private readonly worker: ForgeWorker,
    private readonly provider: ForgeProvider,
    private readonly bindings: () => string,
    private readonly save: () => Promise<void>,
    private readonly signal: AbortSignal,
  ) {}

  async start(expectedHeadSha: string, expectedTargetHeadSha: string): Promise<void> {
    const worker = this.worker;
    if (worker.ciAdmissionRecovery) throw new Error("A CI admission recovery is already recorded. Reconcile its outcome; do not close the request again.");
    const change = await this.provider.getChangeRequest(worker.changeNumber!);
    this.signal.throwIfAborted();
    if (change.state !== "open" || change.merged || change.headSha !== worker.headSha || change.headSha !== expectedHeadSha ||
        change.targetHeadSha !== expectedTargetHeadSha || change.headBranch !== worker.branch || change.baseBranch !== worker.baseBranch)
      throw new Error("The request source or target changed. Refresh before recovering CI admission.");
    if (change.checks?.reason) throw new Error("Resolve the separate test merge identity failure before recovering CI admission.");
    const admission = change.checks?.admission;
    worker.ciAdmission = admission;
    if (["pending", "failed"].includes(change.checks?.state ?? "") || !admission || !["missing", "validation_only"].includes(admission.state) ||
        admission.sourceHeadSha !== change.headSha || admission.targetHeadSha !== change.targetHeadSha)
      throw new Error("Recovery requires confirmed missing PR-eligible CI for the current source and target. Inspect pending, failed or unknown evidence first.");
    const lease: ForgeCiAdmissionLease = { repository: { ...worker.repository }, changeNumber: change.number,
      headSha: change.headSha, targetHeadSha: change.targetHeadSha, headBranch: change.headBranch, baseBranch: change.baseBranch };
    const before = await this.provider.inspectCiAdmissionRequest!(lease);
    this.signal.throwIfAborted();
    if (before.state !== "open" || before.merged) throw new Error("Recovery requires the verified open, unmerged request.");
    const now = new Date().toISOString();
    worker.ciAdmissionRecovery = { id: randomUUID(), requestedAt: now, quiescentAt: now, lease,
      bindingsDigest: this.bindings(), reviewsDigest: before.reviewsDigest, baselineRunIds: admission.runs.map(run => run.runId),
      phase: "closing", close: { outcome: "requesting" }, runs: [] };
    await this.save();
    await this.mutate("closed");
    if (worker.ciAdmissionRecovery.close.outcome !== "confirmed") return;
    await this.reopen();
  }

  async reconcileSuperseded(): Promise<boolean> {
    const recovery = this.worker.ciAdmissionRecovery;
    if (!recovery) throw new Error("There is no saved CI admission recovery to reconcile.");
    if (isSettledCiAdmissionRecovery(recovery)) return true;
    this.requireBindings();
    if (recovery.close.outcome !== "confirmed" || recovery.reopen?.outcome !== "confirmed") return false;
    const current = await this.provider.getChangeRequest(recovery.lease.changeNumber);
    this.signal.throwIfAborted();
    if (current.headSha === recovery.lease.headSha && current.targetHeadSha === recovery.lease.targetHeadSha) return false;
    if (current.number !== recovery.lease.changeNumber || current.state !== "open" || current.merged ||
        current.headBranch !== recovery.lease.headBranch || current.baseBranch !== recovery.lease.baseBranch)
      throw new Error("The original request is not open with its owned source and target branches. Inspect it before reconciling recovery.");
    const snapshot = await this.provider.inspectCiAdmissionRequest!({ ...recovery.lease, headSha: current.headSha, targetHeadSha: current.targetHeadSha });
    this.signal.throwIfAborted();
    this.requireBindings();
    if (snapshot.state !== "open" || snapshot.merged || snapshot.reviewsDigest !== recovery.reviewsDigest)
      throw new Error("The moved request does not confirm an open state and unchanged reviews. The original recovery is retained.");
    recovery.phase = "superseded";
    recovery.supersededBy = { headSha: current.headSha, targetHeadSha: current.targetHeadSha, observedAt: new Date().toISOString() };
    recovery.reason = "The open request source or target moved. The original recovery is superseded and retained without another close or reopen. Inspect and sync or re-review the current request before resuming.";
    this.worker.ciAdmission = current.checks?.admission;
    await this.save();
    return true;
  }

  async reconcile(): Promise<void> {
    const recovery = this.worker.ciAdmissionRecovery;
    if (!recovery) throw new Error("There is no saved CI admission recovery to reconcile.");
    if (isSettledCiAdmissionRecovery(recovery)) return;
    this.requireBindings();
    const current = await this.provider.inspectCiAdmissionRequest!(recovery.lease);
    this.signal.throwIfAborted();
    if (current.reviewsDigest !== recovery.reviewsDigest) throw new Error("The request reviews changed during CI admission recovery. Inspect the retained operation before continuing.");
    if (current.merged) throw new Error("The request merged during recovery. Reconcile its normal lifecycle before continuing.");
    if (current.state === "closed") {
      if (recovery.phase === "closed" && recovery.close.outcome === "confirmed" && !recovery.reopen) {
        await this.reopen();
        return;
      }
      recovery.reason = "The request is closed and the last mutation is not confirmed. Inspect and reopen this exact request in GitHub, then reconcile. Forge will not repeat a close or reopen with an unknown outcome.";
      await this.save();
      return;
    }
    // Remote observation may confirm an open request after a lost reopen response.
    // It does not prove which actor reopened it, nor that CI was admitted.
    const change = await this.provider.getChangeRequest(recovery.lease.changeNumber);
    this.signal.throwIfAborted();
    if (change.headSha !== recovery.lease.headSha || change.targetHeadSha !== recovery.lease.targetHeadSha ||
        change.headBranch !== recovery.lease.headBranch || change.baseBranch !== recovery.lease.baseBranch || change.merged || change.state !== "open")
      throw new Error("The request identity changed while reconciling CI admission.");
    const verified = await this.provider.inspectCiAdmissionRequest!(recovery.lease);
    this.signal.throwIfAborted();
    this.requireBindings();
    if (verified.state !== "open" || verified.merged || verified.reviewsDigest !== recovery.reviewsDigest)
      throw new Error("The request state or reviews changed while observing CI admission. Inspect the retained operation.");
    this.worker.ciAdmission = change.checks?.admission;
    const admission = this.worker.ciAdmission;
    const runs = admission?.sourceHeadSha === recovery.lease.headSha && admission.targetHeadSha === recovery.lease.targetHeadSha
      ? admission.runs.filter(run => run.eligible && run.event === "pull_request" && run.pullRequestNumber === recovery.lease.changeNumber &&
        run.headSha === recovery.lease.headSha && run.targetHeadSha === recovery.lease.targetHeadSha &&
        !recovery.baselineRunIds.includes(run.runId) && Date.parse(run.createdAt) >= Math.floor(Date.parse(recovery.requestedAt) / 1000) * 1000) : [];
    if (runs.length) recovery.runs = runs;
    recovery.phase = runs.length ? "observed" : recovery.phase;
    recovery.reason = change.checks?.reason
      ? "CI exposed a separate test merge identity failure. Inspect its evidence before resuming. Admission recovery does not bypass that guard."
      : runs.length
        ? "A new PR-associated CI run was observed. The loop remains paused. Inspect CI, then Resume when ready."
        : recovery.runs.length
          ? "The previously observed PR-associated run receipt is retained. Current run metadata is unavailable. Refresh CI evidence before resuming."
          : "No new eligible PR-associated run is confirmed. Inspect workflow triggers, permissions and run metadata, then reconcile. Forge will not close and reopen again.";
    await this.save();
  }

  private requireBindings(): void {
    if (this.bindings() !== this.worker.ciAdmissionRecovery!.bindingsDigest)
      throw new Error("Saved work, reviews, continuation or repair history changed during CI admission recovery. Inspect the retained operation before continuing.");
  }

  private async reopen(): Promise<void> {
    this.requireBindings();
    this.signal.throwIfAborted();
    const recovery = this.worker.ciAdmissionRecovery!;
    recovery.phase = "reopening";
    recovery.reopen = { outcome: "requesting" };
    await this.save();
    await this.mutate("open");
    if (recovery.reopen.outcome === "confirmed") await this.reconcile();
  }

  private async mutate(state: "open" | "closed"): Promise<void> {
    const recovery = this.worker.ciAdmissionRecovery!;
    const outcome = state === "closed" ? recovery.close : recovery.reopen!;
    try {
      this.requireBindings();
      this.signal.throwIfAborted();
      const result = await this.provider.setCiAdmissionRequestState!(recovery.lease, state, recovery.reviewsDigest);
      if (result.state !== state || result.merged || result.reviewsDigest !== recovery.reviewsDigest)
        throw new Error("GitHub did not confirm the requested state and preserved reviews.");
      outcome.outcome = "confirmed";
      outcome.completedAt = new Date().toISOString();
      recovery.phase = state === "closed" ? "closed" : "waiting";
      recovery.reason = state === "closed" ? "The close was confirmed. The owned operation must reopen this request." : "The reopen was confirmed. Waiting for a new PR-associated CI run.";
    } catch (error) {
      // A saved intent cannot be replayed, even if the process lost its response.
      outcome.outcome = "unknown";
      recovery.reason = `The ${state === "closed" ? "close" : "reopen"} outcome is not confirmed. Reconcile before further action. ${error instanceof Error ? error.message : "Provider operation failed."}`.slice(0, 4096);
    }
    await this.save();
  }
}
