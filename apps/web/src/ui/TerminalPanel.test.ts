// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceTab } from "@cloudx/shared";

const terminalPanelMocks = vi.hoisted(() => ({
  fitCalls: [] as unknown[],
  installMobileScroller: vi.fn(),
  releaseMobileScroller: vi.fn(),
  terminals: [] as Array<{ disposed: boolean; element?: HTMLElement; options: Record<string, unknown>; modes: { applicationCursorKeysMode: boolean }; input: (data: string, wasUserInput?: boolean) => void; paste: (data: string) => void; keyHandler?: (event: KeyboardEvent) => boolean; focus: () => void; writelnCalls: string[]; writeCalls: string[]; inputHandlers: Array<(data: string) => void> }>,
  uploadFileBrowserFile: vi.fn(),
  readCodexCommandDetails: vi.fn(),
  readTerminalCapabilities: vi.fn()
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    proposeDimensions(): undefined {
      return undefined;
    }

    fit(): void {
      terminalPanelMocks.fitCalls.push(this);
    }
  }
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    disposed = false;
    element?: HTMLElement;
    readonly options: Record<string, unknown>;
    readonly writelnCalls: string[] = [];
    readonly writeCalls: string[] = [];
    readonly inputHandlers: Array<(data: string) => void> = [];
    readonly _core = { _inputHandler: { parse: (_data: string) => undefined } };
    readonly modes = { applicationCursorKeysMode: false };
    readonly buffer = { active: { length: 0, viewportY: 0, getLine: () => undefined } };
    keyHandler?: (event: KeyboardEvent) => boolean;
    registerLinkProvider() { return { dispose() {} }; }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { this.keyHandler = handler; }
    paste(data: string) { this.inputHandlers.forEach(handler => handler(`\x1b[200~${data}\x1b[201~`)); }
    readonly parser = { registerOscHandler: () => ({ dispose: () => undefined }) };

    constructor(options: Record<string, unknown>) {
      this.options = options;
      terminalPanelMocks.terminals.push(this);
    }

    loadAddon(): void {
      return undefined;
    }

    open(container: HTMLElement): void {
      const element = document.createElement("div");
      const viewport = document.createElement("div");
      const screen = document.createElement("div");
      viewport.className = "xterm-viewport";
      screen.className = "xterm-screen";
      element.append(viewport, screen);
      this.element = element;
      container.appendChild(element);
    }

    writeln(data = ""): void {
      this.writelnCalls.push(data);
      this._core._inputHandler.parse(`${data}\r\n`);
    }

    write(data: string, callback?: () => void): void {
      this.writeCalls.push(data);
      this._core._inputHandler.parse(data);
      callback?.();
    }

    resize(cols: number, rows: number): void {
      this.cols = cols;
      this.rows = rows;
    }

    clearSelection(): void {}

    onSelectionChange(): { dispose: () => void } {
      return { dispose: () => undefined };
    }

    onScroll(): { dispose: () => void } {
      return { dispose: () => undefined };
    }

    onData(handler: (data: string) => void): { dispose: () => void } {
      this.inputHandlers.push(handler);
      return { dispose: () => undefined };
    }

    input(data: string): void {
      if (!this.options.disableStdin) this.inputHandlers.forEach(handler => handler(data));
    }

    focus(): void {
      return undefined;
    }

    dispose(): void {
      this.disposed = true;
    }
  }
}));

vi.mock("./terminalMobileScroll.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./terminalMobileScroll.js")>();
  return {
    ...actual,
    installTerminalMobileScroller: terminalPanelMocks.installMobileScroller
  };
});

vi.mock("../api.js", () => ({
  uploadFileBrowserFile: terminalPanelMocks.uploadFileBrowserFile,
  readCodexCommandDetails: terminalPanelMocks.readCodexCommandDetails,
  readTerminalCapabilities: terminalPanelMocks.readTerminalCapabilities
}));

import { TerminalPanel } from "./TerminalPanel.js";
import { disposeTerminalView } from "./terminalViewStore.js";

const tab: WorkspaceTab = {
  id: "tab-terminal",
  pluginId: "standard-terminal",
  title: "Shell",
  cwd: "/tmp",
  status: "running",
  indicator: { color: "green", label: "Running", updatedAt: new Date(0).toISOString() },
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
};

