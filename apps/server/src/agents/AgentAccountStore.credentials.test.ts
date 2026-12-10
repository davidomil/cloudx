import fs from "node:fs/promises";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { PluginSessionLaunchCleanupError, PluginSessionOwnershipError, type CreatePluginSessionInput } from "@cloudx/plugin-api";
import { AGENT_ACCOUNT_HOOKS } from "@cloudx/shared";
import { ArtifactStore } from "../../../../scripts/release/artifact-store.mjs";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { InstallationOwner } from "../../../../scripts/release/release-owner.mjs";
import { createConversationContextFixture } from "../appServer/ConversationContextTestFixture.js";
import { AgentAccountsPlugin } from "../plugins/AgentAccountsPlugin.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { runAgentCli } from "./agentCli.js";
import { assertClaudeAccountCompatibility } from "./claude/ClaudeAccountPreflight.js";

vi.mock("./agentCli.js", async original => ({ ...await original<typeof import("./agentCli.js")>(), runAgentCli: vi.fn() }));
vi.mock("./claude/ClaudeManagedExecutable.js", () => ({ pinClaudeExecutable: vi.fn(async () => {}) }));
vi.mock("./claude/ClaudeNativeSettings.js", async original => ({ ...await original<typeof import("./claude/ClaudeNativeSettings.js")>(), verifyClaudeAccountPolicyVersion: vi.fn(async () => {}) }));
vi.mock("./claude/ClaudeAccountPreflight.js", () => ({ assertClaudeAccountCompatibility: vi.fn(async () => {}) }));
beforeEach(() => {
  vi.mocked(runAgentCli).mockReset().mockImplementation(async (_command, args, options) => ({
    code: 0, stderr: "", stdout: args.includes("--json") ? JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", configDirectory: options?.cwd, apiKeySource: "ANTHROPIC_API_KEY" }) : "Logged in",
  }));
  vi.mocked(assertClaudeAccountCompatibility).mockReset().mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function contextFixture() {
  const readlink = nodeFs.readlinkSync;
  vi.spyOn(nodeFs, "readlinkSync").mockImplementation(((target: nodeFs.PathLike, ...args: unknown[]) => {
    if (target === "/proc/self/ns/pid") return "pid:[1234]";
    return Reflect.apply(readlink, nodeFs, [target, ...args]);
  }) as typeof readlink);
  const read = nodeFs.readFileSync;
  vi.spyOn(nodeFs, "readFileSync").mockImplementation(((target: nodeFs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (target === `/proc/${process.pid}/stat`) return `1 (controlled) ${Array(30).fill("0").join(" ")}`;
    if (target === "/proc/sys/kernel/random/boot_id") return "00000000-0000-4000-8000-000000000001";
    return Reflect.apply(read, nodeFs, [target, ...args]);
  }) as typeof read);
  return createConversationContextFixture();
}
const keyInput = { providerId: "codex" as const, label: "Explicit key", kind: "api-key" as const, apiKey: "owned-synthetic-key" };

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-credentials-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "agent-accounts.json");
  await fs.writeFile(file, JSON.stringify({ version: 1, accounts: [], importedProviders: ["codex", "claude"], credentialWriters: [] }));
  const accounts = new AgentAccountStore(root, { HOME: root, CLOUDX_ASSISTANT_BIN: "/synthetic/codex" });
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const installation = new InstallationOwner({ journal, store: new ArtifactStore({ root: path.join(root, "artifacts") }) });
  accounts.bindInstallationOwner(installation);
  const plugin = new AgentAccountsPlugin(accounts, { spawn: vi.fn() });
  const record = async (id: string) => (await new ReleaseJournal(journal.root).read()).handoffs[`account-authority:${id}`];
  return { root, file, accounts, installation, journal, plugin, record };
}

