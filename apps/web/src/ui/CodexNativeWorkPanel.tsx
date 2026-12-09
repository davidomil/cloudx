import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { type CodexNativeWork, type RecoverTabRequest, type WorkspaceTab } from "@cloudx/shared";

import { ControlButton } from "./Control.js";
import { needsProviderAccessReview, ProviderAccessGuidance, ProviderIncidentDetails } from "./ProviderIncidentDetails.js";
import { nativeWorkPresentationKey, onOpenNativeWorkDetails, readNativeWorkPresentation, saveNativeWorkPresentation } from "./nativeWorkDetails.js";

export function CodexNativeWorkPanel({ tab, onRecover, onDismiss }: {
  tab: WorkspaceTab;
  onRecover?: (input: RecoverTabRequest) => Promise<void>;
  onDismiss?: () => void;
}) {
  const work = tab.nativeWork;
  return work ? <NativeWork key={JSON.stringify([tab.id, work.executionId, work.threadId])} tab={tab} work={work} onRecover={onRecover} onDismiss={onDismiss} /> : null;
}

function NativeWork({ tab, work, onRecover, onDismiss }: {
  tab: WorkspaceTab;
  work: CodexNativeWork;
  onRecover?: (input: RecoverTabRequest) => Promise<void>;
  onDismiss?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string>();
  const incidentResolved = Boolean(work.incidentResolvedByTurnId);
  const providerAccessStop = Boolean(work.lastError && needsProviderAccessReview(work.lastError));
  const recoveryFailed = work.recoveryStatus === "failed" && !incidentResolved;
  const needsAttention = tab.status === "failed" || work.goalStatus === "blocked" || work.turnStatus === "failed" || recoveryFailed;
  const recoveryPending = work.recoveryStatus === "awaiting_goal_resume" || work.recoveryStatus === "awaiting_turn" || work.recoveryStatus === "running";
  const presentationKey = nativeWorkPresentationKey(tab);
  const incidents = currentIncidents(tab, work);
  const [presentation, setPresentation] = useState(() => readNativeWorkPresentation(presentationKey));
  const dismissedIncidents = presentation.dismissedIncidents.filter(incident => incidents.includes(incident));
  if (dismissedIncidents.length !== presentation.dismissedIncidents.length) setPresentation({ ...presentation, dismissedIncidents });
  const visible = presentation.explicitOpen || Boolean(error) || incidents.some(incident => !dismissedIncidents.includes(incident));
  useEffect(() => saveNativeWorkPresentation(presentationKey, presentation), [presentationKey, presentation]);
  useEffect(() => onOpenNativeWorkDetails(presentationKey, () => setPresentation(current => ({ ...current, explicitOpen: true }))), [presentationKey]);
  const pending = useRef(false);
  const disposed = useRef(false);
  useEffect(() => {
    disposed.current = false;
    return () => { disposed.current = true; };
  }, []);

  const goalNeedsResume = work.goalStatus === "blocked" || work.recoveryStatus === "awaiting_goal_resume";
  const restartUnavailable = tab.ownerPluginId ? "This client belongs to a managed worker; use its owner's controls."
    : tab.status !== "running" || tab.recovery ? "Restore the terminal process before restarting native work."
    : work.tabId !== tab.id || !work.executionId.trim() || !work.threadId.trim() ? "The exact execution and conversation binding is unavailable."
    : !onRecover ? "Client recovery is unavailable in this view."
    : work.turnStatus === "running" ? "Wait for the running native turn to stop before restarting."
    : work.turnStatus !== "failed" && work.goalStatus !== "blocked" ? "A client restart is available after a failed native turn or blocked goal."
    : undefined;

  async function restart() {
    if (pending.current || submitted || recoveryPending || restartUnavailable || !onRecover) return;
    const request: RecoverTabRequest = { action: "restart-native", executionId: work.executionId, sessionId: work.threadId };
    const recover = onRecover;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await recover(request);
      if (!disposed.current) setSubmitted(true);
    } catch (failure) {
      if (!disposed.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      if (!disposed.current) setBusy(false);
    }
  }

  function closeDetails() {
    setPresentation({ explicitOpen: false, dismissedIncidents: incidents });
    setError(undefined);
    onDismiss?.();
  }

  if (!visible) return null;
  const heading = work.turnStatus === "running" ? "Native turn running"
    : providerAccessStop && !incidentResolved ? work.lastError?.classification === "unclassified" ? "Unclassified provider stop" : "Provider safety or access stop"
    : work.turnStatus === "failed" ? "Native turn failed"
    : recoveryFailed ? "Native recovery failed" : "Codex native work";
  return <section className="codex-native-work" aria-label={`Native work for ${tab.title}`} aria-busy={busy}>
    <div className="codex-native-heading">
      <h2>{needsAttention || work.lastError && !incidentResolved ? <AlertTriangle size={16} aria-hidden="true" /> : null}{heading}{work.goalStatus === "blocked" ? " · Goal blocked" : ""}</h2>
      <ControlButton size="compact" onClick={closeDetails}>Close native work details</ControlButton>
    </div>
    <p className="codex-native-status">Terminal process: {statusLabel(tab.status)} · Native turn: {work.turnStatus ? statusLabel(work.turnStatus) : "Not observed"} · Goal: {work.goalStatus ? statusLabel(work.goalStatus) : "Not observed"}</p>
    <div>
      {tab.status === "failed" ? <p role="alert">{tab.recovery?.message ?? tab.statusMessage ?? "The terminal process failed."}</p> : null}
      {work.recoveryStatus === "failed" && incidentResolved ? <p>Previous recovery attempt failed. A later native turn completed and resolved the provider incident.</p>
        : work.recoveryStatus ? <p role="status">{recoveryMessage(work.recoveryStatus)}</p> : null}
      {work.attachmentRejection ? <p role="alert">Attachment upload is too large ({work.attachmentRejection.encodedBytes.toLocaleString()} encoded bytes; limit {work.attachmentRejection.maxEncodedBytes.toLocaleString()}). Keep this client open. Press Up in the terminal to recall the editable goal draft, then resize or remove the image and submit again.</p> : null}
      {work.lastError ? <details open={!incidentResolved}>
        <summary>{incidentResolved ? "Resolved provider incident diagnostics" : work.lastError.kind === "retry" ? "Provider retry notice" : "Last terminal provider error"}</summary>
        <ProviderIncidentDetails incident={work.lastError} />
        {providerAccessStop ? <ProviderAccessGuidance /> : null}
      </details> : null}
      {needsAttention || recoveryPending || busy || submitted ? <>
        {providerAccessStop ? <p>After you resolve access with the provider, deliberately continue in this same terminal and saved conversation. Preparing resume only restarts the local client; it sends no prompt and does not confirm restored access. Recovery requires a subsequent completed native turn.</p>
          : <p>Restart only this client in the saved conversation and workspace. This resets local client transport state; it is not a proven fix for provider failures.</p>}
        {goalNeedsResume ? <p>{work.turnStatus === "running" ? "After the running turn finishes, enter " : "Enter "}<code>/goal resume</code> in this terminal to explicitly reactivate the saved goal with its existing objective, budget and token/time accounting. Conversation resume alone leaves a blocked goal inactive. Hiding these details does not require a restart or change the goal.</p>
          : work.recoveryStatus === "awaiting_turn" ? <p>Send your next message in this terminal. Recovery is confirmed after the native turn completes.</p> : null}
        <details><summary>Recovery target</summary><p>Conversation: <code>{work.threadId}</code><br />Execution: <code>{work.executionId}</code><br />Workspace: <code>{tab.cwd}</code></p></details>
      </> : null}
      {needsAttention && !recoveryPending && !submitted ? <ControlButton size="compact" disabled={busy || Boolean(restartUnavailable)} onClick={() => void restart()}>{providerAccessStop ? "Prepare same-conversation resume" : "Restart this Codex client"}</ControlButton> : null}
      {needsAttention && restartUnavailable ? <p className="codex-native-unavailable">{restartUnavailable}</p> : null}
      {busy ? <p role="status">Restarting this client…</p> : submitted && !recoveryPending ? <p role="status">Client restart requested. Waiting for recorded native state.</p> : null}
    </div>
    <div role="alert" aria-atomic="true">{error ? <p>{error}</p> : null}</div>
  </section>;
}

function currentIncidents(tab: WorkspaceTab, work: CodexNativeWork): string[] {
  const incidents: string[] = [];
  if (work.attachmentRejection) incidents.push(`attachment:${JSON.stringify(work.attachmentRejection)}`);
  if (!work.incidentResolvedByTurnId) {
    if (work.lastError) incidents.push(`provider:${work.lastError.incidentId ?? JSON.stringify(work.lastError)}`);
    if (work.recoveryStatus === "failed") incidents.push("recovery:failed");
  }
  if (work.turnStatus === "failed") incidents.push(`turn:${work.turnId ?? "unobserved"}`);
  if (work.goalStatus === "blocked") incidents.push("goal:blocked");
  if (tab.status === "failed") incidents.push(`terminal:${tab.recovery?.message ?? "failed"}`);
  return incidents;
}

function statusLabel(status: string): string {
  return status === "usageLimited" ? "Usage limited" : status === "budgetLimited" ? "Budget limited" : `${status[0]!.toUpperCase()}${status.slice(1)}`;
}

function recoveryMessage(status: NonNullable<CodexNativeWork["recoveryStatus"]>): string {
  switch (status) {
    case "awaiting_goal_resume": return "Client restarted. Waiting for explicit goal resume: enter /goal resume in the terminal below.";
    case "awaiting_turn": return "Client restarted. Waiting for a native turn before recovery can be confirmed.";
    case "running": return "Recovery turn running. Waiting for native completion.";
    case "succeeded": return "Recovery succeeded: a subsequent native turn completed.";
    case "failed": return "Recovery failed: the native turn failed again. Inspect its diagnostics before another deliberate recovery.";
  }
}
