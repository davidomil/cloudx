import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AgentAccountStore } from "./AgentAccountStore.js";
import { createAgentExec } from "./AgentExec.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { AccountCredentialWriter } from "./AccountCredentialWriter.js";
import { AutomationExecutor } from "../automation/AutomationExecutor.js";
import { AutomationCatalogService } from "../automation/AutomationCatalogService.js";
import { AutomationTypeService } from "../automation/AutomationTypeService.js";
import { HookRegistry } from "../hooks/HookRegistry.js";
import type { AutomationGroup, TriggerEvent } from "@cloudx/shared";

const native = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: native.spawn,
  execFile: vi.fn(() => { throw new Error("External execution is prohibited in this source fixture"); }),
}));

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(input: { holdAuthentication?: true; mainCode?: number; mainOutput?: string; mainError?: Error } = {}) {
  native.spawn.mockReset();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-writer-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const makeTemp = fs.mkdtemp;
  vi.spyOn(fs, "mkdtemp").mockImplementation(prefix => makeTemp(String(prefix).startsWith(path.join(os.tmpdir(), "cloudx-claude-exec-"))
    ? path.join(root, path.basename(String(prefix))) : prefix));
  const command = path.join(root, "claude-source-fixture");
  await fs.writeFile(command, "not executed\n", { mode: 0o700 });
  const env = { HOME: root, PATH: process.env.PATH, CLOUDX_CLAUDE_BIN: command };
  let disconnected = false;
  const assertOriginal = () => { if (disconnected) throw new Error("Original parent disconnected"); };
  const binding = { generation: "1", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({
    ...binding, readSelection: () => ({ lifecycle: binding, web: binding }),
    settle: async () => { throw new Error("No writer handoff in source fixture"); },
    assertOwnership: assertOriginal,
    applicationDependencies: { assertCurrent: assertOriginal } as never,
  });
  await runtime.openAdmission();
  const dataDir = path.join(root, "data");
  const accounts = new AgentAccountStore(dataDir, env, { credentialWriterRuntime: runtime });
  const account = await accounts.create({ providerId: "claude", label: "Owned", kind: "subscription" });
  const document = path.join(dataDir, "agent-accounts.json");
  const readWriters = async () => (JSON.parse(await fs.readFile(document, "utf8")).credentialWriters ?? []) as Array<{ id: string; accountId: string; status: string }>;
  const children: Array<{ main: boolean; authentication: boolean; cwd?: string; close(changes?: Record<string, unknown>): Promise<void>; leaderExit(): void }> = [];
  let holdMain = true;
  let mainCode = input.mainCode ?? 0;
  let mainOutput = input.mainOutput ?? '{"result":"done"}';
  let mainError = input.mainError;
  native.spawn.mockImplementation((_python: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string }) => {
    if (_python !== "python3") throw new Error("Only the original supervised dispatch is permitted in this source fixture");
    const execution = JSON.parse(args[5]!);
    const nativeArgs = args.slice(7);
    const main = nativeArgs.includes("-p");
    const authentication = nativeArgs.includes("auth");
    const child = Object.assign(new EventEmitter(), {
      pid: 900000 + children.length, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
    });
    const receipt = { pid: child.pid, started: "123", executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace };
    const close = async (changes: Record<string, unknown> = {}) => {
      const exitCode = args[6] === "git" ? 1 : main ? mainCode : 0;
      await fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...receipt, exitCode, ...changes }));
      child.emit("close", exitCode);
    };
    children.push({ main, authentication, cwd: options.cwd, close, leaderExit: () => child.emit("exit", 0) });
    void (async () => {
      const writers = await readWriters();
      expect(writers.some(writer => writer.accountId === account.id && writer.status === "active")).toBe(true);
      await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(receipt));
      const stdout = args[6] === "git" ? "" : main ? mainOutput : nativeArgs.includes("--version") ? "2.1.316 (Claude Code)"
        : JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty", configDirectory: options.env.CLAUDE_CONFIG_DIR });
      child.stdout.write(stdout);
      if (main && mainError) child.emit("error", mainError);
      if (!(main && holdMain) && !(authentication && input.holdAuthentication)) await close();
    })().catch(error => child.emit("error", error));
    return child;
  });
  const exec = createAgentExec(accounts, vi.fn(async () => { throw new Error("Codex must not run"); }), env);
  return { root, dataDir, account, accounts, runtime, document, readWriters, children, exec, env,
    disconnect: () => { disconnected = true; }, releaseMain: () => { holdMain = false; },
    nextValidMain: () => { mainCode = 0; mainOutput = '{"result":"done"}'; mainError = undefined; holdMain = false; } };
}

