// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeCiAdmission, ForgeCiAdmissionRecovery, ForgeWorker } from "@cloudx/shared";
import { ForgeCiAdmissionPanel } from "./ForgeCiAdmissionPanel.js";

const source = "a".repeat(40);
const target = "b".repeat(40);
const other = "c".repeat(40);
const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "owner/repo" };
const admission: ForgeCiAdmission = {
  state: "validation_only", reason: "No eligible PR event was observed.", action: "Request PR-associated CI for the required gate.",
  sourceHeadSha: source, targetHeadSha: target,
  gates: [{ context: "Required verification", appId: 15368, state: "missing" }],
  runs: [{ runId: "100", runAttempt: 1, event: "workflow_dispatch", headSha: source, status: "completed", conclusion: "success",
    url: "https://github.com/owner/repo/actions/runs/100", checkSuiteId: "200", createdAt: "2026-12-02T00:00:00Z", eligible: false }],
};
const worker: ForgeWorker = {
  id: "issue-worker", kind: "issue", number: 352, title: "Recover PR CI", repository, baseBranch: "main", branch: "fix/ci", templateId: "worker",
  status: "paused", changeNumber: 350, headSha: source, ciAdmission: admission, autoPost: false,
  startedAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
};
const recovery: ForgeCiAdmissionRecovery = {
  id: "recovery", requestedAt: "2026-12-02T00:00:00Z", quiescentAt: "2026-12-02T00:00:00Z",
  lease: { repository, changeNumber: 350, headSha: source, targetHeadSha: target, headBranch: "fix/ci", baseBranch: "main" },
  bindingsDigest: "d".repeat(64), reviewsDigest: "e".repeat(64), baselineRunIds: ["100"], phase: "closed",
  close: { outcome: "confirmed" }, reopen: { outcome: "unknown" }, runs: [], reason: "Inspect the uncertain reopen before continuing.",
};

let root: Root;
let container: HTMLDivElement;
const onRecover = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren(); vi.clearAllMocks(); vi.unstubAllGlobals();
});
async function render(current: ForgeWorker = worker, disabled = false) {
  await act(async () => root.render(createElement(ForgeCiAdmissionPanel, { worker: current, disabled, onRecover })));
}
function button(label = "Close and reopen PR for CI") {
  return [...container.querySelectorAll("button")].find(button => button.textContent === label);
}
async function approve() { await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()); }

