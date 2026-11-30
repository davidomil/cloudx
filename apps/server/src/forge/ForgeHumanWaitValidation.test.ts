import { expect, it } from "vitest";
import type { ForgeWorker } from "@cloudx/shared";
import { parseWorkers } from "./ForgeWorkflowValidation.js";

const id = "11111111-1111-4111-8111-111111111111";
const attemptId = "22222222-2222-4222-8222-222222222222";
const nextAttempt = "33333333-3333-4333-8333-333333333333";
const worker: ForgeWorker = {
  id, attemptId, kind: "issue", number: 304, title: "Architecture",
  repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "example/project" },
  baseBranch: "main", templateId: "coding", status: "waiting_for_answer", autoPost: false,
  startedAt: "2026-11-27T00:00:00.000Z", updatedAt: "2026-11-27T00:00:00.000Z",
  completion: { attemptId, deadlineAt: "2026-11-27T01:00:00.000Z" },
  humanWait: { since: "2026-11-27T00:15:00.000Z", remainingMs: 45 * 60_000 },
};

it("retains the human wait and remaining active-work budget across persistence", () => {
  expect(parseWorkers([worker])[0]).toEqual(worker);
  expect(parseWorkers([{ ...worker, humanWait: { ...worker.humanWait!, remainingMs: 0 } }])[0].humanWait?.remainingMs).toBe(0);
});

it.each([
  { humanWait: undefined }, { humanWait: { since: "invalid", remainingMs: 100 } },
  { humanWait: { ...worker.humanWait, remainingMs: -1 } },
  { humanWait: { ...worker.humanWait, remainingMs: 1.5 } },
  { status: "running" }, { attemptId: undefined }, { completion: undefined },
])("rejects an unscoped or invalid saved wait %#", patch => {
  expect(() => parseWorkers([{ ...worker, ...patch }])).toThrow();
});

it("preserves the accepted answer checkpoint and exact successor attempt", () => {
  const answers = [{ requestId: "request-304", submissionId: "answer-304" }, { requestId: "request-setup", submissionId: "answer-setup" }];
  const humanContinuation = { requestId: "request-304", submissionId: "answer-304", answers, originAttemptId: attemptId, state: "preparing" as const };
  const preparing = { ...worker, humanWait: undefined, status: "paused" as const, humanContinuation };
  expect(parseWorkers([preparing])[0].humanContinuation).toEqual(humanContinuation);
  for (const state of ["launching", "delivered"] as const) {
    const checkpoint = { ...humanContinuation, deliveryAttemptId: nextAttempt, state };
    expect(parseWorkers([{ ...preparing, humanContinuation: checkpoint }])[0].humanContinuation).toEqual(checkpoint);
  }
  for (const patch of [{ requestId: "" }, { submissionId: "" }, { originAttemptId: "wrong" }, { state: "done" }, { state: "delivered" }, { deliveryAttemptId: nextAttempt },
    { answers: undefined }, { answers: [] }, { answers: [answers[1]] }, { answers: [answers[0], answers[0]] }, { answers: [{ requestId: "request-304", submissionId: "" }] }])
    expect(() => parseWorkers([{ ...preparing, humanContinuation: { ...humanContinuation, ...patch } }])).toThrow();
});

it("retains every request scope with a saved human continuation", () => {
  const humanRequests = [{ requestId: "request-304", submissionId: "answer-304", scopeKey: "scoped-cutover" }];
  const saved = { ...worker, humanWait: undefined, status: "paused", pendingContinuation: { message: "Scoped decision", humanRequests } };
  expect(parseWorkers([saved])[0].pendingContinuation?.humanRequests).toEqual(humanRequests);
  for (const value of [[], [humanRequests[0], humanRequests[0]], [{ ...humanRequests[0], scopeKey: "" }], [{ ...humanRequests[0], submissionId: "" }], [{ ...humanRequests[0], requestId: "" }], [{ ...humanRequests[0], decision: "approve" }]])
    expect(() => parseWorkers([{ ...saved, pendingContinuation: { ...saved.pendingContinuation, humanRequests: value } }])).toThrow();
});