describe("TerminalPanel", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    terminalPanelMocks.fitCalls.length = 0;
    terminalPanelMocks.terminals.length = 0;
    terminalPanelMocks.releaseMobileScroller = vi.fn();
    terminalPanelMocks.installMobileScroller.mockReset();
    terminalPanelMocks.installMobileScroller.mockReturnValue(terminalPanelMocks.releaseMobileScroller);
    terminalPanelMocks.uploadFileBrowserFile.mockReset();
    terminalPanelMocks.readCodexCommandDetails.mockReset();
    terminalPanelMocks.readTerminalCapabilities.mockReset();
    terminalPanelMocks.readTerminalCapabilities.mockImplementation(async (tabId: string) => ({ tabId, providerId: "codex", commandCapture: false }));
    const preferences = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value), removeItem: (key: string) => preferences.delete(key) });
    terminalPanelMocks.readCodexCommandDetails.mockImplementation(async (tabId: string) => ({ version: 1, tabId, executionId: "", status: "unavailable", commands: [] }));
    terminalPanelMocks.uploadFileBrowserFile.mockImplementation(async (_tabId: string, relativePath: string, file: Blob) => ({
      path: `/tmp/${relativePath}`,
      relativePath,
      bytes: file.size,
      uploaded: true
    }));
    TestWebSocket.latest = undefined;
    TestWebSocket.instances.length = 0;
    vi.stubGlobal("ResizeObserver", TestResizeObserver);
    vi.stubGlobal("WebSocket", TestWebSocket);
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    };
    window.cancelAnimationFrame = () => undefined;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    disposeTerminalView(tab.id);
    disposeTerminalView("tab/a b");
    root = undefined;
    host?.remove();
    host = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(["standard-terminal", "codex-terminal"])("sends touch shortcuts through the native input path for %s", async pluginId => {
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId }, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    const terminal = terminalPanelMocks.terminals[0]!;
    const input = vi.spyOn(terminal, "input");
    const focus = vi.spyOn(terminal, "focus");
    const button = (label: string) => host!.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    act(() => socket.open());
    focus.mockClear();

    for (const label of ["Send Escape", "Send Tab", "Send Ctrl+C to interrupt", "Send left arrow", "Send down arrow", "Send up arrow", "Send right arrow", "Send Enter"]) act(() => button(label).click());
    expect(inputMessages(socket).map(message => message.data)).toEqual(["\x1b", "\t", "\x03", "\x1b[D", "\x1b[B", "\x1b[A", "\x1b[C", "\r"]);
    expect(input).toHaveBeenLastCalledWith("\r", true);
    expect(focus).toHaveBeenCalledTimes(8);

    terminal.modes.applicationCursorKeysMode = true;
    act(() => button("Send up arrow").click());
    expect(inputMessages(socket).at(-1)?.data).toBe("\x1bOA");
    expect(Boolean(button("Send configured Shift+Enter newline"))).toBe(pluginId === "codex-terminal");
    if (pluginId === "codex-terminal") {
      act(() => button("Send configured Shift+Enter newline").click());
      expect(inputMessages(socket).at(-1)?.data).toBe("\x1b[13;2u");
      localStorage.setItem("cloudx.terminal-preferences.v1", JSON.stringify({ shiftEnter: "ctrl-j" }));
      act(() => button("Send configured Shift+Enter newline").click());
      expect(inputMessages(socket).at(-1)?.data).toBe("\n");
    }
  });

  it("disables touch shortcuts until connected, while inactive, and while reconnecting", () => {
    vi.useFakeTimers();
    const render = (active = true) => act(() => root!.render(createElement(TerminalPanel, { tab, active, uiScale: 1 })));
    render();
    const button = () => host!.querySelector<HTMLButtonElement>('[aria-label="Send Escape"]')!;
    const socket = TestWebSocket.latest!;
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(inputMessages(socket)).toEqual([]);
    act(() => socket.open());
    expect(button().disabled).toBe(false);
    render(false);
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(inputMessages(socket)).toEqual([]);
    render();
    act(() => socket.close(1001));
    expect(button().disabled).toBe(true);
    act(() => vi.advanceTimersByTime(500));
    const replacement = TestWebSocket.latest!;
    expect(button().disabled).toBe(true);
    act(() => replacement.open());
    expect(button().disabled).toBe(false);
    act(() => button().click());
    expect(inputMessages(replacement)).toEqual([{ type: "input", data: "\x1b" }]);
    expect(inputMessages(socket)).toEqual([]);
  });

  it.each(["initial", "reconnected"])("drops every outbound control until the %s socket attachment is accepted", async connection => {
    vi.useFakeTimers();
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    const terminal = terminalPanelMocks.terminals[0]!;
    const button = () => host!.querySelector<HTMLButtonElement>('[aria-label="Send Escape"]')!;
    if (connection === "reconnected") {
      act(() => TestWebSocket.latest!.open());
      act(() => TestWebSocket.latest!.close(1001));
      act(() => vi.advanceTimersByTime(500));
    }
    const socket = TestWebSocket.latest!;
    act(() => socket.open(false));
    act(() => {
      terminal.input("unvalidated raw input\r", true);
      terminal.paste("unvalidated paste");
      terminal.keyHandler!(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, cancelable: true }));
      button().click();
      window.dispatchEvent(new Event("resize"));
      terminal.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "unvalidated.png", { type: "image/png" }), "unvalidated caption"));
    });
    await flushAsyncWork();

    expect({ shortcutDisabled: button().disabled, controls: socket.sent, uploads: terminalPanelMocks.uploadFileBrowserFile.mock.calls }).toEqual({
      shortcutDisabled: true, controls: [], uploads: []
    });

    act(() => socket.frame({ ...socket.binding, type: "attached", sequence: 0, resumeIdentity: socket.resumeIdentity }));
    expect(button().disabled).toBe(false);
    expect(socket.sent.map(data => JSON.parse(data))).toEqual([{ type: "resize", cols: 80, rows: 24 }]);
    expect(inputMessages(socket)).toEqual([]);
    act(() => {
      terminal.input("validated raw input\r", true);
      terminal.paste("validated paste");
      terminal.keyHandler!(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, cancelable: true }));
      button().click();
    });
    expect(inputMessages(socket).map(message => message.data)).toEqual([
      "validated raw input\r", "\x1b[200~validated paste\x1b[201~", "\x1b[13;2u", "\x1b"
    ]);
  });

  it("keeps a cached open socket disconnected until its attachment is accepted", () => {
    const render = () => act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    render();
    const socket = TestWebSocket.latest!;
    act(() => socket.open(false));
    act(() => root!.render(null));
    render();
    const button = host!.querySelector<HTMLButtonElement>('[aria-label="Send Escape"]')!;
    act(() => button.click());
    expect(button.disabled).toBe(true);
    expect(socket.sent).toEqual([]);
    act(() => socket.frame({ ...socket.binding, type: "attached", sequence: 0, resumeIdentity: socket.resumeIdentity }));
    expect(button.disabled).toBe(false);
  });

  it("keeps retained failed output read-only and does not refocus from touch shortcuts", () => {
    const render = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, { tab: currentTab, active: true, uiScale: 1, onRecover: vi.fn() })));
    const codexTab = { ...tab, pluginId: "codex-terminal" };
    render(codexTab);
    const socket = TestWebSocket.latest!;
    act(() => socket.open());
    render({ ...codexTab, status: "failed", recovery: { state: "missing", message: "Native startup failed", startupFailed: true } });
    const terminal = terminalPanelMocks.terminals[0]!;
    const focus = vi.spyOn(terminal, "focus");
    const button = host!.querySelector<HTMLButtonElement>('[aria-label="Send Ctrl+C to interrupt"]')!;
    expect(button.disabled).toBe(true);
    act(() => button.click());
    expect(terminal.options.disableStdin).toBe(true);
    expect(focus).not.toHaveBeenCalled();
    expect(inputMessages(socket)).toEqual([]);
  });

  it("prevents pointer focus from leaving the terminal before sending a shortcut", () => {
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    const button = host!.querySelector<HTMLButtonElement>('[aria-label="Send Escape"]')!;
    const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
    act(() => button.dispatchEvent(pointerDown));
    expect(pointerDown.defaultPrevented).toBe(true);
  });

  it("inspects healthy native work from the compact terminal control without restarting or replacing the terminal", async () => {
    const healthy: WorkspaceTab = { ...tab, pluginId: "codex-terminal", nativeWork: { version: 1, tabId: tab.id, executionId: "healthy-execution", threadId: "healthy-thread", updatedAt: tab.updatedAt, turnStatus: "running", goalStatus: "active" } };
    const onRecover = vi.fn();
    await act(async () => root!.render(createElement(TerminalPanel, { tab: healthy, active: true, uiScale: 1, onRecover })));
    const terminal = terminalPanelMocks.terminals[0];
    const socket = TestWebSocket.latest;
    expect(host!.querySelector(".codex-native-work")).toBeNull();
    const button = host!.querySelector<HTMLButtonElement>('[aria-label="Open native work details for Shell"]')!;
    expect(button.closest(".terminal-input-help")).not.toBeNull();
    await act(async () => button.click());
    expect(host!.querySelector(".codex-native-work")?.textContent).toContain("Native turn: Running");
    expect(terminalPanelMocks.terminals).toEqual([terminal]);
    expect(TestWebSocket.latest).toBe(socket);
    const close = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Close native work details")!;
    await act(async () => close.click());
    expect(host!.querySelector(".codex-native-work")).toBeNull();
    expect(terminal.disposed).toBe(false);
    expect(onRecover).not.toHaveBeenCalled();
  });

  it("releases DOM-bound mobile scroll handlers when a cached terminal panel unmounts", () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });

    expect(terminalPanelMocks.installMobileScroller).toHaveBeenCalledTimes(1);

    act(() => {
      root!.render(createElement("div"));
    });

    expect(terminalPanelMocks.releaseMobileScroller).toHaveBeenCalledTimes(1);
    expect(terminalPanelMocks.terminals[0]?.disposed).toBe(false);
  });

  it("does not fit a terminal after its panel container has unmounted", () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    terminalPanelMocks.fitCalls.length = 0;

    act(() => {
      root!.render(createElement("div"));
    });
    TestWebSocket.latest?.open();

    expect(terminalPanelMocks.fitCalls).toHaveLength(0);
  });

  it("encodes the tab id in the terminal websocket URL", () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab: { ...tab, id: "tab/a b" }, active: true, uiScale: 1 }));
    });

    expect(new URL(TestWebSocket.latest!.url).pathname).toBe("/ws/terminal/tab%2Fa%20b");
  });

  it("reconnects the same terminal after an update and replaces old output only when replay arrives", () => {
    vi.useFakeTimers();
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    const originalSocket = TestWebSocket.latest!;
    const terminal = terminalPanelMocks.terminals[0]!;
    originalSocket.open();
    originalSocket.output("work before update");
    originalSocket.close(1001);
    terminal.inputHandlers.forEach((handler) => handler("during downtime"));

    vi.advanceTimersByTime(500);
    const replacementSocket = TestWebSocket.latest!;
    expect(replacementSocket).not.toBe(originalSocket);
    expect(replacementSocket.url).toBe(originalSocket.url);
    expect(terminalPanelMocks.terminals).toHaveLength(1);
    expect(terminal.disposed).toBe(false);
    expect(terminal.writeCalls).toEqual(["work before update"]);

    replacementSocket.open();
    expect(terminal.writeCalls).toEqual(["work before update"]);
    originalSocket.output("stale output");
    replacementSocket.screen("work before update\nwork during update");
    replacementSocket.output("\nwork after update");
    terminal.inputHandlers.forEach((handler) => handler("next command\r"));

    expect(terminal.writeCalls).toEqual([
      "work before update",
      "\x1bcwork before update\nwork during update",
      "\nwork after update"
    ]);
    expect(terminal.inputHandlers).toHaveLength(1);
    expect(inputMessages(originalSocket)).toEqual([]);
    expect(inputMessages(replacementSocket)).toEqual([{ type: "input", data: "next command\r" }]);
    expect(replacementSocket.sent.map((data) => JSON.parse(data))).toContainEqual({ type: "resize", cols: 80, rows: 24 });
  });

  it("requires the original attachment before displaying output", () => {
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    socket.open(false);
    socket.output("output before attachment");

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual([]);
    expect(socket.closeCode).toBe(1003);
  });

  it.each(["tabId", "sessionAllocationId", "attachmentId", "connectionId"])("rejects output from a different %s", field => {
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.screen("original screen");
    socket.frame({ ...socket.binding, [field]: "foreign", type: "data", sequence: 2, data: "foreign output" });

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["\x1bcoriginal screen"]);
    expect(socket.closeCode).toBe(1003);
  });

  it.each([1, 3])("rejects duplicate or skipped output sequence %s", sequence => {
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.screen("original screen");
    socket.frame({ ...socket.binding, type: "data", sequence, data: "unordered output" });

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["\x1bcoriginal screen"]);
    expect(socket.closeCode).toBe(1003);
  });

  it("rejects a second attachment on the same connection", () => {
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.frame({ ...socket.binding, type: "attached", sequence: 0, resumeIdentity: socket.resumeIdentity });
    socket.output("output after repeated attachment");

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual([]);
    expect(socket.closeCode).toBe(1003);
  });

  it("keeps the original session identity across reconnect without replaying input", () => {
    vi.useFakeTimers();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const original = TestWebSocket.latest!;
    const terminal = terminalPanelMocks.terminals[0]!;
    original.open();
    original.screen("original session output");
    terminal.inputHandlers.forEach(handler => handler("accepted command\r"));
    original.close(1001);
    terminal.inputHandlers.forEach(handler => handler("disconnected command\r"));
    vi.advanceTimersByTime(500);
    const replacement = TestWebSocket.latest!;
    replacement.open(false);
    terminal.inputHandlers.forEach(handler => handler("must not reach the replacement\r"));
    const sentBeforeValidation = [...replacement.sent];
    replacement.frame({ ...replacement.binding, sessionAllocationId: "replacement-session", type: "attached", sequence: 0, resumeIdentity: replacement.resumeIdentity });
    replacement.output("replacement session output");
    vi.advanceTimersByTime(10_000);

    expect(terminal.writeCalls).toEqual(["\x1bcoriginal session output"]);
    expect(inputMessages(original)).toEqual([{ type: "input", data: "accepted command\r" }]);
    expect(sentBeforeValidation).toEqual([]);
    expect(inputMessages(replacement)).toEqual([]);
    expect(replacement.closeCode).toBe(1003);
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(terminalPanelMocks.terminals).toHaveLength(1);
  });

  it.each(["attachmentId", "connectionId"])("rejects a reconnected socket that reuses the previous %s", field => {
    vi.useFakeTimers();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const original = TestWebSocket.latest!;
    original.open();
    original.screen("original screen");
    original.close(1001);
    vi.advanceTimersByTime(500);
    const replacement = TestWebSocket.latest!;
    replacement.open(false);
    replacement.frame({ ...replacement.binding, [field]: original.binding[field as "attachmentId" | "connectionId"], type: "attached", sequence: 0, resumeIdentity: replacement.resumeIdentity });
    replacement.output("replayed connection output");

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["\x1bcoriginal screen"]);
    expect(replacement.closeCode).toBe(1003);
  });

  it("rebinds a restored session only to the same original broker allocation without replaying input", () => {
    vi.useFakeTimers();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const original = TestWebSocket.latest!;
    original.resumeIdentity = { brokerInstanceId: "original-broker", allocationId: "original-native-allocation" };
    const terminal = terminalPanelMocks.terminals[0]!;
    original.open();
    original.screen("before lifecycle restart");
    original.close(1001);
    terminal.inputHandlers.forEach(handler => handler("disconnected command\r"));
    vi.advanceTimersByTime(500);
    const restored = TestWebSocket.latest!;
    restored.binding.sessionAllocationId = "restored-session";
    restored.resumeIdentity = { ...original.resumeIdentity };
    restored.open(false);
    terminal.inputHandlers.forEach(handler => handler("before acknowledgement\r"));
    expect(restored.sent).toEqual([]);
    restored.frame({ ...restored.binding, type: "attached", sequence: 0, resumeIdentity: restored.resumeIdentity });
    restored.screen("same running broker process");
    original.frame({ ...original.binding, type: "data", sequence: 2, data: "stale output" });
    terminal.inputHandlers.forEach(handler => handler("current command\r"));

    expect(restored.closeCode).toBeUndefined();
    expect(terminal.writeCalls).toEqual(["\x1bcbefore lifecycle restart", "\x1bcsame running broker process"]);
    expect(inputMessages(original)).toEqual([]);
    expect(inputMessages(restored)).toEqual([{ type: "input", data: "current command\r" }]);
    expect(terminalPanelMocks.terminals).toHaveLength(1);
    expect(terminal.disposed).toBe(false);
    restored.frame({ ...original.binding, type: "data", sequence: 2, data: "foreign allocation on current socket" });
    expect(restored.closeCode).toBe(1003);
    expect(terminal.writeCalls).toHaveLength(2);
  });

  it.each(["missing", "broker", "allocation", "reused-connection", "reused-attachment"])("refuses restored session rebinding after %s identity drift", fault => {
    vi.useFakeTimers();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const original = TestWebSocket.latest!;
    original.resumeIdentity = { brokerInstanceId: "original-broker", allocationId: "original-native-allocation" };
    original.open();
    original.screen("original process");
    original.close(1001);
    vi.advanceTimersByTime(500);
    const restored = TestWebSocket.latest!;
    restored.binding.sessionAllocationId = "restored-session";
    restored.resumeIdentity = fault === "missing" ? null : { ...original.resumeIdentity,
      ...(fault === "broker" ? { brokerInstanceId: "replacement-broker" } : fault === "allocation" ? { allocationId: "replacement-native-allocation" } : {}) };
    if (fault === "reused-connection") restored.binding.connectionId = original.binding.connectionId;
    if (fault === "reused-attachment") restored.binding.attachmentId = original.binding.attachmentId;
    restored.open();
    restored.output("unverified process output");
    terminalPanelMocks.terminals[0]!.inputHandlers.forEach(handler => handler("must not send\r"));
    expect(restored.closeCode).toBe(1003);
    expect(inputMessages(restored)).toEqual([]);
    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["\x1bcoriginal process"]);
  });

  it("rejects unbound legacy frames without scheduling another connection", () => {
    vi.useFakeTimers();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 })));
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.frame({ type: "data", data: "unbound output" });
    vi.advanceTimersByTime(10_000);

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual([]);
    expect(socket.closeCode).toBe(1003);
    expect(TestWebSocket.instances).toHaveLength(1);
  });

  it("keeps a blocked native goal's terminal live through observation updates and reconnection", async () => {
    vi.useFakeTimers();
    const codexTab = failedNativeTab();
    const recover = vi.fn();
    const renderTab = (current: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: current, active: true, uiScale: 1, onRecover: recover
    })));
    renderTab(codexTab);
    const originalSocket = TestWebSocket.latest!;
    originalSocket.open();
    const terminal = terminalPanelMocks.terminals[0]!;
    expect(host!.textContent).toContain("Goal blocked");
    expect(host!.textContent).toContain("request-after-http-200");
    expect(host!.textContent).not.toContain("Terminal recovery");
    expect(terminal.options.disableStdin).toBe(false);

    renderTab({ ...codexTab, updatedAt: new Date(1000).toISOString(), nativeWork: { ...codexTab.nativeWork!, updatedAt: new Date(1000).toISOString(), recoveryStatus: "awaiting_goal_resume" } });
    expect(TestWebSocket.instances).toHaveLength(1);
    terminal.inputHandlers.forEach(handler => handler("/goal resume\r"));
    expect(inputMessages(originalSocket)).toEqual([{ type: "input", data: "/goal resume\r" }]);
    originalSocket.close(1001);
    vi.advanceTimersByTime(500);
    const reconnect = TestWebSocket.latest!;
    reconnect.open();
    reconnect.screen("Blocked goal. Enter /goal resume.");
    expect(host!.textContent).toContain("request-after-http-200");
    expect(host!.textContent).toContain("Waiting for explicit goal resume");
    expect(terminal.disposed).toBe(false);
    expect(terminal.options.disableStdin).toBe(false);
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(["mounted", "cached"])("replaces a %s native client's old socket when its execution changes", viewState => {
    vi.useFakeTimers();
    const codexTab = failedNativeTab();
    const renderTab = (current: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: current, active: true, uiScale: 1, onRecover: vi.fn()
    })));
    renderTab(codexTab);
    const originalSocket = TestWebSocket.latest!;
    originalSocket.open();
    const oldTerminal = terminalPanelMocks.terminals[0]!;
    originalSocket.output("Original native client");
    originalSocket.close(1001);
    if (viewState === "cached") act(() => root!.render(createElement("div")));
    renderTab({ ...codexTab, nativeWork: { ...codexTab.nativeWork!, executionId: "restarted-execution", recoveryStatus: "awaiting_goal_resume" } });
    const newSocket = TestWebSocket.latest!;
    newSocket.open();
    originalSocket.output("stale old client output");
    newSocket.output("Restarted native client");
    terminalPanelMocks.terminals[1]!.inputHandlers.forEach(handler => handler("/goal resume\r"));
    vi.advanceTimersByTime(10_000);

    expect(oldTerminal.disposed).toBe(true);
    expect(oldTerminal.writeCalls).toEqual(["Original native client"]);
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(terminalPanelMocks.terminals[1]!.writeCalls).toEqual(["Restarted native client"]);
    expect(inputMessages(newSocket)).toEqual([{ type: "input", data: "/goal resume\r" }]);
    expect(terminalPanelMocks.terminals[1]!.options.disableStdin).toBe(false);
  });

  it("restarts only the affected native client's view while a parallel terminal keeps accepting input", async () => {
    const codexTab = failedNativeTab();
    const siblingTab = { ...tab, id: "working-sibling" };
    const recover = vi.fn().mockResolvedValue(undefined);
    const renderTabs = (current: WorkspaceTab) => act(() => root!.render(createElement("div", null,
      createElement(TerminalPanel, { key: current.id, tab: current, active: true, uiScale: 1, onRecover: recover }),
      createElement(TerminalPanel, { key: siblingTab.id, tab: siblingTab, active: false, uiScale: 1 })
    )));
    renderTabs(codexTab);
    const affectedSocket = TestWebSocket.instances[0]!;
    const siblingSocket = TestWebSocket.instances[1]!;
    affectedSocket.open();
    siblingSocket.open();
    const siblingTerminal = terminalPanelMocks.terminals[1]!;
    const restart = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Restart this Codex client")!;
    await act(async () => restart.click());
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "restart-native", executionId: "affected-execution", sessionId: "exact-conversation" });
    renderTabs({ ...codexTab, nativeWork: { ...codexTab.nativeWork!, executionId: "replacement-execution", recoveryStatus: "awaiting_goal_resume" } });
    siblingSocket.output("parallel turn still working");
    siblingTerminal.inputHandlers.forEach(handler => handler("parallel prompt\r"));

    expect(affectedSocket.readyState).toBe(TestWebSocket.CLOSED);
    expect(siblingSocket.readyState).toBe(TestWebSocket.OPEN);
    expect(siblingTerminal.disposed).toBe(false);
    expect(siblingTerminal.writeCalls).toEqual(["parallel turn still working"]);
    expect(inputMessages(siblingSocket)).toEqual([{ type: "input", data: "parallel prompt\r" }]);
    disposeTerminalView(siblingTab.id);
  });

  it("backs off unavailable terminal connections up to five seconds and resets after reconnecting", () => {
    vi.useFakeTimers();
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    for (const delay of [500, 1000, 2000, 4000, 5000, 5000]) {
      const socket = TestWebSocket.latest!;
      socket.close(1006);
      vi.advanceTimersByTime(delay - 1);
      expect(TestWebSocket.latest).toBe(socket);
      vi.advanceTimersByTime(1);
      expect(TestWebSocket.latest).not.toBe(socket);
    }
    const restoredSocket = TestWebSocket.latest!;
    restoredSocket.open();
    restoredSocket.close(1001);
    vi.advanceTimersByTime(500);
    expect(TestWebSocket.latest).not.toBe(restoredSocket);
  });

  it("restores an empty authoritative screen at its recorded dimensions", () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.output("stale screen");
    socket.screen("", 120, 40);

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["stale screen", "\x1bc"]);
    expect(socket.sent.map((message) => JSON.parse(message))).toContainEqual({ type: "resize", cols: 120, rows: 40 });
  });

  it("ignores screen snapshots with invalid dimensions", () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    const socket = TestWebSocket.latest!;
    socket.open();
    for (const [cols, rows] of [[0, 24], [80, -1], [1.5, 24], [80, 10_001]]) socket.screen("invalid", cols, rows);

    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual([]);
  });

  it.each(["waiting", "connecting", "connected"])("cancels reconnection when a tab closes while %s and ignores late socket events", (state) => {
    vi.useFakeTimers();
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    TestWebSocket.latest!.open();
    TestWebSocket.latest!.close(1001);
    if (state !== "waiting") vi.advanceTimersByTime(500);
    const socket = TestWebSocket.latest!;
    if (state === "connected") socket.open();
    disposeTerminalView(tab.id);
    terminalPanelMocks.fitCalls.length = 0;
    socket.open();
    socket.output("late output");
    vi.advanceTimersByTime(10_000);

    expect(TestWebSocket.instances).toHaveLength(state === "waiting" ? 1 : 2);
    expect(terminalPanelMocks.terminals[0]!.disposed).toBe(true);
    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual([]);
    expect(terminalPanelMocks.fitCalls).toEqual([]);
  });

  it.each([1003, 1008])("does not reconnect a terminal rejected with close code %s", (code) => {
    vi.useFakeTimers();
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    TestWebSocket.latest!.close(code);
    act(() => {
      root!.render(createElement(TerminalPanel, { tab: { ...tab, updatedAt: new Date(1000).toISOString() }, active: true, uiScale: 1 }));
    });
    vi.advanceTimersByTime(10_000);
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(terminalPanelMocks.terminals[0]!.disposed).toBe(false);
  });

  it("shows recovery for saved failed tabs without opening a rejected socket", () => {
    act(() => root!.render(createElement(TerminalPanel, {
      tab: { ...tab, status: "failed", recovery: { state: "missing", message: "The previous shell process ended." } },
      active: true, uiScale: 1, onRecover: vi.fn()
    })));
    expect(host!.textContent).toContain("Open new shell");
    expect(TestWebSocket.instances).toHaveLength(0);
  });

  it.each(["mounted", "cached"])("preserves %s Codex startup output beside recovery after exit", (viewState) => {
    vi.useFakeTimers();
    const codexTab = { ...tab, pluginId: "codex-terminal" };
    const renderTab = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: currentTab, active: true, uiScale: 1, onRecover: vi.fn()
    })));
    renderTab(codexTab);
    const socket = TestWebSocket.latest!;
    socket.open();
    socket.output("CloudX native worker bridge: startup failed.\r\n");
    const terminal = terminalPanelMocks.terminals[0]!;
    const output = terminal.element;
    if (viewState === "cached") act(() => root!.render(createElement("div")));
    renderTab({
      ...codexTab, status: "failed",
      recovery: { state: "missing", message: "Codex exited before a selected conversation was confirmed.", canResume: false, startupFailed: true }
    });
    act(() => socket.close(1000));
    vi.advanceTimersByTime(10_000);

    expect(host!.textContent).toContain("Codex startup failed");
    expect(host!.querySelector('[aria-label="Codex terminal output"]')?.contains(output!)).toBe(true);
    expect(terminal.writeCalls).toEqual(["CloudX native worker bridge: startup failed.\r\n"]);
    expect(terminal.disposed).toBe(false);
    expect(terminal.options.disableStdin).toBe(true);
    expect(TestWebSocket.instances).toHaveLength(1);
  });

  it("replaces retained Codex output when another client recovers the process", () => {
    const codexTab = { ...tab, pluginId: "codex-terminal" };
    const renderTab = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: currentTab, active: true, uiScale: 1, onRecover: vi.fn()
    })));
    renderTab(codexTab);
    TestWebSocket.latest!.open();
    const originalTerminal = terminalPanelMocks.terminals[0]!;
    renderTab({ ...codexTab, status: "failed", recovery: { state: "unavailable", message: "The terminal connection failed." } });
    act(() => TestWebSocket.latest!.close(1000));

    renderTab({ ...codexTab, updatedAt: new Date(1000).toISOString() });
    TestWebSocket.latest!.open();
    TestWebSocket.latest!.output("Recovered conversation");

    expect(originalTerminal.disposed).toBe(true);
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(terminalPanelMocks.terminals[1]!.writeCalls).toEqual(["Recovered conversation"]);
    expect(terminalPanelMocks.terminals[1]!.options.disableStdin).toBe(false);
    expect(host!.textContent).not.toContain("Terminal recovery");
  });

  it("reads retained startup diagnostics when the process exited before the panel mounted", () => {
    act(() => root!.render(createElement(TerminalPanel, {
      tab: { ...tab, pluginId: "codex-terminal", status: "failed", recovery: {
        state: "missing", startupFailed: true, canResume: false, message: "No selected conversation was confirmed."
      } },
      active: true, uiScale: 1, onRecover: vi.fn()
    })));
    TestWebSocket.latest!.open();
    TestWebSocket.latest!.screen("CloudX native worker bridge: startup failed.\r\n");

    expect(host!.textContent).toContain("Codex startup failed");
    expect(terminalPanelMocks.terminals[0]!.writeCalls).toEqual(["\x1bcCloudX native worker bridge: startup failed.\r\n"]);
    expect(terminalPanelMocks.terminals[0]!.options.disableStdin).toBe(true);
    expect(TestWebSocket.instances).toHaveLength(1);
  });

  it("replaces a code 1008 dead end with a connection check and reconnects after recovery", async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1, onRecover: recover })));
    act(() => TestWebSocket.latest!.close(1008));
    expect(host!.textContent).toContain("The terminal connection was rejected.");
    expect(terminalPanelMocks.terminals[0]!.disposed).toBe(true);
    const button = host!.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent).toBe("Check connection");
    await act(async () => button.click());
    expect(recover).toHaveBeenCalledExactlyOnceWith({ action: "reconnect" });
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(host!.querySelector(".terminal-panel")).not.toBeNull();
  });

  it.each(["mounted", "cached"])("reconnects a %s rejected terminal when another client recovers its process", (viewState) => {
    const recover = vi.fn();
    const renderTab = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: currentTab, active: true, uiScale: 1, onRecover: recover
    })));
    renderTab(tab);
    const originalSocket = TestWebSocket.latest!;
    originalSocket.open();
    if (viewState === "cached") act(() => root!.render(createElement("div")));
    act(() => originalSocket.close(1008));
    renderTab({ ...tab });
    expect(host!.textContent).toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(1);
    expect(terminalPanelMocks.terminals[0]!.disposed).toBe(true);

    renderTab({ ...tab, status: "failed", recovery: { state: "missing", message: "The previous shell process ended." } });
    expect(host!.textContent).toContain("Open new shell");
    renderTab({ ...tab, status: "running", recovery: undefined });

    expect(host!.querySelector(".terminal-panel")).not.toBeNull();
    expect(host!.textContent).not.toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(2);
    const replacementSocket = TestWebSocket.latest!;
    expect(replacementSocket.url).toBe(originalSocket.url);
    replacementSocket.open();
    replacementSocket.output("recovered process");
    expect(terminalPanelMocks.terminals[1]!.writeCalls).toEqual(["recovered process"]);
    expect(recover).not.toHaveBeenCalled();
    act(() => replacementSocket.close(1008));
    expect(host!.textContent).toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it.each(["mounted", "cached"])("reconnects a %s rejected terminal after observing only the completed recovery revision", (viewState) => {
    const recover = vi.fn();
    const renderTab = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: currentTab, active: true, uiScale: 1, onRecover: recover
    })));
    renderTab(tab);
    const originalSocket = TestWebSocket.latest!;
    originalSocket.open();
    if (viewState === "cached") act(() => root!.render(createElement("div")));
    act(() => originalSocket.close(1008));

    const recoveredTab = { ...tab, updatedAt: new Date(1000).toISOString() };
    renderTab(recoveredTab);
    expect(host!.querySelector(".terminal-panel")).not.toBeNull();
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(terminalPanelMocks.terminals[0]!.disposed).toBe(true);
    const replacementSocket = TestWebSocket.latest!;
    expect(replacementSocket.url).toBe(originalSocket.url);
    replacementSocket.open();
    replacementSocket.output("recovered process");
    expect(terminalPanelMocks.terminals[1]!.writeCalls).toEqual(["recovered process"]);
    expect(recover).not.toHaveBeenCalled();

    act(() => root!.render(createElement("div")));
    act(() => replacementSocket.close(1008));
    renderTab({ ...recoveredTab });
    expect(host!.textContent).toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it("retains rejection of a reconnect initiated at the latest running revision", () => {
    vi.useFakeTimers();
    const recover = vi.fn();
    act(() => root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1, onRecover: recover })));
    TestWebSocket.latest!.open();
    TestWebSocket.latest!.close(1006);
    const recoveredTab = { ...tab, updatedAt: new Date(1000).toISOString() };
    act(() => root!.render(createElement(TerminalPanel, { tab: recoveredTab, active: true, uiScale: 1, onRecover: recover })));
    vi.advanceTimersByTime(500);

    act(() => TestWebSocket.latest!.close(1008));
    expect(host!.textContent).toContain("Check connection");
    vi.advanceTimersByTime(10_000);
    expect(TestWebSocket.instances).toHaveLength(2);
    expect(recover).not.toHaveBeenCalled();
  });

  it.each([
    ["mounted", "connecting"], ["mounted", "open"],
    ["cached", "connecting"], ["cached", "open"]
  ])("reconnects a %s %s socket rejected after the completed recovery update", (viewState, socketState) => {
    const recover = vi.fn();
    const renderTab = (currentTab: WorkspaceTab) => act(() => root!.render(createElement(TerminalPanel, {
      tab: currentTab, active: true, uiScale: 1, onRecover: recover
    })));
    renderTab(tab);
    const originalSocket = TestWebSocket.latest!;
    if (socketState === "open") originalSocket.open();
    if (viewState === "cached") act(() => root!.render(createElement("div")));

    const recoveredTab = { ...tab, updatedAt: new Date(1000).toISOString() };
    renderTab(recoveredTab);
    expect(TestWebSocket.instances).toHaveLength(1);
    act(() => originalSocket.close(1008));

    expect(host!.querySelector(".terminal-panel")).not.toBeNull();
    expect(host!.textContent).not.toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(2);
    const replacementSocket = TestWebSocket.latest!;
    expect(replacementSocket.url).toBe(originalSocket.url);
    replacementSocket.open();
    replacementSocket.output("recovered process");
    expect(terminalPanelMocks.terminals.at(-1)!.writeCalls).toEqual(["recovered process"]);
    expect(recover).not.toHaveBeenCalled();

    act(() => root!.render(createElement("div")));
    act(() => replacementSocket.close(1008));
    renderTab({ ...recoveredTab });
    expect(host!.textContent).toContain("Check connection");
    expect(TestWebSocket.instances).toHaveLength(2);
  });

  it("uploads pasted images into Codex terminal tabs and inserts workspace image references", async () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal", title: "Codex" }, active: true, uiScale: 1 }));
    });
    TestWebSocket.latest?.open();
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "screenshot.png", { type: "image/png" });
    const event = pasteImageEvent(file);

    const dispatched = terminalPanelMocks.terminals[0]!.element!.dispatchEvent(event);
    await flushAsyncWork();

    expect(dispatched).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(terminalPanelMocks.uploadFileBrowserFile).toHaveBeenCalledTimes(1);
    const [tabId, relativePath, uploadedFile] = terminalPanelMocks.uploadFileBrowserFile.mock.calls[0]!;
    expect(tabId).toBe(tab.id);
    expect(relativePath).toMatch(/^\.cloudx\/pasted-images\/pasted-image-\d+-\d+-1\.png$/u);
    expect(uploadedFile).toBe(file);
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
    const insert = Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Insert image into native prompt")!;
    act(() => { const checkbox = host!.querySelector<HTMLInputElement>(".terminal-attachments input[type=checkbox]")!; checkbox.click(); insert.click(); });
    expect(inputMessages(TestWebSocket.latest!)).toContainEqual({ type: "input", data: `\x1b[200~/tmp/${relativePath}\x1b[201~` });
    expect(host!.textContent).toContain("verify the image in the native prompt");
  });

  it("leaves image paste events alone in standard terminal tabs", async () => {
    act(() => {
      root!.render(createElement(TerminalPanel, { tab, active: true, uiScale: 1 }));
    });
    TestWebSocket.latest?.open();
    const file = new File([new Uint8Array([1, 2, 3])], "screenshot.png", { type: "image/png" });
    const event = pasteImageEvent(file);

    const dispatched = terminalPanelMocks.terminals[0]!.element!.dispatchEvent(event);
    await flushAsyncWork();

    expect(dispatched).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(terminalPanelMocks.uploadFileBrowserFile).not.toHaveBeenCalled();
    expect(inputMessages(TestWebSocket.latest!).some((message) => message.data.includes("@.cloudx/pasted-images"))).toBe(false);
  });

  it("requires a ready native prompt and keeps sent attachments unconfirmed until the user sees them", async () => {
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "ready.png", { type: "image/png" }))));
    await flushAsyncWork();
    const insert = Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Insert image into native prompt")!;
    expect(insert.disabled).toBe(true);
    act(() => insert.click());
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
    act(() => { host!.querySelector<HTMLInputElement>(".terminal-attachments input")!.click(); insert.click(); });
    expect(inputMessages(TestWebSocket.latest!)).toHaveLength(1);
    expect(host!.textContent).toContain("path sent; verify the image");
    expect(host!.textContent).not.toContain("confirmed in the native prompt by you");
    act(() => Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "I can see the native image")!.click());
    expect(host!.textContent).toContain("confirmed in the native prompt by you");
    expect(host!.textContent).toContain("removal are owned by the native prompt");
    act(() => Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Dismiss attachment status")!.click());
    expect(inputMessages(TestWebSocket.latest!)).toHaveLength(1);
  });

  it("uploads an ordinary dropped file to its originating workspace and inserts one editable native reference", async () => {
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    const file = new File(["local file contents"], "../report with spaces.txt", { type: "text/plain" });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [file, file] } });
    act(() => host!.querySelector(".terminal-panel")!.dispatchEvent(event));
    await flushAsyncWork();
    expect(event.defaultPrevented).toBe(true);
    expect(terminalPanelMocks.uploadFileBrowserFile).toHaveBeenCalledOnce();
    const [tabId, relativePath, uploaded] = terminalPanelMocks.uploadFileBrowserFile.mock.calls[0]!;
    expect(tabId).toBe(tab.id);
    expect(relativePath).toMatch(/^\.cloudx\/pasted-files\/pasted-file-\d+-\d+-.._report_with_spaces.txt$/u);
    expect(uploaded).toBe(file);
    const insert = Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Insert file reference into native prompt")!;
    act(() => { host!.querySelector<HTMLInputElement>(".terminal-attachments input")!.click(); insert.click(); });
    expect(inputMessages(TestWebSocket.latest!)).toEqual([{ type: "input", data: `\x1b[200~ @/tmp/${relativePath} \x1b[201~` }]);
    expect(host!.textContent).toContain("verify the file reference in the native prompt");
  });

  it("does not upload unsupported dropped binary files or insert a caption twice", async () => {
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    const event = pasteImageEvent(new File([new Uint8Array([1])], "unsupported.exe", { type: "application/octet-stream" }), "Keep caption");
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(event));
    await flushAsyncWork();
    expect(terminalPanelMocks.uploadFileBrowserFile).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("unsupported file type");
    expect(inputMessages(TestWebSocket.latest!)).toEqual([{ type: "input", data: "\x1b[200~Keep caption\x1b[201~" }]);
  });

  it("cannot insert an already uploaded image into a replacement connection", async () => {
    vi.useFakeTimers();
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "connection.png", { type: "image/png" }))));
    await flushAsyncWork();
    const insert = Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Insert image into native prompt")!;
    act(() => TestWebSocket.latest!.close(1001));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => TestWebSocket.latest!.open());
    act(() => { host!.querySelector<HTMLInputElement>(".terminal-attachments input")!.click(); insert.click(); });
    expect(host!.textContent).toContain("terminal connection changed");
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
  });
  it("keeps Claude command controls hidden and makes no command polling requests", async () => {
    vi.useFakeTimers();
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "claude", executionId: "claude-run", commandCapture: false });
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(terminalPanelMocks.readCodexCommandDetails).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("Claude shortcuts");
    expect(host!.querySelector(".codex-command-details")).toBeNull();
  });

  it("keeps verified command controls mounted while reconnecting the same execution", async () => {
    vi.useFakeTimers();
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    const toolbar = host!.querySelector(".codex-command-details");
    expect(toolbar).not.toBeNull();
    let finish!: (value: unknown) => void;
    terminalPanelMocks.readTerminalCapabilities.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => TestWebSocket.latest!.open());
    expect(host!.querySelector(".codex-command-details")).toBe(toolbar);
    await act(async () => finish({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true }));
    expect(host!.querySelector(".codex-command-details")).toBe(toolbar);
  });

  it("keeps verified command controls mounted while tab metadata is revalidated", async () => {
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    const toolbar = host!.querySelector(".codex-command-details");
    expect(toolbar).not.toBeNull();
    let finish!: (value: unknown) => void;
    terminalPanelMocks.readTerminalCapabilities.mockImplementation(() => new Promise(resolve => { finish = resolve; }));

    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, updatedAt: "restored-tab-status" }, active: true, uiScale: 1 })));

    expect(terminalPanelMocks.readTerminalCapabilities).toHaveBeenCalledTimes(2);
    expect(host!.querySelector(".codex-command-details")).toBe(toolbar);
    await act(async () => finish({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true }));
    expect(host!.querySelector(".codex-command-details")).toBe(toolbar);
  });

  it("retires verified capabilities when a replacement execution is reported", async () => {
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    terminalPanelMocks.readCodexCommandDetails.mockImplementation(() => new Promise(() => {}));
    const agent = { ...tab, pluginId: "codex-terminal", nativeWork: { version: 1 as const, tabId: tab.id, executionId: "codex-run", threadId: "thread", updatedAt: tab.updatedAt } };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    const commandSignal = terminalPanelMocks.readCodexCommandDetails.mock.calls[0]![1] as AbortSignal;
    terminalPanelMocks.readTerminalCapabilities.mockImplementation(() => new Promise(() => {}));

    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, nativeWork: { ...agent.nativeWork, executionId: "replacement-run" } }, active: true, uiScale: 1 })));

    expect(host!.querySelector(".codex-command-details")).toBeNull();
    expect(commandSignal.aborted).toBe(true);
  });

  it("retires verified capabilities before starting an unidentified replacement", async () => {
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    expect(host!.querySelector(".codex-command-details")).not.toBeNull();
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, status: "starting" }, active: true, uiScale: 1 })));
    expect(host!.querySelector(".codex-command-details")).toBeNull();
    terminalPanelMocks.readTerminalCapabilities.mockImplementation(() => new Promise(() => {}));
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, updatedAt: "replacement-running" }, active: true, uiScale: 1 })));
    expect(host!.querySelector(".codex-command-details")).toBeNull();
  });

  it("retires previous command requests when revalidation reports another provider", async () => {
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    terminalPanelMocks.readCodexCommandDetails.mockImplementation(() => new Promise(() => {}));
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    const commandSignal = terminalPanelMocks.readCodexCommandDetails.mock.calls[0]![1] as AbortSignal;
    const previousTerminal = terminalPanelMocks.terminals[0]!;
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "claude", executionId: "claude-run", commandCapture: false });

    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, updatedAt: "provider-changed" }, active: true, uiScale: 1 })));

    expect(host!.querySelector(".codex-command-details")).toBeNull();
    expect(host!.textContent).toContain("Claude shortcuts");
    expect(commandSignal.aborted).toBe(true);
    expect(previousTerminal.disposed).toBe(true);
  });

  it("hides verified controls when capability revalidation fails", async () => {
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    expect(host!.querySelector(".codex-command-details")).not.toBeNull();
    terminalPanelMocks.readTerminalCapabilities.mockRejectedValue(new Error("Connection failed"));
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, updatedAt: "unverified-status" }, active: true, uiScale: 1 })));
    expect(host!.querySelector(".codex-command-details")).toBeNull();
  });

  it("aborts capability and command requests when a tab becomes inactive", async () => {
    let finish!: (value: unknown) => void;
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "codex", executionId: "codex-run", commandCapture: true });
    terminalPanelMocks.readCodexCommandDetails.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    expect(terminalPanelMocks.readCodexCommandDetails).toHaveBeenCalledOnce();
    const commandSignal = terminalPanelMocks.readCodexCommandDetails.mock.calls[0]![1] as AbortSignal;
    const capabilitySignal = terminalPanelMocks.readTerminalCapabilities.mock.calls[0]![1] as AbortSignal;
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: false, uiScale: 1 })));
    expect(commandSignal.aborted).toBe(true);
    expect(capabilitySignal.aborted).toBe(true);
    await act(async () => finish({ version: 1, tabId: tab.id, executionId: "codex-run", status: "available", commands: [] }));
    expect(host!.querySelector(".codex-command-details")).toBeNull();
  });

  it("ignores a stale capable provider response after the execution revision changes", async () => {
    let finish!: (value: unknown) => void;
    terminalPanelMocks.readTerminalCapabilities.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const agent = { ...tab, pluginId: "codex-terminal" };
    await act(async () => root!.render(createElement(TerminalPanel, { tab: agent, active: true, uiScale: 1 })));
    terminalPanelMocks.readTerminalCapabilities.mockResolvedValue({ tabId: tab.id, providerId: "claude", executionId: "claude-run", commandCapture: false });
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...agent, updatedAt: "new-revision" }, active: true, uiScale: 1 })));
    await act(async () => finish({ tabId: tab.id, providerId: "codex", executionId: "old-run", commandCapture: true }));
    expect(host!.textContent).toContain("Claude shortcuts");
    expect(terminalPanelMocks.readCodexCommandDetails).not.toHaveBeenCalled();
  });

  it("preserves a mixed-paste caption and reports upload failure outside terminal output", async () => {
    terminalPanelMocks.uploadFileBrowserFile.mockRejectedValue(new Error("Upload denied by path policy"));
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    const terminal = terminalPanelMocks.terminals[0]!;
    const event = pasteImageEvent(new File([new Uint8Array([1])], "caption.png", { type: "image/png" }), "Keep this caption");
    act(() => terminal.element!.dispatchEvent(event));
    await flushAsyncWork();
    expect(inputMessages(TestWebSocket.latest!)).toEqual([{ type: "input", data: "\x1b[200~Keep this caption\x1b[201~" }]);
    expect(host!.textContent).toContain("Upload denied by path policy");
    expect(terminal.writelnCalls.join(" ")).not.toContain("Upload denied");
  });

  it("prevents a removed staged image from returning after a late upload", async () => {
    let finish!: (value: unknown) => void;
    terminalPanelMocks.uploadFileBrowserFile.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "late.png", { type: "image/png" }))));
    await flushAsyncWork();
    act(() => Array.from(host!.querySelectorAll("button")).find(button => button.textContent === "Remove staged attachment")!.click());
    await act(async () => finish({ uploaded: true, path: "/tmp/late.png", relativePath: "late.png", bytes: 1 }));
    expect(host!.textContent).not.toContain("Insert image into native prompt");
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
  });

  it("keeps a disconnected mixed-paste caption visible after reconnect without replaying it", async () => {
    vi.useFakeTimers();
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    act(() => TestWebSocket.latest!.close(1001));
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "offline.png", { type: "image/png" }), "Offline caption")));
    expect(host!.textContent).toContain("Offline caption");
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => TestWebSocket.latest!.open());
    await flushAsyncWork();
    expect(host!.textContent).toContain("Offline caption");
    expect(terminalPanelMocks.uploadFileBrowserFile).not.toHaveBeenCalled();
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
  });

  it("marks an upload from the disconnected socket as failed rather than attaching it after reconnect", async () => {
    vi.useFakeTimers();
    let finish!: (value: unknown) => void;
    terminalPanelMocks.uploadFileBrowserFile.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => root!.render(createElement(TerminalPanel, { tab: { ...tab, pluginId: "codex-terminal" }, active: true, uiScale: 1 })));
    act(() => TestWebSocket.latest!.open());
    act(() => terminalPanelMocks.terminals[0]!.element!.dispatchEvent(pasteImageEvent(new File([new Uint8Array([1])], "connection.png", { type: "image/png" }))));
    await flushAsyncWork();
    act(() => TestWebSocket.latest!.close(1001));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => TestWebSocket.latest!.open());
    await act(async () => finish({ uploaded: true, path: `/tmp/${terminalPanelMocks.uploadFileBrowserFile.mock.calls[0]![1]}`, relativePath: terminalPanelMocks.uploadFileBrowserFile.mock.calls[0]![1], bytes: 1 }));
    expect(host!.textContent).toContain("Terminal disconnected after upload");
    expect(host!.textContent).not.toContain("Insert image into native prompt");
    expect(inputMessages(TestWebSocket.latest!)).toEqual([]);
  });

});

