import { createHash } from "node:crypto";
import type { HardwareCheckHold, HardwareOwner, HardwareReservation, HardwareStateView, HumanRequest, HumanRequestCreate, HumanRequestDelivery, OperationReceipt } from "@cloudx/shared";
import type { HumanRequestService } from "../requests/HumanRequestService.js";
import type { HardwareService } from "./HardwareService.js";

const operator: HardwareOwner = { kind: "user", userId: "local" };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const storageAction = "Retry Hardware storage reconciliation. Keep unresolved effects held.";

interface RecoveryDecision {
  request: HumanRequestCreate & { id: string };
  action: "hardware.forceRelease" | "hardware.reconcile" | "hardware.recovery.retry" | "hardware.recovery.retryPreparation" | "hardware.recovery.acknowledge";
  input: Record<string, unknown>;
}

/** Human answers enter the same generation-checked recovery path as Hardware management. */
export class HardwareHumanRequests {
  private stopObserving?: () => void;
  private pending: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly hardware: HardwareService, private readonly requests: HumanRequestService,
    private readonly onError: (error: unknown) => void = () => undefined) {}

  async initialize(): Promise<void> {
    this.stopObserving = this.hardware.onChange(() => { void this.synchronize().catch(this.onError); });
    await this.synchronize();
  }
  close(): Promise<void> { this.closed = true; this.stopObserving?.(); return this.pending; }

  synchronize(): Promise<void> {
    const pending = this.pending.then(async () => {
      if (this.closed) return;
      const decisions = recoveryDecisions(await this.hardware.snapshot(operator));
      if (this.closed) return;
      const current = new Set(decisions.map(decision => decision.request.id));
      for (const request of this.requests.list())
        if (request.owner.kind === "hardware" && request.id.startsWith("hardware:") && request.status === "waiting" && !current.has(request.id))
          await this.requests.supersede(request.id, "The Hardware hold or storage recovery scope changed.");
      for (const decision of decisions) await this.requests.create(decision.request);
    });
    this.pending = pending.catch(() => undefined);
    return pending;
  }

  async validateRequest(request: HumanRequest): Promise<boolean> {
    if (request.owner.kind !== "hardware") return false;
    if (request.answer && await this.receipt(request)) return true;
    return Boolean(await this.currentDecision(request));
  }

  async continueRequest(request: HumanRequest): Promise<HumanRequestDelivery> {
    if (!request.answer) throw new Error("A saved Hardware answer is required.");
    const existing = await this.receipt(request);
    if (existing) return this.delivered(existing);
    const decision = await this.currentDecision(request);
    if (!decision) throw new Error("The Hardware recovery target changed. Inspect its current generation before answering.");
    if (request.kind === "approval" && request.answer.decision !== "approve")
      return { state: "delivered", reason: request.answer.decision === "decline"
        ? "Recovery was declined. Hardware remains held."
        : "Changes were requested. Hardware remains held until the recovery scope is revised." };
    await this.hardware.execute(decision.action, { requestId: this.receiptId(request), ...decision.input }, operator);
    const receipt = await this.receipt(request);
    if (!receipt) throw new Error("Hardware did not retain the recovery operation receipt. Inspect its current state before continuing.");
    return this.delivered(receipt);
  }

  private async currentDecision(request: HumanRequest): Promise<RecoveryDecision | undefined> {
    return recoveryDecisions(await this.hardware.snapshot(operator)).find(decision => decision.request.id === request.id &&
      decision.request.owner.id === request.owner.id && decision.request.kind === request.kind && decision.request.scope.key === request.scope.key && decision.request.scope.action === request.scope.action &&
      decision.request.scope.tabId === request.scope.tabId && decision.request.scope.executionId === request.scope.executionId && decision.request.scope.attemptId === request.scope.attemptId);
  }
  private receiptId(request: HumanRequest): string {
    return `human-recovery-${digest([request.id, request.answer!.submissionId])}`;
  }
  private async receipt(request: HumanRequest): Promise<OperationReceipt | undefined> {
    const result = await this.hardware.execute("hardware.receipt.get", { requestId: this.receiptId(request) }, operator) as { receipt: OperationReceipt | null };
    return result.receipt ?? undefined;
  }
  private delivered(receipt: OperationReceipt): HumanRequestDelivery {
    return { state: "delivered", continuationId: receipt.runId,
      reason: receipt.state === "unknown" ? "Hardware recorded the decision, but cleanup remains uncertain. Inspect the retained hold; this operation will not be replayed."
        : receipt.state === "failed" ? `Hardware recorded the decision. Recovery failed: ${receipt.error?.message ?? "Inspect its operation receipt."}`
          : receipt.state === "running" ? "Hardware accepted the decision. Recovery is running under its recorded operation receipt."
            : "Hardware recorded and completed the scoped recovery operation." };
  }
}

