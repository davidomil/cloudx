import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { FORGE_EXECUTION_ERROR_CODES, MAX_FORGE_EXECUTION_FAILURE_CAUSES, type ForgeChangeRequest, type ForgeWorker } from "@cloudx/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TabContextService } from "../context/TabContextService.js";
import { ForgeDiagnosticPersistenceError } from "./ForgeExecution.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { CodexStateSources } from "../plugins/CodexStateSources.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { ForgePlugin } from "../plugins/ForgePlugin.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { RulesSkillsCatalogService } from "../rulesSkills/RulesSkillsCatalogService.js";
import { SessionStore } from "../sessionStore.js";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalProcess, TerminalProcessFactory } from "../terminal/TerminalProcess.js";
import { WorkspaceCommandService } from "../workspace/WorkspaceCommandService.js";
import { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import type { ForgeProvider } from "./providers/ForgeProvider.js";
import { ForgeReviewConversation } from "./ForgeReviewConversation.js";
import { ForgeRuntime, type ForgeRuntimeDependencies } from "./ForgeRuntime.js";
import { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";

const execute = promisify(execFile);
const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "fixture/preparation" };
type Failure = "app-server cancellation" | "app-server missing Python" | "app-server rejected Python" | "CLI missing Python" | "CLI rejected Python" | "uncertain dispatch" | "app-server cleanup failure";
type TabOwnership = { tabId: string; workerId: string; attemptId: string; closed: boolean; quiescent: boolean; preparationExecutions: Array<{ executionId: string; notDispatched?: true; directory: string }>; execution?: { executionId: string; directory: string } };
const fixtures: Awaited<ReturnType<typeof preparationFixture>>[] = [];

afterEach(async () => {
  try { for (const fixture of fixtures.splice(0)) await fixture.dispose(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

describe.skipIf(process.platform !== "linux")("Reviewer preparation recovery through public Forge actions", () => {
  it.each<Failure>(["app-server cancellation", "app-server missing Python", "app-server rejected Python", "CLI missing Python", "CLI rejected Python"])("retires only the matching %s attempt without reboot and resumes its retained reviewer", async failure => {
    const f = await preparationFixture();
    fixtures.push(f);
    const control = await f.workflow.startReview(repository, 8, false, f.placement);
    expect(control.status, control.error).toBe("running");
    const controlBefore = await f.tab(control.tabId!);
    f.failNextPreparation(failure);

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);

    expect(failed.status, failed.error).toBe("failed");
    expect(failed.executionFailures?.cleanup).toBeUndefined();
    expect(failed.error).not.toMatch(/reboot/iu);
    const [retired] = (await f.tabs()).filter(tab => tab.workerId === failed.id);
    expect(retired).toMatchObject({ workerId: failed.id, attemptId: failed.attemptId, closed: true, quiescent: true });
    expect(retired!.preparationExecutions.filter(execution => execution.notDispatched)).toHaveLength(1);
    expect(f.terminals).toHaveLength(1);
    const checkout = await fs.stat(failed.worktreePath!);
    const currentHead = await f.advanceHead();

    const resumed = await f.workflow.resume(failed.id, f.placement);

    expect(resumed).toMatchObject({ id: failed.id, status: "running", worktreePath: failed.worktreePath, headSha: currentHead });
    expect(await git(resumed.worktreePath!, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(resumed.attemptId).not.toBe(failed.attemptId);
    expect(resumed.tabId).not.toBe(retired!.tabId);
    expect((await fs.stat(resumed.worktreePath!)).ino).toBe(checkout.ino);
    expect(await f.tab(retired!.tabId)).toEqual(retired);
    expect(await f.tab(control.tabId!)).toEqual(controlBefore);
    expect(f.terminals).toHaveLength(2);
    expect((await f.workflow.dashboard()).workers.filter(worker => worker.number === 7)).toHaveLength(1);
    expect((await f.workflow.dashboard()).workers.find(worker => worker.id === control.id)).toMatchObject({ status: "running", attemptId: control.attemptId, tabId: control.tabId });
    await f.workflow.pause(resumed.id);
    expect(await f.tab(control.tabId!)).toEqual(controlBefore);
  }, 15_000);

  it("persists the original native preparation diagnostic before the first Runtime cleanup and after reconstruction", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server missing Python");
    const enteredCleanup = deferred();
    const releaseCleanup = deferred();
    const cleanupRuntime = f.runtime as unknown as { closeOwnedTab(tabId: string): Promise<void> };
    const close = cleanupRuntime.closeOwnedTab.bind(f.runtime);
    const cleanup = vi.spyOn(cleanupRuntime, "closeOwnedTab").mockImplementationOnce(async tabId => {
      enteredCleanup.resolve();
      await releaseCleanup.promise;
      return close(tabId);
    });
    const launching = f.workflow.startReview(repository, 7, false, f.placement);
    let original;
    try {
      await Promise.race([enteredCleanup.promise, launching.then(() => { throw new Error("Expected the first Runtime cleanup boundary."); })]);
      const [persisted] = await f.store.read();
      original = persisted!.executionFailures?.launch;
      const records = await f.durableRecords();
      const diagnosticRecords = records.filter(record => record.content.includes('"ENOENT"')).map(record => record.path);
      expect(original, JSON.stringify({ inspectedRecords: records.map(record => record.path), diagnosticRecords })).toMatchObject({
        attemptId: persisted!.attemptId,
        causes: expect.arrayContaining([expect.objectContaining({ code: "ENOENT" })]),
      });
      expect(diagnosticRecords).toHaveLength(1);
      expect(diagnosticRecords[0]).toMatch(/^data\/plugin-data\/forge-/u);
    } finally {
      releaseCleanup.resolve();
      await launching;
      cleanup.mockRestore();
    }
    const [reconstructed] = (await f.reconstruct()).workers;
    expect(reconstructed!.executionFailures?.launch).toEqual(original);
    expect(f.terminals).toHaveLength(0);
  }, 15_000);

  it("holds the failed launch when its first diagnostic write fails and permits explicit Resume after storage recovers", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server missing Python");
    const cleanup = vi.spyOn(f.runtime as unknown as { closeOwnedTab(tabId: string): Promise<void> }, "closeOwnedTab");
    const save = f.store.write.bind(f.store);
    let rejectedDiagnostic = false;
    const write = vi.spyOn(f.store, "write").mockImplementation(async workers => {
      if (!rejectedDiagnostic && workers.some(worker => worker.executionFailures?.launch)) {
        rejectedDiagnostic = true;
        throw Object.assign(new Error("private-diagnostic-storage-canary"), { code: "EIO" });
      }
      await save(workers);
    });
    let failed;
    try { failed = await f.workflow.startReview(repository, 7, false, f.placement); }
    finally { write.mockRestore(); }

    expect(rejectedDiagnostic).toBe(true);
    expect(failed.status).toBe("cleanup_failed");
    expect(failed.error).toMatch(/diagnostic.*could not be saved.*Restore workflow storage/su);
    expect(cleanup).not.toHaveBeenCalled();
    const held = (await f.tabs()).find(tab => tab.workerId === failed.id)!;
    expect(held).toMatchObject({ attemptId: failed.attemptId, closed: false, quiescent: false });
    expect((await f.store.read())[0]!.executionFailures).toEqual(failed.executionFailures);
    expect(failed.executionFailures?.launch?.causes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ENOENT" })]));
    expect(failed.executionFailures?.cleanup?.causes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "EIO" })]));
    expect(JSON.stringify(await f.durableRecords())).not.toContain("private-diagnostic-storage-canary");
    expect(f.terminals).toHaveLength(0);
    const currentHead = await f.advanceHead();

    const resumed = await f.workflow.resume(failed.id, f.placement);

    expect(resumed).toMatchObject({ id: failed.id, status: "running", worktreePath: failed.worktreePath, headSha: currentHead });
    expect(resumed.attemptId).not.toBe(failed.attemptId);
    expect(await git(resumed.worktreePath!, ["rev-parse", "HEAD"])).toBe(currentHead);
    expect(await f.tab(held.tabId)).toMatchObject({ closed: true, quiescent: true });
    expect(f.terminals).toHaveLength(1);
  }, 15_000);

  it("retains a native preparation failure and its first supervisor cleanup failure as separate phases after later Runtime cleanup succeeds", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server cleanup failure");

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);

    expect(failed.status, failed.error).toBe("failed");
    const retired = (await f.tabs()).find(tab => tab.workerId === failed.id)!;
    expect(retired).toMatchObject({ closed: true, quiescent: true });
    expect(failed.executionFailures?.launch?.causes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ENOENT" })]));
    expect(failed.executionFailures?.launch?.causes.some(cause => cause.code === "EIO")).toBe(false);
    expect(failed.executionFailures?.cleanup?.causes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "EIO" })]));
    const [reconstructed] = (await f.reconstruct()).workers;
    expect(reconstructed!.executionFailures).toEqual(failed.executionFailures);
    expect(JSON.stringify(await f.durableRecords())).not.toMatch(/private-(?:launch|cleanup)-canary/u);
    expect(f.terminals).toHaveLength(0);
  }, 15_000);

  it("retains distinct Runtime cleanup failures without duplicating them during Resume and reconstruction", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server cleanup failure");
    const denied = denyRuntimeCompletion(f, "EACCES");
    try {
      const failed = await f.workflow.startReview(repository, 7, false, f.placement);

      expect(failed.status).toBe("cleanup_failed");
      expect(failureCodes(denied.beforeCleanup?.launch)).toContain("ENOENT");
      expect(failureCodes(denied.beforeCleanup?.cleanup)).toContain("EIO");
      expect(failed.executionFailures?.launch).toEqual(denied.beforeCleanup?.launch);
      expect(failureCodes(failed.executionFailures?.cleanup)).toEqual(expect.arrayContaining(["EIO", "EACCES"]));
      expect(failed.executionFailures?.cleanup).toMatchObject({ attemptId: failed.attemptId, occurredAt: denied.beforeCleanup!.cleanup!.occurredAt, truncated: false });
      const held = (await f.tabs()).find(tab => tab.workerId === failed.id)!;
      expect(held).toMatchObject({ attemptId: failed.attemptId, closed: false, quiescent: false });
      expect((await f.store.read())[0]!.executionFailures).toEqual(failed.executionFailures);

      const repeated = await f.workflow.resume(failed.id, f.placement);
      const [reconstructed] = (await f.reconstruct()).workers;

      for (const worker of [repeated, reconstructed!]) {
        expect(worker).toMatchObject({ id: failed.id, attemptId: failed.attemptId, status: "cleanup_failed" });
        expect(worker.executionFailures).toEqual(failed.executionFailures);
      }
      expect(await f.tab(held.tabId)).toEqual(held);
      expect(f.terminals).toHaveLength(0);
      expect(JSON.stringify(await f.durableRecords())).not.toContain("private-runtime-cleanup-canary");
      denied.restore();
      const currentHead = await f.advanceHead();

      const resumed = await f.workflow.resume(failed.id, f.placement);

      expect(resumed).toMatchObject({ id: failed.id, worktreePath: failed.worktreePath, headSha: currentHead, status: "running" });
      expect(resumed.attemptId).not.toBe(failed.attemptId);
      expect(await git(resumed.worktreePath!, ["rev-parse", "HEAD"])).toBe(currentHead);
      expect(await f.tab(held.tabId)).toMatchObject({ closed: true, quiescent: true });
      expect(f.terminals).toHaveLength(1);
    } finally {
      denied.restore();
      for (const tab of await f.tabs()) if (!tab.closed) await f.runtime.close(tab.tabId);
    }
  }, 15_000);

  it.each(["first late write", "all late writes"])("retains nested cleanup ownership when saving a distinct later failure rejects: %s", async mode => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server cleanup failure");
    const denied = denyRuntimeCompletion(f, "EACCES");
    const save = f.store.write.bind(f.store);
    let rejectedWrites = 0;
    let durableBefore: ForgeWorker[] | undefined;
    let ownershipBefore: TabOwnership | undefined;
    let cleanupCallsBefore: number | undefined;
    const write = vi.spyOn(f.store, "write").mockImplementation(async workers => {
      if (workers.some(worker => failureCodes(worker.executionFailures?.cleanup).includes("EACCES"))) {
        if (!rejectedWrites) {
          durableBefore = await f.store.read();
          ownershipBefore = (await f.tabs())[0];
          cleanupCallsBefore = denied.cleanupCalls;
        }
        if (!rejectedWrites || mode === "all late writes") {
          rejectedWrites++;
          throw Object.assign(new Error("private-late-storage-canary"), { code: "ENOSPC" });
        }
      }
      await save(workers);
    });
    try {
      const outcome = await f.workflow.startReview(repository, 7, false, f.placement).then(worker => ({ worker, error: undefined }), error => ({ worker: undefined, error }));

      expect(rejectedWrites).toBeGreaterThan(0);
      expect(denied.cleanupCalls).toBe(cleanupCallsBefore);
      expect(await f.tab(ownershipBefore!.tabId)).toEqual(ownershipBefore);
      expect(ownershipBefore).toMatchObject({ closed: false, quiescent: false });
      expect(f.terminals).toHaveLength(0);
      const [persisted] = await f.store.read();
      if (mode === "first late write") {
        expect(outcome.worker).toMatchObject({ id: ownershipBefore!.workerId, attemptId: ownershipBefore!.attemptId, status: "cleanup_failed" });
        expect(outcome.worker!.error).toMatch(/worker execution diagnostic.*Restore workflow storage/iu);
        expect(outcome.worker!.error).not.toContain("before cleanup");
        expect(outcome.worker!.executionFailures?.launch).toEqual(denied.beforeCleanup?.launch);
        expect(failureCodes(outcome.worker!.executionFailures?.cleanup)).toEqual(expect.arrayContaining(["EIO", "EACCES", "ENOSPC"]));
        expect(persisted!.executionFailures).toEqual(outcome.worker!.executionFailures);
      } else {
        expect(outcome.error).toBeInstanceOf(ForgeDiagnosticPersistenceError);
        expect(outcome.error.diagnosticError).toMatchObject({ code: "ENOSPC" });
        expect(outcome.error.message).toContain("worker execution diagnostic could not be saved");
        expect(await f.store.read()).toEqual(durableBefore);
        expect(failureCodes(persisted!.executionFailures?.cleanup)).toContain("EIO");
        expect(failureCodes(persisted!.executionFailures?.cleanup)).not.toContain("EACCES");
      }
      expect(JSON.stringify(await f.durableRecords())).not.toMatch(/private-(?:late-storage|runtime-cleanup)-canary/u);
    } finally {
      write.mockRestore();
      denied.restore();
      for (const tab of await f.tabs()) if (!tab.closed) await f.runtime.close(tab.tabId);
    }
  }, 15_000);

  it("bounds distinct cleanup diagnostics and keeps the first failure when repeated recovery exceeds the limit", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    f.failNextPreparation("app-server cleanup failure");
    const denied = denyRuntimeCompletion(f, "EACCES");
    try {
      const failed = await f.workflow.startReview(repository, 7, false, f.placement);
      const held = (await f.tabs()).find(tab => tab.workerId === failed.id)!;
      const codes = FORGE_EXECUTION_ERROR_CODES.filter(code => !["ENOENT", "EIO", "EACCES"].includes(code));
      expect(codes.length).toBeGreaterThan(MAX_FORGE_EXECUTION_FAILURE_CAUSES);
      let latest = failed;
      for (const code of codes.slice(0, MAX_FORGE_EXECUTION_FAILURE_CAUSES + 1)) {
        denied.failWith(code);
        latest = await f.workflow.resume(failed.id, f.placement);
        expect(latest).toMatchObject({ attemptId: failed.attemptId, status: "cleanup_failed" });
      }

      expect(latest.executionFailures?.launch).toEqual(denied.beforeCleanup?.launch);
      expect(failureCodes(latest.executionFailures?.cleanup)).toEqual(expect.arrayContaining(["EIO", "EACCES"]));
      expect(latest.executionFailures?.cleanup?.causes.length).toBeLessThanOrEqual(MAX_FORGE_EXECUTION_FAILURE_CAUSES);
      expect(latest.executionFailures?.cleanup).toMatchObject({ attemptId: failed.attemptId, occurredAt: denied.beforeCleanup!.cleanup!.occurredAt, truncated: true });
      expect((await f.store.read())[0]!.executionFailures).toEqual(latest.executionFailures);
      expect((await f.workflow.resume(failed.id, f.placement)).executionFailures).toEqual(latest.executionFailures);
      const [reconstructed] = (await f.reconstruct()).workers;
      expect(reconstructed!.executionFailures).toEqual(latest.executionFailures);
      expect(await f.tab(held.tabId)).toEqual(held);
      expect(f.terminals).toHaveLength(0);
    } finally {
      denied.restore();
      for (const tab of await f.tabs()) if (!tab.closed) await f.runtime.close(tab.tabId);
    }
  }, 15_000);

  it("keeps uncertain dispatch protected during Resume without retiring another reviewer", async () => {
    const f = await preparationFixture();
    fixtures.push(f);
    const control = await f.workflow.startReview(repository, 8, false, f.placement);
    expect(control.status, control.error).toBe("running");
    const controlBefore = await f.tab(control.tabId!);
    f.failNextPreparation("uncertain dispatch");
    const failed = await f.workflow.startReview(repository, 7, false, f.placement);
    expect(failed.status, failed.error).toBe("cleanup_failed");
    const [held] = (await f.tabs()).filter(tab => tab.workerId === failed.id);
    expect(held).toMatchObject({ closed: false, quiescent: false });
    expect(held!.preparationExecutions).toHaveLength(1);
    expect(held!.preparationExecutions[0]!.notDispatched).toBeUndefined();
    expect(await fs.readdir(held!.preparationExecutions[0]!.directory)).toEqual([]);

    const resumed = await f.workflow.resume(failed.id, f.placement);

    expect(resumed).toMatchObject({ id: failed.id, attemptId: failed.attemptId, status: "cleanup_failed" });
    expect(await f.tab(held!.tabId)).toEqual(held);
    expect(await f.tab(control.tabId!)).toEqual(controlBefore);
    expect(f.terminals).toHaveLength(1);
  }, 15_000);
});

