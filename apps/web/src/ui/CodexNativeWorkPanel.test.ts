// @vitest-environment jsdom
import { act, createElement } from "react";
import { pathToFileURL } from "node:url";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexNativeWork, WorkspaceTab } from "@cloudx/shared";

import { CodexNativeWorkPanel } from "./CodexNativeWorkPanel.js";
import { openNativeWorkDetails } from "./nativeWorkDetails.js";

const { CodexNativeWorkObservation, nativeWorkError } = await import(pathToFileURL(`${process.cwd()}/apps/server/helpers/codex-native-work.mjs`).href);

const nativeWork: CodexNativeWork = {
  version: 1, tabId: "affected", executionId: "affected-execution", threadId: "exact-conversation",
  updatedAt: "2026-10-12T20:28:20Z", turnId: "failed-turn", turnStatus: "failed", goalStatus: "blocked",
  lastError: { kind: "terminal", message: "Provider stream processing failed after retries.", requestId: "request-after-http-200", httpStatusCode: 200, code: "stream_error" }
};
const tab: WorkspaceTab = {
  id: nativeWork.tabId, pluginId: "codex-terminal", title: "Affected Codex", cwd: "/work/project", status: "running",
  indicator: { color: "green", label: "Running", updatedAt: nativeWork.updatedAt },
  createdAt: nativeWork.updatedAt, updatedAt: nativeWork.updatedAt, nativeWork
};
let root: Root;
let host: HTMLDivElement;
let currentTab: WorkspaceTab;
const recover = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  recover.mockReset().mockResolvedValue(undefined);
  sessionStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Codex native work recovery", () => {
  it.each(["cyberPolicy", undefined])("displays the original unresolved %s incident through retry and generic recovery failure", async code => {
    const threadId = "00000000-0000-4000-8000-000000000002";
    const original = nativeWorkError({ message: "Possible cybersecurity risk; Daybreak access", codexErrorInfo: code, requestId: "req_original" }, "terminal", {
      executionId: "original-execution", threadId, turnId: "original-failed-turn", model: "gpt-6.1-sol", observedAt: "2026-12-05T04:00:00Z"
    });
    const observed: CodexNativeWork[] = [];
    const observer = new CodexNativeWorkObservation({ tabId: tab.id, executionId: "00000000-0000-4000-8000-000000000001",
      receiptPath: "/work/native-receipt", recovery: true, expectedThreadId: threadId, previousError: original },
    (work: CodexNativeWork) => observed.push(work), { selectedThreadId: threadId });
    observer.fromServer({ method: "turn/started", params: { threadId, turn: { id: "recovery-turn" } } });
    observer.fromServer({ method: "error", params: { threadId, turnId: "recovery-turn", willRetry: true,
      error: { codexErrorInfo: "responseStreamDisconnected", message: "Retrying" } } });
    await show({ ...tab, nativeWork: observed.at(-1)! });
    expect(host.textContent).toContain("original-execution");
    expect(host.textContent).toContain("original-failed-turn");
    expect(host.textContent).toContain("req_original");
    expect(host.textContent).toContain("gpt-6.1-sol");
    expect(host.textContent).toContain("2026-12-05T04:00:00Z");
    expect(host.textContent).not.toContain("responseStreamDisconnected");
    observer.fromServer({ method: "turn/completed", params: { threadId,
      turn: { id: "recovery-turn", status: "failed", error: { codexErrorInfo: "other", message: "high demand" } } } });
    await show({ ...tab, nativeWork: observed.at(-1)! });
    expect(host.querySelector("h2")?.textContent).toBe(code ? "Provider safety or access stop" : "Unclassified provider stop");
    expect(host.textContent).toContain("req_original");
    expect(host.textContent).not.toContain("Recovery succeeded");
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(["cyberPolicy", "misalignmentPolicyViolation", "unauthorized", undefined])("shows support and deliberate same-conversation resume for %s without automatic actions", async code => {
    const incident = nativeWorkError({ message: "Flagged for possible cybersecurity risk; high demand; PRIVATE_FIXTURE_PROMPT", codexErrorInfo: code, requestId: "req_policy" }, "terminal", {
      executionId: "failed-execution", threadId: nativeWork.threadId, turnId: "policy-turn", observedAt: nativeWork.updatedAt, model: "gpt-6.1-sol"
    });
    const current = withWork({ lastError: incident });
    const original = structuredClone(current);
    await show(current);
    expect(host.querySelector("h2")?.textContent).toContain(code ? "Provider safety or access stop" : "Unclassified provider stop");
    expect(host.textContent).toContain("A client restart does not remove a provider restriction");
    expect(host.textContent).toContain("failed-execution");
    expect(host.textContent).toContain("policy-turn");
    expect(host.textContent).toContain("gpt-6.1-sol");
    expect(host.textContent).toContain(nativeWork.updatedAt);
    expect(host.textContent).not.toMatch(/PRIVATE_FIXTURE_PROMPT|high demand|Restart only this client/);
    expect(host.querySelector('a')?.href).toContain("help.openai.com/en/articles/20001326");
    expect(recover).not.toHaveBeenCalled();
    await toggleDetails();
    expect(panel()).toBeNull();
    expect(current).toEqual(original);
    await act(async () => openNativeWorkDetails(current));
    const prepare = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Prepare same-conversation resume")!;
    expect(prepare.disabled).toBe(false);
    await act(async () => prepare.click());
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "restart-native", executionId: nativeWork.executionId, sessionId: nativeWork.threadId });
    await show({ ...current, nativeWork: { ...current.nativeWork!, executionId: "resumed-execution", turnStatus: undefined, recoveryStatus: "awaiting_goal_resume" } });
    expect(host.textContent).toContain("/goal resume");
    expect(host.textContent).not.toContain("Recovery succeeded");
    expect(host.textContent).toContain("failed-execution");
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it.each(["running", "completed", "interrupted", undefined] as const)("has no whole native-work block for healthy %s work, including remounts and routine updates", async turnStatus => {
    const current = withWork({ turnStatus, goalStatus: "active", lastError: undefined });
    await show(current);
    expect(panel()).toBeNull();
    await show({ ...current, nativeWork: { ...current.nativeWork!, updatedAt: "2026-10-16T01:00:00Z", goalStatus: "complete" } });
    expect(panel()).toBeNull();
    await act(async () => root.render(createElement("div")));
    await show(current);
    expect(panel()).toBeNull();
    expect(host.querySelector("h2")).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it("keeps explicit inspection open after resolution while automatic presentation disappears", async () => {
    await show(tab);
    await act(async () => openNativeWorkDetails(tab));
    const resolved = withWork({ turnStatus: "completed", goalStatus: "active", incidentResolvedByTurnId: "successful-turn" });
    await show(resolved);
    expect(panel()).not.toBeNull();
    expect(host.textContent).toContain("Resolved provider incident diagnostics");
    await toggleDetails();
    expect(panel()).toBeNull();
    await show({ ...resolved, nativeWork: { ...resolved.nativeWork!, updatedAt: "2026-10-16T00:30:00Z" } });
    expect(panel()).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each([{ executionId: "healthy-execution" }, { threadId: "healthy-conversation" }])("starts a new healthy binding hidden even if the previous binding was explicitly opened: %j", async binding => {
    await show(tab);
    await act(async () => openNativeWorkDetails(tab));
    await show(withWork({ ...binding, turnStatus: "running", goalStatus: "active", lastError: undefined }));
    expect(panel()).toBeNull();
    await act(async () => openNativeWorkDetails(tab));
    expect(panel()).toBeNull();
  });


  it("shows a native stream failure and blocked goal separately from an HTTP 200 transport response", async () => {
    await show(tab);
    expect(host.textContent).toContain("Goal blocked");
    expect(host.textContent).toContain("Native turn: Failed");
    expect(host.textContent).toContain("Terminal process: Running");
    expect(host.textContent).toContain(nativeWork.lastError!.message);
    expect(host.textContent).toContain("request-after-http-200");
    expect(host.textContent).toContain("HTTP status: 200");
    expect(host.textContent).toContain("stream_error");
    expect(host.textContent).toContain("does not establish native completion");
    expect(host.textContent).not.toContain("Recovery succeeded");
    expect(recover).not.toHaveBeenCalled();
  });

  it("automatically exposes the provider explanation during a running native turn without permitting restart", async () => {
    await show(withWork({ turnStatus: "running", goalStatus: "active" }));
    expect(panel()).not.toBeNull();
    expect(host.querySelector("details")?.open).toBe(true);
    expect(host.textContent).toContain(nativeWork.lastError!.message);
    expect(restartButton()).toBeUndefined();
    expect(recover).not.toHaveBeenCalled();
  });

  it("shows a terminal failure explanation while its native receipt is healthy", async () => {
    await show({ ...withWork({ turnStatus: "completed", goalStatus: "active", lastError: undefined }), status: "failed", statusMessage: "The terminal process exited unexpectedly." });
    expect(panel()).not.toBeNull();
    expect(host.textContent).toContain("The terminal process exited unexpectedly.");
    expect(restartButton().disabled).toBe(true);
  });

  it("distinguishes a retry notice while a healthy native turn is still running", async () => {
    await show(withWork({ turnStatus: "running", goalStatus: "active", lastError: { kind: "retry", message: "Retrying high demand.", requestId: "retry-request" } }));
    expect(host.textContent).toContain("Provider retry notice");
    expect(host.textContent).not.toContain("Native turn failed");
    expect(restartButton()).toBeUndefined();
  });

  it("describes a running turn and blocked goal independently and hides details without recovery", async () => {
    const current = withWork({ turnStatus: "running" });
    const savedWork = JSON.stringify(current.nativeWork);
    await show(current);
    expect(host.querySelector("h2")?.textContent).toBe("Native turn running · Goal blocked");
    expect(host.textContent).not.toContain("native work stopped");
    expect(host.textContent).toContain("After the running turn finishes, enter /goal resume");
    expect(restartButton().disabled).toBe(true);
    await toggleDetails();
    expect(panel()).toBeNull();
    expect(host.querySelector(".codex-native-status")).toBeNull();
    expect(JSON.stringify(current.nativeWork)).toBe(savedWork);
    expect(recover).not.toHaveBeenCalled();
    await toggleDetails();
    expect(panel()).not.toBeNull();
    expect(restartButton().disabled).toBe(true);
  });

  it("retains collapsed details across status refreshes, remounts and selection changes", async () => {
    await show(tab);
    await toggleDetails();
    await show(withWork({ updatedAt: "2026-10-15T23:00:00Z" }));
    expect(panel()).toBeNull();
    const sibling = { ...tab, id: "sibling", nativeWork: { ...nativeWork, tabId: "sibling" } };
    await show(sibling);
    expect(panel()).not.toBeNull();
    await show(tab);
    expect(panel()).toBeNull();
    await act(async () => root.render(createElement("div")));
    await show(tab);
    expect(panel()).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each([
    { executionId: "new-execution" },
    { threadId: "new-conversation" },
    { turnId: "next-failed-turn" },
    { lastError: { kind: "terminal" as const, message: "A new failure", requestId: "new-request" } },
    { recoveryStatus: "failed" as const }
  ])("opens details for a new binding or failure: %j", async change => {
    await show(tab);
    await toggleDetails();
    await show(withWork(change));
    expect(panel()).not.toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it("keeps a dismissed failure compact while ordinary turns continue and reopens only for a new failure", async () => {
    await show(tab);
    await toggleDetails();
    await show(withWork({ turnStatus: "running", turnId: "ordinary-turn" }));
    expect(panel()).toBeNull();
    await show(withWork({ turnStatus: "completed", turnId: "ordinary-turn" }));
    expect(panel()).toBeNull();
    await show(withWork({ turnStatus: "failed", turnId: "next-failed-turn" }));
    expect(panel()).not.toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it("keeps terminal presentation usable when browser storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Storage disabled"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage full"); });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("Storage disabled"); });
    await show(tab);
    await toggleDetails();
    expect(panel()).toBeNull();
    await toggleDetails();
    expect(panel()).not.toBeNull();
    expect(recover).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("shows successful recovery accurately after details were collapsed", async () => {
    await show(tab);
    await toggleDetails();
    await show(withWork({ turnStatus: "completed", goalStatus: "active", recoveryStatus: "succeeded" }));
    expect(panel()).toBeNull();
    await toggleDetails();
    expect(host.textContent).toContain("Recovery succeeded: a subsequent native turn completed");
    expect(restartButton()).toBeUndefined();
    expect(recover).not.toHaveBeenCalled();
  });

  it("requests a restart only for the displayed execution and exact conversation, without claiming success", async () => {
    await show(tab);
    await act(async () => restartButton().click());
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "restart-native", executionId: "affected-execution", sessionId: "exact-conversation" });
    expect(host.textContent).toContain("/goal resume");
    expect(host.textContent).toContain("objective, budget and token/time accounting");
    expect(host.textContent).toContain("not a proven fix for provider failures");
    expect(host.textContent).not.toContain("Recovery succeeded");
    expect(restartButton()).toBeUndefined();
  });

  it.each(["awaiting_goal_resume", "awaiting_turn", "running"] as const)("keeps %s recovery pending until a native turn completes", async recoveryStatus => {
    await show(withWork({ recoveryStatus }));
    expect(host.textContent).toContain(recoveryStatus === "awaiting_goal_resume" ? "Waiting for explicit goal resume" : recoveryStatus === "awaiting_turn" ? "Waiting for a native turn" : "Waiting for native completion");
    expect(host.textContent).not.toContain("Recovery succeeded");
    expect(restartButton()).toBeUndefined();
  });

  it("reports observed recovery success only from the native recovery outcome", async () => {
    await show(withWork({ recoveryStatus: "succeeded", turnStatus: "completed", goalStatus: "active" }));
    expect(host.textContent).toContain("Recovery succeeded: a subsequent native turn completed");
    expect(restartButton()).toBeUndefined();
  });

  it("asks for the next native turn when no blocked goal is observed", async () => {
    await show(withWork({ recoveryStatus: "awaiting_turn", goalStatus: undefined }));
    expect(host.textContent).toContain("Send your next message in this terminal");
    expect(host.textContent).not.toContain("/goal resume");
    expect(host.textContent).not.toContain("Recovery succeeded");
  });

  it("stops prompting for goal resume once the recovery turn is running", async () => {
    await show(withWork({ recoveryStatus: "running", goalStatus: "active", turnStatus: "running" }));
    expect(host.textContent).toContain("Waiting for native completion");
    expect(host.textContent).not.toContain("/goal resume");
  });

  it("does not restart a healthy completed turn because a historical terminal error is retained", async () => {
    await show(withWork({ turnStatus: "completed", goalStatus: "active" }));
    expect(host.textContent).toContain("request-after-http-200");
    expect(restartButton()).toBeUndefined();
    expect(recover).not.toHaveBeenCalled();
  });

  it("does not interrupt a running native turn even when an older goal observation is blocked", async () => {
    await show(withWork({ turnStatus: "running" }));
    expect(restartButton().disabled).toBe(true);
    await act(async () => restartButton().click());
    expect(recover).not.toHaveBeenCalled();
  });

  it("retains actionable diagnostics after recovery fails again without automatically restarting", async () => {
    await show(withWork({ recoveryStatus: "failed", lastError: { kind: "terminal", message: "Provider failed again.", requestId: "second-request", code: "second_error" } }));
    expect(host.textContent).toContain("Recovery failed");
    expect(host.textContent).toContain("Goal blocked");
    expect(host.textContent).toContain("second-request");
    expect(host.textContent).toContain("second_error");
    expect(recover).not.toHaveBeenCalled();
    expect(restartButton().disabled).toBe(false);
  });

  it.each([
    { ...tab, ownerPluginId: "forge" },
    withWork({ tabId: "another-tab" }),
    withWork({ executionId: "" }),
    withWork({ threadId: "" }),
    { ...tab, status: "failed" as const }
  ])("disables targeted restart when the displayed tab lacks an available ordinary live binding", async current => {
    await show(current);
    expect(restartButton().disabled).toBe(true);
    await act(async () => restartButton().click());
    expect(recover).not.toHaveBeenCalled();
  });

  it("keeps an in-flight restart bound to the original tab when selection changes", async () => {
    let reject!: (reason: Error) => void;
    recover.mockReturnValueOnce(new Promise<void>((_resolve, fail) => { reject = fail; }));
    await show(tab);
    await act(async () => { restartButton().click(); restartButton().click(); });
    expect(recover).toHaveBeenCalledTimes(1);
    const siblingRecover = vi.fn().mockResolvedValue(undefined);
    const sibling = { ...tab, id: "sibling", title: "Working sibling", nativeWork: { ...nativeWork, tabId: "sibling", executionId: "sibling-execution", threadId: "sibling-conversation", turnStatus: "running" as const, goalStatus: "active" as const, lastError: undefined } };
    await act(async () => root.render(createElement(CodexNativeWorkPanel, { tab: sibling, onRecover: siblingRecover })));
    await act(async () => reject(new Error("Original conversation binding changed.")));
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "restart-native", executionId: "affected-execution", sessionId: "exact-conversation" });
    expect(siblingRecover).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Original conversation binding changed.");
    expect(panel()).toBeNull();
  });

  it("shows a restart rejection that arrives after the user collapses its pending details", async () => {
    let reject!: (error: Error) => void;
    recover.mockReturnValueOnce(new Promise<void>((_resolve, fail) => { reject = fail; }));
    await show(tab);
    const liveAlert = host.querySelector('[role="alert"]')!;
    expect(liveAlert.textContent).toBe("");
    expect(liveAlert.getAttribute("aria-atomic")).toBe("true");
    await act(async () => restartButton().click());
    await toggleDetails();
    expect(panel()).toBeNull();
    await act(async () => reject(new Error("The exact conversation binding became stale.")));
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain("exact conversation binding became stale");
    expect(alert.closest("[hidden]")).toBeNull();
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "restart-native", executionId: nativeWork.executionId, sessionId: nativeWork.threadId });
  });

  it("reopens identical rejected native turn starts while routine observations stay collapsed", async () => {
    const observed: CodexNativeWork[] = [];
    const threadId = "00000000-0000-4000-8000-000000000002";
    const observer = new CodexNativeWorkObservation({ tabId: tab.id, executionId: "00000000-0000-4000-8000-000000000001", receiptPath: "/work/native-receipt" },
      (work: CodexNativeWork) => observed.push(work), { selectedThreadId: threadId });
    const error = { code: "badRequest", message: "Identical private request rejection" };
    async function rejectStart(id: number) {
      observer.fromClient({ id, method: "turn/start", params: { threadId } });
      observer.fromServer({ id, error });
      await show({ ...tab, nativeWork: observed.at(-1)! });
    }
    await rejectStart(1);
    const firstError = observed.at(-1)!.lastError!;
    expect(firstError.incidentId).toEqual(expect.any(String));
    expect(host.textContent).toContain(firstError.incidentId);
    expect(panel()).not.toBeNull();
    await toggleDetails();
    expect(panel()).toBeNull();
    observer.fromServer({ method: "thread/goal/updated", params: { threadId, goal: { threadId, status: "active" } } });
    await show({ ...tab, nativeWork: observed.at(-1)! });
    expect(panel()).toBeNull();
    await rejectStart(2);
    const nextError = observed.at(-1)!.lastError!;
    expect(nextError.incidentId).not.toBe(firstError.incidentId);
    expect({ ...nextError, incidentId: undefined, observedAt: undefined }).toEqual({ ...firstError, incidentId: undefined, observedAt: undefined });
    expect(panel()).not.toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it("shows a rejected stale binding and permits a deliberate retry without a loop", async () => {
    recover.mockRejectedValueOnce(new Error("The selected conversation changed; inspect the tab again."));
    await show(tab);
    await act(async () => restartButton().click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The selected conversation changed");
    expect(restartButton().disabled).toBe(false);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it("restores the recorded failure and request ID when the panel remounts", async () => {
    await show(tab);
    await act(async () => root.render(createElement("div")));
    await show(tab);
    expect(host.textContent).toContain("Goal blocked");
    expect(host.textContent).toContain("request-after-http-200");
    expect(recover).not.toHaveBeenCalled();
  });

  it("automatically clears failed-recovery guidance after later native success and retains inspectable history across refresh", async () => {
    const observed: CodexNativeWork[] = [];
    const threadId = "00000000-0000-4000-8000-000000000002";
    const observer = new CodexNativeWorkObservation({ tabId: tab.id, executionId: "00000000-0000-4000-8000-000000000001",
      receiptPath: "/work/native-receipt", recovery: true, expectedThreadId: threadId },
    (work: CodexNativeWork) => observed.push(work), { selectedThreadId: threadId });
    const start = (id: string) => observer.fromServer({ method: "turn/started", params: { threadId, turn: { id } } });
    const complete = (id: string, error?: object) => observer.fromServer({ method: "turn/completed", params: { threadId,
      turn: { id, status: error ? "failed" : "completed", ...(error ? { error } : {}) } } });
    const refresh = () => show({ ...tab, nativeWork: structuredClone(observed.at(-1)!) });
    start("failed-recovery");
    complete("failed-recovery", { message: "server overloaded", codexErrorInfo: "serverOverloaded", requestId: "req_failed" });
    await refresh();
    expect(host.textContent).toContain("Recovery failed:");
    expect(restartButton().disabled).toBe(false);
    start("later-turn");
    await refresh();
    expect(host.querySelector("h2")?.textContent).toBe("Native turn running");
    expect(restartButton().disabled).toBe(true);
    complete("later-turn");
    await refresh();
    expect(panel()).toBeNull();
    expect(host.textContent).not.toContain("Recovery failed:");
    expect(host.textContent).not.toContain("Restart only this client");
    expect(restartButton()).toBeUndefined();
    await toggleDetails();
    expect(host.textContent).toContain("Previous recovery attempt failed");
    const history = host.querySelector("details")!;
    expect(history.open).toBe(false);
    expect(history.querySelector("summary")?.textContent).toBe("Resolved provider incident diagnostics");
    expect(history.textContent).toContain("req_failed");
    await act(async () => root.render(createElement("div")));
    sessionStorage.clear();
    await refresh();
    expect(panel()).toBeNull();
    expect(restartButton()).toBeUndefined();
    start("new-failure");
    complete("new-failure", { message: "server overloaded", codexErrorInfo: "serverOverloaded", requestId: "req_failed" });
    await refresh();
    expect(panel()).not.toBeNull();
    expect(host.textContent).toContain("Recovery failed:");
    expect(restartButton().disabled).toBe(false);
    expect(recover).not.toHaveBeenCalled();
  });

  it("keeps blocked-goal guidance after the provider incident is resolved", async () => {
    await show(withWork({ recoveryStatus: "failed", turnStatus: "completed", incidentResolvedByTurnId: "later-turn" }));
    expect(panel()).not.toBeNull();
    expect(host.querySelector("h2")?.textContent).toBe("Codex native work · Goal blocked");
    expect(host.textContent).toContain("/goal resume");
    expect(host.textContent).not.toContain("Recovery failed:");
    expect(restartButton().disabled).toBe(false);
    await show(withWork({ recoveryStatus: "failed", turnStatus: "running", incidentResolvedByTurnId: "later-turn" }));
    expect(restartButton().disabled).toBe(true);
  });
});

function withWork(overrides: Partial<CodexNativeWork>): WorkspaceTab {
  return { ...tab, nativeWork: { ...nativeWork, ...overrides } };
}

async function show(current: WorkspaceTab) {
  currentTab = current;
  await act(async () => root.render(createElement(CodexNativeWorkPanel, { tab: current, onRecover: recover })));
}

function restartButton() {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Restart this Codex client")!;
}

function panel() {
  return host.querySelector(".codex-native-work");
}

async function toggleDetails() {
  await act(async () => {
    const close = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Close native work details");
    if (close) close.click();
    else openNativeWorkDetails(currentTab);
  });
}

it("shows actionable attachment rejection while keeping new conversation recovery separate", async () => {
  const current = withWork({ turnId: undefined, turnStatus: undefined, goalStatus: undefined, lastError: undefined,
    attachmentRejection: { id: "attachment-1", encodedBytes: 33_554_433, maxEncodedBytes: 33_554_432 } });
  await show(current);
  expect(host.textContent).toContain("Attachment upload is too large");
  expect(host.textContent).toContain("Press Up in the terminal to recall the editable goal draft");
  expect(host.textContent).toContain("resize or remove the image");
  expect(host.textContent).toContain("Terminal process: Running");
  expect(host.textContent).toContain("Native turn: Not observed");
  expect(host.textContent).not.toContain("Restart this Codex client");
  expect(host.textContent).not.toContain("transcript");
  expect(recover).not.toHaveBeenCalled();
  await toggleDetails();
  expect(panel()).toBeNull();
  await show({ ...current, nativeWork: { ...current.nativeWork!, attachmentRejection: { ...current.nativeWork!.attachmentRejection!, id: "attachment-2" } } });
  expect(host.textContent).toContain("Attachment upload is too large");
  await show({ ...current, nativeWork: { ...current.nativeWork!, attachmentRejection: undefined, turnStatus: "running", turnId: "accepted" } });
  expect(panel()).toBeNull();
});
