// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalMirrorDiagnostics, TerminalResourceSample } from "@cloudx/shared";
import { TerminalMirrorControls } from "./TerminalMirrorControls.js";

const api = vi.hoisted(() => ({ readTerminalDiagnostics: vi.fn(), readTerminalPressure: vi.fn(), rebuildTerminalMirror: vi.fn() }));
vi.mock("../api.js", () => api);

const diagnostics: TerminalMirrorDiagnostics = {
  tabId: "active-tab", recoverable: true, recovering: false, rebuilds: 2,
  screen: { pendingBytes: 900, pendingChunks: 300, pendingOperations: 2, oldestPendingMs: 250, incompleteSequenceBytes: 0, activeParseBytes: 0,
    parsedBytes: 3000, parsedBatches: 40, lastProgressAt: 1000, lastParseMs: 0.5, maxParseMs: 2,
    lastAttachMs: 6, maxAttachMs: 12, attachTimeouts: 1 },
  native: { turnStatus: "completed", goalStatus: "complete", errorState: "historical", errorCode: "serverOverloaded", errorKind: "terminal" },
};
const pressure: TerminalResourceSample = {
  scope: "web-process-cgroup", sampledAt: 2000, intervalMs: 1000, eventLoopUtilization: 0.25,
  memoryPressure: { someAvg10: 0, fullAvg10: 0 },
  totals: { memoryHigh: 2260, socketThrottled: 120, oom: 2, oomKill: null, cpuThrottled: 9000 },
  deltas: { memoryHigh: 0, socketThrottled: 0, oom: 0, oomKill: null, cpuThrottled: 0 },
};
let root: Root | undefined, container: HTMLDivElement;
const rebuilt = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", vi.fn());
  api.readTerminalDiagnostics.mockResolvedValue(diagnostics);
  api.readTerminalPressure.mockResolvedValue(pressure);
  api.rebuildTerminalMirror.mockResolvedValue(undefined);
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined;
  document.body.replaceChildren(); vi.clearAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

async function render(tabId = "active-tab", active = true) {
  await act(async () => root!.render(createElement(TerminalMirrorControls, { tabId, active, onRebuilt: rebuilt })));
}
function button(label: string) { return [...container.querySelectorAll("button")].find(button => button.textContent === label)!; }
const read = () => button("Read terminal diagnostics");
const rebuild = () => button("Rebuild terminal mirror");
async function click(button: HTMLButtonElement) { await act(async () => button.click()); }
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

it("performs diagnostics reads only after an explicit action and never polls automatically", async () => {
  vi.useFakeTimers(); await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(api.readTerminalDiagnostics).not.toHaveBeenCalled(); expect(api.readTerminalPressure).not.toHaveBeenCalled();
  expect(api.rebuildTerminalMirror).not.toHaveBeenCalled();
  await click(read());
  expect(api.readTerminalDiagnostics).toHaveBeenCalledExactlyOnceWith("active-tab", expect.any(AbortSignal));
  expect(api.readTerminalPressure).toHaveBeenCalledExactlyOnceWith(api.readTerminalDiagnostics.mock.calls[0][1]);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(api.readTerminalDiagnostics).toHaveBeenCalledTimes(1); expect(api.readTerminalPressure).toHaveBeenCalledTimes(1);
  expect(api.rebuildTerminalMirror).not.toHaveBeenCalled(); expect(rebuilt).not.toHaveBeenCalled();
});

