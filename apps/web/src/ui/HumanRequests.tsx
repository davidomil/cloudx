import { useEffect, useId, useRef, useState } from "react";
import { MessageSquare, RefreshCw, X } from "lucide-react";
import type { HumanRequest, HumanRequestAnswerInput, HumanRequestQuestion } from "@cloudx/shared";
import { answerHumanRequest, getHumanRequestArtifact, recoverHumanRequestSecurePrompt, retryHumanRequestContinuation } from "../humanRequestsApi.js";
import { ControlButton } from "./Control.js";
import { humanRequestsChanged, requestNeedsAttention, useHumanRequests } from "./useHumanRequests.js";

type RequestsState = ReturnType<typeof useHumanRequests>;
const decisions = { approve: "Approve", decline: "Decline", request_changes: "Request changes" } as const;
const deliveryLabels = { pending: "Answer saved · Pending delivery", delivering: "Answer saved · Continuing", delivered: "Answer delivered", unknown: "Answer saved · Delivery needs reconciliation", unavailable: "Answer saved · Continuation unavailable" };
const recoveryLabels = { pending: "Secure prompt recovery saved · Pending continuation", delivering: "Reissuing secure prompt", delivered: "Secure prompt reissued", unknown: "Secure prompt recovery saved · Delivery needs reconciliation", unavailable: "Secure prompt recovery saved · Continuation unavailable" };

export function HumanRequests({ state, requests = state.requests }: { state: RequestsState; requests?: HumanRequest[] }) {
  const ordered = [...requests].sort((a, b) => Number(requestNeedsAttention(b)) - Number(requestNeedsAttention(a)) || b.updatedAt.localeCompare(a.updatedAt));
  return <section className="human-requests" aria-label="Human requests">
    <div className="human-request-heading"><h3>Requests and answers</h3><ControlButton size="compact" onClick={state.refresh}><RefreshCw size={14} /> Refresh requests</ControlButton></div>
    {state.error ? <p role="alert" className="human-request-notice">{state.error}</p> : null}
    {state.loading ? <p role="status">Loading requests…</p> : !requests.length ? <p>No requests.</p> : null}
    {ordered.map(request => <HumanRequestCard key={`${request.id}:${request.revision}:${request.scope.key}`} request={request} />)}
  </section>;
}

export function HumanRequestAttention() {
  const state = useHumanRequests();
  const [open, setOpen] = useState(false);
  const count = state.requests.filter(requestNeedsAttention).length;
  return <>
    <ControlButton className="human-request-attention" size="compact" pressed={open} onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={`Requests${count ? ` (${count} need attention)` : ""}`} title={state.error ?? "Requests and answers"}>
      <MessageSquare size={16} aria-hidden="true" /><span>Requests{count ? ` (${count})` : ""}</span>
    </ControlButton>
    {open ? <RequestsDialog state={state} onClose={() => setOpen(false)} /> : null}
  </>;
}

function RequestsDialog({ state, onClose }: { state: RequestsState; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => { dialog.current!.showModal(); }, []);
  return <dialog ref={dialog} className="human-requests-dialog" aria-labelledby={headingId} onClose={onClose}>
    <header className="human-request-heading"><h2 id={headingId}>Your attention</h2><ControlButton size="compact" iconOnly aria-label="Close requests" onClick={() => dialog.current!.close()}><X size={18} /></ControlButton></header>
    <HumanRequests state={state} />
  </dialog>;
}

