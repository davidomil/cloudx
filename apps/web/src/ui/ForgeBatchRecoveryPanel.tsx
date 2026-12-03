import { useEffect, useRef, useState } from "react";
import { forgeWorkerContinuationBlocker } from "@cloudx/shared";
import type { ForgeBatchIssueResult, ForgeBatchRecoveryPreview, ForgeIssueBatch, ForgePlacement, ForgeWorker } from "@cloudx/shared";
import { ControlButton } from "./Control.js";

type Request = <T>(hook: string, input?: Record<string, unknown>) => Promise<T>;
type RunAction = (work: () => Promise<unknown>) => Promise<boolean>;

const blockerLabels = {
  decision: "Waiting for a decision",
  implementation: "Remaining implementation",
  capability: "External capability dependency",
  execution: "Execution failure",
};

export function ForgeBatchRecoveryPanel(props: {
  worker: ForgeWorker;
  workers: ForgeWorker[];
  disabled: boolean;
  request: Request;
  runAction: RunAction;
  placement: ForgePlacement;
}) {
  const { worker } = props;
  const completion = worker.completion;
  const identity = JSON.stringify([worker.id, worker.attemptId, worker.headSha, worker.status, worker.batch,
    completion?.attemptId, completion?.turn, completion?.reportError, completion?.report?.kind === "issue" ? completion.report.handoff : undefined]);
  return worker.batch || worker.completion?.reportError ? <BatchRecovery key={identity} {...props} /> : null;
}

