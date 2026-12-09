import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { isRoutineApplicationRead, isRoutineApplicationReadTarget, readApplicationCompletion, routineApplicationReadTarget } from "./application-request.mjs";

it("registers canonical producer targets without accepting the ownership template on the wire", () => {
  for (const target of ["/api/health", "/api/config", "/api/workspace", "/api/tabs/:tabId/ownership"])
    expect(isRoutineApplicationReadTarget(target)).toBe(true);
  for (const target of ["/api/tabs/saved_codex-1/ownership", "/api/health?refresh=1", "/api/runtime", undefined, null, {}])
    expect(isRoutineApplicationReadTarget(target)).toBe(false);
  expect(routineApplicationReadTarget({ method: "GET", target: "/api/tabs/:tabId/ownership", kind: "http" })).toBeUndefined();
});

it.each(["/api/health", "/api/config", "/api/workspace", "/api/tabs/saved_codex-1/ownership"])(
  "recognizes only the exact HTTP GET routine producer: %s", target => {
    expect(isRoutineApplicationRead({ method: "GET", target, kind: "http" })).toBe(true);
    expect(routineApplicationReadTarget({ method: "GET", target, kind: "http" })).toBe(
      target.startsWith("/api/tabs/") ? "/api/tabs/:tabId/ownership" : target);
    for (const method of ["HEAD", "POST", "PUT", "DELETE"])
      expect(isRoutineApplicationRead({ method, target, kind: "http" })).toBe(false);
    expect(isRoutineApplicationRead({ method: "GET", target, kind: "websocket" })).toBe(false);
    for (const suffix of ["?refresh=1", "?", "/", "/preview", "/reconcile", "#fragment", "\n", "\r", "\u2028"])
      expect(isRoutineApplicationRead({ method: "GET", target: target + suffix, kind: "http" })).toBe(false);
  },
);

it.each(["/api/tabs//ownership", "/api/tabs/:tabId/ownership", "/api/tabs/a/b/ownership", "/api/tabs/a%2Fb/ownership",
  "/api/tabs/%61/ownership", "/api/tabs/a.b/ownership", "/api/tabs/../ownership", "/api/Tabs/a/ownership",
  "/api/tabs/a/Ownership", "/api/runtime", "/assets/app.js"])("does not classify another path as a routine producer: %s", target => {
  expect(isRoutineApplicationRead({ method: "GET", target, kind: "http" })).toBe(false);
  expect(routineApplicationReadTarget({ method: "GET", target, kind: "http" })).toBeUndefined();
});

it("bounds ownership matching and supports persisted tab identifiers", () => {
  const prefix = "/api/tabs/", suffix = "/ownership";
  const target = prefix + "a".repeat(4096 - prefix.length - suffix.length) + suffix;
  expect(isRoutineApplicationRead({ method: "GET", target, kind: "http" })).toBe(true);
  expect(isRoutineApplicationRead({ method: "GET", target: prefix + "a" + target.slice(prefix.length), kind: "http" })).toBe(false);
  for (const tabId of ["a", "0", "_saved", "-saved", "other_tab-2"])
    expect(routineApplicationReadTarget({ method: "GET", target: `${prefix}${tabId}${suffix}`, kind: "http" })).toBe("/api/tabs/:tabId/ownership");
});

it("validates the exact ownership poll binding before accepting its completion", () => {
  const binding = { requestId: randomUUID(), nonce: randomUUID(), ingressInstanceId: randomUUID(), hostInstanceId: "host", operationId: "update",
    generation: 2, manifestDigest: `sha256:${"a".repeat(64)}`, webGeneration: 2, webManifestDigest: `sha256:${"b".repeat(64)}`,
    launchRef: { operationId: "update", role: "web", allocationId: "web-original" }, method: "GET", target: "/api/tabs/saved_codex-1/ownership", kind: "http" };
  const completion = { binding, challenge: randomUUID(), offerId: randomUUID(), producer: "routine-read", consumers: [] };
  expect(readApplicationCompletion(completion, "ack")).toBe(completion);
  for (const change of [{ method: "HEAD" }, { method: "POST" }, { kind: "websocket" },
    { target: `${binding.target}?refresh=1` }, { target: `${binding.target}/preview` }])
    expect(() => readApplicationCompletion({ ...completion, binding: { ...binding, ...change } }, "ack")).toThrow(/routine read/);
});
