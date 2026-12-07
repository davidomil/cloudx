import { useEffect, useRef, useState } from "react";
import type { TerminalMirrorDiagnostics, TerminalResourceSample } from "@cloudx/shared";
import { readTerminalDiagnostics, readTerminalPressure, rebuildTerminalMirror } from "../api.js";
import { ControlButton } from "./Control.js";
import "./terminal-mirror-controls.css";

export function TerminalMirrorControls({ tabId, active, onRebuilt }: { tabId: string; active: boolean; onRebuilt?: () => void }) {
  const [diagnostics, setDiagnostics] = useState<TerminalMirrorDiagnostics>();
  const [pressure, setPressure] = useState<TerminalResourceSample>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setDiagnostics(undefined);
    setPressure(undefined);
    setNotice(undefined);
    setBusy(false);
    return () => request.current?.abort();
  }, [tabId]);

  async function run(rebuild: boolean) {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setNotice(undefined);
    try {
      if (rebuild) {
        await rebuildTerminalMirror(tabId, controller.signal);
        if (controller.signal.aborted) return;
        onRebuilt?.();
      }
      const [mirror, resources] = await Promise.all([readTerminalDiagnostics(tabId, controller.signal), readTerminalPressure(controller.signal)]);
      if (controller.signal.aborted) return;
      setDiagnostics(mirror);
      setPressure(resources);
      if (rebuild) setNotice("Terminal mirror rebuilt. The native session keeps running.");
    } catch (error) {
      if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      if (request.current === controller) request.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const reading = (value: number | null | undefined) => value === null || value === undefined ? "Unknown" : value;
  return <details className="terminal-mirror-controls">
    <summary>Terminal connection</summary>
    <div className="terminal-mirror-popover">
      <ControlButton size="compact" disabled={!active || busy} onClick={() => void run(false)}>Read terminal diagnostics</ControlButton>
      <ControlButton size="compact" disabled={!active || busy || diagnostics?.recoverable === false} onClick={() => void run(true)}>Rebuild terminal mirror</ControlButton>
      <p>Rebuild this tab's screen from the running terminal broker. Its native session and managed connections keep running.</p>
      {notice && <p role="status">{notice}</p>}
      {diagnostics && <>
        {!diagnostics.recoverable && <p>Mirror recovery requires a running attachment owned by an updated terminal broker.</p>}
        <p>Mirror queue: {diagnostics.screen.pendingChunks} chunks · {diagnostics.screen.pendingBytes} bytes · oldest {diagnostics.screen.oldestPendingMs} ms.</p>
        <p>Parsing: {diagnostics.screen.parsedBatches} batches · {diagnostics.screen.activeParseBytes} active bytes · {diagnostics.screen.incompleteSequenceBytes} incomplete sequence bytes · last {diagnostics.screen.lastParseMs} ms · maximum {diagnostics.screen.maxParseMs} ms · last progress {diagnostics.screen.lastProgressAt === null ? "Unknown" : new Date(diagnostics.screen.lastProgressAt).toISOString()}.</p>
        <p>Attachment: last {reading(diagnostics.screen.lastAttachMs)} ms · maximum {diagnostics.screen.maxAttachMs} ms · {diagnostics.screen.attachTimeouts} timeouts. Mirror rebuilds: {diagnostics.rebuilds}.</p>
        {diagnostics.screen.failure && <p role="alert">{diagnostics.screen.failure}</p>}
        <p>Native turn: {diagnostics.native.turnStatus ?? "Unknown"} · goal: {diagnostics.native.goalStatus ?? "Unknown"}. Retained provider error: {diagnostics.native.errorState}{diagnostics.native.errorCode ? ` (${diagnostics.native.errorCode})` : ""}.</p>
        <small>Provider retries and retained errors are separate from the terminal queue. A completed turn does not indicate current provider overload.</small>
      </>}
      {pressure && <>
        <p>Web process event loop use since the previous sample: {pressure.eventLoopUtilization === null ? "Unknown" : `${(pressure.eventLoopUtilization * 100).toFixed(1)}%`}. Memory stalls (10-second average): some {reading(pressure.memoryPressure.someAvg10)}% · full {reading(pressure.memoryPressure.fullAvg10)}%.</p>
        <table aria-label="Web service resource events"><thead><tr><th>Counter</th><th>Cumulative</th><th>New events</th></tr></thead><tbody>
          {([ ["memoryHigh", "Memory high"], ["socketThrottled", "Socket throttle"], ["oom", "OOM"], ["oomKill", "OOM kill"], ["cpuThrottled", "CPU throttle"] ] as const).map(([key, label]) => <tr key={key}><th>{label}</th><td>{reading(pressure.totals[key])}</td><td>{reading(pressure.deltas[key])}</td></tr>)}
        </tbody></table>
        <small>Scope: the web process cgroup. Delta interval: {reading(pressure.intervalMs)} ms. The first sample has no delta. Unchanged cumulative counters do not prove current pressure. Terminal broker memory readings are in Settings.</small>
      </>}
    </div>
  </details>;
}