export function HumanRequestCard({ request }: { request: HumanRequest }) {
  const [current, setCurrent] = useState(request);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [decision, setDecision] = useState<HumanRequestAnswerInput["decision"]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
  const submission = useRef<{ body: string; id: string }>(undefined);
  const recoverySubmission = useRef<string>(undefined);
  const headingId = useId();
  useEffect(() => setCurrent(request), [request]);
  const approval = current.kind === "approval";
  const questions = current.questions;
  const valid = (!approval || decision !== undefined) && questions.every(question => answers[question.id]?.trim());
  const canRecoverSecurePrompt = current.status === "waiting" && current.native?.requiresSecureInput && current.native.resolution === "cleared" && !current.recovery;
  const canRetryContinuation = (current.status === "answered" || current.status === "waiting" && current.recovery) && current.delivery.state === "unavailable";
  function setAnswer(id: string, value: string) {
    setAnswers(current => {
      const next = { ...current };
      if (value.trim()) next[id] = value;
      else delete next[id];
      return next;
    });
  }
  async function submit() {
    if (!valid || submitting.current || current.status !== "waiting" || current.native?.requiresSecureInput) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    const body = JSON.stringify({ answers, decision });
    if (submission.current?.body !== body) submission.current = { body, id: crypto.randomUUID() };
    try {
      setCurrent(await answerHumanRequest(current.id, {
        revision: current.revision, scopeKey: current.scope.key,
        submissionId: submission.current.id, answers, ...(decision ? { decision } : {}),
      }));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      submitting.current = false;
      setBusy(false);
      humanRequestsChanged();
    }
  }
  async function retryContinuation() {
    if (submitting.current || !canRetryContinuation) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      setCurrent(await retryHumanRequestContinuation(current.id, { revision: current.revision, scopeKey: current.scope.key }));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      submitting.current = false;
      setBusy(false);
      humanRequestsChanged();
    }
  }
  async function recoverSecurePrompt() {
    if (submitting.current || !canRecoverSecurePrompt) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    recoverySubmission.current ??= crypto.randomUUID();
    try {
      setCurrent(await recoverHumanRequestSecurePrompt(current.id, { revision: current.revision, scopeKey: current.scope.key, submissionId: recoverySubmission.current }));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      submitting.current = false;
      setBusy(false);
      humanRequestsChanged();
    }
  }
  return <article className="human-request" aria-labelledby={headingId}>
    <div className="human-request-heading"><h4 id={headingId}>{current.title}</h4><strong role="status">{current.status === "waiting" ? current.recovery ? recoveryLabels[current.delivery.state] : "Waiting for your answer" : current.status === "answered" ? deliveryLabels[current.delivery.state] : current.status === "cancelled" ? "Cancelled" : "Superseded"}</strong></div>
    <p className="human-request-owner">{current.owner.kind === "forge" ? "Forge" : "Hardware"} · {current.owner.label}</p>
    <p className="human-request-question">{current.question}</p>
    <p><strong>Reason:</strong> {current.reason}</p>
    <dl className="human-request-scope">
      <div><dt>Requested action</dt><dd>{current.scope.action}</dd></div>
      {current.scope.issueNumbers.length ? <div><dt>Affected issues</dt><dd>{current.scope.issueNumbers.map(number => `#${number}`).join(", ")}</dd></div> : null}
      {current.scope.headSha ? <div><dt>Commit</dt><dd><code>{current.scope.headSha}</code></dd></div> : null}
      {current.scope.artifact ? <div><dt>Artifact</dt><dd><code>{current.scope.artifact.path}</code>{current.scope.artifact.revision ? <> · revision <code>{current.scope.artifact.revision}</code></> : null}</dd></div> : null}
    </dl>
    {current.scope.artifact ? <RequestArtifact requestId={current.id} /> : null}
    {current.status === "waiting" && current.native?.requiresSecureInput ? <>
      {current.recovery ? <p>Recovery is saved. The owning workflow will issue a new secure prompt. Enter the secret only in the native secure input.</p> : canRecoverSecurePrompt ? <p>The previous secure prompt closed. Recover it to continue in the native secure input. CloudX does not collect the secret.</p> : <p role="status">Complete this request in the native secure input. CloudX records only that it was answered.</p>}
      {canRecoverSecurePrompt ? <ControlButton size="compact" disabled={busy} onClick={() => void recoverSecurePrompt()}>{busy ? "Recovering secure prompt…" : "Recover secure prompt"}</ControlButton> : null}
    </> : null}
    {current.status === "waiting" && !current.native?.requiresSecureInput ? <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset disabled={busy}>
        {approval ? <label className="human-request-field">Decision<select aria-label="Decision" value={decision ?? ""} required onChange={event => setDecision(event.target.value as HumanRequestAnswerInput["decision"])}><option value="" disabled>Choose a decision</option>{Object.entries(decisions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label> : null}
        {questions.map(question => <RequestQuestion key={question.id} question={question} answer={answers[question.id] ?? ""} onAnswer={answer => setAnswer(question.id, answer)} />)}
        {approval && !current.native && !questions.length ? <label className="human-request-field">Answer details (optional)<textarea rows={3} maxLength={16000} value={answers.details ?? ""} onChange={event => setAnswer("details", event.target.value)} /></label> : null}
        {approval ? <p className="human-request-note">This decision applies only to the requested action and scope above.</p> : null}
        <ControlButton tone="primary" type="submit" disabled={!valid || busy}>{busy ? "Saving answer…" : "Answer and continue"}</ControlButton>
      </fieldset>
    </form> : null}
    {error ? <p role="alert" className="human-request-notice">{error}</p> : null}
    {current.answer ? <div className="human-request-answer"><strong>Recorded answer</strong>{current.answer.decision ? <p>{decisions[current.answer.decision]}</p> : null}{Object.entries(current.answer.answers).map(([id, answer]) => <p key={id}><strong>{current.questions.find(question => question.id === id)?.header ?? id}:</strong> {answer}</p>)}<p>{current.answer.provenance === "cloudx" ? "Answered in CloudX" : "Answered in the native client"} · <time dateTime={current.answer.answeredAt}>{current.answer.answeredAt}</time></p></div> : null}
    {current.delivery.reason ? <p role="status">{current.delivery.reason}</p> : null}
    {canRetryContinuation ? <ControlButton size="compact" disabled={busy} onClick={() => void retryContinuation()}>{busy ? "Retrying continuation…" : "Retry continuation"}</ControlButton> : null}
    <details className="human-request-history"><summary>Request history</summary><p>Request <code>{current.id}</code> · revision {current.revision}</p>{current.scope.attemptId ? <p>Originating attempt: <code>{current.scope.attemptId}</code></p> : null}{current.scope.executionId ? <p>Execution: <code>{current.scope.executionId}</code></p> : null}{current.native ? <p>Native request: {current.native.resolution}</p> : null}<ol>{current.transitions.map((transition, index) => <li key={index}><time dateTime={transition.at}>{transition.at}</time> · {transition.action}{transition.reason ? ` · ${transition.reason}` : ""}</li>)}</ol></details>
  </article>;
}

function RequestArtifact({ requestId }: { requestId: string }) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void getHumanRequestArtifact(requestId, controller.signal).then(value => {
      if (!controller.signal.aborted) { setContent(value); setError(undefined); }
    }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)); });
    return () => controller.abort();
  }, [open, requestId]);
  return <div className="human-request-artifact"><ControlButton size="compact" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Hide artifact" : "Read artifact"}</ControlButton>{open ? error ? <p role="alert">{error}</p> : content === undefined ? <p role="status">Loading artifact…</p> : <pre aria-label="Requested artifact">{content}</pre> : null}</div>;
}

function RequestQuestion({ question, answer, onAnswer }: { question: HumanRequestQuestion; answer: string; onAnswer: (answer: string) => void }) {
  const options = question.options ?? [];
  const chosen = options.find(option => option.label === answer);
  return <div className="human-request-field">
    <strong>{question.header}</strong><p>{question.question}</p>
    {options.length ? <label>Choice for {question.header}<select aria-label={`Choice for ${question.header}`} required={!question.allowFreeform} value={chosen?.label ?? ""} onChange={event => onAnswer(event.target.value)}><option value="" disabled={!question.allowFreeform}>{question.allowFreeform ? "Write an answer" : "Choose an answer"}</option>{options.map(option => <option key={option.label} value={option.label}>{option.label}</option>)}</select></label> : null}
    {chosen?.description ? <p>{chosen.description}</p> : null}
    {!options.length || question.allowFreeform && !chosen ? <label>Answer for {question.header}<textarea rows={3} maxLength={16000} required value={answer} onChange={event => onAnswer(event.target.value)} /></label> : null}
  </div>;
}
