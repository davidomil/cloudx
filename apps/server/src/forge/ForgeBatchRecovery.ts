import { createHash } from "node:crypto";
import type { ForgeBatchRecoveryHistory, ForgeBatchRecoveryPreview, ForgeWorker } from "@cloudx/shared";

/** A partition is a fully attributed, independent prefix, never a guessed patch. */
export function previewBatchRecovery(worker: ForgeWorker, history: ForgeBatchRecoveryHistory, numbers: number[]): ForgeBatchRecoveryPreview {
  const issues = worker.batch!.issues;
  const results = worker.batch!.results ?? [];
  const selected = new Set(numbers);
  const blockers: string[] = [];
  if (!numbers.length || selected.size !== numbers.length || numbers.some(number => !issues.some(issue => issue.number === number)))
    throw new Error("Select unique completed members of this batch.");
  if (numbers.length === issues.length) throw new Error("A split must retain at least one deferred member.");
  if (results.length !== issues.length || issues.some(issue => !results.some(result => result.number === issue.number)))
    blockers.push("The batch needs one valid result for every member before it can split. Correct the report and continue.");
  const selectedNumbers = issues.filter(issue => selected.has(issue.number)).map(issue => issue.number);
  const deferredNumbers = issues.filter(issue => !selected.has(issue.number)).map(issue => issue.number);
  const owners = new Map<string, number[]>();
  for (const result of results) {
    if (selected.has(result.number) && result.status !== "completed") blockers.push(`Issue #${result.number} is ${result.status}; it cannot be selected for publication.`);
    if (!result.implementation) blockers.push(`Issue #${result.number} needs explicit implementation.commits and implementation.dependsOn. Continue to map or separate its implementation.`);
    for (const dependency of result.implementation?.dependsOn ?? []) {
      if (selected.has(result.number) && !selected.has(dependency)) blockers.push(`Issue #${result.number} depends on deferred issue #${dependency}. Keep them together or separate the dependency.`);
    }
    for (const sha of result.implementation?.commits ?? []) {
      const key = sha.toLowerCase();
      owners.set(key, [...(owners.get(key) ?? []), result.number]);
    }
  }
  const actual = new Set(history.commits.map(commit => commit.sha));
  for (const [sha, members] of owners) {
    if (!actual.has(sha)) blockers.push(`Declared commit ${sha} is outside the retained base-to-head history.`);
    if (members.length !== 1) blockers.push(`Commit ${sha} is shared by issues ${members.map(number => `#${number}`).join(", ")}. Separate that commit before splitting.`);
  }
  let deferredSeen = false;
  let selectedHeadSha: string | undefined;
  const selectedPaths = new Set<string>();
  const deferredPaths = new Set<string>();
  let parent = history.baseSha;
  for (const commit of history.commits) {
    if (commit.parents.length !== 1 || commit.parents[0] !== parent)
      blockers.push(`Commit ${commit.sha} is not part of a linear history. Continue to separate the selected work into a linear prefix.`);
    parent = commit.sha;
    const members = owners.get(commit.sha) ?? [];
    if (!members.length) blockers.push(`Commit ${commit.sha} has no issue owner. Continue to attribute it before splitting.`);
    const include = members.length === 1 && selected.has(members[0]!);
    if (include) {
      if (deferredSeen) blockers.push(`Selected commit ${commit.sha} follows deferred implementation. Continue to put independent completed commits first.`);
      selectedHeadSha = commit.sha;
    } else deferredSeen = true;
    for (const file of commit.paths) (include ? selectedPaths : deferredPaths).add(file);
  }
  if (!selectedHeadSha) blockers.push("The selected issues have no independent committed implementation.");
  for (const file of selectedPaths) if ([...deferredPaths].some(deferred => deferred === file || deferred.startsWith(`${file}/`) || file.startsWith(`${deferred}/`))) blockers.push(`File ${file} is changed by both selected and deferred commits. Continue to separate the shared implementation.`);
  const handoff = worker.completion?.report?.kind === "issue" ? worker.completion.report.handoff : undefined;
  const preview = {
    attemptId: worker.attemptId!, headSha: history.headSha, baseSha: history.baseSha,
    ...(selectedHeadSha ? { selectedHeadSha } : {}), selectedNumbers, deferredNumbers,
    selectedPaths: [...selectedPaths].sort(), deferredPaths: [...deferredPaths].sort(),
    commits: history.commits, results, retainedPaths: handoff?.retainedPaths ?? [],
    retainedEvidencePaths: handoff?.retainedEvidencePaths ?? [], blockers,
  };
  // Bind the selection to the entire persisted owner and report, not only HEAD.
  const token = createHash("sha256").update(JSON.stringify({ worker: { ...worker, updatedAt: undefined, activity: undefined }, preview })).digest("hex");
  return { token, ...preview };
}
