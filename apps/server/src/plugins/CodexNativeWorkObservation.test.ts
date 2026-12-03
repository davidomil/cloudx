import { expect, it } from "vitest";

const { CodexNativeWorkObservation, nativeWorkError } = await import(new URL("../../helpers/codex-native-work.mjs", import.meta.url).href);
const { CodexConversationSelection } = await import(new URL("../../helpers/codex-conversation-selection.mjs", import.meta.url).href);
const executionId = "01a08470-d118-7b72-b1df-439e72e5c744";
const threadId = "01a08470-d118-7b72-b1df-439e72e5c745";
const otherThreadId = "01a08470-d118-7b72-b1df-439e72e5c746";
const requestId = "e8a8a973-5a9d-412c-8142-d1ca46d61146";
const providerError = {
  message: `An error occurred while processing your request. Request ID: ${requestId}. Authorization: Bearer credential. Conversation: private content`,
  codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 200 } },
  additionalDetails: "provider response body with private user content and credentials"
};

function conversation(recovery = false, id = threadId, previousError?: object, previousGoalStatus?: string) {
  const saved: any[] = [];
  const binding = { tabId: `tab-${id}`, executionId, receiptPath: "/unused", ...(recovery ? { expectedThreadId: id, recovery: true, previousError, previousGoalStatus } : {}) };
  const selection = new CodexConversationSelection(binding, () => {});
  const health = new CodexNativeWorkObservation(binding, (value: object) => saved.push(value), selection);
  const fromClient = (message: any) => { selection.fromClient(message); health.fromClient(message); };
  const fromServer = (message: any) => { selection.fromServer(message); health.fromServer(message); };
  fromClient({ id: 1, method: recovery ? "thread/resume" : "thread/start", params: { threadId: id } });
  fromServer({ id: 1, result: { thread: { id, cwd: "/workspace", path: "/native/history.jsonl" } } });
  return {
    health, saved, fromClient, fromServer,
    last: () => saved.at(-1),
    goal: (status: string) => fromServer({ method: "thread/goal/updated", params: { threadId: id, goal: { threadId: id, status, objective: "private objective", tokensUsed: 50, timeUsedSeconds: 30 } } }),
    start: (turnId = "turn") => fromServer({ method: "turn/started", params: { threadId: id, turn: { id: turnId, status: "inProgress" } } }),
    complete: (status = "completed", error?: object, turnId = "turn") => fromServer({ method: "turn/completed", params: { threadId: id, turn: { id: turnId, status, error, items: [{ text: "private answer" }] } } }),
    resumeGoal: () => {
      fromClient({ id: 8, method: "thread/goal/set", params: { threadId: id, status: "active", objective: null } });
      fromServer({ id: 8, result: { goal: { threadId: id, status: "active", objective: "private objective", tokensUsed: 50, timeUsedSeconds: 30 } } });
    }
  };
}

it("retains HTTP 200 as transport evidence when the provider stream later fails", () => {
  const tab = conversation();
  tab.start();
  tab.fromServer({ method: "error", params: { threadId, turnId: "turn", willRetry: true, error: providerError } });
  expect(tab.last()).toMatchObject({ turnStatus: "running", lastError: { kind: "retry", requestId, httpStatusCode: 200 } });
  tab.complete("failed", providerError);
  expect(tab.last()).toMatchObject({ turnStatus: "failed", lastError: { kind: "terminal", requestId, httpStatusCode: 200, code: "responseTooManyFailedAttempts" } });
  expect(tab.last().goalStatus).toBeUndefined();
  expect(JSON.stringify(tab.saved)).not.toMatch(/credential|private|Authorization|provider response body/);
});