async function loginFixture(providerId: "codex" | "claude", signal?: AbortSignal) {
  const base = await fixture();
  const account = await base.accounts.create({ providerId, kind: "subscription", label: "Original login" });
  const terminal = {
    onData: vi.fn(() => () => {}), onExit: vi.fn(() => () => {}),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(), terminate: vi.fn(async () => {}),
  };
  const plugin = new AgentAccountsPlugin(base.accounts, { spawn: vi.fn(async () => terminal) });
  const input: CreatePluginSessionInput = {
    tab: { id: "original-login", pluginId: plugin.id, title: "Login", status: "running", cwd: base.root, contextPath: path.join(base.root, "context"), createdAt: "synthetic", updatedAt: "synthetic", indicator: { color: "green", label: "Running", updatedAt: "synthetic" } },
    cwd: base.root, controls: { setTabIndicator() {}, closeTab() {} }, initialInput: { accountId: account.id }, signal,
  };
  return { ...base, account, terminal, plugin, input };
}

it.each(["codex", "claude"] as const)("joins the original %s login status child close without claiming credential settlement", async providerId => {
  const f = await loginFixture(providerId);
  const cleanupEntered = deferred(), finishCleanup = deferred(), statusEntered = deferred(), finishStatus = deferred();
  f.terminal.terminate.mockImplementationOnce(async () => { cleanupEntered.resolve(); await finishCleanup.promise; });
  let dispatched: Parameters<typeof runAgentCli>[2];
  vi.mocked(runAgentCli).mockImplementationOnce(async (_command, _args, options) => {
    dispatched = options;
    statusEntered.resolve(); await finishStatus.promise;
    return { code: 0, stderr: "", stdout: providerId === "claude" ? JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", configDirectory: options?.cwd }) : "Logged in" };
  });
  const session = await f.plugin.createSession(f.input);
  const ending = session.terminate!();
  const closing = f.accounts.closeAccountPersistence().catch(error => error);
  let ended = false, closed = false;
  void ending.then(() => { ended = true; });
  void closing.then(() => { closed = true; });
  try {
    await cleanupEntered.promise;
    expect(runAgentCli).not.toHaveBeenCalled();
    expect(ended).toBe(false); expect(closed).toBe(false);
    finishCleanup.resolve(); await statusEntered.promise;
    expect(ended).toBe(false); expect(closed).toBe(false);
  } finally { finishCleanup.resolve(); finishStatus.resolve(); await ending; }
  expect(dispatched?.joinClose).toBe(true);
  expect(dispatched?.cwd).toBe(f.accounts.home(f.account));
  expect(dispatched?.env?.[providerId === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]).toBe(f.accounts.home(f.account));
  expect(await closing).toBeInstanceOf(PluginSessionOwnershipError);
  expect(await f.record(f.account.id)).toMatchObject({ credentialWriter: "unresolved-login" });
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  expect(f.terminal.terminate).toHaveBeenCalledOnce(); expect(runAgentCli).toHaveBeenCalledOnce();
});

it.each(["codex", "claude"] as const)("retains the original %s login allocation and status-child cleanup failure without replay", async providerId => {
  const f = await loginFixture(providerId);
  const primary = new Error("Original status command failed"), cleanup = new PluginSessionOwnershipError("Original status child close remains unconfirmed");
  const failure = new PluginSessionLaunchCleanupError(primary, cleanup, "Original status command and child cleanup failed.");
  let dispatched: Parameters<typeof runAgentCli>[2];
  vi.mocked(runAgentCli).mockImplementationOnce(async (_command, _args, options) => { dispatched = options; throw failure; });
  const session = await f.plugin.createSession(f.input);
  await expect(session.terminate!()).rejects.toBe(failure);
  await expect(session.terminate!()).rejects.toBe(failure);
  expect(dispatched?.joinClose).toBe(true);
  expect(failure.launchError).toBe(primary); expect(failure.cleanupError).toBe(cleanup);
  expect(await f.plugin.restoreSession(f.input)).toBe(session);
  expect(await f.record(f.account.id)).toMatchObject({ credentialWriter: "unresolved-login" });
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(failure);
  expect(f.terminal.terminate).toHaveBeenCalledOnce(); expect(runAgentCli).toHaveBeenCalledOnce();
});

it("C1d fences incomplete key creation before first purpose admission and retains its exact accepted writer", async () => {
  const f = await fixture();
  const entered = deferred(), finish = deferred();
  let id!: string;
  vi.mocked(runAgentCli).mockImplementationOnce(async (_command, _args, options) => {
    id = path.basename(options!.cwd!);
    entered.resolve(); await finish.promise;
    return { code: 0, stdout: "", stderr: "" };
  });
  const creation = f.accounts.create(keyInput);
  await entered.promise;
  try {
    expect(await f.record(id)).toMatchObject({ credentialWriter: "unresolved-api-key" });
    await expect(f.accounts.delete(id)).rejects.toBeInstanceOf(PluginSessionOwnershipError);
    expect((await f.accounts.get(id)).id).toBe(id);
    await expect(fs.stat(f.accounts.home(await f.accounts.get(id)))).resolves.toBeTruthy();
  } finally { finish.resolve(); await creation; }
  await expect(f.accounts.closeAccountPersistence()).rejects.toThrow(/credential|mutation|writer/i);
  expect(runAgentCli).toHaveBeenCalledTimes(2);
});

it.each(["codex", "claude"] as const)("C1d reserves %s key mutation before owned-home preparation", async providerId => {
  const f = await fixture();
  const mkdir = fs.mkdir;
  let checked = false;
  vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
    const target = String(args[0]);
    if (new RegExp(`/agent-accounts/${providerId}/${providerId}-[a-f0-9]+$`).test(target)) {
      checked = true;
      expect(await f.record(path.basename(target))).toMatchObject({ credentialWriter: "unresolved-api-key" });
      expect(await f.accounts.list()).toEqual([]);
    }
    return mkdir(...args);
  });
  await f.accounts.create({ ...keyInput, providerId });
  expect(checked).toBe(true);
});

