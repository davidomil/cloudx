import { describe, expect, it } from "vitest";
import { isCodexNativeWork, parseCodexNativeWork, type CodexNativeWork } from "./codexNativeWork.js";
import { isCompleteWorkspaceTab } from "./index.js";

const work: CodexNativeWork = {
  version: 1, tabId: "tab-1", executionId: "execution-1", threadId: "conversation-1", updatedAt: "2026-10-12T20:28:20.356Z",
  turnId: "turn-1", turnStatus: "failed", goalStatus: "blocked",
  lastError: { message: "The provider response stream ended before completion.", kind: "terminal", code: "responseStreamDisconnected", httpStatusCode: 200, requestId: "request-1" }
};

describe("native work contracts", () => {
  it("retains structured failure separately from process liveness", () => {
    expect(parseCodexNativeWork(work)).toEqual(work);
    expect(isCompleteWorkspaceTab({ id: work.tabId, pluginId: "codex-terminal", title: "Codex", cwd: "/project", status: "running",
      createdAt: work.updatedAt, updatedAt: work.updatedAt, indicator: { color: "green", label: "OK", updatedAt: work.updatedAt }, nativeWork: work })).toBe(true);
  });

  it("projects diagnostics without leaking unknown native content", () => {
    const projected = parseCodexNativeWork({ ...work, goal: { objective: "private objective" }, lastError: { ...work.lastError, additionalDetails: "private prompt", credentials: "private token" } });
    expect(projected).toEqual(work);
    expect(JSON.stringify(projected)).not.toContain("private");
  });

  it.each(["incident-1", "a".repeat(128)])("retains a bounded incident identity while excluding unknown error content (%s)", incidentId => {
    const incident = { ...work, lastError: { ...work.lastError!, incidentId } };
    expect(isCodexNativeWork(incident)).toBe(true);
    const projected = parseCodexNativeWork({ ...incident, lastError: { ...incident.lastError, transcript: "private content" } });
    expect(projected).toEqual(incident);
    expect(JSON.stringify(projected)).not.toContain("private content");
  });

  it.each(["", "../incident", "incident with spaces", "a".repeat(129), 1, null])("rejects a malformed incident identity: %j", incidentId => {
    const incident = { ...work, lastError: { ...work.lastError!, incidentId } };
    expect(isCodexNativeWork(incident)).toBe(false);
    expect(() => parseCodexNativeWork(incident)).toThrow("Invalid Codex native work");
  });

  it("preserves the native turn that resolved an incident separately from failed recovery history", () => {
    const resolved = { ...work, turnStatus: "completed", goalStatus: "active", recoveryStatus: "failed", incidentResolvedByTurnId: "later-turn" };
    expect(parseCodexNativeWork(resolved)).toEqual(resolved);
  });

  it("retains redacted policy incident origin when the current execution and turn change", () => {
    const incident = { ...work.lastError!, classification: "policy" as const, observedAt: work.updatedAt, model: "gpt-6.1-sol",
      executionId: work.executionId, threadId: work.threadId, turnId: work.turnId, workerId: "worker-1", attemptId: "attempt-1" };
    const resumed = { ...work, executionId: "restarted-execution", turnId: "next-turn", lastError: incident };
    expect(parseCodexNativeWork({ ...resumed, lastError: { ...incident, prompt: "private request" } })).toEqual(resumed);
  });

  it.each([
    { classification: "retryable" }, { observedAt: "unknown" }, { observedAt: "1".repeat(65) },
    { model: "private prompt content" }, { model: "a".repeat(129) }, { model: null },
    { executionId: "../execution" }, { threadId: "" }, { turnId: null }, { workerId: "with spaces" }, { attemptId: "a".repeat(129) }
  ])("rejects malformed incident metadata: %j", metadata => {
    expect(isCodexNativeWork({ ...work, lastError: { ...work.lastError, ...metadata } })).toBe(false);
  });

  it.each([
    { version: 2 }, { tabId: "../tab" }, { executionId: "" }, { threadId: null }, { updatedAt: "unknown" },
    { turnStatus: "idle" }, { goalStatus: "failed" }, { recoveryStatus: "ready" },
    { incidentResolvedByTurnId: "../turn" }, { incidentResolvedByTurnId: "" }, { incidentResolvedByTurnId: null },
    { lastError: { message: "x".repeat(1025), kind: "terminal" } },
    { lastError: { message: "error", kind: "terminal", httpStatusCode: 200.5 } },
    { lastError: { message: "error", kind: "terminal", code: "private content" } },
    { lastError: { message: "error", kind: "terminal", requestId: "../../credentials" } }
  ])("rejects malformed native observations: %j", patch => {
    expect(isCodexNativeWork({ ...work, ...patch })).toBe(false);
    expect(() => parseCodexNativeWork({ ...work, ...patch })).toThrow("Invalid Codex native work");
  });
});

it("projects attachment size metadata without original content", () => {
  const rejection = { id: "attachment-1", encodedBytes: 33_554_433, maxEncodedBytes: 33_554_432 };
  expect(parseCodexNativeWork({ ...work, attachmentRejection: { ...rejection, path: "/private/image.png", dataBase64: "private" } })).toEqual({ ...work, attachmentRejection: rejection });
});

it("preserves provider incident origin alongside a rejected attachment without private content", () => {
  const lastError = { ...work.lastError!, classification: "policy" as const, observedAt: work.updatedAt,
    model: "gpt-6.1-sol", executionId: "original-execution", threadId: work.threadId, turnId: "original-turn",
    workerId: "worker-1", attemptId: "attempt-1" };
  const attachmentRejection = { id: "attachment-1", encodedBytes: 33_554_433, maxEncodedBytes: 33_554_432 };
  const expected = { ...work, lastError, attachmentRejection };
  expect(parseCodexNativeWork({ ...expected,
    lastError: { ...lastError, prompt: "private prompt" },
    attachmentRejection: { ...attachmentRejection, path: "/private/image.png", dataBase64: "private image" }
  })).toEqual(expected);
  expect(isCodexNativeWork({ ...expected, lastError: { ...lastError, model: "private prompt" } })).toBe(false);
  expect(isCodexNativeWork({ ...expected, attachmentRejection: { ...attachmentRejection, encodedBytes: 0 } })).toBe(false);
});

it.each([null, {}, { encodedBytes: 1, maxEncodedBytes: 2 }, { encodedBytes: 2, maxEncodedBytes: 2 },
  { encodedBytes: 2, maxEncodedBytes: 0 }, { encodedBytes: Infinity, maxEncodedBytes: 1 },
  { encodedBytes: 2.5, maxEncodedBytes: 1 }, { encodedBytes: 2, maxEncodedBytes: "1" }])("rejects invalid attachment size metadata: %j", attachmentRejection => {
  const rejection = attachmentRejection && typeof attachmentRejection === "object" ? { id: "attachment-1", ...attachmentRejection } : attachmentRejection;
  expect(isCodexNativeWork({ ...work, attachmentRejection: rejection })).toBe(false);
});
