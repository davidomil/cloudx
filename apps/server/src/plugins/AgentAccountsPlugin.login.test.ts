import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, type CreatePluginSessionInput } from "@cloudx/plugin-api";
import { AGENT_ACCOUNT_HOOKS } from "@cloudx/shared";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";
import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { runAgentCli } from "../agents/agentCli.js";
import type { TerminalExit } from "../terminal/TerminalSupervisor.js";
import { AgentAccountsPlugin } from "./AgentAccountsPlugin.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { SessionStateStore } from "../workspace/SessionStateStore.js";
import { PathPolicy } from "../pathPolicy.js";
import { TabContextService } from "../context/TabContextService.js";
import { pinClaudeExecutable } from "../agents/claude/ClaudeManagedExecutable.js";
import { verifyClaudeAccountPolicyVersion } from "../agents/claude/ClaudeNativeSettings.js";
import { createConversationContextFixture } from "../appServer/ConversationContextTestFixture.js";

vi.mock("../agents/claude/ClaudeManagedExecutable.js", () => ({ pinClaudeExecutable: vi.fn(async () => {}) }));
vi.mock("../agents/claude/ClaudeNativeSettings.js", async original => ({
  ...await original<typeof import("../agents/claude/ClaudeNativeSettings.js")>(),
  verifyClaudeAccountPolicyVersion: vi.fn(async () => {}),
}));
vi.mock("../agents/claude/ClaudeAccountPreflight.js", () => ({ assertClaudeAccountCompatibility: vi.fn(async () => {}) }));