function failedNativeTab(): WorkspaceTab {
  return { ...tab, pluginId: "codex-terminal", title: "Affected Codex", nativeWork: {
    version: 1, tabId: tab.id, executionId: "affected-execution", threadId: "exact-conversation", updatedAt: tab.updatedAt,
    turnStatus: "failed", goalStatus: "blocked", lastError: { kind: "terminal", message: "Provider stream processing failed.", requestId: "request-after-http-200", httpStatusCode: 200 }
  } };
}

function pasteImageEvent(file: File, caption = ""): ClipboardEvent {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [],
      getData: () => caption
    }
  });
  return event;
}

async function flushAsyncWork(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function inputMessages(socket: TestWebSocket): Array<{ type: string; data: string }> {
  return socket.sent.flatMap((message) => {
    const parsed = JSON.parse(message) as { type?: unknown; data?: unknown };
    return parsed.type === "input" && typeof parsed.data === "string" ? [{ type: "input", data: parsed.data }] : [];
  });
}

class TestResizeObserver {
  observe(): void {
    return undefined;
  }

  disconnect(): void {
    return undefined;
  }
}

class TestWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static latest: TestWebSocket | undefined;
  static readonly instances: TestWebSocket[] = [];
  readyState = TestWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly binding: { tabId: string; sessionAllocationId: string; attachmentId: string; connectionId: string };
  resumeIdentity: { brokerInstanceId: string; allocationId: string } | null = null;
  closeCode?: number;
  private sequence = 0;

  constructor(readonly url: string) {
    super();
    TestWebSocket.latest = this;
    TestWebSocket.instances.push(this);
    const tabId = decodeURIComponent(new URL(url).pathname.split("/").at(-1)!);
    const connection = TestWebSocket.instances.length;
    this.binding = { tabId, sessionAllocationId: `session-${tabId}`, attachmentId: `attachment-${connection}`, connectionId: `connection-${connection}` };
  }

  open(attach = true): void {
    this.readyState = TestWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
    if (attach) this.frame({ ...this.binding, type: "attached", sequence: 0, resumeIdentity: this.resumeIdentity });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  output(data: string): void {
    this.frame({ ...this.binding, type: "data", sequence: ++this.sequence, data });
  }

  screen(data: string, cols = 80, rows = 24): void {
    this.frame({ ...this.binding, type: "screen", sequence: ++this.sequence, data, cols, rows });
  }

  frame(message: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  close(code = 1000): void {
    this.closeCode = code;
    this.readyState = TestWebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}