async function preparationFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-preparation-recovery-"));
  try { return await createPreparationFixture(root); }
  catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function createPreparationFixture(root: string) {
  const dataDir = path.join(root, "data");
  const home = path.join(root, "codex-home");
  const origin = path.join(root, "origin.git");
  const source = path.join(root, "repository");
  const assistant = path.join(root, "codex.mjs");
  const pythonDirectory = path.join(root, "python");
  await fs.mkdir(path.join(home, "skills", ".system", "imagegen"), { recursive: true });
  await fs.writeFile(path.join(home, "skills", ".system", "imagegen", "SKILL.md"), "---\nname: imagegen\ndescription: Test fixture.\n---\nFixture only.\n");
  await fs.writeFile(path.join(home, "config.toml"), 'model = "gpt-6-astra"\n');
  await fs.writeFile(assistant, nativeConversationFixture, { mode: 0o700 });
  await fs.mkdir(pythonDirectory);
  await fs.mkdir(source);
  await git(root, ["init", "--bare", origin]);
  await git(source, ["init", "-b", "main"]);
  await git(source, ["config", "user.name", "Forge preparation fixture"]);
  await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await fs.writeFile(path.join(source, "README.md"), "Initial project.\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "TEST: initial project"]);
  const baseSha = await git(source, ["rev-parse", "HEAD"]);
  await git(source, ["remote", "add", "origin", origin]);
  await git(source, ["push", "origin", "main"]);
  await git(source, ["switch", "-c", "review-target"]);
  await fs.writeFile(path.join(source, "review.txt"), "Review this change.\n");
  await git(source, ["add", "review.txt"]);
  await git(source, ["commit", "-m", "TEST: review candidate"]);
  await git(source, ["push", "origin", "review-target"]);
  const change: ForgeChangeRequest = { number: 7, title: "Preparation recovery", body: "", url: "https://github.com/fixture/preparation/pull/7", state: "open", labels: [], author: "fixture", updatedAt: "", draft: false, headSha: await git(source, ["rev-parse", "HEAD"]), headBranch: "review-target", baseBranch: "main", baseSha, targetHeadSha: baseSha, merged: false, mergeable: true, requiresBaseUpdate: false, reviewReady: true, approved: false, unresolvedDiscussions: 0, linkedIssues: [], comments: [] };
  const unsupported = async (): Promise<never> => { throw new Error("Unexpected provider action in preparation recovery test."); };
  const provider: ForgeProvider = { listIssues: unsupported, listChangeRequests: unsupported, getIssue: unsupported, getChangeRequest: async number => ({ ...change, number }), getChangeRequestStatus: async number => ({ ...change, number }), getCiFailure: unsupported, findChangeRequestByBranch: unsupported, createChangeRequest: unsupported, updateChangeRequest: unsupported, postReview: unsupported, replyToDiscussion: unsupported, resolveDiscussion: unsupported, merge: unsupported };
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("CODEX_SQLITE_HOME", home);
  const env = { ...process.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home, CLOUDX_ASSISTANT_BIN: assistant, SHELL: "/bin/sh" };
  const paths = new PathPolicy([root]);
  const workspace = new WorkspaceLayoutStore(dataDir, paths);
  const catalog = new RulesSkillsCatalogService(dataDir);
  await catalog.saveTemplate({ id: "reviewer", name: "Reviewer", color: "green", ruleIds: [], skillIds: [] });
  const sources = new CodexStateSources(dataDir, env);
  const terminals: TerminalProcess[] = [];
  const nativeTerminals = new NodePtyTerminalProcessFactory();
  const factory: TerminalProcessFactory = { spawn: async (_command, _args, options) => {
    const terminal = await nativeTerminals.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    terminals.push(terminal);
    return terminal;
  } };
  const plugins = new PluginRegistry();
  plugins.register(new CodexTerminalPlugin(factory, undefined, dataDir, sources, env));
  plugins.register(new ForgePlugin(() => { throw new Error("Unexpected Forge hook."); }));
  const sessions = new SessionStore(plugins, paths, new TabContextService(dataDir), undefined, workspace, catalog);
  const conversations = new ForgeReviewConversation(dataDir, sessions);
  let nextFailure: Failure | undefined;
  let uncertainFailure: unknown;
  const uncertainPidPath = path.join(root, "uncertain-helper.pid");
  const runtimeDependencies: ForgeRuntimeDependencies = {
    sessions, workspace, workspaceCommands: new WorkspaceCommandService(sessions, workspace), rulesSkills: catalog, dataDir, pathPolicy: paths,
    isRepositoryTrusted: () => true,
    gitAccess: async () => ({ cloneUrl: "https://github.com/fixture/preparation.git", authorization: "Basic fixture-only" }),
    git: async (cwd, args, _signal, environment) => git(cwd, args.map(argument => argument === "https://github.com/fixture/preparation.git" ? origin : argument), environment),
    reviewConversations: { prepare: async (launch, options, signal) => {
      const failure = nextFailure;
      nextFailure = undefined;
      if (failure === "app-server cleanup failure") {
        const original = fs.readFile;
        let rejectedCompletion = false;
        const receipt = vi.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
          const content = await original(...args);
          if (!rejectedCompletion && String(args[0]).startsWith(path.join(dataDir, "forge-workers", "executions") + path.sep) && path.basename(String(args[0])) === "complete.json") {
            rejectedCompletion = true;
            throw Object.assign(new Error("private-cleanup-canary"), { code: "EIO" });
          }
          return content;
        }) as typeof fs.readFile);
        try { return await conversations.prepare({ ...launch, env: { ...launch.env, CLOUDX_FIXTURE_BAD_SQLITE: path.join(root, "private-launch-canary") } }, options, signal); }
        finally { receipt.mockRestore(); }
      }
      if (failure === "app-server cancellation") {
        const controller = new AbortController();
        const original = fs.readdir;
        const read = vi.spyOn(fs, "readdir").mockImplementation((async (...args: Parameters<typeof fs.readdir>) => {
          const entries = await original(...args);
          if (String(args[0]).startsWith(path.join(dataDir, "forge-workers", "executions") + path.sep)) controller.abort(new Error("Preparation cancelled before helper spawn."));
          return entries;
        }) as typeof fs.readdir);
        try { return await conversations.prepare(launch, options, controller.signal); }
        finally { read.mockRestore(); }
      }
      const failedEnv = failure ? { ...launch.env, PATH: pythonDirectory, CLOUDX_TOOL_PATH: pythonDirectory } : undefined;
      if (failure?.includes("rejected Python")) await fs.writeFile(path.join(pythonDirectory, "python3"), "rejected executable\n", { mode: 0o600 });
      if (failure === "uncertain dispatch") {
        const python = (await execute("python3", ["-c", "import os,sys; print(os.path.realpath(sys.executable))"])).stdout.trim();
        await fs.writeFile(path.join(pythonDirectory, "python3"), `#!${python}\nimport os\nwith open(${JSON.stringify(uncertainPidPath)}, "w") as marker: marker.write(str(os.getpid()))\nraise SystemExit(125)\n`, { mode: 0o700 });
      }
      if (failure === "uncertain dispatch") {
        try { return await conversations.prepare({ ...launch, env: failedEnv! }, options, signal); }
        catch (error) { uncertainFailure = error; throw error; }
      }
      if (failure?.startsWith("app-server")) return conversations.prepare({ ...launch, env: failedEnv! }, options, signal);
      const thread = await conversations.prepare(launch, options, signal);
      if (failure?.startsWith("CLI")) Object.assign(launch.env, failedEnv);
      return thread;
    } },
  };
  let runtime = new ForgeRuntime(runtimeDependencies);
  let store = new ForgeWorkflowStore(new PluginDataStore(dataDir));
  const createWorkflow = () => new ForgeWorkflowService({ runtime, store, reports: new ForgeWorkerReports(dataDir), provider: () => provider, settings: () => ({ repository, baseBranch: "main", workerTemplateId: "reviewer", reviewTemplateId: "reviewer", workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "max", maxRunMinutes: 1 }), notify: () => undefined, refreshPublicationCredentials: async () => undefined });
  let workflow = createWorkflow();
  const window = workspace.getActiveWindow();
  const placement = { windowId: window.id, paneId: window.layout.activePaneId };
  const tab = async (id: string): Promise<TabOwnership> => JSON.parse(await fs.readFile(path.join(dataDir, "forge-workers", "tabs", `${id}.json`), "utf8"));
  return {
    get workflow() { return workflow; }, get runtime() { return runtime; }, get store() { return store; }, placement, terminals, tab,
    durableRecords: async () => [...await durableRecords(dataDir, root), ...await durableRecords(home, root)],
    reconstruct: async () => {
      await workflow.dispose();
      store = new ForgeWorkflowStore(new PluginDataStore(dataDir));
      runtime = new ForgeRuntime(runtimeDependencies);
      workflow = createWorkflow();
      return workflow.dashboard();
    },
    tabs: async () => Promise.all((await fs.readdir(path.join(dataDir, "forge-workers", "tabs"))).map(file => tab(path.basename(file, ".json")))),
    failNextPreparation: (failure: Failure) => { nextFailure = failure; },
    advanceHead: async () => {
      await fs.appendFile(path.join(source, "review.txt"), "The current head still needs review.\n");
      await git(source, ["add", "review.txt"]);
      await git(source, ["commit", "-m", "TEST: advance review head"]);
      await git(source, ["push", "origin", "review-target"]);
      return change.headSha = await git(source, ["rev-parse", "HEAD"]);
    },
    dispose: async () => {
      try { await workflow.dispose(); }
      finally {
        await Promise.all(terminals.map(terminal => terminal.terminate()));
        if (uncertainFailure) {
          const pid = Number(await fs.readFile(uncertainPidPath, "utf8"));
          expect(Number.isInteger(pid) && pid > 0).toBe(true);
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
          const error = await sessions.dispose().then(() => undefined, error => error);
          expect(error).toBeInstanceOf(AggregateError);
          expect((error as AggregateError).errors).toHaveLength(1);
          expect((error as AggregateError).errors[0]).toBe(uncertainFailure);
        } else await sessions.dispose();
        await sources.dispose();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  };
}

function failureCodes(failure: NonNullable<ForgeWorker["executionFailures"]>["cleanup"]): string[] {
  return failure?.causes.flatMap(cause => cause.code ? [cause.code] : []) ?? [];
}

function denyRuntimeCompletion(fixture: Awaited<ReturnType<typeof preparationFixture>>, code: string) {
  const cleanupRuntime = fixture.runtime as unknown as { closeOwnedTab(tabId: string): Promise<void> };
  const close = cleanupRuntime.closeOwnedTab.bind(fixture.runtime);
  const read = JsonStateFile.prototype.read;
  let failure = Object.assign(new Error("private-runtime-cleanup-canary"), { code });
  let completionPath: string | undefined;
  let beforeCleanup: ForgeWorker["executionFailures"];
  let cleanupCalls = 0;
  const receipt = vi.spyOn(JsonStateFile.prototype, "read").mockImplementation(async function<T>(this: JsonStateFile): Promise<T | undefined> {
    if (this.filePath === completionPath) throw failure;
    return read.call(this) as Promise<T | undefined>;
  });
  const cleanup = vi.spyOn(cleanupRuntime, "closeOwnedTab").mockImplementation(async tabId => {
    cleanupCalls++;
    if (!completionPath) {
      const owned = await fixture.tab(tabId);
      completionPath = path.join(owned.preparationExecutions[0]!.directory, "complete.json");
      beforeCleanup = (await fixture.store.read()).find(worker => worker.id === owned.workerId)!.executionFailures;
    }
    return close(tabId);
  });
  let restored = false;
  return {
    get beforeCleanup() { return beforeCleanup; },
    get cleanupCalls() { return cleanupCalls; },
    failWith: (code: string) => { failure = Object.assign(new Error("private-runtime-cleanup-canary"), { code }); },
    restore: () => {
      if (restored) return;
      restored = true;
      receipt.mockRestore();
      cleanup.mockRestore();
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function durableRecords(directory: string, root: string): Promise<Array<{ path: string; content: string }>> {
  const records: Array<{ path: string; content: string }> = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) records.push(...await durableRecords(file, root));
    else if (entry.isFile()) records.push({ path: path.relative(root, file), content: await fs.readFile(file, "utf8") });
  }
  return records;
}

async function git(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execute("git", args, { cwd, env: { ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull }, timeout: 5_000 });
  return args.includes("-z") ? stdout : stdout.trim();
}

const nativeConversationFixture = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) { console.log('codex-cli 0.160.0'); process.exit(0); }
const saved = id => path.join(process.env.CODEX_SQLITE_HOME, 'sessions', id + '.json');
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'config/read') result = { config: { sqlite_home: process.env.CLOUDX_FIXTURE_BAD_SQLITE || process.env.CODEX_SQLITE_HOME } };
  else if (request.method === 'thread/start') {
    const thread = { id: randomUUID(), cwd: request.params.cwd, ephemeral: false };
    fs.mkdirSync(path.dirname(saved(thread.id)), { recursive: true });
    fs.writeFileSync(saved(thread.id), JSON.stringify(thread));
    result = { thread };
  } else if (request.method === 'thread/resume') result = { thread: JSON.parse(fs.readFileSync(saved(request.params.threadId), 'utf8')) };
  else if (request.method === 'thread/unsubscribe') result = { status: 'unsubscribed' };
  console.log(JSON.stringify({ id: request.id, result }));
}
`;