it("retains terminal task_complete error exposed through native turn/completed", () => {
  const tab = conversation();
  tab.start();
  // Codex 0.160.0 bespoke_event_handling.rs maps terminal TaskComplete to v2 turn/completed.
  tab.complete("completed", providerError);
  expect(tab.last()).toMatchObject({ turnStatus: "failed", lastError: { kind: "terminal", code: "responseTooManyFailedAttempts", httpStatusCode: 200, requestId } });
});

it("reports native Blocked separately from terminal turn failure and process liveness", () => {
  const tab = conversation();
  tab.goal("active");
  tab.start();
  tab.complete("failed", providerError);
  expect(tab.last().goalStatus).toBe("active");
  tab.goal("blocked");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", goalStatus: "blocked", tabId: `tab-${threadId}`, executionId, threadId });
  expect(tab.last()).not.toHaveProperty("processStatus");
});

it("requires explicit goal reactivation and a subsequent successful native turn", () => {
  const tab = conversation(true, threadId, { ...nativeWorkError(providerError, "terminal") });
  tab.goal("blocked");
  expect(tab.last()).toMatchObject({ recoveryStatus: "awaiting_goal_resume", lastError: { requestId } });
  tab.start("manual-before-resume");
  tab.complete("completed", undefined, "manual-before-resume");
  expect(tab.last().recoveryStatus).toBe("awaiting_goal_resume");
  tab.resumeGoal();
  expect(tab.last().recoveryStatus).toBe("awaiting_turn");
  tab.start("after-resume");
  tab.complete("completed", undefined, "after-resume");
  expect(tab.last().recoveryStatus).toBe("succeeded");
});

it("observes the goal's automatically started turn before its resume request replies", () => {
  const tab = conversation(true);
  tab.goal("blocked");
  const resume = { id: 8, method: "thread/goal/set", params: { threadId, status: "active", objective: null } };
  const original = structuredClone(resume);
  tab.fromClient(resume);
  tab.start("goal-turn");
  tab.fromServer({ id: 8, result: { goal: { threadId, status: "active", objective: "private objective", tokensUsed: 50, timeUsedSeconds: 30 } } });
  expect(resume).toEqual(original);
  expect(tab.last().recoveryStatus).toBe("running");
  tab.complete("completed", undefined, "goal-turn");
  expect(tab.last()).toMatchObject({ recoveryStatus: "succeeded", goalStatus: "active", turnStatus: "completed" });
  expect(JSON.stringify(tab.saved)).not.toContain("private objective");
  expect(tab.last()).not.toHaveProperty("tokensUsed");
});

it("does not treat an unsolicited active update or a new objective as goal resume", () => {
  const tab = conversation(true);
  tab.goal("blocked");
  tab.goal("active");
  tab.start();
  tab.complete();
  expect(tab.last().recoveryStatus).not.toBe("succeeded");
  tab.fromClient({ id: 7, method: "thread/goal/set", params: { threadId, status: "active", objective: "different objective" } });
  tab.fromServer({ id: 7, result: { goal: { threadId, status: "active" } } });
  expect(tab.last().recoveryStatus).not.toBe("succeeded");
});

it("does not count clearing the token budget as preservation-only goal resume", () => {
  const tab = conversation(true, threadId, undefined, "blocked");
  tab.fromClient({ id: 7, method: "thread/goal/set", params: { threadId, status: "active", objective: null, tokenBudget: null } });
  tab.start();
  tab.fromServer({ id: 7, result: { goal: { threadId, status: "active", tokenBudget: null } } });
  tab.complete();
  expect(tab.last().recoveryStatus).not.toBe("succeeded");
});

it.each(["active", "complete", "none"])("allows recovery with a %s goal only after a native completed turn", status => {
  const tab = conversation(true);
  if (status === "none") tab.fromServer({ method: "thread/goal/cleared", params: { threadId } });
  else tab.goal(status);
  expect(tab.last().recoveryStatus).toBe("awaiting_turn");
  tab.start();
  expect(tab.last().recoveryStatus).toBe("running");
  tab.complete();
  expect(tab.last().recoveryStatus).toBe("succeeded");
});

