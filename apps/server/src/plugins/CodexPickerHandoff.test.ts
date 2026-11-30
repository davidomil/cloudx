import { expect, it, vi } from "vitest";

const { CodexPickerHandoff } = await import(new URL("../../helpers/codex-picker-handoff.mjs", import.meta.url).href);
const threadId = "01a08470-d118-7b72-b1df-439e72e5c744";
const otherThreadId = "01a08470-d118-7b72-b1df-439e72e5c745";
const initialize = { id: "initialize", method: "initialize", params: { clientInfo: { name: "codex-tui", version: "0.160.0" }, capabilities: { experimentalApi: true } } };
const initialized = { method: "initialized" };
const list = { id: 1, method: "thread/list", params: { cwd: "/workspace" } };
const listResponse = { id: 1, result: { data: [{ id: threadId, cwd: "/workspace" }], nextCursor: "older" } };
const selected = { id: 9, method: "thread/resume", params: { threadId } };

function pickerWithRows() {
  const picker = new CodexPickerHandoff();
  picker.observeClient(initialize);
  picker.observeServer({ id: initialize.id, result: { userAgent: "native", platformFamily: "unix" } });
  picker.observeClient(list);
  picker.observeServer(listResponse);
  return picker;
}

function negotiate(picker = pickerWithRows()) {
  const send = vi.fn();
  const forward = vi.fn();
  const candidate = picker.stage(send, forward);
  candidate.fromClient(initialize);
  candidate.fromClient(initialized);
  return { picker, candidate, send, forward };
}

it("stages only after native initialization and a successful delivered listing", () => {
  const picker = new CodexPickerHandoff();
  expect(picker.canStage).toBe(false);
  expect(() => picker.stage(vi.fn(), vi.fn())).toThrow("not ready");
  picker.observeClient(initialize);
  picker.observeServer({ id: initialize.id, result: {} });
  picker.observeClient(list);
  picker.observeServer({ id: list.id, error: { message: "failed" } });
  expect(picker.canStage).toBe(false);
  picker.observeClient(list);
  picker.observeServer({ id: list.id, result: { data: [] } });
  expect(picker.canStage).toBe(true);
});

it("preserves the picker during successor initialization and isolated metadata reads", () => {
  const { picker, candidate, send, forward } = negotiate();
  expect(send).toHaveBeenCalledWith({ id: initialize.id, result: { userAgent: "native", platformFamily: "unix" } });
  expect(forward).not.toHaveBeenCalled();
  expect(picker.canStage).toBe(false);
  expect(() => picker.stage(vi.fn(), vi.fn())).toThrow("not ready");
  candidate.fromClient({ id: 1, method: "account/read", params: { refreshToken: false } });
  const metadata = forward.mock.calls[0][0];
  expect(metadata.id).not.toBe(1);
  picker.observeClient({ id: 1, method: "thread/read", params: { threadId } });
  expect(picker.observeServer({ id: 1, result: { thread: { id: threadId } } })).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  expect(picker.observeServer({ id: metadata.id, result: { account: null } })).toBe(false);
  expect(send).toHaveBeenLastCalledWith({ id: 1, result: { account: null } });
  expect(candidate.fromClient(selected)).toEqual({ message: selected, initialize });
});

it.each(["thread/list", "thread/read", "thread/turns/list", "thread/turns/items/list"])("allows pending picker %s work during a displayed selection", method => {
  const picker = pickerWithRows();
  picker.observeClient({ id: 2, method, params: { threadId } });
  const { candidate } = negotiate(picker);
  expect(candidate.fromClient(selected)).toEqual({ message: selected, initialize });
});

it.each(["thread/archive", "config/batchWrite", "turn/start"])("does not stage or promote over pending picker %s", method => {
  const picker = pickerWithRows();
  picker.observeClient({ id: 2, method });
  expect(picker.canStage).toBe(false);
  picker.observeServer({ id: 2, result: {} });
  const { candidate } = negotiate(picker);
  picker.observeClient({ id: 3, method });
  expect(() => candidate.fromClient(selected)).toThrow("state-changing");
});

it.each([
  { id: 2, method: "thread/archive", params: { threadId } },
  { id: 2, method: "thread/read", params: { threadId } },
  { id: 2, method: "thread/resume", params: { threadId: otherThreadId } },
  { id: 2, method: "thread/start", params: { ephemeral: true } },
  { id: 2, method: "thread/start", params: { threadSource: "system" } },
  { id: 2, method: "thread/start", params: { threadSource: "thread_title" } },
  { id: 2, method: "thread/resume", params: { threadId, ephemeral: true } },
  { id: 2, method: "thread/fork", params: { threadId, threadSource: "system" } },
  { id: 2, method: "account/read", params: { refreshToken: true } },
  { id: 2, method: "account/gatewayOAuth/login" }
])("rejects unsafe successor $method without forwarding it", request => {
  const { picker, candidate, forward } = negotiate();
  expect(() => candidate.fromClient(request)).toThrow();
  expect(forward).not.toHaveBeenCalled();
  candidate.close();
  expect(picker.canStage).toBe(true);
});

it.each(["account/read", "model/list", "configRequirements/read", "collaborationMode/list", "hooks/list", "config/read", "environment/info", "account/gatewayOAuth/read", "account/bedrock/checkGovCloudRequirements"])("routes native bootstrap %s privately", method => {
  const { picker, candidate, send, forward } = negotiate();
  candidate.fromClient({ id: 2, method });
  const metadata = forward.mock.calls[0][0];
  expect(picker.observeServer({ id: metadata.id, error: { message: "native result" } })).toBe(false);
  expect(send).toHaveBeenLastCalledWith({ id: 2, error: { message: "native result" } });
});

