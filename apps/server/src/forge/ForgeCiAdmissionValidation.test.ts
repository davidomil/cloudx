import { describe, expect, it } from "vitest";
import type { ForgeCiAdmission, ForgeCiAdmissionRecovery, ForgeWorker } from "@cloudx/shared";
import { parseCiAdmission, parseCiAdmissionRecovery } from "./ForgeCiAdmissionValidation.js";
import { ciAdmissionBindings } from "./ForgeCiAdmissionOperation.js";
import { parseWorkers } from "./ForgeWorkflowValidation.js";

const source = "a".repeat(40), target = "b".repeat(40);
const worker: ForgeWorker = {
  id: "11111111-1111-4111-8111-111111111111", kind: "issue", number: 1, title: "CI recovery", repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" },
  baseBranch: "main", branch: "fix", worktreePath: "/repo/work", repositoryPath: "/repo/work", headSha: source, changeNumber: 7,
  templateId: "worker", status: "paused", autoPost: false, startedAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
};
const admission: ForgeCiAdmission = {
  state: "eligible", sourceHeadSha: source, targetHeadSha: target, reason: "PR run is queued.", action: "Wait for the required gates.",
  gates: [{ context: "CI", appId: 15368, state: "eligible" }],
  runs: [{ runId: "200", runAttempt: 1, event: "pull_request", headSha: source, targetHeadSha: target,
    status: "queued", url: "https://github.com/owner/repo/actions/runs/200", checkSuiteId: "201", createdAt: "2026-12-02T00:00:00Z", eligible: true, pullRequestNumber: 7 }],
};
const recovery: ForgeCiAdmissionRecovery = {
  id: "22222222-2222-4222-8222-222222222222", requestedAt: "2026-12-02T00:00:00.100Z", quiescentAt: "2026-12-02T00:00:00Z",
  lease: { repository: worker.repository, changeNumber: 7, headSha: source, targetHeadSha: target, headBranch: "fix", baseBranch: "main" },
  bindingsDigest: "c".repeat(64), reviewsDigest: "d".repeat(64), baselineRunIds: ["100"], phase: "observed",
  close: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" }, reopen: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" }, runs: admission.runs,
};

describe("Persisted PR CI admission evidence", () => {
  it("round-trips an observed run created within the provider's one-second timestamp precision", () => {
    expect(parseCiAdmission(admission)).toEqual(admission);
    expect(parseCiAdmissionRecovery(recovery, worker)).toEqual(recovery);
    expect(parseWorkers([{ ...worker, ciAdmission: admission, ciAdmissionRecovery: recovery }])[0].ciAdmissionRecovery).toEqual(recovery);
  });

  it.each(["observed", "superseded"] as const)("retains %s recovery history after active checkout ownership is cleared or changed", phase => {
    const receipt: ForgeCiAdmissionRecovery = phase === "observed" ? recovery : { ...recovery, phase,
      supersededBy: { headSha: source, targetHeadSha: "e".repeat(40), observedAt: recovery.requestedAt } };
    const completed = { ...worker, status: "completed" as const, branch: undefined, worktreePath: undefined, ciAdmissionRecovery: receipt };
    expect(parseWorkers([completed])[0].ciAdmissionRecovery).toEqual(receipt);
    expect(parseCiAdmissionRecovery(receipt, { ...worker, branch: "later-work", baseBranch: "next-main" })).toEqual(receipt);
  });

  it.each([
    { branch: undefined }, { branch: "other" }, { baseBranch: "other" },
  ])("requires current checkout ownership while recovery remains unresolved: %j", patch => {
    expect(() => parseCiAdmissionRecovery({ ...recovery, phase: "waiting", runs: [] }, { ...worker, ...patch }))
      .toThrow("The saved CI admission lease does not match its owner.");
  });

  it.each([undefined, "", " ", "x".repeat(1025)])("validates historical branch names independently of the active checkout: %j", headBranch => {
    expect(() => parseCiAdmissionRecovery({ ...recovery, lease: { ...recovery.lease, headBranch } }, { ...worker, branch: undefined })).toThrow();
    expect(() => parseCiAdmissionRecovery({ ...recovery, lease: { ...recovery.lease, baseBranch: headBranch } }, { ...worker, branch: undefined })).toThrow();
  });

  it.each([
    { state: "success" }, { sourceHeadSha: "wrong" }, { reason: "" }, { action: "x".repeat(4097) }, { gates: null },
    { gates: [{ context: "CI", state: "passed" }] }, { gates: [{ context: "CI", state: "eligible", appId: 0 }] },
    { runs: [admission.runs[0], admission.runs[0]] }, { runs: Array(1001).fill(admission.runs[0]) },
    ...[{ runId: "../1" }, { runId: "9007199254740992" }, { checkSuiteId: "0" }, { createdAt: "bad" }, { runAttempt: 0 },
      { eligible: "yes" }, { targetHeadSha: "bad" }, { pullRequestNumber: 0 }, { url: "javascript:alert(1)" }, { event: "" }, { status: null }, { conclusion: "" }]
      .map(patch => ({ runs: [{ ...admission.runs[0], ...patch }] })),
  ])("rejects malformed provider admission at the persistence boundary: %j", patch => {
    expect(() => parseCiAdmission({ ...admission, ...patch })).toThrow();
  });

  it.each([
    { id: "bad" }, { phase: "superseded" }, { phase: "superseded", supersededBy: { headSha: source, targetHeadSha: target, observedAt: recovery.requestedAt } }, { phase: "superseded", close: { outcome: "unknown" }, supersededBy: { headSha: target, targetHeadSha: target, observedAt: recovery.requestedAt } }, { phase: "done" }, { reviewsDigest: "bad" }, { requestedAt: "bad" }, { baselineRunIds: ["100", "100"] },
    { lease: { ...recovery.lease, changeNumber: 8 } },
    { lease: { ...recovery.lease, repository: { ...worker.repository, projectPath: "other/repo" } } },
    { close: { outcome: "confirmed" } }, { close: { outcome: "done" } }, { runs: [] },
    { phase: "closed" }, { phase: "waiting", reopen: undefined }, { phase: "waiting", reopen: { outcome: "unknown" } },
    { phase: "closing" }, { baselineRunIds: ["200"] },
    ...[{ createdAt: "2026-12-01T23:59:59Z" }, { eligible: false }, { event: "workflow_dispatch" }, { pullRequestNumber: 8 },
      { headSha: target }, { targetHeadSha: source }].map(patch => ({ runs: [{ ...admission.runs[0], ...patch }] })),
  ])("rejects invalid recovery unlock evidence: %j", patch => {
    expect(() => parseCiAdmissionRecovery({ ...recovery, ...patch }, worker)).toThrow();
  });

  it("binds saved work by content across persistence and ignores object key order", () => {
    const saved = { ...worker, pendingContinuation: { id: "33333333-3333-4333-8333-333333333333", message: "Retain this message." },
      ciRepair: { phase: "blocked" as const, attempts: 1, attemptedHeads: [source], reason: "Retain the failure.", diagnosticStatus: "unavailable" as const } };
    expect(ciAdmissionBindings([saved])).toBe(ciAdmissionBindings(parseWorkers([saved])));
    expect(ciAdmissionBindings([saved])).not.toBe(ciAdmissionBindings([{ ...saved, pendingContinuation: { ...saved.pendingContinuation, message: "Changed" } }]));
    expect(ciAdmissionBindings([saved])).toBe(ciAdmissionBindings([{ ...saved, error: "New observation" }]));
  });
});