it("does not accept saved-history completion but supports no-goal clients without goal snapshots", () => {
  const tab = conversation(true);
  tab.complete();
  expect(tab.last().recoveryStatus).toBe("awaiting_turn");
  tab.start("new-turn");
  tab.complete("completed", undefined, "new-turn");
  expect(tab.last().recoveryStatus).toBe("succeeded");
});

it("retains provider diagnostics and confirms no-goal recovery after the resume goal query is rejected", () => {
  const failed = conversation();
  failed.start();
  failed.complete("failed", providerError);
  const savedError = failed.last().lastError;
  const resumed = conversation(true, threadId, savedError);
  resumed.fromClient({ id: 7, method: "thread/goal/get", params: { threadId } });
  resumed.fromServer({ id: 7, error: { code: -32600, message: "goals feature is disabled" } });
  expect(resumed.last()).toMatchObject({ recoveryStatus: "awaiting_turn", lastError: savedError });
  resumed.start("recovery-turn");
  resumed.complete("completed", undefined, "recovery-turn");
  expect(resumed.last()).toMatchObject({ turnStatus: "completed", recoveryStatus: "succeeded", lastError: savedError });
  expect(resumed.last().goalStatus).toBeUndefined();
});

it.each(["thread/goal/get", "thread/goal/set"])("keeps known blocked-goal protection and provider diagnostics after %s is rejected", method => {
  const savedError = nativeWorkError(providerError, "terminal");
  const tab = conversation(true, threadId, savedError, "blocked");
  tab.fromClient({ id: 7, method, params: { threadId, status: "active" } });
  tab.fromServer({ id: 7, error: { code: -32600, message: "goals feature is disabled" } });
  expect(tab.last()).toMatchObject({ recoveryStatus: "awaiting_goal_resume", goalStatus: "blocked", lastError: savedError });
  tab.start();
  tab.complete();
  expect(tab.last()).toMatchObject({ turnStatus: "completed", recoveryStatus: "awaiting_goal_resume", goalStatus: "blocked", lastError: savedError });
});

it("still fails recovery when the native turn start is rejected", () => {
  const tab = conversation(true);
  tab.fromClient({ id: 7, method: "turn/start", params: { threadId } });
  tab.fromServer({ id: 7, error: providerError });
  expect(tab.last()).toMatchObject({ turnStatus: "failed", recoveryStatus: "failed", lastError: { kind: "terminal", requestId } });
});

it("identifies each rejected native start once while keeping routine and duplicate observations stable", () => {
  const tab = conversation();
  const rejected = (id: number) => {
    tab.fromClient({ id, method: "turn/start", params: { threadId } });
    tab.fromServer({ id, error: providerError });
    return tab.last().lastError;
  };
  const first = rejected(71);
  expect(first.incidentId).toMatch(/^[a-f0-9-]{36}$/);
  expect(tab.last().turnId).toBeUndefined();
  tab.goal("blocked");
  expect(tab.last().lastError).toEqual(first);
  const count = tab.saved.length;
  tab.fromServer({ id: 71, error: providerError });
  expect(tab.saved).toHaveLength(count);
  const next = rejected(72);
  expect(next.incidentId).not.toBe(first.incidentId);
  expect({ ...next, incidentId: undefined, observedAt: undefined }).toEqual({ ...first, incidentId: undefined, observedAt: undefined });
  expect(tab.last().turnId).toBeUndefined();
  expect(conversation(true, threadId, next).last().lastError).toEqual(next);
  expect(JSON.stringify(tab.saved)).not.toMatch(/credential|private|Authorization/);
});

it("does not accept native incident identities or restore malformed identities", () => {
  expect(nativeWorkError({ ...providerError, incidentId: "provider-identity" }, "terminal")).not.toHaveProperty("incidentId");
  const restored = conversation(true, threadId, { ...nativeWorkError(providerError, "terminal"), incidentId: "../invalid" });
  expect(restored.last().lastError).not.toHaveProperty("incidentId");
});