function BatchRecovery({ worker, workers, disabled, request, runAction, placement }: Parameters<typeof ForgeBatchRecoveryPanel>[0]) {
  const [selected, setSelected] = useState<number[]>([]);
  const [preview, setPreview] = useState<ForgeBatchRecoveryPreview>();
  const [pending, setPending] = useState(false);
  const actionPending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const batch = worker.batch;
  const report = worker.completion?.report;
  const handoff = report?.kind === "issue" ? report.handoff : undefined;
  const results = batch?.results ?? [];
  const mixed = results.some(result => result.status === "completed") && results.some(result => result.status !== "completed");
  const recovery = batch?.recovery;
  const continuationBlocker = forgeWorkerContinuationBlocker(worker, workers);
  const ownershipBlocker = !worker.attemptId || !worker.worktreePath || worker.branch === undefined
    ? "The saved attempt and checkout identity are required. Recover the owned checkout before splitting."
    : undefined;
  const operationBlocker = worker.pendingPublication || worker.mergeAttempted || ["creating", "uncertain"].includes(worker.publicationState ?? "") || worker.mergeQueue?.outcome === "uncertain"
    ? "Reconcile the publication or merge outcome with Resume before batch recovery."
    : worker.pendingContinuation || worker.humanContinuation
      ? "Finish or cancel the saved continuation with its existing controls before batch recovery."
      : undefined;
  const receipt = worker.completion?.turn;
  const receiptBlocker = !receipt || receipt.workerId !== worker.id || receipt.attemptId !== worker.attemptId || receipt.status !== "completed"
    ? "A completed native receipt for this worker and attempt is required before splitting. Forge must verify that the owned execution is quiescent before recovery."
    : undefined;
  const splitStateBlocker = !["paused", "stopped", "failed"].includes(worker.status)
    ? "Pause or stop this batch before splitting."
    : worker.completion?.attemptId !== worker.attemptId || report?.kind !== "issue" || worker.completion?.reportError
      ? "Correct or continue this batch to obtain a valid report for the saved attempt before splitting."
      : worker.changeNumber || worker.publicationState || worker.publicationRecovery || worker.rebaseRecovery
        ? "Reconcile the existing publication or rebase before splitting."
        : worker.humanWait ? "Use Requests to answer and deliver the scoped decision before splitting." : undefined;
  const blocker = continuationBlocker ?? ownershipBlocker ?? operationBlocker ?? receiptBlocker ?? splitStateBlocker;
  const correctionBlocker = continuationBlocker ?? ownershipBlocker ?? operationBlocker;
  const unavailable = disabled || pending;

  async function act(operation: () => Promise<void>) {
    if (actionPending.current || disabled) return;
    actionPending.current = true;
    setPending(true);
    try { await runAction(operation); }
    finally { actionPending.current = false; if (mounted.current) setPending(false); }
  }

  return <section className="forge-batch-recovery" aria-label="Batch recovery">
    {batch ? <BatchMemberResults issues={batch.issues} results={results} /> : null}
    {handoff ? <section aria-label="Retained batch handoff">
      <p><strong>Saved handoff:</strong> {handoff.status} · <code>{handoff.headSha}</code></p>
      <p>{handoff.details}</p>
      <PathList title="Retained working paths" paths={handoff.retainedPaths} />
      <PathList title="Retained evidence" paths={handoff.retainedEvidencePaths ?? []} />
    </section> : null}
    {worker.completion?.reportError ? <section aria-label="Report correction">
      <p role="alert"><strong>Report rejected:</strong> {worker.completion.reportError}</p>
      <p>The original report, checkout and evidence stay preserved. Correct the structured fields in a new implementation turn.</p>
      <ControlButton size="compact" disabled={unavailable || !!correctionBlocker} title={correctionBlocker} onClick={() => void act(async () => {
        await request("forge.batch.continueRecovery", { id: worker.id, purpose: "correct_report", ...placement });
      })}>Correct report and continue</ControlButton>
      {correctionBlocker ?? receiptBlocker ? <p role="status">{correctionBlocker ?? receiptBlocker}</p> : null}
    </section> : null}
    {mixed && !recovery ? <section aria-label="Defer or split blocked work">
      <p><strong>Defer or split blocked work</strong></p>
      <p>Select completed members for an independent subset. Deferred members stay open and owned by this batch. Forge verifies checkout ownership and implementation dependencies during preview.</p>
      <fieldset disabled={unavailable || !!blocker}>
        <legend>Completed issues for the subset</legend>
        {results.filter(result => result.status === "completed").map(result => <label className="forge-recovery-selection" key={result.number}>
          <input type="checkbox" checked={selected.includes(result.number)} onChange={event => {
            setSelected(current => event.target.checked ? [...current, result.number] : current.filter(number => number !== result.number));
            setPreview(undefined);
          }} />
          Select issue #{result.number} for independent validation
        </label>)}
      </fieldset>
      {blocker ? <p role="status" className="forge-notice">{blocker}</p> : null}
      <ControlButton size="compact" disabled={unavailable || !!blocker || !selected.length} onClick={() => void act(async () => {
        setPreview(undefined);
        const response = await request<{ preview: ForgeBatchRecoveryPreview }>("forge.batch.previewRecovery", { id: worker.id, numbers: selected });
        if (mounted.current) setPreview(response.preview);
      })}>Preview defer/split</ControlButton>
      {preview ? <section aria-label="Batch split preview">
        <p>Source attempt <code>{preview.attemptId}</code> · Source commit <code>{preview.headSha}</code></p>
        <p><strong>Independent subset:</strong> {issueNumbers(preview.selectedNumbers)}</p>
        <p><strong>Deferred in original batch:</strong> {issueNumbers(preview.deferredNumbers)}</p>
        {preview.selectedHeadSha ? <p>Subset commit <code>{preview.selectedHeadSha}</code></p> : null}
        <PathList title="Subset files" paths={preview.selectedPaths} />
        <PathList title="Deferred files" paths={preview.deferredPaths} />
        <PathList title="Retained working paths" paths={preview.retainedPaths} />
        <PathList title="Retained evidence" paths={preview.retainedEvidencePaths} />
        <details><summary>Commit and dependency evidence</summary>
          <ul>{preview.commits.map(commit => <li key={commit.sha}><code>{commit.sha}</code><PathList title="Files" paths={commit.paths} /></li>)}</ul>
          {preview.results.map(result => <div key={result.number}><p><strong>{preview.selectedNumbers.includes(result.number) ? "Subset" : "Deferred"} issue #{result.number}</strong></p><Implementation result={result} /></div>)}
        </details>
        {preview.blockers.length ? <>
          <p><strong>Split blocked</strong></p>
          <ul className="forge-notice">{preview.blockers.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
          <ControlButton size="compact" disabled={unavailable || !!correctionBlocker} onClick={() => void act(async () => {
            await request("forge.batch.continueRecovery", { id: worker.id, purpose: "separate", ...placement });
          })}>Continue to separate implementation</ControlButton>
        </> : <>
          <p>The split creates a paused subset checkout. Resume or Continue that worker to validate its exact commit independently and submit a fresh handoff before normal publication. This action does not publish or approve any change.</p>
          <ControlButton tone="primary" size="compact" disabled={unavailable || !!blocker} onClick={() => void act(async () => {
            await request("forge.batch.split", { id: worker.id, token: preview.token, numbers: preview.selectedNumbers });
            if (mounted.current) { setPreview(undefined); setSelected([]); }
          })}>Split completed subset</ControlButton>
        </>}
      </section> : null}
      <p className="forge-muted">Use Requests for scoped decisions and answer delivery. A split or continuation does not approve a pending decision.</p>
    </section> : null}
    {recovery ? <section aria-label="Batch recovery history">
      <p><strong>{recovery.role === "subset" ? "Independent subset" : "Retained deferred batch"}</strong> · Recovery <code>{recovery.id}</code></p>
      <p>Related worker <code>{recovery.peerWorkerId}</code> · Source attempt <code>{recovery.sourceAttemptId}</code></p>
      <p>Original commit <code>{recovery.sourceHeadSha}</code> · Subset commit <code>{recovery.selectedHeadSha}</code></p>
      {recovery.validatedHeadSha ? <p>Independently validated subset commit <code>{recovery.validatedHeadSha}</code></p> : null}
      {recovery.role === "subset" ? <p>This subset requires independent validation and a fresh handoff before normal publication.</p> : <p>The original checkout, report, native conversation and evidence remain with this worker. Stop preserves issue ownership.</p>}
      <details><summary>Original batch and results</summary><BatchMemberResults issues={recovery.originalIssues} results={recovery.originalResults} /></details>
    </section> : null}
  </section>;
}

function issueNumbers(numbers: number[]) { return numbers.map(number => `#${number}`).join(", "); }

function PathList({ title, paths }: { title: string; paths: string[] }) {
  return paths.length ? <div><p><strong>{title}</strong></p><ul>{paths.map(path => <li key={path}><code>{path}</code></li>)}</ul></div> : null;
}

function Implementation({ result }: { result: ForgeBatchIssueResult }) {
  return result.implementation ? <div aria-label={`Implementation for issue #${result.number}`}>
    <p><strong>Implementation #{result.number}:</strong> {result.implementation.commits.length ? result.implementation.commits.map(commit => <code key={commit}>{commit} </code>) : "No commits recorded"}</p>
    <p><strong>Dependencies:</strong> {result.implementation.dependsOn.length ? issueNumbers(result.implementation.dependsOn) : "No issue dependencies recorded"}</p>
  </div> : <p className="forge-muted">Implementation mapping for #{result.number} has not been recorded.</p>;
}

function BatchMemberResults({ issues, results }: { issues: ForgeIssueBatch["issues"]; results: ForgeBatchIssueResult[] }) {
  return <section className="forge-batch-members" aria-label="Batch issues"><ul>{issues.map(issue => {
    const result = results.find(result => result.number === issue.number);
    return <li key={issue.number}>
      <a href={issue.url} target="_blank" rel="noreferrer">#{issue.number} {issue.title}</a>
      <span className="forge-muted"> · Issue {issue.state} · {result ? `Last report: ${result.status}` : "Work pending"}</span>
      {result ? <>
        <p><strong>Changes:</strong> {result.changes}</p>
        <p><strong>Validation:</strong> {result.validation}</p>
        {result.blocker ? <p className="forge-notice"><strong>{result.blockerKind ? blockerLabels[result.blockerKind] : "Unclassified blocker"}:</strong> {result.blocker}</p> : null}
        <Implementation result={result} />
      </> : null}
    </li>;
  })}</ul></section>;
}