it.each(["codex", "claude"] as const)("C1d honors %s pre-abort without account, home or credential effects", async providerId => {
  const f = await fixture();
  const controller = new AbortController(), reason = { cancelled: "before preparation" };
  controller.abort(reason);
  const mkdir = vi.spyOn(fs, "mkdir");
  await expect(f.accounts.create({ ...keyInput, providerId }, controller.signal)).rejects.toBe(reason);
  expect(mkdir).not.toHaveBeenCalled();
  expect(runAgentCli).not.toHaveBeenCalled();
  expect(assertClaudeAccountCompatibility).not.toHaveBeenCalled();
  expect(JSON.parse(await fs.readFile(f.file, "utf8")).accounts).toEqual([]);
});

it("C1d retains prepared home and exact cancellation before key dispatch without rollback deletion", async () => {
  const f = await fixture(), controller = new AbortController();
  const reason = new Error("Cancelled after owned-home preparation");
  const mkdir = fs.mkdir;
  let prepared!: string;
  vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
    const result = await mkdir(...args);
    if (String(args[0]).includes("/agent-accounts/codex/")) { prepared = String(args[0]); controller.abort(reason); }
    return result;
  });
  const remove = vi.spyOn(fs, "rm");
  await expect(f.accounts.create(keyInput, controller.signal)).rejects.toBe(reason);
  expect(runAgentCli).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  await expect(fs.stat(prepared)).resolves.toBeTruthy();
  expect(await f.record(path.basename(prepared))).toMatchObject({ credentialWriter: "unresolved-api-key" });
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(reason);
});

it("C1d joins canceled key dispatch and preserves original primary and cleanup errors without removing the account", async () => {
  const f = await fixture(), controller = new AbortController();
  const entered = deferred(), finish = deferred();
  const reason = new Error("Original key request cancelled"), cleanup = new Error("Original key child cleanup failed");
  const failure = new PluginSessionLaunchCleanupError(reason, cleanup, "Original key dispatch and cleanup failed.");
  let id!: string;
  let dispatched: Parameters<typeof runAgentCli>[2];
  vi.mocked(runAgentCli).mockImplementationOnce(async (_command, _args, options) => {
    dispatched = options;
    id = path.basename(options!.cwd!); entered.resolve(); await finish.promise; throw failure;
  });
  const creation = f.accounts.create(keyInput, controller.signal).catch(error => error);
  await entered.promise; controller.abort(reason);
  const closing = f.accounts.closeAccountPersistence().catch(error => error);
  let closed = false; void closing.then(() => { closed = true; });
  await Promise.resolve(); expect(closed).toBe(false);
  finish.resolve();
  expect(await creation).toBe(failure); expect(await closing).toBe(failure);
  expect(dispatched?.signal).toBe(controller.signal); expect(dispatched?.joinClose).toBe(true);
  expect(failure.launchError).toBe(reason); expect(failure.cleanupError).toBe(cleanup);
  expect(JSON.parse(await fs.readFile(f.file, "utf8")).accounts).toContainEqual(expect.objectContaining({ id }));
  await expect(fs.stat(path.join(f.root, "agent-accounts/codex", id))).resolves.toBeTruthy();
  expect(await f.record(id)).toMatchObject({ credentialWriter: "unresolved-api-key" });
  expect(runAgentCli).toHaveBeenCalledOnce();
});