it.each(["terminal", "retry"])("preserves the complete saved other processing-error diagnostic on exact resume for %s receipts", kind => {
  const savedError = nativeWorkError({ ...providerError, codexErrorInfo: "other", httpStatusCode: 200 }, kind);
  expect(savedError).toEqual({ message: "The provider reported an internal processing error.", kind, classification: "unclassified", code: "other", requestId, httpStatusCode: 200 });
  const tab = conversation(true, threadId, savedError);
  expect(tab.last().lastError).toEqual(savedError);
  expect(JSON.stringify(tab.saved)).not.toMatch(/credential|private|Authorization|provider response body/);
});

it("restores only accepted safe messages and supported diagnostic fields", () => {
  const safe = nativeWorkError(providerError, "terminal");
  const restored = conversation(true, threadId, { ...safe, credentials: "secret", additionalDetails: "private conversation" });
  expect(restored.last().lastError).toEqual(safe);
  expect(JSON.stringify(restored.saved)).not.toMatch(/secret|private|credentials|additionalDetails/);
  const unsafe = conversation(true, threadId, {
    message: "Authorization: Bearer secret; private conversation", kind: "terminal", code: "other",
    requestId: "secret", httpStatusCode: 900, additionalDetails: "private request body"
  });
  expect(unsafe.last().lastError).toEqual({ message: "Codex reported a native turn error.", kind: "terminal", classification: "unclassified", code: "other" });
  expect(JSON.stringify(unsafe.saved)).not.toMatch(/secret|private|Authorization|additionalDetails/);
});

it("requires reactivation of a previously known blocked goal even before its native snapshot", () => {
  const tab = conversation(true, threadId, undefined, "blocked");
  expect(tab.last()).toMatchObject({ goalStatus: "blocked", recoveryStatus: "awaiting_goal_resume" });
  tab.start();
  tab.complete();
  expect(tab.last().recoveryStatus).toBe("awaiting_goal_resume");
});

it.each(["awaiting_goal_resume", "failed", "succeeded"])("allows deliberate native navigation away from %s recovery after exact initial resume", status => {
  const tab = conversation(true, threadId, undefined, "blocked");
  if (status === "succeeded") tab.resumeGoal();
  if (status !== "awaiting_goal_resume") {
    tab.start();
    tab.complete(status === "failed" ? "failed" : "completed", status === "failed" ? providerError : undefined);
  }
  expect(tab.last().recoveryStatus).toBe(status);
  tab.fromClient({ id: 3, method: "thread/start", params: {} });
  tab.fromServer({ id: 3, result: { thread: { id: otherThreadId, cwd: "/workspace" } } });
  expect(tab.last()).toMatchObject({ threadId: otherThreadId });
  expect(tab.last().recoveryStatus).toBeUndefined();
  expect(tab.last().lastError).toBeUndefined();
});

it("retains repeated recovery failure and native blocked protection without restarting or looping", () => {
  const tab = conversation(true);
  tab.goal("blocked");
  tab.resumeGoal();
  tab.start();
  tab.fromServer({ method: "error", params: { threadId, turnId: "turn", willRetry: false, error: providerError } });
  tab.complete("failed", providerError);
  tab.goal("blocked");
  expect(tab.last()).toMatchObject({ recoveryStatus: "failed", goalStatus: "blocked", turnStatus: "failed", lastError: { kind: "terminal", requestId } });
  tab.resumeGoal();
  tab.start("another-turn");
  tab.complete("completed", undefined, "another-turn");
  expect(tab.last()).toMatchObject({ recoveryStatus: "failed", turnStatus: "completed", goalStatus: "active",
    incidentResolvedByTurnId: "another-turn", lastError: { kind: "terminal", requestId } });
});