function recoveryDecisions(state: HardwareStateView): RecoveryDecision[] {
  if (state.readiness.state === "unavailable") {
    if (!state.readiness.recovery) return [];
    const key = `hardware:${digest(["storage", state.revision, state.readiness.recovery, storageAction])}`;
    return [{
      request: { id: key, owner: { kind: "hardware", id: "storage", label: "Hardware storage recovery" },
        scope: { key, issueNumbers: [], action: storageAction }, kind: "setup", title: "Repair Hardware storage",
        question: "Complete the required setup action, then answer to retry storage reconciliation. Unresolved Hardware effects will remain held.",
        reason: state.readiness.recovery.nextAction,
        questions: [{ id: "setup", header: "Setup", question: "What did you repair or confirm before retrying reconciliation?", allowFreeform: true }] },
      action: "hardware.reconcile", input: {},
    }];
  }
  const holds: Array<HardwareReservation | HardwareCheckHold> = [...state.reservations, ...state.checkHolds];
  return holds.filter(hold => hold.state === "recovery_required" &&
    (!("reservationId" in hold) || !hold.recovery || hold.recovery.phase === "decision")).map(hold => {
    const reservation = "reservationId" in hold;
    const target = reservation ? { kind: "reservation", reservationId: hold.reservationId, generation: hold.generation }
      : { kind: "system_check", runId: hold.runId, generation: hold.generation };
    const item = state.items.find(summary => summary.item.id === hold.hardwareId)?.item;
    const ownerScope = reservation && hold.owner.kind === "agent"
      ? { tabId: hold.owner.tabId, executionId: hold.owner.executionId, ...(hold.owner.attemptId ? { attemptId: hold.owner.attemptId } : {}) }
      : {};
    if (reservation && hold.recovery && !(hold.recovery.evidence?.code === "PREPARATION_FAILED" && Number(hold.recovery.evidence.preparationAttempt ?? 0) >= 8)) {
      const recovery = hold.recovery;
      const blocked = state.receipts.find(receipt => receipt.runId === recovery.blockedRunId);
      if (recovery.evidence?.code === "PREPARATION_FAILED" && Number(recovery.evidence.preparationAttempt ?? 0) < 8) {
        const action = `Authorize one new preparation attempt for only operation ${recovery.blockedRunId}, reservation ${hold.reservationId}, generation ${hold.generation}, original recovery ${recovery.originalRunId}. Rerun its same declared check, preparation and verification under a distinct attempt identity. Continue only its already-declared waiting work ${recovery.waitingRunIds?.join(", ") || "(none)"} after verification and workload success.`;
        const key = `hardware:${digest([target, hold.revision, item?.revision, recovery, action, ownerScope])}`;
        return {
          request: { id: key, owner: { kind: "hardware", id: `${target.kind}:${hold.reservationId}`, label: `Hardware recovery · ${item?.name ?? hold.hardwareId}` },
            scope: { key, ...ownerScope, issueNumbers: [], action }, kind: "approval", title: `Retry declared preparation for ${item?.name ?? hold.hardwareId}`,
            question: `Approve this exact new preparation attempt after repairing or verifying its prerequisites? Prior preparation effects remain possible. The original failure stays retained. ${action}`, reason: recovery.reason },
          action: "hardware.recovery.retryPreparation", input: { reservationId: hold.reservationId, generation: hold.generation, expectedHoldRevision: hold.revision, originalRunId: recovery.originalRunId, blockedRunId: recovery.blockedRunId },
        };
      }
      if (recovery.evidence?.code === "JOB_EXIT_FAILED") {
        const action = `Continue only already-declared queued operations ${recovery.waitingRunIds?.join(", ") || "(none)"} after reviewing verified nonzero result ${recovery.blockedRunId}, reservation ${hold.reservationId}, generation ${hold.generation}, original recovery ${recovery.originalRunId}. Do not replay the completed job.`;
        const key = `hardware:${digest([target, hold.revision, item?.revision, recovery, action, ownerScope])}`;
        return {
          request: { id: key, owner: { kind: "hardware", id: `${target.kind}:${hold.reservationId}`, label: `Hardware recovery · ${item?.name ?? hold.hardwareId}` },
            scope: { key, ...ownerScope, issueNumbers: [], action }, kind: "approval", title: `Review failed job for ${item?.name ?? hold.hardwareId}`, question: `Approve continuation despite the verified nonzero result? ${action}`, reason: recovery.reason },
          action: "hardware.recovery.retry", input: { reservationId: hold.reservationId, generation: hold.generation, expectedHoldRevision: hold.revision, originalRunId: recovery.originalRunId },
        };
      }
      if (blocked?.state === "unknown" && !blocked.reconciliation && !blocked.resolution && recovery.waitingRunIds && recovery.waitingRunIds.length <= 32 &&
        ["UNSAFE_LEGACY_EFFECTS", "UNPROVED_EFFECTS", "UNSAFE_RESTART"].includes(String(recovery.evidence?.code))) {
        const waitingRunIds = [...recovery.waitingRunIds];
        const continuation = waitingRunIds.length
          ? `Allow only queued operations ${waitingRunIds.join(", ")} to continue despite the abandoned predecessor.`
          : "Authorize no queued operations.";
        const action = `Acknowledge possible file writes and external effects of only operation ${blocked.runId}. Abandon that operation without claiming success or replaying it. ${continuation} Retry authenticated readiness under reservation ${hold.reservationId}, generation ${hold.generation}, original recovery ${recovery.originalRunId}.`;
        const key = `hardware:${digest([target, hold.revision, item?.revision, recovery, action, ownerScope])}`;
        return {
          request: { id: key, owner: { kind: "hardware", id: `${target.kind}:${hold.reservationId}`, label: `Hardware recovery · ${item?.name ?? hold.hardwareId}` },
            scope: { key, ...ownerScope, issueNumbers: [], action }, kind: "approval", title: `Review uncertain effects for ${item?.name ?? hold.hardwareId}`,
            question: `Approve this exact recovery action? ${action} Approval does not prove the original operation stopped, completed or succeeded. It does not authorize commands beyond the listed queued work.`,
            reason: recovery.reason },
          action: "hardware.recovery.acknowledge", input: { reservationId: hold.reservationId, generation: hold.generation,
            expectedHoldRevision: hold.revision, originalRunId: recovery.originalRunId, blockedRunId: blocked.runId, waitingRunIds,
            acceptUnresolvedEffects: true, reason: `Scoped human recovery approval ${key}` },
        };
      }
      const action = `Retry authenticated readiness and read-only reconciliation for original operation ${recovery.originalRunId}, reservation ${hold.reservationId}, generation ${hold.generation}. Keep unresolved effects held.`;
      const key = `hardware:${digest([target, hold.revision, item?.revision, recovery, action, ownerScope])}`;
      return {
        request: { id: key, owner: { kind: "hardware", id: `${target.kind}:${hold.reservationId}`, label: `Hardware recovery · ${item?.name ?? hold.hardwareId}` },
          scope: { key, ...ownerScope, issueNumbers: [], action }, kind: "setup", title: `Review node recovery for ${item?.name ?? hold.hardwareId}`,
          question: `Inspect original operation ${recovery.originalRunId}. Repair the reported credential, host identity or local readiness issue, or inspect the unsafe outcome, then answer to retry restricted reconciliation. This does not release the reservation, acknowledge unknown effects or rerun commands.`,
          reason: recovery.reason,
          questions: [{ id: "recovery", header: "Recovery", question: "What did you repair or verify for this original operation before retrying reconciliation?", allowFreeform: true }] },
        action: "hardware.recovery.retry", input: { reservationId: hold.reservationId, generation: hold.generation,
          expectedHoldRevision: hold.revision, originalRunId: recovery.originalRunId },
      };
    }
    const action = `Revoke Hardware ${reservation ? "reservation" : "check"} ${reservation ? hold.reservationId : hold.runId} generation ${hold.generation} and clear its hold after cleanup, explicitly accepting unresolved external activity.`;
    const reason = (reservation ? hold.recovery?.reason : undefined) ?? hold.recoveryReason ?? "The previous Hardware activity has an uncertain outcome.";
    const key = `hardware:${digest([target, hold.revision, item?.revision, action, ownerScope, reason, reservation ? hold.recovery : undefined])}`;
    return {
      request: { id: key, owner: { kind: "hardware", id: `${target.kind}:${reservation ? hold.reservationId : hold.runId}`, label: `Hardware recovery · ${item?.name ?? hold.hardwareId}` },
        scope: { key, ...ownerScope, issueNumbers: [], action }, kind: "approval", title: `Clear the recovery hold for ${item?.name ?? hold.hardwareId}`,
        question: `Approve this exact recovery action? ${action} This does not prove that remote processes stopped or authorize new Hardware access.`,
        reason },
      action: "hardware.forceRelease", input: { target, expectedHoldRevision: hold.revision,
        reason: `Scoped human recovery approval ${key}`, acceptUnresolvedExternalActivity: true },
    };
  });
}