it.each(["nonzero CLI", "business parse", "confirmed runner rejection"])(
  "settles a proven-clean %s failure without poisoning the next writer or account checkpoint", async cause => {
    const commandError = new Error("Original command diagnostic");
    const setup = await fixture(cause === "nonzero CLI" ? { mainCode: 2 } : cause === "business parse" ? { mainOutput: "not JSON" } : { mainError: commandError });
    setup.releaseMain();
    await expect(setup.exec("claude-sonnet-5-5", "known-clean failure")).rejects.toThrow(cause === "nonzero CLI" ? /failed in Claude Code/ : cause === "business parse" ? /JSON output/ : /Original command diagnostic/);
    expect(await setup.readWriters()).toEqual([]);
    expect(await fs.readdir(path.join(setup.dataDir, "claude-launches"))).toEqual([]);
    expect(await fs.readdir(setup.root)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^cloudx-claude-exec-/)]));
    expect(setup.runtime.domain("account-credentials").snapshot().pending).toBe(0);
    setup.nextValidMain();
    await expect(setup.exec("claude-sonnet-5-5", "valid successor operation")).resolves.toBe("done");
    const checkpoint = await setup.accounts.closeAccountPersistence();
    expect(setup.accounts.readAccountDocumentCheckpoint(checkpoint)).toMatchObject({ credentialWriters: [] });
  },
);

it("retains the actual one-shot account writer after output and leader exit until original tree completion and cleanup", async () => {
  const setup = await fixture();
  let resolved = false;
  const result = setup.exec("claude-sonnet-5-5", "source fixture").finally(() => { resolved = true; });
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  const main = setup.children.find(child => child.main)!;
  main.leaderExit();
  expect(resolved).toBe(false);
  await expect(setup.runtime.fence()).rejects.toMatchObject({ domains: [expect.objectContaining({ domainId: "account-credentials", pending: 1 })] });
  expect(await setup.readWriters()).toEqual([expect.objectContaining({ accountId: setup.account.id, status: "active" })]);
  await expect(setup.accounts.delete(setup.account.id)).rejects.toThrow(/credential writer/i);
  await main.close();
  await expect(result).resolves.toBe("done");
  expect(await setup.readWriters()).toEqual([]);
  expect(await fs.readdir(path.join(setup.dataDir, "claude-launches"))).toEqual([]);
});

it("retains the original writer after parent loss and never dispatches a second one-shot", async () => {
  const setup = await fixture();
  const result = setup.exec("claude-sonnet-5-5", "source fixture");
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  setup.disconnect();
  await setup.children.find(child => child.main)!.close();
  await expect(result).rejects.toThrow(/disconnected/);
  expect((await setup.readWriters()).some(writer => writer.status !== "settled")).toBe(true);
  const dispatched = native.spawn.mock.calls.length;
  await expect(setup.exec("claude-sonnet-5-5", "no replay")).rejects.toThrow();
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
});

