// @vitest-environment jsdom

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HumanRequest, HumanRequestAnswerInput } from "@cloudx/shared";
import { HumanRequestAttention, HumanRequestCard, HumanRequests } from "./HumanRequests.js";

const roots: Root[] = [];
const request: HumanRequest = {
  id: "adr-request", revision: 3, owner: { kind: "forge", id: "batch-worker", label: "Improvements" }, kind: "approval",
  title: "Approve architecture cutover", question: "Approve the specified architecture cutover or revise the ADR?", reason: "Issue #304 requires approval before its breaking change.", questions: [],
  scope: { key: "scope-at-head", issueNumbers: [303, 304], headSha: "a".repeat(40), action: "Replace the persisted architecture described in ADR 304", artifact: { path: "docs/adr/304.md", revision: "a".repeat(40) }, attemptId: "attempt-1", executionId: "execution-1" },
  status: "waiting", delivery: { state: "pending" }, createdAt: "2026-11-27T21:00:00Z", updatedAt: "2026-11-27T21:00:00Z", transitions: [{ at: "2026-11-27T21:00:00Z", action: "created" }],
};
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); } },
  });
});
afterEach(async () => {
  await act(async () => roots.splice(0).forEach(root => root.unmount()));
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function render(element: ReactElement) {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(element));
  return container;
}
function button(container: Element, label: string) { return [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label)!; }
async function click(container: Element, label: string) { await act(async () => button(container, label).click()); }
async function change(input: HTMLSelectElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
function accepted(answer: HumanRequestAnswerInput, state: HumanRequest["delivery"]["state"] = "pending"): HumanRequest {
  return { ...request, status: "answered", answer: { ...answer, answeredAt: "2026-11-27T22:00:00Z", provenance: "cloudx" }, delivery: { state }, transitions: [...request.transitions, { at: "2026-11-27T22:00:00Z", action: "answered" }] };
}
function secureRequest(resolution: NonNullable<HumanRequest["native"]>["resolution"] = "cleared"): HumanRequest {
  return { ...request, kind: "question", title: "Secure setup", question: "Enter the scoped credential in native secure input.",
    questions: [{ id: "token", header: "Credential", question: "Enter the access token in native secure input." }],
    native: { providerId: "codex", requestId: 2, method: "item/tool/requestUserInput", resolution, requiresSecureInput: true } };
}

describe("scoped CloudX requests", () => {
  it("shows outstanding requests before completed history", async () => {
    const delivered = { ...accepted({ revision: 3, scopeKey: "scope-at-head", submissionId: "saved", answers: {}, decision: "approve" }, "delivered"), id: "old-request", title: "Earlier completed decision", updatedAt: "2026-12-01" };
    const panel = await render(createElement(HumanRequests, { state: { requests: [delivered, request], error: undefined, loading: false, refresh: vi.fn() } }));
    expect(panel.querySelector(".human-request h4")!.textContent).toBe(request.title);
    expect(panel.querySelectorAll(".human-request")).toHaveLength(2);
    expect(panel.querySelectorAll("form")).toHaveLength(1);
  });

  it.each(["approve", "decline", "request_changes"] as const)("saves an explicit %s decision for the exact revision and scope once", async decision => {
    const submissions: HumanRequestAnswerInput[] = [];
    let complete!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => { submissions.push(JSON.parse(String(init.body))); return new Promise<Response>(resolve => { complete = resolve; }); }));
    const panel = await render(createElement(HumanRequestCard, { request }));
    expect(panel.textContent).toContain("#303, #304");
    expect(panel.textContent).toContain(request.scope.action);
    expect(panel.textContent).toContain(request.scope.headSha);
    expect(panel.textContent).toContain("Waiting for your answer");
    expect(button(panel, "Answer and continue").disabled).toBe(true);
    await change(panel.querySelector("select")!, decision);
    await click(panel, "Answer and continue");
    expect(panel.querySelector("fieldset")!.disabled).toBe(true);
    await act(async () => panel.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toEqual({ revision: 3, scopeKey: "scope-at-head", decision, answers: {}, submissionId: expect.any(String) });
    await act(async () => complete(reply({ request: accepted(submissions[0]) })));
    expect(panel.textContent).toContain("Answer saved · Pending delivery");
    expect(panel.querySelector("form")).toBeNull();
    expect(panel.textContent).toContain("Recorded answer");
  });

  it("accepts a choice or free text and displays the question's context", async () => {
    const question: HumanRequest = { ...request, kind: "question", questions: [{ id: "target", header: "Target", question: "Which environment should receive the change?", options: [{ label: "Staging", description: "Validate before production." }], allowFreeform: true }] };
    const submissions: HumanRequestAnswerInput[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => { const answer = JSON.parse(String(init.body)); submissions.push(answer); return reply({ request: { ...question, ...accepted(answer) } }); }));
    const panel = await render(createElement(HumanRequestCard, { request: question }));
    await change(panel.querySelector("select")!, "Staging");
    expect(panel.textContent).toContain("Validate before production.");
    await change(panel.querySelector("select")!, "");
    await change(panel.querySelector("textarea")!, "Use the isolated acceptance environment.");
    await click(panel, "Answer and continue");
    expect(submissions[0].answers).toEqual({ target: "Use the isolated acceptance environment." });
    expect(submissions[0].decision).toBeUndefined();
  });

  it("records requested changes with the scoped decision", async () => {
    const submissions: HumanRequestAnswerInput[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => { const answer = JSON.parse(String(init.body)); submissions.push(answer); return reply({ request: accepted(answer) }); }));
    const panel = await render(createElement(HumanRequestCard, { request }));
    await change(panel.querySelector("select")!, "request_changes");
    await change(panel.querySelector("textarea")!, "Keep the existing storage format and revise the migration section.");
    await click(panel, "Answer and continue");
    expect(submissions[0].answers).toEqual({ details: "Keep the existing storage format and revise the migration section." });
  });

  it("keeps live native approvals limited to the provider's supported decision", async () => {
    const panel = await render(createElement(HumanRequestCard, { request: { ...request, native: { providerId: "codex", requestId: 2, method: "item/commandExecution/requestApproval", resolution: "pending" } } }));
    expect(panel.querySelector("textarea")).toBeNull();
    expect(panel.querySelectorAll("select")).toHaveLength(1);
    expect(button(panel, "Answer and continue").disabled).toBe(true);
    await change(panel.querySelector("select")!, "request_changes");
    expect(button(panel, "Answer and continue").disabled).toBe(false);
  });

  it("keeps secure native questions visible without collecting any answer in CloudX", async () => {
    const panel = await render(createElement(HumanRequestCard, { request: {
      ...request, kind: "question", question: "Complete the secure setup for this scoped action.",
      questions: [{ id: "token", header: "Credentials", question: "Enter the access token in native secure input." }, { id: "region", header: "Region", question: "Choose a region.", options: [{ label: "Staging" }] }],
      native: { providerId: "codex", requestId: 2, method: "item/tool/requestUserInput", resolution: "pending", requiresSecureInput: true },
    } }));
    expect(panel.textContent).toContain("Complete the secure setup for this scoped action.");
    expect(panel.textContent).toContain(request.scope.action);
    expect(panel.textContent).toContain("#303, #304");
    expect(panel.textContent).toContain("Complete this request in the native secure input. CloudX records only that it was answered.");
    expect(panel.querySelector("form, textarea, input, select")).toBeNull();
    expect(button(panel, "Answer and continue")).toBeUndefined();
  });

  it("recovers a cleared secure prompt once without answering it or collecting the secret", async () => {
    let complete!: (response: Response) => void;
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Promise<Response>(resolve => { complete = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const cleared = secureRequest();
    const panel = await render(createElement(HumanRequestCard, { request: cleared }));
    expect(panel.textContent).toContain("The previous secure prompt closed.");
    expect(panel.textContent).toContain(cleared.scope.action);
    expect(panel.querySelector("form, textarea, input, select")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    await click(panel, "Recover secure prompt");
    expect(button(panel, "Recovering secure prompt…").disabled).toBe(true);
    await click(panel, "Recovering secure prompt…");
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body).toEqual({ revision: 3, scopeKey: "scope-at-head", submissionId: expect.any(String) });
    expect(fetch.mock.calls[0][0]).toBe("/api/requests/adr-request/recover");
    await act(async () => complete(reply({ request: { ...cleared, revision: 4, recovery: { kind: "reissue_secure_input", submissionId: body.submissionId, requestedAt: "2026-11-30T07:00:00Z" } } })));
    expect(panel.textContent).toContain("Secure prompt recovery saved · Pending continuation");
    expect(panel.textContent).not.toContain("Recorded answer");
    expect(panel.querySelector("form, textarea, input, select")).toBeNull();
    expect(button(panel, "Recover secure prompt")).toBeUndefined();
  });

  it.each(["pending", "answered", "cancelled", "denied"] as const)("does not recover a secure callback whose native resolution is %s", async resolution => {
    const panel = await render(createElement(HumanRequestCard, { request: secureRequest(resolution) }));
    expect(button(panel, "Recover secure prompt")).toBeUndefined();
    expect(panel.querySelector("form, textarea, input, select")).toBeNull();
  });

  it("reuses the nonsecret recovery identity after a failed submission and leaves uncertain delivery to reconciliation", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body)); bodies.push(body);
      return bodies.length === 1 ? reply({ message: "The server connection was interrupted." }, 503) : reply({ request: { ...secureRequest(), revision: 4, recovery: { kind: "reissue_secure_input", submissionId: body.submissionId, requestedAt: "2026-11-30T07:00:00Z" }, delivery: { state: "unknown", reason: "Checking the successor continuation receipt." } } });
    }));
    const panel = await render(createElement(HumanRequestCard, { request: secureRequest() }));
    await click(panel, "Recover secure prompt");
    expect(panel.querySelector('[role="alert"]')!.textContent).toContain("connection was interrupted");
    expect(bodies).toHaveLength(1);
    await click(panel, "Recover secure prompt");
    expect(bodies[1]).toEqual(bodies[0]);
    expect(panel.textContent).toContain("Secure prompt recovery saved · Delivery needs reconciliation");
    expect(button(panel, "Retry continuation")).toBeUndefined();
    expect(button(panel, "Recover secure prompt")).toBeUndefined();
  });

  it("retries only a recorded secure recovery whose continuation is known to be unavailable", async () => {
    const recovered = { ...secureRequest(), revision: 8, recovery: { kind: "reissue_secure_input" as const, submissionId: "recovery", requestedAt: "2026-11-30T07:00:00Z" }, delivery: { state: "unavailable" as const } };
    const fetch = vi.fn(async () => reply({ request: { ...recovered, status: "superseded", delivery: { state: "delivered" } } }));
    vi.stubGlobal("fetch", fetch);
    const panel = await render(createElement(HumanRequestCard, { request: recovered }));
    expect(panel.textContent).toContain("Secure prompt recovery saved · Continuation unavailable");
    expect(button(panel, "Recover secure prompt")).toBeUndefined();
    await click(panel, "Retry continuation");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/requests/adr-request/continue", { method: "POST", body: JSON.stringify({ revision: 8, scopeKey: "scope-at-head" }), headers: { "content-type": "application/json" } });
    expect(panel.textContent).not.toContain("Recorded answer");
    expect(button(panel, "Retry continuation")).toBeUndefined();
  });

  it("reads the requested artifact as text without opening a terminal", async () => {
    const fetch = vi.fn(async () => reply({ content: "# ADR 304\n<script>not executable</script>" }));
    vi.stubGlobal("fetch", fetch);
    const panel = await render(createElement(HumanRequestCard, { request }));
    await click(panel, "Read artifact");
    expect(fetch).toHaveBeenCalledWith("/api/requests/adr-request/artifact", expect.objectContaining({ signal: expect.any(AbortSignal), cache: "no-store" }));
    expect(panel.querySelector("pre")!.textContent).toContain("<script>not executable</script>");
    expect(panel.querySelector("script")).toBeNull();
    await click(panel, "Hide artifact");
    expect(panel.querySelector("pre")).toBeNull();
  });

  it("preserves an answer after a rejected scope and does not retry automatically", async () => {
    const fetch = vi.fn(async () => reply({ message: "The request scope changed. Refresh and review the current action." }, 409));
    vi.stubGlobal("fetch", fetch);
    const panel = await render(createElement(HumanRequestCard, { request }));
    await change(panel.querySelector("select")!, "request_changes");
    await click(panel, "Answer and continue");
    expect(panel.querySelector('[role="alert"]')!.textContent).toContain("scope changed");
    expect(panel.querySelector("select")!.value).toBe("request_changes");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "superseded"] as const)("keeps %s requests in history without an answer action", async status => {
    const panel = await render(createElement(HumanRequestCard, { request: { ...request, status, native: { providerId: "codex", requestId: 2, method: "item/commandExecution/requestApproval", resolution: "cleared" } } }));
    expect(panel.querySelector("form")).toBeNull();
    expect(panel.textContent).toContain("Native request: cleared");
    expect(panel.textContent).not.toContain("Recorded answer");
  });

  it("retries an unavailable continuation once with the recorded decision and exact current scope", async () => {
    const saved = { ...accepted({ revision: 3, scopeKey: "scope-at-head", submissionId: "saved", answers: {}, decision: "request_changes" }, "unavailable"), revision: 8 };
    const fetch = vi.fn();
    let complete!: (response: Response) => void;
    fetch.mockImplementation(async () => new Promise<Response>(resolve => { complete = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const panel = await render(createElement(HumanRequestCard, { request: saved }));
    expect(fetch).not.toHaveBeenCalled();
    expect(panel.textContent).toContain("Recorded answer");
    expect(panel.querySelector("form")).toBeNull();
    await click(panel, "Retry continuation");
    expect(button(panel, "Retrying continuation…").disabled).toBe(true);
    await click(panel, "Retrying continuation…");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/requests/adr-request/continue", { method: "POST", body: JSON.stringify({ revision: 8, scopeKey: "scope-at-head" }), headers: { "content-type": "application/json" } });
    await act(async () => complete(reply({ request: { ...saved, delivery: { state: "delivered" } } })));
    expect(panel.textContent).toContain("Answer delivered");
    expect(panel.textContent).toContain("Request changes");
    expect(button(panel, "Retry continuation")).toBeUndefined();
  });

  it.each(["pending", "delivering", "delivered", "unknown"] as const)("does not offer a manual retry for %s delivery", async delivery => {
    const panel = await render(createElement(HumanRequestCard, { request: accepted({ revision: 3, scopeKey: "scope-at-head", submissionId: "saved", answers: {}, decision: "decline" }, delivery) }));
    expect(button(panel, "Retry continuation")).toBeUndefined();
    expect(panel.querySelector("form")).toBeNull();
  });

  it("keeps the global attention badge after dismissing and reloads persisted pending delivery", async () => {
    let current = request;
    vi.stubGlobal("fetch", vi.fn(async () => reply({ requests: [current] })));
    let panel = await render(createElement(HumanRequestAttention));
    await click(panel, "Requests (1 need attention)");
    await click(panel, "Close requests");
    expect(panel.querySelector("dialog")).toBeNull();
    expect(button(panel, "Requests (1 need attention)")).toBeDefined();
    current = { ...accepted({ revision: 3, scopeKey: "scope-at-head", submissionId: "saved", answers: {}, decision: "decline" }, "unknown"), owner: { kind: "hardware", id: "reservation", label: "Recovery for Node A" }, delivery: { state: "unknown", reason: "Checking the matching native delivery receipt." } };
    await act(async () => roots.splice(0).forEach(root => root.unmount()));
    panel = await render(createElement(HumanRequestAttention));
    await click(panel, "Requests (1 need attention)");
    expect(panel.textContent).toContain("Hardware · Recovery for Node A");
    expect(panel.textContent).toContain("Answer saved · Delivery needs reconciliation");
    expect(panel.textContent).toContain("Checking the matching native delivery receipt.");
    expect(panel.querySelector("form")).toBeNull();
  });
});