it("resolves a failed recovery incident only after a later matching successful native turn", () => {
  const tab = conversation(true);
  tab.start("failed-recovery");
  tab.complete("failed", providerError, "failed-recovery");
  const failure = tab.last().lastError;
  tab.goal("complete");
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  tab.start("later-turn");
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  tab.fromServer({ method: "turn/completed", params: { threadId: otherThreadId, turn: { id: "later-turn", status: "completed" } } });
  tab.complete("completed", undefined, "unrelated-turn");
  expect(tab.last()).toMatchObject({ turnStatus: "running", recoveryStatus: "failed" });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  tab.complete("completed", undefined, "later-turn");
  expect(tab.last()).toMatchObject({ turnStatus: "completed", recoveryStatus: "failed", incidentResolvedByTurnId: "later-turn", lastError: failure });
  tab.goal("active");
  expect(tab.last().incidentResolvedByTurnId).toBe("later-turn");
  tab.start("new-failure");
  tab.complete("failed", providerError, "new-failure");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", recoveryStatus: "failed", lastError: { ...failure, observedAt: expect.any(String), turnId: "new-failure" } });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
});

it.each(["completion-error", "terminal-notification", "interrupted"])("retains the active incident after later %s", outcome => {
  const tab = conversation(true);
  tab.start("failed-recovery");
  tab.complete("failed", providerError, "failed-recovery");
  tab.start("later-turn");
  if (outcome === "terminal-notification") tab.fromServer({ method: "error", params: { threadId, turnId: "later-turn", willRetry: false, error: providerError } });
  tab.complete(outcome === "interrupted" ? "interrupted" : "completed", outcome === "completion-error" ? providerError : undefined, "later-turn");
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  expect(tab.last().recoveryStatus).toBe("failed");
});

it("does not resolve saved failure from an unobserved historical completion", () => {
  const tab = conversation(true, threadId, nativeWorkError(providerError, "terminal"));
  tab.complete("completed", undefined, "historical-turn");
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  expect(tab.last().recoveryStatus).toBe("awaiting_turn");
});

it("keeps blocked-goal guidance independent of a resolved provider incident", () => {
  const tab = conversation(true);
  tab.start("failed-recovery");
  tab.complete("failed", providerError, "failed-recovery");
  tab.goal("blocked");
  tab.start("later-turn");
  tab.complete("completed", undefined, "later-turn");
  expect(tab.last()).toMatchObject({ goalStatus: "blocked", recoveryStatus: "failed", incidentResolvedByTurnId: "later-turn" });
});

it("keeps parallel and auxiliary conversations from changing selected-tab health", () => {
  const tab = conversation();
  const parallel = conversation(false, otherThreadId);
  parallel.goal("active");
  parallel.start("healthy");
  tab.start();
  tab.fromServer({ method: "error", params: { threadId: otherThreadId, turnId: "healthy", willRetry: false, error: providerError } });
  tab.fromServer({ method: "thread/goal/updated", params: { threadId: otherThreadId, goal: { threadId: otherThreadId, status: "blocked" } } });
  tab.complete("failed", providerError);
  parallel.complete("completed", undefined, "healthy");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", threadId });
  expect(parallel.last()).toMatchObject({ turnStatus: "completed", goalStatus: "active", threadId: otherThreadId });
  expect(parallel.last().lastError).toBeUndefined();
});

it("rejects stale recovery binding and stops observation after ambiguous foreground navigation", () => {
  const save = () => {};
  const binding = { tabId: "tab", executionId, receiptPath: "/unused", recovery: true, expectedThreadId: threadId };
  expect(() => new CodexNativeWorkObservation({ ...binding, expectedThreadId: undefined }, save, {})).toThrow("binding");
  const stale = new CodexNativeWorkObservation(binding, save, { selectedThreadId: otherThreadId });
  expect(() => stale.fromServer({})).toThrow("different conversation");
  const tab = conversation();
  tab.fromClient({ id: 2, method: "thread/resume", params: { threadId: otherThreadId } });
  tab.fromServer({ id: 2, result: { thread: { id: otherThreadId, cwd: "/workspace" } } });
  expect(tab.last().threadId).toBe(otherThreadId);
  tab.fromClient({ id: 3, method: "thread/read", params: { threadId } });
  const count = tab.saved.length;
  tab.start("ignored");
  expect(tab.saved).toHaveLength(count);
});