it("C1d preserves an unknown key-write outcome instead of attempting destructive rollback", async () => {
  const f = await fixture(), failure = new PluginSessionOwnershipError("Original key child completion is unknown");
  let id!: string;
  vi.mocked(runAgentCli).mockImplementationOnce(async (_command, _args, options) => { id = path.basename(options!.cwd!); throw failure; });
  const remove = vi.spyOn(fs, "rm");
  await expect(f.accounts.create(keyInput)).rejects.toBe(failure);
  expect(remove).not.toHaveBeenCalled();
  expect((await f.accounts.get(id)).id).toBe(id);
  await expect(f.accounts.delete(id)).rejects.toBe(failure);
  await expect(fs.stat(path.join(f.root, "agent-accounts/codex", id))).resolves.toBeTruthy();
  expect(runAgentCli).toHaveBeenCalledOnce();
});

it("C1d retains Claude key publication and failed temporary-file cleanup as separate original errors", async () => {
  const f = await fixture(), primary = new Error("Original key publication failed"), cleanup = new Error("Original key temporary cleanup failed");
  const rename = fs.rename, rm = fs.rm;
  vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
    if (String(args[1]).endsWith("/.cloudx-api-key")) throw primary;
    return rename(...args);
  });
  const remove = vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
    if (String(args[0]).includes("/.cloudx-api-key.")) throw cleanup;
    return rm(...args);
  });
  const failure = await f.accounts.create({ ...keyInput, providerId: "claude" }).catch(error => error);
  expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
  expect(failure.launchError).toBe(primary); expect(failure.cleanupError).toBe(cleanup);
  const [account] = JSON.parse(await fs.readFile(f.file, "utf8")).accounts;
  await expect(fs.stat(f.accounts.home(account))).resolves.toBeTruthy();
  await expect(f.accounts.delete(account.id)).rejects.toBe(failure);
  expect(remove).toHaveBeenCalledOnce(); expect(runAgentCli).not.toHaveBeenCalled();
});

it("C1d refuses credential effects when its original installation owner is unavailable", async () => {
  const f = await fixture();
  const accounts = new AgentAccountStore(f.root, { HOME: f.root });
  const owned = await accounts.create({ providerId: "codex", kind: "subscription", label: "Owned" });
  const before = await fs.readFile(f.file, "utf8"), remove = vi.spyOn(fs, "rm");
  await expect(accounts.create(keyInput)).rejects.toThrow(/installation owner/i);
  await expect(accounts.delete(owned.id)).rejects.toThrow(/installation owner/i);
  expect(await fs.readFile(f.file, "utf8")).toBe(before); expect(remove).not.toHaveBeenCalled(); expect(runAgentCli).not.toHaveBeenCalled();
});

it("C1d rejects a missing deletion account before creating a durable mutation record", async () => {
  const f = await fixture(), before = await f.journal.read(), remove = vi.spyOn(fs, "rm");
  await expect(f.accounts.delete("missing-account")).rejects.toMatchObject({ statusCode: 404 });
  expect(await f.journal.read()).toEqual(before); expect(remove).not.toHaveBeenCalled();
});

function gates(accounts: AgentAccountStore) {
  return (accounts as unknown as { contextGates: Map<string, { reason?: unknown; failed?: { error: unknown } }> }).contextGates;
}

