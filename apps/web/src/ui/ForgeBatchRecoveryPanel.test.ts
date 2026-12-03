// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeBatchRecoveryPreview, ForgeWorker } from "@cloudx/shared";
import { ForgeBatchRecoveryPanel } from "./ForgeBatchRecoveryPanel.js";

const source = "a".repeat(40), subsetHead = "b".repeat(40);
const completed = { number: 303, status: "completed" as const, changes: "Updater fix committed.", validation: "Updater regression passes.", implementation: { commits: [subsetHead], dependsOn: [] } };
const blocked = { number: 304, status: "unfinished" as const, changes: "ADR proposed.", validation: "Implementation pending.", blocker: "The ADR needs explicit approval.", blockerKind: "decision" as const, implementation: { commits: [source], dependsOn: [303] } };
const issue = (number: number) => ({ number, title: `Issue ${number}`, url: `https://github.com/cloudx/example/issues/${number}`, state: "open" as const });
const worker: ForgeWorker = {
  id: "batch-worker", kind: "issue", number: 303, title: "Improvements", status: "failed", repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "cloudx/example" },
  repositoryPath: "/repo", worktreePath: "/repo/worker", branch: "forge/worker", baseBranch: "main", templateId: "worker", autoPost: false, startedAt: "2026-12-03", updatedAt: "2026-12-03", attemptId: "attempt", headSha: source,
  batch: { issues: [issue(303), issue(304)], results: [completed, blocked] },
  completion: { attemptId: "attempt", deadlineAt: "2026-12-03", turn: { workerId: "batch-worker", attemptId: "attempt", threadId: "thread", turnId: "turn", status: "completed" },
    report: { kind: "issue", title: "Partial result", body: "One member remains unfinished.", discussionReplies: [], resolvedDiscussionIds: [], handoff: { headSha: source, status: "needs_work", retainedPaths: ["notes/reproduction.txt"], retainedEvidencePaths: ["test-results/acceptance.log"], details: "Keep the full acceptance evidence." } } },
};
const preview: ForgeBatchRecoveryPreview = {
  token: "selection-token", attemptId: "attempt", headSha: source, baseSha: "c".repeat(40), selectedHeadSha: subsetHead,
  selectedNumbers: [303], deferredNumbers: [304], selectedPaths: ["updater.ts"], deferredPaths: ["docs/adr.md"], retainedPaths: ["notes/reproduction.txt"], retainedEvidencePaths: ["test-results/acceptance.log"],
  commits: [{ sha: subsetHead, parents: ["c".repeat(40)], paths: ["updater.ts"] }, { sha: source, parents: [subsetHead], paths: ["docs/adr.md"] }], results: [completed, blocked], blockers: [],
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

function fixture(current = worker, selection = preview) {
  const request = vi.fn(async (hook: string) => hook === "forge.batch.previewRecovery" ? { preview: selection } : { worker: current });
  const runAction = vi.fn(async (work: () => Promise<unknown>) => { await work(); return true; });
  const props = { worker: current, workers: [current], disabled: false, placement: { windowId: "window", paneId: "pane" }, request: request as Parameters<typeof ForgeBatchRecoveryPanel>[0]["request"], runAction };
  return { props, request, runAction };
}
async function render(props: Parameters<typeof ForgeBatchRecoveryPanel>[0]) { await act(async () => root.render(createElement(ForgeBatchRecoveryPanel, props))); }
function button(name: string) {
  const found = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === name);
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
async function click(name: string) { await act(async () => button(name).click()); }
async function select() { await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()); }

