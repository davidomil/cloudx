import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ForgeRepository, ForgeWorker } from "@cloudx/shared";
import { PathPolicy } from "../pathPolicy.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { ForgeRuntime, type ForgeRuntimeDependencies } from "./ForgeRuntime.js";
import { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { ForgeCredentials } from "./providers/ForgeCredentials.js";
import { ForgeHttpClient } from "./providers/ForgeHttpClient.js";
import { GitHubProvider } from "./providers/GitHubProvider.js";

const execute = promisify(execFile);
const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/cloudx" };
const cloneUrl = "https://github.com/fixture/cloudx.git";
const placement = { windowId: "window", paneId: "pane" };

async function git(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execute("git", args, {
    cwd,
    env: { ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    timeout: 10_000,
  });
  return args.includes("-z") ? stdout : stdout.trim();
}

async function conflictingPublishedIssue() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-conflict-admission-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git");
  const source = path.join(root, "source");
  const dataDir = path.join(root, "data");
  await fs.mkdir(source);
  await git(root, ["init", "--bare", origin]);
  await git(source, ["init", "-b", "main"]);
  await git(source, ["config", "user.name", "Forge Fixture"]);
  await git(source, ["config", "user.email", "forge-fixture@example.invalid"]);
  await fs.writeFile(path.join(source, "README.md"), "Original behavior\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "TEST: original target"]);
  await git(source, ["remote", "add", "origin", origin]);
  await git(source, ["push", "origin", "main"]);
  const metadataBase = await git(source, ["rev-parse", "HEAD"]);
  const gitCommands: string[][] = [];
  const runtime = new ForgeRuntime({
    dataDir,
    pathPolicy: new PathPolicy([root]),
    isRepositoryTrusted: () => true,
    gitAccess: async () => ({ cloneUrl, authorization: "Basic fixture-secret" }),
    git: async (cwd: string, args: string[], _signal?: AbortSignal, environment?: NodeJS.ProcessEnv) => {
      gitCommands.push([...args]);
      return git(cwd, args.map(argument => argument === cloneUrl && ["fetch", "push", "ls-remote"].includes(args[0]!) ? origin : argument), environment);
    },
    sessions: { listTabs: () => [], getTab: () => undefined },
    workspaceCommands: {},
    workspace: {},
    rulesSkills: {},
  } as unknown as ForgeRuntimeDependencies);
  const id = randomUUID();
  const workspace = { id, ...await runtime.prepareWorkspace({ id, expectedRepository: repository, baseBranch: "main", review: false }) };
  await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Published issue behavior\n");
  await git(workspace.worktreePath, ["add", "README.md"]);
  await git(workspace.worktreePath, ["commit", "-m", "TEST: published issue"]);
  const publishedHead = await runtime.publishBranch(workspace);
  await fs.writeFile(path.join(source, "README.md"), "New target behavior\n");
  await git(source, ["add", "README.md"]);
  await git(source, ["commit", "-m", "TEST: target advances"]);
  await git(source, ["push", "origin", "main"]);
  const targetHead = await git(source, ["rev-parse", "HEAD"]);
  await fs.writeFile(path.join(workspace.worktreePath, "unpublished.txt"), "Committed unpublished work\n");
  await git(workspace.worktreePath, ["add", "unpublished.txt"]);
  await git(workspace.worktreePath, ["commit", "-m", "TEST: unpublished work"]);
  const originalHead = await git(workspace.worktreePath, ["rev-parse", "HEAD"]);
  await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Uncommitted issue behavior\n");
  await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Keep diagnostic notes\n");
  const dirtyStatus = await git(workspace.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);

  const requests: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, options = {}) => {
    const pathname = new URL(String(url)).pathname;
    requests.push(pathname);
    const issue = {
      number: 321, title: "Preserve conflict recovery", body: "Keep the intended issue changes.", state: "open",
      html_url: "https://github.com/fixture/cloudx/issues/321", labels: [], user: { login: "fixture" }, updated_at: "2026-12-02T00:00:00Z",
    };
    if (pathname === "/repos/fixture/cloudx/issues/321") return Response.json(issue);
    if (pathname.endsWith("/comments") || pathname.endsWith("/reviews")) return Response.json([]);
    if (pathname === "/repos/fixture/cloudx/pulls/316") return Response.json({
      ...issue, number: 316, html_url: "https://github.com/fixture/cloudx/pull/316", draft: false, merged: false,
      head: { sha: publishedHead, ref: workspace.branch, repo: { full_name: repository.projectPath } },
      base: { sha: metadataBase, ref: "main", repo: { full_name: repository.projectPath } },
    });
    if (pathname === "/repos/fixture/cloudx/git/ref/heads/main") return Response.json({
      ref: "refs/heads/main", object: { type: "commit", sha: targetHead },
    });
    if (pathname === "/graphql" && options.method === "POST") return Response.json({ data: { repository: { pullRequest: {
      number: 316, state: "OPEN", merged: false, headRefOid: publishedHead, headRefName: workspace.branch,
      baseRefName: "main", baseRefOid: metadataBase,
      closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      reviewDecision: null, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY",
      headRef: { target: { oid: publishedHead, statusCheckRollup: { state: "SUCCESS" } } },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } });
    throw new Error(`Unexpected fixture request: ${options.method ?? "GET"} ${pathname}`);
  });
  const credentials = new ForgeCredentials(repository, async () => ({ kind: "token", token: "fixture-token" }), fetcher);
  const provider = new GitHubProvider(new ForgeHttpClient(repository, credentials, fetcher));
  const now = new Date().toISOString();
  const worker: ForgeWorker = {
    ...workspace, kind: "issue", number: 321, title: "Preserve conflict recovery", repository, baseBranch: "main",
    templateId: "worker", status: "awaiting_review", autoPost: false, startedAt: now, updatedAt: now, placement,
    changeNumber: 316, changeUrl: "https://github.com/fixture/cloudx/pull/316", headSha: publishedHead, publicationState: "created",
    ciRepair: { phase: "blocked", attempts: 2, attemptedHeads: [metadataBase, publishedHead], reason: "Automatic repair budget is exhausted." },
  };
  const store = new ForgeWorkflowStore(new PluginDataStore(dataDir));
  await store.write([worker]);
  const reports = new ForgeWorkerReports(dataDir);
  const launch = vi.spyOn(runtime, "launch").mockResolvedValue("conflict-tab");
  vi.spyOn(runtime, "isActive").mockReturnValue(true);
  vi.spyOn(runtime, "close").mockResolvedValue(undefined);
  vi.spyOn(runtime, "readTurnCompletion").mockImplementation(async (workerId, attemptId) => ({
    workerId, attemptId, threadId: "preserved-thread", turnId: `turn-${attemptId}`, status: "running",
  }));
  const service = new ForgeWorkflowService({
    runtime, store, reports, provider: () => provider,
    refreshPublicationCredentials: async () => {},
    settings: () => ({ repository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "review",
      workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "max", maxRunMinutes: 60 }),
    notify: vi.fn(),
  });
  onTestFinished(async () => { await service.dispose(); await store.releaseWriter(); });
  return { runtime, service, reports, launch, store, worker, workspace, origin, dataDir, requests, gitCommands,
    metadataBase, targetHead, publishedHead, originalHead, dirtyStatus };
}

describe("Conflict recovery admission across GitHub and the owned Git checkout", () => {
  async function savedCiRecovery(prepared = true) {
    const f = await conflictingPublishedIssue();
    const checkpoint = prepared ? await f.runtime.prepareIssueRebase(f.workspace, f.publishedHead, "main")
      : { originalHeadSha: f.originalHead, targetHeadSha: f.targetHead };
    f.worker.status = "paused";
    f.worker.pendingContinuation = { id: randomUUID(), message: "Keep the saved CI investigation and resolve the branch first.", ciRepair: true };
    f.worker.ciRepair!.manual = true;
    f.worker.rebaseRecovery = { ...checkpoint, expectedHeadSha: f.publishedHead, branch: f.workspace.branch,
      baseBranch: "main", phase: "resolving", launch: { repository, changeNumber: 316, state: "prepared" } };
    await f.store.write([f.worker]);
    return f;
  }

  it("resumes the saved Git checkpoint before pending CI repair while retaining original refs and dirty work", async () => {
    const f = await savedCiRecovery();
    const running = await f.service.resume(f.worker.id, placement);
    expect(running).toMatchObject({ status: "running", ciRepair: f.worker.ciRepair,
      rebaseRecovery: { originalHeadSha: f.originalHead, targetHeadSha: f.targetHead, launch: { state: "dispatched" } } });
    expect(f.launch).toHaveBeenCalledOnce();
    const context = JSON.parse(await fs.readFile(path.join(f.dataDir, "forge-reports", `${running.attemptId}.context.json`), "utf8"));
    expect(context.manualContinuation.message).toBe(f.worker.pendingContinuation!.message);
    expect(context.ciRepair).toBeUndefined();
    expect(f.launch.mock.calls[0]![0].prompt).not.toContain("CI repair attempt");
    expect(await git(f.workspace.worktreePath, ["rev-parse", `refs/cloudx/before-rebase/${f.originalHead}`])).toBe(f.originalHead);
    expect(await git(f.workspace.worktreePath, ["rev-parse", `refs/cloudx/rebase-targets/${f.targetHead}`])).toBe(f.targetHead);
    expect(await git(f.workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(f.originalHead);
    expect(await git(f.origin, ["rev-parse", f.workspace.branch])).toBe(f.publishedHead);
    expect(await git(f.workspace.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toBe(f.dirtyStatus);
    expect(f.gitCommands.filter(args => args[0] === "fetch")).toHaveLength(2);
    await Promise.all([f.service.poll(), f.service.poll()]);
    await expect(f.service.resume(f.worker.id, placement)).rejects.toThrow(/waiting to resume/);
    expect(f.launch).toHaveBeenCalledOnce();
  });

  it.each((["original", "target"] as const).flatMap(ref => ["changed", "missing"].map(state => ({ ref, state }))))("fences a $state saved $ref Git ref before pending CI recovery", async ({ ref, state }) => {
    const f = await savedCiRecovery();
    const name = ref === "original" ? `refs/cloudx/before-rebase/${f.originalHead}` : `refs/cloudx/rebase-targets/${f.targetHead}`;
    await git(f.workspace.worktreePath, state === "changed" ? ["update-ref", name, f.metadataBase] : ["update-ref", "-d", name]);
    const resumed = await f.service.resume(f.worker.id, placement);
    expect(resumed).toMatchObject({ status: "failed", ciRepair: f.worker.ciRepair,
      pendingContinuation: f.worker.pendingContinuation, rebaseRecovery: f.worker.rebaseRecovery,
      error: expect.any(String) });
    expect(f.launch).not.toHaveBeenCalled();
    if (state === "changed") expect(await git(f.workspace.worktreePath, ["rev-parse", name])).toBe(f.metadataBase);
    else await expect(git(f.workspace.worktreePath, ["show-ref", "--verify", name])).rejects.toMatchObject({ code: 128 });
    expect(await git(f.workspace.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toBe(f.dirtyStatus);
  });

  it("does not recreate a missing owned checkpoint to resume a saved CI recovery", async () => {
    const f = await savedCiRecovery(false);
    const commands = f.gitCommands.length;
    const resumed = await f.service.resume(f.worker.id, placement);
    expect(resumed).toMatchObject({ status: "failed", ciRepair: f.worker.ciRepair,
      pendingContinuation: f.worker.pendingContinuation, rebaseRecovery: f.worker.rebaseRecovery,
      error: expect.stringContaining("existing owned recovery checkpoint") });
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.gitCommands.slice(commands).some(args => ["fetch", "update-ref", "push", "rebase"].includes(args[0]!))).toBe(false);
    expect(await git(f.workspace.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toBe(f.dirtyStatus);
  });

  it("continues once on the exact target ref when PR base metadata is old, preserving unpublished and dirty work", async () => {
    const f = await conflictingPublishedIssue();
    const message = "Continue the original issue and preserve the prior resolution decisions.";

    const running = await f.service.continueWorker(f.worker.id, message, placement);

    expect(running).toMatchObject({ id: f.worker.id, status: "running", worktreePath: f.workspace.worktreePath,
      headSha: f.publishedHead, ciRepair: f.worker.ciRepair,
      rebaseRecovery: { expectedHeadSha: f.publishedHead, originalHeadSha: f.originalHead, targetHeadSha: f.targetHead, phase: "resolving" } });
    expect(running.error).toBeUndefined();
    expect(running.pendingContinuation).toBeUndefined();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: f.worker.id, attemptId: running.attemptId,
      worktreePath: f.workspace.worktreePath, preserveConversation: true }), expect.any(AbortSignal));
    const context = JSON.parse(await fs.readFile(path.join(f.dataDir, "forge-reports", `${running.attemptId}.context.json`), "utf8"));
    expect(context).toMatchObject({ manualContinuation: { message }, change: { baseSha: f.metadataBase, targetHeadSha: f.targetHead },
      rebaseRecovery: { expectedHeadSha: f.publishedHead, originalHeadSha: f.originalHead, targetHeadSha: f.targetHead } });
    expect(f.launch.mock.calls[0]![0].prompt).toContain(`Rebase onto the pinned fetched target ${f.targetHead}`);
    expect(await git(f.workspace.worktreePath, ["rev-parse", "refs/cloudx/rebase-target"])).toBe(f.targetHead);
    expect(await git(f.workspace.worktreePath, ["rev-parse", `refs/cloudx/rebase-targets/${f.targetHead}`])).toBe(f.targetHead);
    expect(await git(f.workspace.worktreePath, ["rev-parse", `refs/cloudx/before-rebase/${f.originalHead}`])).toBe(f.originalHead);
    await expect(git(f.workspace.worktreePath, ["merge-tree", "--write-tree", f.publishedHead, f.targetHead])).rejects.toMatchObject({ code: 1 });
    expect(await git(f.workspace.worktreePath, ["rev-parse", "HEAD"])).toBe(f.originalHead);
    expect(await git(f.origin, ["rev-parse", f.workspace.branch])).toBe(f.publishedHead);
    expect(await git(f.workspace.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toBe(f.dirtyStatus);
    expect(await fs.readFile(path.join(f.workspace.worktreePath, "README.md"), "utf8")).toBe("Uncommitted issue behavior\n");
    expect(await fs.readFile(path.join(f.workspace.worktreePath, "notes.txt"), "utf8")).toBe("Keep diagnostic notes\n");
    expect(f.requests).toContain("/repos/fixture/cloudx/git/ref/heads/main");
    const prepared = JSON.parse(await fs.readFile(path.join(f.dataDir, "forge-workers", "workspaces", `${f.worker.id}.json`), "utf8"));
    expect(prepared.issueRebase).toMatchObject({ expectedHeadSha: f.publishedHead, originalHeadSha: f.originalHead, targetHeadSha: f.targetHead });
    const mutations = f.gitCommands.filter(args => ["push", "reset", "clean", "rebase"].includes(args[0]!));
    expect(mutations.map(args => args[0])).toEqual(["push"]);

    await Promise.all([f.service.poll(), f.service.poll()]);
    await expect(f.service.continueWorker(f.worker.id, message, placement)).rejects.toThrow("Pause this worker");
    expect(f.launch).toHaveBeenCalledOnce();
  });
});
