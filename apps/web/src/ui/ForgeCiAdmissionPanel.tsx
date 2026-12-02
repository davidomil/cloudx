import { useState } from "react";
import { isSettledCiAdmissionRecovery } from "@cloudx/shared";
import type { ForgeCiAdmissionRun, ForgeWorker } from "@cloudx/shared";
import { ControlButton } from "./Control.js";

interface ForgeCiAdmissionPanelProps {
  worker: ForgeWorker;
  disabled: boolean;
  onRecover: (action: "recover" | "reconcile", headSha: string, targetHeadSha: string) => void;
}

export function ForgeCiAdmissionPanel(props: ForgeCiAdmissionPanelProps) {
  const { worker } = props;
  if (!worker.ciAdmission && !worker.ciAdmissionRecovery) return null;
  const identity = JSON.stringify([
    worker.id, worker.repository.provider, worker.repository.apiUrl, worker.repository.projectPath,
    worker.changeNumber, worker.headSha, worker.branch, worker.baseBranch,
    worker.ciAdmission?.sourceHeadSha, worker.ciAdmission?.targetHeadSha, worker.ciAdmissionRecovery?.id,
  ]);
  return <CiAdmissionDetails key={identity} {...props} />;
}

function CiAdmissionDetails({ worker, disabled, onRecover }: ForgeCiAdmissionPanelProps) {
  const [acknowledged, setAcknowledged] = useState(false);
  const admission = worker.ciAdmission;
  const recovery = worker.ciAdmissionRecovery;
  const issue = worker.kind === "issue" && worker.repository.provider === "github";
  const missing = admission && ["missing", "validation_only"].includes(admission.state);
  const canRecover = issue && worker.status === "paused" && worker.changeNumber && worker.headSha && missing &&
    admission.sourceHeadSha === worker.headSha && admission.targetHeadSha && !worker.pendingPublication && !worker.mergeAttempted && !recovery;

  return <section className="forge-ci-admission" aria-label="PR CI admission">
    <h4>PR CI admission</h4>
    {admission ? <>
      <p role="status"><strong>{admission.state === "validation_only" ? "Validation only" : admission.state === "missing" ? "PR CI missing" : admission.state === "eligible" ? "PR CI admitted" : "PR CI evidence unknown"}</strong> · {admission.reason}</p>
      <p>{admission.action}</p>
      <p className="forge-muted">Source <code>{admission.sourceHeadSha}</code> · Target <code>{admission.targetHeadSha}</code></p>
      {admission.gates.length ? <ul aria-label="Required PR gates">{admission.gates.map(gate => <li key={`${gate.context}:${gate.appId ?? "unknown"}`}>
        <strong>{gate.context}</strong> · {gate.state}{gate.appId !== undefined ? ` · Publisher app #${gate.appId}` : " · Any publisher allowed"}
      </li>)}</ul> : null}
      {admission.state === "validation_only" ? <p>Validation-only runs cannot satisfy the required PR gate.</p> : null}
      <AdmissionRuns runs={admission.runs} />
    </> : null}
    {recovery ? <div aria-label="Recorded CI recovery">
      <p role="status"><strong>Recorded recovery · {recovery.phase}</strong></p>
      <p>Close: {recovery.close.outcome} · Reopen: {recovery.reopen?.outcome ?? "not requested"}</p>
      <p className="forge-muted">{recovery.lease.repository.projectPath} · PR #{recovery.lease.changeNumber}</p>
      <p className="forge-muted">Source {recovery.lease.headBranch} <code>{recovery.lease.headSha}</code> · Target {recovery.lease.baseBranch} <code>{recovery.lease.targetHeadSha}</code></p>
      <p>{isSettledCiAdmissionRecovery(recovery) ? "Reviews and saved continuations were verified during recovery. This receipt is retained as historical evidence." : "Forge verifies that reviews and saved continuations stay unchanged. Reconciliation leaves the loop paused. Saved answers require an explicit Retry continuation after recovery settles."}</p>
      {recovery.supersededBy ? <p className="forge-muted">Current source <code>{recovery.supersededBy.headSha}</code> · Current target <code>{recovery.supersededBy.targetHeadSha}</code></p> : null}
      {recovery.reason ? <p className="forge-notice">{recovery.reason}</p> : null}
      <AdmissionRuns runs={recovery.runs} />
      {isSettledCiAdmissionRecovery(recovery) ? <p>{recovery.phase === "superseded" ? "The original operation is retained. Inspect and sync or re-review the current request." : "PR-associated CI was observed. Normal workflow actions are available."}</p> : issue && ["paused", "stopped"].includes(worker.status) ? <>
        {worker.pendingPublication || worker.mergeAttempted ? <p>Finish pending publication or merge work before reconciling CI admission.</p> : null}
        <ControlButton size="compact" disabled={disabled || Boolean(worker.pendingPublication || worker.mergeAttempted)} onClick={() => onRecover("reconcile", recovery.lease.headSha, recovery.lease.targetHeadSha)}>Reconcile CI admission</ControlButton>
      </> : <p>Pause the issue worker before reconciling CI admission.</p>}
    </div> : canRecover ? <>
      <p>Close and reopen PR #{worker.changeNumber} once to request PR-associated CI. The server verifies the source, target, reviews, and saved continuations before continuing.</p>
      <label><input type="checkbox" checked={acknowledged} disabled={disabled} onChange={event => setAcknowledged(event.target.checked)} /> I approve closing and reopening PR #{worker.changeNumber} once. Keep the loop paused.</label>
      <div className="forge-actions"><ControlButton size="compact" disabled={disabled || !acknowledged} onClick={() => {
        if (!acknowledged || disabled) return;
        setAcknowledged(false);
        onRecover("recover", admission.sourceHeadSha, admission.targetHeadSha);
      }}>Close and reopen PR for CI</ControlButton></div>
    </> : issue && missing ? <p>{worker.status !== "paused" ? "Pause the issue worker before approving CI recovery." : "CI recovery requires a verified current source and target with no pending publication or merge."}</p> : null}
  </section>;
}

function AdmissionRuns({ runs }: { runs: ForgeCiAdmissionRun[] }) {
  return runs.length ? <ul aria-label="CI run evidence">{runs.map(run => <li key={`${run.runId}:${run.runAttempt}`}>
    <a href={run.url} target="_blank" rel="noreferrer">Run #{run.runId} · Attempt {run.runAttempt}</a> · {run.event} · {run.status}{run.conclusion ? ` · ${run.conclusion}` : ""}
    <span>{run.eligible ? " · PR-associated CI" : ["workflow_dispatch", "workflow_run", "schedule", "repository_dispatch"].includes(run.event)
      ? " · Validation only; cannot satisfy the PR gate" : " · PR eligibility unconfirmed"}</span>
    <p className="forge-muted">Source <code>{run.headSha}</code>{run.targetHeadSha ? <> · Target <code>{run.targetHeadSha}</code></> : null} · Suite {run.checkSuiteId}{run.pullRequestNumber ? ` · PR #${run.pullRequestNumber}` : ""}</p>
  </li>)}</ul> : null;
}