it("C1D-F2 retires absent-ID provisional gates without changing original global failure retention", async () => {
  const f = await fixture(), before = await f.journal.read();
  let first: unknown;
  for (let index = 0; index < 8; index++) {
    const error = await f.accounts.delete(`missing-${index}`).catch(error => error);
    first ??= error;
    expect(error).toMatchObject({ statusCode: 404 });
  }
  expect(gates(f.accounts).size).toBe(0); expect(await f.journal.read()).toEqual(before);
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(first);
});

it.each(["replacement", "prior", "unknown-read"])("C1D-F2 preserves the %s gate instead of retiring an unresolved allocation", async kind => {
  const f = await fixture(), reason = new Error("Original account state is unresolved");
  if (kind === "prior") f.accounts.invalidateConversationContext("missing", reason);
  const read = JsonStateFile.prototype.read;
  vi.spyOn(JsonStateFile.prototype, "read").mockImplementationOnce(async function(this: JsonStateFile) {
    if (kind === "replacement") f.accounts.invalidateConversationContext("missing", reason);
    if (kind === "unknown-read") throw reason;
    return read.call(this);
  });
  const failure = await f.accounts.delete("missing").catch(error => error);
  expect(gates(f.accounts).has("missing")).toBe(true);
  expect(gates(f.accounts).get("missing")?.failed?.error).toBe(failure);
  if (kind === "replacement") expect(gates(f.accounts).get("missing")?.reason).toBe(reason);
  if (kind === "unknown-read") expect(failure).toBe(reason);
});

async function fillAccounts(f: Awaited<ReturnType<typeof fixture>>, count: number) {
  const accounts = Array.from({ length: count }, (_, index) => ({ id: `codex-existing-${index}`, providerId: "codex", label: "Existing", kind: "subscription", isDefault: index === 0, createdAt: "synthetic" }));
  await fs.writeFile(f.file, JSON.stringify({ version: 1, accounts, importedProviders: ["codex", "claude"], credentialWriters: [] }));
}

it.each([undefined, 0, 63, 64])("keeps the fresh writer registry for the %s-account credential fixture", async count => {
  const setup = await fixture();
  if (count !== undefined) await fillAccounts(setup, count);
  const producerRoot = path.join(setup.root, "fresh-producer");
  const producer = new AgentAccountStore(producerRoot, { HOME: setup.root });
  await producer.create({ providerId: "codex", kind: "subscription", label: "Fresh producer" });
  const fresh = JSON.parse(await fs.readFile(path.join(producerRoot, "agent-accounts.json"), "utf8"));
  const document = JSON.parse(await fs.readFile(setup.file, "utf8"));
  expect(fresh.credentialWriters).toEqual([]);
  expect(document.credentialWriters).toEqual(fresh.credentialWriters);
  expect(document).not.toHaveProperty("credentialWriterOwner");
});