it("labels retained provider errors and cumulative counters separately from current queue and new events", async () => {
  await render(); await click(read());
  expect(container.textContent).toContain("Mirror queue: 300 chunks · 900 bytes · oldest 250 ms");
  expect(container.textContent).toContain("Parsing: 40 batches");
  expect(container.textContent).toContain("0 active bytes · 0 incomplete sequence bytes · last 0.5 ms · maximum 2 ms");
  expect(container.textContent).toContain("Native turn: completed · goal: complete. Retained provider error: historical (serverOverloaded)");
  expect(container.textContent).toContain("A completed turn does not indicate current provider overload");
  expect(container.textContent).toContain("event loop use since the previous sample: 25.0%");
  const table = container.querySelector('table[aria-label="Web service resource events"]')!;
  expect([...table.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["Counter", "Cumulative", "New events"]);
  const rows = [...table.querySelectorAll("tbody tr")].map(row => [...row.children].map(cell => cell.textContent));
  expect(rows).toContainEqual(["Memory high", "2260", "0"]); expect(rows).toContainEqual(["Socket throttle", "120", "0"]);
  expect(rows).toContainEqual(["OOM kill", "Unknown", "Unknown"]);
  expect(container.textContent).toContain("Scope: the web process cgroup. Delta interval: 1000 ms");
  expect(container.textContent).toContain("Unchanged cumulative counters do not prove current pressure");
});

it("rebuilds the selected mirror once, then refreshes diagnostics without injecting terminal input", async () => {
  const rebuilding = deferred<void>(); api.rebuildTerminalMirror.mockReturnValue(rebuilding.promise);
  await render();
  await act(async () => { rebuild().click(); rebuild().click(); });
  expect(api.rebuildTerminalMirror).toHaveBeenCalledExactlyOnceWith("active-tab", expect.any(AbortSignal));
  expect(api.readTerminalDiagnostics).not.toHaveBeenCalled(); expect(rebuilt).not.toHaveBeenCalled();
  expect(read().disabled).toBe(true); expect(rebuild().disabled).toBe(true);
  await act(async () => rebuilding.resolve());
  expect(rebuilt).toHaveBeenCalledTimes(1); expect(api.readTerminalDiagnostics).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Terminal mirror rebuilt. The native session keeps running");
  expect(WebSocket).not.toHaveBeenCalled(); expect(read().disabled).toBe(false);
});

it("disables actions on inactive tabs, during a read, or when recovery is unavailable", async () => {
  await render("active-tab", false);
  expect(read().disabled).toBe(true); expect(rebuild().disabled).toBe(true);
  await click(read()); await click(rebuild());
  expect(api.readTerminalDiagnostics).not.toHaveBeenCalled(); expect(api.rebuildTerminalMirror).not.toHaveBeenCalled();
  await render();
  const reading = deferred<TerminalMirrorDiagnostics>(); api.readTerminalDiagnostics.mockReturnValueOnce(reading.promise);
  await click(read());
  expect(read().disabled).toBe(true); expect(rebuild().disabled).toBe(true);
  await act(async () => reading.resolve({ ...diagnostics, recoverable: false }));
  expect(read().disabled).toBe(false); expect(rebuild().disabled).toBe(true);
});

it("cancels an old tab read and ignores its late diagnostics after selection changes", async () => {
  const pending = deferred<TerminalMirrorDiagnostics>(); api.readTerminalDiagnostics.mockReturnValueOnce(pending.promise);
  await render(); await click(read());
  const signal = api.readTerminalDiagnostics.mock.calls[0][1] as AbortSignal;
  await render("other-tab"); expect(signal.aborted).toBe(true);
  api.readTerminalDiagnostics.mockResolvedValue({ ...diagnostics, tabId: "other-tab", screen: { ...diagnostics.screen, pendingChunks: 1 } });
  await click(read());
  await act(async () => pending.resolve({ ...diagnostics, screen: { ...diagnostics.screen, pendingChunks: 9999 } }));
  expect(container.textContent).toContain("Mirror queue: 1 chunks"); expect(container.textContent).not.toContain("9999 chunks");
  expect(api.readTerminalDiagnostics.mock.calls.map(([tabId]) => tabId)).toEqual(["active-tab", "other-tab"]);
});

it("cancels a pending rebuild on tab change before refreshing or notifying the new tab", async () => {
  const pending = deferred<void>(); api.rebuildTerminalMirror.mockReturnValueOnce(pending.promise);
  await render(); await click(rebuild());
  const signal = api.rebuildTerminalMirror.mock.calls[0][1] as AbortSignal;
  await render("other-tab"); expect(signal.aborted).toBe(true);
  await act(async () => pending.resolve());
  expect(api.readTerminalDiagnostics).not.toHaveBeenCalled(); expect(api.readTerminalPressure).not.toHaveBeenCalled();
  expect(rebuilt).not.toHaveBeenCalled(); expect(container.querySelector('[role="status"]')).toBeNull();
  expect(rebuild().disabled).toBe(false);
});

it("cancels a diagnostics request when the controls unmount", async () => {
  const pending = deferred<TerminalMirrorDiagnostics>(); api.readTerminalDiagnostics.mockReturnValueOnce(pending.promise);
  await render(); await click(read());
  const signal = api.readTerminalDiagnostics.mock.calls[0][1] as AbortSignal;
  await act(async () => { root!.unmount(); root = undefined; });
  expect(signal.aborted).toBe(true);
  await act(async () => pending.reject(new Error("The old tab disconnected.")));
  expect(rebuilt).not.toHaveBeenCalled();
});

it.each(["read", "rebuild"])("shows an actionable %s failure and allows a deliberate new attempt", async action => {
  const message = "Broker snapshot could not be read. Check the broker connection, then rebuild this mirror.";
  if (action === "read") api.readTerminalDiagnostics.mockRejectedValueOnce(new Error(message));
  else api.rebuildTerminalMirror.mockRejectedValueOnce(new Error(message));
  await render(); await click(action === "read" ? read() : rebuild());
  expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
  expect(read().disabled).toBe(false); expect(rebuild().disabled).toBe(false);
  expect(rebuilt).not.toHaveBeenCalled();
  await click(action === "read" ? read() : rebuild());
  expect(container.textContent).not.toContain(message); expect(container.textContent).toContain("Mirror queue:");
});
