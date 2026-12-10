import { expect, it, vi } from "vitest";
import type { TerminalBrokerAttachment } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { CodexTerminalSession } from "./CodexTerminalPlugin.js";
import type { TerminalProcess } from "../terminal/TerminalProcess.js";

it("the original plugin session reads its original durable connection instead of reconstructing a broker tuple", async () => {
  const attachment: TerminalBrokerAttachment = { brokerInstanceId: "broker", sessionId: "tab", allocationId: "allocation", attachmentId: "attachment", revision: 1,
    clientId: "client", requestId: "request", nonce: "nonce", execution: { executionId: "execution", directory: "/owned/execution", bootId: "boot", pidNamespace: "namespace" } };
  const observeAttachment = vi.fn(() => structuredClone(attachment));
  const terminal: TerminalProcess = {
    observeAttachment, onData: () => () => {}, onExit: () => () => {}, write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
    terminate: vi.fn(async () => {}),
  };
  const tab: WorkspaceTab = { id: "tab", pluginId: "standard-terminal", title: "Terminal", cwd: "/owned", status: "running",
    indicator: { color: "green", label: "Running", updatedAt: new Date(0).toISOString() }, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
  const session = new CodexTerminalSession(tab, terminal);
  try {
    expect(session.terminalAttachment()).toEqual(attachment);
    const failure = new Error("the original durable connection closed");
    observeAttachment.mockImplementation(() => { throw failure; });
    expect(() => session.terminalAttachment()).toThrow(failure);
    expect(terminal.write).not.toHaveBeenCalled();
    expect(terminal.kill).not.toHaveBeenCalled();
  } finally { await session.terminate(); }
});
