import { describe, expect, it } from "vitest";
import type { ForgeTurnCompletion } from "@cloudx/shared";
const { CodexWorkerTurn } = await import(new URL("../../helpers/codex-worker-bridge.mjs", import.meta.url).href);

function fixture() {
  const receipts: ForgeTurnCompletion[] = [];
  const turn = new CodexWorkerTurn({ workerId: "worker", attemptId: "attempt", executionId: "execution", expectedThreadId: "conversation" }, (receipt: ForgeTurnCompletion) => receipts.push(receipt));
  turn.fromClient({ id: 4, method: "turn/start", params: { threadId: "conversation", model: "gpt-6-astra" } });
  return { receipts, turn, started: { id: 4, result: { turn: { id: "turn" } } } };
}
const completion = (error: unknown, threadId = "conversation", turnId = "turn") => ({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });

describe("Owned native model-capacity receipts", () => {
  it.each(["cyberPolicy", "misalignmentPolicyViolation", "unauthorized"].flatMap(code =>
    ["notification", "completion"].flatMap(via => [false, true].map(requestKnown => ({ code, via, requestKnown })))
  ))("upgrades an unclassified stop to $code from a matching $via while keeping its origin (request known: $requestKnown)", ({ code, via, requestKnown }) => {
    const f = fixture();
    f.turn.fromServer(f.started);
    f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false,
      error: { message: "Possible cybersecurity risk. Daybreak access. PRIVATE_FIXTURE_PROMPT", httpStatusCode: 200,
        ...(requestKnown ? { requestId: "req_original" } : {}) } } });
    const original = f.receipts.at(-1)!.providerIncident!;
    const typed = { message: "high demand; PRIVATE_FIXTURE_PROMPT", codexErrorInfo: code, requestId: "req_policy", httpStatusCode: 403 };
    if (via === "notification") {
      f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false, error: typed } });
      f.turn.fromServer(completion({ message: "high demand", codexErrorInfo: "other" }));
    } else f.turn.fromServer(completion(typed));
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", nativeError: { code }, providerIncident: {
      classification: code === "unauthorized" ? "access" : "policy", code, requestId: requestKnown ? "req_original" : "req_policy", httpStatusCode: 200,
      executionId: original.executionId, threadId: original.threadId, turnId: original.turnId,
      workerId: original.workerId, attemptId: original.attemptId, model: original.model, observedAt: original.observedAt
    } });
    expect(JSON.stringify(f.receipts)).not.toContain("PRIVATE_FIXTURE_PROMPT");
  });

  it.each([undefined, "cyberPolicy", "misalignmentPolicyViolation", "unauthorized"])("keeps a terminal %s stop out of capacity classification", code => {
    const f = fixture();
    f.turn.fromServer(f.started);
    f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false,
      error: { message: "Possible cybersecurity risk", codexErrorInfo: code, requestId: "req_initial" } } });
    const original = f.receipts.at(-1)!.providerIncident!;
    f.turn.fromServer(completion({ message: "high demand", codexErrorInfo: "serverOverloaded" }));
    expect(f.receipts.at(-1)?.providerIncident).toEqual(original);
    expect(f.receipts.at(-1)?.nativeError?.code).not.toBe("serverOverloaded");
    expect(f.receipts.at(-1)?.status).toBe("failed");
  });

  it.each(["codexErrorInfo", "codex_error_info"])("preserves terminal %s classification", field => {
    const f = fixture();
    f.turn.fromServer(f.started);
    f.turn.fromServer(completion({ message: "At capacity", [field]: field === "codexErrorInfo" ? "serverOverloaded" : "server_overloaded" }));
    expect(f.receipts.at(-1)).toMatchObject({ workerId: "worker", attemptId: "attempt", executionId: "execution", threadId: "conversation", turnId: "turn", status: "failed", nativeError: { code: field === "codexErrorInfo" ? "serverOverloaded" : "server_overloaded" } });
  });

  it.each([true, false])("keeps error notifications with willRetry=%s active until matching turn completion", willRetry => {
    const f = fixture();
    f.turn.fromServer(f.started);
    f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "turn", willRetry, error: { message: "At capacity", codexErrorInfo: "serverOverloaded" } } });
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({ status: "running" });
    expect(f.receipts[0]?.nativeError).toBeUndefined();
  });

  it("correlates queued terminal completion after native turn admission", () => {
    const f = fixture();
    f.turn.fromServer(completion({ message: "At capacity", codexErrorInfo: "serverOverloaded" }));
    expect(f.receipts).toHaveLength(0);
    f.turn.fromServer(f.started);
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", nativeError: { code: "serverOverloaded" } });
  });

  it("ignores other conversations and turns and does not classify arbitrary text", () => {
    const f = fixture();
    f.turn.fromServer(f.started);
    f.turn.fromServer(completion({ message: "At capacity", codexErrorInfo: "serverOverloaded" }, "other"));
    f.turn.fromServer(completion({ message: "At capacity", codexErrorInfo: "serverOverloaded" }, "conversation", "other"));
    expect(f.receipts.at(-1)?.status).toBe("running");
    f.turn.fromServer(completion({ message: "Selected model is at capacity. Please try a different model." }));
    expect(f.receipts.at(-1)?.nativeError).toBeUndefined();
  });

  it.each(["cyberPolicy", "misalignmentPolicyViolation", "unauthorized"])("retains %s before a completion with no error", code => {
    const f = fixture();
    f.turn.fromServer(f.started);
    const incident = { method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false,
      error: { message: "High demand. Authorization: Bearer secret; private rejected prompt", codexErrorInfo: code, requestId: "req_policy" } } };
    f.turn.fromServer(incident);
    const savedIncident = f.receipts.at(-1)?.providerIncident;
    expect(savedIncident).toMatchObject({ code, classification: code === "unauthorized" ? "access" : "policy",
      workerId: "worker", attemptId: "attempt", executionId: "execution", threadId: "conversation", turnId: "turn",
      model: "gpt-6-astra", observedAt: expect.any(String), requestId: "req_policy" });
    expect(f.receipts.at(-1)?.status).toBe("running");
    f.turn.fromServer(completion(undefined));
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", nativeError: { code }, providerIncident: savedIncident });
    expect(JSON.stringify(f.receipts)).not.toMatch(/secret|private rejected prompt|high demand/i);
  });

  it("correlates an early access stop with the admitted turn in event order", () => {
    const f = fixture();
    f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "stale", willRetry: false,
      error: { message: "blocked", codexErrorInfo: "cyberPolicy" } } });
    f.turn.fromServer({ method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false,
      error: { message: "blocked", codexErrorInfo: "cyberPolicy" } } });
    f.turn.fromServer(completion(undefined));
    f.turn.fromServer(f.started);
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", providerIncident: { code: "cyberPolicy", turnId: "turn" } });
    expect(f.receipts.filter(receipt => receipt.providerIncident)).toHaveLength(2);
  });

  it("ignores stale and request-shaped policy notifications", () => {
    const f = fixture();
    f.turn.fromServer(f.started);
    const incident = { method: "error", params: { threadId: "conversation", turnId: "turn", willRetry: false,
      error: { message: "blocked", codexErrorInfo: "cyberPolicy" } } };
    f.turn.fromServer({ ...incident, id: 99 });
    f.turn.fromServer({ ...incident, params: { ...incident.params, threadId: "stale" } });
    f.turn.fromServer({ ...incident, params: { ...incident.params, turnId: "stale" } });
    expect(f.receipts).toHaveLength(1);
    f.turn.fromServer(completion({ message: "arbitrary secret", codexErrorInfo: "unknownFutureCode" }));
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", providerIncident: { classification: "unclassified" } });
    expect(f.receipts.at(-1)?.nativeError).toBeUndefined();
    expect(JSON.stringify(f.receipts)).not.toContain("arbitrary secret");
  });

  it("does not treat a completion with an explicit policy error as success", () => {
    const f = fixture();
    f.turn.fromServer(f.started);
    const event = completion({ message: "server overloaded", codexErrorInfo: "cyberPolicy" });
    f.turn.fromServer({ ...event, params: { ...event.params, turn: { ...event.params.turn, status: "completed" } } });
    expect(f.receipts.at(-1)).toMatchObject({ status: "failed", nativeError: { code: "cyberPolicy" }, providerIncident: { classification: "policy" } });
  });

  it("redacts native start rejection before it reaches a launch failure", () => {
    const f = fixture();
    const rejection = { id: 4, error: { message: "Authorization: Bearer secret; private rejected prompt", codexErrorInfo: "cyberPolicy" } };
    expect(() => f.turn.fromServer(rejection)).toThrow("cybersecurity safety or access check");
    try { f.turn.fromServer(rejection); } catch (error) {
      expect(String(error)).not.toMatch(/secret|private rejected prompt/);
    }
    expect(f.receipts).toHaveLength(0);
  });

});
