import { describe, expect, it } from "vitest";
import type { ForgeBatchRecoveryHistory, ForgeWorker } from "@cloudx/shared";
import { previewBatchRecovery } from "./ForgeBatchRecovery.js";
const sha = (letter: string) => letter.repeat(40);
function fixture() {
  const history: ForgeBatchRecoveryHistory = { baseSha: sha("a"), headSha: sha("c"), commits: [
    { sha: sha("b"), parents: [sha("a")], paths: ["fixed.ts", "deleted.ts"] },
    { sha: sha("c"), parents: [sha("b")], paths: ["unfinished.ts"] },
  ] };
  const worker = { id: "owner", attemptId: "attempt", updatedAt: "old", batch: {
    issues: [{ number: 303 }, { number: 304 }], results: [
      { number: 303, status: "completed", changes: "Fixed", validation: "Passes", implementation: { commits: [sha("b")], dependsOn: [] } },
      { number: 304, status: "blocked", changes: "Partial", validation: "Not run", blocker: "Approve design", implementation: { commits: [sha("c")], dependsOn: [] } },
    ] }, completion: { report: { kind: "issue", handoff: { retainedPaths: ["notes.txt"], retainedEvidencePaths: ["test-results/recovery"] } } },
  } as unknown as ForgeWorker;
  return { worker, history };
}
describe("Batch implementation partition", () => {
  it("previews exact issue, commit, deleted path and evidence scopes", () => {
    const { worker, history } = fixture();
    expect(previewBatchRecovery(worker, history, [303])).toMatchObject({ selectedHeadSha: sha("b"), selectedNumbers: [303], deferredNumbers: [304],
      selectedPaths: ["deleted.ts", "fixed.ts"], deferredPaths: ["unfinished.ts"], retainedPaths: ["notes.txt"], retainedEvidencePaths: ["test-results/recovery"], blockers: [] });
  });
  it.each([[], [303, 303], [399], [303, 304]].map(numbers => ({ numbers })))("rejects invalid selection $numbers", ({ numbers }) => {
    const { worker, history } = fixture();
    expect(() => previewBatchRecovery(worker, history, numbers)).toThrow(/Select|retain/);
  });
  it.each(["missing", "shared commit", "outside", "dependency", "shared path", "interleaved", "merge", "unfinished"])("blocks %s instead of guessing independence", reason => {
    const { worker, history } = fixture();
    const results = worker.batch!.results!;
    if (reason === "missing") results[0]!.implementation = undefined;
    if (reason === "shared commit") results[1]!.implementation!.commits.push(sha("b"));
    if (reason === "outside") results[0]!.implementation!.commits.push(sha("d"));
    if (reason === "dependency") results[0]!.implementation!.dependsOn.push(304);
    if (reason === "shared path") history.commits[1]!.paths.push("fixed.ts");
    if (reason === "interleaved") [results[0]!.implementation!.commits, results[1]!.implementation!.commits] = [[sha("c")], [sha("b")]];
    if (reason === "merge") history.commits[0]!.parents.push(sha("e"));
    if (reason === "unfinished") results[0]!.status = "unfinished";
    expect(previewBatchRecovery(worker, history, [303]).blockers.length).toBeGreaterThan(0);
  });
  it("allows an empty deferred implementation while preserving its decision blocker", () => {
    const { worker, history } = fixture();
    history.commits.pop(); history.headSha = sha("b");
    worker.batch!.results![1]!.implementation!.commits = [];
    expect(previewBatchRecovery(worker, history, [303])).toMatchObject({ headSha: sha("b"), selectedHeadSha: sha("b"), blockers: [] });
  });
  it("binds tokens to attempt, ownership, report and history but ignores dashboard timestamps", () => {
    const { worker, history } = fixture();
    const original = previewBatchRecovery(worker, history, [303]).token;
    worker.updatedAt = "new";
    expect(previewBatchRecovery(worker, history, [303]).token).toBe(original);
    worker.attemptId = "different";
    expect(previewBatchRecovery(worker, history, [303]).token).not.toBe(original);
    worker.attemptId = "attempt";
    worker.batch!.results![0]!.validation = "Changed validation";
    expect(previewBatchRecovery(worker, history, [303]).token).not.toBe(original);
  });
});