it("C1D-F3 refuses full-account creation before credential gates, journal, homes or provider preparation", async () => {
  const f = await fixture(); await fillAccounts(f, 64);
  const before = await fs.readFile(f.file, "utf8");
  for (const providerId of ["codex", "claude"] as const)
    await expect(f.accounts.create({ ...keyInput, providerId })).rejects.toThrow(/At most 64/);
  expect(Object.keys((await f.journal.read()).handoffs)).toEqual([]); expect(gates(f.accounts).size).toBe(0);
  await expect(fs.stat(path.join(f.root, "agent-accounts"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(f.file, "utf8")).toBe(before);
  expect(assertClaudeAccountCompatibility).not.toHaveBeenCalled(); expect(runAgentCli).not.toHaveBeenCalled();
});

it.each([["api-key", "api-key"], ["api-key", "subscription"], ["subscription", "api-key"]] as const)
("C1D-F3 admits one original slot for concurrent %s and %s creates", async (firstKind, secondKind) => {
  const f = await fixture(); await fillAccounts(f, 63);
  const entered = deferred(), finish = deferred();
  if (firstKind === "api-key") {
    const fence = f.installation.fenceAccountCredentialMutation.bind(f.installation);
    vi.spyOn(f.installation, "fenceAccountCredentialMutation").mockImplementationOnce(async (...args) => {
      entered.resolve(); await finish.promise; await fence(...args);
    });
  } else {
    const mkdir = fs.mkdir;
    vi.spyOn(fs, "mkdir").mockImplementationOnce(async (...args) => { entered.resolve(); await finish.promise; return mkdir(...args); });
  }
  const first = f.accounts.create({ ...keyInput, kind: firstKind });
  await entered.promise;
  const second = f.accounts.create({ ...keyInput, label: "Second", kind: secondKind }).catch(error => error);
  finish.resolve(); const accepted = await first, refused = await second;
  expect(refused).toMatchObject({ message: expect.stringMatching(/At most 64/) });
  expect((await f.accounts.list())).toHaveLength(64);
  expect((await fs.readdir(path.join(f.root, "agent-accounts/codex")))).toEqual([accepted.id]);
  expect(Object.keys((await f.journal.read()).handoffs)).toEqual(firstKind === "api-key" ? [`account-authority:${accepted.id}`] : []);
  expect([...gates(f.accounts).keys()]).toEqual(firstKind === "api-key" ? [accepted.id] : []);
});

it("C1D-F3 converts pending capacity to the published account before initial key verification joins", async () => {
  const f = await fixture(); await fillAccounts(f, 62);
  const entered = deferred(), finish = deferred();
  vi.mocked(runAgentCli).mockImplementationOnce(async () => ({ code: 0, stdout: "", stderr: "" })).mockImplementationOnce(async () => {
    entered.resolve(); await finish.promise; return { code: 0, stdout: "Logged in", stderr: "" };
  });
  const first = f.accounts.create(keyInput); await entered.promise;
  try {
    await f.accounts.create({ ...keyInput, kind: "subscription", label: "Last available slot" });
    expect(await f.accounts.list()).toHaveLength(64);
  } finally { finish.resolve(); await first; }
});

it.each(["failure", "cancel"])("C1D-F3 releases unpublished capacity after original %s without erasing credential evidence", async kind => {
  const f = await fixture(); await fillAccounts(f, 63);
  const controller = new AbortController(), reason = new Error("Original preparation ended");
  const fence = f.installation.fenceAccountCredentialMutation.bind(f.installation);
  let originalId!: string;
  vi.spyOn(f.installation, "fenceAccountCredentialMutation").mockImplementationOnce(async (id, mutation) => {
    originalId = id;
    if (kind === "failure") throw reason;
    await fence(id, mutation); controller.abort(reason);
  });
  await expect(f.accounts.create(keyInput, controller.signal)).rejects.toBe(reason);
  await f.accounts.create({ ...keyInput, kind: "subscription", label: "Available after original scope" });
  expect(await f.accounts.list()).toHaveLength(64); expect(gates(f.accounts).has(originalId)).toBe(true);
  if (kind === "cancel") expect(await f.record(originalId)).toMatchObject({ credentialWriter: "unresolved-api-key" });
  expect(runAgentCli).not.toHaveBeenCalled();
});

it("C1d canceled deletion joins accepted home work, retains the account and never repeats removal", async () => {
  const f = await fixture(), controller = new AbortController(), reason = { cancelled: "during owned removal" };
  const account = await f.accounts.create({ providerId: "codex", kind: "subscription", label: "Owned" });
  const entered = deferred(), finish = deferred();
  const remove = vi.spyOn(fs, "rm").mockImplementationOnce(async () => { entered.resolve(); await finish.promise; });
  const deletion = f.accounts.delete(account.id, controller.signal).catch(error => error);
  await entered.promise; controller.abort(reason);
  const closing = f.accounts.closeAccountPersistence().catch(error => error);
  let closed = false; void closing.then(() => { closed = true; });
  await Promise.resolve(); expect(closed).toBe(false); finish.resolve();
  expect(await deletion).toBe(reason); expect(await closing).toBe(reason);
  expect(JSON.parse(await fs.readFile(f.file, "utf8")).accounts[0].id).toBe(account.id); expect(remove).toHaveBeenCalledOnce();
});

it.each(["remaining", "removed"])("C1d preserves explicit default selection of the %s account while home removal is pending", async selection => {
  const f = await fixture();
  const first = await f.accounts.create({ providerId: "codex", kind: "subscription", label: "First" });
  const second = await f.accounts.create({ providerId: "codex", kind: "subscription", label: "Second" });
  const third = await f.accounts.create({ providerId: "codex", kind: "subscription", label: "Third" });
  const removed = selection === "remaining" ? first : second;
  const chosen = selection === "remaining" ? third : second;
  const entered = deferred(), finish = deferred(), rm = fs.rm;
  vi.spyOn(fs, "rm").mockImplementationOnce(async (...args) => { entered.resolve(); await finish.promise; return rm(...args); });
  const deletion = f.accounts.delete(removed.id);
  await entered.promise;
  await f.accounts.setDefault(chosen.id);
  finish.resolve(); await deletion;
  expect((await f.accounts.list()).filter(account => account.isDefault).map(account => account.id)).toEqual([selection === "remaining" ? third.id : first.id]);
});

it("C1d cancellation during final key binding retains the published original without status dispatch", async () => {
  const f = await fixture(), controller = new AbortController(), reason = new Error("Cancelled during binding");
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementationOnce(async function(this: JsonStateFile, value) {
    await write.call(this, value); controller.abort(reason);
  });
  await expect(f.accounts.create(keyInput, controller.signal)).rejects.toBe(reason);
  const [account] = JSON.parse(await fs.readFile(f.file, "utf8")).accounts;
  expect(account).toMatchObject({ kind: "api-key" });
  expect(runAgentCli).not.toHaveBeenCalled();
  await expect(fs.stat(f.accounts.home(account))).resolves.toBeTruthy();
});

it("C1d initial key verification joins the original close and keeps its file checkpoint separate from credential authority", async () => {
  const f = await fixture();
  const entered = deferred(), finish = deferred();
  let dispatched: Parameters<typeof runAgentCli>[2];
  vi.mocked(runAgentCli).mockImplementationOnce(async () => ({ code: 0, stdout: "", stderr: "" })).mockImplementationOnce(async (_command, _args, options) => {
    dispatched = options; entered.resolve(); await finish.promise;
    return { code: 0, stdout: "Logged in", stderr: "" };
  });
  const creation = f.accounts.create(keyInput);
  await entered.promise;
  const closing = f.accounts.closeAccountPersistence().catch(error => error);
  let closed = false; void closing.then(() => { closed = true; });
  await Promise.resolve(); expect(closed).toBe(false); finish.resolve();
  const created = await creation;
  expect(created).toMatchObject({ loggedIn: true });
  expect(dispatched?.joinClose).toBe(true);
  expect(f.accounts.readAccountDocumentCheckpoint(await closing).accounts).toContainEqual(expect.objectContaining({ id: created.id, loggedIn: true }));
  expect(await f.record(created.id)).toMatchObject({ credentialWriter: "unresolved-api-key" });
});

it("C1d passes original hook cancellation to key creation and deletion", async () => {
  const f = await fixture(), controller = new AbortController();
  const reason = new Error("Original hook cancelled"); controller.abort(reason);
  for (const [id, input] of [[AGENT_ACCOUNT_HOOKS.create, keyInput], [AGENT_ACCOUNT_HOOKS.delete, { accountId: "missing" }]] as const)
    await expect(f.plugin.hooks.find(hook => hook.id === id)!.execute(input, { caller: { kind: "ui" }, signal: controller.signal })).rejects.toBe(reason);
  expect(runAgentCli).not.toHaveBeenCalled();
});

it("C1d retains account and home on failed removal and does not repeat the original physical effect", async () => {
  const f = await fixture();
  const account = await f.accounts.create({ providerId: "codex", label: "Owned", kind: "subscription" });
  const failure = new Error("Original owned-home removal failed");
  const remove = vi.spyOn(fs, "rm").mockRejectedValueOnce(failure);
  await expect(f.accounts.delete(account.id)).rejects.toBe(failure);
  expect((await f.accounts.get(account.id)).id).toBe(account.id);
  await expect(f.accounts.delete(account.id)).rejects.toBe(failure);
  expect(remove).toHaveBeenCalledOnce();
  expect(await f.record(account.id)).toMatchObject({ credentialWriter: "unresolved-deletion" });
  await expect(fs.stat(f.accounts.home(account))).resolves.toBeTruthy();
  await expect(f.accounts.closeAccountPersistence()).rejects.toBe(failure);
});

it("C1d deletes imported records without removing their provider home or choosing another provider", async () => {
  const f = await fixture();
  const imported = { id: "codex-home", providerId: "codex", label: "Imported", kind: "subscription", imported: true, isDefault: true, createdAt: "synthetic" };
  const other = { ...imported, id: "claude-other", providerId: "claude", imported: false };
  await fs.writeFile(f.file, JSON.stringify({ version: 1, accounts: [imported, other], importedProviders: ["codex", "claude"], credentialWriters: [] }));
  const home = path.join(f.root, ".codex"); await fs.mkdir(home); await fs.writeFile(path.join(home, "auth.json"), "synthetic original");
  const remove = vi.spyOn(fs, "rm");
  await f.accounts.delete(imported.id);
  expect(remove).not.toHaveBeenCalled(); expect(await fs.readFile(path.join(home, "auth.json"), "utf8")).toBe("synthetic original");
  const { imported: _notImported, ...remaining } = other;
  expect(await f.accounts.list()).toEqual([remaining]);
  expect(await f.record(imported.id)).toMatchObject({ credentialWriter: "unresolved-deletion" });
});

it.each([false, true])("C1d joins the exact active context before owned deletion; join failure=%s", async fail => {
  const f = await contextFixture();
  const account = await f.accounts.get(f.accountId), home = f.accounts.home(account);
  await fs.mkdir(home, { recursive: true }); await fs.writeFile(path.join(home, "owned"), "retain");
  const entered = deferred(), finish = deferred(), joining = deferred();
  const failure = new Error("Original private context cleanup failed");
  let join!: ReturnType<typeof vi.spyOn>;
  const childWork = f.withGrant(async child => {
    const original = child.joinConversationContext.bind(child);
    join = vi.spyOn(child, "joinConversationContext").mockImplementation(async () => {
      expect((await f.accounts.get(f.accountId)).id).toBe(f.accountId);
      await f.journal.withTransaction(() => {});
      joining.resolve(); await finish.promise;
      if (fail) throw failure;
      await original();
    });
    entered.resolve(); await finish.promise;
  });
  await entered.promise;
  const removal = f.accounts.delete(f.accountId).catch(error => error);
  try {
    await Promise.race([joining.promise, removal.then(() => { throw Error("Deletion ended before joining its original child."); })]);
    await expect(fs.stat(home)).resolves.toBeTruthy();
  } finally { finish.resolve(); await childWork.catch(() => {}); }
  const outcome = await removal;
  expect(join).toHaveBeenCalledOnce();
  if (fail) {
    expect(outcome).toBeInstanceOf(PluginSessionLaunchCleanupError);
    expect(outcome.cleanupError).toBe(failure);
    expect((await f.accounts.get(f.accountId)).id).toBe(f.accountId);
    await expect(f.accounts.delete(f.accountId)).rejects.toBe(outcome);
    expect(join).toHaveBeenCalledOnce(); await expect(fs.stat(home)).resolves.toBeTruthy();
  } else {
    expect(outcome).toBeUndefined(); await expect(fs.stat(home)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(f.accounts.get(f.accountId)).rejects.toThrow(/no longer exists/);
  }
  expect((await f.journal.read()).handoffs[`account-authority:${f.accountId}`]).toMatchObject({ credentialWriter: "unresolved-deletion" });
});

it("C1d refuses deletion from its own original context instead of deadlocking its join", async () => {
  const f = await contextFixture();
  await f.withGrant(async () => {
    await expect(f.accounts.delete(f.accountId)).rejects.toThrow(/inside|itself|control/i);
    expect((await f.accounts.get(f.accountId)).id).toBe(f.accountId);
  });
});