describe("Forge batch recovery", () => {
  it("shows exact member blockers, classifications, implementation, dependencies and needs-work evidence", async () => {
    const current = { ...worker, batch: { issues: [issue(303), issue(304), issue(305), issue(306), issue(307), issue(308)], results: [completed, blocked,
      { ...blocked, number: 305, blockerKind: "implementation" as const, blocker: "Preserve the editable goal draft." },
      { ...blocked, number: 306, blockerKind: "capability" as const, blocker: "Exact-profile runtime unavailable." },
      { ...blocked, number: 307, blockerKind: undefined, blocker: "Saved failure has no classification." },
      { ...blocked, number: 308, blockerKind: "execution" as const, blocker: "The owned execution failed." }] } };
    await render(fixture(current).props);
    for (const text of ["Last report: completed", "Last report: unfinished", "Waiting for a decision", blocked.blocker, "Remaining implementation", "External capability dependency", "Execution failure", "Unclassified blocker", source, subsetHead, "Dependencies: #303", "notes/reproduction.txt", "test-results/acceptance.log", "Keep the full acceptance evidence."]) expect(container.textContent).toContain(text);
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(button("Preview defer/split").disabled).toBe(true);
  });

  it("requires an explicit preview and forwards the pinned selection before a paused split", async () => {
    const test = fixture(); await render(test.props);
    await select(); await click("Preview defer/split");
    expect(test.request).toHaveBeenCalledWith("forge.batch.previewRecovery", { id: worker.id, numbers: [303] });
    expect(container.textContent).toContain("Subset files");
    expect(container.textContent).toContain("updater.ts");
    expect(container.textContent).toContain("docs/adr.md");
    expect(container.textContent).toContain("paused subset checkout");
    expect(container.textContent).toContain("does not publish or approve");
    await click("Split completed subset");
    expect(test.request).toHaveBeenCalledWith("forge.batch.split", { id: worker.id, token: preview.token, numbers: [303] });
    expect(container.querySelector('[aria-label="Batch split preview"]')).toBeNull();
  });

  it("shows concrete shared-commit dependencies and offers targeted separation instead of split", async () => {
    const reason = "Commit bbbbbbbb contains implementation for deferred issue #304.";
    const test = fixture(worker, { ...preview, blockers: [reason] }); await render(test.props);
    await select(); await click("Preview defer/split");
    expect(container.textContent).toContain(reason);
    expect(container.textContent).not.toContain("Split completed subset");
    await click("Continue to separate implementation");
    expect(test.request).toHaveBeenCalledWith("forge.batch.continueRecovery", { id: worker.id, purpose: "separate", windowId: "window", paneId: "pane" });
  });

  it("invalidates preview after selection or source identity changes", async () => {
    const test = fixture(); await render(test.props);
    await select(); await click("Preview defer/split"); await select();
    expect(container.querySelector('[aria-label="Batch split preview"]')).toBeNull();
    await select(); await click("Preview defer/split");
    await render({ ...test.props, worker: { ...worker, headSha: "d".repeat(40) } });
    expect(container.querySelector('[aria-label="Batch split preview"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
  });

  it.each([
    ["running", { status: "running" }],
    ["missing checkout", { worktreePath: undefined }],
    ["uncertain publication", { publicationState: "uncertain" }],
    ["saved continuation", { pendingContinuation: { id: "saved", message: "Keep this request." } }],
    ["native running", { completion: { ...worker.completion!, turn: { ...worker.completion!.turn!, status: "running" } } }],
    ["stale receipt", { completion: { ...worker.completion!, turn: { ...worker.completion!.turn!, attemptId: "previous" } } }],
    ["missing receipt", { completion: undefined }],
    ["unmatched report attempt", { completion: { ...worker.completion!, attemptId: "previous" } }],
    ["published request", { changeNumber: 12 }],
    ["rebase recovery", { rebaseRecovery: { branch: "forge/worker", baseBranch: "main", expectedHeadSha: source, originalHeadSha: source, targetHeadSha: subsetHead, phase: "reviewing" } }],
  ] as Array<[string, Partial<ForgeWorker>]>) ("protects recovery while %s", async (_, override) => {
    const test = fixture({ ...worker, ...override }); await render(test.props);
    expect(container.querySelector<HTMLFieldSetElement>("fieldset")!.disabled).toBe(true);
    expect(button("Preview defer/split").disabled).toBe(true);
    expect(container.querySelector('[role="status"]')!.textContent).toBeTruthy();
    expect(test.request).not.toHaveBeenCalled();
  });

  it("offers schema correction for a stale running receipt without declaring the native turn complete", async () => {
    const diagnostic = "issueResults[0].blocker: Incomplete batch issues must explain their blocker or remaining work";
    const current = { ...worker, completion: { ...worker.completion!, reportError: diagnostic, turn: { ...worker.completion!.turn!, status: "running" as const } } };
    const test = fixture(current); await render(test.props);
    expect(container.querySelector('[role="alert"]')!.textContent).toContain(diagnostic);
    expect(button("Correct report and continue").disabled).toBe(false);
    expect(button("Preview defer/split").disabled).toBe(true);
    await click("Correct report and continue");
    expect(test.request).toHaveBeenCalledWith("forge.batch.continueRecovery", { id: worker.id, purpose: "correct_report", windowId: "window", paneId: "pane" });
    expect(current.completion.turn.status).toBe("running");
  });

  it("offers the same schema correction for an individual issue report", async () => {
    const diagnostic = "issueResults[0].blocker: provide the structured blocker";
    const current = { ...worker, batch: undefined, completion: { ...worker.completion!, report: undefined, reportError: diagnostic } };
    const test = fixture(current); await render(test.props);
    expect(button("Correct report and continue").disabled).toBe(false);
    await click("Correct report and continue");
    expect(test.request).toHaveBeenCalledWith("forge.batch.continueRecovery", { id: worker.id, purpose: "correct_report", windowId: "window", paneId: "pane" });
  });

  it("holds one preview request while it is pending and ignores its response after the source changes", async () => {
    let finish!: (value: { preview: ForgeBatchRecoveryPreview }) => void;
    const request = vi.fn(() => new Promise<{ preview: ForgeBatchRecoveryPreview }>(resolve => { finish = resolve; }));
    const test = fixture();
    const props = { ...test.props, request: request as Parameters<typeof ForgeBatchRecoveryPanel>[0]["request"] };
    await render(props); await select();
    await act(async () => { button("Preview defer/split").click(); button("Preview defer/split").click(); });
    expect(request).toHaveBeenCalledOnce();
    expect(button("Preview defer/split").disabled).toBe(true);
    await render({ ...props, worker: { ...worker, headSha: "d".repeat(40) } });
    await act(async () => finish({ preview }));
    expect(container.querySelector('[aria-label="Batch split preview"]')).toBeNull();
  });

  it("preserves original member results and source pointers on both split records", async () => {
    const recovery = { id: "recovery", role: "subset" as const, peerWorkerId: "retained-worker", sourceAttemptId: "attempt", sourceHeadSha: source, selectedHeadSha: subsetHead, validatedHeadSha: "d".repeat(40), originalIssues: worker.batch!.issues, originalResults: worker.batch!.results! };
    const current = { ...worker, status: "paused" as const, batch: { issues: [issue(303)], results: [completed], recovery } };
    const test = fixture(current); await render(test.props);
    expect(container.textContent).toContain("retained-worker");
    expect(container.textContent).toContain(`Independently validated subset commit ${"d".repeat(40)}`);
    expect(container.textContent).toContain("requires independent validation");
    expect(container.textContent).toContain(blocked.blocker);
    expect(container.querySelector('[aria-label="Defer or split blocked work"]')).toBeNull();
    await render({ ...test.props, worker: { ...current, batch: { ...current.batch, recovery: { ...recovery, role: "retained" } } } });
    expect(container.textContent).toContain("Stop preserves issue ownership");
  });
});
