import { afterEach, expect, it, vi } from "vitest";
import { answerHumanRequest, getHumanRequestArtifact, getHumanRequests, recoverHumanRequestSecurePrompt, retryHumanRequestContinuation } from "./humanRequestsApi.js";

afterEach(() => vi.unstubAllGlobals());

it("loads uncached requests and the exact artifact with cancellation", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ requests: [] }))).mockResolvedValueOnce(new Response(JSON.stringify({ content: "ADR content" })));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  await expect(getHumanRequests(signal)).resolves.toEqual([]);
  await expect(getHumanRequestArtifact("request/id", signal)).resolves.toBe("ADR content");
  expect(fetch).toHaveBeenNthCalledWith(1, "/api/requests", { cache: "no-store", signal, headers: undefined });
  expect(fetch).toHaveBeenNthCalledWith(2, "/api/requests/request%2Fid/artifact", { cache: "no-store", signal, headers: undefined });
});

it("submits only the scoped answer and preserves server delivery state", async () => {
  const answer = { revision: 2, scopeKey: "scope", submissionId: "submission", answers: {}, decision: "decline" as const };
  const request = { id: "request/id", status: "answered", delivery: { state: "pending" } };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ request })));
  vi.stubGlobal("fetch", fetch);
  await expect(answerHumanRequest("request/id", answer)).resolves.toEqual(request);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/requests/request%2Fid/answer", { method: "POST", body: JSON.stringify(answer), headers: { "content-type": "application/json" } });
});

it("rejects a list without the request collection", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({}))));
  await expect(getHumanRequests()).rejects.toThrow("Invalid human request response");
});

it("retries continuation with the current scope while preserving the accepted answer", async () => {
  const scope = { revision: 8, scopeKey: "same-approved-action" };
  const request = { id: "request/id", status: "answered", delivery: { state: "delivered" } };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ request })));
  vi.stubGlobal("fetch", fetch);
  await expect(retryHumanRequestContinuation("request/id", scope)).resolves.toEqual(request);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/requests/request%2Fid/continue", { method: "POST", body: JSON.stringify(scope), headers: { "content-type": "application/json" } });
});

it("recovers a cleared secure prompt with only nonsecret scope and identity", async () => {
  const scope = { revision: 9, scopeKey: "secure-setup", submissionId: "recover-once" };
  const request = { id: "request/id", status: "waiting", recovery: { kind: "reissue_secure_input", submissionId: scope.submissionId }, delivery: { state: "pending" } };
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ request })));
  vi.stubGlobal("fetch", fetch);
  await expect(recoverHumanRequestSecurePrompt("request/id", scope)).resolves.toEqual(request);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/requests/request%2Fid/recover", { method: "POST", body: JSON.stringify(scope), headers: { "content-type": "application/json" } });
});