it("extracts only supported bounded error classifications and request IDs", () => {
  expect(nativeWorkError({ message: "very high demand; user prompt follows", codexErrorInfo: "serverOverloaded" }, "retry")).toEqual({ message: "The provider is experiencing high demand.", kind: "retry", classification: "capacity", code: "serverOverloaded" });
  const unsafe = nativeWorkError({ message: "Authorization: Bearer secret\nprivate conversation", additionalDetails: "secret", codexErrorInfo: "private-secret", requestId: "secret", httpStatusCode: 900 }, "terminal");
  expect(unsafe).toEqual({ message: "Provider block reason unavailable. The native error is unclassified; inspect provider access or contact support.", kind: "terminal", classification: "unclassified" });
  expect(nativeWorkError({ message: `${"x".repeat(4096)} Request ID: ${requestId}` }, "terminal")).not.toHaveProperty("requestId");
});

const recordedBlock = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";

it.each(["cyberPolicy", "misalignmentPolicyViolation", "unauthorized", undefined])("keeps an unresolved %s incident through recovery retries and generic failure", code => {
  const original = nativeWorkError({ message: recordedBlock, codexErrorInfo: code, requestId: "req_original" }, "terminal", {
    executionId: otherThreadId, threadId, turnId: "original-failed-turn", model: "gpt-6.1-sol", observedAt: "2026-12-05T04:00:00Z"
  });
  const tab = conversation(true, threadId, original, "blocked");
  tab.resumeGoal();
  tab.start("recovery-turn");
  tab.fromServer({ method: "error", params: { threadId, turnId: "recovery-turn", willRetry: true,
    error: { codexErrorInfo: "responseStreamDisconnected", message: "Reconnecting; PRIVATE_FIXTURE_PROMPT", requestId: "req_recovery" } } });
  expect(tab.last()).toMatchObject({ turnStatus: "running", recoveryStatus: "running", lastError: original });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  tab.complete("failed", { codexErrorInfo: "other", message: "high demand; PRIVATE_FIXTURE_PROMPT", requestId: "req_generic" }, "recovery-turn");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", recoveryStatus: "failed", lastError: original });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  expect(JSON.stringify(tab.saved)).not.toContain("PRIVATE_FIXTURE_PROMPT");
  tab.start("cancelled-turn");
  tab.complete("interrupted", undefined, "cancelled-turn");
  expect(tab.last().lastError).toEqual(original);
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
  tab.start("successful-turn");
  tab.complete("completed", undefined, "successful-turn");
  expect(tab.last()).toMatchObject({ incidentResolvedByTurnId: "successful-turn", lastError: original });
  tab.start("later-failure");
  tab.complete("failed", { codexErrorInfo: "other", message: "Another failure" }, "later-failure");
  expect(tab.last().lastError).toMatchObject({ executionId, turnId: "later-failure", code: "other" });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
});

it.each(["notification", "completion"])("upgrades a matching unclassified native stop from a typed %s", via => {
  const tab = conversation();
  tab.start("policy-turn");
  tab.fromServer({ method: "error", params: { threadId, turnId: "policy-turn", willRetry: false,
    error: { message: recordedBlock } } });
  const original = tab.last().lastError;
  const typed = { codexErrorInfo: "cyberPolicy", message: "high demand", requestId: "req_typed" };
  if (via === "notification") {
    tab.fromServer({ method: "error", params: { threadId, turnId: "policy-turn", willRetry: false, error: typed } });
    tab.complete("failed", { codexErrorInfo: "other", message: "high demand" }, "policy-turn");
  } else tab.complete("failed", typed, "policy-turn");
  expect(tab.last().lastError).toMatchObject({ classification: "policy", code: "cyberPolicy", requestId: "req_typed",
    executionId: original.executionId, threadId: original.threadId, turnId: original.turnId, observedAt: original.observedAt });
});