it("keeps the writer held when original overlay cleanup fails", async () => {
  const setup = await fixture();
  setup.releaseMain();
  const remove = fs.rm;
  vi.spyOn(fs, "rm").mockImplementation((target, options) => String(target).includes("claude-launches/exec-") && path.basename(String(target)).startsWith("exec-")
    ? Promise.reject(new Error("Original overlay cleanup failed")) : remove(target, options));
  await expect(setup.exec("claude-sonnet-5-5", "source fixture")).rejects.toThrow(/cleanup failed/);
  expect((await setup.readWriters()).some(writer => writer.status !== "settled")).toBe(true);
  const dispatched = native.spawn.mock.calls.length;
  await expect(setup.exec("claude-sonnet-5-5", "no replay")).rejects.toThrow(/unjoined/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
  await expect(setup.accounts.closeAccountPersistence()).rejects.toThrow(/cleanup failed/);
});

it("refuses legacy account writer adoption before any native or preparation effect", async () => {
  const setup = await fixture();
  const document = JSON.parse(await fs.readFile(setup.document, "utf8"));
  delete document.credentialWriters;
  await fs.writeFile(setup.document, JSON.stringify(document));
  await expect(setup.exec("claude-sonnet-5-5", "legacy source fixture")).rejects.toThrow(/adoption/i);
  expect(native.spawn).not.toHaveBeenCalled();
  await expect(fs.stat(path.join(setup.dataDir, "claude-launches"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("joins unawaited original child work before retiring the account writer", async () => {
  const setup = await fixture();
  const result = setup.accounts.withCredentialWriter(setup.account.id, undefined, async (_account, writer) => {
    void writer.runCli(setup.env.CLOUDX_CLAUDE_BIN, ["-p"]).catch(() => undefined);
    return "returned before child";
  });
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  expect((await setup.readWriters())[0]!.status).toBe("active");
  await setup.children.find(child => child.main)!.close();
  await expect(result).resolves.toBe("returned before child");
});

it.each(["executionId", "bootId", "pidNamespace", "started"])("retains the actual writer on a foreign supervisor %s receipt", async field => {
  const setup = await fixture();
  const result = setup.exec("claude-sonnet-5-5", "source fixture");
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  const main = setup.children.find(child => child.main)!;
  const output = path.join(main.cwd!, "original-source-output.json");
  await fs.writeFile(output, "original output remains owned");
  await main.close({ [field]: "foreign" });
  await expect(result).rejects.toThrow(/unresolved|descendant|credential children/);
  const dispatched = native.spawn.mock.calls.length;
  await expect(setup.exec("claude-sonnet-5-5", "no replay")).rejects.toThrow(/unjoined/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
  expect(await fs.readdir(path.join(setup.dataDir, "claude-launches"))).toHaveLength(1);
  expect(await fs.readFile(output, "utf8")).toBe("original output remains owned");
});

it("preserves the preparation overlay and workdir when the original authentication child has unconfirmed descendants", async () => {
  const setup = await fixture({ holdAuthentication: true });
  const result = setup.exec("claude-sonnet-5-5", "source fixture");
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.authentication)).toBe(true));
  const probe = setup.children.find(child => child.authentication)!;
  const overlays = await fs.readdir(path.join(setup.dataDir, "claude-launches"));
  const settings = path.join(setup.dataDir, "claude-launches", overlays[0]!, ".cloudx-settings.json");
  await expect(fs.readFile(settings, "utf8")).resolves.toContain("apiKeyHelper");
  await probe.close({ executionId: "foreign" });
  await expect(result).rejects.toThrow(/unresolved|descendant|credential children/);
  expect(setup.children.some(child => child.main)).toBe(false);
  await expect(fs.stat(probe.cwd!)).resolves.toBeTruthy();
  await expect(fs.readFile(settings, "utf8")).resolves.toContain("apiKeyHelper");
  expect((await setup.readWriters())[0]!.status).toBe("active");
});

it("does not adopt a completed original owner epoch into a reconstructed account store", async () => {
  const setup = await fixture();
  setup.releaseMain();
  await expect(setup.exec("claude-sonnet-5-5", "source fixture")).resolves.toBe("done");
  const reopened = new AgentAccountStore(setup.dataDir, setup.env, { credentialWriterRuntime: setup.runtime });
  const dispatched = native.spawn.mock.calls.length;
  await expect(createAgentExec(reopened, vi.fn(), setup.env)("claude-sonnet-5-5", "no adoption")).rejects.toThrow(/adoption/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
});

it.each(["status", "directory", "execution identity", "account"])(
  "refuses a validly encoded but changed %s when retiring original writer evidence", async field => {
    const setup = await fixture();
    const result = setup.exec("claude-sonnet-5-5", "source fixture");
    void result.catch(() => undefined);
    await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
    const document = JSON.parse(await fs.readFile(setup.document, "utf8"));
    const record = document.credentialWriters[0];
    if (field === "status") record.status = "settled";
    else if (field === "directory") record.executions[0].directory = setup.root;
    else if (field === "execution identity") record.executions[0].bootId = "00000000-0000-0000-0000-000000000001";
    else {
      record.accountId = "claude-foreign";
      document.credentialWriters.push({ ...record, accountId: setup.account.id, id: "00000000-0000-0000-0000-000000000002" });
    }
    await fs.writeFile(setup.document, JSON.stringify(document));
    await setup.children.find(child => child.main)!.close();
    await expect(result).rejects.toThrow(/settlement changed/);
    const dispatched = native.spawn.mock.calls.length;
    await expect(setup.exec("claude-sonnet-5-5", "changed evidence")).rejects.toThrow(/unjoined|changed/);
    expect(native.spawn).toHaveBeenCalledTimes(dispatched);
  },
);

it("retires more than the retained-work budget of proven-clean writers without growing successful metadata or receipts", async () => {
  const setup = await fixture();
  setup.releaseMain();
  for (let iteration = 0; iteration < 1025; iteration++) {
    await setup.accounts.withCredentialWriter(setup.account.id, undefined, (_account, writer) => writer.runCli(setup.env.CLOUDX_CLAUDE_BIN, ["-p"]));
    expect(await setup.readWriters()).toEqual([]);
  }
  expect(native.spawn).toHaveBeenCalledTimes(1025);
  expect(await fs.readdir(path.join(setup.dataDir, "account-credential-executions"))).toEqual([]);
  expect((await fs.stat(setup.document)).size).toBeLessThan(1024);
  const document = JSON.parse(await fs.readFile(setup.document, "utf8"));
  document.credentialWriters.push({ id: "00000000-0000-0000-0000-000000000001", accountId: setup.account.id,
    ...document.credentialWriterOwner, storeId: "00000000-0000-0000-0000-000000000002", status: "active", executions: [] });
  await fs.writeFile(setup.document, JSON.stringify(document));
  await expect(setup.accounts.withCredentialWriter(setup.account.id, undefined, async () => {})).rejects.toThrow(/unjoined|adoption/);
  expect((await setup.readWriters())[0]!.id).toBe("00000000-0000-0000-0000-000000000001");
  expect(native.spawn).toHaveBeenCalledTimes(1025);
}, 60000);

it("rejects copied writer objects and late enrollment without dispatch", async () => {
  const setup = await fixture();
  let retained!: AccountCredentialWriter;
  await setup.accounts.withCredentialWriter(setup.account.id, undefined, async (_account, writer) => {
    retained = writer;
    expect(() => setup.accounts.assertCredentialWriter({ ...writer } as AccountCredentialWriter, setup.account.id)).toThrow(/exact original/);
  });
  await expect(retained.runCli("must-not-dispatch", [])).rejects.toThrow(/closed/);
  expect(() => setup.accounts.assertCredentialWriter(retained, setup.account.id)).toThrow(/exact original/);
  expect(native.spawn).not.toHaveBeenCalled();
});

it("retains a writer when the final account document checkpoint fails", async () => {
  const setup = await fixture();
  setup.releaseMain();
  const checkpoint = JsonStateFile.prototype.readAndSync;
  vi.spyOn(JsonStateFile.prototype, "readAndSync").mockImplementation(async function(this: JsonStateFile, maximum, parse) {
    if (this.filePath === setup.document && (await setup.readWriters()).length === 0)
      throw new Error("Original writer checkpoint failed");
    return checkpoint.call(this, maximum, parse);
  });
  await expect(setup.exec("claude-sonnet-5-5", "source fixture")).rejects.toThrow(/checkpoint failed/);
  const dispatched = native.spawn.mock.calls.length;
  await expect(setup.exec("claude-sonnet-5-5", "no replay")).rejects.toThrow(/unjoined/);
  await expect(setup.accounts.delete(setup.account.id)).rejects.toThrow(/credential writer/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
  const reopened = new AgentAccountStore(setup.dataDir, setup.env, { credentialWriterRuntime: setup.runtime });
  await expect(createAgentExec(reopened, vi.fn(), setup.env)("claude-sonnet-5-5", "no checkpoint adoption")).rejects.toThrow(/adoption/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
});

it.each(["execution reservation", "retirement"])("retains the original writer after an account %s write failure", async stage => {
  const setup = await fixture();
  setup.releaseMain();
  const write = JsonStateFile.prototype.write;
  vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function(this: JsonStateFile, value) {
    const document = value as { credentialWriters?: Array<{ executions: unknown[] }>; credentialWriterOwner?: unknown };
    if (this.filePath === setup.document && document.credentialWriterOwner &&
      (stage === "retirement" ? document.credentialWriters?.length === 0 : document.credentialWriters?.[0]?.executions.length === 1))
      throw new Error("Original account writer write failed");
    return write.call(this, value);
  });
  await expect(setup.exec("claude-sonnet-5-5", "source fixture")).rejects.toThrow(/write failed/);
  if (stage === "execution reservation") expect(native.spawn).not.toHaveBeenCalled();
  const dispatched = native.spawn.mock.calls.length;
  await expect(setup.exec("claude-sonnet-5-5", "no second dispatch")).rejects.toThrow(/unjoined/);
  expect(native.spawn).toHaveBeenCalledTimes(dispatched);
  await expect(setup.accounts.closeAccountPersistence()).rejects.toThrow(/write failed/);
});

it.each(["missing store", "invalid generation", "extra authority"])("refuses %s in the durable writer epoch", async cause => {
  const setup = await fixture();
  await setup.accounts.withCredentialWriter(setup.account.id, undefined, async () => {});
  const document = JSON.parse(await fs.readFile(setup.document, "utf8"));
  if (cause === "missing store") delete document.credentialWriterOwner.storeId;
  else if (cause === "invalid generation") document.credentialWriterOwner.lifecycleGeneration = "foreign generation";
  else document.credentialWriterOwner.approved = true;
  await fs.writeFile(setup.document, JSON.stringify(document));
  await expect(setup.exec("claude-sonnet-5-5", "no authority")).rejects.toThrow(/writer evidence owner/);
  expect(native.spawn).not.toHaveBeenCalled();
});

it("keeps a confirmed completed child budget refusal outside unknown writer completion", async () => {
  const setup = await fixture();
  setup.releaseMain();
  const outcome = await setup.accounts.withCredentialWriter(setup.account.id, undefined, async (_account, writer) => {
    for (let index = 0; index < 128; index++) await writer.runCli(setup.env.CLOUDX_CLAUDE_BIN, ["-p"]);
    return writer.runCli(setup.env.CLOUDX_CLAUDE_BIN, ["-p"]).then(() => undefined, error => error);
  });
  expect(outcome).toMatchObject({ message: "Account credential writer child budget is exhausted." });
  expect(native.spawn).toHaveBeenCalledTimes(128);
  expect(await setup.readWriters()).toEqual([]);
  await expect(setup.accounts.closeAccountPersistence()).resolves.toBeTruthy();
}, 20000);

it("refuses pre-abort without reserving a writer or native work", async () => {
  const setup = await fixture();
  const controller = new AbortController();
  const reason = new Error("Original cancellation");
  controller.abort(reason);
  await expect(setup.exec("claude-sonnet-5-5", "source fixture", { signal: controller.signal })).rejects.toBe(reason);
  expect(await setup.readWriters()).toEqual([]);
  expect(native.spawn).not.toHaveBeenCalled();
});

it("retains an aborted original writer even when its child later completes", async () => {
  const setup = await fixture();
  const controller = new AbortController();
  const result = setup.exec("claude-sonnet-5-5", "source fixture", { signal: controller.signal });
  void result.catch(() => undefined);
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  controller.abort(new Error("Original cancellation"));
  await setup.children.find(child => child.main)!.close();
  await expect(result).rejects.toThrow();
  expect((await setup.readWriters())[0]!.status).toBe("active");
});

it("tracks the actual automation Claude one-shot caller through the same original account writer", async () => {
  const setup = await fixture();
  vi.stubEnv("HOME", setup.env.HOME);
  vi.stubEnv("CLOUDX_CLAUDE_BIN", setup.env.CLOUDX_CLAUDE_BIN);
  const group: AutomationGroup = { id: "writer-source-fixture", name: "Writer", enabled: true,
    createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z", graph: {
      schemaVersion: 2, allowedSafety: ["read", "write", "external"], variables: [],
      nodes: [{ id: "trigger", typeId: "trigger:source.started", position: { x: 0, y: 0 } },
        { id: "exec", typeId: "primitive:codex.exec", position: { x: 1, y: 0 }, config: {
          model: "claude-sonnet-5-5", prompt: "source fixture", cwd: setup.root, timeoutMs: 10000, json: true,
        } }],
      edges: [{ id: "start", kind: "exec", sourceNodeId: "trigger", sourcePortId: "exec", targetNodeId: "exec", targetPortId: "exec" }],
    } };
  const event: TriggerEvent = { id: "original-source-event", triggerId: "source.started", source: { kind: "test" }, payload: {}, emittedAt: group.createdAt };
  const catalog = await new AutomationCatalogService(new AutomationTypeService(), () => [{ id: event.triggerId,
    owner: { kind: "app" }, title: "Source", description: "Controlled source event", exposures: ["automation"], payloadSchema: { type: "object" },
  }], () => []).catalog();
  const result = new AutomationExecutor().execute(group, event, catalog, new HookRegistry(), { agentAccounts: setup.accounts, allowedRoots: [setup.root] });
  await vi.waitFor(() => expect(setup.children.some(child => child.main)).toBe(true));
  expect((await setup.readWriters())[0]!.status).toBe("active");
  await setup.children.find(child => child.main)!.close();
  expect((await result).status).toBe("succeeded");
  expect(await setup.readWriters()).toEqual([]);
});

it.each(["extra field", "invalid execution", "duplicate allocation", "invalid status", "invalid generation"])(
  "refuses %s in persisted writer evidence before another dispatch", async cause => {
    const setup = await fixture();
    await setup.accounts.withCredentialWriter(setup.account.id, undefined, async () => {});
    const document = JSON.parse(await fs.readFile(setup.document, "utf8"));
    const writer = { id: "00000000-0000-0000-0000-000000000001", ...document.credentialWriterOwner,
      accountId: setup.account.id, status: "active", executions: [] as unknown[] };
    document.credentialWriters.push(writer);
    if (cause === "extra field") writer.approved = true;
    else if (cause === "invalid execution") writer.executions.push({ executionId: "copied" });
    else if (cause === "duplicate allocation") document.credentialWriters.push(writer);
    else if (cause === "invalid status") writer.status = "released-by-caller";
    else writer.lifecycleGeneration = "foreign generation";
    await fs.writeFile(setup.document, JSON.stringify(document));
    await expect(setup.exec("claude-sonnet-5-5", "no replay")).rejects.toThrow(/credential writer evidence/);
    expect(native.spawn).not.toHaveBeenCalled();
  },
);

it("refuses a missing original lifecycle before preparation or native work", async () => {
  const setup = await fixture();
  const unbound = new AgentAccountStore(setup.dataDir, setup.env);
  await expect(createAgentExec(unbound, vi.fn(), setup.env)("claude-sonnet-5-5", "no owner")).rejects.toThrow(/original lifecycle/);
  expect(native.spawn).not.toHaveBeenCalled();
  expect(await setup.readWriters()).toEqual([]);
});