it("discards late metadata replies after cancellation without delivering them to a later successor", () => {
  const { picker, candidate, send, forward } = negotiate();
  candidate.fromClient({ id: 2, method: "model/list" });
  const metadata = forward.mock.calls[0][0];
  candidate.close();
  const next = negotiate(picker);
  expect(picker.observeServer({ id: metadata.id, result: { data: [] } })).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(next.send).toHaveBeenCalledTimes(1);
  expect(() => candidate.fromClient(selected)).toThrow("no longer negotiating");
  expect(next.candidate.fromClient(selected)).toEqual({ message: selected, initialize });
});

it("rejects concurrent selection while that successor still awaits metadata", () => {
  const { picker, candidate, forward } = negotiate();
  candidate.fromClient({ id: 2, method: "model/list" });
  expect(() => candidate.fromClient(selected)).toThrow("metadata requests completed");
  expect(candidate.selection).toBeUndefined();
  candidate.close();
  expect(picker.canStage).toBe(true);
  expect(picker.observeServer({ id: forward.mock.calls[0][0].id, result: { data: [] } })).toBe(false);
});

it("requires the original capabilities and a complete initialize handshake", () => {
  const picker = pickerWithRows();
  let candidate = picker.stage(vi.fn(), vi.fn());
  expect(() => candidate.fromClient({ ...initialize, params: {} })).toThrow("capabilities");
  candidate.close();
  candidate = picker.stage(vi.fn(), vi.fn());
  expect(() => candidate.fromClient(selected)).toThrow("before initialization");
  candidate.close();
  candidate = picker.stage(vi.fn(), vi.fn());
  candidate.fromClient(initialize);
  expect(() => candidate.fromClient(selected)).toThrow("before initialization");
});

it("releases abandoned metadata slots immediately and discards replies without retained tombstones", () => {
  const picker = pickerWithRows();
  const forwarded: { id: string }[] = [];
  for (let index = 0; index < 40; index++) {
    const candidate = picker.stage(vi.fn(), (message: { id: string }) => forwarded.push(message));
    candidate.fromClient(initialize);
    candidate.fromClient(initialized);
    candidate.fromClient({ id: 2, method: "model/list" });
    candidate.close();
    expect(picker.metadata.size).toBe(0);
  }
  for (const request of forwarded)
    expect(picker.observeServer({ id: request.id, result: {} })).toBe(false);
  const { candidate, forward } = negotiate(picker);
  for (let id = 2; id < 34; id++) candidate.fromClient({ id, method: "model/list" });
  expect(forward).toHaveBeenCalledTimes(32);
  expect(() => candidate.fromClient({ id: 34, method: "model/list" })).toThrow("pending metadata limit");
  picker.observeServer({ id: forward.mock.calls[0][0].id, result: {} });
  candidate.fromClient({ id: 35, method: "model/list" });
  expect(forward).toHaveBeenCalledTimes(33);
});

it("rejects picker attempts to reuse the private successor request namespace", () => {
  const picker = pickerWithRows();
  expect(() => picker.observeClient({ id: `${picker.privatePrefix}1`, method: "thread/read" })).toThrow("request identity");
  expect(picker.observeServer({ id: `${picker.privatePrefix}late`, result: {} })).toBe(false);
});

it("rejects duplicate and excessive successor requests", () => {
  const { picker, candidate, forward } = negotiate();
  candidate.fromClient({ id: 2, method: "model/list" });
  expect(() => candidate.fromClient({ id: 2, method: "model/list" })).toThrow("duplicate");
  picker.observeServer({ id: forward.mock.lastCall![0].id, result: {} });
  for (let id = 3; id <= 64; id++) {
    candidate.fromClient({ id, method: "model/list" });
    picker.observeServer({ id: forward.mock.lastCall![0].id, result: {} });
  }
  expect(() => candidate.fromClient({ id: 65, method: "model/list" })).toThrow("excessive");
});

it.each(["thread/start", "thread/fork"])("promotes a foreground %s without forwarding the selection to the picker", method => {
  const { candidate, forward } = negotiate();
  const message = { ...selected, method };
  expect(candidate.fromClient(message)).toEqual({ message, initialize });
  expect(forward).not.toHaveBeenCalled();
  expect(candidate.assertSelectionResponse({ id: message.id, result: { thread: { id: otherThreadId } } })).toBe(true);
});

it("confirms an exact native resume only from its successful selection response", () => {
  const { candidate } = negotiate();
  candidate.fromClient(selected);
  expect(candidate.assertSelectionResponse({ id: 44, result: { thread: { id: threadId } } })).toBe(false);
  expect(candidate.assertSelectionResponse({ id: selected.id, method: "thread/started", params: { thread: { id: threadId } } })).toBe(false);
  expect(() => candidate.assertSelectionResponse({ id: selected.id, error: { message: "gone" } })).toThrow("selection failed: gone");
  expect(() => candidate.assertSelectionResponse({ id: selected.id, result: { thread: { id: otherThreadId } } })).toThrow("different or invalid");
  expect(() => candidate.assertSelectionResponse({ id: selected.id, result: {} })).toThrow("different or invalid");
  expect(candidate.assertSelectionResponse({ id: selected.id, result: { thread: { id: threadId } } })).toBe(true);
  candidate.close();
  expect(candidate.picker.canStage).toBe(false);
});