it("keeps the recorded untyped safety explanation and request identity through a generic completion", () => {
  const tab = conversation();
  tab.start("untyped-stop");
  tab.fromServer({ method: "error", params: { threadId, turnId: "untyped-stop", willRetry: false,
    error: { message: recordedBlock, requestId: "req_original" } } });
  const original = tab.last().lastError;
  tab.complete("failed", { codexErrorInfo: "other", message: "high demand", requestId: "req_generic" }, "untyped-stop");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", lastError: original });
  expect(tab.last().lastError.message).toContain("provider safety or access block was reported");
  expect(tab.last().lastError.requestId).toBe("req_original");
});

it("explains the recorded untyped block without inventing a native policy code or retaining prompt content", () => {
  const error = nativeWorkError({ message: `${recordedBlock} Authorization: Bearer PRIVATE_FIXTURE_SECRET; private request` }, "terminal");
  expect(error).toMatchObject({ classification: "unclassified", kind: "terminal" });
  expect(error.message).toContain("provider safety or access block was reported");
  expect(error.message).toContain("unclassified");
  expect(error).not.toHaveProperty("code");
  expect(JSON.stringify(error)).not.toMatch(/PRIVATE_FIXTURE_SECRET|private request|try rephrasing|status-and-access/);
});

it.each(["cyberPolicy", "misalignmentPolicyViolation", "unauthorized"])("gives typed %s priority over overload wording", code => {
  for (const info of [code, { [code]: { httpStatusCode: 403 } }]) {
    const error = nativeWorkError({ message: `${recordedBlock} high demand; server overloaded; private prompt`, codexErrorInfo: info }, "terminal");
    expect(error).toMatchObject({ code, classification: code === "unauthorized" ? "access" : "policy" });
    expect(error.message).not.toMatch(/high demand|overloaded|private prompt/);
  }
  const restored = conversation(true, threadId, { code, kind: "terminal", message: "The provider is experiencing high demand." });
  expect(restored.last().lastError.message).not.toContain("high demand");
});

it.each([undefined, "unknownProviderCode", "other"])("does not infer capacity from overload words with code %s", code => {
  const error = nativeWorkError({ message: "high demand; server overloaded; private request", codexErrorInfo: code }, "terminal");
  expect(error.classification).toBe("unclassified");
  expect(error.code).not.toBe("serverOverloaded");
  expect(error.message).not.toContain("high demand");
});

it("keeps an authoritative terminal policy stop when completion supplies only a generic error", () => {
  const tab = conversation();
  tab.start("policy-turn");
  tab.fromServer({ method: "error", params: { threadId, turnId: "policy-turn", willRetry: false,
    error: { codexErrorInfo: "cyberPolicy", message: "stopped", requestId: "req_policy" } } });
  const incident = tab.last().lastError;
  tab.complete("failed", { message: "high demand" }, "policy-turn");
  expect(tab.last()).toMatchObject({ turnStatus: "failed", lastError: incident });
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
});