vi.mock("../agents/agentCli.js", async original => ({
  ...await original<typeof import("../agents/agentCli.js")>(),
  runAgentCli: vi.fn(async () => ({ code: 0, stdout: "Logged in", stderr: "" })),
}));
afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runAgentCli).mockReset().mockResolvedValue({ code: 0, stdout: "Logged in", stderr: "" });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(providerId: "codex" | "claude" = "codex", kind: "subscription" | "api-key" = "subscription") {
  const fixtures = process.env.CLOUDX_ACCOUNT_CHECKPOINT_FIXTURES;
  if (!fixtures || !path.isAbsolute(fixtures)) throw Error("Owned C1c fixtures required.");
  const root = await fs.mkdtemp(path.join(fixtures, "login-"));
  const account = {
    id: "selected", providerId, label: "Explicit account",
    kind, isDefault: true, createdAt: "synthetic",
  };
  const file = path.join(root, "agent-accounts.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, accounts: [account], importedProviders: [] }));
  const accounts = new AgentAccountStore(root, { HOME: root, SHELL: "/bin/sh", CLOUDX_ASSISTANT_BIN: "/synthetic/codex" });
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const installation = new InstallationOwner({ journal, store: new ArtifactStore({ root: path.join(root, "artifacts") }) });
  accounts.bindInstallationOwner(installation);
  const exits = new Set<(event: TerminalExit) => void>();
  const terminal = {
    onData: vi.fn(() => () => {}),
    onExit: vi.fn((listener: (event: TerminalExit) => void) => { exits.add(listener); return () => { exits.delete(listener); }; }),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
    terminate: vi.fn(async () => {}), detach: vi.fn(),
  };
  const factory = { spawn: vi.fn(async () => terminal), attach: vi.fn(async () => terminal) };
  const plugin = new AgentAccountsPlugin(accounts, factory);
  const input: CreatePluginSessionInput = {
    tab: { id: "original-login-tab", pluginId: plugin.id, title: "Login", status: "running", cwd: root, contextPath: path.join(root, "context"), createdAt: "synthetic", updatedAt: "synthetic", indicator: { color: "green", label: "Running", updatedAt: "synthetic" } },
    cwd: root, controls: { setTabIndicator() {}, closeTab() {} }, initialInput: { accountId: account.id },
  };
  return { root, file, account, accounts, journal, installation, terminal, factory, plugin, input, exit: () => { for (const listener of [...exits]) listener({ exitCode: 0 }); } };
}

it("describes the exact account without preparation, invalidation, import or native calls", async () => {
  const f = await fixture();
  const original = await fs.readFile(f.file, "utf8");
  const invalidated = vi.spyOn(f.accounts, "invalidateConversationContext");
  const hook = f.plugin.hooks.find(hook => hook.id === AGENT_ACCOUNT_HOOKS.login)!;
  expect(await hook.execute({ accountId: f.account.id }, { caller: { kind: "ui" } })).toMatchObject({ tab: { initialInput: { accountId: f.account.id } } });
  expect(invalidated).not.toHaveBeenCalled();
  expect(runAgentCli).not.toHaveBeenCalled();
  expect(f.factory.spawn).not.toHaveBeenCalled();
  expect(await fs.readFile(f.file, "utf8")).toBe(original);
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it("describes Claude without pinning an executable, inspecting native policy or preparing files", async () => {
  const f = await fixture("claude");
  const hook = f.plugin.hooks.find(hook => hook.id === AGENT_ACCOUNT_HOOKS.login)!;
  const before = await fs.readFile(f.file, "utf8");
  await hook.execute({ accountId: f.account.id }, { caller: { kind: "ui" } });
  expect(pinClaudeExecutable).not.toHaveBeenCalled();
  expect(verifyClaudeAccountPolicyVersion).not.toHaveBeenCalled();
  expect(runAgentCli).not.toHaveBeenCalled();
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([undefined, "", "missing", "../selected", { toString: () => "selected" }])("refuses a non-explicit or absent description account: %s", async accountId => {
  const f = await fixture();
  const hook = f.plugin.hooks.find(hook => hook.id === AGENT_ACCOUNT_HOOKS.login)!;
  await expect(hook.execute({ accountId }, { caller: { kind: "ui" } })).rejects.toThrow();
  expect(runAgentCli).not.toHaveBeenCalled();
  expect(f.factory.spawn).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses API-key login description without effects", async () => {
  const f = await fixture("codex", "api-key");
  const hook = f.plugin.hooks.find(hook => hook.id === AGENT_ACCOUNT_HOOKS.login)!;
  await expect(hook.execute({ accountId: f.account.id }, { caller: { kind: "ui" } })).rejects.toThrow("API key accounts");
  expect(runAgentCli).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it("allocates once before preparation and journals refusal before dispatch without holding the account serializer", async () => {
  const f = await fixture();
  const invalidated = vi.spyOn(f.accounts, "invalidateConversationContext");
  const spawnEntered = deferred(), releaseSpawn = deferred();
  f.factory.spawn.mockImplementationOnce(async () => {
    expect(invalidated).toHaveBeenCalledOnce();
    expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
    expect(await fs.stat(f.accounts.home(f.account))).toMatchObject({});
    await f.accounts.setDefault(f.account.id);
    spawnEntered.resolve(); await releaseSpawn.promise; return f.terminal;
  });
  const opening = f.plugin.createSession(f.input);
  await spawnEntered.promise;
  await expect(f.plugin.createSession(f.input)).rejects.toThrow(/original.*login.*allocation/i);
  releaseSpawn.resolve();
  const session = await opening;
  expect(f.factory.spawn).toHaveBeenCalledOnce();
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  await session.terminate!();
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it("refuses login before admission when the account checkpoint is already closed", async () => {
  const f = await fixture();
  await f.accounts.closeAccountPersistence();
  await expect(f.plugin.createSession(f.input)).rejects.toThrow("admission is closed");
  expect(f.factory.spawn).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it("cancels before preparation without creating a credential directory or terminal", async () => {
  const f = await fixture(), cancel = new AbortController(), reason = new Error("cancel before preparation");
  cancel.abort(reason);
  await expect(f.plugin.createSession({ ...f.input, signal: cancel.signal })).rejects.toBe(reason);
  expect(f.factory.spawn).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps accepted preparation joined when cancellation arrives during original filesystem work", async () => {
  const f = await fixture(), cancel = new AbortController();
  const entered = deferred(), release = deferred(), original = fs.mkdir;
  vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
    if (args[0] === f.accounts.home(f.account)) { entered.resolve(); await release.promise; }
    return original(...args);
  });
  const opening = f.plugin.createSession({ ...f.input, signal: cancel.signal });
  const result = opening.catch(error => error);
  await entered.promise;
  cancel.abort(new Error("cancel during preparation"));
  const checkpoint = f.accounts.closeAccountPersistence().catch(error => error);
  let settled = false; void checkpoint.then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); expect(settled).toBe(false);
  release.resolve();
  const failure = await result;
  expect(failure).toBeInstanceOf(PluginSessionOwnershipError);
  expect(failure.cause).toBe(cancel.signal.reason);
  expect(await checkpoint).toBe(failure);
  expect(f.factory.spawn).not.toHaveBeenCalled();
});

it("cancels a pending native-policy preparation before dispatch and preserves its journal fence", async () => {
  const f = await fixture("claude"), cancel = new AbortController(), entered = deferred(), release = deferred();
  vi.mocked(verifyClaudeAccountPolicyVersion).mockImplementationOnce(async (_command, _env, _run, signal) => {
    expect(signal).toBe(cancel.signal); entered.resolve(); await release.promise;
  });
  const opening = f.plugin.createSession({ ...f.input, signal: cancel.signal }).catch(error => error);
  await entered.promise; cancel.abort(new Error("cancel native-policy preparation")); release.resolve();
  expect((await opening).cause).toBe(cancel.signal.reason);
  expect(f.factory.spawn).not.toHaveBeenCalled();
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
});

it("binds and joins a terminal returned after cancellation during spawn", async () => {
  const f = await fixture(), cancel = new AbortController(), entered = deferred(), release = deferred(), cleanup = deferred();
  f.factory.spawn.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.terminal; });
  f.terminal.terminate.mockImplementationOnce(() => cleanup.promise);
  const opening = f.plugin.createSession({ ...f.input, signal: cancel.signal }).catch(error => error);
  await entered.promise; cancel.abort(new Error("cancel before terminal binding")); release.resolve();
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  let done = false; void opening.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); expect(done).toBe(false);
  cleanup.resolve();
  expect((await opening).cause).toBe(cancel.signal.reason);
  expect(runAgentCli).not.toHaveBeenCalled();
});

it("joins cancellation after binding and retains both cancellation and cleanup errors", async () => {
  const f = await fixture(), cancel = new AbortController(), cleanup = deferred(), cleanupError = new Error("original terminal cleanup rejected");
  f.terminal.terminate.mockImplementationOnce(async () => { await cleanup.promise; throw cleanupError; });
  const session = await f.plugin.createSession({ ...f.input, signal: cancel.signal });
  const reason = new Error("cancel after binding"); cancel.abort(reason);
  const completion = session.terminate!().catch(error => error);
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  cleanup.resolve();
  const failure = await completion;
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(failure.launchError).toBe(reason); expect(failure.cleanupErrors).toContain(cleanupError);
  await expect(session.terminate!()).rejects.toBe(failure);
  expect(session.snapshot()).toMatchObject({ status: "failed" });
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  expect(runAgentCli).not.toHaveBeenCalled();
});

it("retains launch refusal without verifying or clearing the durable credential fence", async () => {
  const f = await fixture(), refusal = new Error("controlled spawn refusal");
  f.factory.spawn.mockRejectedValueOnce(refusal);
  const failure = await f.plugin.createSession(f.input).catch(error => error);
  expect(failure).toBeInstanceOf(PluginSessionOwnershipError); expect(failure.cause).toBe(refusal);
  expect(runAgentCli).not.toHaveBeenCalled();
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(failure);
});

it("refuses a terminal already bound to another original account allocation without terminating it", async () => {
  const f = await fixture();
  await fs.writeFile(f.file, JSON.stringify({ version: 1, accounts: [f.account, { ...f.account, id: "other" }], importedProviders: [] }));
  const original = await f.plugin.createSession(f.input);
  await expect(f.plugin.createSession({ ...f.input, tab: { ...f.input.tab, id: "foreign-tab" }, initialInput: { accountId: "other" } })).rejects.toThrow(/another allocation/);
  expect(f.terminal.terminate).not.toHaveBeenCalled();
  await original.terminate!();
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it("joins constructor failure cleanup before reporting the retained original preparation", async () => {
  const f = await fixture(), failure = new Error("terminal observation failed"), cleanup = deferred();
  f.terminal.onData.mockImplementationOnce(() => { throw failure; });
  f.terminal.terminate.mockImplementationOnce(() => cleanup.promise);
  const opening = f.plugin.createSession(f.input).catch(error => error);
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  let done = false; void opening.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); expect(done).toBe(false);
  cleanup.resolve(); expect((await opening).cause).toBe(failure);
});

it("joins exit cleanup and verification and reports rejection through the original session", async () => {
  const f = await fixture(), verification = deferred(), failure = new Error("controlled status verification failure");
  vi.mocked(runAgentCli).mockImplementationOnce(async () => { await verification.promise; throw failure; });
  const session = await f.plugin.createSession(f.input), statuses: string[] = [];
  session.onStatusChange!((status) => { statuses.push(status); });
  f.exit();
  await vi.waitFor(() => expect(runAgentCli).toHaveBeenCalledOnce());
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
  expect(session.snapshot()).toMatchObject({ status: "running" });
  const checkpoint = f.accounts.closeAccountPersistence().catch(error => error);
  let done = false; void checkpoint.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); expect(done).toBe(false);
  verification.resolve();
  await expect(session.terminate!()).rejects.toBe(failure);
  expect(await checkpoint).toBe(failure);
  expect(statuses.at(-1)).toBe("failed"); expect(session.snapshot().statusMessage).toContain(failure.message);
  await expect(session.terminate!()).rejects.toBe(failure);
  expect(runAgentCli).toHaveBeenCalledOnce();
});

it("never turns successful status or cleanup into credential continuity or replay authority", async () => {
  const f = await fixture();
  const session = await f.plugin.createSession(f.input); f.exit(); await session.terminate!();
  expect(await f.accounts.get(f.account.id)).toMatchObject({ loggedIn: true });
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
  await expect(f.accounts.closeAccountPersistence()).rejects.toThrow(/credential.*unresolved/);
  const reconstructed = new AgentAccountsPlugin(new AgentAccountStore(f.root, { HOME: f.root }), f.factory);
  await expect(reconstructed.restoreSession(f.input)).rejects.toThrow(/original.*login.*allocation/i);
  await expect(new AgentAccountsPlugin(f.accounts, f.factory).restoreSession(f.input)).rejects.toThrow(/original.*login.*allocation/i);
  await expect(f.plugin.restoreSession({ ...f.input, tab: { ...f.input.tab, id: "foreign" } })).rejects.toThrow(/original.*login.*allocation/i);
  expect(f.factory.attach).not.toHaveBeenCalled(); expect(f.factory.spawn).toHaveBeenCalledOnce();
});

it("refuses a reconstructed login writer before preparation when the original journal fence remains unresolved", async () => {
  const f = await fixture(), original = await f.plugin.createSession(f.input);
  await original.terminate!();
  const accounts = new AgentAccountStore(f.root, { HOME: f.root, SHELL: "/bin/sh", CLOUDX_ASSISTANT_BIN: "/synthetic/codex" });
  accounts.bindInstallationOwner(new InstallationOwner({ journal: f.journal, store: new ArtifactStore({ root: path.join(f.root, "artifacts") }) }));
  const plugin = new AgentAccountsPlugin(accounts, f.factory), before = await fs.readFile(f.file, "utf8");
  const result = await plugin.createSession({ ...f.input, tab: { ...f.input.tab, id: "unproven-successor" } }).catch(error => error);
  expect(result.cause.message).toMatch(/original login credential writer remains unresolved/);
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  expect(f.factory.spawn).toHaveBeenCalledOnce(); expect(f.factory.attach).not.toHaveBeenCalled();
});

it.each(["mutating", "mutated"])("preserves the original %s purpose journal record while adding the credential fence", async status => {
  const f = await fixture();
  const previous = { kind: "conversation-context-authority", status, mutation: { status: status === "mutating" ? "pending" : "persisted", id: "original-purpose-mutation" } };
  await f.journal.withTransaction(state => { state.handoffs["account-authority:selected"] = previous; });
  const session = await f.plugin.createSession(f.input); await session.terminate!();
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toEqual({ ...previous, credentialWriter: "unresolved-login" });
});

async function sessionStoreFixture(saved: boolean, controlledContext = false) {
  const f = await fixture(), plugins = new PluginRegistry(); plugins.register(f.plugin);
  const contexts = new TabContextService(path.join(f.root, "contexts"));
  if (controlledContext) {
    vi.spyOn(contexts, "create").mockImplementation(async tab => {
      const file = path.join(f.root, `context-${tab.id}.md`);
      await fs.writeFile(file, "Controlled tab-context boundary");
      return file;
    });
    vi.spyOn(contexts, "record").mockResolvedValue(undefined);
    vi.spyOn(contexts, "delete").mockImplementation(async tab => { if (tab.contextPath) await fs.rm(tab.contextPath, { force: true }); });
  }
  const store = new SessionStore(plugins, new PathPolicy([f.root]), contexts, undefined, undefined, undefined, undefined, saved ? new SessionStateStore(f.root) : undefined);
  const tab = await store.createTab({ pluginId: f.plugin.id, cwd: f.root, initialInput: { accountId: f.account.id } });
  const session = await f.plugin.restoreSession({ ...f.input, tab });
  return { ...f, store, tab, session };
}

it("keeps the actual SessionStore tab when joined verification rejects close", async () => {
  const f = await sessionStoreFixture(false), failure = new Error("status rejected on close");
  vi.mocked(runAgentCli).mockRejectedValueOnce(failure);
  await expect(f.store.closeTab(f.tab.id)).rejects.toBe(failure);
  expect(f.store.getTab(f.tab.id)).toMatchObject({ status: "failed" });
  expect(await f.store.recoverTab(f.tab.id, { action: "reconnect" })).toMatchObject({ status: "failed" });
  expect(await f.plugin.restoreSession({ ...f.input, tab: f.tab })).toBe(f.session);
  await expect(f.store.dispose()).rejects.toThrow("failed to stop");
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it("recovers the same original pending exit without detaching, replaying or losing verification errors", async () => {
  const f = await sessionStoreFixture(false), verification = deferred(), entered = deferred(), failure = new Error("status failed after reconnect");
  vi.mocked(runAgentCli).mockImplementationOnce(async () => { entered.resolve(); await verification.promise; throw failure; });
  f.exit(); await entered.promise;
  await f.store.recoverTab(f.tab.id, { action: "reconnect" });
  expect(f.factory.attach).not.toHaveBeenCalled(); expect(f.factory.spawn).toHaveBeenCalledOnce();
  verification.resolve(); await expect(f.session.terminate!()).rejects.toBe(failure);
  expect(f.store.getTab(f.tab.id)).toMatchObject({ status: "failed", statusMessage: expect.stringContaining(failure.message) });
  await expect(f.store.dispose()).rejects.toThrow("failed to stop");
});

it("awaits original login cleanup on saved-session shutdown", async () => {
  const f = await sessionStoreFixture(true), cleanup = deferred();
  f.terminal.terminate.mockImplementationOnce(() => cleanup.promise);
  const disposal = f.store.dispose(); let done = false; void disposal.then(() => { done = true; });
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  expect(done).toBe(false); expect(f.terminal.detach).not.toHaveBeenCalled();
  cleanup.resolve(); await disposal;
  expect(f.store.listTabs()).toEqual([]);
});

it("retains the original failed login in SessionStore during saved-session shutdown", async () => {
  const f = await sessionStoreFixture(true), failure = new Error("owned cleanup remains unresolved");
  f.terminal.terminate.mockRejectedValueOnce(failure);
  await expect(f.store.dispose()).rejects.toThrow("failed to stop");
  expect(f.store.getTab(f.tab.id)).toBeDefined();
  expect(await f.plugin.restoreSession({ ...f.input, tab: f.tab })).toBe(f.session);
  await expect(f.session.terminate!()).rejects.toBe(failure);
  expect(f.terminal.terminate).toHaveBeenCalledOnce(); expect(f.terminal.detach).not.toHaveBeenCalled();
});

it.each([false, true])("propagates original SessionStore cancellation and preserves pending login ownership on shutdown, saved=%s", async saved => {
  const f = await fixture(), plugins = new PluginRegistry(), entered = deferred(), release = deferred(), original = fs.mkdir;
  plugins.register(f.plugin);
  let originalTabId!: string;
  const createSession = f.plugin.createSession.bind(f.plugin);
  vi.spyOn(f.plugin, "createSession").mockImplementation(input => { originalTabId = input.tab.id; return createSession(input); });
  const store = new SessionStore(plugins, new PathPolicy([f.root]), new TabContextService(path.join(f.root, "contexts")), undefined, undefined, undefined, undefined, saved ? new SessionStateStore(f.root) : undefined);
  vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
    if (args[0] === f.accounts.home(f.account)) { entered.resolve(); await release.promise; }
    return original(...args);
  });
  const opening = store.createTab({ pluginId: f.plugin.id, cwd: f.root, initialInput: { accountId: f.account.id } }).catch(error => error);
  await entered.promise; const disposal = store.dispose().catch(error => error); release.resolve();
  expect((await opening).cause).toMatchObject({ message: "Session store is disposed." });
  expect(await disposal).toBeInstanceOf(AggregateError);
  expect(store.getTab(originalTabId)).toMatchObject({ status: "failed" });
  expect(f.factory.spawn).not.toHaveBeenCalled();
});

it("retains cancellation and a distinct verification rejection during the accepted status check", async () => {
  const f = await fixture(), cancel = new AbortController(), entered = deferred(), release = deferred(), failure = new Error("late verification failure");
  vi.mocked(runAgentCli).mockImplementationOnce(async () => { entered.resolve(); await release.promise; throw failure; });
  const session = await f.plugin.createSession({ ...f.input, signal: cancel.signal });
  f.exit(); await entered.promise; cancel.abort(new Error("cancel during status check")); release.resolve();
  const result = await session.terminate!().catch(error => error);
  expect(result).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(result.launchError).toBe(cancel.signal.reason); expect(result.cleanupErrors).toContain(failure);
  expect(session.snapshot().status).toBe("failed");
});

it("refuses checkpoint continuity without an installation owner and keeps the original allocation", async () => {
  const f = await fixture();
  const accounts = new AgentAccountStore(f.root, { HOME: f.root, SHELL: "/bin/sh", CLOUDX_ASSISTANT_BIN: "/synthetic/codex" });
  const plugin = new AgentAccountsPlugin(accounts, f.factory), session = await plugin.createSession(f.input);
  await session.terminate!();
  await expect(accounts.closeAccountPersistence()).rejects.toThrow(/credential.*unresolved/);
  expect(await plugin.restoreSession(f.input)).toBe(session);
});

it("does not start preparation after original journal refusal and retains the account allocation", async () => {
  const f = await fixture(), failure = new Error("controlled original journal refusal");
  vi.spyOn(f.journal, "withTransaction").mockRejectedValueOnce(failure);
  const result = await f.plugin.createSession(f.input).catch(error => error);
  expect(result.cause).toBe(failure); expect(f.factory.spawn).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(f.account))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(result);
});

it("does not let account removal erase an unresolved original login allocation", async () => {
  const f = await fixture(), session = await f.plugin.createSession(f.input);
  await expect(f.accounts.delete(f.account.id)).rejects.toThrow(/original login allocation/);
  expect(await f.accounts.loginAccount(f.account.id)).toMatchObject({ id: f.account.id });
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  await session.terminate!();
});

it("routes stop actions through the original joined login cleanup and refuses later input", async () => {
  const f = await fixture(), cleanup = deferred();
  f.terminal.terminate.mockImplementationOnce(() => cleanup.promise);
  const session = await f.plugin.createSession(f.input);
  const stopping = session.handleAction("stop", {});
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  expect(() => session.write!("credential writer input")).toThrow(/no longer accepts/);
  expect(f.terminal.kill).not.toHaveBeenCalled();
  cleanup.resolve(); expect(await stopping).toEqual({ stopped: true });
  await session.terminate!(); expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it("joins the original invalidated context child even when login cancellation arrives before preparation", async () => {
  const f = await createConversationContextFixture(), terminal = await fixture(), entered = deferred(), release = deferred(), cancel = new AbortController();
  const child = f.withGrant(async owner => { entered.resolve(); await release.promise; owner.signal.throwIfAborted(); }).catch(error => error);
  await entered.promise;
  const plugin = new AgentAccountsPlugin(f.accounts, terminal.factory);
  const opening = plugin.createSession({ ...terminal.input, signal: cancel.signal, initialInput: { accountId: f.accountId } }).catch(error => error);
  cancel.abort(new Error("cancel while joining original context"));
  let done = false; void opening.then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 20)); expect(done).toBe(false);
  release.resolve(); await child;
  expect((await opening).cause).toBe(cancel.signal.reason);
  expect(terminal.factory.spawn).not.toHaveBeenCalled();
  await f.sessions.dispose();
});

it.each(["close", "discard"])("refuses %s during accepted login preparation without orphaning the original tab or deleting its context", async action => {
  const f = await fixture(), plugins = new PluginRegistry(), entered = deferred(), release = deferred();
  plugins.register(f.plugin);
  const contexts = new TabContextService(path.join(f.root, "contexts"));
  const deleted = vi.spyOn(contexts, "delete");
  const store = new SessionStore(plugins, new PathPolicy([f.root]), contexts);
  let originalTabId!: string;
  const preparing = store.prepareTab({ pluginId: f.plugin.id, cwd: f.root, initialInput: { accountId: f.account.id } }, undefined, { prepareLaunch: async id => { originalTabId = id; entered.resolve(); await release.promise; } });
  await entered.promise;
  await expect(action === "close" ? store.closeTab(originalTabId) : store.discardPreparedTab(originalTabId)).rejects.toThrow(/original login preparation is still admitted/i);
  expect(store.getTab(originalTabId)).toBeDefined(); expect(deleted).not.toHaveBeenCalled();
  release.resolve(); const tab = await preparing;
  expect(f.factory.spawn).toHaveBeenCalledOnce();
  await store.closeTab(tab.id); await store.dispose();
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it("reconnects an exact original login without duplicating terminal observation", async () => {
  const f = await sessionStoreFixture(false);
  const stopped = vi.fn();
  f.session.onStatusChange!((status) => { if (status === "stopped") stopped(); });
  const unsubscribe = vi.fn();
  f.terminal.onData.mockImplementation(() => unsubscribe);
  await f.store.recoverTab(f.tab.id, { action: "reconnect" });
  await f.store.recoverTab(f.tab.id, { action: "reconnect" });
  expect(unsubscribe).toHaveBeenCalledOnce();
  await f.store.closeTab(f.tab.id); await f.store.dispose();
  expect(stopped).toHaveBeenCalledOnce();
});

it("refuses restore without its original allocation instead of attaching an unowned credential writer", async () => {
  const f = await fixture();
  await expect(f.plugin.restoreSession(f.input)).rejects.toThrow(/original.*login.*allocation/i);
  expect(f.factory.attach).not.toHaveBeenCalled();
  expect(f.factory.spawn).not.toHaveBeenCalled();
});

it("joins the original login lifetime before refusing the unresolved native credential checkpoint", async () => {
  const f = await fixture();
  const session = await f.plugin.createSession(f.input);
  const checkpoint = f.accounts.closeAccountPersistence();
  const observed = checkpoint.then(() => "checkpoint", error => error);
  let completed = false;
  void observed.then(() => { completed = true; });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(completed).toBe(false);
  await session.terminate!();
  expect(await observed).toMatchObject({ message: expect.stringMatching(/original.*login|credential.*unresolved/i) });
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
});

it.each([false, true])("C1C-F1 refuses original input immediately after abort and through pending cleanup, rejected=%s", async rejected => {
  const f = await fixture(), cancel = new AbortController(), cleanup = deferred();
  const reason = new Error("original login canceled"), cleanupError = new Error("original cleanup rejected");
  f.terminal.terminate.mockImplementationOnce(async () => { await cleanup.promise; if (rejected) throw cleanupError; });
  const session = await f.plugin.createSession({ ...f.input, signal: cancel.signal });
  cancel.abort(reason);
  const refused: unknown[] = [];
  const write = () => { try { session.write!("must not reach original credential writer"); } catch (error) { refused.push(error); } };
  write();
  await vi.waitFor(() => expect(f.terminal.terminate).toHaveBeenCalledOnce());
  write();
  cleanup.resolve();
  const completion = await session.terminate!().catch(error => error);
  if (rejected) {
    expect(completion).toBeInstanceOf(PluginSessionLaunchCleanupError);
    expect(completion.launchError).toBe(reason); expect(completion.cleanupErrors).toContain(cleanupError);
  } else expect(completion).toBe(reason);
  write();
  expect(refused).toHaveLength(3);
  for (const error of refused) expect(error).toBeInstanceOf(PluginSessionOwnershipError);
  expect(f.terminal.write).not.toHaveBeenCalled();
  await expect(session.terminate!()).rejects.toBe(completion);
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
});

it.each(["restartTab", "restartTabs"] as const)("C1C-F2 retains original failed cleanup and listeners through %s and saved shutdown", async api => {
  const f = await sessionStoreFixture(true, true), failure = new Error("original restart cleanup rejected");
  const statuses: string[] = [];
  f.session.onStatusChange!((status) => { statuses.push(status); });
  f.terminal.terminate.mockRejectedValueOnce(failure);
  await expect(api === "restartTab" ? f.store.restartTab(f.tab.id) : f.store.restartTabs(tab => tab.id === f.tab.id)).rejects.toBe(failure);
  const disposal = await f.store.dispose().catch(error => error);
  expect(disposal).toBeInstanceOf(AggregateError); expect(disposal.errors).toContain(failure);
  expect(f.store.getTab(f.tab.id)).toMatchObject({ status: "failed", statusMessage: expect.stringContaining(failure.message) });
  expect(statuses.at(-1)).toBe("failed");
  expect(await f.plugin.restoreSession({ ...f.input, tab: f.tab })).toBe(f.session);
  await expect(f.session.terminate!()).rejects.toBe(failure);
  expect(f.terminal.terminate).toHaveBeenCalledOnce();
  expect(f.factory.spawn).toHaveBeenCalledOnce(); expect(f.factory.attach).not.toHaveBeenCalled();
});

it("C1C-F2 keeps a joined original login instead of replaying it through general restart", async () => {
  const f = await sessionStoreFixture(true, true);
  await expect(f.store.restartTab(f.tab.id)).rejects.toThrow(/original login allocation.*restart/i);
  expect(await f.plugin.restoreSession({ ...f.input, tab: f.tab })).toBe(f.session);
  expect(f.store.getTab(f.tab.id)).toBeDefined();
  await f.store.dispose();
  expect(f.terminal.terminate).toHaveBeenCalledOnce(); expect(f.factory.spawn).toHaveBeenCalledOnce();
  expect((await f.journal.read()).handoffs["account-authority:selected"]).toMatchObject({ credentialWriter: "unresolved-login" });
});
