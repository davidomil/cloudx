import type { CodexNativeError } from "@cloudx/shared";

export function needsProviderAccessReview(incident: CodexNativeError): boolean {
  return incident.classification === "policy" || incident.classification === "access" || incident.classification === "unclassified";
}

export function ProviderIncidentDetails({ incident }: { incident: CodexNativeError }) {
  return <>
    <p>{incident.message}</p>
    <p className="codex-native-diagnostics">
      {incident.classification ? <span>Classification: {incident.classification}</span> : null}
      {incident.incidentId ? <span>Incident ID: <code>{incident.incidentId}</code></span> : null}
      {incident.code ? <span>Error code: <code>{incident.code}</code></span> : null}
      {incident.requestId ? <span>Request ID: <code>{incident.requestId}</code></span> : null}
      {incident.observedAt ? <span>Observed at: <time dateTime={incident.observedAt}>{incident.observedAt}</time></span> : null}
      <span>Model: <code>{incident.model ?? "Unavailable"}</code></span>
      {incident.executionId ? <span>Failed execution: <code>{incident.executionId}</code></span> : null}
      {incident.threadId ? <span>Conversation: <code>{incident.threadId}</code></span> : null}
      {incident.turnId ? <span>Failed turn: <code>{incident.turnId}</code></span> : null}
      {incident.workerId ? <span>Worker: <code>{incident.workerId}</code></span> : null}
      {incident.attemptId ? <span>Attempt: <code>{incident.attemptId}</code></span> : null}
      {incident.httpStatusCode !== undefined ? <span>HTTP status: {incident.httpStatusCode}; a transport response does not establish native completion.</span> : null}
    </p>
  </>;
}

export function ProviderAccessGuidance() {
  return <>
    <p>Inspect this redacted incident and check access with the provider. CloudX cannot restore provider access. A client restart does not remove a provider restriction.</p>
    <p><a href="https://help.openai.com/en/articles/20001326-additional-safety-checks-for-biological-and-cybersecurity-requests-in-chatgpt-codex-and-the-api" target="_blank" rel="noreferrer">Report a possible false positive through OpenAI Support</a> with the model, timestamp, request ID and a redacted task description. Exclude credentials and private prompt content.</p>
    <p><a href="https://help.openai.com/en/articles/20001259-daybreak-trusted-access-troubleshooting" target="_blank" rel="noreferrer">Check Daybreak access guidance</a> if it applies. Approval does not guarantee that a request will be accepted.</p>
  </>;
}