it("retains the exact policy incident across routine updates, cancellation and same-conversation recovery", () => {
  const tab = conversation();
  tab.fromClient({ id: 2, method: "turn/start", params: { threadId, model: "gpt-6.1-sol", input: [{ text: "private prompt" }] } });
  tab.fromServer({ id: 2, result: { turn: { id: "policy-turn" } } });
  const native = { message: `${recordedBlock} high demand`, codexErrorInfo: "cyberPolicy", requestId: "req_policy" };
  tab.fromServer({ method: "error", params: { threadId, turnId: "policy-turn", willRetry: false, error: native } });
  const incident = tab.last().lastError;
  expect(incident).toMatchObject({ classification: "policy", code: "cyberPolicy", requestId: "req_policy", observedAt: expect.any(String),
    executionId, threadId, turnId: "policy-turn", model: "gpt-6.1-sol" });
  tab.complete("failed", { ...native, requestId: undefined }, "policy-turn");
  tab.goal("blocked");
  expect(tab.last().lastError).toEqual(incident);
  const restored = conversation(true, threadId, incident, "blocked");
  expect(restored.last()).toMatchObject({ recoveryStatus: "awaiting_goal_resume", lastError: incident });
  restored.start("cancelled-recovery");
  restored.complete("interrupted", undefined, "cancelled-recovery");
  expect(restored.last().incidentResolvedByTurnId).toBeUndefined();
  expect(restored.last().lastError).toEqual(incident);
  restored.resumeGoal();
  restored.start("deliberate-recovery");
  restored.complete("completed", undefined, "stale-turn");
  expect(restored.last().incidentResolvedByTurnId).toBeUndefined();
  restored.complete("completed", undefined, "deliberate-recovery");
  expect(restored.last()).toMatchObject({ incidentResolvedByTurnId: "deliberate-recovery", lastError: incident });
  expect(JSON.stringify(tab.saved)).not.toMatch(/private prompt|tokensUsed|timeUsedSeconds|objective/);
});

it("does not attribute a rejected policy start to a previously completed turn", () => {
  const tab = conversation();
  tab.start("previous-turn");
  tab.complete("completed", undefined, "previous-turn");
  tab.fromClient({ id: 2, method: "turn/start", params: { threadId } });
  tab.fromServer({ id: 2, error: { message: recordedBlock } });
  expect(tab.last().turnId).toBeUndefined();
  expect(tab.last().lastError).toMatchObject({ incidentId: expect.any(String), executionId, threadId, classification: "unclassified" });
  expect(tab.last().lastError.turnId).toBeUndefined();
  tab.complete("completed", undefined, "previous-turn");
  expect(tab.last().incidentResolvedByTurnId).toBeUndefined();
});

it("records an attachment rejection without a failed turn, clears it on actual turn start, and isolates selection", () => {
  const tab = conversation();
  const rejection = { encodedBytes: 33_554_433, maxEncodedBytes: 33_554_432 };
  tab.health.rejectAttachment(rejection);
  expect(tab.last()).toMatchObject({ attachmentRejection: rejection });
  const rejectionId = tab.last().attachmentRejection.id;
  tab.health.rejectAttachment(rejection);
  expect(tab.last().attachmentRejection.id).not.toBe(rejectionId);
  expect(tab.last().turnStatus).toBeUndefined();
  expect(tab.last().lastError).toBeUndefined();
  expect(tab.last().recoveryStatus).toBeUndefined();
  tab.start();
  expect(tab.last().attachmentRejection).toBeUndefined();
  tab.health.rejectAttachment(rejection);
  tab.fromClient({ id: 20, method: "thread/start", params: {} });
  tab.fromServer({ id: 20, result: { thread: { id: otherThreadId, cwd: "/workspace", path: "/native/other.jsonl" } } });
  expect(tab.last().attachmentRejection).toBeUndefined();
  expect(tab.last().threadId).toBe(otherThreadId);
});

it("does not invent an attachment receipt before native selection", () => {
  const saved: object[] = [];
  const health = new CodexNativeWorkObservation({ tabId: "new", executionId, receiptPath: "/unused" }, (value: object) => saved.push(value));
  health.rejectAttachment({ encodedBytes: 33_554_433, maxEncodedBytes: 33_554_432 });
  expect(saved).toEqual([]);
});
