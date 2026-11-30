import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
const { CodexHumanRequests } = await import(fileURLToPath(new URL("../../helpers/codex-human-requests.mjs", import.meta.url)));
const approval = { id: "approval-1", method: "item/commandExecution/requestApproval", params: { threadId: "thread", turnId: "turn", itemId: "item", command: "echo approved" } };

it("keeps a cleared native request distinct from human approval and requires an owner continuation", async () => {
  const observe = vi.fn(); const send = vi.fn(); const requests = new CodexHumanRequests({ connected: () => true, observe, send }); requests.fromServer(approval);
  requests.fromServer({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: "approval-1" } });
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ resolution: "cleared" }));
  expect(await requests.answer({ humanRequest: { requestId: "approval-1", response: { decision: "accept" } } })).toMatchObject({ state: "queued", reason: "ownerContinuationRequired" });
  expect(send).not.toHaveBeenCalled();
});

it("permits one live single-action approval, blocks broad permission grants and duplicate TUI answers", async () => {
  const send = vi.fn(); const requests = new CodexHumanRequests({ connected: () => true, send }); requests.fromServer(approval);
  await expect(requests.answer({ humanRequest: { requestId: "approval-1", response: { decision: "acceptForSession" } } })).rejects.toThrow("single action");
  await requests.answer({ humanRequest: { requestId: "approval-1", response: { decision: "decline" } } });
  expect(send).toHaveBeenCalledExactlyOnceWith({ id: "approval-1", result: { decision: "decline" } });
  expect(requests.fromClient({ id: "approval-1", result: { decision: "accept" } })).toBe(false);
});

it("retains direct native answer provenance and clears only the matching completed turn", () => {
  const observe = vi.fn(); const requests = new CodexHumanRequests({ connected: () => true, observe }); requests.fromServer(approval);
  requests.fromServer({ method: "turn/completed", params: { threadId: "different", turn: { id: "turn" } } });
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ resolution: "pending" }));
  requests.fromClient({ id: "approval-1", result: { decision: "accept" } });
  requests.fromServer({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: "approval-1" } });
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ resolution: "answered", response: { decision: "accept" } }));
});

it("rejects malformed producer questions and never intercepts unrelated native RPCs", () => {
  const requests = new CodexHumanRequests({ connected: () => true });
  expect(() => requests.fromServer({ ...approval, method: "item/tool/requestUserInput", params: { ...approval.params, questions: [] } })).toThrow("invalid");
  expect(() => requests.fromServer({ id: 1, method: "unrelated/nativeRequest", params: {} })).not.toThrow();
});

it("grants only the exact requested permissions for the current turn", async () => {
  const send = vi.fn(); const requests = new CodexHumanRequests({ connected: () => true, send });
  requests.fromServer({ ...approval, method: "item/permissions/requestApproval", params: { ...approval.params, permissions: { network: { enabled: true }, fileSystem: null } } });
  await expect(requests.answer({ humanRequest: { requestId: "approval-1", response: { permissions: { network: { enabled: true } }, scope: "session" } } })).rejects.toThrow("this turn");
  await expect(requests.answer({ humanRequest: { requestId: "approval-1", response: { permissions: { network: { enabled: true }, fileSystem: { write: ["/"] } }, scope: "turn" } } })).rejects.toThrow("exact requested");
  await requests.answer({ humanRequest: { requestId: "approval-1", response: { permissions: { network: { enabled: true } }, scope: "turn" } } });
  expect(send).toHaveBeenCalledExactlyOnceWith({ id: "approval-1", result: { permissions: { network: { enabled: true } }, scope: "turn" } });
});

it("keeps secret native answers in the provider and publishes only redacted provenance", async () => {
  const observe = vi.fn(); const send = vi.fn(); const requests = new CodexHumanRequests({ connected: () => true, observe, send });
  requests.fromServer({ id: "secret-question", method: "item/tool/requestUserInput", params: { threadId: "thread", turnId: "turn", questions: [{ id: "secret", header: "Credential", question: "Enter the credential", isSecret: true }] } });
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ requiresSecureInput: true, resolution: "pending" }));
  await expect(requests.answer({ humanRequest: { requestId: "secret-question", response: { answers: { secret: { answers: ["cloudx-secret"] } } } } })).rejects.toThrow("secure input interface");
  expect(send).not.toHaveBeenCalled();
  const original = { id: "secret-question", result: { answers: { secret: { answers: ["native-secret-value"] } }, unexpected: "native-secret-value" } };
  expect(requests.fromClient(original)).toBeUndefined();
  expect(original.result.answers.secret.answers).toEqual(["native-secret-value"]);
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ resolution: "answered", response: { answers: { secret: { answers: ["[Secret answer redacted]"] } } } }));
  expect(JSON.stringify(requests.requests.get("secret-question"))).not.toContain("native-secret-value");
  expect(JSON.stringify(observe.mock.calls)).not.toContain("native-secret-value");
});
