import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CreatePluginSessionInput, PluginSession, TerminalBrokerAttachment, WorkspacePlugin } from "@cloudx/plugin-api";
import type { WorkspaceTab } from "@cloudx/shared";
import { SessionStore } from "./sessionStore.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { PathPolicy } from "./pathPolicy.js";
import { TabContextService } from "./context/TabContextService.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(initialTerminal?: TerminalBrokerAttachment) {
  let terminal = initialTerminal;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "session-observation-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const dispose = vi.fn();
  const outputDisposers: Array<ReturnType<typeof vi.fn>> = [];
  const attach = vi.fn(async () => ({ screen: { data: "private screen", cols: 80, rows: 24 }, dispose }));
  const create = (input: CreatePluginSessionInput): PluginSession => {
    if (terminal?.sessionId === "tab") terminal = { ...terminal, sessionId: input.tab.id };
    return ({
    tab: input.tab,
    terminalAttachment: () => terminal ? structuredClone(terminal) : undefined,
    snapshot: () => ({ tabId: input.tab.id, pluginId: "fixture", title: "private title", cwd: root, status: "running" }),
    voiceContext: () => ({ kind: "fixture", cwd: root, status: "running", summary: "private context" }),
    handleAction: () => ({}), attachTerminal: attach,
    onData: () => { const dispose = vi.fn(); outputDisposers.push(dispose); return dispose; },
  }); };
  const plugin = {
    id: "fixture", acronym: "FX", displayName: "Fixture", description: "Process-free fixture",
    panelKind: "terminal", creatable: true, requiresDirectory: true, actions: [],
    descriptor() { return { ...this, configFields: [] }; },
    createSession: create, restoreSession: create,
  } as WorkspacePlugin;
  const plugins = new PluginRegistry(); plugins.register(plugin);
  const context = new TabContextService(path.join(root, "context"));
  vi.spyOn(context, "create").mockResolvedValue(undefined);
  const store = new SessionStore(plugins, new PathPolicy([root]), context);
  cleanups.push(() => store.dispose());
  const tab = await store.createTab({ pluginId: plugin.id, cwd: root });
  return { store, tab, session: store.getSession(tab.id), attach, dispose, outputDisposers, changeTerminal: (next: TerminalBrokerAttachment | undefined) => { terminal = next?.sessionId === "tab" ? { ...next, sessionId: tab.id } : next; } };
}

it("observes original session allocations without calling plugin snapshot or exposing content", async () => {
  const f = await fixture();
  const snapshot = vi.spyOn(f.session, "snapshot"); snapshot.mockClear();
  const first = f.store.observeTerminalAttachments();
  expect(first).toEqual(f.store.observeTerminalAttachments());
  expect(first.sessions).toEqual([{ tabId: f.tab.id, sessionId: expect.any(String), terminal: null }]);
  expect(first.attachments).toEqual([]);
  expect(snapshot).not.toHaveBeenCalled();
  expect(f.attach).not.toHaveBeenCalled();
  expect(JSON.stringify(first)).not.toMatch(/private|cwd|title|screen|context/);
});

it("records the original returned attachment until its exact disposal succeeds once", async () => {
  const f = await fixture();
  const attached = await f.store.attachTerminal(f.tab.id, f.session, () => {});
  const observed = f.store.observeTerminalAttachments();
  expect(observed.attachments).toEqual([{ attachmentId: expect.any(String), tabId: f.tab.id, sessionId: observed.sessions[0]!.sessionId, terminal: null }]);
  observed.attachments.splice(0);
  expect(f.store.observeTerminalAttachments().attachments).toHaveLength(1);
  attached.dispose(); attached.dispose();
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(f.store.observeTerminalAttachments().attachments).toEqual([]);
});

it("refuses a foreign session before attachment effects", async () => {
  const f = await fixture();
  const foreign = { ...f.session, tab: { ...f.tab } as WorkspaceTab };
  await expect(f.store.attachTerminal(f.tab.id, foreign, () => {})).rejects.toThrow("original session");
  expect(f.attach).not.toHaveBeenCalled();
});

it("keeps the original attachment and failure when disposal is unresolved", async () => {
  const f = await fixture();
  const failure = new Error("original disposal failed");
  f.dispose.mockImplementation(() => { throw failure; });
  const attached = await f.store.attachTerminal(f.tab.id, f.session, () => {});
  expect(() => attached.dispose()).toThrow(failure);
  expect(() => attached.dispose()).toThrow(failure);
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(() => f.store.observeTerminalAttachments()).toThrow(failure);
});

it("gives a replacement at the same tab and attachment count a distinct identity", async () => {
  const f = await fixture();
  const before = f.store.observeTerminalAttachments();
  await f.store.restartTab(f.tab.id);
  const after = f.store.observeTerminalAttachments();
  expect(after.sessions).toHaveLength(before.sessions.length);
  expect(after.sessions[0]!.tabId).toBe(before.sessions[0]!.tabId);
  expect(after.sessions[0]!.sessionId).not.toBe(before.sessions[0]!.sessionId);
});

it("refuses observation while an original attachment is still preparing", async () => {
  const f = await fixture();
  let finish!: () => void;
  f.attach.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ screen: { data: "", cols: 80, rows: 24 }, dispose: f.dispose });
  }));
  const attaching = f.store.attachTerminal(f.tab.id, f.session, () => {});
  await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce());
  try { expect(() => f.store.observeTerminalAttachments()).toThrow("preparing"); }
  finally { finish(); (await attaching).dispose(); }
});

