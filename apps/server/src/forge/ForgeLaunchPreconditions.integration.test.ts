import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { ForgeChangeRequest } from "@cloudx/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { ClaudeSettingsService } from "../agents/claude/ClaudeSettingsService.js";
import type { ConfigService } from "../configService.js";
import { TabContextService } from "../context/TabContextService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { CodexStateSources } from "../plugins/CodexStateSources.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { ForgePlugin } from "../plugins/ForgePlugin.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { RulesSkillsCatalogService } from "../rulesSkills/RulesSkillsCatalogService.js";
import { SessionStore } from "../sessionStore.js";
import { WorkspaceCommandService } from "../workspace/WorkspaceCommandService.js";
import { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import type { ForgeProvider } from "./providers/ForgeProvider.js";
import { ForgeRuntime } from "./ForgeRuntime.js";
import { ForgeSettingsService } from "./ForgeSettingsService.js";
import { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";

const execute = promisify(execFile);
const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "fixture/preconditions" };
const fixtures: Awaited<ReturnType<typeof preconditionFixture>>[] = [];

afterEach(async () => {
  try { for (const fixture of fixtures.splice(0)) await fixture.dispose(); }
  finally { vi.restoreAllMocks(); }
});

describe.skipIf(process.platform !== "linux")("First Forge launch precondition actions", () => {
  it.each(["workerTemplateId", "reviewTemplateId", "workerModel", "reviewModel"])("preserves the existing action for absent %s before allocating a worker", async key => {
    const f = await fixture();
    delete f.configuration[key];

    await expect(f.workflow.startReview(repository, 7, false, f.placement)).rejects.toThrow(`Configure ${key} in Forge settings.`);

    expect(await f.store.read()).toEqual([]);
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.provider.getChangeRequest).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it.each([
    { label: "unaccepted bypass warning", reason: "claude_bypass_consent", native: {}, action: /Accept.*bypass.*warning.*Settings.*Claude/iu },
    { label: "disabled bypass policy", reason: "claude_bypass_disabled", native: { skipDangerousModePermissionPrompt: true, permissions: { disableBypassPermissionsMode: "disable" } }, action: /native Claude policy.*owner.*permissions\.disableBypassPermissionsMode.*settings\.json.*Resume/iu },
  ])("preserves the first-launch action for Claude's $label without starting Claude", async ({ native, action, reason }) => {
    const f = await fixture();
    await fs.writeFile(f.claudeSettingsPath, JSON.stringify(native));

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);

    expect(failed.status).toBe("failed");
    expect(f.launch).toHaveBeenCalledOnce();
    expect(f.claudeSettings.read).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(failed.executionFailures?.launch).toMatchObject({ precondition: reason });
    expect(failed.executionFailures?.cleanup).toBeUndefined();
    const records = await f.tabRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ workerId: failed.id, attemptId: failed.attemptId, closed: true, quiescent: true, preparationExecutions: [] });
    expect(failed.error).toMatch(action);
    await f.workflow.dispose();
    const restarted = f.restart();
    const retained = (await restarted.dashboard()).workers[0]!;
    expect(retained.error).toBe(failed.error);
    expect(retained.executionFailures).toEqual(failed.executionFailures);
    expect((await f.store.read())[0]!.error).toBe(failed.error);
  });

  it("directs disabled-bypass recovery to the native policy owner after CloudX preference changes leave it blocked", async () => {
    const f = await fixture();
    const native = { skipDangerousModePermissionPrompt: false, permissions: { disableBypassPermissionsMode: "disable" } };
    await fs.writeFile(f.claudeSettingsPath, JSON.stringify(native));
    const current = await f.claudeSettings.read();
    const saved = await f.claudeSettings.update({ expectedRevision: current.revision, permissionMode: "manual" });
    expect(saved).toMatchObject({ permissionMode: "manual", bypassDisabled: true });
    await expect(f.claudeSettings.update({ expectedRevision: saved.revision, permissions: {} } as never))
      .rejects.toThrow("Invalid Claude settings update");

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);
    expect(failed.executionFailures?.launch?.precondition).toBe("claude_bypass_disabled");
    expect(f.spawn).not.toHaveBeenCalled();

    await fs.writeFile(f.claudeSettingsPath, JSON.stringify({ ...native, permissions: {} }));
    expect((await f.claudeSettings.read()).bypassDisabled).toBe(false);
    const resumed = await f.workflow.resume(failed.id, f.placement);

    expect(resumed).toMatchObject({ id: failed.id, worktreePath: failed.worktreePath });
    expect(resumed.attemptId).not.toBe(failed.attemptId);
    expect(resumed.executionFailures?.launch?.precondition).toBe("claude_bypass_consent");
    expect(resumed.error).toMatch(/Accept.*bypass.*warning.*Settings.*Claude/iu);
    expect(f.spawn).not.toHaveBeenCalled();
    expect(failed.error).toMatch(/native Claude policy.*owner.*permissions\.disableBypassPermissionsMode.*settings\.json.*Resume/iu);
    expect(failed.error).not.toContain("Settings → Claude");
    expect(failed.error).not.toContain(f.claudeSettingsPath);
  });

  it("preserves a bounded action when the selected personality template was removed before the first launch", async () => {
    const f = await fixture();
    f.configuration.reviewTemplateId = "private-deleted-template-id";

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);

    expect(failed.status).toBe("failed");
    expect(f.launch).toHaveBeenCalledOnce();
    expect(f.claudeSettings.read).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
    expect(await f.tabRecords()).toEqual([]);
    expect(failed.error).toMatch(/Restore.*template.*Rules.*Skills/iu);
    expect(failed.error).not.toContain("private-deleted-template-id");
    expect(failed.executionFailures?.launch).toMatchObject({ precondition: "personality_template_missing" });
    expect(JSON.stringify(failed.executionFailures)).not.toContain("private-deleted-template-id");
    expect((await f.store.read())[0]!.error).toBe(failed.error);

    await f.restoreTemplate("private-deleted-template-id");
    const resumed = await f.workflow.resume(failed.id, f.placement);

    expect(resumed.id).toBe(failed.id);
    expect(resumed.worktreePath).toBe(failed.worktreePath);
    expect(resumed.attemptId).not.toBe(failed.attemptId);
    expect(resumed.error).toMatch(/Accept.*bypass.*warning.*Settings.*Claude/iu);
    expect(f.launch).toHaveBeenCalledTimes(2);
    expect(f.claudeSettings.read).toHaveBeenCalledOnce();
    expect(f.spawn).not.toHaveBeenCalled();
  });

  it("redacts an unknown first-launch preparation error instead of treating it as a known action", async () => {
    const f = await fixture();
    f.readClaudeSettings.mockRejectedValueOnce(Object.assign(new Error("private token from arbitrary settings failure"), { reason: "claude_bypass_consent" }));

    const failed = await f.workflow.startReview(repository, 7, false, f.placement);

    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("Worker launch failed. Inspect the retained launch diagnostic, then Resume.");
    expect(failed.executionFailures?.launch?.precondition).toBeUndefined();
    expect(JSON.stringify(await f.store.read())).not.toContain("private token");
    expect(f.spawn).not.toHaveBeenCalled();
  });
});