describe("PR CI admission", () => {
  it("renders nothing without admission evidence or a recorded operation", async () => {
    await render({ ...worker, ciAdmission: undefined });
    expect(container.textContent).toBe("");
  });

  it("shows the exact gate, publisher and pinned source while distinguishing manual success", async () => {
    await render();
    for (const text of [admission.reason, admission.action, source, target, "Required verification", "Publisher app #15368", "workflow_dispatch", "completed", "success", "Validation-only runs cannot satisfy the required PR gate."])
      expect(container.textContent).toContain(text);
    const run = container.querySelector("a")!;
    expect(run.getAttribute("href")).toBe(admission.runs[0].url);
    expect(run.textContent).toBe("Run #100 · Attempt 1");
    expect(run.rel).toBe("noreferrer");
    expect(button()?.disabled).toBe(true);
  });

  it("requires visible approval and sends the exact displayed source and target once", async () => {
    await render();
    expect(container.querySelector("label")?.textContent).toContain("I approve closing and reopening PR #350 once. Keep the loop paused.");
    await act(async () => button()!.click());
    expect(onRecover).not.toHaveBeenCalled();
    await approve();
    expect(button()?.disabled).toBe(false);
    await act(async () => button()!.click());
    expect(onRecover).toHaveBeenCalledExactlyOnceWith("recover", source, target);
    expect(container.querySelector<HTMLInputElement>("input")?.checked).toBe(false);
    expect(button()?.disabled).toBe(true);
    await act(async () => button()!.click());
    expect(onRecover).toHaveBeenCalledOnce();
  });

  it("disables approval and the action while the parent is busy", async () => {
    await render(); await approve(); await render(worker, true);
    expect(container.querySelector<HTMLInputElement>("input")?.disabled).toBe(true);
    expect(button()?.disabled).toBe(true);
    await act(async () => button()!.click());
    expect(onRecover).not.toHaveBeenCalled();
  });

  it.each([
    { label: "worker selection", current: { ...worker, id: "another-worker" } },
    { label: "PR number", current: { ...worker, changeNumber: 351 } },
    { label: "source", current: { ...worker, headSha: other, ciAdmission: { ...admission, sourceHeadSha: other } } },
    { label: "target", current: { ...worker, ciAdmission: { ...admission, targetHeadSha: other } } },
    { label: "branch", current: { ...worker, branch: "fix/other" } },
  ])("clears approval when $label changes", async ({ current }) => {
    await render(); await approve();
    await render(current);
    expect(container.querySelector<HTMLInputElement>("input")?.checked).toBe(false);
    expect(button()?.disabled).toBe(true);
    await act(async () => button()!.click());
    expect(onRecover).not.toHaveBeenCalled();
  });

  it("keeps approval during an unchanged identity refresh", async () => {
    await render(); await approve();
    await render({ ...worker, ciAdmission: { ...admission, reason: "Still waiting for the same gate." } });
    expect(container.querySelector<HTMLInputElement>("input")?.checked).toBe(true);
    expect(button()?.disabled).toBe(false);
  });

  it.each([
    { label: "review worker", current: { ...worker, kind: "review" as const } },
    { label: "GitLab worker", current: { ...worker, repository: { ...repository, provider: "gitlab" as const } } },
    { label: "running loop", current: { ...worker, status: "running" as const } },
    { label: "stopped loop", current: { ...worker, status: "stopped" as const } },
    { label: "missing PR", current: { ...worker, changeNumber: undefined } },
    { label: "missing source", current: { ...worker, headSha: undefined } },
    { label: "moved source", current: { ...worker, headSha: other } },
    { label: "missing target", current: { ...worker, ciAdmission: { ...admission, targetHeadSha: "" } } },
    { label: "eligible CI", current: { ...worker, ciAdmission: { ...admission, state: "eligible" as const } } },
    { label: "unknown evidence", current: { ...worker, ciAdmission: { ...admission, state: "unknown" as const } } },
    { label: "pending merge", current: { ...worker, mergeAttempted: true as const } },
    { label: "pending publication", current: { ...worker, pendingPublication: { repliedDiscussionIds: [], report: { kind: "issue" as const, title: "Change", body: "Summary", resolvedDiscussionIds: [], discussionReplies: [] } } } },
  ])("does not offer initial recovery for $label", async ({ current }) => {
    await render(current);
    expect(button()).toBeUndefined();
    expect(container.querySelector("input")).toBeNull();
    expect(onRecover).not.toHaveBeenCalled();
  });

  it("shows the pause instruction before approval for an active issue loop", async () => {
    await render({ ...worker, status: "running" });
    expect(container.textContent).toContain("Pause the issue worker before approving CI recovery.");
  });

  it("allows missing CI recovery and identifies an unrestricted gate publisher", async () => {
    await render({ ...worker, ciAdmission: { ...admission, state: "missing", runs: [], gates: [{ context: "Required gate", state: "unknown" }] } });
    expect(container.textContent).toContain("PR CI missing");
    expect(container.textContent).toContain("Any publisher allowed");
    expect(button()?.disabled).toBe(true);
  });

  it.each(["workflow_dispatch", "workflow_run", "schedule", "repository_dispatch"])("identifies a known ineligible %s run as validation only", async event => {
    await render({ ...worker, ciAdmission: { ...admission, state: "unknown", runs: [{ ...admission.runs[0], event }] } });
    expect(container.textContent).toContain("Validation only; cannot satisfy the PR gate");
    expect(container.textContent).not.toContain("PR eligibility unconfirmed");
  });

  it.each(["pull_request", "pull_request_target", "pull_request_review", "push", "deployment", "deployment_status", "unrecognized_event"])("keeps %s eligibility unconfirmed when its binding is absent", async event => {
    await render({ ...worker, ciAdmission: { ...admission, state: "unknown", runs: [{ ...admission.runs[0], event }] } });
    expect(container.textContent).toContain("PR eligibility unconfirmed");
    expect(container.textContent).not.toContain("Validation only; cannot satisfy the PR gate");
  });

  it.each(["closing", "closed", "reopening", "waiting", "blocked"] as const)("shows recorded %s recovery and reconciles its original lease without a second start", async phase => {
    await render({ ...worker, headSha: other, ciAdmission: { ...admission, state: "unknown", sourceHeadSha: other }, ciAdmissionRecovery: { ...recovery, phase } });
    expect(container.textContent).toContain(`Recorded recovery · ${phase}`);
    expect(container.textContent).toContain("Close: confirmed · Reopen: unknown");
    expect(container.textContent).toContain("reviews and saved continuations stay unchanged");
    expect(container.textContent).toContain("Source fix/ci");
    expect(container.textContent).toContain(source);
    expect(container.textContent).toContain(target);
    expect(container.textContent).toContain(recovery.reason);
    expect(button()).toBeUndefined();
    expect(container.querySelector("input")).toBeNull();
    await act(async () => button("Reconcile CI admission")!.click());
    expect(onRecover).toHaveBeenCalledExactlyOnceWith("reconcile", source, target);
  });

  it.each([true, false])("reconciles a stopped waiting recovery at its original lease without delivering saved answers (live admission=%s)", async liveAdmission => {
    await render({ ...worker, status: "stopped", headSha: other,
      ciAdmission: liveAdmission ? { ...admission, state: "unknown", sourceHeadSha: other } : undefined,
      ciAdmissionRecovery: { ...recovery, phase: "waiting", close: { outcome: "confirmed" }, reopen: { outcome: "confirmed" }, runs: [] },
      pendingContinuation: { message: "Saved answer", humanRequests: [{ requestId: "question", submissionId: "answer", scopeKey: "scope" }] },
    });
    expect(button("Reconcile CI admission")?.disabled).toBe(false);
    expect(container.textContent).toContain("Reconciliation leaves the loop paused.");
    expect(container.textContent).toContain("Saved answers require an explicit Retry continuation after recovery settles.");
    expect(button()).toBeUndefined();
    expect(container.querySelector("input")).toBeNull();
    await act(async () => button("Reconcile CI admission")!.click());
    expect(onRecover).toHaveBeenCalledExactlyOnceWith("reconcile", source, target);
  });

  it.each(["paused", "stopped"] as const)("retains an observed CI event as historical evidence for a %s worker after normal work changes without reconciliation", async status => {
    const observed: ForgeCiAdmissionRecovery = { ...recovery, phase: "observed", close: { outcome: "confirmed" }, reopen: { outcome: "confirmed" }, reason: undefined,
      runs: [{ ...admission.runs[0], event: "pull_request", eligible: true, targetHeadSha: target, pullRequestNumber: 350 }],
    };
    await render({ ...worker, status, ciAdmissionRecovery: observed, pendingContinuation: { message: "Saved follow-up" } });
    await render({ ...worker, status, ciAdmissionRecovery: observed, pendingContinuation: undefined });
    expect(container.textContent).toContain("Recorded recovery · observed");
    expect(container.textContent).toContain("historical evidence");
    expect(container.textContent).toContain("Normal workflow actions are available.");
    expect(container.textContent).toContain("Run #100 · Attempt 1");
    expect(container.textContent).toContain("pull_request");
    expect(container.textContent).toContain(source);
    expect(container.textContent).toContain(target);
    expect(container.textContent).not.toContain("Keep the loop paused.");
    expect(button()).toBeUndefined();
    expect(button("Reconcile CI admission")).toBeUndefined();
    expect(onRecover).not.toHaveBeenCalled();
  });

  it("shows recorded run identity and close-only outcomes when live admission is absent", async () => {
    await render({ ...worker, ciAdmission: undefined, ciAdmissionRecovery: { ...recovery, reopen: undefined, reason: undefined,
      runs: [{ ...admission.runs[0], runId: "101", runAttempt: 2, event: "pull_request", eligible: true, status: "queued", conclusion: undefined,
        targetHeadSha: target, pullRequestNumber: 350, url: "https://github.com/owner/repo/actions/runs/101" }],
    } });
    for (const text of ["Reopen: not requested", "Run #101 · Attempt 2", "pull_request", "queued", "PR-associated CI", "Suite 200", "PR #350"])
      expect(container.textContent).toContain(text);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://github.com/owner/repo/actions/runs/101");
    expect(button("Reconcile CI admission")).toBeDefined();
  });

  it.each(["paused", "stopped"] as const)("disables recorded reconciliation when busy in a %s issue loop", async status => {
    await render({ ...worker, status, ciAdmissionRecovery: recovery }, true);
    expect(button("Reconcile CI admission")?.disabled).toBe(true);
    await render({ ...worker, ciAdmissionRecovery: recovery, status: "awaiting_review" });
    expect(button("Reconcile CI admission")).toBeUndefined();
    expect(container.textContent).toContain("Pause the issue worker before reconciling CI admission.");
    await render({ ...worker, ciAdmissionRecovery: recovery, kind: "review" });
    expect(button("Reconcile CI admission")).toBeUndefined();
  });

  it.each([
    { status: "paused" as const, mergeAttempted: true as const },
    { status: "stopped" as const, mergeAttempted: true as const },
    { status: "paused" as const, pendingPublication: { repliedDiscussionIds: [], report: { kind: "issue" as const, title: "Change", body: "Summary", resolvedDiscussionIds: [], discussionReplies: [] } } },
    { status: "stopped" as const, pendingPublication: { repliedDiscussionIds: [], report: { kind: "issue" as const, title: "Change", body: "Summary", resolvedDiscussionIds: [], discussionReplies: [] } } },
  ])("blocks reconciliation while publication or merge work is pending: %j", async pending => {
    await render({ ...worker, ciAdmissionRecovery: recovery, ...pending });
    expect(button("Reconcile CI admission")?.disabled).toBe(true);
    expect(container.textContent).toContain("Finish pending publication or merge work before reconciling CI admission.");
    await act(async () => button("Reconcile CI admission")!.click());
    expect(onRecover).not.toHaveBeenCalled();
  });
  it.each(["paused", "stopped"] as const)("shows the superseding source and target for a %s worker while retaining the original operation without offering another mutation", async status => {
    await render({ ...worker, status, ciAdmissionRecovery: { ...recovery, phase: "superseded", supersededBy: { headSha: source, targetHeadSha: other, observedAt: recovery.requestedAt } } });
    expect(container.textContent).toContain("Recorded recovery · superseded");
    expect(container.textContent).toContain("Current source");
    expect(container.textContent).toContain("Current target");
    expect(container.textContent).toContain(other);
    expect(container.textContent).toContain(target);
    expect(container.textContent).toContain("sync or re-review");
    expect(button()).toBeUndefined();
    expect(button("Reconcile CI admission")).toBeUndefined();
    expect(onRecover).not.toHaveBeenCalled();
  });

});