it("retains unknown original setup failure without treating it as an empty observation", async () => {
  const f = await fixture();
  const failure = new Error("original attachment outcome unknown");
  f.attach.mockRejectedValue(failure);
  await expect(f.store.attachTerminal(f.tab.id, f.session, () => {})).rejects.toBe(failure);
  expect(() => f.store.observeTerminalAttachments()).toThrow(failure);
});

it("retains both replacement and original cleanup errors after a pending attachment", async () => {
  const f = await fixture();
  let finish!: () => void;
  f.attach.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ screen: { data: "", cols: 80, rows: 24 }, dispose: f.dispose });
  }));
  const cleanup = new Error("original late cleanup unknown");
  f.dispose.mockImplementation(() => { throw cleanup; });
  const attaching = f.store.attachTerminal(f.tab.id, f.session, () => {});
  const rejected = expect(attaching).rejects.toMatchObject({ errors: [expect.any(Error), cleanup] });
  await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce());
  await f.store.restartTab(f.tab.id);
  finish();
  await rejected;
  expect(() => f.store.observeTerminalAttachments()).toThrow("original cleanup failed");
  expect(f.dispose).toHaveBeenCalledOnce();
});

it("observes the original output listener for sessions without screen attachment", async () => {
  const f = await fixture();
  delete f.session.attachTerminal;
  const dispose = f.store.subscribeTerminalOutput(f.tab.id, f.session, () => {});
  expect(f.store.observeTerminalAttachments().attachments).toHaveLength(1);
  expect(f.attach).not.toHaveBeenCalled();
  dispose?.(); dispose?.();
  expect(f.outputDisposers.at(-1)).toHaveBeenCalledOnce();
  expect(f.store.observeTerminalAttachments().attachments).toEqual([]);
});

it("keeps a proven disposed late attachment separate from unknown cleanup", async () => {
  const f = await fixture();
  let finish!: () => void;
  f.attach.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ screen: { data: "", cols: 80, rows: 24 }, dispose: f.dispose });
  }));
  const attaching = f.store.attachTerminal(f.tab.id, f.session, () => {});
  const rejected = expect(attaching).rejects.toThrow("original session");
  await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce());
  await f.store.restartTab(f.tab.id);
  finish(); await rejected;
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(f.store.observeTerminalAttachments().attachments).toEqual([]);
});

it("preserves the original receiver when disposing a returned screen attachment", async () => {
  const f = await fixture();
  const attachment = {
    screen: { data: "", cols: 80, rows: 24 }, closed: false,
    dispose: vi.fn(function (this: { closed: boolean }) { this.closed = true; }),
  };
  f.attach.mockResolvedValue(attachment);
  const attached = await f.store.attachTerminal(f.tab.id, f.session, () => {});
  attached.dispose();
  expect(attachment.closed).toBe(true);
  expect(attachment.dispose).toHaveBeenCalledOnce();
  expect(f.store.observeTerminalAttachments().attachments).toEqual([]);
});


function terminalAttachment(): TerminalBrokerAttachment {
  return { brokerInstanceId: "broker", sessionId: "tab", allocationId: "allocation", attachmentId: "connection",
    revision: 2, clientId: "client", requestId: "request", nonce: "nonce",
    execution: { executionId: "execution", directory: "/owned/execution", bootId: "boot", pidNamespace: "namespace" } };
}

it("retains the original acknowledged broker tuple in session and local attachment observations", async () => {
  const original = terminalAttachment();
  const f = await fixture(original);
  const attached = await f.store.attachTerminal(f.tab.id, f.session, () => {});
  const observed = f.store.observeTerminalAttachments();
  expect(observed.sessions[0]!.terminal).toEqual({ ...original, sessionId: f.tab.id });
  expect(observed.attachments[0]!.terminal).toEqual({ ...original, sessionId: f.tab.id });
  observed.sessions[0]!.terminal!.nonce = "caller-copy";
  expect(f.store.observeTerminalAttachments().sessions[0]!.terminal).toEqual({ ...original, sessionId: f.tab.id });
  attached.dispose();
});

it.each(["nonce", "clientId", "allocationId", "requestId"] as const)("keeps original %s drift sticky instead of accepting a same-count replacement", async key => {
  const original = terminalAttachment();
  const f = await fixture(original);
  f.changeTerminal({ ...original, [key]: "replacement" });
  expect(() => f.store.observeTerminalAttachments()).toThrow(/changed/);
  f.changeTerminal(original);
  expect(() => f.store.observeTerminalAttachments()).toThrow(/changed/);
  expect(f.attach).not.toHaveBeenCalled();
});

it("joins preparation with the original broker tuple and disposes a late drifting attachment", async () => {
  const original = terminalAttachment();
  const f = await fixture(original);
  let finish!: () => void;
  f.attach.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ screen: { data: "", cols: 80, rows: 24 }, dispose: f.dispose }); }));
  const attaching = f.store.attachTerminal(f.tab.id, f.session, () => {});
  const rejected = expect(attaching).rejects.toThrow(/changed/);
  await vi.waitFor(() => expect(f.attach).toHaveBeenCalledOnce());
  f.changeTerminal({ ...original, nonce: "replacement" });
  finish(); await rejected;
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(() => f.store.observeTerminalAttachments()).toThrow(/changed/);
});