async function fixture() {
  const f = await preconditionFixture();
  fixtures.push(f);
  return f;
}

async function preconditionFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-forge-precondition-"));
  const dataDir = path.join(root, "data");
  const source = path.join(root, "source");
  const origin = path.join(root, "origin.git");
  const providerHome = path.join(root, ".claude");
  await fs.mkdir(source);
  await fs.mkdir(providerHome);
  await git(root, ["init", "--bare", origin]);
  await git(source, ["init", "-b", "main"]);
  await git(source, ["config", "user.name", "Forge precondition fixture"]);
  await git(source, ["config", "user.email", "fixture@example.invalid"]);
  await fs.writeFile(path.join(source, "README.md"), "Review the initial project.\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "TEST: first-launch fixture"]);
  await git(source, ["remote", "add", "origin", origin]);
  await git(source, ["push", "origin", "main"]);
  const head = await git(source, ["rev-parse", "HEAD"]);
  const change: ForgeChangeRequest = { number: 7, title: "First-launch preconditions", body: "", url: "https://github.com/fixture/preconditions/pull/7", state: "open", labels: [], author: "fixture", updatedAt: "", draft: false,
    headSha: head, headBranch: "main", baseBranch: "main", baseSha: head, targetHeadSha: head, merged: false, mergeable: true, requiresBaseUpdate: false, reviewReady: true, approved: false, unresolvedDiscussions: 0, linkedIssues: [], comments: [] };
  const unsupported = async (): Promise<never> => { throw new Error("Unexpected provider mutation in precondition fixture."); };
  const provider: ForgeProvider = { listIssues: unsupported, listChangeRequests: unsupported, getIssue: unsupported,
    getChangeRequest: vi.fn(async () => ({ ...change })), getChangeRequestStatus: async () => ({ ...change }), getCiFailure: unsupported,
    findChangeRequestByBranch: unsupported, createChangeRequest: unsupported, updateChangeRequest: unsupported, postReview: unsupported,
    replyToDiscussion: unsupported, resolveDiscussion: unsupported, merge: unsupported };
  const configuration: Record<string, unknown> = { ...repository, baseBranch: "main", workerTemplateId: "reviewer", reviewTemplateId: "reviewer",
    workerModel: "claude-opus-5-5", reviewModel: "claude-opus-5-5", workerReasoningEffort: "high", reviewReasoningEffort: "high", maxRunMinutes: 1 };
  const settings = new ForgeSettingsService({ getPluginConfig: () => configuration } as unknown as ConfigService, {
    credential: () => ({ kind: "token", token: "fixture-only" }), workerAuthors: () => [],
  });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: providerHome };
  const accounts = new AgentAccountStore(dataDir, env);
  const claudeSettings = new ClaudeSettingsService(dataDir, () => providerHome, env);
  const read = vi.spyOn(claudeSettings, "read");
  const spawn = vi.fn(async (): Promise<never> => { throw new Error("Preconditions must reject before native process creation."); });
  const paths = new PathPolicy([root]);
  const workspace = new WorkspaceLayoutStore(dataDir, paths);
  const catalog = new RulesSkillsCatalogService(dataDir);
  await catalog.saveTemplate({ id: "reviewer", name: "Reviewer", color: "green", ruleIds: [], skillIds: [] });
  const plugins = new PluginRegistry();
  plugins.register(new CodexTerminalPlugin({ spawn }, undefined, dataDir, new CodexStateSources(dataDir, env), env, { accounts, claudeSettings }));
  plugins.register(new ForgePlugin(() => { throw new Error("Unexpected Forge hook."); }));
  const sessions = new SessionStore(plugins, paths, new TabContextService(dataDir), undefined, workspace, catalog);
  const runtime = new ForgeRuntime({ sessions, workspace, workspaceCommands: new WorkspaceCommandService(sessions, workspace), rulesSkills: catalog, dataDir, pathPolicy: paths,
    isRepositoryTrusted: () => true,
    gitAccess: async () => ({ cloneUrl: "https://github.com/fixture/preconditions.git", authorization: "Basic fixture-only" }),
    git: (cwd, args, _signal, environment) => git(cwd, args.map(argument => argument === "https://github.com/fixture/preconditions.git" ? origin : argument), environment) });
  const launch = vi.spyOn(runtime, "launch");
  const store = new ForgeWorkflowStore(new PluginDataStore(dataDir));
  const dependencies = { runtime, store, reports: new ForgeWorkerReports(dataDir), provider: () => provider, settings: () => settings.settings(), notify: () => undefined, refreshPublicationCredentials: async () => undefined };
  const workflows = [new ForgeWorkflowService(dependencies)];
  const window = workspace.getActiveWindow();
  return {
    workflow: workflows[0]!, store, configuration, provider, spawn, launch, claudeSettings, readClaudeSettings: read,
    claudeSettingsPath: path.join(providerHome, "settings.json"),
    placement: { windowId: window.id, paneId: window.layout.activePaneId },
    restoreTemplate: (id: string) => catalog.saveTemplate({ id, name: "Restored reviewer", color: "green", ruleIds: [], skillIds: [] }),
    restart: () => { const workflow = new ForgeWorkflowService(dependencies); workflows.push(workflow); return workflow; },
    tabRecords: async (): Promise<Array<Record<string, unknown>>> => {
      const directory = path.join(dataDir, "forge-workers", "tabs");
      try { return await Promise.all((await fs.readdir(directory)).map(async file => JSON.parse(await fs.readFile(path.join(directory, file), "utf8")))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    },
    dispose: async () => {
      try { for (const workflow of workflows) await workflow.dispose(); }
      finally { await sessions.dispose(); await store.releaseWriter(); await fs.rm(root, { recursive: true, force: true }); }
    },
  };
}

async function git(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  return (await execute("git", args, { cwd, env: { ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } })).stdout.trim();
}
