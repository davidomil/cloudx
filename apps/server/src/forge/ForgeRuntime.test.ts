import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { create as createTar, extract as extractTar } from "tar";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError, PluginSessionNotStartedError, PluginSessionOwnershipError } from "@cloudx/plugin-api";
import type { AgentOwner, DirectoryOwnershipPreview, DirectoryOwnershipReconciliation, ForgeChangeRequest, ForgeReviewRevision, ForgeTurnCompletion, ForgeWorker, WorkspaceTab } from "@cloudx/shared";

import { PathPolicy } from "../pathPolicy.js";
import { TabContextService } from "../context/TabContextService.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { ForgeDiagnosticPersistenceError } from "./ForgeExecution.js";
import { TerminalSupervisor } from "../terminal/TerminalSupervisor.js";
import { ForgeCheckoutEvidence } from "./ForgeCheckoutEvidence.js";
import { RetainedSnapshotFixture } from "./fixtures/RetainedSnapshotFixture.js";
import { ForgeExecutionRecovery } from "./ForgeExecution.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { WorkspaceCleanupService } from "../workspace/WorkspaceCleanupService.js";
import * as filesystemEvidence from "../filesystemIdentity.js";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import type { ConfigService } from "../configService.js";
import { AppServerOwnershipError } from "../appServer/OwnedAppServerTransport.js";
import type { ForgeLogger } from "./ForgeLog.js";
import type { ReviewConversationBinding } from "./ForgeReviewConversation.js";
import { ForgeSettingsService } from "./ForgeSettingsService.js";
import { ForgeWorkflowService, type ForgeWorkflowDependencies } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { ForgeWorkerHistoryStore } from "./ForgeWorkerHistoryStore.js";
import { BlackboardService } from "../cooperation/BlackboardService.js";
import {
  ForgeRuntime,
  ForgeBranchConflictError,
  ForgeCompletedRewriteError,
  ForgeHandoffError,
  assertForgeOrigin,
  type ForgeRuntimeDependencies,
  type ForgeWorkspace,
  type ForgeContinuationPublication,
} from "./ForgeRuntime.js";

const execute = promisify(execFile);
let root: string;
let repositoryPath: string;
let origin: string;
let headSha: string;
let runtime: ForgeRuntime;
let retainedSnapshotFixture: RetainedSnapshotFixture | undefined;
let fixtureProofTeardown: (() => Promise<void>) | undefined;
const appServerSessionStores: SessionStore[] = [];
const codingModel = { model: "gpt-6-astra", reasoningEffort: "xhigh" as const };
const expectedRepository = {
  provider: "github" as const,
  apiUrl: "https://api.github.com",
  projectPath: "cloudx/test",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitWithEnvironment(cwd, args);
}

async function gitWithEnvironment(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execute("git", args, {
      cwd,
      env: {
        ...process.env,
        ...environment,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      timeout: 10_000,
    });
  return args.includes("-z") ? stdout : stdout.trim();
}

function dependencies({ trustRepository = true } = {}): ForgeRuntimeDependencies {
  const fixtureRoot = root;
  const fixtureOrigin = origin;
  const contextSessions = new SessionStore(new PluginRegistry(), new PathPolicy([fixtureRoot]), new TabContextService(path.join(fixtureRoot, "context")));
  appServerSessionStores.push(contextSessions);
  return {
    isRepositoryTrusted: vi.fn(() => trustRepository),
    gitAccess: vi.fn(async () => ({
      cloneUrl: "https://github.com/cloudx/test.git",
      authorization: "Basic fixture-secret",
    })),
    git: async (cwd, args, _signal, environment) =>
      gitWithEnvironment(
        cwd,
        args.map((argument) =>
          argument === "https://github.com/cloudx/test.git" &&
          ["fetch", "push", "ls-remote"].includes(args[0]!)
            ? fixtureOrigin
            : argument,
        ),
        environment,
      ),
    dataDir: path.join(fixtureRoot, "data"),
    pathPolicy: new PathPolicy([fixtureRoot]),
    sessions: {
      withAppServerContext: contextSessions.withAppServerContext.bind(contextSessions),
      getTab: vi.fn(),
      getSession: vi.fn(() => ({ attachTerminal: async () => ({ screen: { data: "Saved terminal output", cols: 100, rows: 30 }, dispose() {} }) }) as unknown as ReturnType<ForgeRuntimeDependencies["sessions"]["getSession"]>),
      getContextDirectory: vi.fn(),
      listTabs: vi.fn(() => []),
      executePluginAction: vi.fn(async () => ({})),
      discardPreparedTab: vi.fn(async () => undefined),
      getActiveTabId: vi.fn(),
    },
    workspaceCommands: { createTab: vi.fn() },
    workspace: { state: vi.fn() },
    rulesSkills: {
      list: vi.fn(async () => ({
        templates: [
          {
            id: "worker",
            name: "Worker",
            color: "green" as const,
            ruleIds: [],
            skillIds: [],
          },
        ],
        rules: [],
        skills: [],
        systemRules: [],
        systemSkills: [],
      })),
    },
  };
}

async function prepare(
  id = "issue-1",
  review = false,
): Promise<ForgeWorkspace> {
  const workspace = await runtime.prepareWorkspace({
    id,
    expectedRepository,
    baseBranch: "main",
    review,
    ...(review ? { headSha, baseSha: headSha } : {}),
  });
  return { id, ...workspace };
}

function workerTab(workspace: ForgeWorkspace): WorkspaceTab {
  return {
    id: "codex-1",
    pluginId: "codex-terminal",
    ownerPluginId: "forge",
    title: "Worker",
    cwd: workspace.worktreePath,
    status: "running",
    indicator: {
      color: "green",
      label: "Running",
      updatedAt: new Date().toISOString(),
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pluginMetadata: { "forge-workers": { workerId: workspace.id } },
  };
}

async function createWorkerContext(deps: ForgeRuntimeDependencies, tab: WorkspaceTab): Promise<string> {
  const directory = path.join(deps.dataDir, "context", tab.id);
  await fs.mkdir(directory, { recursive: true });
  tab.contextPath = path.join(directory, "context.md");
  await fs.writeFile(tab.contextPath, "Worker context");
  const stat = await fs.stat(directory, { bigint: true });
  vi.mocked(deps.sessions.getContextDirectory).mockReturnValue({ path: directory, ino: stat.ino.toString(), dev: stat.dev.toString() });
  return directory;
}

function conversationBinding(tabId = "review-tab-1", home = path.join(root, "shared-codex")): ReviewConversationBinding {
  const stat = statSync(home, { bigint: true });
  const view = path.join(root, "data", "codex-launches", tabId);
  const viewStat = statSync(view, { bigint: true });
  return {
    source: { sourceId: "shared", home, dev: stat.dev.toString(), ino: stat.ino.toString() },
    sqliteHome: { path: home, dev: stat.dev.toString(), ino: stat.ino.toString() },
    originView: { path: view, dev: viewStat.dev.toString(), ino: viewStat.ino.toString() },
    threadId: "01a08470-d118-7b72-b1df-439e72e5c744", creating: false,
  };
}

function installReviewTabs(deps: ForgeRuntimeDependencies, workspace: ForgeWorkspace, home = path.join(root, "shared-codex")) {
  const tabs = new Map<string, WorkspaceTab>();
  const resumedIds: string[] = [];
  let lastTab: WorkspaceTab;
  vi.mocked(deps.sessions.listTabs).mockImplementation(() => [...tabs.values()]);
  vi.mocked(deps.sessions.getTab).mockImplementation(id => tabs.get(id)!);
  vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async id => { tabs.delete(id); });
  vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
    const tab = { ...workerTab(workspace), id: `review-tab-${vi.mocked(deps.workspaceCommands.createTab).mock.calls.length}` };
    lastTab = tab;
    tabs.set(tab.id, tab);
    await createWorkerContext(deps, tab);
    const launch = path.join(deps.dataDir, "codex-launches", tab.id);
    await fs.mkdir(launch, { recursive: true });
    for (const name of ["sessions", "archived_sessions"]) {
      await fs.mkdir(path.join(home, name), { recursive: true });
      await fs.symlink(path.join(home, name), path.join(launch, name));
    }
    await fs.writeFile(path.join(launch, ".cloudx-source.json"), JSON.stringify({ version: 1, ...conversationBinding(tab.id, home).source }));
    await fs.writeFile(path.join(launch, "config.toml"), "Generated worker configuration");
    await fs.writeFile(path.join(launch, "auth.json"), "Private disposable authentication");
    try {
      resumedIds.push(await options!.prepareAgentSession!({ tabId: tab.id, cwd: tab.cwd, command: "/configured/codex", configurationArgs: [], env: {} }));
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    } catch (error) {
      tabs.delete(tab.id);
      throw error;
    }
  });
  const request = { id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Review the next commit.", windowId: "window", paneId: "pane" };
  return { request, resumedIds, lastTab: () => lastTab!, launchPath: () => path.join(deps.dataDir, "codex-launches", lastTab.id) };
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-forge-runtime-"));
  repositoryPath = path.join(root, "repository");
  origin = path.join(root, "origin.git");
  await fs.mkdir(repositoryPath);
  await git(root, "init", "--bare", origin);
  await git(repositoryPath, "init", "-b", "main");
  await git(repositoryPath, "config", "user.name", "Forge Test");
  await git(
    repositoryPath,
    "config",
    "user.email",
    "forge-test@example.invalid",
  );
  await fs.writeFile(
    path.join(repositoryPath, "README.md"),
    "Initial content\n",
  );
  await git(repositoryPath, "add", "README.md");
  await git(repositoryPath, "commit", "-m", "TEST: initial commit");
  await git(repositoryPath, "remote", "add", "origin", origin);
  await git(repositoryPath, "push", "origin", "main");
  headSha = await git(repositoryPath, "rev-parse", "HEAD");
  runtime = new ForgeRuntime(dependencies());
});

afterEach(async ({ task }) => {
  const owned = retainedSnapshotFixture;
  const proofTeardown = fixtureProofTeardown;
  retainedSnapshotFixture = undefined;
  fixtureProofTeardown = undefined;
  try {
    for (const sessions of appServerSessionStores.splice(0)) await sessions.dispose();
    await proofTeardown?.();
    if (owned) await owned.close(task.result?.state);
    else await fs.rm(root, { recursive: true, force: true });
  } finally {
    vi.unstubAllEnvs();
  }
});

function captureRuntimeLogs() {
  const records: Record<string, unknown>[] = [];
  const write = (fields: Record<string, unknown>) => { records.push(fields); };
  const logger: ForgeLogger = { debug: vi.fn(write), info: vi.fn(write), warn: vi.fn(write), error: vi.fn(write) };
  return { logger, records };
}

describe("Retained snapshot fixture lifecycle", () => {
  const releaseGates: (() => void)[] = [];

  function gate() {
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    releaseGates.push(release);
    return { waiting, release };
  }

  async function fixture(options: { drainMs?: number } = {}) {
    const directory = path.join(root, "owned-fixture");
    await fs.mkdir(directory);
    const cancellation = new AbortController();
    const owned = new RetainedSnapshotFixture(directory, cancellation.signal, { ...options, name: "Controlled lifecycle regression" });
    const report = async () => JSON.parse(await fs.readFile(owned.diagnosticFile, "utf8"));
    const pending: Promise<unknown>[] = [];
    const run = (body: () => Promise<void>) => { const result = owned.run(body); pending.push(result); return result; };
    const close = (state?: string) => { const result = owned.close(state); pending.push(result); return result; };
    fixtureProofTeardown = async () => {
      for (const release of releaseGates.splice(0)) release();
      close("controlled proof teardown");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Some proofs expect body/cleanup rejection. Join those results too.
        // If a gate cannot drain, throw before the outer hook removes root.
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Controlled fixture work is still active; preserve ${directory}.`)), 6_000);
          }),
        ]);
      } finally { clearTimeout(timer); }
    };
    return { owned, cancellation, directory, report, run, close };
  }

  it.each(["snapshot setup", "archive verification"])("joins a cancelled %s writer before root removal and rejects later work", async phase => {
    const f = await fixture();
    const entered = gate();
    const writer = gate();
    const lateWork = vi.fn();
    let writers = 0;
    const body = f.run(async () => {
      await f.owned.phase(phase, async () => {
        writers++;
        entered.release();
        await writer.waiting;
        await fs.writeFile(path.join(f.directory, "last-write"), "Settled before removal");
        writers--;
      });
      await f.owned.phase("must not start", lateWork);
    });
    await entered.waiting;
    const timeout = new Error("Test timed out in 5000ms.");
    f.cancellation.abort(timeout);
    const closing = f.close("fail");
    expect(f.close("fail")).toBe(closing);
    await fs.access(f.directory);
    expect(writers).toBe(1);
    writer.release();
    await expect(body).rejects.toBe(timeout);
    await closing;
    expect(writers).toBe(0);
    expect(lateWork).not.toHaveBeenCalled();
    await expect(f.owned.phase("late phase", lateWork)).rejects.toThrow();
    expect(() => f.owned.service(lateWork)).toThrow();
    expect(lateWork).not.toHaveBeenCalled();
    await expect(fs.access(f.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.report()).toMatchObject({
      bodyState: "fail", primaryFailure: { message: timeout.message },
      cleanup: { state: "passed", directoryRemoved: true },
      ownedWork: { bodySettled: true, activePhases: [], disposalStates: [] },
    });
  });

  it("drains workflow polling and service disposal before removing the root", async () => {
    const f = await fixture();
    const polling = gate();
    const writer = gate();
    const disposing = gate();
    const disposed = gate();
    const dispose = vi.fn(async () => {
      disposing.release();
      writer.release();
      await disposed.waiting;
    });
    f.owned.service(() => ({ dispose }));
    const body = f.run(() => f.owned.phase("workflow polling", async () => {
      polling.release();
      await writer.waiting;
      await fs.writeFile(path.join(f.directory, "poll-result"), "Polling settled");
    }));
    await polling.waiting;
    f.cancellation.abort(new Error("Run cancelled."));
    const closing = f.close("fail");
    await disposing.waiting;
    await expect(body).rejects.toThrow("Run cancelled.");
    await fs.access(f.directory);
    disposed.release();
    await closing;
    expect(dispose).toHaveBeenCalledOnce();
    expect(await f.report()).toMatchObject({ cleanup: { state: "passed" }, ownedWork: { bodySettled: true, activePhases: [], disposalStates: ["fulfilled"] } });
    await expect(fs.access(f.directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains an undrained writer and records the timeout without attempting removal", async () => {
    const f = await fixture({ drainMs: 20 });
    const entered = gate();
    const writer = gate();
    const body = f.run(() => f.owned.phase("gated snapshot", async () => {
      entered.release();
      await writer.waiting;
      await fs.writeFile(path.join(f.directory, "retained-write"), "Preserved owned work");
    }));
    await entered.waiting;
    f.cancellation.abort(new Error("Test timed out in 5000ms."));
    try {
      await expect(f.close("fail")).rejects.toThrow("cleanup incomplete");
      await fs.access(f.directory);
      expect(await f.report()).toMatchObject({
        primaryFailure: { message: "Test timed out in 5000ms." },
        cleanup: { state: "incomplete", directoryRemoved: false, error: { message: "Fixture drain deadline exceeded." } },
        ownedWork: { bodySettled: false, activePhases: ["gated snapshot"] },
      });
    } finally {
      writer.release();
      await expect(body).rejects.toThrow("Test timed out");
    }
    expect(await fs.readFile(path.join(f.directory, "retained-write"), "utf8")).toBe("Preserved owned work");
  });

  it("removes a settled failed body without replacing its assertion failure", async () => {
    const f = await fixture();
    const assertion = new Error("Original snapshot assertion failed.");
    await expect(f.run(() => f.owned.phase("assert recovered object", async () => { throw assertion; }))).rejects.toBe(assertion);
    await f.close("fail");
    await expect(fs.access(f.directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.report()).toMatchObject({ primaryFailure: { message: assertion.message }, cleanup: { state: "passed", directoryRemoved: true }, ownedWork: { bodySettled: true, activePhases: [] } });
  });

  it("records incomplete removal separately from the primary assertion failure", async () => {
    const f = await fixture();
    const assertion = new Error("Original snapshot assertion failed.");
    await expect(f.run(async () => { throw assertion; })).rejects.toBe(assertion);
    const remove = fs.rm;
    const removal = vi.spyOn(fs, "rm").mockImplementation(async (directory, options) => {
      if (directory === f.directory) throw Object.assign(new Error("Directory is not empty."), { code: "ENOTEMPTY" });
      return remove(directory, options);
    });
    try {
      await expect(f.close("fail")).rejects.toThrow("cleanup incomplete");
      await fs.access(f.directory);
      expect(await f.report()).toMatchObject({
        primaryFailure: { message: assertion.message },
        cleanup: { state: "incomplete", directoryRemoved: false, error: { code: "ENOTEMPTY" } },
        ownedWork: { bodySettled: true, activePhases: [] },
      });
      expect(removal).toHaveBeenCalledOnce();
    } finally { removal.mockRestore(); }
  });

  it("preserves the assertion failure and the root when owned service shutdown fails", async () => {
    const f = await fixture();
    const assertion = new Error("Original snapshot assertion failed.");
    f.owned.service(() => ({ dispose: async () => { throw new Error("Shutdown was not confirmed."); } }));
    await expect(f.run(async () => { throw assertion; })).rejects.toBe(assertion);
    await expect(f.close("fail")).rejects.toThrow("cleanup incomplete");
    await fs.access(f.directory);
    expect(await f.report()).toMatchObject({
      primaryFailure: { message: assertion.message },
      cleanup: { state: "incomplete", directoryRemoved: false, error: { message: "Owned service disposal failed." } },
      ownedWork: { bodySettled: true, activePhases: [], disposalStates: ["rejected"] },
    });
  });

  it("keeps large failure evidence within the verifier's 64 KiB fixture limit", async () => {
    const f = await fixture();
    const detail = new Error("\u0001".repeat(50_000));
    detail.stack = "\u0001".repeat(50_000);
    const assertion = new AggregateError(Array(20).fill(detail), detail.message);
    await expect(f.run(async () => { throw assertion; })).rejects.toBe(assertion);
    await f.close("fail");
    const evidence = await fs.readFile(f.owned.diagnosticFile);
    expect(evidence.byteLength).toBeLessThan(64 * 1024);
    expect(JSON.parse(evidence.toString()).primaryFailure).toMatchObject({ truncated: true, causes: Array(3).fill(expect.objectContaining({ truncated: true })) });
  });
});

describe("ForgeRuntime diagnostics", () => {
  it("correlates preparation, launch and cleanup without logging prompts or Git secrets", async () => {
    const { logger, records } = captureRuntimeLogs();
    const deps = { ...dependencies(), logger };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab: workerTab(workspace) } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    await runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Private task prompt", windowId: "window", paneId: "pane" });
    vi.mocked(deps.sessions.getTab).mockReturnValue(workerTab(workspace));
    await runtime.pause("codex-1");
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });

    for (const operation of ["prepareWorkspace", "launch", "cleanup"]) {
      expect(records).toContainEqual(expect.objectContaining({ event: "runtime.started", workerId: workspace.id, operation, queueDurationMs: expect.any(Number) }));
      expect(records).toContainEqual(expect.objectContaining({ event: "runtime.completed", workerId: workspace.id, operation, durationMs: expect.any(Number) }));
    }
    expect(logger.debug).toHaveBeenCalledWith(expect.objectContaining({ event: "git.completed", workerId: workspace.id, operation: "prepareWorkspace", command: "fetch", durationMs: expect.any(Number) }), expect.any(String));
    for (const secret of ["Private task prompt", "fixture-secret", root, expectedRepository.apiUrl, expectedRepository.projectPath, headSha])
      expect(JSON.stringify(records)).not.toContain(secret);
  });

  it("preserves the original injected Git failure and logs only the failed command", async () => {
    const { logger, records } = captureRuntimeLogs();
    const failure = new Error("Authorization: Basic private-token at /private/checkout");
    runtime = new ForgeRuntime({ ...dependencies(), logger, git: async () => { throw failure; } });

    await expect(prepare()).rejects.toBe(failure);

    expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: "issue-1", command: "check-ref-format", outcome: "failed", durationMs: expect.any(Number) }));
    expect(records).toContainEqual(expect.objectContaining({ event: "runtime.failed", operation: "prepareWorkspace", outcome: "failed" }));
    expect(JSON.stringify(records)).not.toContain(failure.message);
    expect(JSON.stringify(records)).not.toContain("private-token");
  });

  it("preserves outcomes when every logger method throws", async () => {
    const write = () => { throw new Error("logger failed"); };
    runtime = new ForgeRuntime({ ...dependencies(), logger: { debug: write, info: write, warn: write, error: write } });
    const workspace = await prepare();
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).resolves.toBeUndefined();
    const failure = new Error("original Git failure");
    runtime = new ForgeRuntime({ ...dependencies(), logger: { debug: write, info: write, warn: write, error: write }, git: async () => { throw failure; } });
    await expect(prepare("failure-worker")).rejects.toBe(failure);
  });

  it("keeps worker correlation independent during overlapping preparations", async () => {
    const { logger, records } = captureRuntimeLogs();
    const deps = dependencies();
    const executeGit = deps.git!;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseFirst = resolve; });
    deps.git = async (cwd, args, signal, environment) => {
      if (cwd.endsWith("first-worker") && args[0] === "fetch") {
        firstStarted();
        await release;
      }
      return executeGit(cwd, args, signal, environment);
    };
    runtime = new ForgeRuntime({ ...deps, logger });
    const first = prepare("first-worker");
    try {
      await started;
      await prepare("second-worker");
    } finally { releaseFirst(); }
    await first;

    expect(records.filter(record => record.event === "git.completed" && record.command === "fetch").map(record => record.workerId)).toEqual(["second-worker", "first-worker"]);
  });
});

describe("ForgeRuntime completed review baselines", () => {
  async function commit(filename: string, content: string): Promise<string> {
    await fs.writeFile(path.join(repositoryPath, filename), content);
    await git(repositoryPath, "add", filename);
    await git(repositoryPath, "commit", "-m", `TEST: change ${filename}`);
    return git(repositoryPath, "rev-parse", "HEAD");
  }

  async function prepareReview(baseSha = headSha) {
    await git(repositoryPath, "switch", "-c", "feature", headSha);
    const reviewedHead = await commit("feature.txt", "Reviewed implementation\n");
    await git(repositoryPath, "push", "origin", "feature");
    const workspace = { id: "review-baseline", ...await runtime.prepareWorkspace({
      id: "review-baseline", expectedRepository, baseBranch: "main", review: true, headSha: reviewedHead, baseSha,
    }) };
    const scope = await runtime.prepareReviewScope(workspace);
    return { workspace, revision: scope.current };
  }

  function reviewRef(revision: ForgeReviewRevision, name: "head" | "base" | "merge-base"): string {
    return `refs/cloudx/reviews/${revision.headSha}/${revision.baseSha}/${name}`;
  }

  async function refresh(workspace: ForgeWorkspace, currentHead: string, baseSha = headSha): Promise<void> {
    await git(repositoryPath, "push", "--force", "origin", "feature");
    await runtime.refreshReviewWorkspace(workspace, { headSha: currentHead, baseSha, baseBranch: "main" });
  }

  it("derives the first pinned comparison and only retains its head and base context when completion is accepted", async () => {
    const targetHead = await commit("target.txt", "Independent target change\n");
    await git(repositoryPath, "push", "origin", "main");
    const { workspace, revision } = await prepareReview(targetHead);

    expect(await runtime.prepareReviewScope(workspace)).toEqual({ kind: "initial", current: revision });
    expect(revision).toEqual({ headSha: await git(repositoryPath, "rev-parse", "HEAD"), baseSha: targetHead, mergeBaseSha: headSha });
    expect(await git(workspace.worktreePath, "for-each-ref", "refs/cloudx/reviews/")).toBe("");

    await runtime.retainReviewBaseline(workspace, revision);
    await new ForgeRuntime(dependencies()).retainReviewBaseline(workspace, revision);

    for (const [name, sha] of [["head", revision.headSha], ["base", targetHead], ["merge-base", headSha]] as const)
      expect(await git(workspace.worktreePath, "rev-parse", reviewRef(revision, name))).toBe(sha);
  });

  it("compares README and code fixes to the most recent completed review across refresh and restart", async () => {
    const { workspace, revision: first } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, first);
    const readmeHead = await commit("README.md", "Corrected README\n");
    await refresh(workspace, readmeHead);
    const readmeReview = await new ForgeRuntime(dependencies()).prepareReviewScope(workspace, first);

    expect(readmeReview).toEqual({ kind: "incremental", current: { headSha: readmeHead, baseSha: headSha, mergeBaseSha: headSha }, previous: first });
    expect(await git(workspace.worktreePath, "diff", "--name-only", first.headSha, readmeHead, "--")).toBe("README.md");

    await runtime.retainReviewBaseline(workspace, readmeReview.current);
    const fixHead = await commit("feature.txt", "Fix the previously reviewed finding\n");
    await refresh(workspace, fixHead);
    const fixReview = await new ForgeRuntime(dependencies()).prepareReviewScope(workspace, readmeReview.current);

    expect(fixReview).toMatchObject({ kind: "incremental", previous: { headSha: readmeHead }, current: { headSha: fixHead } });
    expect(await git(workspace.worktreePath, "diff", "--name-only", readmeHead, fixHead, "--")).toBe("feature.txt");
    expect(await git(workspace.worktreePath, "rev-parse", reviewRef(first, "head"))).toBe(first.headSha);
  });

  it("recognizes unchanged code even when an amended commit has a new SHA", async () => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    expect(await runtime.prepareReviewScope(workspace, revision)).toEqual({ kind: "unchanged", current: revision, previous: revision });
    await git(repositoryPath, "commit", "--amend", "-m", "TEST: rewrite only the message");
    const rewrittenHead = await git(repositoryPath, "rev-parse", "HEAD");
    expect(rewrittenHead).not.toBe(revision.headSha);
    await refresh(workspace, rewrittenHead);

    expect(await runtime.prepareReviewScope(workspace, revision)).toMatchObject({ kind: "unchanged", current: { headSha: rewrittenHead }, previous: revision });
  });

  it("distinguishes edited rewritten history from an ordinary follow-up", async () => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    await fs.writeFile(path.join(repositoryPath, "feature.txt"), "Amended implementation\n");
    await git(repositoryPath, "add", "feature.txt");
    await git(repositoryPath, "commit", "--amend", "--no-edit");
    const rewrittenHead = await git(repositoryPath, "rev-parse", "HEAD");
    await refresh(workspace, rewrittenHead);

    expect(await runtime.prepareReviewScope(workspace, revision)).toMatchObject({ kind: "rewritten", current: { headSha: rewrittenHead, mergeBaseSha: headSha } });
  });

  it("keeps an ordinary delta when only the target advances outside the effective comparison", async () => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    const nextHead = await commit("README.md", "Documentation correction\n");
    await git(repositoryPath, "switch", "main");
    const targetHead = await commit("upstream.txt", "Unrelated upstream change\n");
    await git(repositoryPath, "push", "origin", "main");
    await refresh(workspace, nextHead, targetHead);

    expect(await runtime.prepareReviewScope(workspace, revision)).toMatchObject({ kind: "incremental", current: { headSha: nextHead, baseSha: targetHead, mergeBaseSha: headSha } });
  });

  it("retains unreachable reviewed heads and bases through force-push, conflict resolution, restart and Git garbage collection", async () => {
    const oldBase = await commit("old-target.txt", "Old target context\n");
    await git(repositoryPath, "push", "origin", "main");
    const { workspace } = await prepareReview(oldBase);
    const reviewedHead = await commit("README.md", "Reviewed README edit\n");
    await refresh(workspace, reviewedHead, oldBase);
    const previous = (await runtime.prepareReviewScope(workspace)).current;
    await runtime.retainReviewBaseline(workspace, previous);

    await git(repositoryPath, "switch", "main");
    await git(repositoryPath, "reset", "--hard", headSha);
    const newBase = await commit("README.md", "Rewritten upstream README\n");
    await git(repositoryPath, "push", "--force", "origin", "main");
    await git(repositoryPath, "switch", "feature");
    await expect(git(repositoryPath, "rebase", "main")).rejects.toThrow();
    await fs.writeFile(path.join(repositoryPath, "README.md"), "Reviewed README edit with upstream conflict resolved\n");
    await git(repositoryPath, "add", "README.md");
    await git(repositoryPath, "-c", "core.editor=true", "rebase", "--continue");
    const currentHead = await git(repositoryPath, "rev-parse", "HEAD");
    await refresh(workspace, currentHead, newBase);
    await git(workspace.worktreePath, "reflog", "expire", "--expire=now", "--all");
    await git(workspace.worktreePath, "gc", "--prune=now");
    runtime = new ForgeRuntime(dependencies());

    expect(await runtime.prepareReviewScope(workspace, previous)).toEqual({ kind: "rewritten", previous, current: { headSha: currentHead, baseSha: newBase, mergeBaseSha: newBase } });
    for (const sha of [reviewedHead, oldBase, headSha])
      expect(await git(workspace.worktreePath, "cat-file", "-t", sha)).toBe("commit");
    expect(await git(workspace.worktreePath, "diff", "--no-ext-diff", "--no-textconv", reviewedHead, currentHead, "--")).toContain("+Reviewed README edit with upstream conflict resolved");
    expect(await git(workspace.worktreePath, "diff", "--no-ext-diff", "--no-textconv", newBase, currentHead, "--")).toContain("+Reviewed implementation");

    await git(workspace.worktreePath, "update-ref", "-d", reviewRef(previous, "head"));
    await git(workspace.worktreePath, "gc", "--prune=now");
    await expect(git(workspace.worktreePath, "cat-file", "-e", reviewedHead)).rejects.toThrow();
    await expect(runtime.prepareReviewScope(workspace, previous)).rejects.toThrow("Incremental comparison cannot be established");
  });

  it("does not call unchanged trees unchanged review scope when their effective merge base moved", async () => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    await git(repositoryPath, "switch", "main");
    await git(repositoryPath, "commit", "--allow-empty", "-m", "TEST: advance effective base without code changes");
    const newBase = await git(repositoryPath, "rev-parse", "HEAD");
    await git(repositoryPath, "push", "origin", "main");
    await git(repositoryPath, "switch", "feature");
    await git(repositoryPath, "rebase", "main");
    const currentHead = await git(repositoryPath, "rev-parse", "HEAD");
    await refresh(workspace, currentHead, newBase);

    expect(await git(workspace.worktreePath, "diff", "--name-only", revision.headSha, currentHead, "--")).toBe("");
    expect(await runtime.prepareReviewScope(workspace, revision)).toMatchObject({ kind: "rewritten", current: { mergeBaseSha: newBase } });
  });

  it("requires completion evidence even when the alleged prior commit is locally available", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, revision } = await prepareReview();
    vi.mocked(deps.git).mockClear();
    vi.mocked(deps.gitAccess).mockClear();

    await expect(runtime.prepareReviewScope(workspace, revision)).rejects.toThrow("Incremental comparison cannot be established");
    await expect(runtime.prepareReviewScope(workspace, { ...revision, headSha: "--all" })).rejects.toThrow("Incremental comparison cannot be established");
    expect(deps.gitAccess).not.toHaveBeenCalled();
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "fetch")).toBe(false);
  });

  it.each(["head", "base", "merge-base"] as const)("rejects a changed retained %s reference without replacing it", async name => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    const ref = reviewRef(revision, name);
    const replacement = name === "head" ? headSha : revision.headSha;
    await git(workspace.worktreePath, "update-ref", ref, replacement);

    await expect(runtime.prepareReviewScope(workspace, revision)).rejects.toThrow("Incremental comparison cannot be established");
    await expect(runtime.retainReviewBaseline(workspace, revision)).rejects.toThrow("retained review reference changed");
    expect(await git(workspace.worktreePath, "rev-parse", ref)).toBe(replacement);
  });

  it("rejects a symbolic baseline ref even when it currently points to the expected commit", async () => {
    const { workspace, revision } = await prepareReview();
    await runtime.retainReviewBaseline(workspace, revision);
    await git(workspace.worktreePath, "symbolic-ref", reviewRef(revision, "head"), "HEAD");

    await expect(runtime.prepareReviewScope(workspace, revision)).rejects.toThrow("Incremental comparison cannot be established");
    await expect(runtime.retainReviewBaseline(workspace, revision)).rejects.toThrow("retained review reference changed");
  });

  it("can complete partially retained references after interruption without treating them as completed evidence", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, revision } = await prepareReview();
    const runGit = deps.git!;
    deps.git = async (cwd, args, signal, environment) => {
      if (args[0] === "update-ref" && args.includes(reviewRef(revision, "base"))) throw new Error("Pinning interrupted.");
      return runGit(cwd, args, signal, environment);
    };
    await expect(runtime.retainReviewBaseline(workspace, revision)).rejects.toThrow("Pinning interrupted.");
    expect(await git(workspace.worktreePath, "rev-parse", reviewRef(revision, "head"))).toBe(revision.headSha);
    await expect(runtime.prepareReviewScope(workspace, revision)).rejects.toThrow("Incremental comparison cannot be established");

    runtime = new ForgeRuntime(dependencies());
    await runtime.retainReviewBaseline(workspace, revision);

    expect(await runtime.prepareReviewScope(workspace, revision)).toMatchObject({ kind: "unchanged" });
  });

  it.each(["head", "base", "merge-base"] as const)("does not retain a completion whose %s differs from the current pinned comparison", async name => {
    const { workspace, revision } = await prepareReview();
    const key = name === "merge-base" ? "mergeBaseSha" : `${name}Sha`;
    const mismatched = { ...revision, [key]: "a".repeat(40) };

    await expect(runtime.retainReviewBaseline(workspace, mismatched)).rejects.toThrow("no longer matches its pinned checkout comparison");
    expect(await git(workspace.worktreePath, "for-each-ref", "refs/cloudx/reviews/")).toBe("");
  });

  it.each(["dirty", "head", "base", "branch", "pending-git"])("preserves a reviewer checkout with %s changes and refuses scope or retention", async change => {
    const { workspace, revision } = await prepareReview();
    if (change === "dirty") await fs.writeFile(path.join(workspace.worktreePath, "user.txt"), "Keep user edits\n");
    if (change === "head") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "USER: move head");
    if (change === "base") await git(workspace.worktreePath, "update-ref", "refs/cloudx/review-base", revision.headSha);
    if (change === "branch") await git(workspace.worktreePath, "switch", "-c", "user-branch");
    if (change === "pending-git") await fs.writeFile(path.join(workspace.worktreePath, ".git", "index.lock"), "");

    await expect(runtime.prepareReviewScope(workspace)).rejects.toThrow(/clean|comparison|detached|in progress/);
    await expect(runtime.retainReviewBaseline(workspace, revision)).rejects.toThrow(/clean|comparison|detached|in progress/);
    expect(await git(workspace.worktreePath, "for-each-ref", "refs/cloudx/reviews/")).toBe("");
  });

  it("requires a reviewer-owned workspace and the requested pinned head", async () => {
    const issueWorkspace = await prepare();
    await expect(runtime.prepareReviewScope(issueWorkspace)).rejects.toThrow("owned, fully prepared reviewer checkout");
    const { workspace } = await prepareReview();
    await expect(runtime.prepareReviewScope({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("outside its recorded comparison");
  });
});

describe("ForgeRuntime remote checkouts", () => {
  it("refreshes the same reviewer checkout to an exact changed head and target", async () => {
    const deps = dependencies();
    const runGit = deps.git!;
    deps.git = vi.fn(runGit);
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("reused-review", true);
    const identity = await fs.stat(workspace.worktreePath);
    await git(repositoryPath, "switch", "-c", "next-review");
    await fs.writeFile(path.join(repositoryPath, "finding.txt"), "The next review round\n");
    await git(repositoryPath, "add", "finding.txt");
    await git(repositoryPath, "commit", "-m", "TEST: update proposed change");
    const nextHead = await git(repositoryPath, "rev-parse", "HEAD");
    await git(repositoryPath, "push", "origin", "next-review");
    await git(repositoryPath, "switch", "main");
    await fs.writeFile(path.join(repositoryPath, "target.txt"), "The target advanced\n");
    await git(repositoryPath, "add", "target.txt");
    await git(repositoryPath, "commit", "-m", "TEST: advance review target");
    const nextBase = await git(repositoryPath, "rev-parse", "HEAD");
    await git(repositoryPath, "push", "origin", "main");
    vi.mocked(deps.gitAccess).mockClear();

    await runtime.refreshReviewWorkspace(workspace, { headSha: nextHead, baseSha: nextBase, baseBranch: "main" });

    expect((await fs.stat(workspace.worktreePath)).ino).toBe(identity.ino);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
    expect(await git(workspace.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await git(workspace.worktreePath, "rev-parse", "refs/cloudx/review-base")).toBe(nextBase);
    expect(await git(workspace.worktreePath, "diff", "--name-only", `${nextBase}...${nextHead}`, "--")).toBe("finding.txt");
    expect(deps.gitAccess).toHaveBeenCalledExactlyOnceWith(expectedRepository, "reviewer", undefined);
    const reloaded = new ForgeRuntime(deps);
    await reloaded.refreshReviewWorkspace(workspace, { headSha: nextHead, baseSha: nextBase, baseBranch: "main" });
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1")).toBe("");
  });

  it.each(["README.md", "untracked.txt"])("preserves reviewer changes in %s before refreshing", async filename => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("dirty-review", true);
    await fs.writeFile(path.join(workspace.worktreePath, filename), "Retain this local work\n");
    vi.mocked(deps.gitAccess).mockClear();

    await expect(runtime.refreshReviewWorkspace(workspace, { headSha, baseSha: headSha, baseBranch: "main" })).rejects.toThrow(/local changes|clean/i);

    expect(await fs.readFile(path.join(workspace.worktreePath, filename), "utf8")).toBe("Retain this local work\n");
    expect(deps.gitAccess).not.toHaveBeenCalled();
  });

  it("preserves a reviewer checkout when fetching the next comparison fails", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("failed-refresh", true);
    const runGit = deps.git!;
    deps.git = vi.fn(async (cwd, args, signal, env) => {
      if (args[0] === "fetch") throw new Error("Next review fetch rejected.");
      return runGit(cwd, args, signal, env);
    });

    await expect(runtime.refreshReviewWorkspace(workspace, { headSha: "a".repeat(40), baseSha: headSha, baseBranch: "main" })).rejects.toThrow("Next review fetch rejected.");

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");
    expect(await runtime.recover(workspace.id)).toMatchObject({ workspace });
  });

  it("recognizes a completed checkout refresh after its result was interrupted", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("interrupted-review-refresh", true);
    await fs.writeFile(path.join(repositoryPath, "next.txt"), "The next commit\n");
    await git(repositoryPath, "add", "next.txt");
    await git(repositoryPath, "commit", "-m", "TEST: next review commit");
    await git(repositoryPath, "push", "origin", "main");
    const nextHead = await git(repositoryPath, "rev-parse", "HEAD");
    const comparison = { headSha: nextHead, baseSha: headSha, baseBranch: "main" };
    const runGit = deps.git!;
    deps.git = vi.fn(async (cwd, args, signal, env) => {
      const result = await runGit(cwd, args, signal, env);
      if (args[0] === "checkout") throw new Error("Interrupted after checkout completed.");
      return result;
    });
    await expect(runtime.refreshReviewWorkspace(workspace, comparison)).rejects.toThrow("Interrupted after checkout completed.");
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);

    vi.mocked(deps.git).mockClear();
    await new ForgeRuntime(deps).refreshReviewWorkspace(workspace, comparison);

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["fetch", "checkout", "update-ref"].includes(args[0]!))).toBe(false);
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1")).toBe("");
  });

  it("records a refreshed comparison before reporting cancellation after checkout", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("cancelled-review-refresh", true);
    await git(repositoryPath, "commit", "--allow-empty", "-m", "TEST: next review commit");
    await git(repositoryPath, "push", "origin", "main");
    const nextHead = await git(repositoryPath, "rev-parse", "HEAD");
    const controller = new AbortController();
    const runGit = deps.git!;
    deps.git = vi.fn(async (cwd, args, signal, env) => {
      const result = await runGit(cwd, args, signal, env);
      if (args[0] === "checkout") controller.abort(new Error("Review paused."));
      return result;
    });
    const comparison = { headSha: nextHead, baseSha: headSha, baseBranch: "main" };
    await expect(runtime.refreshReviewWorkspace(workspace, comparison, controller.signal)).rejects.toThrow("Review paused.");

    await new ForgeRuntime(deps).refreshReviewWorkspace(workspace, comparison);

    const saved = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
    expect(saved).toMatchObject({ baseCommit: nextHead, reviewBaseSha: headSha, gitPending: false });
    expect(saved.reviewRefresh).toBeUndefined();
  });

  it("preserves unrecorded reviewer commits instead of adopting them as a new round", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("changed-review-head", true);
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "USER: retain this commit");
    const changedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    vi.mocked(deps.gitAccess).mockClear();

    await expect(runtime.refreshReviewWorkspace(workspace, { headSha: changedHead, baseSha: headSha, baseBranch: "main" })).rejects.toThrow("outside its recorded refresh");

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(changedHead);
    expect(deps.gitAccess).not.toHaveBeenCalled();
  });

  it("pins a divergent review base even when the target branch has advanced", async () => {
    await git(repositoryPath, "switch", "-c", "review-target");
    await fs.writeFile(path.join(repositoryPath, "feature.txt"), "Review this change\n");
    await git(repositoryPath, "add", "feature.txt");
    await git(repositoryPath, "commit", "-m", "TEST: proposed change");
    const reviewHead = await git(repositoryPath, "rev-parse", "HEAD");
    await git(repositoryPath, "push", "origin", "review-target");
    await git(repositoryPath, "switch", "main");
    await fs.writeFile(path.join(repositoryPath, "target.txt"), "Target branch change\n");
    await git(repositoryPath, "add", "target.txt");
    await git(repositoryPath, "commit", "-m", "TEST: pinned target");
    const baseSha = await git(repositoryPath, "rev-parse", "HEAD");
    await fs.writeFile(path.join(repositoryPath, "later.txt"), "After the review snapshot\n");
    await git(repositoryPath, "add", "later.txt");
    await git(repositoryPath, "commit", "-m", "TEST: target advances");
    await git(repositoryPath, "push", "origin", "main");
    const latestTarget = await git(repositoryPath, "rev-parse", "HEAD");
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);

    const workspace = await runtime.prepareWorkspace({ id: "pinned-review", expectedRepository, baseBranch: "main", review: true, headSha: reviewHead, baseSha });

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(reviewHead);
    expect(await git(workspace.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await git(workspace.worktreePath, "rev-parse", "refs/cloudx/review-base")).toBe(baseSha);
    expect(baseSha).not.toBe(latestTarget);
    expect(await git(workspace.worktreePath, "merge-base", "--all", baseSha, reviewHead)).toBe(headSha);
    expect(await git(workspace.worktreePath, "diff", "--no-ext-diff", "--no-textconv", "--name-only", `${baseSha}...${reviewHead}`, "--")).toBe("feature.txt");
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    const fetches = vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "fetch");
    expect(fetches.map(([, args]) => args.at(-1))).toEqual([reviewHead, `${baseSha}:refs/cloudx/review-base`]);
    expect(fetches.every(([, , , env]) => env?.GIT_CONFIG_VALUE_1 === "Authorization: Basic fixture-secret")).toBe(true);
    expect(deps.gitAccess).toHaveBeenCalledExactlyOnceWith(expectedRepository, "reviewer", undefined);
    await runtime.cleanup({ id: "pinned-review", ...workspace });
  });

  it("makes a diff beyond 20,000 lines and its final changed file available locally", async () => {
    const lines = Array.from({ length: 20_001 }, (_, index) => `Line ${index + 1}`).join("\n") + "\n";
    await fs.writeFile(path.join(repositoryPath, "large.txt"), lines);
    await fs.writeFile(path.join(repositoryPath, "zz-last.txt"), "A finding after the large file\n");
    await git(repositoryPath, "add", "large.txt", "zz-last.txt");
    await git(repositoryPath, "commit", "-m", "TEST: large review");
    await git(repositoryPath, "push", "origin", "main");
    const reviewHead = await git(repositoryPath, "rev-parse", "HEAD");

    const workspace = await runtime.prepareWorkspace({ id: "large-review", expectedRepository, baseBranch: "main", review: true, headSha: reviewHead, baseSha: headSha });
    const diff = await git(workspace.worktreePath, "diff", "--no-ext-diff", "--no-textconv", `${headSha}...${reviewHead}`, "--");

    expect(diff.split("\n").length).toBeGreaterThan(20_000);
    expect(diff).toContain("+Line 20001");
    expect(diff).toContain("+A finding after the large file");
    expect(await fs.readFile(path.join(workspace.worktreePath, "large.txt"), "utf8")).toBe(lines);
    expect(await git(workspace.worktreePath, "diff", "--no-ext-diff", "--no-textconv", `${headSha}...${reviewHead}`, "--", "zz-last.txt")).toContain("+A finding after the large file");
    await runtime.cleanup({ id: "large-review", ...workspace });
  });

  it.each([undefined, "", "main", "--all", "a".repeat(39), "a".repeat(41), "a".repeat(63), "z".repeat(40)])("rejects review base %s before credentials or checkout creation", async baseSha => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);

    await expect(runtime.prepareWorkspace({ id: "invalid-base", expectedRepository, baseBranch: "main", review: true, headSha, baseSha })).rejects.toThrow(/base commit/i);

    expect(deps.gitAccess).not.toHaveBeenCalled();
    expect(deps.git).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([undefined, "", "main", "a".repeat(39), "a".repeat(41), "a".repeat(63), "z".repeat(40)])("rejects review head %s before credentials or checkout creation", async invalidHead => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);

    await expect(runtime.prepareWorkspace({ id: "invalid-head", expectedRepository, baseBranch: "main", review: true, headSha: invalidHead, baseSha: headSha })).rejects.toThrow(/head commit/i);

    expect(deps.gitAccess).not.toHaveBeenCalled();
    expect(deps.git).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans a review reservation when the pinned base cannot be fetched", async () => {
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, env) => {
      if (args[0] === "fetch" && args.at(-1)?.endsWith(":refs/cloudx/review-base")) throw new Error("Pinned base fetch rejected.");
      return run(cwd, args, signal, env);
    };
    runtime = new ForgeRuntime(deps);

    await expect(prepare("base-fetch-failure", true)).rejects.toThrow("Pinned base fetch rejected.");
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts", "base-fetch-failure"))).rejects.toMatchObject({ code: "ENOENT" });
    runtime = new ForgeRuntime(dependencies());
    await runtime.cleanup(await prepare("base-fetch-failure", true));
  });

  it("rejects a fetched base ref that does not match the requested commit", async () => {
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, env) => args[0] === "rev-parse" && args.includes("refs/cloudx/review-base^{commit}")
      ? "b".repeat(40)
      : run(cwd, args, signal, env);
    runtime = new ForgeRuntime(deps);

    await expect(prepare("wrong-base", true)).rejects.toThrow(/base.*does not match/i);
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts", "wrong-base"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans a review whose commits have no common history", async () => {
    await git(repositoryPath, "switch", "--orphan", "unrelated");
    await fs.writeFile(path.join(repositoryPath, "unrelated.txt"), "Unrelated history\n");
    await git(repositoryPath, "add", "unrelated.txt");
    await git(repositoryPath, "commit", "-m", "TEST: unrelated root");
    await git(repositoryPath, "push", "origin", "unrelated");
    const baseSha = await git(repositoryPath, "rev-parse", "HEAD");

    await expect(runtime.prepareWorkspace({ id: "unrelated-review", expectedRepository, baseBranch: "main", review: true, headSha, baseSha })).rejects.toThrow(/merge base/i);
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts", "unrelated-review"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects ambiguous comparison history instead of choosing a merge base", async () => {
    const tree = await git(repositoryPath, "rev-parse", "HEAD^{tree}");
    const left = await git(repositoryPath, "commit-tree", tree, "-p", headSha, "-m", "TEST: left side");
    const right = await git(repositoryPath, "commit-tree", tree, "-p", headSha, "-m", "TEST: right side");
    const reviewHead = await git(repositoryPath, "commit-tree", tree, "-p", left, "-p", right, "-m", "TEST: review merge");
    const baseSha = await git(repositoryPath, "commit-tree", tree, "-p", right, "-p", left, "-m", "TEST: target merge");
    await git(repositoryPath, "update-ref", "refs/heads/review-target", reviewHead);
    await git(repositoryPath, "update-ref", "refs/heads/comparison-target", baseSha);
    await git(repositoryPath, "push", "origin", "review-target", "comparison-target");
    expect((await git(repositoryPath, "merge-base", "--all", baseSha, reviewHead)).split("\n").sort()).toEqual([left, right].sort());

    await expect(runtime.prepareWorkspace({ id: "ambiguous-review", expectedRepository, baseBranch: "main", review: true, headSha: reviewHead, baseSha })).rejects.toThrow(/unique merge base/i);
    await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts", "ambiguous-review"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts only the selected repository's credential-free HTTPS clone URL", () => {
    expect(() =>
      assertForgeOrigin(
        "https://github.com/cloudx/test.git",
        expectedRepository,
      ),
    ).not.toThrow();
    expect(() =>
      assertForgeOrigin("https://gitlab.example/group/subgroup/project.git", {
        provider: "gitlab",
        apiUrl: "https://gitlab.example/api/v4",
        projectPath: "group/subgroup/project",
      }),
    ).not.toThrow();
    for (const remote of [
      "https://github.com/cloudx/other.git",
      "https://unrelated.example/cloudx/test.git",
    ])
      expect(() => assertForgeOrigin(remote, expectedRepository)).toThrow(
        "does not match",
      );
    for (const remote of [
      "https://token@github.com/cloudx/test.git",
      "ssh://git@github.com/cloudx/test.git",
      "http://github.com/cloudx/test.git",
    ])
      expect(() => assertForgeOrigin(remote, expectedRepository)).toThrow(
        "HTTPS without embedded secrets",
      );
    expect(() =>
      assertForgeOrigin("/local/repository", expectedRepository),
    ).toThrow("HTTPS clone URL");
  });

  it("creates independent private clones with no source checkout or user Git configuration", async () => {
    await fs.rm(repositoryPath, { recursive: true });
    const issue = await prepare();
    const review = await prepare("review-1", true);
    expect(issue.repositoryPath).toBe(issue.worktreePath);
    expect(issue.worktreePath).toBe(
      path.join(root, "data", "forge-workers", "checkouts", "issue-1"),
    );
    expect((await fs.stat(issue.worktreePath)).mode & 0o777).toBe(0o700);
    expect(await git(issue.worktreePath, "rev-parse", "--git-common-dir")).toBe(
      ".git",
    );
    expect(
      await git(review.worktreePath, "rev-parse", "--git-common-dir"),
    ).toBe(".git");
    expect(await git(issue.worktreePath, "config", "user.name")).toBe(
      "CloudX issue worker",
    );
    expect(await git(issue.worktreePath, "config", "user.email")).toBe(
      "forge-worker@cloudx.local",
    );
    expect(await git(review.worktreePath, "config", "user.email")).toBe(
      "forge-reviewer@cloudx.local",
    );
    await runtime.cleanup(review);
    expect(await git(issue.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
    await runtime.cleanup({ ...issue, expectedHeadSha: headSha });
    await expect(fs.stat(issue.worktreePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("publishes the exact committed issue head and removes only the owned clone", async () => {
    const workspace = await prepare();
    expect(await git(workspace.worktreePath, "branch", "--show-current")).toBe(
      "cloudx/forge/issue-1",
    );
    await fs.writeFile(
      path.join(workspace.worktreePath, "change.txt"),
      "Issue resolved\n",
    );
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "explicit publication handoff",
    );
    await git(workspace.worktreePath, "add", "change.txt");
    await git(workspace.worktreePath, "commit", "-m", "FIX: resolve issue");
    const published = await runtime.publishBranch(workspace);
    expect(
      await git(origin, "rev-parse", `refs/heads/${workspace.branch}`),
    ).toBe(published);
    expect(await git(repositoryPath, "status", "--porcelain")).toBe("");
    expect(await git(repositoryPath, "rev-parse", "HEAD")).toBe(headSha);
    await runtime.cleanup({ ...workspace, expectedHeadSha: published });
    await expect(fs.stat(workspace.worktreePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      await git(origin, "rev-parse", `refs/heads/${workspace.branch}`),
    ).toBe(published);
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: published }),
    ).resolves.toBeUndefined();
  });

  it("uses reviewer access for the exact detached head and retains generated review files", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("review-1", true);
    expect(deps.gitAccess).toHaveBeenCalledWith(
      expectedRepository,
      "reviewer",
      undefined,
    );
    expect(workspace.branch).toBe("");
    expect(await git(workspace.worktreePath, "branch", "--show-current")).toBe(
      "",
    );
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(
      headSha,
    );
    await fs.writeFile(
      path.join(workspace.worktreePath, "generated-review.txt"),
      "notes",
    );
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "Only an owned issue branch",
    );
    expect(await runtime.cleanup(workspace)).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: ["generated-review.txt"] });
    expect(await fs.readFile(path.join(workspace.worktreePath, "generated-review.txt"), "utf8")).toBe("notes");
    await expect(prepare("review-1", true)).rejects.toThrow("contains retained files");
    const nextReview = await prepare("review-2", true);
    await runtime.cleanup(nextReview);
  });

  it("preserves replacements of either the clone directory or its Git directory", async () => {
    const workspace = await prepare();
    await fs.rename(
      workspace.worktreePath,
      `${workspace.worktreePath}-displaced`,
    );
    await fs.mkdir(workspace.worktreePath);
    await fs.writeFile(
      path.join(workspace.worktreePath, "keep.txt"),
      "unrelated",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("ownership changed");
    expect(
      await fs.readFile(path.join(workspace.worktreePath, "keep.txt"), "utf8"),
    ).toBe("unrelated");
    const review = await prepare("review-1", true);
    await fs.rename(
      path.join(review.worktreePath, ".git"),
      path.join(root, "displaced-git"),
    );
    await fs.symlink(
      path.join(repositoryPath, ".git"),
      path.join(review.worktreePath, ".git"),
    );
    await expect(runtime.cleanup(review)).rejects.toThrow("symbolic link");
    expect(await git(repositoryPath, "rev-parse", "HEAD")).toBe(headSha);
  });

  it("preserves existing directories and rejects mismatched ownership records", async () => {
    const existing = path.join(
      root,
      "data",
      "forge-workers",
      "checkouts",
      "issue-1",
    );
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, "keep.txt"), "unrelated");
    await expect(prepare()).rejects.toMatchObject({ code: "EEXIST" });
    await expect(
      runtime.cleanup({
        id: "issue-1",
        repositoryPath: existing,
        worktreePath: existing,
        branch: "main",
      }),
    ).rejects.toThrow("ownership record");
    expect(await fs.readFile(path.join(existing, "keep.txt"), "utf8")).toBe(
      "unrelated",
    );
  });

  it("refuses a checkout root redirected outside the private runtime directory", async () => {
    const outside = path.join(root, "unrelated");
    const forge = path.join(root, "data", "forge-workers");
    await fs.mkdir(outside);
    await fs.mkdir(forge, { recursive: true });
    await fs.writeFile(path.join(outside, "keep.txt"), "Unrelated data");
    await fs.symlink(outside, path.join(forge, "checkouts"));
    await expect(prepare()).rejects.toThrow("symbolic link");
    expect(await fs.readdir(outside)).toEqual(["keep.txt"]);
  });

  it("rejects malformed Git credentials before reserving a checkout", async () => {
    const deps = dependencies();
    vi.mocked(deps.gitAccess).mockResolvedValue({
      cloneUrl: "https://github.com/cloudx/test.git",
      authorization: "Basic token\r\nInjected: header",
    });
    runtime = new ForgeRuntime(deps);
    await expect(prepare()).rejects.toThrow("Git authorization is invalid");
    await expect(
      fs.stat(path.join(root, "data", "forge-workers", "checkouts")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks publication when the checkout branch, origin, or Git configuration changes", async () => {
    const workspace = await prepare();
    await expect(prepare()).rejects.toThrow("already owns");
    await expect(
      runtime.cleanup({ ...workspace, branch: "main" }),
    ).rejects.toThrow("ownership does not match");
    await git(workspace.worktreePath, "switch", "--detach");
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "symbolic-ref",
    );
    await git(workspace.worktreePath, "switch", workspace.branch);
    await git(
      workspace.worktreePath,
      "config",
      "url.https://unrelated.example/.insteadOf",
      "https://github.com/",
    );
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "configuration or origin changed",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("configuration or origin changed");
  });

  it("validates review commits and ids before creating a private checkout", async () => {
    await expect(
      runtime.prepareWorkspace({
        id: "review",
        expectedRepository,
        baseBranch: "main",
        review: true,
      }),
    ).rejects.toThrow("exact head commit");
    await expect(
      runtime.prepareWorkspace({
        id: "../escape",
        expectedRepository,
        baseBranch: "main",
        review: false,
      }),
    ).rejects.toThrow("Invalid Forge worker id");
    runtime = new ForgeRuntime({
      ...dependencies(),
      pathPolicy: new PathPolicy([repositoryPath]),
    });
    const workspace = await prepare();
    expect(workspace.worktreePath.startsWith(path.join(root, "data"))).toBe(
      true,
    );
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("cancels before reading credentials and serializes concurrent ownership requests", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const controller = new AbortController();
    controller.abort(new Error("cancelled by user"));
    await expect(
      runtime.prepareWorkspace(
        { id: "cancel", expectedRepository, baseBranch: "main", review: false },
        controller.signal,
      ),
    ).rejects.toThrow("cancelled by user");
    expect(deps.gitAccess).not.toHaveBeenCalled();
    const attempts = await Promise.allSettled([prepare(), prepare()]);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const created = attempts.find(
      (attempt) => attempt.status === "fulfilled",
    ) as PromiseFulfilledResult<ForgeWorkspace>;
    await runtime.cleanup({ ...created.value, expectedHeadSha: headSha });
  });

  it("cleans a failed fetch reservation so the same worker can be prepared again", async () => {
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, env) => {
      if (args[0] === "fetch") throw new Error("fetch rejected");
      return run(cwd, args, signal, env);
    };
    runtime = new ForgeRuntime(deps);
    await expect(prepare()).rejects.toThrow("fetch rejected");
    await expect(
      fs.stat(path.join(root, "data", "forge-workers", "checkouts", "issue-1")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    runtime = new ForgeRuntime(dependencies());
    await runtime.cleanup({ ...(await prepare()), expectedHeadSha: headSha });
  });

  it("preserves a clone when an additional worktree depends on its Git objects", async () => {
    const workspace = await prepare();
    const other = path.join(root, "other-checkout");
    await git(
      workspace.worktreePath,
      "worktree",
      "add",
      "--detach",
      other,
      "HEAD",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("Another checkout is using");
    expect(await git(other, "rev-parse", "HEAD")).toBe(headSha);
    await git(workspace.worktreePath, "worktree", "remove", other);
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("preserves uncommitted files and commits added after the published review head", async () => {
    const workspace = await prepare();
    await expect(runtime.cleanup(workspace)).rejects.toThrow(
      "requires the published head",
    );
    await runtime.verifyPublishedWorkspace(workspace, headSha);
    await fs.writeFile(
      path.join(workspace.worktreePath, "later.txt"),
      "Unreviewed changes",
    );
    await expect(
      runtime.verifyPublishedWorkspace(workspace, headSha),
    ).rejects.toThrow("explicit publication handoff");
    await git(workspace.worktreePath, "add", "later.txt");
    await git(
      workspace.worktreePath,
      "commit",
      "-m",
      "FIX: later local commit",
    );
    await expect(
      runtime.verifyPublishedWorkspace(workspace, headSha),
    ).rejects.toThrow("differs from the published commit");
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("differs from the published commit");
    expect(
      await fs.readFile(path.join(workspace.worktreePath, "later.txt"), "utf8"),
    ).toBe("Unreviewed changes");
  });

  it("recovers a completed checkout when the workflow did not save its returned paths", async () => {
    const workspace = await prepare();
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.recover(workspace.id)).toEqual({
      workspace,
      tabIds: [],
    });
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    expect(await runtime.recover(workspace.id)).toEqual({
      workspace: undefined,
      tabIds: [],
      cleanupComplete: true,
    });
  });

  it("recovers the final preparation write but preserves a checkout with unresolved Git process ownership", async () => {
    const workspace = await prepare();
    const manifest = path.join(
      root,
      "data",
      "forge-workers",
      "workspaces",
      `${workspace.id}.json`,
    );
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    await fs.writeFile(
      manifest,
      JSON.stringify({ ...record, branchOwned: false, prepared: false }),
    );
    runtime = new ForgeRuntime(dependencies());
    expect((await runtime.recover(workspace.id)).workspace).toEqual(workspace);
    await runtime.verifyPublishedWorkspace(workspace, headSha);
    await fs.writeFile(
      manifest,
      JSON.stringify({ ...record, prepared: false, gitPending: true }),
    );
    await expect(runtime.recover(workspace.id)).rejects.toThrow(
      "before process exit was recorded",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("Git operation is unresolved");
    await fs.writeFile(
      manifest,
      JSON.stringify({ ...record, gitPending: true }),
    );
    await expect(runtime.recover(workspace.id)).rejects.toThrow(
      "before process exit was recorded",
    );
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "Git operation is unresolved",
    );
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(
      headSha,
    );
  });
});

describe("ForgeRuntime publication recovery verification", () => {
  async function published(retainedPaths: string[] = []) {
    const workspace = await prepare();
    for (const file of retainedPaths) await fs.writeFile(path.join(workspace.worktreePath, file), "Retained publication evidence\n");
    await runtime.preparePublication(workspace, "attempt", {
      headSha, status: "ready", retainedPaths, details: "Keep the completed publication evidence.",
    });
    await runtime.publishBranch(workspace, undefined, headSha);
    return workspace;
  }

  it("verifies the exact published handoff after restart without changing local or remote work", async () => {
    const workspace = await published(["notes.txt"]);
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = await fs.readFile(manifestPath);
    const index = await fs.readFile(path.join(workspace.worktreePath, ".git/index"));
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);

    await runtime.verifyPublicationBranch(workspace, headSha, expectedRepository);

    expect(await fs.readFile(manifestPath)).toEqual(manifest);
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git/index"))).toEqual(index);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Retained publication evidence\n");
    expect(await git(origin, "rev-parse", `refs/heads/${workspace.branch}`)).toBe(headSha);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "ls-remote")).toHaveLength(1);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["push", "fetch", "reset", "checkout"].includes(args[0]!))).toBe(false);
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
  });

  it.each(["missing", "changed", "malformed", "unreadable"])("blocks recovery when the published branch is %s", async state => {
    const workspace = await published();
    const deps = dependencies();
    if (state === "missing") await git(origin, "update-ref", "-d", `refs/heads/${workspace.branch}`);
    if (state === "changed") {
      await git(repositoryPath, "commit", "--allow-empty", "-m", "TEST: concurrent remote commit");
      await git(repositoryPath, "push", "origin", `HEAD:refs/heads/${workspace.branch}`);
    }
    const run = deps.git!;
    deps.git = vi.fn(async (cwd, args, signal, environment) => {
      if (args[0] === "ls-remote" && state === "malformed") return `${headSha}\trefs/heads/foreign\n`;
      if (args[0] === "ls-remote" && state === "unreadable") throw new Error("Remote inspection failed");
      return run(cwd, args, signal, environment);
    });
    runtime = new ForgeRuntime(deps);

    await expect(runtime.verifyPublicationBranch(workspace, headSha, expectedRepository)).rejects.toThrow(state === "changed"
      ? "published branch changed" : state === "unreadable" ? "Remote inspection failed" : "branch is missing");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
  });

  it.each(["workspace", "branch", "origin", "provider"])("rejects a changed %s identity before inspecting the remote", async identity => {
    const workspace = await published();
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    if (identity === "workspace") workspace.worktreePath = repositoryPath;
    if (identity === "branch") await git(workspace.worktreePath, "switch", "-c", "other-branch");
    if (identity === "origin") await git(workspace.worktreePath, "remote", "set-url", "origin", "https://github.com/cloudx/other.git");
    if (identity === "provider") vi.mocked(deps.gitAccess).mockResolvedValue({
      cloneUrl: "https://github.com/cloudx/other.git", authorization: "Basic fixture-secret",
    });

    await expect(runtime.verifyPublicationBranch(workspace, headSha, expectedRepository)).rejects.toThrow(identity === "workspace"
      ? "ownership does not match" : identity === "branch" ? "changed branch" : /origin|repository/iu);

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "ls-remote")).toBe(false);
  });

  it.each([
    { field: "provider", repository: { ...expectedRepository, provider: "gitlab" as const } },
    { field: "API origin", repository: { ...expectedRepository, apiUrl: "https://api.other.example" } },
    { field: "project", repository: { ...expectedRepository, projectPath: "cloudx/other" } },
  ])("rejects a caller repository with another $field before obtaining access", async ({ repository }) => {
    const workspace = await published();
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);

    await expect(runtime.verifyPublicationBranch(workspace, headSha, repository)).rejects.toThrow("repository does not match the owned workspace");

    expect(deps.gitAccess).not.toHaveBeenCalled();
    expect(deps.git).not.toHaveBeenCalled();
  });

  it.each(["missing handoff", "different handoff", "unconfirmed push", "different push"])("requires the saved exact handoff and confirmed push after restart: %s", async evidence => {
    const workspace = await published();
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (evidence === "missing handoff") {
      delete manifest.publicationAttemptId;
      delete manifest.publicationHandoffs;
    }
    if (evidence === "different handoff") manifest.publicationHandoffs.attempt.headSha = "b".repeat(40);
    if (evidence === "unconfirmed push") manifest.branchPublication.confirmed = false;
    if (evidence === "different push") manifest.branchPublication.headSha = "b".repeat(40);
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    runtime = new ForgeRuntime(dependencies());

    await expect(runtime.verifyPublicationBranch(workspace, headSha, expectedRepository)).rejects.toThrow(evidence === "unconfirmed push"
      ? "exact saved handoff and confirmed published commit" : "ownership record is missing or invalid");
  });

  it("rejects retained evidence changed during remote inspection", async () => {
    const workspace = await published(["notes.txt"]);
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, environment) => {
      const result = await run(cwd, args, signal, environment);
      if (args[0] === "ls-remote") await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Changed evidence\n");
      return result;
    };
    runtime = new ForgeRuntime(deps);

    await expect(runtime.verifyPublicationBranch(workspace, headSha, expectedRepository)).rejects.toThrow("changed after the publication handoff");
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Changed evidence\n");
  });

  it("honors cancellation during remote inspection without recording a recovery", async () => {
    const workspace = await published();
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = await fs.readFile(manifestPath);
    const controller = new AbortController();
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, environment) => {
      const result = await run(cwd, args, signal, environment);
      if (args[0] === "ls-remote") controller.abort(new Error("Recovery cancelled"));
      return result;
    };
    runtime = new ForgeRuntime(deps);

    await expect(runtime.verifyPublicationBranch(workspace, headSha, expectedRepository, controller.signal)).rejects.toThrow("Recovery cancelled");
    expect(await fs.readFile(manifestPath)).toEqual(manifest);
  });
});

describe("ForgeRuntime CI admission source lease", () => {
  async function published() {
    const workspace = await prepare();
    await runtime.publishBranch(workspace, undefined, headSha);
    return workspace;
  }

  it("holds the verified published source without changing retained working files or checkout ownership", async () => {
    const workspace = await published();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Unpublished source\n");
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retained diagnostics\n");
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = await fs.readFile(manifestPath);
    const index = await fs.readFile(path.join(workspace.worktreePath, ".git/index"));
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const operation = vi.fn(async () => ({ runId: "pr-run-1" }));

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).resolves.toEqual({ runId: "pr-run-1" });

    expect(operation).toHaveBeenCalledOnce();
    expect(await fs.readFile(manifestPath)).toEqual(manifest);
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git/index"))).toEqual(index);
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Unpublished source\n");
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Retained diagnostics\n");
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "ls-remote")).toHaveLength(2);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["push", "fetch", "reset", "checkout"].includes(args[0]!))).toBe(false);
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
  });

  it.each(["local head", "remote head", "branch", "origin", "workspace"])("rejects a changed %s before the provider operation", async source => {
    const workspace = await published();
    if (source === "local head") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: concurrent local change");
    if (source === "remote head") {
      await git(repositoryPath, "commit", "--allow-empty", "-m", "TEST: concurrent remote change");
      await git(repositoryPath, "push", "origin", `HEAD:refs/heads/${workspace.branch}`);
    }
    if (source === "branch") await git(workspace.worktreePath, "switch", "-c", "other-branch");
    if (source === "origin") await git(workspace.worktreePath, "remote", "set-url", "origin", "https://github.com/cloudx/other.git");
    if (source === "workspace") workspace.worktreePath = repositoryPath;
    const operation = vi.fn();

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toThrow(source === "local head"
      ? "differs from the published commit" : source === "remote head" ? "published branch changed"
      : source === "branch" ? "changed branch" : source === "origin" ? "origin changed" : "ownership does not match");

    expect(operation).not.toHaveBeenCalled();
  });

  it.each(["unprepared", "unowned branch", "cleaned", "review", "pending launch", "pending Git"])("blocks a checkout with %s ownership", async state => {
    const workspace = state === "review" ? await prepare("review-1", true) : await published();
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (state === "unprepared") manifest.prepared = false;
    if (state === "unowned branch") manifest.branchOwned = false;
    if (state === "cleaned") manifest.cleaned = true;
    if (state === "pending launch") manifest.launchPending = true;
    if (state === "pending Git") manifest.gitPending = true;
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const operation = vi.fn();

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toThrow(state === "pending launch"
      ? "worker launch is unresolved" : state === "pending Git" ? "Git operation is unresolved" : "owned issue checkout");

    expect(operation).not.toHaveBeenCalled();
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
  });

  it.each(["MERGE_HEAD", "CHERRY_PICK_HEAD", "index.lock", "rebase-merge"])("preserves an active %s Git operation without calling the provider", async marker => {
    const workspace = await published();
    const operationPath = path.join(workspace.worktreePath, ".git", marker);
    if (marker === "rebase-merge") await fs.mkdir(operationPath);
    else await fs.writeFile(operationPath, `${headSha}\n`);
    const operation = vi.fn();

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toThrow("Git operation is already in progress");

    expect(operation).not.toHaveBeenCalled();
    await fs.access(operationPath);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
  });

  it("preserves a real unresolved merge and its conflicting source", async () => {
    const workspace = await prepare();
    await git(workspace.worktreePath, "switch", "-c", "conflicting-work");
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Other branch content\n");
    await git(workspace.worktreePath, "commit", "-am", "TEST: other branch source");
    await git(workspace.worktreePath, "switch", workspace.branch);
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Published issue content\n");
    await git(workspace.worktreePath, "commit", "-am", "TEST: issue source");
    const publishedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await runtime.publishBranch(workspace, undefined, publishedHead);
    await expect(git(workspace.worktreePath, "merge", "conflicting-work")).rejects.toThrow();
    const conflict = await fs.readFile(path.join(workspace.worktreePath, "README.md"));
    const mergeHead = await fs.readFile(path.join(workspace.worktreePath, ".git/MERGE_HEAD"));
    const operation = vi.fn();

    await expect(runtime.withCiAdmissionLease(workspace, publishedHead, operation)).rejects.toThrow("Git operation is already in progress");

    expect(operation).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"))).toEqual(conflict);
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git/MERGE_HEAD"))).toEqual(mergeHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
  });

  it.each(["local", "remote"])("detects a %s head change during the provider operation and preserves it", async source => {
    const workspace = await published();
    let changedHead!: string;
    const operation = vi.fn(async () => {
      const cwd = source === "local" ? workspace.worktreePath : repositoryPath;
      await git(cwd, "commit", "--allow-empty", "-m", "TEST: changed during provider operation");
      changedHead = await git(cwd, "rev-parse", "HEAD");
      if (source === "remote") await git(cwd, "push", "origin", `HEAD:refs/heads/${workspace.branch}`);
    });

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toThrow(source === "local"
      ? "differs from the published commit" : "published branch changed");

    expect(operation).toHaveBeenCalledOnce();
    expect(await git(source === "local" ? workspace.worktreePath : origin, "rev-parse", source === "local" ? "HEAD" : `refs/heads/${workspace.branch}`)).toBe(changedHead);
  });

  it("rechecks the source after an unknown provider outcome without repeating the operation", async () => {
    const workspace = await published();
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const unknown = new Error("Provider outcome is unknown");
    const operation = vi.fn(async () => { throw unknown; });

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toBe(unknown);

    expect(operation).toHaveBeenCalledOnce();
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "ls-remote")).toHaveLength(2);
  });

  it("serializes cleanup and concurrent admission requests across runtime instances", async () => {
    const workspace = await published();
    const { logger, records } = captureRuntimeLogs();
    const deps = { ...dependencies(), logger };
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const leasing = runtime.withCiAdmissionLease(workspace, headSha, async () => { entered(); await held; return "completed"; });
    await started;
    const other = new ForgeRuntime(deps);
    const concurrentOperation = vi.fn(async () => "next");
    const concurrent = other.withCiAdmissionLease(workspace, headSha, concurrentOperation);
    const cleanup = other.cleanup({ ...workspace, expectedHeadSha: headSha });
    try {
      expect(records.filter(record => record.event === "runtime.queued")).toHaveLength(2);
      expect(records.some(record => record.event === "runtime.started")).toBe(false);
      expect(concurrentOperation).not.toHaveBeenCalled();
      await fs.access(workspace.worktreePath);
    } finally {
      release();
    }

    await expect(leasing).resolves.toBe("completed");
    await expect(concurrent).resolves.toBe("next");
    await cleanup;
    expect(concurrentOperation).toHaveBeenCalledOnce();
    await expect(fs.access(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("ForgeRuntime publication handoff", () => {
  const ready = (headSha: string, retainedPaths: string[]) => ({
    headSha, status: "ready" as const, retainedPaths, details: "These working files are intentionally excluded from publication.",
  });

  it.each(["tracked", "missing", "untracked", "link", "nested link", "over budget", "retained", "overlapping roots", "control character"])("rejects a %s disposable disposition before recording deletion authority", async invalid => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "test-results/coverage"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, "test-results/coverage/index.html"), "Coverage");
    let disposableGeneratedPaths = ["test-results/coverage"];
    let retainedEvidencePaths: string[] = [];
    let retainedPaths: string[] = [];
    if (invalid === "tracked") disposableGeneratedPaths = ["README.md"];
    if (invalid === "missing") disposableGeneratedPaths = ["test-results/missing"];
    if (invalid === "untracked") {
      await fs.writeFile(path.join(workspace.worktreePath, "untracked.txt"), "Local source");
      disposableGeneratedPaths = retainedPaths = ["untracked.txt"];
    }
    if (invalid === "link") {
      await fs.symlink("coverage", path.join(workspace.worktreePath, "test-results/link"));
      disposableGeneratedPaths = ["test-results/link"];
    }
    if (invalid === "nested link") await fs.symlink("index.html", path.join(workspace.worktreePath, "test-results/coverage/link"));
    if (invalid === "over budget") {
      const file = await fs.open(path.join(workspace.worktreePath, "test-results/coverage/huge.html"), "w");
      try { await file.truncate(512 * 1024 * 1024 + 1); } finally { await file.close(); }
    }
    if (invalid === "retained") retainedEvidencePaths = ["test-results/coverage/index.html"];
    if (invalid === "overlapping roots") disposableGeneratedPaths.push("test-results/coverage/index.html");
    if (invalid === "control character") disposableGeneratedPaths = ["test-results/\u0085"];
    await expect(runtime.preparePublication(workspace, "invalid-disposition", {
      ...ready(headSha, retainedPaths), disposableGeneratedPaths, retainedEvidencePaths,
    })).rejects.toBeInstanceOf(ForgeHandoffError);
    expect(await fs.readFile(path.join(workspace.worktreePath, "test-results/coverage/index.html"), "utf8")).toBe("Coverage");
    expect(JSON.parse(await fs.readFile(path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`), "utf8")).publicationHandoffs).toBeUndefined();
  });

  it.each(["attempt", "commit"])("does not apply disposable authority from another completed %s", async binding => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "test-results/coverage"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, "test-results/coverage/index.html"), "Coverage");
    await runtime.preparePublication(workspace, "original-attempt", { ...ready(headSha, []), disposableGeneratedPaths: ["test-results/coverage"] });
    await runtime.publishBranch(workspace);
    const completedHead = binding === "commit" ? "f".repeat(40) : headSha;
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: completedHead,
      retireEvidence: { attemptId: binding === "attempt" ? "other-attempt" : "original-attempt", commitSha: completedHead, paths: [] },
    })).rejects.toThrow();
    expect(await fs.readFile(path.join(workspace.worktreePath, "test-results/coverage/index.html"), "utf8")).toBe("Coverage");
  });

  it("retains clean files with both index flags without clearing their local state", async () => {
    const workspace = await prepare();
    const file = "local\tsettings\nwith spaces.txt";
    await fs.writeFile(path.join(workspace.worktreePath, file), "Local settings\n");
    await git(workspace.worktreePath, "add", "--", file);
    await git(workspace.worktreePath, "commit", "-m", "TEST: local settings");
    const intended = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await git(workspace.worktreePath, "update-index", "--assume-unchanged", "--", file);
    await git(workspace.worktreePath, "update-index", "--skip-worktree", "--", file);
    const index = await fs.readFile(path.join(workspace.worktreePath, ".git", "index"));
    expect(await git(workspace.worktreePath, "ls-files", "-v", "--", file)).toMatch(/^s /u);

    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: intended })).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: [file] });
    expect(await fs.readFile(path.join(workspace.worktreePath, file), "utf8")).toBe("Local settings\n");
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "index"))).toEqual(index);
  });

  it.each(["missing", "empty", "populated"])("checks %s submodule contents before deleting a checkout", async contents => {
    const workspace = await prepare();
    const submodule = "vendor/dependency";
    const directory = path.join(workspace.worktreePath, submodule);
    await git(workspace.worktreePath, "update-index", "--add", "--cacheinfo", `160000,${headSha},${submodule}`);
    await git(workspace.worktreePath, "commit", "-m", "TEST: dependency");
    const intended = await git(workspace.worktreePath, "rev-parse", "HEAD");
    if (contents === "empty") await fs.mkdir(directory, { recursive: true });
    if (contents === "populated") await git(workspace.worktreePath, "clone", "--branch", "main", origin, directory);
    const externalIndex = await fs.readFile(path.join(repositoryPath, ".git", "index"));
    const retained = await runtime.cleanup({ ...workspace, expectedHeadSha: intended });
    if (contents === "empty") {
      expect(retained).toBeUndefined();
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(retained).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: [submodule] });
      runtime = new ForgeRuntime(dependencies());
      expect(await runtime.cleanup({ ...workspace, expectedHeadSha: intended })).toEqual(retained);
      if (contents === "populated") expect(await fs.readFile(path.join(directory, "README.md"), "utf8")).toBe("Initial content\n");
      if (contents === "missing") await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(path.join(repositoryPath, ".git", "index"))).toEqual(externalIndex);
  });

  it("preserves a symlink submodule through cleanup and restart even when Git refuses its status", async () => {
    const workspace = await prepare();
    const submodule = "vendor/dependency";
    const directory = path.join(workspace.worktreePath, submodule);
    await git(workspace.worktreePath, "update-index", "--add", "--cacheinfo", `160000,${headSha},${submodule}`);
    await git(workspace.worktreePath, "commit", "-m", "TEST: dependency");
    const intended = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.mkdir(path.dirname(directory));
    await fs.symlink(repositoryPath, directory);
    const diagnostic = Buffer.from([0, 255, 13, 10, 128]);
    await fs.writeFile(path.join(repositoryPath, "diagnostic.bin"), diagnostic);
    const indexPath = path.join(workspace.worktreePath, ".git", "index");
    const externalIndexPath = path.join(repositoryPath, ".git", "index");
    const index = await fs.readFile(indexPath);
    const externalIndex = await fs.readFile(externalIndexPath);
    const cleanup = () => runtime.cleanup({ ...workspace, expectedHeadSha: intended });
    const refusal = `expected submodule path '${submodule}' not to be a symbolic link`;
    const retained = { worktreePath: workspace.worktreePath, retainedPaths: [submodule] };

    async function expectContentsPreserved() {
      expect((await fs.lstat(workspace.worktreePath)).isDirectory()).toBe(true);
      expect(await fs.readlink(directory)).toBe(repositoryPath);
      expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");
      expect(await fs.readFile(path.join(repositoryPath, "README.md"), "utf8")).toBe("Initial content\n");
      expect(await fs.readFile(path.join(directory, "diagnostic.bin"))).toEqual(diagnostic);
      expect(await fs.readFile(indexPath)).toEqual(index);
      expect(await fs.readFile(externalIndexPath)).toEqual(externalIndex);
    }

    const [outcome] = await Promise.allSettled([cleanup()]);
    if (outcome.status === "rejected") {
      expect(outcome.reason).toBeInstanceOf(Error);
      expect(outcome.reason.message).toContain("Command failed: git status ");
      expect(outcome.reason.message).toContain(refusal);
    } else {
      expect(outcome.value).toEqual(retained);
    }
    await expectContentsPreserved();

    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.recover(workspace.id)).toEqual({
      workspace,
      tabIds: [],
    });
    if (outcome.status === "rejected") await expect(cleanup()).rejects.toThrow(refusal);
    else await expect(cleanup()).resolves.toEqual(retained);
    await expectContentsPreserved();
  });

  it.each(["unreadable", "malformed", "unsafe path"])("preserves the checkout when its retention index inventory is %s", async failure => {
    const workspace = await prepare();
    const deps = dependencies();
    const run = deps.git!;
    deps.git = async (cwd, args, signal, env) => {
      if (args[0] !== "ls-files") return run(cwd, args, signal, env);
      if (failure === "unreadable") throw new Error("Cannot read index");
      return failure === "malformed" ? "invalid\0" : `H 160000 ${headSha} 0\t../outside\0`;
    };
    runtime = new ForgeRuntime(deps);
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow(/index/iu);
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");
  });

  it("publishes and reviews the intended commit while preserving staged edits, deletions, binary notes and symlinks through cleanup and restart", async () => {
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "deleted.txt"), "Committed content\n");
    await git(workspace.worktreePath, "add", "deleted.txt");
    await git(workspace.worktreePath, "commit", "-m", "FIX: complete implementation");
    const intended = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Intentionally staged\n");
    await git(workspace.worktreePath, "add", "README.md");
    const edits = Buffer.from([0, 255, 254, 10, 42]);
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), edits);
    await fs.rm(path.join(workspace.worktreePath, "deleted.txt"));
    await fs.mkdir(path.join(workspace.worktreePath, "debug_tooling"));
    const notes = "debug_tooling/notes\nwith spaces.bin";
    await fs.writeFile(path.join(workspace.worktreePath, notes), edits);
    await fs.symlink("/outside/retained-target", path.join(workspace.worktreePath, "diagnostic-link"));
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nignored.bin\n");
    await fs.writeFile(path.join(workspace.worktreePath, "ignored.bin"), edits);
    const retainedPaths = ["README.md", notes, "deleted.txt", "diagnostic-link"].sort();
    const index = await git(workspace.worktreePath, "ls-files", "--stage", "-z");
    const handoff = ready(intended, retainedPaths);

    expect(await runtime.preparePublication(workspace, "completed-attempt", handoff)).toEqual({ headSha: intended, retainedPaths });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.preparePublication(workspace, "completed-attempt", handoff)).toEqual({ headSha: intended, retainedPaths });
    expect(await runtime.publishBranch(workspace)).toBe(intended);
    await runtime.verifyPublishedWorkspace(workspace, intended);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(intended);
    expect(await git(origin, "show", `${intended}:README.md`)).toBe("Initial content");
    const review = await runtime.prepareWorkspace({ id: "exact-review", expectedRepository, baseBranch: "main", headSha: intended, baseSha: headSha, review: true });
    expect(await git(review.worktreePath, "rev-parse", "HEAD")).toBe(intended);
    expect(await fs.readFile(path.join(review.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");

    const retained = { worktreePath: workspace.worktreePath, retainedPaths: [...retainedPaths, "ignored.bin"].sort() };
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: intended })).toEqual(retained);
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: intended })).toEqual(retained);
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    await expect(prepare(workspace.id)).rejects.toThrow("contains retained files");
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"))).toEqual(edits);
    expect(await fs.readFile(path.join(workspace.worktreePath, notes))).toEqual(edits);
    expect(await fs.readFile(path.join(workspace.worktreePath, "ignored.bin"))).toEqual(edits);
    expect(await fs.readlink(path.join(workspace.worktreePath, "diagnostic-link"))).toBe("/outside/retained-target");
    await expect(fs.lstat(path.join(workspace.worktreePath, "deleted.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(workspace.worktreePath, "ls-files", "--stage", "-z")).toBe(index);
  });

  it.each(["undeclared", "wrong paths", "wrong head", "unfinished"])("requires an actionable new handoff for %s implementation", async condition => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "unfinished.txt"), "Do not lose this work\n");
    const handoff = condition === "undeclared" ? undefined : {
      ...ready(condition === "wrong head" ? "a".repeat(40) : headSha, condition === "wrong paths" ? [] : ["unfinished.txt"]),
      status: condition === "unfinished" ? "needs_work" as const : "ready" as const,
    };
    await expect(runtime.preparePublication(workspace, "attempt", handoff)).rejects.toBeInstanceOf(ForgeHandoffError);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(0);
    expect(await fs.readFile(path.join(workspace.worktreePath, "unfinished.txt"), "utf8")).toBe("Do not lose this work\n");
  });

  it.each(["bytes", "index", "mode", "head", "extra path"])("does not re-pin a recorded attempt after its %s change", async changed => {
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "First staged state\n");
    await git(workspace.worktreePath, "add", "README.md");
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Retained working state\n");
    const handoff = ready(headSha, ["README.md"]);
    await runtime.preparePublication(workspace, "attempt", handoff);
    if (changed === "bytes") await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Changed after handoff\n");
    if (changed === "index") await git(workspace.worktreePath, "add", "README.md");
    if (changed === "mode") await fs.chmod(path.join(workspace.worktreePath, "README.md"), 0o755);
    if (changed === "head") await git(workspace.worktreePath, "commit", "-m", "FIX: later implementation");
    if (changed === "extra path") await fs.writeFile(path.join(workspace.worktreePath, "later.txt"), "Later notes\n");
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.preparePublication(workspace, "attempt", handoff)).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(runtime.publishBranch(workspace)).rejects.toThrow();
    await expect(git(origin, "rev-parse", workspace.branch)).rejects.toThrow();
  });

  it("accepts a new completed attempt while refusing to replay its superseded handoff", async () => {
    const workspace = await prepare();
    await runtime.preparePublication(workspace, "first", undefined);
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retained notes\n");
    await runtime.preparePublication(workspace, "second", ready(headSha, ["notes.txt"]));
    await expect(runtime.preparePublication(workspace, "first", ready(headSha, ["notes.txt"]))).rejects.toThrow("superseded");
    expect(await runtime.publishBranch(workspace)).toBe(headSha);
  });

  it.each([false, true])("reconciles a lost publication response without repeating the push after restart (Git ownership interrupted: %s)", async interrupted => {
    const deps = dependencies();
    const runGit = deps.git!;
    let pushes = 0;
    deps.git = async (cwd, args, signal, environment) => {
      const result = await runGit(cwd, args, signal, environment);
      if (args[0] === "push" && ++pushes === 1) throw new Error("The push response was lost");
      return result;
    };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Keep me\n");
    const handoff = ready(headSha, ["notes.txt"]);
    await runtime.preparePublication(workspace, "attempt", handoff);
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("response was lost");
    if (interrupted) {
      const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, gitPending: true }));
    }
    runtime = new ForgeRuntime(deps);
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    await runtime.preparePublication(workspace, "attempt", handoff);
    expect(await runtime.publishBranch(workspace)).toBe(headSha);
    expect(pushes).toBe(1);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Keep me\n");
  });

  it("preserves unresolved Git ownership when an interrupted push cannot be confirmed remotely", async () => {
    const deps = dependencies();
    const runGit = deps.git!;
    let pushes = 0;
    deps.git = async (cwd, args, signal, environment) => {
      if (args[0] === "push") {
        pushes++;
        throw new Error("Publication interrupted before remote confirmation");
      }
      return runGit(cwd, args, signal, environment);
    };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retain uncertain work\n");
    await runtime.preparePublication(workspace, "attempt", ready(headSha, ["notes.txt"]));
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Publication interrupted");
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, gitPending: true }));
    runtime = new ForgeRuntime(deps);
    await expect(runtime.recover(workspace.id)).rejects.toThrow("publication remains uncertain");
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("publication remains uncertain");
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Git operation is unresolved");
    expect(JSON.parse(await fs.readFile(manifestPath, "utf8")).gitPending).toBe(true);
    expect(pushes).toBe(1);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Retain uncertain work\n");
  });

  it.each([false, true])("allows a fresh continuation only before publication intent exists (push attempted: %s)", async pushed => {
    const deps = dependencies();
    const runGit = deps.git!;
    let pushes = 0;
    deps.git = async (cwd, args, signal, environment) => {
      const result = await runGit(cwd, args, signal, environment);
      if (args[0] === "push") {
        pushes++;
        throw new Error("The push response was lost");
      }
      return result;
    };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Recorded notes\n");
    await runtime.preparePublication(workspace, "attempt", ready(headSha, ["notes.txt"]));
    if (pushed) await expect(runtime.publishBranch(workspace)).rejects.toThrow("response was lost");
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "New notes\n");
    runtime = new ForgeRuntime(deps);
    await expect(runtime.publishBranch(workspace)).rejects.toMatchObject({ name: "ForgeHandoffError", publicationNotStarted: !pushed });
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(pushed ? "Resume with message" : "Continue with message");
    expect(pushes).toBe(pushed ? 1 : 0);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("New notes\n");
  });

  it("retains ignored directories and new unreported files when retiring a completed checkout", async () => {
    const workspace = await prepare();
    await runtime.preparePublication(workspace, "attempt", ready(headSha, []));
    await runtime.publishBranch(workspace);
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\ndiagnostics/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "diagnostics"));
    await fs.writeFile(path.join(workspace.worktreePath, "diagnostics/result.bin"), Buffer.from([0, 255]));
    await fs.writeFile(path.join(workspace.worktreePath, "later.txt"), "New notes\n");
    await expect(runtime.verifyPublishedWorkspace(workspace, headSha)).rejects.toThrow("changed after");
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toEqual({
      worktreePath: workspace.worktreePath, retainedPaths: ["diagnostics", "later.txt"],
    });
    expect(await fs.readFile(path.join(workspace.worktreePath, "diagnostics/result.bin"))).toEqual(Buffer.from([0, 255]));
  });

  it("removes ignored dependency/build trees while retaining specific source notes", async () => {
    const workspace = await prepare();
    await runtime.preparePublication(workspace, "attempt", ready(headSha, []));
    await runtime.publishBranch(workspace);
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nnode_modules/\ndist/\n");
    for (const directory of ["node_modules", "dist"]) {
      await fs.mkdir(path.join(workspace.worktreePath, directory));
      await fs.writeFile(path.join(workspace.worktreePath, directory, "generated.bin"), Buffer.alloc(32 * 1024));
    }
    await fs.writeFile(path.join(workspace.worktreePath, "research.txt"), "Keep the source investigation\n");
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: ["research.txt"] });
    for (const directory of ["node_modules", "dist"]) await expect(fs.lstat(path.join(workspace.worktreePath, directory))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace.worktreePath, "research.txt"), "utf8")).toBe("Keep the source investigation\n");
    await fs.mkdir(path.join(workspace.worktreePath, "dist"));
    await fs.writeFile(path.join(workspace.worktreePath, "dist", "later.bin"), Buffer.alloc(32 * 1024));
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: ["research.txt"] });
    await expect(fs.lstat(path.join(workspace.worktreePath, "dist"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("publishes ignored evidence separately and prunes generated siblings through cleanup and restart", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/evidence.log"), Buffer.from([0, 255]));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/generated.bin"), Buffer.alloc(128 * 1024));
    const handoff = { ...ready(headSha, []), retainedEvidencePaths: [".cache/evidence.log"] };
    expect(await runtime.preparePublication(workspace, "ignored-evidence", handoff)).toEqual({ headSha, retainedPaths: [], retainedEvidencePaths: [".cache/evidence.log"] });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.preparePublication(workspace, "ignored-evidence", handoff)).toEqual({ headSha, retainedPaths: [], retainedEvidencePaths: [".cache/evidence.log"] });
    await runtime.publishBranch(workspace);
    await runtime.verifyPublishedWorkspace(workspace, headSha);
    const retained = await runtime.cleanup({ ...workspace, issueClosed: true, expectedHeadSha: headSha });
    expect(retained).toMatchObject({ worktreePath: workspace.worktreePath, retainedPaths: [".cache/evidence.log"], reason: expect.stringContaining('".cache/evidence.log"') });
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/generated.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cache/evidence.log"))).toEqual(Buffer.from([0, 255]));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/later.bin"), Buffer.alloc(128 * 1024));
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toEqual(retained);
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/later.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cache/evidence.log"))).toEqual(Buffer.from([0, 255]));
  });

  it("requires a specific evidence file instead of a generated tree, and retains it until authoritative retirement", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\ndist/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "dist"));
    await fs.writeFile(path.join(workspace.worktreePath, "dist/research.bin"), Buffer.from([0, 255]));
    await expect(runtime.preparePublication(workspace, "directory-evidence", { ...ready(headSha, []), retainedEvidencePaths: ["dist"] })).rejects.toThrow("specific evidence files");
    await runtime.preparePublication(workspace, "directory-evidence", { ...ready(headSha, []), retainedEvidencePaths: ["dist/research.bin"] });
    expect(await runtime.cleanup({ ...workspace, issueClosed: true, expectedHeadSha: headSha })).toMatchObject({ retainedPaths: ["dist/research.bin"], reason: expect.stringContaining('"dist/research.bin"') });
    expect(await fs.readFile(path.join(workspace.worktreePath, "dist/research.bin"))).toEqual(Buffer.from([0, 255]));
  });

  it("rejects a report above the storage bound through the production publication handoff", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nreports/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "reports"));
    const file = await fs.open(path.join(workspace.worktreePath, "reports/coverage.json"), "w");
    await file.truncate(256 * 1024 * 1024 + 1); await file.close();
    await expect(runtime.preparePublication(workspace, "oversized-evidence", { ...ready(headSha, []), retainedEvidencePaths: ["reports"] })).rejects.toThrow(/256 MiB/);
    expect((await fs.stat(path.join(workspace.worktreePath, "reports/coverage.json"))).size).toBe(256 * 1024 * 1024 + 1);
    await expect(git(origin, "rev-parse", workspace.branch)).rejects.toThrow();
  });

  it.each(["between batches", "after interrupted export"] as const)("protects named multiarchive evidence changed %s after the real publication handoff", async changed => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nreports/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "reports"));
    for (let index = 0; index < 513; index++)
      await fs.writeFile(path.join(workspace.worktreePath, "reports/report-" + index.toString().padStart(4, "0") + ".log"), "Validated evidence");
    await runtime.preparePublication(workspace, "named-multiarchive", { ...ready(headSha, []), retainedEvidencePaths: ["reports"] });
    await runtime.publishBranch(workspace);
    const lastReport = path.join(workspace.worktreePath, "reports/report-0512.log");
    const cleanup = { ...workspace, expectedHeadSha: headSha, retireEvidence: { attemptId: "named-multiarchive", commitSha: headSha, paths: ["reports"] } };
    const originalExport = ForgeCheckoutEvidence.prototype.export;
    let exports = 0;
    const interrupted = vi.spyOn(ForgeCheckoutEvidence.prototype, "export").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      exports++;
      if (changed === "after interrupted export" && exports === 2) throw new Error("Storage unavailable");
      const manifest = await originalExport.apply(this, args);
      if (changed === "between batches" && exports === 1) await fs.writeFile(lastReport, "Later unpublished investigation");
      return manifest;
    });
    try {
      await expect(runtime.cleanup(cleanup)).rejects.toThrow(changed === "between batches" ? /changed after the validated/ : /Storage unavailable/);
    } finally { interrupted.mockRestore(); }
    if (changed === "after interrupted export") {
      await fs.writeFile(lastReport, "Later unpublished investigation");
      runtime = new ForgeRuntime(dependencies());
      await expect(runtime.cleanup(cleanup)).rejects.toThrow(/changed after the validated/);
    }
    expect(await fs.readFile(lastReport, "utf8")).toBe("Later unpublished investigation");
    expect(await fs.readFile(path.join(workspace.worktreePath, "reports/report-0000.log"), "utf8")).toBe("Validated evidence");
    const owned = JSON.parse(await fs.readFile(path.join(root, "data/forge-workers/workspaces", workspace.id + ".json"), "utf8"));
    expect(owned.checkoutEvidenceRemovalStarted).toBeUndefined();
  }, 20_000);

  it("preserves named reports changed after the validated handoff during authoritative retirement", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nreports/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "reports"));
    await fs.writeFile(path.join(workspace.worktreePath, "reports/run.log"), "Validated evidence");
    await runtime.preparePublication(workspace, "named-evidence", { ...ready(headSha, []), retainedEvidencePaths: ["reports/run.log"] });
    await fs.writeFile(path.join(workspace.worktreePath, "reports/run.log"), "Later unpublished investigation");
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha, retireEvidence: { attemptId: "named-evidence", commitSha: headSha, paths: [] } })).rejects.toThrow(/changed after the validated/);
    expect(await fs.readFile(path.join(workspace.worktreePath, "reports/run.log"), "utf8")).toBe("Later unpublished investigation");
  });

  it.each(["bytes", "removed", "no longer ignored", "new file in evidence directory"] as const)("protects declared ignored evidence from a %s change before publication after restart", async changed => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/evidence.log"), "Recorded evidence\n");
    const handoff = { ...ready(headSha, []), retainedEvidencePaths: [".cache"] };
    await runtime.preparePublication(workspace, "ignored-evidence", handoff);
    if (changed === "bytes") await fs.writeFile(path.join(workspace.worktreePath, ".cache/evidence.log"), "Changed evidence\n");
    if (changed === "removed") await fs.rm(path.join(workspace.worktreePath, ".cache"), { recursive: true });
    if (changed === "no longer ignored") await fs.writeFile(path.join(workspace.worktreePath, ".git/info/exclude"), "");
    if (changed === "new file in evidence directory") await fs.writeFile(path.join(workspace.worktreePath, ".cache/new.log"), "Later evidence\n");
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.preparePublication(workspace, "ignored-evidence", handoff)).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(runtime.publishBranch(workspace)).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(runtime.verifyPublishedWorkspace(workspace, headSha)).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(git(origin, "rev-parse", workspace.branch)).rejects.toThrow();
  });

  it.each(["missing", "tracked", "Git metadata", "symbolic link", "symbolic-link parent", "escaping path", "duplicate"] as const)("rejects %s as ignored evidence while retaining the checkout", async invalid => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/evidence.log"), "Recorded evidence\n");
    await fs.symlink(repositoryPath, path.join(workspace.worktreePath, ".cache/link"));
    const retainedEvidencePaths = invalid === "missing" ? [".cache/missing"] : invalid === "tracked" ? ["README.md"] : invalid === "Git metadata" ? [".git/info/exclude"] :
      invalid === "symbolic link" ? [".cache/link"] : invalid === "symbolic-link parent" ? [".cache/link/README.md"] : invalid === "escaping path" ? ["../outside"] : [".cache/evidence.log", ".cache/evidence.log"];
    await expect(runtime.preparePublication(workspace, "ignored-evidence", { ...ready(headSha, []), retainedEvidencePaths })).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(git(origin, "rev-parse", workspace.branch)).rejects.toThrow();
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cache/evidence.log"), "utf8")).toBe("Recorded evidence\n");
    expect(await fs.readlink(path.join(workspace.worktreePath, ".cache/link"))).toBe(repositoryPath);
  });

  it("finds generated descendants hidden under an unknown ignored directory while preserving source evidence", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cloudx/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cloudx/ci/node_modules"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, ".cloudx/ci/node_modules/large.bin"), Buffer.alloc(128 * 1024));
    await fs.writeFile(path.join(workspace.worktreePath, ".cloudx/notes.txt"), "Keep this evidence\n");
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toMatchObject({ retainedPaths: [".cloudx"] });
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cloudx/ci/node_modules"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cloudx/notes.txt"), "utf8")).toBe("Keep this evidence\n");
  });

  it("removes a generated-only environment hidden beneath an unknown ignored directory", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cloudx/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cloudx/ci/node_modules"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, ".cloudx/ci/node_modules/large.bin"), Buffer.alloc(128 * 1024));
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toBeUndefined();
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves a nested repository and its uncommitted source while pruning generated siblings", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache/project/.git"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/project/.git/local-state"), "Valuable repository state\n");
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/project/uncommitted-source.ts"), "export const unfinished = true;\n");
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/generated.bin"), Buffer.alloc(128 * 1024));
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toMatchObject({ retainedPaths: [".cache/project"], reason: expect.stringContaining('".cache/project"') });
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/generated.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cache/project/.git/local-state"), "utf8")).toBe("Valuable repository state\n");
    expect(await fs.readFile(path.join(workspace.worktreePath, ".cache/project/uncommitted-source.ts"), "utf8")).toBe("export const unfinished = true;\n");
  });

  it("preserves a nested generated parent replaced by an outside symlink after the scan", async () => {
    const deps = dependencies();
    const runGit = deps.git!;
    let workspace: ForgeWorkspace;
    const moved = path.join(root, "moved-parent");
    const outside = path.join(root, "outside");
    deps.git = async (cwd, args, signal, environment) => {
      const result = await runGit(cwd, args, signal, environment);
      if (workspace && args[0] === "ls-files" && args.at(-1) === "packages/app/node_modules") {
        await fs.rename(path.join(workspace.worktreePath, "packages/app"), moved);
        await fs.symlink(outside, path.join(workspace.worktreePath, "packages/app"));
      }
      return result;
    };
    runtime = new ForgeRuntime(deps);
    workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\npackages/app/node_modules/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "packages/app/node_modules"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, "packages/app/node_modules/generated.bin"), "Original generated data\n");
    await fs.mkdir(path.join(outside, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(outside, "node_modules/valuable.bin"), "Outside valuable data\n");
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("parent changed");
    expect(await fs.readlink(path.join(workspace.worktreePath, "packages/app"))).toBe(outside);
    expect(await fs.readFile(path.join(outside, "node_modules/valuable.bin"), "utf8")).toBe("Outside valuable data\n");
    expect(await fs.readFile(path.join(moved, "node_modules/generated.bin"), "utf8")).toBe("Original generated data\n");
  });

  it("removes an unchanged issue checkout after closure before any publication", async () => {
    const workspace = await prepare();
    await runtime.cleanup({ ...workspace, issueClosed: true });
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains unpublished commit history on issue closure and reloads its visible reason", async () => {
    const workspace = await prepare();
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: unpublished reasoning");
    const unpublished = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const retained = await runtime.cleanup({ ...workspace, issueClosed: true });
    expect(retained).toMatchObject({ worktreePath: workspace.worktreePath, retainedPaths: [".git"], reason: expect.stringContaining("unpublished Git history") });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, issueClosed: true })).toEqual(retained);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(unpublished);
  });

  it.each(["stash", "alternate branch", "alternate tag"] as const)("preserves unpublished %s at a clean base head through issue closure and restart while reclaiming generated siblings", async history => {
    const workspace = await prepare();
    let retainedRef: string;
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Unpublished experiment\n");
    if (history === "stash") {
      await git(workspace.worktreePath, "stash", "push", "-m", "Saved unpublished experiment");
      retainedRef = "refs/stash";
    } else {
      await git(workspace.worktreePath, "switch", "-c", "experiment");
      await git(workspace.worktreePath, "add", "README.md");
      await git(workspace.worktreePath, "commit", "-m", "TEST: unpublished experiment");
      retainedRef = "refs/heads/experiment";
      if (history === "alternate tag") {
        await git(workspace.worktreePath, "tag", "saved-experiment");
        retainedRef = "refs/tags/saved-experiment";
      }
      await git(workspace.worktreePath, "switch", workspace.branch);
      if (history === "alternate tag") await git(workspace.worktreePath, "branch", "-D", "experiment");
    }
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1")).toBe("");
    const unpublished = await git(workspace.worktreePath, "rev-parse", retainedRef);
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/generated.bin"), Buffer.alloc(128 * 1024));

    const retained = await runtime.cleanup({ ...workspace, issueClosed: true });
    expect(retained).toMatchObject({ retainedPaths: [".git"], reason: expect.stringContaining(retainedRef) });
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/generated.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(workspace.worktreePath, "rev-parse", retainedRef)).toBe(unpublished);
    expect(await git(workspace.worktreePath, "show", `${retainedRef}:README.md`)).toBe("Unpublished experiment");

    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/later.bin"), Buffer.alloc(128 * 1024));
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, issueClosed: true })).toEqual(retained);
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/later.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(workspace.worktreePath, "rev-parse", retainedRef)).toBe(unpublished);
    expect(await git(workspace.worktreePath, "show", `${retainedRef}:README.md`)).toBe("Unpublished experiment");
  });

  it("removes a closed checkout when alternate refs only name recorded published history", async () => {
    const workspace = await prepare();
    await git(workspace.worktreePath, "branch", "published-alias");
    await git(workspace.worktreePath, "tag", "published-tag");
    await git(workspace.worktreePath, "tag", "-a", "published-annotated-tag", "-m", "Published history");
    expect(await runtime.cleanup({ ...workspace, issueClosed: true })).toBeUndefined();
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves alternate unpublished refs when retiring the recorded published head", async () => {
    const workspace = await prepare();
    await git(workspace.worktreePath, "switch", "-c", "experiment");
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: unpublished alternative");
    const unpublished = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await git(workspace.worktreePath, "switch", workspace.branch);
    await runtime.preparePublication(workspace, "attempt", ready(headSha, []));
    await runtime.publishBranch(workspace);
    const retained = await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    expect(retained).toMatchObject({ retainedPaths: [".git"], reason: expect.stringContaining("refs/heads/experiment") });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).toEqual(retained);
    expect(await git(workspace.worktreePath, "rev-parse", "refs/heads/experiment")).toBe(unpublished);
  });

  it("preserves an unpublished ignored bare repository through issue closure and restart while reclaiming generated siblings", async () => {
    const workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, ".cache"));
    const barePath = path.join(workspace.worktreePath, ".cache/local.git");
    await git(workspace.worktreePath, "init", "--bare", barePath);
    await git(workspace.worktreePath, "switch", "-c", "experiment");
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Unpublished bare history\n");
    await git(workspace.worktreePath, "add", "README.md");
    await git(workspace.worktreePath, "commit", "-m", "TEST: unpublished bare history");
    const unpublished = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await git(workspace.worktreePath, "push", barePath, "HEAD:refs/heads/saved-experiment");
    await git(workspace.worktreePath, "switch", workspace.branch);
    await git(workspace.worktreePath, "branch", "-D", "experiment");
    await fs.writeFile(path.join(workspace.worktreePath, ".cache/generated.bin"), Buffer.alloc(128 * 1024));

    const retained = await runtime.cleanup({ ...workspace, issueClosed: true });
    expect(retained).toMatchObject({ retainedPaths: [".cache/local.git"], reason: expect.stringContaining('".cache/local.git"') });
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/generated.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(barePath, "rev-parse", "refs/heads/saved-experiment")).toBe(unpublished);
    expect(await git(barePath, "show", "refs/heads/saved-experiment:README.md")).toBe("Unpublished bare history");

    await fs.writeFile(path.join(workspace.worktreePath, ".cache/later.bin"), Buffer.alloc(128 * 1024));
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.cleanup({ ...workspace, issueClosed: true })).toEqual(retained);
    await expect(fs.lstat(path.join(workspace.worktreePath, ".cache/later.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(barePath, "rev-parse", "refs/heads/saved-experiment")).toBe(unpublished);
    expect(await git(barePath, "show", "refs/heads/saved-experiment:README.md")).toBe("Unpublished bare history");
  });

  it("preserves a bare repository and outside data when an ignored parent is replaced after its scan", async () => {
    const deps = dependencies();
    const runGit = deps.git!;
    let workspace: ForgeWorkspace;
    const moved = path.join(root, "moved-cache");
    const outside = path.join(root, "outside");
    deps.git = async (cwd, args, signal, environment) => {
      const result = await runGit(cwd, args, signal, environment);
      if (workspace && args[0] === "ls-files" && args.at(-1) === "packages/app/.cache") {
        await fs.rename(path.join(workspace.worktreePath, "packages/app"), moved);
        await fs.symlink(outside, path.join(workspace.worktreePath, "packages/app"));
      }
      return result;
    };
    runtime = new ForgeRuntime(deps);
    workspace = await prepare();
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\npackages/app/.cache/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "packages/app/.cache"), { recursive: true });
    await git(workspace.worktreePath, "init", "--bare", path.join(workspace.worktreePath, "packages/app/.cache/local.git"));
    await fs.writeFile(path.join(workspace.worktreePath, "packages/app/.cache/generated.bin"), "Original generated data\n");
    await fs.mkdir(path.join(outside, ".cache"), { recursive: true });
    await fs.writeFile(path.join(outside, ".cache/valuable.bin"), "Outside valuable data\n");

    await expect(runtime.cleanup({ ...workspace, issueClosed: true })).rejects.toThrow("parent changed");
    expect(await fs.readlink(path.join(workspace.worktreePath, "packages/app"))).toBe(outside);
    expect(await fs.readFile(path.join(outside, ".cache/valuable.bin"), "utf8")).toBe("Outside valuable data\n");
    expect(await git(path.join(moved, ".cache/local.git"), "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await fs.readFile(path.join(moved, ".cache/generated.bin"), "utf8")).toBe("Original generated data\n");
  });

  it("preserves retained files during base synchronization and still rejects replaced checkout ownership", async () => {
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retained work\n");
    await runtime.preparePublication(workspace, "attempt", ready(headSha, ["notes.txt"]));
    await runtime.publishBranch(workspace);
    expect(await runtime.updateIssueBranch(workspace, headSha, "main")).toBe(headSha);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Retained work\n");
    await expect(runtime.syncPublishedBranch(workspace, headSha, headSha)).rejects.toThrow("retained checkout");
    await fs.rename(workspace.worktreePath, `${workspace.worktreePath}-original`);
    await fs.mkdir(workspace.worktreePath);
    await fs.writeFile(path.join(workspace.worktreePath, "foreign.txt"), "Foreign work\n");
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("ownership changed");
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("ownership changed");
    expect(await fs.readFile(path.join(workspace.worktreePath, "foreign.txt"), "utf8")).toBe("Foreign work\n");
    expect(await fs.readFile(path.join(`${workspace.worktreePath}-original`, "notes.txt"), "utf8")).toBe("Retained work\n");
  });

  it("preserves a clean checkout with an unfinished Git operation and rejects malformed retained ownership", async () => {
    const workspace = await prepare();
    await fs.writeFile(path.join(workspace.worktreePath, ".git/MERGE_HEAD"), headSha);
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Git operation is already in progress");
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git/MERGE_HEAD"), "utf8")).toBe(headSha);
    await fs.rm(path.join(workspace.worktreePath, ".git/MERGE_HEAD"));
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Keep notes\n");
    await runtime.preparePublication(workspace, "attempt", ready(headSha, ["notes.txt"]));
    const manifestPath = path.join(root, "data/forge-workers/workspaces", `${workspace.id}.json`);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    manifest.publicationHandoffs.attempt.fingerprint = "invalid";
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("ownership record is missing or invalid");
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Keep notes\n");
  });

  it.each(["MERGE_HEAD", "rebase-merge", "sequencer", "index.lock"])("requires worker continuation for a ready report with unfinished %s state", async state => {
    const workspace = await prepare();
    const pendingPath = path.join(workspace.worktreePath, ".git", state);
    if (state === "rebase-merge" || state === "sequencer") await fs.mkdir(pendingPath);
    else await fs.writeFile(pendingPath, state === "MERGE_HEAD" ? headSha : "Lock ownership");
    await expect(runtime.preparePublication(workspace, "attempt", ready(headSha, []))).rejects.toBeInstanceOf(ForgeHandoffError);
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Git operation is already in progress");
    expect(await fs.lstat(pendingPath)).toBeDefined();
    expect(await git(origin, "branch", "--list", workspace.branch)).toBe("");
  });
});

describe("ForgeRuntime owned branch updates", () => {
  async function publishedIssue(conflict = false) {
    const workspace = await prepare();
    const file = conflict ? "README.md" : "issue.txt";
    await fs.writeFile(path.join(workspace.worktreePath, file), "Published issue work\n");
    await git(workspace.worktreePath, "add", file);
    await git(workspace.worktreePath, "commit", "-m", "TEST: issue work");
    const publishedHead = await runtime.publishBranch(workspace);
    return { workspace, publishedHead };
  }

  async function advanceTarget(file = "target.txt", content = "New target work\n") {
    await fs.writeFile(path.join(repositoryPath, file), content);
    await git(repositoryPath, "add", file);
    await git(repositoryPath, "commit", "-m", "TEST: target advances");
    await git(repositoryPath, "push", "origin", "main");
    return git(repositoryPath, "rev-parse", "HEAD");
  }

  async function ownership(id: string) {
    const file = path.join(root, "data", "forge-workers", "workspaces", `${id}.json`);
    return { file, value: JSON.parse(await fs.readFile(file, "utf8")) };
  }

  async function alreadyPublishedIssue() {
    const { workspace, publishedHead } = await publishedIssue();
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: externally published update");
    const nextHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await git(workspace.worktreePath, "push", origin, `HEAD:refs/heads/${workspace.branch}`);
    return { workspace, publishedHead, nextHead };
  }

  async function completedCiRepair() {
    const { workspace, publishedHead } = await publishedIssue();
    await fs.writeFile(path.join(workspace.worktreePath, "repair.txt"), "Completed repair\n");
    await git(workspace.worktreePath, "add", "repair.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: repair failing CI");
    const repairedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.writeFile(path.join(workspace.worktreePath, "validation.log"), "Repair reproduced and passes\n");
    await runtime.preparePublication(workspace, "ci-repair", { headSha: repairedHead, status: "ready", retainedPaths: ["validation.log"],
      details: "The committed repair passed independently; retain the reproduction log." });
    return { workspace, publishedHead, repairedHead, lease: { purpose: "ci_repair" as const, expectedRemoteHeadSha: publishedHead } };
  }

  async function completedContinuation(rewrite = true) {
    const { workspace, publishedHead } = await publishedIssue();
    if (rewrite) {
      await advanceTarget();
      await git(workspace.worktreePath, "fetch", origin, "main");
      await git(workspace.worktreePath, "rebase", "FETCH_HEAD");
    }
    await fs.writeFile(path.join(workspace.worktreePath, "review-fix.txt"), "Completed review feedback\n");
    await git(workspace.worktreePath, "add", "review-fix.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: address review feedback");
    const completedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nvalidation.log\n");
    await fs.writeFile(path.join(workspace.worktreePath, "validation.log"), "Completed rewritten head passes focused validation\n");
    await runtime.preparePublication(workspace, "review-continuation", { headSha: completedHead, status: "ready", retainedPaths: [],
      retainedEvidencePaths: ["validation.log"], details: "Review fixes validated at the completed head." });
    const continuation: ForgeContinuationPublication = { repository: { ...expectedRepository }, branch: workspace.branch,
      attemptId: "review-continuation", previousHeadSha: publishedHead };
    return { workspace, publishedHead, completedHead, continuation };
  }

  async function interruptRewriteProcess(
    workspace: ForgeWorkspace,
    continuation: ForgeContinuationPublication,
    completedHead: string,
    checkpoint: "prepared" | "dispatched" | "delivered",
  ) {
    const reached = path.join(root, "rewrite-checkpoint");
    const source = `
      import fs from "node:fs";
      import { ForgeRuntime } from ${JSON.stringify(new URL("./ForgeRuntime.ts", import.meta.url).href)};
      import { PathPolicy } from ${JSON.stringify(new URL("../pathPolicy.ts", import.meta.url).href)};
      import { JsonStateFile } from ${JSON.stringify(new URL("../jsonStateFile.ts", import.meta.url).href)};
      const checkpoint = ${JSON.stringify(checkpoint)};
      const stop = () => {
        fs.writeFileSync(${JSON.stringify(reached)}, "reached");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      const write = JsonStateFile.prototype.write;
      JsonStateFile.prototype.write = async function(value) {
        await write.call(this, value);
        if (value?.gitPending && value?.completedRewrite?.dispatch?.phase === checkpoint) stop();
      };
      const runtime = new ForgeRuntime({
        dataDir: ${JSON.stringify(path.join(root, "data"))}, pathPolicy: new PathPolicy([${JSON.stringify(root)}]),
        sessions: { listTabs: () => [], getTab: () => undefined }, workspace: {}, workspaceCommands: {}, rulesSkills: {},
        gitAccess: async () => ({ cloneUrl: "https://github.com/cloudx/test.git", authorization: "Basic fixture-secret" }),
        logger: { info() {}, warn() {}, error() {}, debug(fields) {
          if (checkpoint === "delivered" && fields.event === "git.completed" && fields.command === "push") stop();
        } },
      });
      await runtime.publishCompletedRewrite(${JSON.stringify(workspace)}, ${JSON.stringify(continuation)}, ${JSON.stringify(completedHead)});
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], {
      cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk.toString(); });
    const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
    try {
      await vi.waitFor(async () => {
        if (child.exitCode !== null) throw new Error(`Rewrite child exited before its ${checkpoint} checkpoint: ${errors}`);
        expect(await fs.readFile(reached, "utf8")).toBe("reached");
      }, { timeout: 10_000, interval: 20 });
    } catch (error) {
      child.kill("SIGKILL"); await closed;
      throw error;
    }
    return { async kill() { child.kill("SIGKILL"); await closed; } };
  }

  it.each(["prepared", "dispatched", "delivered"] as const)("recovers an exact completed rewrite after the owner process dies at the %s dispatch checkpoint", async checkpoint => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const before = (await ownership(workspace.id)).value;
    const { records } = await installGitFixture();
    const child = await interruptRewriteProcess(workspace, continuation, completedHead, checkpoint);
    const deps = dependencies(); delete deps.git;
    runtime = new ForgeRuntime(deps);
    try {
      const pending = (await ownership(workspace.id)).value;
      expect(pending).toMatchObject({ gitPending: true, completedRewrite: {
        attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: false,
        dispatch: { phase: checkpoint === "prepared" ? "prepared" : "dispatched", owner: { pid: expect.any(Number), started: expect.any(String) } },
      } });
      await expect(runtime.cleanup({ ...workspace, expectedHeadSha: publishedHead, issueClosed: true })).rejects.toThrow(/Git operation/);
      if (checkpoint !== "delivered") {
        const unresolved = checkpoint === "prepared" ? /launch receipt is missing or invalid/ : /still alive/;
        await expect(runtime.recover(workspace.id)).rejects.toThrow(unresolved);
        await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow(unresolved);
        expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
      }
    } finally { await child.kill(); }

    await vi.waitFor(async () => { await runtime.recover(workspace.id); }, { timeout: 10_000, interval: 20 });
    expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: false,
      completedRewrite: { confirmed: checkpoint === "delivered" }, publicationHandoffs: before.publicationHandoffs });
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(checkpoint === "delivered" ? completedHead : publishedHead);
    expect(await runtime.publishCompletedRewrite(workspace, continuation, completedHead)).toBe(completedHead);
    const pushes = (await fs.readFile(records, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.args.includes("push"));
    expect(pushes).toHaveLength(1);
    expect(pushes[0].args).toContain(`--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
    expect((await ownership(workspace.id)).value.completedRewrite).toEqual({ attemptId: continuation.attemptId, previousHeadSha: publishedHead,
      headSha: completedHead, confirmed: true });
  }, 30_000);

  it.each(["remote head", "local head", "completion receipt", "receipt directory", "owner identity", "execution path"] as const)("preserves interrupted rewrite ownership when the %s changes after the real owner exits", async changed => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const { records } = await installGitFixture();
    const child = await interruptRewriteProcess(workspace, continuation, completedHead, changed === "completion receipt" ? "dispatched" : "prepared");
    await child.kill();
    const saved = await ownership(workspace.id);
    const dispatch = saved.value.completedRewrite.dispatch;
    if (changed === "remote head") {
      await git(repositoryPath, "commit", "--allow-empty", "-m", "TEST: concurrent remote work");
      await git(repositoryPath, "push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, origin, `HEAD:refs/heads/${workspace.branch}`);
    }
    if (changed === "local head") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: later local work");
    if (changed === "completion receipt") {
      const receipt = path.join(dispatch.execution.directory, "complete.json");
      await vi.waitFor(async () => { expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toHaveProperty("exitCode"); }, { timeout: 10_000 });
      await fs.writeFile(receipt, JSON.stringify({ executionId: "different execution", exitCode: 0 }));
    }
    if (changed === "receipt directory") {
      await fs.rename(dispatch.execution.directory, dispatch.execution.directory + "-original");
      await fs.mkdir(dispatch.execution.directory);
    }
    if (changed === "owner identity" || changed === "execution path") {
      if (changed === "owner identity") dispatch.owner.pid = 0;
      else dispatch.execution.directory = root;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    const deps = dependencies(); delete deps.git;
    runtime = new ForgeRuntime(deps);

    await expect(runtime.recover(workspace.id)).rejects.toThrow(/changed|ownership|completion evidence|HEAD/iu);
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow();

    expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: true, completedRewrite: { confirmed: false, dispatch } });
    expect((await fs.readFile(records, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.args.includes("push")))
      .toHaveLength(changed === "remote head" ? 1 : 0);
    if (changed !== "remote head") expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  }, 30_000);

  it("cancels a supervised rewrite only after the Git process and its descendants have ended", async () => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const { children } = await installGitFixture(false, undefined, undefined, true);
    const deps = dependencies(); delete deps.git;
    runtime = new ForgeRuntime(deps);
    const controller = new AbortController();
    const pending = runtime.publishCompletedRewrite(workspace, continuation, completedHead, controller.signal);
    // Observe the rejection immediately while waiting for the real subprocess boundary.
    void pending.catch(() => undefined);
    try {
      let pids: number[] = [];
      await vi.waitFor(async () => { pids = JSON.parse(await fs.readFile(children, "utf8")); expect(pids).toHaveLength(2); }, { timeout: 10_000 });
      controller.abort(new Error("Stop completed rewrite dispatch"));
      await expect(pending).rejects.toThrow("Stop completed rewrite dispatch");
      for (const pid of pids) {
        const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
        expect(stat === undefined || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")).toBe(true);
      }
      expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: false, completedRewrite: { confirmed: false } });
      expect((await ownership(workspace.id)).value.completedRewrite.dispatch).toBeUndefined();
      expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
      expect(await runtime.recover(workspace.id)).toMatchObject({ workspace });
    } finally { controller.abort(); await pending.catch(() => undefined); }
  }, 30_000);

  it.each(["recover", "publishCompletedRewrite"] as const)("retains an uncertain prepared rewrite, then accepts exact supervisor completion through %s in the same server process", async recovery => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const before = (await ownership(workspace.id)).value;
    const { records } = await installGitFixture();
    const deps = dependencies(); delete deps.git;
    runtime = new ForgeRuntime(deps);
    const ready = TerminalSupervisor.prototype.ready;
    const terminate = TerminalSupervisor.prototype.terminate;
    let supervisor: TerminalSupervisor | undefined;
    const startup = vi.spyOn(TerminalSupervisor.prototype, "ready").mockImplementation(async function (this: TerminalSupervisor) {
      supervisor = this;
      await ready.call(this);
      throw new Error("Startup acknowledgement unavailable");
    });
    const shutdown = vi.spyOn(TerminalSupervisor.prototype, "terminate").mockRejectedValue(new Error("Shutdown deadline expired without descendant proof"));
    try {
      await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow(/still alive/);
      const saved = (await ownership(workspace.id)).value;
      expect(saved).toMatchObject({ gitPending: true, completedRewrite: { confirmed: false, dispatch: { phase: "prepared", owner: { pid: process.pid } } } });
      expect((await fs.stat(saved.completedRewrite.dispatch.execution.directory)).isDirectory()).toBe(true);
      await expect(runtime.recover(workspace.id)).rejects.toThrow(/still alive/);
      await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow(/still alive/);
      await expect(runtime.cleanup({ ...workspace, expectedHeadSha: publishedHead, issueClosed: true })).rejects.toThrow(/Git operation/);
      expect((await fs.readFile(records, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)).some(entry => entry.args.includes("push"))).toBe(false);
      expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);

      startup.mockRestore(); shutdown.mockRestore();
      await terminate.call(supervisor!);
      await new ForgeExecutionRecovery(deps.dataDir).assertEnded(saved.completedRewrite.dispatch.execution);
      expect(saved.completedRewrite.dispatch.owner.pid).toBe(process.pid);
      if (recovery === "recover") {
        await expect(runtime.recover(workspace.id)).resolves.toMatchObject({ workspace });
        expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: false, completedRewrite: {
          attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: false,
        }, branchPublication: before.branchPublication, publicationHandoffs: before.publicationHandoffs });
        expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
      }
      await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).resolves.toBe(completedHead);
      await expect(runtime.recover(workspace.id)).resolves.toMatchObject({ workspace });
      await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).resolves.toBe(completedHead);
      const pushes = (await fs.readFile(records, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.args.includes("push"));
      expect(pushes).toHaveLength(1);
      expect(pushes[0].args).toContain(`--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`);
      expect(pushes[0].args).toContain(`${completedHead}:refs/heads/${workspace.branch}`);
      expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
      expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: false, completedRewrite: {
        attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: true,
      }, publicationHandoffs: before.publicationHandoffs });
    } finally {
      startup.mockRestore(); shutdown.mockRestore();
      if (supervisor) await terminate.call(supervisor);
    }
  }, 30_000);

  it("retires an unconfirmed completed rewrite only after closed-issue history retention, then permits inspection and discard", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const executeGit = deps.git!;
    deps.git = async (...args) => {
      if (args[1][0] === "push") throw new Error("Rewrite transport did not dispatch");
      return executeGit(...args);
    };
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("did not dispatch");
    await expect(runtime.inspectWorkspaceCleanup(workspace.id)).rejects.toThrow("unfinished workspace operation");
    await fs.writeFile(path.join(workspace.worktreePath, "review-fix.txt"), "Keep later work\n");
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: publishedHead, issueClosed: true }))
      .toMatchObject({ retainedPaths: expect.arrayContaining([".git", "review-fix.txt"]), reason: expect.stringContaining("unpublished Git history") });
    runtime = new ForgeRuntime(dependencies());
    expect((await ownership(workspace.id)).value.completedRewrite).toEqual({ attemptId: continuation.attemptId, previousHeadSha: publishedHead,
      headSha: completedHead, confirmed: false, retired: true });
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toMatchObject({ path: workspace.worktreePath });
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("retired");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "review-fix.txt"), "utf8")).toBe("Keep later work\n");
    await runtime.discardWorkspace(workspace.id, async (directory, deleting) => { await deleting(); await fs.rm(directory, { recursive: true }); });
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toMatchObject({ path: workspace.worktreePath });
  });

  it.each([false, true])("detects a completed continuation rewrite before an ordinary push (explicit continuation: %s)", async explicit => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const before = (await ownership(workspace.id)).value;
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishBranch(workspace, undefined, completedHead, undefined, explicit ? continuation : undefined))
      .rejects.toMatchObject({ name: "ForgeCompletedRewriteError", previousHeadSha: publishedHead, headSha: completedHead });
    await expect(runtime.publishBranch(workspace, undefined, completedHead, undefined, explicit ? continuation : undefined))
      .rejects.toThrow("Publish completed rewrite");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${publishedHead}`)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value).toMatchObject({ branchPublication: before.branchPublication, publicationHandoffs: before.publicationHandoffs });
  });

  it("publishes a forward continuation normally and pins its original published head", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation(false);
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).toBe(completedHead);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${publishedHead}`)).toBe(publishedHead);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", "https://github.com/cloudx/test.git", `${completedHead}:refs/heads/${workspace.branch}`],
    ]);
    expect((await ownership(workspace.id)).value.completedRewrite).toBeUndefined();
  });

  it.each(["repository", "branch", "attempt", "original head", "handoff"] as const)("rejects a changed continuation %s before either publication path", async changed => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    if (changed === "repository") continuation.repository.projectPath = "cloudx/other";
    if (changed === "branch") continuation.branch = "cloudx/forge/other";
    if (changed === "attempt") continuation.attemptId = "other-attempt";
    if (changed === "original head") continuation.previousHeadSha = headSha;
    if (changed === "handoff") {
      const saved = await ownership(workspace.id);
      delete saved.value.publicationAttemptId;
      delete saved.value.publicationHandoffs;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).rejects.toThrow();
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow();

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(completedHead);
  });

  it("publishes only the exact completed rewrite with its original source lease and preserved evidence", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    await expect(runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).rejects.toBeInstanceOf(ForgeCompletedRewriteError);
    const before = (await ownership(workspace.id)).value;
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishCompletedRewrite(workspace, continuation, completedHead)).toBe(completedHead);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${publishedHead}`)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/completed-continuation-rewrite/${completedHead}`)).toBe(completedHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "validation.log"), "utf8")).toContain("passes focused validation");
    expect((await ownership(workspace.id)).value).toMatchObject({ publicationAttemptId: continuation.attemptId,
      publicationHandoffs: before.publicationHandoffs, completedRewrite: { attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: true },
      branchPublication: { headSha: completedHead, confirmed: true, continuation } });
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, "https://github.com/cloudx/test.git", `${completedHead}:refs/heads/${workspace.branch}`],
    ]);
  });

  it.each(["dirty files", "changed evidence", "changed local head", "active worker", "missing branch ownership", "unprepared checkout"] as const)("preserves a completed rewrite with %s", async changed => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    if (changed === "dirty files") await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Keep working notes\n");
    if (changed === "changed evidence") await fs.writeFile(path.join(workspace.worktreePath, "validation.log"), "Changed validation result\n");
    if (changed === "changed local head") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: unexpected local change");
    if (changed === "active worker") {
      const directory = path.join(root, "data", "forge-workers", "tabs");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, "active-tab.json"), JSON.stringify({ tabId: "active-tab", workerId: workspace.id, closed: false, quiescent: false }));
    }
    if (["missing branch ownership", "unprepared checkout"].includes(changed)) {
      const saved = await ownership(workspace.id);
      if (changed === "missing branch ownership") saved.value.branchOwned = false;
      else saved.value.prepared = false;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow();

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.completedRewrite).toBeUndefined();
  });

  it("rejects a ready handoff with declared working files for completed rewrite publication", async () => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Deliberately retained working notes\n");
    continuation.attemptId = "declared-working-files";
    await runtime.preparePublication(workspace, continuation.attemptId, { headSha: completedHead, status: "ready", retainedPaths: ["notes.txt"], details: "Retain notes." });

    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("requires a clean checkout");

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toContain("Deliberately retained");
  });

  it("keeps forward continuations out of completed rewrite recovery", async () => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation(false);
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("normal continuation path");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("preserves the completed rewrite when credentials are unavailable", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    vi.mocked(deps.gitAccess).mockRejectedValue(new Error("Worker credentials unavailable"));
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("credentials unavailable");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.publicationHandoffs[continuation.attemptId].headSha).toBe(completedHead);
  });

  it.each(["before inspection", "during push", "after push"] as const)("preserves concurrent remote commits changed %s during completed rewrite publication", async when => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, completedHead, continuation } = await completedContinuation();
    const concurrentHead = await advanceTarget("concurrent.txt", "Concurrent publication\n");
    const advanceRemote = () => git(repositoryPath, "push", "--force", "origin", `${concurrentHead}:refs/heads/${workspace.branch}`);
    if (when === "before inspection") await advanceRemote();
    deps.git = vi.fn(async (...args: Parameters<NonNullable<ForgeRuntimeDependencies["git"]>>) => {
      if (when === "during push" && args[1][0] === "push") await advanceRemote();
      const result = await executeGit(...args);
      if (when === "after push" && args[1][0] === "push") await advanceRemote();
      return result;
    });

    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow();

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(concurrentHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(completedHead);
    expect((await ownership(workspace.id)).value.completedRewrite?.confirmed).not.toBe(true);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(when === "before inspection" ? 0 : 1);
  });

  it.each([false, true])("reconciles a completed rewrite after a lost acknowledgement and restart without a second push (interrupted ownership: %s)", async interrupted => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "push") throw new Error("Completed rewrite push response was lost");
      return result;
    };
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("response was lost");
    const saved = await ownership(workspace.id);
    expect(saved.value.completedRewrite).toEqual({ attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: false });
    if (interrupted) {
      saved.value.gitPending = true;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await runtime.recover(workspace.id);

    expect(await runtime.publishCompletedRewrite(workspace, continuation, completedHead)).toBe(completedHead);

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value.completedRewrite.confirmed).toBe(true);
    expect((await ownership(workspace.id)).value.gitPending).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
  });

  it("preserves unresolved rewrite publication ownership when the exact target is not remote", async () => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    deps.git = async (...args) => {
      if (args[1][0] === "push") throw new Error("Publication process ownership was lost");
      return executeGit(...args);
    };
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("ownership was lost");
    const saved = await ownership(workspace.id);
    saved.value.gitPending = true;
    await fs.writeFile(saved.file, JSON.stringify(saved.value));
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);

    await expect(runtime.recover(workspace.id)).rejects.toThrow("completed rewrite publication remains uncertain");
    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("remains uncertain");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value).toMatchObject({ gitPending: true, completedRewrite: { confirmed: false } });
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it.each([false, true])("recovers an older generic failed rewrite intent with its exact handoff (target already remote: %s)", async published => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const saved = await ownership(workspace.id);
    saved.value.branchPublication = { headSha: completedHead, confirmed: false };
    await fs.writeFile(saved.file, JSON.stringify(saved.value));
    if (published) await git(workspace.worktreePath, "push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, origin, `${completedHead}:refs/heads/${workspace.branch}`);
    vi.mocked(deps.git).mockClear();
    runtime = new ForgeRuntime(deps);

    expect(await runtime.publishCompletedRewrite(workspace, continuation, completedHead)).toBe(completedHead);

    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(published ? 0 : 1);
    expect((await ownership(workspace.id)).value.completedRewrite).toMatchObject({ previousHeadSha: publishedHead, headSha: completedHead, confirmed: true });
  });

  it.each(["ci_repair", "rebase"] as const)("never converts a saved %s publication to completed rewrite recovery", async purpose => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    const saved = await ownership(workspace.id);
    saved.value.branchPublication = { headSha: completedHead, confirmed: false, lease: { purpose, expectedRemoteHeadSha: publishedHead } };
    await fs.writeFile(saved.file, JSON.stringify(saved.value));
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishCompletedRewrite(workspace, continuation, completedHead)).rejects.toThrow("cannot replace a saved CI repair");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("rejects changed remote history before an ordinary forward continuation push", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, completedHead, continuation } = await completedContinuation(false);
    const concurrentHead = await advanceTarget();
    await git(repositoryPath, "push", "--force", "origin", `${concurrentHead}:refs/heads/${workspace.branch}`);
    vi.mocked(deps.git).mockClear();

    await expect(runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).rejects.toThrow("published branch changed during continuation");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(concurrentHead);
  });

  it.each([false, true])("rejects a local head changed during remote inspection (rewritten history: %s)", async rewrite => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation(rewrite);
    deps.git = vi.fn(async (...args: Parameters<NonNullable<ForgeRuntimeDependencies["git"]>>) => {
      const result = await executeGit(...args);
      if (args[1][0] === "ls-remote") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: local head changes during inspection");
      return result;
    });

    await expect(rewrite ? runtime.publishCompletedRewrite(workspace, continuation, completedHead)
      : runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).rejects.toThrow("head differs");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).not.toBe(completedHead);
  });

  it.each([false, true])("requires the saved source after a lost acknowledgement (rewritten history: %s)", async rewrite => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, completedHead, continuation } = await completedContinuation(rewrite);
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "push") throw new Error("Publication response was lost");
      return result;
    };
    const publish = (source: ForgeContinuationPublication) => rewrite
      ? runtime.publishCompletedRewrite(workspace, source, completedHead)
      : runtime.publishBranch(workspace, undefined, completedHead, undefined, source);
    await expect(publish(continuation)).rejects.toThrow("response was lost");
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);

    await expect(publish({ ...continuation, previousHeadSha: headSha })).rejects.toThrow();

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value[rewrite ? "completedRewrite" : "branchPublication"].confirmed).toBe(false);
    expect(await publish(continuation)).toBe(completedHead);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
  });

  it("pins an initially published source before a worker rewrites it and Git prunes its reflogs", async () => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    await git(workspace.worktreePath, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
    await git(workspace.worktreePath, "gc", "--prune=now");

    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${publishedHead}`)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "cat-file", "-t", publishedHead)).toBe("commit");
    expect(await runtime.publishCompletedRewrite(workspace, continuation, completedHead)).toBe(completedHead);
  });

  it("allows a later forward review continuation after an explicitly published rewrite", async () => {
    const { workspace, completedHead, continuation } = await completedContinuation();
    await runtime.publishCompletedRewrite(workspace, continuation, completedHead);
    await fs.writeFile(path.join(workspace.worktreePath, "next-review.txt"), "Fresh review feedback\n");
    await git(workspace.worktreePath, "add", "next-review.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: address fresh review");
    const nextHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const nextContinuation = { ...continuation, attemptId: "next-review", previousHeadSha: completedHead };
    await runtime.preparePublication(workspace, nextContinuation.attemptId, { headSha: nextHead, status: "ready", retainedPaths: [], details: "New review fixes pass." });

    expect(await runtime.publishBranch(workspace, undefined, nextHead, undefined, nextContinuation)).toBe(nextHead);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(nextHead);
    expect((await ownership(workspace.id)).value.completedRewrite).toMatchObject({ headSha: completedHead, confirmed: true });
  });

  it.each([false, true])("uses the confirmed synchronized head as the next continuation source (checkout already published: %s)", async alreadyPublished => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, nextHead: synchronizedHead } = alreadyPublished
      ? await alreadyPublishedIssue()
      : { ...await publishedIssue(), nextHead: await advanceTarget() };
    if (!alreadyPublished)
      await git(repositoryPath, "push", "--force", "origin", `${synchronizedHead}:refs/heads/${workspace.branch}`);
    await runtime.syncPublishedBranch(workspace, publishedHead, synchronizedHead);
    runtime = new ForgeRuntime(deps);
    await fs.writeFile(path.join(workspace.worktreePath, "review-fix.txt"), "Review feedback after sync\n");
    await git(workspace.worktreePath, "add", "review-fix.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: continue synchronized issue");
    const completedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const continuation = { repository: expectedRepository, branch: workspace.branch, attemptId: "after-sync", previousHeadSha: synchronizedHead };
    await runtime.preparePublication(workspace, continuation.attemptId, { headSha: completedHead, status: "ready", retainedPaths: [], details: "Forward review fixes validated." });
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation)).toBe(completedHead);

    const pushes = vi.mocked(deps.git).mock.calls.map(([, args]) => args).filter(args => args[0] === "push");
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.some(arg => arg.startsWith("--force"))).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${synchronizedHead}`)).toBe(synchronizedHead);
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: completedHead,
      retireEvidence: { attemptId: continuation.attemptId, commitSha: completedHead, paths: [] } })).toBeUndefined();
    if (alreadyPublished) {
      expect(await git(origin, "merge-base", "--is-ancestor", publishedHead, completedHead)).toBe("");
    } else {
      const archived = (await ownership(workspace.id)).value.gitHistory;
      expect(archived).toMatchObject({ publication: "complete", commitSha: completedHead });
      expect(archived.refs).toContainEqual({ name: `refs/cloudx/before-sync/${publishedHead}`, commitSha: publishedHead });
    }
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps confirmed rewrite history through later target updates, a new continuation and archive cleanup", async () => {
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation();
    await runtime.publishCompletedRewrite(workspace, continuation, completedHead);
    await advanceTarget("later-target.txt", "Target advances after rewrite\n");
    const mergedHead = await runtime.updateIssueBranch(workspace, completedHead, "main");
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.publishBranch(workspace, undefined, mergedHead)).toBe(mergedHead);
    await fs.writeFile(path.join(workspace.worktreePath, "later-review.txt"), "Further review feedback\n");
    await git(workspace.worktreePath, "add", "later-review.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: continue after later target merge");
    const nextHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const nextContinuation = { ...continuation, attemptId: "after-target-update", previousHeadSha: mergedHead };
    await runtime.preparePublication(workspace, nextContinuation.attemptId, { headSha: nextHead, status: "ready", retainedPaths: [],
      retainedEvidencePaths: ["validation.log"], details: "Fresh target update and review fixes validated." });
    runtime = new ForgeRuntime(dependencies());

    expect(await runtime.publishBranch(workspace, undefined, nextHead, undefined, nextContinuation)).toBe(nextHead);
    expect((await ownership(workspace.id)).value.completedRewrite).toEqual({ attemptId: continuation.attemptId, previousHeadSha: publishedHead, headSha: completedHead, confirmed: true });
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: nextHead,
      retireEvidence: { attemptId: nextContinuation.attemptId, commitSha: nextHead, paths: ["validation.log"] } })).toBeUndefined();

    expect((await ownership(workspace.id)).value.gitHistory).toMatchObject({ publication: "complete", commitSha: nextHead });
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("accepts a fresh completed continuation with no commit change after a confirmed continuation", async () => {
    const { workspace, completedHead, continuation } = await completedContinuation(false);
    await runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation);
    const nextContinuation = { ...continuation, attemptId: "unchanged-review", previousHeadSha: completedHead };
    await runtime.preparePublication(workspace, nextContinuation.attemptId, { headSha: completedHead, status: "ready", retainedPaths: [], details: "Fresh review confirms the same exact commit." });

    expect(await runtime.publishBranch(workspace, undefined, completedHead, undefined, nextContinuation)).toBe(completedHead);

    expect((await ownership(workspace.id)).value.branchPublication).toMatchObject({ headSha: completedHead, confirmed: true, continuation: nextContinuation });
  });

  it("accepts a new no-op ordinary continuation after confirmed CI repair without reusing its lease", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    await runtime.publishBranch(workspace, undefined, repairedHead, lease);
    const sameAttempt = { repository: expectedRepository, branch: workspace.branch, attemptId: "ci-repair", previousHeadSha: repairedHead };
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, undefined, sameAttempt)).rejects.toThrow("source lease changed or was omitted");
    const continuation = { ...sameAttempt, attemptId: "ordinary-noop-review" };
    await runtime.preparePublication(workspace, continuation.attemptId, { headSha: repairedHead, status: "ready", retainedPaths: ["validation.log"], details: "Fresh review confirms the completed repair." });
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishBranch(workspace, undefined, repairedHead, undefined, continuation)).toBe(repairedHead);

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value.branchPublication).toEqual({ headSha: repairedHead, confirmed: true, attemptId: continuation.attemptId, continuation });
  });

  it.each(["ordinary source", "ordinary target", "rewrite source", "rewrite target"] as const)("can restart after preserving the immutable %s ref", async stage => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const rewrite = stage.startsWith("rewrite");
    const { workspace, publishedHead, completedHead, continuation } = await completedContinuation(rewrite);
    const ref = stage === "rewrite target" ? `refs/cloudx/completed-continuation-rewrite/${completedHead}`
      : `refs/cloudx/before-continuation-rewrite/${stage === "ordinary target" ? completedHead : publishedHead}`;
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "update-ref" && args[1][2] === ref) throw new Error("Ref preservation response was lost");
      return result;
    };
    const publish = () => rewrite ? runtime.publishCompletedRewrite(workspace, continuation, completedHead)
      : runtime.publishBranch(workspace, undefined, completedHead, undefined, continuation);
    await expect(publish()).rejects.toThrow("Ref preservation response was lost");
    expect((await ownership(workspace.id)).value.gitPending).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await runtime.recover(workspace.id);

    expect(await publish()).toBe(completedHead);

    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(1);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(completedHead);
  });

  it("publishes the exact completed forward CI repair with retained evidence and its explicit source lease", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, repairedHead, lease } = await completedCiRepair();
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishBranch(workspace, undefined, repairedHead, lease)).toBe(repairedHead);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(repairedHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "validation.log"), "utf8")).toContain("Repair reproduced");
    expect((await ownership(workspace.id)).value).toMatchObject({ branchPublication: { headSha: repairedHead, confirmed: true, lease } });
    expect((await ownership(workspace.id)).value.issueRebase).toBeUndefined();
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, "https://github.com/cloudx/test.git", `${repairedHead}:refs/heads/${workspace.branch}`],
    ]);
  });

  it.each(["before inspection", "during push", "after push"] as const)("preserves concurrent remote commits changed %s during CI repair publication", async when => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    const concurrentHead = await advanceTarget();
    const advanceRemote = () => git(repositoryPath, "push", "--force", "origin", `${concurrentHead}:refs/heads/${workspace.branch}`);
    if (when === "before inspection") await advanceRemote();
    deps.git = vi.fn(async (...args: Parameters<NonNullable<ForgeRuntimeDependencies["git"]>>) => {
      if (when === "during push" && args[1][0] === "push") await advanceRemote();
      const result = await executeGit(...args);
      if (when === "after push" && args[1][0] === "push") await advanceRemote();
      return result;
    });

    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toThrow();

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(concurrentHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(repairedHead);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push")).toHaveLength(when === "before inspection" ? 0 : 1);
  });

  it("keeps the original CI repair source lease when caller state changes while credentials are refreshed", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    const concurrentHead = await advanceTarget();
    const access = deps.gitAccess;
    deps.gitAccess = async (...args) => {
      lease.expectedRemoteHeadSha = concurrentHead;
      await git(repositoryPath, "push", "--force", "origin", `${concurrentHead}:refs/heads/${workspace.branch}`);
      return access(...args);
    };

    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toThrow("exact-head lease was rejected");

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(concurrentHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(repairedHead);
  });

  it("rejects a divergent CI repair even with an exact source lease and ready handoff", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await git(workspace.worktreePath, "reset", "--hard", headSha);
    await fs.writeFile(path.join(workspace.worktreePath, "repair.txt"), "Divergent repair\n");
    await git(workspace.worktreePath, "add", "repair.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: divergent repair");
    const repairedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await runtime.preparePublication(workspace, "ci-repair", { headSha: repairedHead, status: "ready", retainedPaths: [], details: "Repair result" });
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, { purpose: "ci_repair", expectedRemoteHeadSha: publishedHead }))
      .rejects.toThrow("advance its exact diagnostic source");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it.each([false, true])("confirms an acknowledged-lost CI repair after restart without a second push (Git ownership interrupted: %s)", async interrupted => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    deps.git = vi.fn(async (...args: Parameters<NonNullable<ForgeRuntimeDependencies["git"]>>) => {
      const result = await executeGit(...args);
      if (args[1][0] === "push") throw new Error("CI repair push response was lost");
      return result;
    });
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toThrow("response was lost");
    if (interrupted) {
      const saved = await ownership(workspace.id);
      saved.value.gitPending = true;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await runtime.recover(workspace.id);

    expect(await runtime.publishBranch(workspace, undefined, repairedHead, lease)).toBe(repairedHead);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value.branchPublication).toEqual({ headSha: repairedHead, confirmed: true, attemptId: "ci-repair", lease });
  });

  it.each(["omitted argument", "changed argument", "omitted saved lease", "changed saved lease", "omitted exact head"] as const)("rejects %s while resuming CI repair publication", async mutation => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "push") throw new Error("CI repair push response was lost");
      return result;
    };
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toThrow("response was lost");
    if (mutation.includes("saved")) {
      const saved = await ownership(workspace.id);
      if (mutation === "omitted saved lease") delete saved.value.branchPublication.lease;
      else saved.value.branchPublication.lease.expectedRemoteHeadSha = headSha;
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    const resumedLease = mutation === "omitted argument" ? undefined : mutation === "changed argument" ? { ...lease, expectedRemoteHeadSha: headSha } : lease;
    await expect(runtime.publishBranch(workspace, undefined, mutation === "omitted exact head" ? undefined : repairedHead, resumedLease))
      .rejects.toThrow(mutation === "omitted exact head" ? "saved exact completed repair head" : "source lease changed or was omitted");
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(repairedHead);
  });

  it("rejects changed retained CI evidence and missing exact repair binding before publication", async () => {
    const { workspace, publishedHead, repairedHead, lease } = await completedCiRepair();
    await expect(runtime.publishBranch(workspace, undefined, undefined, lease)).rejects.toThrow("saved exact completed repair head");
    await fs.writeFile(path.join(workspace.worktreePath, "validation.log"), "Changed validation\n");
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toBeInstanceOf(ForgeHandoffError);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("requires a matching saved completion handoff for a clean CI repair", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await fs.writeFile(path.join(workspace.worktreePath, "repair.txt"), "Repair without completion handoff\n");
    await git(workspace.worktreePath, "add", "repair.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: repair needs handoff");
    const repairedHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, { purpose: "ci_repair", expectedRemoteHeadSha: publishedHead }))
      .rejects.toThrow("matching completion handoff");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("preserves a pending CI repair head and rejects changed retained evidence after a lost acknowledgement", async () => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, repairedHead, lease } = await completedCiRepair();
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "push") throw new Error("CI repair push response was lost");
      return result;
    };
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toThrow("response was lost");
    await fs.writeFile(path.join(workspace.worktreePath, "validation.log"), "Changed after push\n");
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await expect(runtime.publishBranch(workspace, undefined, repairedHead, lease)).rejects.toBeInstanceOf(ForgeHandoffError);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value.branchPublication).toEqual({ headSha: repairedHead, confirmed: false, attemptId: "ci-repair", lease });
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(repairedHead);
  });

  it("adopts the exact externally updated branch while retaining the previous published commit", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    const nextHead = await advanceTarget();
    await git(repositoryPath, "push", "--force", "origin", `${nextHead}:refs/heads/${workspace.branch}`);

    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-sync/${publishedHead}`)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(nextHead);
    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
  });

  it("adopts an already-published clean head without a saved intent and stays idempotent after restart", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, nextHead } = await alreadyPublishedIssue();
    expect((await ownership(workspace.id)).value.publishedSync).toBeUndefined();
    vi.mocked(deps.git).mockClear();

    for (let attempt = 0; attempt < 3; attempt++) {
      runtime = new ForgeRuntime(deps);
      await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
      expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
      expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-sync/${publishedHead}`)).toBe(publishedHead);
      expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-continuation-rewrite/${nextHead}`)).toBe(nextHead);
      expect((await ownership(workspace.id)).value).toMatchObject({
        publishedSync: { expectedLocalHeadSha: publishedHead, expectedRemoteHeadSha: nextHead, confirmed: true },
        branchPublication: { headSha: nextHead, confirmed: true },
      });
    }
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["reset", "push"].includes(args[0]!))).toBe(false);
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe("");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(nextHead);
  });

  it("preserves a pending cherry-pick sequence instead of adopting its clean published intermediate head", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const firstPick = await advanceTarget("README.md", "Picked first change\n");
    const pendingPick = await advanceTarget("pending.txt", "Remaining sequence work\n");
    await git(workspace.worktreePath, "fetch", origin, "main");
    await expect(git(workspace.worktreePath, "cherry-pick", firstPick, pendingPick)).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Published issue work\nPicked first change\n");
    await git(workspace.worktreePath, "add", "README.md");
    await git(workspace.worktreePath, "commit", "-m", "TEST: resolve first pick manually");
    const intermediateHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await git(workspace.worktreePath, "push", origin, `HEAD:refs/heads/${workspace.branch}`);

    const gitDirectory = path.join(workspace.worktreePath, ".git");
    await expect(fs.lstat(path.join(gitDirectory, "CHERRY_PICK_HEAD"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe("");
    const index = await fs.readFile(path.join(gitDirectory, "index"));
    const sequence = path.join(gitDirectory, "sequencer");
    const readSequence = async () => Object.fromEntries(await Promise.all((await fs.readdir(sequence)).sort()
      .map(async name => [name, await fs.readFile(path.join(sequence, name))])));
    const pendingSequence = await readSequence();
    expect(pendingSequence.todo!.toString()).toContain(await git(workspace.worktreePath, "rev-parse", "--short", pendingPick));
    await expect(fs.lstat(path.join(workspace.worktreePath, "pending.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) runtime = new ForgeRuntime(dependencies());
      await expect(runtime.syncPublishedBranch(workspace, publishedHead, intermediateHead)).rejects.toThrow("Git operation is already in progress");
      expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(intermediateHead);
      expect(await fs.readFile(path.join(gitDirectory, "index"))).toEqual(index);
      expect(await readSequence()).toEqual(pendingSequence);
      expect((await ownership(workspace.id)).value.publishedSync).toBeUndefined();
      expect(await git(origin, "rev-parse", workspace.branch)).toBe(intermediateHead);
    }
  });

  it.each(["dirty", "staged", "deleted", "untracked", "unpublished commit", "wrong branch", "changed origin", "changed access", "pending git", "uncertain publication", "replaced checkout"])("refuses already-published adoption with %s", async condition => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, nextHead } = await alreadyPublishedIssue();
    if (condition === "dirty" || condition === "staged") {
      await fs.writeFile(path.join(workspace.worktreePath, "issue.txt"), "Unpublished edits");
      if (condition === "staged") await git(workspace.worktreePath, "add", "issue.txt");
    }
    if (condition === "deleted") await fs.unlink(path.join(workspace.worktreePath, "issue.txt"));
    if (condition === "untracked") {
      await fs.mkdir(path.join(workspace.worktreePath, "notes"));
      await fs.writeFile(path.join(workspace.worktreePath, "notes", "unpublished\nnotes.txt"), "Retained notes");
    }
    if (condition === "unpublished commit") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: unpublished work");
    if (condition === "wrong branch") await git(workspace.worktreePath, "checkout", "-b", "other");
    if (condition === "changed origin") await git(workspace.worktreePath, "remote", "set-url", "origin", "https://github.com/cloudx/other.git");
    if (condition === "changed access") vi.mocked(deps.gitAccess).mockResolvedValue({ cloneUrl: "https://github.com/cloudx/other.git", authorization: "Basic fixture-secret" });
    if (condition === "pending git") await fs.writeFile(path.join(workspace.worktreePath, ".git", "CHERRY_PICK_HEAD"), nextHead);
    if (condition === "uncertain publication") {
      const saved = await ownership(workspace.id);
      saved.value.branchPublication = { headSha: nextHead, confirmed: false };
      await fs.writeFile(saved.file, JSON.stringify(saved.value));
    }
    if (condition === "replaced checkout") {
      await fs.rename(workspace.worktreePath, `${workspace.worktreePath}-preserved`);
      await git(root, "clone", "--branch", workspace.branch, origin, workspace.worktreePath);
    }
    const localHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const localStatus = await git(workspace.worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all");
    const index = await fs.readFile(path.join(workspace.worktreePath, ".git", "index"));

    await expect(runtime.syncPublishedBranch(workspace, publishedHead, nextHead)).rejects.toThrow();

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe(localStatus);
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "index"))).toEqual(index);
    expect((await ownership(workspace.id)).value.publishedSync).toBeUndefined();
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(nextHead);
  });

  it.each(["remote before fetch", "remote after fetch", "local head", "working files", "git operation"])("rejects already-published adoption when %s changes during verification", async condition => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, nextHead } = await alreadyPublishedIssue();
    let concurrentHead = nextHead;
    deps.git = async (...args) => {
      if (condition === "remote before fetch" && args[1][0] === "fetch")
        await git(workspace.worktreePath, "push", "--force", origin, `${publishedHead}:refs/heads/${workspace.branch}`);
      const result = await executeGit(...args);
      if (args[1][0] === "fetch") {
        if (condition === "remote after fetch") await git(workspace.worktreePath, "push", "--force", origin, `${publishedHead}:refs/heads/${workspace.branch}`);
        if (condition === "local head") {
          await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: concurrent local work");
          concurrentHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
        }
        if (condition === "working files") await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Concurrent notes");
        if (condition === "git operation") await fs.writeFile(path.join(workspace.worktreePath, ".git", "CHERRY_PICK_HEAD"), nextHead);
      }
      return result;
    };

    await expect(runtime.syncPublishedBranch(workspace, publishedHead, nextHead)).rejects.toThrow(condition.startsWith("remote")
      ? "published branch changed" : condition === "local head" ? "Worker head differs"
      : condition === "working files" ? "working files" : "Git operation is already in progress");

    expect((await ownership(workspace.id)).value.publishedSync?.confirmed).not.toBe(true);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(concurrentHead);
    if (condition === "local head") expect(await git(workspace.worktreePath, "rev-parse", "HEAD^")).toBe(nextHead);
    if (condition === "working files") expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Concurrent notes");
    if (condition === "git operation") expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "CHERRY_PICK_HEAD"), "utf8")).toBe(nextHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(condition.startsWith("remote") ? publishedHead : nextHead);
  });

  it("recovers a completed synchronization whose caller lost its result", async () => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue();
    const nextHead = await advanceTarget();
    await git(repositoryPath, "push", "--force", "origin", `${nextHead}:refs/heads/${workspace.branch}`);
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "reset") throw new Error("Synchronization result was lost");
      return result;
    };
    await expect(runtime.syncPublishedBranch(workspace, publishedHead, nextHead)).rejects.toThrow("result was lost");
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
    deps.git = executeGit;
    runtime = new ForgeRuntime(deps);
    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-sync/${publishedHead}`)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.publishedSync).toEqual({ expectedLocalHeadSha: publishedHead, expectedRemoteHeadSha: nextHead, confirmed: true });
    runtime = new ForgeRuntime(deps);
    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
  });

  it("resumes an already-published adoption intent after its final remote observation was lost", async () => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, nextHead } = await alreadyPublishedIssue();
    deps.git = async (...args) => {
      const result = await executeGit(...args);
      if (args[1][0] === "ls-remote") throw new Error("Remote observation was lost");
      return result;
    };

    await expect(runtime.syncPublishedBranch(workspace, publishedHead, nextHead)).rejects.toThrow("Remote observation was lost");
    expect((await ownership(workspace.id)).value.publishedSync).toEqual({ expectedLocalHeadSha: publishedHead, expectedRemoteHeadSha: nextHead });
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);

    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
    expect((await ownership(workspace.id)).value.publishedSync?.confirmed).toBe(true);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-sync/${publishedHead}`)).toBe(publishedHead);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["reset", "push"].includes(args[0]!))).toBe(false);
  });

  it("preserves ignored files that do not collide with the published update", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    const nextHead = await advanceTarget();
    await git(repositoryPath, "push", "--force", "origin", `${nextHead}:refs/heads/${workspace.branch}`);
    await fs.mkdir(path.join(workspace.worktreePath, ".git", "info"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, ".git", "info", "exclude"), "local-dependencies/\n");
    await fs.mkdir(path.join(workspace.worktreePath, "local-dependencies"));
    await fs.writeFile(path.join(workspace.worktreePath, "local-dependencies", "keep.txt"), "Retained dependencies");
    await runtime.syncPublishedBranch(workspace, publishedHead, nextHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "local-dependencies", "keep.txt"), "utf8")).toBe("Retained dependencies");
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(nextHead);
  });

  it.each(["dirty", "untracked", "unpublished commit", "remote race", "pending git", "ignored collision", "ignored directory collision"])("preserves the checkout instead of syncing with %s", async condition => {
    const { workspace, publishedHead } = await publishedIssue();
    const nextHead = await advanceTarget();
    await git(repositoryPath, "push", "--force", "origin", `${nextHead}:refs/heads/${workspace.branch}`);
    if (condition === "dirty") await fs.writeFile(path.join(workspace.worktreePath, "issue.txt"), "Unpublished edits");
    if (condition === "untracked") await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Unpublished notes");
    if (condition === "unpublished commit") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: unpublished work");
    if (condition === "pending git") await fs.writeFile(path.join(workspace.worktreePath, ".git", "CHERRY_PICK_HEAD"), publishedHead);
    if (condition === "ignored collision" || condition === "ignored directory collision") {
      await fs.mkdir(path.join(workspace.worktreePath, ".git", "info"), { recursive: true });
      await fs.writeFile(path.join(workspace.worktreePath, ".git", "info", "exclude"), "target.txt\n");
      if (condition === "ignored directory collision") {
        await fs.mkdir(path.join(workspace.worktreePath, "target.txt"));
        await fs.writeFile(path.join(workspace.worktreePath, "target.txt", "local.txt"), "Ignored local work");
      } else await fs.writeFile(path.join(workspace.worktreePath, "target.txt"), "Ignored local work");
    }
    const localHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const localStatus = await git(workspace.worktreePath, "status", "--porcelain");

    await expect(runtime.syncPublishedBranch(workspace, publishedHead, condition === "remote race" ? headSha : nextHead)).rejects.toThrow();

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(localStatus);
    if (condition === "ignored collision" || condition === "ignored directory collision")
      expect(await fs.readFile(path.join(workspace.worktreePath, "target.txt", ...(condition === "ignored directory collision" ? ["local.txt"] : [])), "utf8")).toBe("Ignored local work");
  });

  it("updates with eight declared diagnostics, preserving every byte and the exact publication checkpoint", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    const retainedPaths = Array.from({ length: 8 }, (_, index) => `debug_tooling/report-${index}.json`);
    await fs.mkdir(path.join(workspace.worktreePath, "debug_tooling"));
    for (const [index, file] of retainedPaths.entries())
      await fs.writeFile(path.join(workspace.worktreePath, file), Buffer.from([index, 0, 255, 10]));
    await runtime.preparePublication(workspace, "retained-diagnostics", { headSha: publishedHead, status: "ready", retainedPaths, details: "Validated the committed content independently." });
    const target = await advanceTarget();
    const updated = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", updated)).toBe(`${updated} ${publishedHead} ${target}`);
    for (const [index, file] of retainedPaths.entries())
      expect(await fs.readFile(path.join(workspace.worktreePath, file))).toEqual(Buffer.from([index, 0, 255, 10]));
    await runtime.verifyPublishedWorkspace(workspace, updated);
    expect(await runtime.publishBranch(workspace, undefined, updated)).toBe(updated);
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.updateIssueBranch(workspace, publishedHead, "main")).toBe(updated);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(updated);
  });

  it.each(["tracked", "collision"])("preserves declared %s work for an actionable recovery turn", async kind => {
    const { workspace, publishedHead } = await publishedIssue();
    const file = kind === "tracked" ? "issue.txt" : "target.txt";
    await fs.writeFile(path.join(workspace.worktreePath, file), "Retained bytes\n");
    if (kind === "tracked") await git(workspace.worktreePath, "add", file);
    await runtime.preparePublication(workspace, "retained-work", { headSha: publishedHead, status: "ready", retainedPaths: [file], details: "Committed content validated separately." });
    await advanceTarget();
    const status = await git(workspace.worktreePath, "status", "--porcelain");
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toBeInstanceOf(ForgeHandoffError);
    expect(await fs.readFile(path.join(workspace.worktreePath, file), "utf8")).toBe("Retained bytes\n");
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(status);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
  });

  it.each(["handoff", "publication", "lost publication response", "interrupted publication receipt"])("settles a recovered base update across restart after %s", async checkpoint => {
    const { workspace, publishedHead } = await publishedIssue();
    await fs.writeFile(path.join(workspace.worktreePath, "issue.txt"), "Retained issue edits\n");
    await runtime.preparePublication(workspace, "retained-edits", { headSha: publishedHead, status: "ready", retainedPaths: ["issue.txt"], details: "The previous commit was validated independently." });
    const targetHead = await advanceTarget();
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow("Retained tracked edits");
    expect((await ownership(workspace.id)).value.baseUpdate.headSha).toBeUndefined();

    await git(workspace.worktreePath, "add", "issue.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: recover retained edits");
    if (checkpoint !== "publication") await git(workspace.worktreePath, "merge", "--no-edit", targetHead);
    const recoveredHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const bytes = Buffer.from([0, 255, 6, 10]);
    await fs.writeFile(path.join(workspace.worktreePath, "recovery.bin"), bytes);
    await runtime.preparePublication(workspace, "recovered-work", { headSha: recoveredHead, status: "ready", retainedPaths: ["recovery.bin"], details: "Recovered commit validated independently; retain diagnostics." });
    expect((await ownership(workspace.id)).value.baseUpdate.headSha).toBeUndefined();

    if (checkpoint === "handoff") runtime = new ForgeRuntime(dependencies());
    if (checkpoint === "lost publication response" || checkpoint === "interrupted publication receipt") {
      const deps = dependencies();
      const executeGit = deps.git!;
      deps.git = async (...args) => {
        const result = await executeGit(...args);
        if (args[1][0] === "push") throw new Error("recovery publication response was lost");
        return result;
      };
      runtime = new ForgeRuntime(deps);
      await expect(runtime.publishBranch(workspace, undefined, recoveredHead)).rejects.toThrow("response was lost");
      expect((await ownership(workspace.id)).value.baseUpdate.headSha).toBeUndefined();
      expect((await ownership(workspace.id)).value.branchPublication.confirmed).toBe(false);
      if (checkpoint === "interrupted publication receipt") {
        const manifest = await ownership(workspace.id);
        manifest.value.gitPending = true;
        await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
      }
      runtime = new ForgeRuntime(dependencies());
      await runtime.recover(workspace.id);
    }
    expect(await runtime.publishBranch(workspace, undefined, recoveredHead)).toBe(recoveredHead);
    expect((await ownership(workspace.id)).value.baseUpdate).toBeUndefined();
    runtime = new ForgeRuntime(dependencies());
    expect((await runtime.recover(workspace.id)).workspace).toEqual(workspace);
    const latestTarget = await advanceTarget("next-target.txt", "Target advances again\n");
    const preparedHead = await runtime.updateIssueBranch(workspace, recoveredHead, "main");
    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", preparedHead)).toBe(`${preparedHead} ${recoveredHead} ${latestTarget}`);
    expect(await runtime.publishBranch(workspace, undefined, preparedHead)).toBe(preparedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(preparedHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "issue.txt"), "utf8")).toBe("Retained issue edits\n");
    expect(await fs.readFile(path.join(workspace.worktreePath, "recovery.bin"))).toEqual(bytes);
  });

  it("updates the owned issue from the current target and publishes only the recorded result", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue();
    const targetHead = await advanceTarget();

    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");

    expect(updatedHead).not.toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", updatedHead)).toBe(`${updatedHead} ${publishedHead} ${targetHead}`);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(workspace.worktreePath, "issue.txt"), "utf8")).toBe("Published issue work\n");
    expect(await fs.readFile(path.join(workspace.worktreePath, "target.txt"), "utf8")).toBe("New target work\n");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.baseUpdate).toEqual({ expectedHeadSha: publishedHead, baseBranch: "main", targetHeadSha: targetHead, headSha: updatedHead });
    const fetch = vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "fetch").at(-1)!;
    expect(fetch[1].at(-1)).toBe("refs/heads/main:refs/cloudx/update-base");
    expect(fetch[3]?.GIT_CONFIG_VALUE_1).toBe("Authorization: Basic fixture-secret");
    expect(deps.gitAccess).toHaveBeenLastCalledWith(expectedRepository, "worker", undefined);

    vi.mocked(deps.git).mockClear();
    expect(await runtime.updateIssueBranch(workspace, publishedHead, "main")).toBe(updatedHead);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["fetch", "merge"].includes(args[0]!))).toBe(false);
    expect(await runtime.publishBranch(workspace, undefined, updatedHead)).toBe(updatedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(updatedHead);
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", "https://github.com/cloudx/test.git", `${updatedHead}:refs/heads/${workspace.branch}`],
    ]);
    await runtime.cleanup({ ...workspace, expectedHeadSha: updatedHead });
  });

  it("allows another verified update after the target advances again", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const firstUpdate = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    await runtime.publishBranch(workspace, undefined, firstUpdate);
    const nextTarget = await advanceTarget("later.txt", "Later target work\n");

    const nextUpdate = await runtime.updateIssueBranch(workspace, firstUpdate, "main");

    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", nextUpdate)).toBe(`${nextUpdate} ${firstUpdate} ${nextTarget}`);
    expect((await ownership(workspace.id)).value.baseUpdate).toEqual({ expectedHeadSha: firstUpdate, baseBranch: "main", targetHeadSha: nextTarget, headSha: nextUpdate });
  });

  it("reobserves the target after a no-op update instead of caching the unchanged head forever", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    expect(await runtime.updateIssueBranch(workspace, publishedHead, "main")).toBe(publishedHead);
    const targetHead = await advanceTarget();

    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");

    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", updatedHead)).toBe(`${updatedHead} ${publishedHead} ${targetHead}`);
  });

  it.each([false, true])("prepares the current conflicting target after a completed no-op update with restart %s", async restart => {
    const { workspace, publishedHead } = await publishedIssue(true);
    expect(await runtime.updateIssueBranch(workspace, publishedHead, "main")).toBe(publishedHead);
    const targetHead = await advanceTarget("README.md", "Conflicting target work\n");
    await expect(git(origin, "merge-tree", "--write-tree", publishedHead, targetHead)).rejects.toMatchObject({ code: 1 });
    if (restart) {
      runtime = new ForgeRuntime(dependencies());
      await runtime.recover(workspace.id);
    }

    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({
      originalHeadSha: publishedHead, targetHeadSha: targetHead,
    });

    expect((await ownership(workspace.id)).value.issueRebase.targetHeadSha).toBe(targetHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/rebase-targets/${targetHead}`)).toBe(targetHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
  });

  it("detects content conflicts without modifying the original published work", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    await advanceTarget("README.md", "Conflicting target work\n");

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/merge.*conflict|merge.*failed/i);

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Published issue work\n");
    await expect(fs.lstat(path.join(workspace.worktreePath, ".git", "MERGE_HEAD"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await ownership(workspace.id)).value.baseUpdate).toMatchObject({ expectedHeadSha: publishedHead });
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("records the conflicted target without running a merge or abort", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md", "Conflicting target work\n");
    vi.mocked(deps.git).mockClear();

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toMatchObject({
      name: "ForgeBranchConflictError", targetHeadSha: targetHead,
    });

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "merge")).toBe(false);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    expect((await ownership(workspace.id)).value.baseUpdate).toMatchObject({ expectedHeadSha: publishedHead, targetHeadSha: targetHead });
  });

  it("keeps an unfinished conflicting update pinned when the target advances before recovery preparation", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md", "Conflicting target work\n");
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toBeInstanceOf(ForgeBranchConflictError);
    await advanceTarget("later.txt", "Later target work\n");
    runtime = new ForgeRuntime(dependencies());
    await runtime.recover(workspace.id);

    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({
      originalHeadSha: publishedHead, targetHeadSha: targetHead,
    });
  });

  async function resolveContentRebase(workspace: ForgeWorkspace, targetHeadSha: string) {
    await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHeadSha)).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "New target work\nPublished issue work\n");
    await git(workspace.worktreePath, "add", "README.md");
    await git(workspace.worktreePath, "-c", "core.editor=true", "rebase", "--continue");
  }

  async function rebasedIssue() {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toBeInstanceOf(ForgeBranchConflictError);
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    await resolveContentRebase(workspace, targetHead);
    const rebasedHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead });
    return { workspace, publishedHead, targetHead, rebasedHead };
  }

  it.each(["base update", "no-op update", "rebase", "synchronization", "saved synchronization"])("reclaims retained work after a completed %s and restart", async operation => {
    let workspace: ForgeWorkspace;
    let completedHead: string;
    if (operation === "rebase") {
      const issue = await rebasedIssue();
      workspace = issue.workspace;
      completedHead = await runtime.publishBranch(workspace, undefined, issue.rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: issue.publishedHead });
    } else {
      const issue = await publishedIssue();
      workspace = issue.workspace;
      if (operation.includes("synchronization")) {
        completedHead = await advanceTarget();
        await git(repositoryPath, "push", "--force", "origin", `${completedHead}:refs/heads/${workspace.branch}`);
        await runtime.syncPublishedBranch(workspace, issue.publishedHead, completedHead);
        if (operation === "saved synchronization") {
          const manifest = await ownership(workspace.id);
          delete manifest.value.publishedSync.confirmed;
          await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
        }
      } else {
        if (operation === "base update") await advanceTarget();
        completedHead = await runtime.updateIssueBranch(workspace, issue.publishedHead, "main");
        await runtime.publishBranch(workspace, undefined, completedHead);
      }
    }
    const retainedPath = path.join(workspace.worktreePath, "retained.txt");
    await fs.writeFile(retainedPath, "Keep until explicitly reviewed for deletion\n");
    const retainedWorkspace = await runtime.cleanup({ ...workspace, expectedHeadSha: completedHead });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: undefined });
    let saved: ForgeWorker[] = [{
      id: workspace.id, kind: "issue", number: 152, title: `Completed ${operation}`, repository: expectedRepository,
      repositoryPath: workspace.repositoryPath, baseBranch: "main", templateId: "worker", status: "completed", headSha: completedHead,
      retainedWorkspace: retainedWorkspace!, autoPost: false, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }];
    const service = new ForgeWorkflowService({
      settings: () => ({ repository: expectedRepository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker", workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "xhigh", maxRunMinutes: 60 }),
      refreshPublicationCredentials: async () => {}, runtime,
      store: { read: async () => structuredClone(saved), write: async workers => { saved = structuredClone(workers); } },
      reports: new ForgeWorkerReports(path.join(root, "data")), notify: vi.fn(), provider: vi.fn(),
    });
    const cleanup = new WorkspaceCleanupService({ dataDir: path.join(root, "data"), pathPolicy: new PathPolicy([root]), forge: service, openDirectories: () => [], withInactiveDirectory: async (_directory, action) => action(), protectedDirectories: [], processDirectories: async () => [], trashDirectory: path.join(root, "trash") });
    try {
      const preview = await cleanup.preview();
      const candidate = preview.candidates.find(item => item.workerId === workspace.id)!;
      expect(candidate).toMatchObject({ eligible: true, requiresDiscard: true, sourceChanges: ["retained.txt"] });
      await cleanup.start({ previewId: preview.id, candidateIds: [candidate.id], discardCandidateIds: [candidate.id], emptyTrash: false, confirmation: "Delete permanently" });
      await cleanup.settled();
      expect((await cleanup.status())!.results[0]!.status).toBe("deleted");
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(saved[0]).toMatchObject({ status: "completed", headSha: completedHead });
      expect(saved[0]!.retainedWorkspace).toBeUndefined();
      const owned = (await ownership(workspace.id)).value;
      expect(owned.cleaned).toBe(true);
      expect(owned.baseUpdate).toBeUndefined();
      expect(owned.issueRebase).toBeUndefined();
      expect(owned.publishedSync).toBeUndefined();
      runtime = new ForgeRuntime(dependencies());
      expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: undefined });
    } finally { await service.dispose(); }
  });

  it.each(["base update", "unpublished rebase", "synchronization", "uncertain publication", "Git process"])("preserves a checkout with an unfinished %s during explicit cleanup", async operation => {
    const { workspace, publishedHead } = await publishedIssue(operation === "unpublished rebase");
    const targetHead = await advanceTarget(operation === "unpublished rebase" ? "README.md" : "target.txt");
    if (operation === "unpublished rebase") {
      await runtime.prepareIssueRebase(workspace, publishedHead, "main");
      await resolveContentRebase(workspace, targetHead);
      await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead });
    } else {
      const manifest = await ownership(workspace.id);
      if (operation === "base update") manifest.value.baseUpdate = { expectedHeadSha: publishedHead, baseBranch: "main", targetHeadSha: targetHead };
      if (operation === "synchronization") manifest.value.publishedSync = { expectedLocalHeadSha: publishedHead, expectedRemoteHeadSha: targetHead };
      if (operation === "uncertain publication") manifest.value.branchPublication.confirmed = false;
      if (operation === "Git process") manifest.value.gitPending = true;
      await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
    }
    runtime = new ForgeRuntime(dependencies());
    const before = await fs.readFile((await ownership(workspace.id)).file, "utf8");
    const remove = vi.fn();
    await expect(runtime.inspectWorkspaceCleanup(workspace.id)).rejects.toThrow(/unfinished|unresolved/);
    await expect(runtime.discardWorkspace(workspace.id, remove)).rejects.toThrow(/unfinished|unresolved/);
    expect(remove).not.toHaveBeenCalled();
    expect(await fs.readFile((await ownership(workspace.id)).file, "utf8")).toBe(before);
    expect((await fs.stat(workspace.worktreePath)).isDirectory()).toBe(true);
  });

  it("completes and publishes an exact rebased handoff with intentionally retained files", async () => {
    const { workspace, publishedHead, targetHead, rebasedHead } = await rebasedIssue();
    const bytes = Buffer.from([0, 255, 11]);
    await fs.writeFile(path.join(workspace.worktreePath, "notes.bin"), bytes);
    await runtime.preparePublication(workspace, "rebase-attempt", {
      headSha: rebasedHead, status: "ready", retainedPaths: ["notes.bin"], details: "Retain rebase diagnostics.",
    });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead })).toBe(rebasedHead);
    expect(await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(rebasedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(rebasedHead);
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: rebasedHead,
      retireEvidence: { attemptId: "rebase-attempt", commitSha: rebasedHead, paths: [] } })).toEqual({ worktreePath: workspace.worktreePath, retainedPaths: ["notes.bin"] });
    expect((await ownership(workspace.id)).value.gitHistory).toMatchObject({ publication: "complete", commitSha: rebasedHead });
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.bin"))).toEqual(bytes);
  });

  it("lets a coding worker resolve a content conflict and publishes only its completed result with an exact lease", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, targetHead, rebasedHead } = await rebasedIssue();
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-rebase/${publishedHead}`)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/rebase-targets/${targetHead}`)).toBe(targetHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    await expect(runtime.publishBranch(workspace, undefined, rebasedHead)).rejects.toThrow("exact-head lease");
    vi.mocked(deps.git).mockClear();

    expect(await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(rebasedHead);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(rebasedHead);
    expect(await git(origin, "show", `${rebasedHead}:README.md`)).toBe("New target work\nPublished issue work");
    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, "https://github.com/cloudx/test.git", `${rebasedHead}:refs/heads/${workspace.branch}`],
    ]);
    expect((await ownership(workspace.id)).value.issueRebase).toMatchObject({
      expectedHeadSha: publishedHead, originalHeadSha: publishedHead, targetHeadSha: targetHead, headSha: rebasedHead,
      publication: { headSha: rebasedHead, expectedRemoteHeadSha: publishedHead, confirmed: true },
    });
  });

  it.each([false, true])("updates a later target after confirmed rebase publication with restart %s", async restart => {
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead });
    const confirmed = (await ownership(workspace.id)).value;
    if (restart) {
      runtime = new ForgeRuntime(dependencies());
      await runtime.recover(workspace.id);
    }
    const targetHead = await advanceTarget("later.txt", "Later target work\n");

    const updatedHead = await runtime.updateIssueBranch(workspace, rebasedHead, "main");
    await runtime.publishBranch(workspace, undefined, updatedHead);

    expect(confirmed.baseUpdate).toBeUndefined();
    expect(await git(origin, "rev-list", "--parents", "-n", "1", updatedHead)).toBe(`${updatedHead} ${rebasedHead} ${targetHead}`);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(updatedHead);
    expect(await git(origin, "show", `${updatedHead}:README.md`)).toBe("New target work\nPublished issue work");
    expect(await git(origin, "show", `${updatedHead}:later.txt`)).toBe("Later target work");
    expect((await ownership(workspace.id)).value.baseUpdate).toEqual({
      expectedHeadSha: rebasedHead, baseBranch: "main", targetHeadSha: targetHead, headSha: updatedHead,
    });
  });

  it.each(["without restart", "after sync restart", "after interrupted sync"])("rebases and publishes a restored issue branch onto a new conflicting target %s", async recovery => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead });
    await git(workspace.worktreePath, "push", `--force-with-lease=refs/heads/${workspace.branch}:${rebasedHead}`,
      origin, `${publishedHead}:refs/heads/${workspace.branch}`);

    if (recovery === "after interrupted sync") {
      deps.git = async (...args) => {
        const result = await executeGit(...args);
        if (args[1][0] === "reset") throw new Error("Synchronization result was lost");
        return result;
      };
      await expect(runtime.syncPublishedBranch(workspace, rebasedHead, publishedHead)).rejects.toThrow("result was lost");
      deps.git = executeGit;
      runtime = new ForgeRuntime(deps);
      await runtime.recover(workspace.id);
    }
    await runtime.syncPublishedBranch(workspace, rebasedHead, publishedHead);
    if (recovery === "after sync restart") {
      runtime = new ForgeRuntime(deps);
      await runtime.recover(workspace.id);
    }
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-sync/${rebasedHead}`)).toBe(rebasedHead);
    const laterTarget = await advanceTarget("README.md", "Later target work\n");
    await expect(git(origin, "merge-tree", "--write-tree", publishedHead, laterTarget)).rejects.toMatchObject({ code: 1 });

    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({
      originalHeadSha: publishedHead, targetHeadSha: laterTarget,
    });
    expect((await ownership(workspace.id)).value.issueRebase).toEqual({
      expectedHeadSha: publishedHead, originalHeadSha: publishedHead, targetHeadSha: laterTarget, baseBranch: "main",
    });
    await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", laterTarget)).rejects.toMatchObject({ code: 1 });
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Later target work\nPublished issue work\n");
    await git(workspace.worktreePath, "add", "README.md");
    await git(workspace.worktreePath, "-c", "core.editor=true", "rebase", "--continue");
    const nextHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: laterTarget });
    deps.git = vi.fn(executeGit);

    expect(await runtime.publishBranch(workspace, undefined, nextHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(nextHead);

    expect(vi.mocked(deps.git).mock.calls.filter(([, args]) => args[0] === "push").map(([, args]) => args)).toEqual([
      ["push", `--force-with-lease=refs/heads/${workspace.branch}:${publishedHead}`, "https://github.com/cloudx/test.git", `${nextHead}:refs/heads/${workspace.branch}`],
    ]);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(nextHead);
    expect(await git(origin, "rev-list", "--parents", "-n", "1", nextHead)).toBe(`${nextHead} ${laterTarget}`);
    expect(await git(origin, "show", `${nextHead}:README.md`)).toBe("Later target work\nPublished issue work");
    expect((await ownership(workspace.id)).value.issueRebase.publication).toEqual({
      headSha: nextHead, expectedRemoteHeadSha: publishedHead, confirmed: true,
    });
  });

  it.each(["unfinished resolution", "unpublished resolution", "uncertain publication"])("preserves an %s when branch synchronization is requested after restart", async condition => {
    const deps = dependencies();
    const executeGit = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    if (condition === "unfinished resolution") {
      await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHead)).rejects.toMatchObject({ code: 1 });
      await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Preserve resolution notes\n");
    } else {
      await resolveContentRebase(workspace, targetHead);
      const rebasedHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead });
      if (condition === "uncertain publication") {
        deps.git = async (...args) => {
          const result = await executeGit(...args);
          if (args[1][0] === "push") throw new Error("The push response was lost");
          return result;
        };
        await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("push response was lost");
      }
    }
    const localHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const localStatus = await git(workspace.worktreePath, "status", "--porcelain");
    const remoteHead = await git(origin, "rev-parse", workspace.branch);
    const savedRecovery = (await ownership(workspace.id)).value.issueRebase;
    deps.git = vi.fn(executeGit);
    runtime = new ForgeRuntime(deps);
    await runtime.recover(workspace.id);

    await expect(runtime.syncPublishedBranch(workspace, localHead, remoteHead)).rejects.toThrow("Resume the unfinished rebase");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["fetch", "push", "reset"].includes(args[0]!))).toBe(false);
    expect((await ownership(workspace.id)).value.issueRebase).toEqual(savedRecovery);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(localStatus);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(remoteHead);
    if (condition === "unfinished resolution")
      expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Preserve resolution notes\n");
  });

  it("preserves a later conflicting update when reconfirming an already published rebase", async () => {
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead });
    const targetHead = await advanceTarget("README.md", "The target changed again\n");
    await expect(runtime.updateIssueBranch(workspace, rebasedHead, "main")).rejects.toMatchObject({
      name: "ForgeBranchConflictError", targetHeadSha: targetHead,
    });
    const savedUpdate = (await ownership(workspace.id)).value.baseUpdate;

    expect(await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(rebasedHead);

    expect((await ownership(workspace.id)).value.baseUpdate).toEqual(savedUpdate);
  });

  it("rejects stale conflicts without replacing a confirmed recovery and can prepare a later target", async () => {
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead });
    const savedRecovery = (await ownership(workspace.id)).value.issueRebase;

    await expect(runtime.prepareIssueRebase(workspace, rebasedHead, "main")).rejects.toThrow("target is already included");
    expect((await ownership(workspace.id)).value.issueRebase).toEqual(savedRecovery);

    const laterTarget = await advanceTarget("README.md", "The target changed again\n");
    expect(await runtime.prepareIssueRebase(workspace, rebasedHead, "main")).toEqual({
      originalHeadSha: rebasedHead, targetHeadSha: laterTarget,
    });
    expect((await ownership(workspace.id)).value.issueRebase).toEqual({
      expectedHeadSha: rebasedHead, originalHeadSha: rebasedHead, targetHeadSha: laterTarget, baseBranch: "main",
    });
  });

  it("detects rename/delete conflicts and retains the worker's explicit resolution", async () => {
    const workspace = await prepare();
    await git(workspace.worktreePath, "mv", "README.md", "renamed.md");
    await git(workspace.worktreePath, "commit", "-m", "TEST: rename the issue document");
    const publishedHead = await runtime.publishBranch(workspace);
    await git(repositoryPath, "rm", "README.md");
    await git(repositoryPath, "commit", "-m", "TEST: remove the target document");
    await git(repositoryPath, "push", "origin", "main");
    const targetHead = await git(repositoryPath, "rev-parse", "HEAD");

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toMatchObject({ name: "ForgeBranchConflictError", targetHeadSha: targetHead });
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHead)).rejects.toThrow();
    await git(workspace.worktreePath, "add", "renamed.md");
    await git(workspace.worktreePath, "-c", "core.editor=true", "rebase", "--continue");
    const nextHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead });
    await runtime.publishBranch(workspace, undefined, nextHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead });

    expect(await git(origin, "ls-tree", "--name-only", nextHead)).toContain("renamed.md");
    expect(await git(origin, "ls-tree", "--name-only", nextHead)).not.toContain("README.md");
  });

  it("preserves issue and target work when rebasing a branch containing a previous target-update merge", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    await advanceTarget("retained-target.txt", "Retained earlier target changes\n");
    const mergeHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    await runtime.publishBranch(workspace, undefined, mergeHead);
    const targetHead = await advanceTarget("README.md");
    await expect(runtime.updateIssueBranch(workspace, mergeHead, "main")).rejects.toBeInstanceOf(ForgeBranchConflictError);
    await runtime.prepareIssueRebase(workspace, mergeHead, "main");
    await resolveContentRebase(workspace, targetHead);
    const nextHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: mergeHead, targetHeadSha: targetHead });
    await runtime.publishBranch(workspace, undefined, nextHead, { purpose: "rebase", expectedRemoteHeadSha: mergeHead });

    expect(await git(origin, "show", `${nextHead}:retained-target.txt`)).toBe("Retained earlier target changes");
    expect(await git(origin, "show", `${nextHead}:README.md`)).toBe("New target work\nPublished issue work");
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-rebase/${mergeHead}`)).toBe(mergeHead);
  });

  it("keeps the prior merge resolution available for a worker to preserve while rebasing", async () => {
    const { workspace } = await publishedIssue(true);
    await advanceTarget("README.md", "Earlier target work\n");
    await git(workspace.worktreePath, "fetch", origin, "main");
    await expect(git(workspace.worktreePath, "merge", "FETCH_HEAD")).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Earlier target work\nPublished issue work\n");
    await fs.writeFile(path.join(workspace.worktreePath, "manual-resolution.txt"), "Necessary change made while resolving the prior merge\n");
    await git(workspace.worktreePath, "add", ".");
    await git(workspace.worktreePath, "commit", "-m", "TEST: preserve the manually resolved target update");
    const mergeHead = await runtime.publishBranch(workspace);
    const targetHead = await advanceTarget("README.md");
    await runtime.prepareIssueRebase(workspace, mergeHead, "main");
    const intendedResolution = await git(workspace.worktreePath, "show", `refs/cloudx/before-rebase/${mergeHead}:manual-resolution.txt`);

    await resolveContentRebase(workspace, targetHead);
    await fs.writeFile(path.join(workspace.worktreePath, "manual-resolution.txt"), `${intendedResolution}\n`);
    await git(workspace.worktreePath, "add", "manual-resolution.txt");
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: preserve prior manual merge resolution after rebase");
    const nextHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: mergeHead, targetHeadSha: targetHead });
    await runtime.publishBranch(workspace, undefined, nextHead, { purpose: "rebase", expectedRemoteHeadSha: mergeHead });

    expect(await git(origin, "show", `${nextHead}:manual-resolution.txt`)).toBe(intendedResolution);
    expect(await git(origin, "show", `${nextHead}:README.md`)).toBe("New target work\nPublished issue work");
  });

  it("preserves unpublished commits and dirty files while preparing the coding worker", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: retained unpublished commit");
    const localHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retained dirty work\n");
    const targetHead = await advanceTarget("README.md");
    const beforeStatus = await git(workspace.worktreePath, "status", "--porcelain");

    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({ originalHeadSha: localHead, targetHeadSha: targetHead });

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(beforeStatus);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Retained dirty work\n");
    expect(await git(workspace.worktreePath, "rev-parse", `refs/cloudx/before-rebase/${localHead}`)).toBe(localHead);
    await git(workspace.worktreePath, "add", "notes.txt");
    await git(workspace.worktreePath, "commit", "-m", "TEST: retain dirty work before rebase");
    await resolveContentRebase(workspace, targetHead);
    const nextHead = await runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead });
    expect(await git(workspace.worktreePath, "show", `${nextHead}:notes.txt`)).toBe("Retained dirty work");
    expect(await git(workspace.worktreePath, "log", "--format=%s", `${targetHead}..${nextHead}`)).toContain("retained unpublished commit");
  });

  it("resumes an interrupted rebase on its detached head and original target after restart", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHead)).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Resolution still being edited\n");
    const beforeStatus = await git(workspace.worktreePath, "status", "--porcelain");
    await advanceTarget("later-target.txt", "Target advanced during the resolution\n");
    runtime = new ForgeRuntime(dependencies());

    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({ originalHeadSha: publishedHead, targetHeadSha: targetHead });

    expect(await git(workspace.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(beforeStatus);
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Resolution still being edited\n");
    await expect(runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead })).rejects.toThrow("Git operation is already in progress");
  });

  it.each([false, true])("recovers a coding-worker handoff interrupted after preparation with detached rebase %s", async detached => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toBeInstanceOf(ForgeBranchConflictError);
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    if (detached) await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHead)).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Preserved interrupted work\n");
    const beforeStatus = await git(workspace.worktreePath, "status", "--porcelain");
    const beforeHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await advanceTarget("later-target.txt", "Later target work\n");
    runtime = new ForgeRuntime(dependencies());

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toMatchObject({
      name: "ForgeBranchConflictError", targetHeadSha: targetHead,
    });
    expect(await runtime.prepareIssueRebase(workspace, publishedHead, "main")).toEqual({ originalHeadSha: publishedHead, targetHeadSha: targetHead });

    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(beforeStatus);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(await fs.readFile(path.join(workspace.worktreePath, "notes.txt"), "utf8")).toBe("Preserved interrupted work\n");
    await expect(runtime.updateIssueBranch(workspace, headSha, "main")).rejects.toThrow("Resume the unfinished rebase");
  });

  it.each(["unrelated merge", "unrelated rebase", "cancelled"])("preserves local state when rebase preparation is %s", async condition => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    if (condition === "unrelated merge") {
      await git(workspace.worktreePath, "fetch", origin, "main");
      await expect(git(workspace.worktreePath, "merge", "FETCH_HEAD")).rejects.toThrow();
    }
    if (condition === "unrelated rebase") {
      await git(workspace.worktreePath, "fetch", origin, "main");
      await expect(git(workspace.worktreePath, "rebase", targetHead)).rejects.toThrow();
    }
    const beforeStatus = await git(workspace.worktreePath, "status", "--porcelain");
    const beforeHead = await git(workspace.worktreePath, "rev-parse", "HEAD");
    const controller = new AbortController();
    if (condition === "cancelled") controller.abort(new Error("Rebase cancelled"));

    await expect(runtime.prepareIssueRebase(workspace, publishedHead, "main", controller.signal)).rejects.toThrow();

    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe(beforeStatus);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("requires a completed rebase instead of accepting a new merge of the old issue head", async () => {
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    await expect(git(workspace.worktreePath, "merge", targetHead)).rejects.toThrow();
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "New target work\nPublished issue work\n");
    await git(workspace.worktreePath, "add", "README.md");
    await git(workspace.worktreePath, "commit", "-m", "TEST: merge instead of rebase");

    await expect(runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead }))
      .rejects.toThrow("has not rebased the original issue commits");

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.issueRebase.headSha).toBeUndefined();
  });

  it("launches a replacement worker in the preserved detached rebase and blocks completion while it runs", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue(true);
    const targetHead = await advanceTarget("README.md");
    await runtime.prepareIssueRebase(workspace, publishedHead, "main");
    await expect(git(workspace.worktreePath, "rebase", "--rebase-merges", targetHead)).rejects.toThrow();
    const tab = workerTab(workspace);
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    runtime = new ForgeRuntime(deps);

    expect(await runtime.launch({
      id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1",
      prompt: "Resume the preserved rebase", windowId: "window", paneId: "pane",
    })).toBe(tab.id);
    await expect(runtime.completeIssueRebase(workspace, { expectedHeadSha: publishedHead, targetHeadSha: targetHead })).rejects.toThrow("Stop the worker process");

    expect(await git(workspace.worktreePath, "status", "--porcelain")).toContain("UU README.md");
    await runtime.pause(tab.id);
    await runtime.close(tab.id);
  });

  it.each(["dirty", "wrong target", "changed completed head"])("refuses a rebase completion with %s", async condition => {
    const { workspace, publishedHead, targetHead, rebasedHead } = await rebasedIssue();
    if (condition === "dirty") await fs.writeFile(path.join(workspace.worktreePath, "notes.txt"), "Retain this work");
    if (condition === "changed completed head") await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: concurrent completion");

    await expect(runtime.completeIssueRebase(workspace, {
      expectedHeadSha: publishedHead, targetHeadSha: condition === "wrong target" ? headSha : targetHead,
    })).rejects.toThrow();

    expect((await ownership(workspace.id)).value.issueRebase.headSha).toBe(rebasedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("rejects a lease when the remote changes after the final observation", async () => {
    const deps = dependencies();
    const run = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    const remoteHead = await advanceTarget("concurrent.txt", "Concurrent remote work\n");
    deps.git = async (cwd, args, signal, env) => {
      if (args[0] === "push") await git(repositoryPath, "push", "--force", "origin", `${remoteHead}:refs/heads/${workspace.branch}`);
      return run(cwd, args, signal, env);
    };

    await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow();

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(remoteHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(rebasedHead);
    expect((await ownership(workspace.id)).value.issueRebase.publication.confirmed).toBe(false);
    deps.git = run;
    await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("exact-head lease was rejected");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(remoteHead);
  });

  it.each([false, true])("reconciles a successful uncertain push after restart with pending process ownership %s", async pending => {
    const deps = dependencies();
    const run = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    deps.git = async (...args) => {
      const output = await run(...args);
      if (args[1][0] === "push") throw new Error("The push response was lost");
      return output;
    };
    await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("push response was lost");
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(rebasedHead);
    expect((await ownership(workspace.id)).value.issueRebase.publication.confirmed).toBe(false);
    if (pending) {
      const manifest = await ownership(workspace.id);
      manifest.value.gitPending = true;
      await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
    }
    deps.git = vi.fn(run);
    runtime = new ForgeRuntime(deps);

    await runtime.recover(workspace.id);
    expect(await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(rebasedHead);

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect((await ownership(workspace.id)).value.issueRebase.publication.confirmed).toBe(true);
    expect((await ownership(workspace.id)).value.gitPending).toBe(false);
    const confirmed = (await ownership(workspace.id)).value;
    runtime = new ForgeRuntime(deps);
    await runtime.recover(workspace.id);
    const targetHead = await advanceTarget("later.txt", "Later target work\n");

    const updatedHead = await runtime.updateIssueBranch(workspace, rebasedHead, "main");

    expect(confirmed.baseUpdate).toBeUndefined();
    expect(await git(workspace.worktreePath, "rev-list", "--parents", "-n", "1", updatedHead)).toBe(`${updatedHead} ${rebasedHead} ${targetHead}`);
  });

  it("preserves an uncertain push that has no confirmed remote result and blocks another write", async () => {
    const deps = dependencies();
    const run = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    deps.git = async (...args) => {
      if (args[1][0] === "push") throw new Error("Push process ownership was lost");
      return run(...args);
    };
    await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("process ownership was lost");
    const manifest = await ownership(workspace.id);
    manifest.value.gitPending = true;
    await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
    deps.git = vi.fn(run);
    runtime = new ForgeRuntime(deps);

    await expect(runtime.recover(workspace.id)).rejects.toThrow("publication remains uncertain");
    await expect(runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("publication remains uncertain");

    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => args[0] === "push")).toBe(false);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect((await ownership(workspace.id)).value.gitPending).toBe(true);
  });

  it("retains publication intent on cancellation and confirms the already published head on resume", async () => {
    const deps = dependencies();
    const run = deps.git!;
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead, rebasedHead } = await rebasedIssue();
    const controller = new AbortController();
    deps.git = async (...args) => {
      const result = await run(...args);
      if (args[1][0] === "push") {
        controller.abort(new Error("Publication cancelled"));
        controller.signal.throwIfAborted();
      }
      return result;
    };

    await expect(runtime.publishBranch(workspace, controller.signal, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).rejects.toThrow("Publication cancelled");

    expect((await ownership(workspace.id)).value.issueRebase.publication.confirmed).toBe(false);
    deps.git = run;
    runtime = new ForgeRuntime(deps);
    expect(await runtime.publishBranch(workspace, undefined, rebasedHead, { purpose: "rebase", expectedRemoteHeadSha: publishedHead })).toBe(rebasedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(rebasedHead);
  });

  it("rejects a changed head whose update result was never recorded", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    const manifest = await ownership(workspace.id);
    delete manifest.value.baseUpdate.headSha;
    await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
    runtime = new ForgeRuntime(dependencies());

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/recorded|published commit/i);

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(updatedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("keeps unresolved Git process ownership blocked during update recovery", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    const manifest = await ownership(workspace.id);
    manifest.value.gitPending = true;
    await fs.writeFile(manifest.file, JSON.stringify(manifest.value));
    runtime = new ForgeRuntime(dependencies());

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/unresolved/i);
    await expect(runtime.recover(workspace.id)).rejects.toThrow(/interrupted/i);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(updatedHead);
  });

  it("refuses dirty work and foreign pending merges before fetching or aborting anything", async () => {
    const deps = dependencies();
    deps.git = vi.fn(deps.git!);
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue();
    await fs.writeFile(path.join(workspace.worktreePath, "unpublished.txt"), "Keep this work\n");
    vi.mocked(deps.git).mockClear();
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/explicit publication handoff/i);
    await fs.rm(path.join(workspace.worktreePath, "unpublished.txt"));
    await fs.writeFile(path.join(workspace.worktreePath, ".git", "MERGE_HEAD"), `${headSha}\n`);
    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/in progress|pending|unfinished/i);
    expect(vi.mocked(deps.git).mock.calls.some(([, args]) => ["fetch", "merge"].includes(args[0]!))).toBe(false);
    expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "MERGE_HEAD"), "utf8")).toBe(`${headSha}\n`);
  });

  it("checks the saved local update head again inside publication before pushing", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    vi.mocked(deps.gitAccess).mockClear();

    await expect(runtime.publishBranch(workspace, undefined, publishedHead)).rejects.toThrow(/head|published commit/i);

    expect(deps.gitAccess).not.toHaveBeenCalled();
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(updatedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("rejects a completed update receipt without its fetched target commit", async () => {
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    const manifest = await ownership(workspace.id);
    delete manifest.value.baseUpdate.targetHeadSha;
    await fs.writeFile(manifest.file, JSON.stringify(manifest.value));

    await expect(runtime.updateIssueBranch(workspace, publishedHead, "main")).rejects.toThrow(/ownership record.*invalid/i);

    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(updatedHead);
    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
  });

  it("rechecks an expected publication head after refreshing credentials", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const { workspace, publishedHead } = await publishedIssue();
    await advanceTarget();
    const updatedHead = await runtime.updateIssueBranch(workspace, publishedHead, "main");
    vi.mocked(deps.gitAccess).mockImplementationOnce(async () => {
      await git(workspace.worktreePath, "commit", "--allow-empty", "-m", "TEST: concurrent local commit");
      return { cloneUrl: "https://github.com/cloudx/test.git", authorization: "Basic refreshed-secret" };
    });

    await expect(runtime.publishBranch(workspace, undefined, updatedHead)).rejects.toThrow(/head.*published commit/i);

    expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).not.toBe(updatedHead);
  });
});

describe.skipIf(process.platform !== "linux")(
  "ForgeRuntime Git subprocesses",
  () => {
    it.each(["non-fast-forward", "fetch first", "stale info"])("identifies a rejected %s push without disclosing Git stderr", async reason => {
      const privateDetails = "https://private-token@github.com/cloudx/test.git /home/private-user/checkout";
      await installGitFixture(false, `! [rejected] HEAD -> issue (${reason})\n${privateDetails}`);
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const workspace = await prepare();

      const failure = await runtime.publishBranch(workspace).catch(error => error as Error);

      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain("remote branch no longer matches the expected history or exact source lease");
      expect(String(failure)).not.toContain(privateDetails);
      expect(JSON.stringify(records)).not.toContain(privateDetails);
    });

    it("identifies a Git spawn failure without exposing executable paths", async () => {
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const bin = path.join(root, "empty-bin");
      await fs.mkdir(bin);
      vi.stubEnv("PATH", bin);

      await expect(prepare()).rejects.toMatchObject({ code: "ENOENT" });

      expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: "issue-1", command: "check-ref-format", outcome: "spawn_failed", exitCode: expect.any(Number) }));
      expect(JSON.stringify(records)).not.toContain(bin);
    });

    it("identifies the Git output limit while keeping subprocess output private", async () => {
      await installGitFixture(false, "private-output-marker".repeat(100_001));
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const workspace = await prepare();

      await expect(runtime.publishBranch(workspace)).rejects.toThrow("Git command exceeded its output limit.");

      expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: workspace.id, command: "push", outcome: "output_limit" }));
      expect(JSON.stringify(records)).not.toContain("private-output-marker");
    });

    it("logs an expired Git deadline after the fetch process exits and cleanup completes", async () => {
      const fixture = await installGitFixture(true);
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const schedule = globalThis.setTimeout;
      let expireDeadline: (() => void) | undefined;
      const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
        if (delay === 300_000) expireDeadline = () => callback(...args);
        return schedule(callback, delay, ...args);
      });
      const controller = new AbortController();
      const pending = runtime.prepareWorkspace({ id: "timed-out-fetch", expectedRepository, baseBranch: "main", review: false }, controller.signal);
      void pending.catch(() => undefined);
      try {
        await vi.waitFor(async () => { await fs.access(fixture.children); }, { timeout: 3_000 });
        expect(expireDeadline).toBeDefined();
        expireDeadline!();
        await expect(pending).rejects.toThrow("Git command exceeded its five minute deadline.");
        expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: "timed-out-fetch", command: "fetch", outcome: "timeout", exitCode: null, durationMs: expect.any(Number) }));
        await expect(fs.stat(path.join(root, "data", "forge-workers", "checkouts", "timed-out-fetch"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        timer.mockRestore();
        controller.abort();
        await pending.catch(() => undefined);
      }
    });

    it("passes refreshed application authorization only to bounded fetch and push processes", async () => {
      const fixture = await installGitFixture();
      const deps = dependencies();
      let token = 0;
      deps.gitAccess = vi.fn(async () => ({
        cloneUrl: "https://github.com/cloudx/test.git",
        authorization: `Basic private-${++token}`,
      }));
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const workspace = await prepare();
      await runtime.publishBranch(workspace);
      const records = (await fs.readFile(fixture.records, "utf8"))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as { args: string[]; env: Record<string, string> },
        );
      const authenticated = records.filter(
        (record) => record.env.GIT_CONFIG_COUNT === "2",
      );
      expect(
        authenticated.map((record) =>
          record.args.find((arg) => ["fetch", "push"].includes(arg)),
        ),
      ).toEqual(["fetch", "push"]);
      expect(
        authenticated.map((record) => record.env.GIT_CONFIG_VALUE_1),
      ).toEqual([
        "Authorization: Basic private-1",
        "Authorization: Basic private-2",
      ]);
      for (const record of authenticated) {
        expect(record.env).toMatchObject({
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "https",
          GIT_ASKPASS: "/bin/false",
          GIT_CONFIG_KEY_1:
            "http.https://github.com/cloudx/test.git.extraHeader",
        });
        expect(record.args).toContain("credential.helper=");
        expect(record.args).toContain("http.followRedirects=false");
        expect(record.args).toContain("core.hooksPath=/dev/null");
        expect(record.args.join(" ")).not.toContain("private-");
      }
      expect(deps.gitAccess).toHaveBeenNthCalledWith(
        1,
        expectedRepository,
        "worker",
        undefined,
      );
      expect(deps.gitAccess).toHaveBeenNthCalledWith(
        2,
        expectedRepository,
        "worker",
        undefined,
      );
      const config = await fs.readFile(
        path.join(workspace.worktreePath, ".git", "config"),
        "utf8",
      );
      const manifest = await fs.readFile(
        path.join(root, "data", "forge-workers", "workspaces", "issue-1.json"),
        "utf8",
      );
      expect(config + manifest).not.toContain("private-");
      expect(config).toContain("https://github.com/cloudx/test.git");
      await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    });

    it.each([true, false])("reports an actionable workflow permission error without exposing stderr when recognized=%s", async recognized => {
      const privateDetails = [
        "private-token",
        "https://x-access-token:private-token@github.com/cloudx/test.git",
        "/home/private-user/checkouts/worker",
      ];
      const remoteError = [
        recognized
          ? "remote: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"
          : "remote: permission denied while updating .github/workflows/ci.yml",
        ...privateDetails,
      ].join("\n");
      await installGitFixture(false, remoteError);
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const workspace = await prepare();
      const failure = await runtime.publishBranch(workspace).catch(error => error as Error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(recognized
        ? "GitHub rejected workflow changes. Grant the worker App Workflows: write permission and approve it for this installation, then retry publishing."
        : "Git push failed with exit code 1.");
      expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: workspace.id, command: "push", outcome: "exit_code", exitCode: 1, durationMs: expect.any(Number) }));
      for (const detail of privateDetails) {
        expect(JSON.stringify(records)).not.toContain(detail);
        expect(String(failure)).not.toContain(detail);
        expect(JSON.stringify(failure)).not.toContain(detail);
      }
      expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
      expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
    });

    it.each(([undefined, "read", "write"] as const).flatMap(permission =>
      [false, true].map(cooldown => ({ permission, cooldown })),
    ))("retries saved publication in the same process with workflow permission $permission and cooldown=$cooldown", async ({ permission, cooldown }) => {
      const approvedToken = "worker-workflows-write";
      const approvedAuthorization = "Authorization: Basic " + Buffer.from(`x-access-token:${approvedToken}`).toString("base64");
      const gitFixture = await installGitFixture(false,
        "remote: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission",
        approvedAuthorization);
      const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
      const applications = {
        worker: { kind: "github-app" as const, appId: "worker_app", installationId: "42", privateKey },
        reviewer: { kind: "github-app" as const, appId: "reviewer_app", installationId: "43", privateKey },
      };
      const config = { getPluginConfig: () => ({
        ...expectedRepository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker",
        workerModel: codingModel.model, workerReasoningEffort: codingModel.reasoningEffort,
        reviewModel: codingModel.model, reviewReasoningEffort: codingModel.reasoningEffort, maxRunMinutes: 60,
      }) } as unknown as ConfigService;
      const settings = new ForgeSettingsService(config, {
        credential: (_repository, role) => applications[role], workerAuthors: () => [],
      });
      const exchanges: string[] = [];
      let granted: "read" | "write" | undefined;
      const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
        if (String(url) === "https://api.github.com/repos/cloudx/test/issues/1")
          return new Response(null, { status: 429, headers: { "retry-after": "10" } });
        const installation = String(url).match(/\/app\/installations\/(42|43)\/access_tokens$/)?.[1];
        if (!installation) throw new Error(`Unexpected fixture request: ${url}`);
        exchanges.push(installation);
        return Response.json({
          token: installation === "43" ? "reviewer-token" : granted === "write" ? approvedToken : `worker-without-workflows-${exchanges.length}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          permissions: { contents: "write", ...(installation === "42" && granted ? { workflows: granted } : {}) },
        });
      });
      const clock = vi.spyOn(Date, "now");
      try {
        await settings.gitAccess(expectedRepository, "worker");
        const reviewerAccess = await settings.gitAccess(expectedRepository, "reviewer");
        const deps = dependencies();
        deps.gitAccess = (repository, role, signal) => settings.gitAccess(repository, role, signal);
        delete deps.git;
        runtime = new ForgeRuntime(deps);
        const launch = vi.spyOn(runtime, "launch").mockResolvedValue("implementation-tab");
        const isActive = vi.spyOn(runtime, "isActive").mockReturnValue(true);
        const readTurnCompletion = vi.spyOn(runtime, "readTurnCompletion").mockResolvedValue(undefined);
        const finish = vi.spyOn(runtime, "finish").mockImplementation(async () => { isActive.mockReturnValue(false); });
        vi.spyOn(runtime, "pause").mockResolvedValue();
        vi.spyOn(runtime, "close").mockResolvedValue();
        const prepareWorkspace = vi.spyOn(runtime, "prepareWorkspace");
        const reports = new ForgeWorkerReports(deps.dataDir);
        const prepareReport = vi.spyOn(reports, "prepare");
        const readReport = vi.spyOn(reports, "read");
        let stored: ForgeWorker[] = [];
        const change: ForgeChangeRequest = {
          number: 7, title: "Add workflow diagnostics", body: "", url: "https://github.com/cloudx/test/pull/7",
          state: "open", labels: [], author: "worker", updatedAt: "", draft: false,
          headSha, headBranch: "", baseBranch: "main", baseSha: headSha, targetHeadSha: headSha,
          merged: false, mergeable: true, requiresBaseUpdate: false, reviewReady: true, approved: false,
          unresolvedDiscussions: 0, linkedIssues: [], comments: [],
        };
        const provider = {
          getIssue: vi.fn(async () => ({ number: 1, title: change.title, body: "Add workflow diagnostics", state: "open", comments: [] })),
          findChangeRequestByBranch: vi.fn(async () => undefined),
          createChangeRequest: vi.fn(async () => structuredClone(change)),
          getChangeRequest: vi.fn(async () => structuredClone(change)),
          getChangeRequestStatus: vi.fn(async () => structuredClone(change)),
        };
        const service = new ForgeWorkflowService({
          runtime, reports, settings: () => settings.settings(),
          refreshPublicationCredentials: (repository, signal) => settings.refreshPublicationCredentials(repository, signal),
          provider: () => provider as unknown as ReturnType<ForgeWorkflowDependencies["provider"]>,
          store: {
            read: async () => structuredClone(stored),
            write: async workers => { stored = structuredClone(workers); },
          },
          notify: vi.fn(),
        });
        const placement = { windowId: "window", paneId: "pane" };
        const worker = await service.startIssue(expectedRepository, 1, placement, cooldown);
        expect(worker.status, worker.error).toBe("running");
        await fs.mkdir(path.join(worker.worktreePath!, ".github", "workflows"), { recursive: true });
        await fs.writeFile(path.join(worker.worktreePath!, ".github", "workflows", "ci.yml"), "name: CI\non: push\njobs: {}\n");
        await git(worker.worktreePath!, "add", ".github/workflows/ci.yml");
        await git(worker.worktreePath!, "commit", "-m", "TEST: add workflow diagnostics");
        const completedHead = await git(worker.worktreePath!, "rev-parse", "HEAD");
        change.headSha = completedHead;
        change.headBranch = worker.branch!;
        const report = { kind: "issue", title: change.title, body: "Workflow diagnostics validated.", resolvedDiscussionIds: [], discussionReplies: [] };
        const { reportPath } = await prepareReport.mock.results[0]!.value;
        await fs.writeFile(reportPath, JSON.stringify(report));
        const pushes = async () => (await fs.readFile(gitFixture.records, "utf8")).trim().split("\n")
          .map(line => JSON.parse(line) as { args: string[]; env: Record<string, string> })
          .filter(record => record.args.includes("push"));

        await service.poll();
        expect(stored[0]).toMatchObject({ status: "running", completion: { report } });
        expect(stored[0]!.pendingPublication).toBeUndefined();
        expect(finish).not.toHaveBeenCalled();
        expect(runtime.pause).not.toHaveBeenCalled();
        expect(runtime.close).not.toHaveBeenCalled();
        expect(await pushes()).toHaveLength(0);
        const completion: ForgeTurnCompletion = {
          workerId: worker.id, attemptId: worker.attemptId!, threadId: "coding-thread", turnId: "coding-turn",
          status: "completed",
        };
        readTurnCompletion.mockResolvedValue(completion);
        await service.poll();
        expect(stored[0]).toMatchObject({ status: "failed", error: expect.stringContaining("Workflows: write"), pendingPublication: { report } });
        expect(finish).toHaveBeenCalledExactlyOnceWith("implementation-tab", completion);
        expect(stored[0]!.pendingPublication!.headSha).toBeUndefined();
        expect(stored[0]!.providerRetryAt).toBeUndefined();
        expect(await pushes()).toHaveLength(1);
        expect(exchanges).toEqual(["42", "43"]);
        expect(provider.createChangeRequest).not.toHaveBeenCalled();
        expect(await git(origin, "branch", "--list", worker.branch!)).toBe("");
        await service.poll();
        expect(await pushes()).toHaveLength(1);
        expect(exchanges).toEqual(["42", "43"]);

        granted = permission;
        if (cooldown) {
          let now = Date.now();
          clock.mockImplementation(() => now);
          await expect(settings.provider(expectedRepository, "worker").getIssue(1))
            .rejects.toMatchObject({ failure: "rate_limited", retryAfterMs: 10_000 });
          const blocked = await service.resume(worker.id, placement);
          expect(blocked).toMatchObject({ status: "failed", error: expect.stringMatching(/rate limit/i), pendingPublication: { report } });
          expect(blocked.providerRetryAt).toBeUndefined();
          expect(exchanges).toEqual(["42", "43"]);
          expect(await pushes()).toHaveLength(1);

          now += 10_000;
          await service.poll();
          expect(stored[0]).toMatchObject({ status: "failed", pendingPublication: { report } });
          expect(exchanges).toEqual(["42", "43"]);
          expect(await pushes()).toHaveLength(1);
          expect(provider.createChangeRequest).not.toHaveBeenCalled();
          expect(launch).toHaveBeenCalledOnce();
          expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(completedHead);
        }
        if (permission !== "write") {
          const blocked = await service.resume(worker.id, placement);
          expect(blocked).toMatchObject({ status: "failed", error: expect.stringContaining("Workflows: write"), pendingPublication: { report } });
          expect(blocked.providerRetryAt).toBeUndefined();
          expect(exchanges).toEqual(["42", "43", "42"]);
          expect(await pushes()).toHaveLength(1);
          expect(provider.createChangeRequest).not.toHaveBeenCalled();
          expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(completedHead);
          await service.poll();
          expect(exchanges).toHaveLength(3);
          expect(await pushes()).toHaveLength(1);
          granted = "write";
        }
        const published = await service.resume(worker.id, placement);
        expect(published).toMatchObject({ status: "awaiting_review", headSha: completedHead, changeNumber: change.number, worktreePath: worker.worktreePath, branch: worker.branch });
        expect(published.pendingPublication).toBeUndefined();
        expect(published.error).toBeUndefined();
        expect(exchanges).toEqual(permission === "write" ? ["42", "43", "42"] : ["42", "43", "42", "42"]);
        const pushRecords = await pushes();
        expect(pushRecords).toHaveLength(2);
        expect(pushRecords[0]!.env.GIT_CONFIG_VALUE_1).not.toBe(approvedAuthorization);
        expect(pushRecords[1]!.env.GIT_CONFIG_VALUE_1).toBe(approvedAuthorization);
        for (const pushed of pushRecords) expect(pushed.args).toContain(`${completedHead}:refs/heads/${worker.branch}`);
        expect(await git(origin, "rev-parse", worker.branch!)).toBe(completedHead);
        expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(completedHead);
        expect(await git(worker.worktreePath!, "status", "--porcelain")).toBe("");
        expect(provider.createChangeRequest).toHaveBeenCalledExactlyOnceWith({ title: report.title, body: `${report.body}\n\nCloses #1`, headBranch: worker.branch, baseBranch: "main" });
        expect(launch).toHaveBeenCalledOnce();
        expect(prepareWorkspace).toHaveBeenCalledOnce();
        expect(prepareReport).toHaveBeenCalledOnce();
        expect(readReport).toHaveBeenCalledOnce();
        expect(readTurnCompletion).toHaveBeenCalledTimes(2);
        expect(finish).toHaveBeenCalledOnce();
        expect(published.completion).toMatchObject({ readyAt: expect.any(String), turn: completion, report });
        expect(await settings.gitAccess(expectedRepository, "reviewer")).toEqual(reviewerAccess);
        expect(exchanges.filter(installation => installation === "43")).toHaveLength(1);
        await service.dispose();
      } finally {
        clock.mockRestore();
        fetcher.mockRestore();
      }
    }, 15_000);

    it("uses reviewer authorization only for fetching the two exact review commits", async () => {
      const fixture = await installGitFixture();
      const deps = dependencies();
      delete deps.git;
      runtime = new ForgeRuntime(deps);

      const workspace = await prepare("review-credentials", true);
      const records = (await fs.readFile(fixture.records, "utf8")).trim().split("\n").map(line =>
        JSON.parse(line) as { args: string[]; env: Record<string, string> });
      const authenticated = records.filter(record => record.env.GIT_CONFIG_COUNT === "2");

      expect(authenticated.map(record => record.args.at(-1))).toEqual([headSha, `${headSha}:refs/cloudx/review-base`]);
      for (const record of authenticated) {
        expect(record.args).toContain("fetch");
        expect(record.args).toContain("credential.helper=");
        expect(record.args).toContain("core.hooksPath=/dev/null");
        expect(record.args).toContain("http.followRedirects=false");
        expect(record.env).toMatchObject({
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "https", GIT_ASKPASS: "/bin/false",
          GIT_CONFIG_KEY_1: "http.https://github.com/cloudx/test.git.extraHeader", GIT_CONFIG_VALUE_1: "Authorization: Basic fixture-secret",
        });
        expect(record.args.join(" ")).not.toContain("fixture-secret");
      }
      expect(deps.gitAccess).toHaveBeenCalledExactlyOnceWith(expectedRepository, "reviewer", undefined);
      expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "config"), "utf8")).not.toContain("fixture-secret");
      expect(await fs.readFile(path.join(root, "data", "forge-workers", "workspaces", "review-credentials.json"), "utf8")).not.toContain("fixture-secret");
      await runtime.cleanup(workspace);
    });

    it("waits for a cancelled update merge to exit and preserves its interrupted Git state", async () => {
      const fixture = await installGitFixture("merge");
      const deps = dependencies();
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const workspace = await prepare();
      await fs.writeFile(path.join(workspace.worktreePath, "issue.txt"), "Published issue work\n");
      await git(workspace.worktreePath, "add", "issue.txt");
      await git(workspace.worktreePath, "commit", "-m", "TEST: issue work");
      const publishedHead = await runtime.publishBranch(workspace);
      await fs.writeFile(path.join(repositoryPath, "target.txt"), "Target work\n");
      await git(repositoryPath, "add", "target.txt");
      await git(repositoryPath, "commit", "-m", "TEST: target work");
      await git(repositoryPath, "push", "origin", "main");
      const controller = new AbortController();
      const pending = runtime.updateIssueBranch(workspace, publishedHead, "main", controller.signal);
      void pending.catch(() => undefined);
      try {
        let pids: number[] = [];
        await vi.waitFor(async () => {
          pids = JSON.parse(await fs.readFile(fixture.children, "utf8"));
        }, { timeout: 3_000 });
        expect(await fs.readFile(path.join(workspace.worktreePath, "target.txt"), "utf8")).toBe("Target work\n");
        expect(await git(workspace.worktreePath, "status", "--porcelain")).toContain("A  target.txt");

        controller.abort(new Error("Target update cancelled."));
        await expect(pending).rejects.toThrow("Target update cancelled.");

        for (const pid of pids) {
          const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
          expect(stat === undefined || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ")).toBe(true);
        }
        expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(publishedHead);
        expect(await git(workspace.worktreePath, "status", "--porcelain")).toContain("A  target.txt");
        expect(await fs.readFile(path.join(workspace.worktreePath, ".git", "MERGE_HEAD"), "utf8")).toMatch(/[a-f0-9]{40}/);
        expect(await fs.readFile(path.join(workspace.worktreePath, "target.txt"), "utf8")).toBe("Target work\n");
        expect(await fs.readFile(path.join(workspace.worktreePath, "issue.txt"), "utf8")).toBe("Published issue work\n");
        expect(await git(origin, "rev-parse", workspace.branch)).toBe(publishedHead);
        const ownership = JSON.parse(await fs.readFile(path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
        expect(ownership).toMatchObject({ gitPending: false });
        expect(ownership.baseUpdate).toMatchObject({ expectedHeadSha: publishedHead, baseBranch: "main" });
      } finally {
        controller.abort();
        await pending.catch(() => undefined);
      }
    });

    it.each([{ name: "issue", review: false }, { name: "review base", review: true }])("awaits cancellation of the $name fetch and its child process before removing the owned checkout", async ({ review }) => {
      const fixture = await installGitFixture(review ? "review-base" : true);
      const { logger, records } = captureRuntimeLogs();
      const deps = { ...dependencies(), logger };
      delete deps.git;
      runtime = new ForgeRuntime(deps);
      const controller = new AbortController();
      const pending = runtime.prepareWorkspace(
        {
          id: "cancelled-fetch",
          expectedRepository,
          baseBranch: "main",
          review,
          ...(review ? { headSha, baseSha: headSha } : {}),
        },
        controller.signal,
      );
      void pending.catch(() => undefined);
      try {
        let pids: number[] = [];
        await vi.waitFor(
          async () => {
            pids = JSON.parse(await fs.readFile(fixture.children, "utf8"));
          },
          { timeout: 3_000 },
        );
        controller.abort(new Error("fetch cancelled"));
        await expect(pending).rejects.toThrow("fetch cancelled");
        expect(records).toContainEqual(expect.objectContaining({ event: "git.failed", workerId: "cancelled-fetch", command: "fetch", outcome: "cancelled", exitCode: null, durationMs: expect.any(Number) }));
        for (const pid of pids) {
          const stat = await fs
            .readFile(`/proc/${pid}/stat`, "utf8")
            .catch(() => undefined);
          expect(
            stat === undefined ||
              stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z "),
          ).toBe(true);
        }
        await expect(
          fs.stat(
            path.join(
              root,
              "data",
              "forge-workers",
              "checkouts",
              "cancelled-fetch",
            ),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        controller.abort();
        await pending.catch(() => undefined);
      }
    });
  },
);

async function installGitFixture(hangFetch: boolean | "review-base" | "merge" = false, pushError?: string, acceptedPushAuthorization?: string, hangPush = false) {
  const actualGit = (await execute("which", ["git"])).stdout.trim();
  const bin = path.join(root, "bin");
  const records = path.join(root, "git-processes.jsonl");
  const children = path.join(root, "git-children.json");
  await fs.mkdir(bin);
  await fs.writeFile(
    path.join(bin, "git"),
    `#!${process.execPath}
const fs = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")));
fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({ args, env }) + "\\n");
const mapped = args.map((arg) => arg === "https://github.com/cloudx/test.git" && args.some((item) => ["fetch", "push", "ls-remote"].includes(item)) ? ${JSON.stringify(origin)} : arg);
if (args.includes("push") && ${JSON.stringify(pushError)} !== undefined &&
    (${JSON.stringify(acceptedPushAuthorization)} === undefined || process.env.GIT_CONFIG_VALUE_1 !== ${JSON.stringify(acceptedPushAuthorization)})) {
  fs.writeSync(2, ${JSON.stringify(pushError)});
  process.exit(1);
}
const hangMerge = ${JSON.stringify(hangFetch)} === "merge" && args.includes("merge") && !args.includes("--abort");
const hangFetch = (${JSON.stringify(hangFetch)} === true || ${JSON.stringify(hangFetch)} === "review-base" && args.some(arg => arg.endsWith(":refs/cloudx/review-base"))) && args.includes("fetch");
const hangPush = ${JSON.stringify(hangPush)} && args.includes("push");
if (hangMerge || hangFetch || hangPush) {
  if (hangMerge) {
    const staged = [...mapped];
    staged.splice(staged.indexOf("merge") + 1, 0, "--no-commit");
    const result = spawnSync(${JSON.stringify(actualGit)}, staged, { env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, stdio: "inherit" });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(children)}, JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
} else {
  const result = spawnSync(${JSON.stringify(actualGit)}, mapped, { env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, stdio: "inherit" });
  process.exit(result.status ?? 1);
}
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  return { records, children };
}

describe("ForgeRuntime Codex tabs", () => {
  it("transfers the cooperation board before a same-worker replacement reaches native execution", async () => {
    const deps = dependencies();
    const boards = new BlackboardService({ rootDir: path.join(deps.dataDir, "cooperation") }); await boards.init();
    const board = await boards.createBoard({ title: "Worker architecture" });
    const order: string[] = [];
    deps.cooperation = {
      begin: async tabId => { order.push("begin"); return boards.beginContinuation(tabId, { ownerPluginId: "forge", logicalRunId: "issue-1" }); },
      transfer: async (source, target) => { order.push("transfer"); await boards.transferAssignment(source, { tabId: target, providerId: "codex", label: "Replacement" }, { ownerPluginId: "forge", logicalRunId: "issue-1", attemptId: "attempt-replacement" }); },
      abort: async tabId => { order.push("abort"); await boards.abortContinuation(tabId); }
    };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const source = workerTab(workspace);
    const tabs = new Map([[source.id, source]]);
    vi.mocked(deps.sessions.getTab).mockImplementation(id => tabs.get(id)!);
    vi.mocked(deps.sessions.listTabs).mockImplementation(() => [...tabs.values()]);
    await createWorkerContext(deps, source);
    vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async id => { await boards.removeTab(id); tabs.delete(id); });
    await runtime.recover(workspace.id);
    await boards.assign({ tabId: source.id, providerId: "codex", label: "Source" }, board.boardId);
    await runtime.pause(source.id);
    expect(await runtime.beginCooperationContinuation(source.id)).toBe(true);
    await runtime.close(source.id);
    expect(boards.getBoard(board.boardId).status).toBe("active");
    expect(boards.continuationForTab(source.id)?.sourceRemoved).toBe(true);
    const target = { ...workerTab(workspace), id: "replacement-tab" };
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      tabs.set(target.id, target); await createWorkerContext(deps, target);
      await options!.prepareTerminalExecution!(target.id);
      expect(boards.getBoard(board.boardId).members.map(member => member.tabId)).toEqual([target.id]);
      order.push("native execution boundary");
      return { tab: target } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    expect(await runtime.launch({ id: workspace.id, attemptId: "attempt-replacement", worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel,
      prompt: "Answer the board", cooperationContinuationOf: source.id, windowId: "window", paneId: "pane" })).toBe(target.id);
    await runtime.abortCooperationContinuation(source.id);
    expect(order).toEqual(["begin", "transfer", "native execution boundary", "abort"]);
    expect(boards.getBoard(board.boardId).status).toBe("active");
    expect(boards.continuationForTab(source.id)).toBeUndefined();
  });

  it.each(["pause", "close"] as const)("retains final terminal output through %s, tab cleanup and runtime restart", async action => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    await runtime.recover(workspace.id);
    let output = "Before stop";
    const dispose = vi.fn();
    vi.mocked(deps.sessions.executePluginAction).mockImplementation(async () => { output += "\r\nFinal output after termination"; return {}; });
    vi.mocked(deps.sessions.getSession).mockReturnValue({ attachTerminal: async () => ({ screen: { data: output, cols: 100, rows: 30 }, dispose }) } as unknown as ReturnType<typeof deps.sessions.getSession>);
    vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async () => { vi.mocked(deps.sessions.listTabs).mockReturnValue([]); });

    await runtime[action](tab.id);
    const history = await new ForgeRuntime(deps).workerHistory(workspace.id);
    expect(history).toEqual({ tabId: tab.id, capturedAt: expect.any(String), screen: { data: "Before stop\r\nFinal output after termination", cols: 100, rows: 30 } });
    expect(dispose).toHaveBeenCalledOnce();
    if (action === "pause") await runtime.close(tab.id);
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    expect((await new ForgeRuntime(deps).workerHistory(workspace.id))?.screen.data).toContain("Final output after termination");
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
  });

  it.each(["storage failure", "unsupported session"])("preserves the stopped tab when history capture fails: %s", async failure => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    await runtime.recover(workspace.id);
    const dispose = vi.fn();
    vi.mocked(deps.sessions.getSession).mockReturnValue({ attachTerminal: failure === "unsupported session" ? undefined : async () => ({ screen: { data: "Preserve this output", cols: 100, rows: 30 }, dispose }) } as ReturnType<typeof deps.sessions.getSession>);
    if (failure === "storage failure") await fs.writeFile(path.join(deps.dataDir, "forge-workers", "history"), "Not a directory");

    await expect(runtime.close(tab.id)).rejects.toThrow(failure === "unsupported session" ? /does not support terminal history/ : /directory/);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledWith(tab.id, "stop", {});
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(failure === "unsupported session" ? 0 : 1);
  });

  async function nativeWorker(withExecution = false) {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    let execution: import("@cloudx/plugin-api").TerminalExecutionBinding | undefined;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      if (withExecution) execution = await options!.prepareTerminalExecution!(tab.id);
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    const request = {
      id: workspace.id, attemptId: "attempt-1", worktreePath: workspace.worktreePath,
      templateId: "worker", ...codingModel, prompt: "Resolve the issue.", windowId: "window", paneId: "pane",
    };
    await runtime.launch(request);
    const tracking = vi.mocked(deps.workspaceCommands.createTab).mock.calls[0]![1]!.agentTurn!;
    const completion: ForgeTurnCompletion = {
      workerId: workspace.id, attemptId: request.attemptId,
      threadId: randomUUID(), turnId: randomUUID(), status: "completed",
    };
    const receipt = (value: unknown) => fs.writeFile(tracking.receiptPath, JSON.stringify(value));
    return { deps, workspace, tab, request, tracking, completion, receipt, execution };
  }

  it("blocks CI admission recovery until the native worker has stopped", async () => {
    const { deps, workspace, tab } = await nativeWorker();
    const operation = vi.fn(async () => "PR event requested");

    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).rejects.toThrow("Stop the worker process");

    expect(operation).not.toHaveBeenCalled();
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await runtime.pause(tab.id);
    await runtime.publishBranch(workspace, undefined, headSha);
    await expect(runtime.withCiAdmissionLease(workspace, headSha, operation)).resolves.toBe("PR event requested");
    expect(operation).toHaveBeenCalledOnce();
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it("waits for its native turn before successful shutdown and retains the receipt after retirement", async () => {
    const { deps, workspace, tab, request, tracking, completion, receipt } = await nativeWorker();
    expect(tracking).toEqual({ workerId: workspace.id, attemptId: request.attemptId,
      receiptPath: path.join(deps.dataDir, "forge-workers", "turns", workspace.id, `${request.attemptId}.json`) });
    expect(await runtime.readTurnCompletion(workspace.id, request.attemptId)).toBeUndefined();
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("has not completed successfully");
    await receipt({ ...completion, status: "running" });
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("has not completed successfully");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Stop the worker process");

    await receipt(completion);
    runtime = new ForgeRuntime(deps);
    expect(await runtime.readTurnCompletion(workspace.id, request.attemptId)).toEqual(completion);
    await runtime.finish(tab.id, completion);
    await runtime.finish(tab.id, completion);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledExactlyOnceWith(tab.id, "finish", { threadId: completion.threadId, turnId: completion.turnId });
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    expect(await runtime.publishBranch(workspace)).toBe(headSha);
    await runtime.close(tab.id);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledOnce();
    expect(await new ForgeRuntime(deps).readTurnCompletion(workspace.id, request.attemptId)).toEqual(completion);
    await expect(runtime.launch(request)).rejects.toThrow("already has native turn evidence");
  });

  it("retains the final response after successful shutdown and runtime restart", async () => {
    const { deps, workspace, tab, completion, receipt } = await nativeWorker();
    let output = "Report written";
    const dispose = vi.fn();
    vi.mocked(deps.sessions.getSession).mockReturnValue({ attachTerminal: async () => ({ screen: { data: output, cols: 100, rows: 30 }, dispose }) } as unknown as ReturnType<typeof deps.sessions.getSession>);
    vi.mocked(deps.sessions.executePluginAction).mockImplementation(async () => { output += "\r\nFinal response after native completion"; return {}; });
    await receipt({ ...completion, status: "running" });
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("has not completed successfully");
    expect(await runtime.workerHistory(workspace.id)).toBeUndefined();

    await receipt(completion);
    await runtime.finish(tab.id, completion);
    expect(await new ForgeRuntime(deps).workerHistory(workspace.id)).toEqual({ tabId: tab.id, capturedAt: expect.any(String), screen: { data: "Report written\r\nFinal response after native completion", cols: 100, rows: 30 } });
    expect(dispose).toHaveBeenCalledOnce();
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  it("preserves a completed tab when history storage fails and captures it on the next handoff", async () => {
    const { deps, workspace, tab, completion, receipt } = await nativeWorker();
    await receipt(completion);
    const historyPath = path.join(deps.dataDir, "forge-workers", "history");
    await fs.writeFile(historyPath, "Not a directory");
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow(/directory/);
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();

    await fs.rename(historyPath, `${historyPath}.blocked`);
    runtime = new ForgeRuntime(deps);
    await runtime.finish(tab.id, completion);
    expect((await runtime.workerHistory(workspace.id))?.screen.data).toBe("Saved terminal output");
    expect(deps.sessions.executePluginAction).toHaveBeenCalledExactlyOnceWith(tab.id, "finish", { threadId: completion.threadId, turnId: completion.turnId });
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it.each(["interrupted", "failed"] as const)("preserves a %s native turn without successful shutdown", async status => {
    const { deps, workspace, tab, request, completion, receipt } = await nativeWorker();
    const failure = { ...completion, status, error: "The native turn did not succeed." };
    await receipt(failure);
    expect(await runtime.readTurnCompletion(workspace.id, request.attemptId)).toEqual(failure);
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("has not completed successfully");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await runtime.pause(tab.id);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledExactlyOnceWith(tab.id, "stop", {});
    expect(await runtime.readTurnCompletion(workspace.id, request.attemptId)).toEqual(failure);
  });

  it.each([{ workerId: "another-worker" }, { attemptId: "earlier-attempt" }])("ignores native receipts belonging to %j", async mismatch => {
    const { deps, workspace, tab, request, completion, receipt } = await nativeWorker();
    await receipt({ ...completion, ...mismatch });
    expect(await runtime.readTurnCompletion(workspace.id, request.attemptId)).toBeUndefined();
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("has not completed successfully");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
  });

  it.each([{ status: "done" }, { threadId: "" }, { turnId: undefined }, { error: 42 }])("rejects malformed native completion evidence: %j", async invalid => {
    const { workspace, request, completion, receipt } = await nativeWorker();
    await receipt({ ...completion, ...invalid });
    await expect(runtime.readTurnCompletion(workspace.id, request.attemptId)).rejects.toThrow("native turn receipt is invalid");
    expect((await fs.stat(workspace.worktreePath)).isDirectory()).toBe(true);
  });

  it.each([{ workerId: "another-worker" }, { attemptId: "earlier-attempt" }, { status: "running" as const }])("requires an owned successful checkpoint before native finish: %j", async mismatch => {
    const { deps, tab, completion, receipt } = await nativeWorker();
    await receipt(completion);
    await expect(runtime.finish(tab.id, { ...completion, ...mismatch })).rejects.toThrow("checkpoint does not match");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
  });

  it.each(["threadId", "turnId"] as const)("rejects a completed receipt whose %s changed after its checkpoint was saved", async changedIdentity => {
    const { deps, workspace, tab, request, completion, receipt } = await nativeWorker();
    await receipt({ ...completion, status: "running" });
    const observed = await runtime.readTurnCompletion(workspace.id, request.attemptId);
    expect(observed).toEqual({ ...completion, status: "running" });
    await receipt({ ...completion, [changedIdentity]: randomUUID() });
    runtime = new ForgeRuntime(deps);
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("no longer matches its saved thread and turn");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Stop the worker process");

    await receipt(completion);
    await runtime.finish(tab.id, completion);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledExactlyOnceWith(tab.id, "finish", {
      threadId: completion.threadId, turnId: completion.turnId,
    });
  });

  it("recovers an existing native worker tab and completes it through the same process controls", async () => {
    const { deps, workspace, tab, completion, receipt, execution: ownedExecution } = await nativeWorker(true);
    const execution = ownedExecution!;
    const stat = await fs.readFile(`/proc/${process.pid}/stat`, "utf8");
    const supervisor = { executionId: execution.executionId, bootId: execution.bootId,
      pidNamespace: execution.pidNamespace, owner: execution.owner, pid: process.pid, started: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] };
    await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(supervisor));
    await receipt(completion);
    vi.mocked(deps.sessions.executePluginAction).mockImplementation(async (_tabId, action, input) => {
      expect(action).toBe("finish");
      expect(input).toEqual({ threadId: completion.threadId, turnId: completion.turnId });
      await fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...supervisor, exitCode: 0 }));
      tab.status = "completed";
      return {};
    });

    runtime = new ForgeRuntime(deps);
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [tab.id] });
    expect(runtime.isActive(tab.id)).toBe(true);
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await runtime.finish(tab.id, completion);
    expect(runtime.isActive(tab.id)).toBe(false);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledOnce();
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    expect(await runtime.publishBranch(workspace)).toBe(headSha);
  });

  it("keeps publication blocked until matching supervisor evidence confirms every descendant stopped", async () => {
    const { deps, workspace, tab, completion, receipt, execution: ownedExecution } = await nativeWorker(true);
    const execution = ownedExecution!;
    const stat = await fs.readFile(`/proc/${process.pid}/stat`, "utf8");
    const supervisor = { executionId: execution.executionId, bootId: execution.bootId,
      pidNamespace: execution.pidNamespace, owner: execution.owner, pid: process.pid, started: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] };
    await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(supervisor));
    await receipt(completion);
    await expect(runtime.finish(tab.id, completion)).rejects.toThrow("descendants stopped");
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Stop the worker process");

    await fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...supervisor, exitCode: 0 }));
    vi.mocked(deps.sessions.listTabs).mockReturnValue([]);
    runtime = new ForgeRuntime(deps);
    await runtime.finish(tab.id, completion);
    expect(await runtime.publishBranch(workspace)).toBe(headSha);
    expect(deps.sessions.executePluginAction).toHaveBeenCalledExactlyOnceWith(tab.id, "finish", { threadId: completion.threadId, turnId: completion.turnId });
  });

  it("preserves resources when the successful turn has no evidence that its disappeared process ended", async () => {
    const { deps, workspace, tab, completion, receipt } = await nativeWorker();
    await receipt(completion);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([]);
    await expect(new ForgeRuntime(deps).finish(tab.id, completion)).rejects.toThrow("does not prove its descendants ended");
    await expect(runtime.publishBranch(workspace)).rejects.toThrow("Stop the worker process");
    expect((await fs.stat(workspace.worktreePath)).isDirectory()).toBe(true);
  });

  it.each([
    { review: false, approved: false },
    { review: false, approved: undefined },
    { review: true, approved: false },
    { review: true, approved: undefined },
  ])("requires a matching configured repository before preparing a worker (review: $review, trust eligibility: $approved)", async ({ review, approved }) => {
    const deps = dependencies();
    deps.isRepositoryTrusted = approved === undefined ? undefined : () => approved;
    deps.reviewConversations = { prepare: vi.fn() };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("unapproved-worker", review);
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab: workerTab(workspace) } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);

    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Work on the repository.", windowId: "window", paneId: "pane" })).rejects.toThrow("must match the current Forge settings");

    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
    expect(deps.reviewConversations.prepare).not.toHaveBeenCalled();
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    expect(await git(workspace.worktreePath, "status", "--porcelain")).toBe("");
  });

  it("rechecks the configured repository before native preparation and cleans a rejected prepared tab", async () => {
    const deps = dependencies({ trustRepository: true });
    vi.mocked(deps.isRepositoryTrusted!).mockReturnValueOnce(true).mockReturnValue(false);
    deps.reviewConversations = { prepare: vi.fn() };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("revoked-review", true);
    const fixture = installReviewTabs(deps, workspace);

    await expect(runtime.launch(fixture.request)).rejects.toThrow("matching the current repository settings");

    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    expect(deps.reviewConversations.prepare).not.toHaveBeenCalled();
    await expect(fs.stat(fixture.launchPath())).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.dirname(fixture.lastTab().contextPath!))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
  });

  it.each(["review", "batch", "issue"] as const)("resumes the saved Codex %s conversation after its tab and runtime are replaced", async purpose => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      const binding = options.binding ?? { ...conversationBinding(launch.tabId), threadId: randomUUID() };
      await options.save(binding);
      return binding.threadId!;
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare(`${purpose}-restart`, purpose === "review");
    const fixture = installReviewTabs(deps, workspace);
    const request = { ...fixture.request, ...(purpose !== "review" ? { preserveConversation: true as const } : {}) };
    const first = await runtime.launch(request);
    const manifestPath = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const conversationKey = purpose === "review" ? "reviewConversation" : "batchConversation";
    const initial = JSON.parse(await fs.readFile(manifestPath, "utf8"))[conversationKey];
    expect(initial.threadId).toMatch(/^[a-f0-9-]{36}$/u);
    if (purpose !== "review") await fs.writeFile(path.join(workspace.worktreePath, "unfinished.txt"), "Unfinished issue work\n");
    const firstView = fixture.launchPath();
    const firstIdentity = await fs.stat(firstView, { bigint: true });
    await runtime.close(first);
    expect((await fs.stat(firstView, { bigint: true })).ino).toBe(firstIdentity.ino);
    expect((await fs.readdir(firstView)).sort()).toEqual([".cloudx-source.json", "archived_sessions", "sessions"]);
    runtime = new ForgeRuntime(deps);

    const second = await runtime.launch({ ...request, attemptId: "attempt-2", prompt: "Repair the failed CI assertion in the existing request." });

    expect(second).not.toBe(first);
    expect(fixture.resumedIds).toEqual([initial.threadId, initial.threadId]);
    expect(JSON.parse(await fs.readFile(manifestPath, "utf8"))[conversationKey]).toEqual(initial);
    expect(vi.mocked(deps.reviewConversations.prepare).mock.calls[0]![1].binding).toBeUndefined();
    expect(vi.mocked(deps.reviewConversations.prepare).mock.calls[1]![1].binding).toEqual(initial);
    expect(vi.mocked(deps.reviewConversations.prepare).mock.calls[1]![1].purpose).toBe(purpose === "review" ? "review" : "batch");
    if (purpose !== "review") expect(await fs.readFile(path.join(workspace.worktreePath, "unfinished.txt"), "utf8")).toBe("Unfinished issue work\n");
    const secondView = fixture.launchPath();
    await runtime.close(second);
    await expect(fs.stat(secondView)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(firstView)).sort()).toEqual([".cloudx-source.json", "archived_sessions", "sessions"]);
    await expect(runtime.launch({ ...request, model: "claude-opus-5-5" })).rejects.toThrow("runs on Codex");
  });

  it.each(["review", "issue"] as const)("requires the exact saved provider incident conversation for %s recovery", async purpose => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      const binding = options.binding ?? { ...conversationBinding(launch.tabId), threadId: randomUUID() };
      await options.save(binding);
      return binding.threadId!;
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare(`provider-${purpose}`, purpose === "review");
    const fixture = installReviewTabs(deps, workspace);
    const request = { ...fixture.request, ...(purpose === "issue" ? { preserveConversation: true as const } : {}) };
    const first = await runtime.launch(request);
    const threadId = fixture.resumedIds[0]!;
    await runtime.close(first);
    const recovery = { ...request, attemptId: "attempt-2", expectedThreadId: threadId };
    await expect(runtime.launch({ ...recovery, expectedThreadId: randomUUID() })).rejects.toThrow("exact saved Codex conversation");
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    vi.mocked(deps.reviewConversations.prepare).mockResolvedValueOnce(randomUUID());
    await expect(runtime.launch(recovery)).rejects.toThrow("different conversation than its saved incident");
    expect(fixture.resumedIds).toEqual([threadId]);
    const resumed = await runtime.launch({ ...recovery, attemptId: "attempt-3" });
    expect(fixture.resumedIds).toEqual([threadId, threadId]);
    await runtime.close(resumed);
  });

  it.each(["review", "batch", "issue"] as const)("keeps one Claude %s conversation id across launches without the Codex app server", async purpose => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn() };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare(`claude-${purpose}`, purpose === "review");
    const fixture = installReviewTabs(deps, workspace);
    const request = { ...fixture.request, model: "claude-opus-5-5", accountId: "claude-work", claudeLaunchMode: "cloudx-managed" as const, ...(purpose !== "review" ? { preserveConversation: true as const } : {}) };

    const first = await runtime.launch(request);
    const manifestPath = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const initial = JSON.parse(await fs.readFile(manifestPath, "utf8")).claudeConversation;
    expect(initial.sessionId).toBe(fixture.resumedIds[0]);
    await runtime.close(first);
    runtime = new ForgeRuntime(deps);
    const repairPrompt = "Repair the failed CI assertion in the existing request.";
    await runtime.close(await runtime.launch({ ...request, attemptId: "attempt-2", prompt: repairPrompt }));

    expect(deps.reviewConversations.prepare).not.toHaveBeenCalled();
    expect(fixture.resumedIds).toHaveLength(2);
    expect(fixture.resumedIds[0]).toMatch(/^[a-f0-9-]{36}$/u);
    expect(fixture.resumedIds[1]).toBe(fixture.resumedIds[0]);
    const calls = vi.mocked(deps.workspaceCommands.createTab).mock.calls;
    expect(calls[0]![0].initialInput).toMatchObject({ agent: { providerId: "claude", accountId: "claude-work" }, model: "claude-opus-5-5", claudeLaunchMode: "cloudx-managed" });
    expect(calls[1]![0].initialInput!.claudeLaunchMode).toBe("cloudx-managed");
    expect(calls[0]![0].initialInput!.prompt).toMatch(new RegExp(`^This conversation belongs to one Forge ${purpose !== "review" ? "issue batch" : "review worker"}`, "u"));
    expect(calls[1]![0].initialInput!.prompt).toBe(repairPrompt);
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    expect(manifest.claudeConversation).toEqual(initial);
    expect(manifest.claudeConversation).toEqual({ key: purpose !== "review" ? "batchConversation" : "reviewConversation", sessionId: fixture.resumedIds[0] });

    await expect(runtime.launch({ ...request, model: "gpt-6-astra" })).rejects.toThrow("runs on Claude");
  });

  it.each(["missing binding", "invalid thread", "missing preservation"])("blocks a batch with %s before another native session can launch", async problem => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      const binding = options.binding ?? conversationBinding(launch.tabId);
      await options.save(binding);
      return binding.threadId!;
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("batch-invalid-binding");
    const fixture = installReviewTabs(deps, workspace);
    const request = { ...fixture.request, preserveConversation: true as const };
    await runtime.close(await runtime.launch(request));
    const manifest = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    expect(record).toMatchObject({ batchConversationRequired: true, batchConversation: { threadId: conversationBinding().threadId } });
    expect(record.reviewConversation).toBeUndefined();
    if (problem === "missing binding") delete record.batchConversation;
    if (problem === "invalid thread") record.batchConversation.threadId = "latest";
    await fs.writeFile(manifest, JSON.stringify(record));
    const original = await fs.readFile(manifest, "utf8");
    runtime = new ForgeRuntime(deps);
    await expect(runtime.launch(problem === "missing preservation" ? fixture.request : request)).rejects.toThrow(
      problem === "missing preservation" ? "preserved conversation" : "ownership record is missing or invalid",
    );
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    expect(deps.reviewConversations.prepare).toHaveBeenCalledOnce();
    expect(await fs.readFile(manifest, "utf8")).toBe(original);
    expect((await fs.readdir(fixture.launchPath())).sort()).toEqual([".cloudx-source.json", "archived_sessions", "sessions"]);
  });

  it("retains a created reviewer thread and removes disposable paths after verified preparation failure", async () => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn(async (_launch, options) => {
      await options.save(conversationBinding());
      throw new PluginSessionNotStartedError(new Error("Review paused after thread creation."));
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("review-preparation-failed", true);
    const fixture = installReviewTabs(deps, workspace);

    await expect(runtime.launch(fixture.request)).rejects.toThrow("Review paused after thread creation.");

    expect((await fs.readdir(fixture.launchPath())).sort()).toEqual([".cloudx-source.json", "archived_sessions", "sessions"]);
    await expect(fs.stat(path.dirname(fixture.lastTab().contextPath!))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    vi.mocked(deps.reviewConversations.prepare).mockImplementation(async (_launch, options) => options.binding!.threadId!);
    runtime = new ForgeRuntime(deps);
    const resumed = await runtime.launch(fixture.request);
    expect(fixture.resumedIds).toEqual([conversationBinding().threadId]);
    await runtime.close(resumed);
  });

  it("preserves reviewer resources when preparatory process shutdown cannot be verified", async () => {
    const deps = dependencies({ trustRepository: true });
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      await options.save(conversationBinding());
      await launch.prepareExecution!();
      throw new AppServerOwnershipError("Reviewer process shutdown is unconfirmed.");
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("review-ownership-failed", true);
    const fixture = installReviewTabs(deps, workspace);

    await expect(runtime.launch(fixture.request)).rejects.toThrow("preparation cleanup is incomplete");

    expect((await fs.stat(fixture.launchPath())).isDirectory()).toBe(true);
    expect((await fs.stat(path.dirname(fixture.lastTab().contextPath!))).isDirectory()).toBe(true);
    await expect(runtime.launch(fixture.request)).rejects.toThrow("previous launch is unresolved");
    await expect(runtime.cleanup(workspace)).rejects.toThrow("launch is unresolved");
    await expect(runtime.close(fixture.lastTab().id)).rejects.toThrow("process ownership is unresolved");
  });

  it("does not reuse a reviewer conversation from another repository checkout", async () => {
    const deps = dependencies({ trustRepository: true });
    const gitCommand = deps.git!;
    deps.gitAccess = vi.fn(async repository => ({ cloneUrl: `https://github.com/${repository.projectPath}.git`, authorization: "Basic fixture-secret" }));
    deps.git = (cwd, args, signal, env) => gitCommand(cwd, args.map(arg => arg === "https://github.com/cloudx/other.git" ? "https://github.com/cloudx/test.git" : arg), signal, env);
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      await options.save(options.binding ?? conversationBinding(launch.tabId));
      return (options.binding ?? conversationBinding(launch.tabId)).threadId!;
    }) };
    runtime = new ForgeRuntime(deps);
    const first = await prepare("repository-a-review", true);
    const firstTabs = installReviewTabs(deps, first);
    await runtime.close(await runtime.launch(firstTabs.request));
    const second = { id: "repository-b-review", ...await runtime.prepareWorkspace({ id: "repository-b-review", expectedRepository: { ...expectedRepository, projectPath: "cloudx/other" }, baseBranch: "main", headSha, baseSha: headSha, review: true }) };
    await expect(runtime.launch({ ...firstTabs.request, worktreePath: second.worktreePath })).rejects.toThrow("ownership does not match");
    const secondTabs = installReviewTabs(deps, second);
    await runtime.close(await runtime.launch(secondTabs.request));
    expect(vi.mocked(deps.reviewConversations.prepare).mock.calls[1]![1].binding).toBeUndefined();
  });

  it("preserves a replaced context directory before discarding a live worker tab", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    const context = await createWorkerContext(deps, tab);
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    await runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" });
    await fs.rename(context, `${context}-displaced`);
    await fs.mkdir(context);
    await fs.writeFile(tab.contextPath!, "Unrelated replacement");
    await expect(runtime.close(tab.id)).rejects.toThrow("context ownership changed");
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    expect(await fs.readFile(tab.contextPath!, "utf8")).toBe("Unrelated replacement");
    vi.mocked(deps.sessions.listTabs).mockReturnValue([]);
    runtime = new ForgeRuntime(deps);
    await expect(runtime.close(tab.id)).rejects.toThrow("context ownership changed");
    expect(await fs.readFile(tab.contextPath!, "utf8")).toBe("Unrelated replacement");
  });

  it("requires server-owned embedding before adopting or controlling a tab with Forge metadata", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = { ...workerTab(workspace), ownerPluginId: undefined };
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    await expect(runtime.pause(tab.id)).rejects.toThrow("not an owned Forge worker");
    await expect(runtime.close(tab.id)).rejects.toThrow("not an owned Forge worker");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    const embedded = { ...tab, ownerPluginId: "forge" };
    vi.mocked(deps.sessions.listTabs).mockReturnValue([embedded]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(embedded);
    expect((await runtime.recover(workspace.id)).tabIds).toEqual([embedded.id]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    await expect(runtime.pause(tab.id)).rejects.toThrow("not an owned Forge worker");
    vi.mocked(deps.sessions.getTab).mockReturnValue(embedded);
    await runtime.pause(embedded.id);
  });

  it("does not record a pending launch when repository trust settings are invalid", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime({ ...deps, isRepositoryTrusted: () => { throw new Error("Invalid repository settings."); } });
    const workspace = await prepare();
    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("Invalid repository settings.");
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
  });

  it("can recover and launch after a verified pre-process trust rejection", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime({ ...deps, isRepositoryTrusted: () => true });
    const workspace = await prepare();
    const request = { id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" };
    vi.mocked(deps.workspaceCommands.createTab).mockRejectedValueOnce(new PluginSessionNotStartedError(new Error("Project trust was revoked.")));
    await expect(runtime.launch(request)).rejects.toThrow("Project trust was revoked.");
    expect(await runtime.recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab: workerTab(workspace) } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    expect(await runtime.launch(request)).toBe("codex-1");
  });

  it("grants exact-checkout trust only for the configured repository and revalidates before every use", async () => {
    const deps = dependencies();
    const isRepositoryTrusted = vi.fn(() => true);
    runtime = new ForgeRuntime({ ...deps, isRepositoryTrusted });
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      expect(await options?.authorizeProjectTrust?.()).toBe(await fs.realpath(workspace.worktreePath));
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    await runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" });
    expect(isRepositoryTrusted).toHaveBeenCalledWith(expectedRepository);
    const authorize = vi.mocked(deps.workspaceCommands.createTab).mock.calls[0]![1]!.authorizeProjectTrust!;
    expect(await authorize()).toBe(await fs.realpath(workspace.worktreePath));
    const manifest = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    for (const invalid of [
      { cleaned: true },
      { prepared: false },
      { expectedRepository: { ...expectedRepository, projectPath: "cloudx/other" }, origin: "https://github.com/cloudx/other.git" },
    ]) {
      await fs.writeFile(manifest, JSON.stringify({ ...record, ...invalid }));
      await expect(authorize()).rejects.toThrow("repository trust");
    }
    await fs.writeFile(manifest, JSON.stringify({ ...record, gitPending: true }));
    await expect(authorize()).rejects.toThrow("Git operation is unresolved");
    await fs.writeFile(manifest, JSON.stringify(record));
    isRepositoryTrusted.mockReturnValue(false);
    await expect(authorize()).rejects.toThrow("repository trust");
    isRepositoryTrusted.mockReturnValue(true);
    await git(workspace.worktreePath, "remote", "set-url", "origin", "https://github.com/cloudx/other.git");
    await expect(authorize()).rejects.toThrow("Git configuration or origin changed");
  });

  it("rejects a replaced checkout even when its ownership manifest was replaced too", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime({ ...deps, isRepositoryTrusted: () => true });
    const workspace = await prepare();
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({ tab: workerTab(workspace) } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    await runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" });
    const authorize = vi.mocked(deps.workspaceCommands.createTab).mock.calls[0]![1]!.authorizeProjectTrust!;
    await fs.rename(workspace.worktreePath, `${workspace.worktreePath}-displaced`);
    await fs.mkdir(workspace.worktreePath);
    await fs.cp(path.join(`${workspace.worktreePath}-displaced`, ".git"), path.join(workspace.worktreePath, ".git"), { recursive: true });
    const manifest = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    for (const key of ["worktree", "repository", "gitDirectory"]) {
      const stat = await fs.stat(record[key].path, { bigint: true });
      Object.assign(record[key], { ino: stat.ino.toString(), dev: stat.dev.toString() });
    }
    await fs.writeFile(manifest, JSON.stringify(record));
    await expect(authorize()).rejects.toThrow("directory ownership changed");
  });

  it("launches the configured template and prompt as startup input, then stops before closing placement", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({
      tab,
    } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async () => { vi.mocked(deps.sessions.listTabs).mockReturnValue([]); });
    const request = {
      id: workspace.id,
      worktreePath: workspace.worktreePath,
      templateId: "worker", ...codingModel, attemptId: "attempt-1",
      prompt: "Resolve the issue using this context.",
      windowId: "window-1",
      paneId: "pane-1",
    };
    expect(await runtime.launch(request)).toBe("codex-1");
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledWith(
      expect.objectContaining({
        initialInput: { prompt: request.prompt, ...codingModel, agent: { providerId: "codex" } },
        pluginMetadata: {
          "rules-skills": { selectedTemplateId: "worker" },
          "forge-workers": { workerId: workspace.id },
        },
        windowId: "window-1",
        paneId: "pane-1",
      }),
      { ownerPluginId: "forge", prepareLaunch: expect.any(Function), prepareExecution: expect.any(Function), recordExecutionNotDispatched: expect.any(Function), authorizeProjectTrust: expect.any(Function), prepareTerminalExecution: expect.any(Function),
        agentTurn: { workerId: workspace.id, attemptId: request.attemptId,
          receiptPath: path.join(deps.dataDir, "forge-workers", "turns", workspace.id, `${request.attemptId}.json`) } },
    );
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    await expect(runtime.publishBranch(workspace)).rejects.toThrow(
      "Stop the worker process",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("Stop the worker process");
    await runtime.pause(tab.id);
    expect(deps.sessions.executePluginAction).toHaveBeenLastCalledWith(
      tab.id,
      "stop",
      {},
    );
    await runtime.close(tab.id);
    expect(deps.sessions.discardPreparedTab).toHaveBeenCalledWith(tab.id);
    expect(deps.workspace.state).toHaveBeenCalled();
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("rejects a missing template and closes an owned tab when startup is cancelled", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const request = {
      id: workspace.id,
      worktreePath: workspace.worktreePath,
      templateId: "missing", ...codingModel, attemptId: "attempt-1",
      prompt: "Resolve",
      windowId: "window-1",
      paneId: "pane-1",
    };
    await expect(runtime.launch(request)).rejects.toMatchObject({ reason: "personality_template_missing" });
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
    const tab = workerTab(workspace);
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({
      tab,
    } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async () => { vi.mocked(deps.sessions.listTabs).mockReturnValue([]); });
    const controller = new AbortController();
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async () => {
      controller.abort(new Error("cancelled"));
      return { tab } as Awaited<
        ReturnType<typeof deps.workspaceCommands.createTab>
      >;
    });
    await expect(
      runtime.launch({ ...request, templateId: "worker" }, controller.signal),
    ).rejects.toThrow("cancelled");
    expect(deps.sessions.discardPreparedTab).toHaveBeenCalledWith(tab.id);
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("preserves unrelated tabs when asked to pause or close them", async () => {
    const deps = dependencies();
    const tab = {
      id: "user-tab",
      pluginId: "codex-terminal",
      pluginMetadata: {},
    } as WorkspaceTab;
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    runtime = new ForgeRuntime(deps);
    await expect(runtime.pause(tab.id)).rejects.toThrow(
      "not an owned Forge worker",
    );
    await expect(runtime.close(tab.id)).rejects.toThrow(
      "not an owned Forge worker",
    );
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  it("refuses to declare an absent terminal stopped when its ownership record is missing", async () => {
    const deps = dependencies();
    await expect(new ForgeRuntime(deps).close("missing-tab")).rejects.toThrow("Restore the original ownership record");
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    expect(deps.workspace.state).not.toHaveBeenCalled();
  });

  it("cleans disappeared worker artifacts after a verified pause and restart while preserving shared state", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    const launch = path.join(deps.dataDir, "codex-launches", tab.id);
    const shared = path.join(deps.dataDir, "shared-codex-state");
    await createWorkerContext(deps, tab);
    await fs.mkdir(launch, { recursive: true });
    await fs.mkdir(shared);
    await fs.writeFile(path.join(shared, "keep.txt"), "Shared history");
    await fs.symlink(shared, path.join(launch, "sessions"));
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({
      tab,
    } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    await runtime.launch({
      id: workspace.id,
      worktreePath: workspace.worktreePath,
      templateId: "worker", ...codingModel, attemptId: "attempt-1",
      prompt: "Review context",
      windowId: "window",
      paneId: "pane",
    });
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    await runtime.pause(tab.id);
    runtime = new ForgeRuntime(deps);
    expect((await runtime.recover(workspace.id)).tabIds).toEqual([tab.id]);
    await runtime.close(tab.id);
    await expect(fs.lstat(tab.contextPath!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.lstat(launch)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(shared, "keep.txt"), "utf8")).toBe(
      "Shared history",
    );
    await expect(runtime.close(tab.id)).resolves.toBeUndefined();
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("preserves launch directories replaced after an owned Codex tab exits", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    const launch = path.join(deps.dataDir, "codex-launches", tab.id);
    await fs.mkdir(launch, { recursive: true });
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({
      tab,
    } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    await runtime.launch({
      id: workspace.id,
      worktreePath: workspace.worktreePath,
      templateId: "worker", ...codingModel, attemptId: "attempt-1",
      prompt: "Review context",
      windowId: "window",
      paneId: "pane",
    });
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    await runtime.pause(tab.id);
    await fs.rename(launch, `${launch}-displaced`);
    await fs.mkdir(launch);
    await fs.writeFile(path.join(launch, "keep.txt"), "Unrelated view");
    runtime = new ForgeRuntime(deps);
    await expect(runtime.close(tab.id)).rejects.toThrow(
      "launch ownership changed",
    );
    expect(await fs.readFile(path.join(launch, "keep.txt"), "utf8")).toBe(
      "Unrelated view",
    );
    await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
  });

  it("recovers a missing workflow tab id and preserves resources after an unverified terminal disappearance", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    const launch = path.join(deps.dataDir, "codex-launches", tab.id);
    await fs.mkdir(launch, { recursive: true });
    vi.mocked(deps.workspaceCommands.createTab).mockResolvedValue({
      tab,
    } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>);
    await runtime.launch({
      id: workspace.id,
      worktreePath: workspace.worktreePath,
      templateId: "worker", ...codingModel, attemptId: "attempt-1",
      prompt: "Review context",
      windowId: "window",
      paneId: "pane",
    });
    runtime = new ForgeRuntime(deps);
    expect(await runtime.recover(workspace.id)).toEqual({
      workspace,
      tabIds: [tab.id],
    });
    await expect(runtime.close(tab.id)).rejects.toThrow(
      "process ownership is unresolved",
    );
    expect((await fs.stat(launch)).isDirectory()).toBe(true);
    expect((await fs.stat(workspace.worktreePath)).isDirectory()).toBe(true);
  });

  it("retires failed reviewer preparation with proved no dispatch and keeps the current-head conversation", async () => {
    const deps = dependencies();
    deps.reviewConversations = { prepare: vi.fn(async (_launch, options) => {
      await options.save(conversationBinding());
      throw new Error("Preparation failed before any helper dispatch");
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("preparation-review", true);
    const tabs = installReviewTabs(deps, workspace);
    await expect(runtime.launch(tabs.request)).rejects.toThrow("Preparation failed before any helper dispatch");
    const tabId = tabs.lastTab().id;
    const record = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "tabs", `${tabId}.json`), "utf8"));
    expect(record).toMatchObject({ closed: true, quiescent: true, preparationExecutions: [] });
    expect(record.execution).toBeUndefined();
    const stored = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
    expect(stored.launchPending).toBe(false);
    expect(stored.reviewConversation.threadId).toBe(conversationBinding().threadId);
    expect(await git(workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
    vi.mocked(deps.reviewConversations.prepare).mockImplementation(async (_launch, options) => options.binding!.threadId!);
    await expect(new ForgeRuntime(deps).launch({ ...tabs.request, attemptId: "attempt-2" })).resolves.toBe("review-tab-2");
    expect(deps.reviewConversations.prepare).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ binding: expect.objectContaining({ threadId: stored.reviewConversation.threadId }) }), undefined);
  });

  it.each(["persist", "spawn", "acknowledgement"])("protects interrupted preparation at the %s boundary until exact completion", async boundary => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const request = { id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" };
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    const supervisor = () => ({ executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace, owner: execution.owner,
      pid: process.pid, started: "0" });
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      await options!.prepareLaunch!(tab.id);
      execution = await options!.prepareExecution!(tab.id);
      expect(JSON.parse(await fs.readFile(tabFile, "utf8"))).toMatchObject({ workerId: workspace.id, attemptId: request.attemptId, preparationExecutions: [execution] });
      if (boundary !== "persist") await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(supervisor()));
      if (boundary === "acknowledgement") await fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...supervisor(), exitCode: 0 }));
      throw new AppServerOwnershipError("Original preparation exception");
    });
    if (boundary === "acknowledgement") {
      await expect(runtime.launch(request)).rejects.toThrow("Original preparation exception");
      expect(JSON.parse(await fs.readFile(tabFile, "utf8"))).toMatchObject({ closed: true, quiescent: true });
    } else {
      const failure = await runtime.launch(request).catch(error => error);
      expect(failure).toBeInstanceOf(PluginSessionLaunchCleanupError);
      expect(failure.launchError.message).toBe("Original preparation exception");
      expect(failure.cleanupError.message).toMatch(/ownership is unresolved/);
      runtime = new ForgeRuntime(deps);
      expect((await runtime.recover(workspace.id)).tabIds).toEqual([tab.id]);
      await expect(runtime.close(tab.id)).rejects.toThrow("ownership is unresolved");
      await expect(runtime.launch({ ...request, attemptId: "duplicate" })).rejects.toThrow("Stop the worker process");
      await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(supervisor()));
      await fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...supervisor(), exitCode: 0 }));
      await fs.writeFile(path.join(workspace.worktreePath, "retained.txt"), "working files");
      await runtime.close(tab.id);
      expect((await runtime.recover(workspace.id)).tabIds).toEqual([]);
      expect(await fs.readFile(path.join(workspace.worktreePath, "retained.txt"), "utf8")).toBe("working files");
    }
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it.each(["before-write", "after-write"])("records no dispatch when execution persistence fails %s before returning the binding", async boundary => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const original = JsonStateFile.prototype.write;
    let failed = false;
    const write = vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function(this: JsonStateFile, value) {
      if (!failed && this.filePath.endsWith(`/tabs/${tab.id}.json`) && (value as { preparationExecutions?: unknown[] }).preparationExecutions?.length) {
        failed = true;
        if (boundary === "after-write") await original.call(this, value);
        throw Object.assign(new Error("Injected ownership write failure"), { code: "EIO" });
      }
      await original.call(this, value);
    });
    const spawn = vi.fn();
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      await options!.prepareLaunch!(tab.id);
      const execution = await options!.prepareExecution!(tab.id);
      spawn(execution);
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    try {
      await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("Injected ownership write failure");
      expect(spawn).not.toHaveBeenCalled();
      const record = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`), "utf8"));
      expect(record).toMatchObject({ closed: true, quiescent: true, preparationExecutions: [{ notDispatched: true }] });
      expect((await new ForgeRuntime(deps).recover(workspace.id)).tabIds).toEqual([]);
      await expect(fs.stat(record.preparationExecutions[0].directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { write.mockRestore(); }
  });

  it.each(["preparation", "launch acknowledgement"])("retains the exact %s execution when its original diagnostic cannot be persisted", async boundary => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const launchError = new Error("Original failure must stay separate from diagnostic persistence.");
    const diagnosticError = Object.assign(new Error("Diagnostic storage is unavailable."), { code: "EIO" });
    const recordFailure = vi.fn(async () => { throw diagnosticError; });
    const controller = new AbortController();
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      execution = await options!.prepareExecution!(tab.id);
      if (boundary === "preparation") throw launchError;
      controller.abort(launchError);
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    const request = { id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane", recordFailure };

    const error = await runtime.launch(request, controller.signal).catch(error => error);

    expect(error).toBeInstanceOf(PluginSessionOwnershipError);
    expect(error).toBeInstanceOf(ForgeDiagnosticPersistenceError);
    expect(error.launchError).toBe(launchError);
    expect(error.diagnosticError).toBe(diagnosticError);
    expect(recordFailure).toHaveBeenCalledExactlyOnceWith(launchError);
    expect(deps.sessions.executePluginAction).not.toHaveBeenCalled();
    expect(deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    const record = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`), "utf8"));
    expect(record).toMatchObject({ workerId: workspace.id, attemptId: "attempt-1", closed: false, quiescent: false, preparationExecutions: [execution] });
    expect(record.preparationExecutions[0].notDispatched).toBeUndefined();
    expect((await fs.stat(execution.directory)).isDirectory()).toBe(true);
    await expect(new ForgeRuntime(deps).close(tab.id)).rejects.toThrow("launch receipt is missing");
    await expect(new ForgeRuntime(deps).launch(request)).rejects.toThrow(/launch is unresolved|Stop the worker process/);
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it("persists consumer no-dispatch evidence for the exact handed-off execution and rejects retired callbacks", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    let recordNotDispatched!: NonNullable<import("@cloudx/plugin-api").PluginSessionLaunchOptions["recordExecutionNotDispatched"]>;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      execution = await options!.prepareExecution!(tab.id);
      recordNotDispatched = options!.recordExecutionNotDispatched!;
      await recordNotDispatched(tab.id, execution.executionId);
      expect(JSON.parse(await fs.readFile(tabFile, "utf8"))).toMatchObject({
        tabId: tab.id, workerId: workspace.id, attemptId: "attempt-1",
        preparationExecutions: [{ ...execution, notDispatched: true }],
      });
      throw new Error("Consumer prevented process dispatch.");
    });

    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("Consumer prevented process dispatch.");

    expect(JSON.parse(await fs.readFile(tabFile, "utf8"))).toMatchObject({ closed: true, quiescent: true });
    expect((await new ForgeRuntime(deps).recover(workspace.id)).tabIds).toEqual([]);
    await expect(recordNotDispatched(tab.id, execution.executionId)).rejects.toThrow("no longer accepts process dispatch evidence");
  });

  it.each(["worker", "attempt", "tab", "execution", "process receipts"])("rejects consumer no-dispatch evidence with a different %s", async mismatch => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      const execution = await options!.prepareExecution!(tab.id);
      if (mismatch === "worker" || mismatch === "attempt") {
        const record = JSON.parse(await fs.readFile(tabFile, "utf8"));
        record[mismatch === "worker" ? "workerId" : "attemptId"] = "another-owner";
        await fs.writeFile(tabFile, JSON.stringify(record));
      }
      if (mismatch === "process receipts") await fs.writeFile(path.join(execution.directory, "ready.json"), "{}");
      await expect(options!.recordExecutionNotDispatched!(mismatch === "tab" ? "another-tab" : tab.id, mismatch === "execution" ? randomUUID() : execution.executionId))
        .rejects.toThrow(mismatch === "process receipts" ? "Process receipts conflict" : /does not match/);
      throw new Error("The ownership mismatch must remain protected.");
    });

    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("preparation cleanup is incomplete");

    const record = JSON.parse(await fs.readFile(tabFile, "utf8"));
    expect(record.closed).toBe(false);
    expect(record.preparationExecutions[0].notDispatched).toBeUndefined();
    expect((await fs.stat(record.preparationExecutions[0].directory)).isDirectory()).toBe(true);
  });

  it("keeps handed-off execution ownership protected when consumer no-dispatch proof cannot be persisted", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const original = JsonStateFile.prototype.write;
    const failure = new Error("No-dispatch proof persistence failed.");
    const write = vi.spyOn(JsonStateFile.prototype, "write").mockImplementation(async function(this: JsonStateFile, value) {
      if ((value as { preparationExecutions?: { notDispatched?: true }[] }).preparationExecutions?.some(execution => execution.notDispatched)) throw failure;
      await original.call(this, value);
    });
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      const execution = await options!.prepareExecution!(tab.id);
      await expect(options!.recordExecutionNotDispatched!(tab.id, execution.executionId)).rejects.toBe(failure);
      throw new Error("Consumer could not record prevented dispatch.");
    });
    try {
      await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("preparation cleanup is incomplete");
      const record = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`), "utf8"));
      expect(record.closed).toBe(false);
      expect(record.preparationExecutions[0].notDispatched).toBeUndefined();
      await expect(new ForgeRuntime(deps).close(tab.id)).rejects.toThrow("launch receipt is missing");
    } finally { write.mockRestore(); }
  });

  it.each([{}, { attemptId: 7 }, { attemptId: "valid", tabId: "../outside" }])("rejects malformed no-dispatch launch proof %j", async launchPreparation => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const file = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    Object.assign(record, { launchPending: true, launchPreparation });
    await fs.writeFile(file, JSON.stringify(record));
    await expect(new ForgeRuntime(deps).recover(workspace.id)).rejects.toThrow("ownership record is missing or invalid");
    expect(JSON.parse(await fs.readFile(file, "utf8")).launchPending).toBe(true);
  });

  it("serializes Resume and cancellation with delayed launch results and rejects retired callbacks", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    let release!: () => void;
    let claimed!: () => void;
    const entered = new Promise<void>(resolve => { claimed = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let callbacks!: NonNullable<Parameters<ForgeRuntimeDependencies["workspaceCommands"]["createTab"]>[1]>;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      callbacks = options!;
      await options!.prepareLaunch!(tab.id);
      claimed();
      await gate;
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    const controller = new AbortController();
    const launching = runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" }, controller.signal).catch(error => error);
    await entered;
    const recovering = new ForgeRuntime(deps).recover(workspace.id);
    const closing = new ForgeRuntime(deps).close(tab.id);
    controller.abort(new Error("Cancelled during preparation"));
    release();
    expect((await launching).message).toBe("Cancelled during preparation");
    expect((await recovering).tabIds).toEqual([]);
    await closing;
    await expect(callbacks.prepareExecution!(tab.id)).rejects.toThrow();
    await expect(callbacks.prepareTerminalExecution!(tab.id)).rejects.toThrow();
    const record = JSON.parse(await fs.readFile(path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`), "utf8"));
    expect(record).toMatchObject({ closed: true, quiescent: true, preparationExecutions: [] });
    expect(record.execution).toBeUndefined();
  });

  it.each(["pause", "finish"] as const)("serializes %s with retirement across runtime instances", async action => {
    const f = await nativeWorker();
    await f.receipt(f.completion);
    let stopped!: () => void;
    let release!: () => void;
    const entered = new Promise<void>(resolve => { stopped = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.deps.sessions.executePluginAction).mockImplementation(async () => { stopped(); await gate; return {}; });
    const closing = runtime.close(f.tab.id);
    await entered;
    const other = new ForgeRuntime(f.deps);
    const delayed = (action === "pause" ? other.pause(f.tab.id) : other.finish(f.tab.id, f.completion)).catch(error => error);
    release();
    await closing;
    expect(await delayed).toBeInstanceOf(Error);
    const record = JSON.parse(await fs.readFile(path.join(f.deps.dataDir, "forge-workers", "tabs", `${f.tab.id}.json`), "utf8"));
    expect(record).toMatchObject({ closed: true, quiescent: true });
    expect(f.deps.sessions.executePluginAction).toHaveBeenCalledOnce();
  });

  it("does not release another worker attempt from matching process receipts", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      execution = await options!.prepareExecution!(tab.id);
      throw new Error("Uncertain dispatch");
    });
    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("preparation cleanup is incomplete");
    const file = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    record.attemptId = "another-attempt";
    await fs.writeFile(file, JSON.stringify(record));
    await expect(new ForgeRuntime(deps).close(tab.id)).rejects.toThrow(/exact tab and attempt owner|record is invalid/);
    expect((await fs.stat(execution.directory)).isDirectory()).toBe(true);
  });

  it("persists execution ownership before spawn and refuses a second agent until retirement", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      const execution = await options!.prepareTerminalExecution!(tab.id);
      expect(JSON.parse(await fs.readFile(tabFile, "utf8"))).toMatchObject({ tabId: tab.id, workerId: workspace.id, execution });
      throw new Error("Server died before the process was spawned");
    });
    const request = { id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" };
    await expect(runtime.launch(request)).rejects.toThrow("preparation cleanup is incomplete");
    runtime = new ForgeRuntime(deps);
    expect((await runtime.recover(workspace.id)).tabIds).toEqual([tab.id]);
    await expect(runtime.close(tab.id)).rejects.toThrow("launch receipt is missing");
    await expect(runtime.launch(request)).rejects.toThrow("Stop the worker process");
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    const owned = JSON.parse(await fs.readFile(tabFile, "utf8"));
    owned.execution.bootId = randomUUID(); // Model a confirmed new host boot.
    await fs.writeFile(tabFile, JSON.stringify(owned));
    await fs.writeFile(path.join(workspace.worktreePath, "unfinished.txt"), "Keep untracked work");
    runtime = new ForgeRuntime(deps);
    await runtime.close(tab.id);
    await runtime.close(tab.id);
    expect((await runtime.recover(workspace.id)).tabIds).toEqual([]);
    expect(await fs.readFile(path.join(workspace.worktreePath, "unfinished.txt"), "utf8")).toBe("Keep untracked work");
  });

  it("recovers a crash before the first tab record only after a confirmed host reboot", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    vi.mocked(deps.workspaceCommands.createTab).mockRejectedValue(new Error("Server died before preparing a tab"));
    await expect(runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", ...codingModel, attemptId: "attempt-1", prompt: "Resolve", windowId: "window", paneId: "pane" })).rejects.toThrow("Server died");
    const legacyFile = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const legacy = JSON.parse(await fs.readFile(legacyFile, "utf8"));
    legacy.launchPending = true;
    delete legacy.launchPreparation;
    await fs.writeFile(legacyFile, JSON.stringify(legacy));
    await expect(new ForgeRuntime(deps).recover(workspace.id)).rejects.toThrow("Reboot the host");
    const file = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const owned = JSON.parse(await fs.readFile(file, "utf8"));
    expect(owned.launchBootId).toMatch(/^[a-f0-9-]{36}$/);
    owned.launchBootId = randomUUID();
    await fs.writeFile(file, JSON.stringify(owned));
    expect(await new ForgeRuntime(deps).recover(workspace.id)).toEqual({ workspace, tabIds: [], executionEnded: true });
    expect(await new ForgeRuntime(deps).recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    expect(deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it("records missing execution evidence once and retires the old tab after a later host reboot", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const tab = workerTab(workspace);
    const file = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ workerId: workspace.id, tabId: tab.id, closed: false, quiescent: false }));
    for (let attempt = 0; attempt < 3; attempt++)
      await expect(new ForgeRuntime(deps).close(tab.id)).rejects.toThrow("Reboot the host");
    const owned = JSON.parse(await fs.readFile(file, "utf8"));
    expect(owned.observedBootId).toMatch(/^[a-f0-9-]{36}$/);
    owned.observedBootId = randomUUID();
    await fs.writeFile(file, JSON.stringify(owned));
    await new ForgeRuntime(deps).close(tab.id);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ closed: true, quiescent: true });
    expect(await new ForgeRuntime(deps).recover(workspace.id)).toEqual({ workspace, tabIds: [] });
    expect(deps.workspaceCommands.createTab).not.toHaveBeenCalled();
  });

  it("prevents duplicate workers when launch was interrupted before tab ownership became durable", async () => {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    vi.mocked(deps.workspaceCommands.createTab).mockRejectedValue(
      new Error("Interrupted during launch"),
    );
    await expect(
      runtime.launch({
        id: workspace.id,
        worktreePath: workspace.worktreePath,
        templateId: "worker", ...codingModel, attemptId: "attempt-1",
        prompt: "Review context",
        windowId: "window",
        paneId: "pane",
      }),
    ).rejects.toThrow("Interrupted during launch");
    const legacyFile = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const legacy = JSON.parse(await fs.readFile(legacyFile, "utf8"));
    legacy.launchPending = true;
    delete legacy.launchPreparation;
    await fs.writeFile(legacyFile, JSON.stringify(legacy));
    runtime = new ForgeRuntime(deps);
    await expect(runtime.recover(workspace.id)).rejects.toThrow(
      "before its process ownership was recorded",
    );
    await expect(
      runtime.cleanup({ ...workspace, expectedHeadSha: headSha }),
    ).rejects.toThrow("launch is unresolved");
    expect((await fs.stat(workspace.worktreePath)).isDirectory()).toBe(true);
  });
});


describe("ForgeRuntime hardware ownership", () => {
  async function hardwareWorker(providerId: AgentOwner["providerId"] = "codex") {
    const deps = dependencies();
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("hardware-worker");
    const tab = workerTab(workspace);
    const attemptId = "hardware-attempt-1";
    const ownerAtLaunch: AgentOwner = { kind: "agent", tabId: tab.id, providerId, executionId: randomUUID(), ownerPluginId: "forge", logicalRunId: workspace.id, workerId: workspace.id, attemptId };
    let currentOwner = ownerAtLaunch;
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tab.id}.json`);
    const readTab = async () => JSON.parse(await fs.readFile(tabFile, "utf8"));
    const ended = vi.fn(async (owner: AgentOwner) => {
      expect((await readTab()).quiescent).toBe(true);
      expect(owner).toEqual(ownerAtLaunch);
    });
    deps.hardware = { owner: vi.fn(async () => currentOwner), ended };
    vi.mocked(deps.sessions.getTab).mockReturnValue(tab);
    vi.mocked(deps.sessions.listTabs).mockReturnValue([tab]);
    vi.mocked(deps.sessions.discardPreparedTab).mockImplementation(async () => { vi.mocked(deps.sessions.listTabs).mockReturnValue([]); });
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (_request, options) => {
      execution = await options!.prepareTerminalExecution!(tab.id);
      expect((await readTab()).hardwareOwner).toEqual(ownerAtLaunch);
      expect(ended).not.toHaveBeenCalled();
      return { tab } as Awaited<ReturnType<typeof deps.workspaceCommands.createTab>>;
    });
    await runtime.launch({ id: workspace.id, worktreePath: workspace.worktreePath, templateId: "worker", model: providerId === "claude" ? "claude-opus-5-5" : codingModel.model,
      reasoningEffort: codingModel.reasoningEffort, attemptId, prompt: "Validate reserved hardware.", windowId: "window", paneId: "pane" });
    const tracking = vi.mocked(deps.workspaceCommands.createTab).mock.calls[0]![1]!.agentTurn!;
    const completion: ForgeTurnCompletion = { workerId: workspace.id, attemptId, threadId: randomUUID(), turnId: randomUUID(), status: "completed" };
    await fs.writeFile(tracking.receiptPath, JSON.stringify(completion));
    const processStat = await fs.readFile(`/proc/${process.pid}/stat`, "utf8");
    const supervisor = { executionId: execution.executionId, bootId: execution.bootId, pidNamespace: execution.pidNamespace, owner: execution.owner,
      pid: process.pid, started: processStat.slice(processStat.lastIndexOf(")") + 2).split(" ")[19] };
    await fs.writeFile(path.join(execution.directory, "ready.json"), JSON.stringify(supervisor));
    const confirmQuiescence = () => fs.writeFile(path.join(execution.directory, "complete.json"), JSON.stringify({ ...supervisor, exitCode: 0 }));
    return { deps, workspace, tab, ownerAtLaunch, ended, completion, readTab, confirmQuiescence,
      replaceOwner: () => { currentOwner = { ...ownerAtLaunch, providerId: "claude", executionId: randomUUID(), attemptId: "replacement-attempt" }; return currentOwner; } };
  }

  it.each(["codex", "claude"] as const)("persists the exact %s Hardware owner before worker execution can start", async providerId => {
    const f = await hardwareWorker(providerId);
    expect(await f.readTab()).toMatchObject({ tabId: f.tab.id, workerId: f.workspace.id, attemptId: f.ownerAtLaunch.attemptId, hardwareOwner: f.ownerAtLaunch, quiescent: false });
    expect(f.deps.hardware!.owner).toHaveBeenCalledWith(f.tab.id);
    expect(f.ended).not.toHaveBeenCalled();
  });

  it.each(["pause", "finish", "close"] as const)("reports the original Hardware owner only after %s confirms quiescence", async action => {
    const f = await hardwareWorker();
    let stopping!: () => void, stopped!: () => void;
    const began = new Promise<void>(resolve => { stopping = resolve; });
    const confirmation = new Promise<void>(resolve => { stopped = resolve; });
    vi.mocked(f.deps.sessions.executePluginAction).mockImplementation(async () => { stopping(); await confirmation; return {}; });
    const pending = action === "finish" ? runtime.finish(f.tab.id, f.completion) : runtime[action](f.tab.id);
    await began;
    expect(f.ended).not.toHaveBeenCalled();
    expect((await f.readTab()).quiescent).toBe(false);
    await f.confirmQuiescence();
    stopped();
    await pending;
    expect(f.ended).toHaveBeenCalledExactlyOnceWith(f.ownerAtLaunch);
    expect((await f.readTab()).quiescent).toBe(true);
  });

  it.each(["pause", "finish", "close"] as const)("retains Hardware ownership when %s cannot terminate the worker", async action => {
    const f = await hardwareWorker();
    vi.mocked(f.deps.sessions.executePluginAction).mockRejectedValue(new Error("Original worker descendants are still running."));
    await expect(action === "finish" ? runtime.finish(f.tab.id, f.completion) : runtime[action](f.tab.id)).rejects.toThrow("descendants are still running");
    expect(f.ended).not.toHaveBeenCalled();
    expect((await f.readTab()).quiescent).toBe(false);
    expect(f.deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  it.each(["finish", "close"] as const)("does not notify Hardware when %s lacks matching supervisor completion evidence", async action => {
    const f = await hardwareWorker();
    if (action === "close") vi.mocked(f.deps.sessions.listTabs).mockReturnValue([]);
    runtime = new ForgeRuntime(f.deps);
    await expect(action === "finish" ? runtime.finish(f.tab.id, f.completion) : runtime.close(f.tab.id)).rejects.toThrow("descendants stopped");
    expect(f.ended).not.toHaveBeenCalled();
    expect((await f.readTab()).quiescent).toBe(false);
    expect(f.deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  it.each(["pause", "finish", "close"] as const)("uses the durable original Hardware execution after restart and replacement during %s", async action => {
    const f = await hardwareWorker();
    const replacement = f.replaceOwner();
    const captures = vi.mocked(f.deps.hardware!.owner).mock.calls.length;
    await f.confirmQuiescence();
    runtime = new ForgeRuntime(f.deps);
    if (action === "finish") await runtime.finish(f.tab.id, f.completion);
    else await runtime[action](f.tab.id);
    expect(f.ended).toHaveBeenCalledExactlyOnceWith(f.ownerAtLaunch);
    expect(f.ended).not.toHaveBeenCalledWith(replacement);
    expect(f.deps.hardware!.owner).toHaveBeenCalledTimes(captures);
    expect((await f.readTab()).hardwareOwner).toEqual(f.ownerAtLaunch);
    expect((await f.readTab()).quiescent).toBe(true);
    await expect(new ForgeRuntime(f.deps).hardwareOwnerState(f.ownerAtLaunch)).resolves.toBe("confirmed_ended");
  });

  it("recovers exact Hardware quiescence after interruption between its durable checkpoint and notification", async () => {
    const f = await hardwareWorker();
    f.ended.mockRejectedValue(new Error("Hardware notification was interrupted after the saved checkpoint."));
    await f.confirmQuiescence();
    await expect(runtime.pause(f.tab.id)).rejects.toThrow("notification was interrupted");
    expect((await f.readTab()).quiescent).toBe(true);
    f.replaceOwner();
    runtime = new ForgeRuntime(f.deps);
    await expect(runtime.hardwareOwnerState(f.ownerAtLaunch)).resolves.toBe("confirmed_ended");
    expect(f.ended).toHaveBeenCalledOnce();
  });

  it("cannot infer Hardware termination from missing or unquiescent worker evidence", async () => {
    const f = await hardwareWorker();
    runtime = new ForgeRuntime(f.deps);
    await expect(runtime.hardwareOwnerState(f.ownerAtLaunch)).resolves.toBe("unknown");
    await expect(runtime.hardwareOwnerState({ ...f.ownerAtLaunch, tabId: "missing-owned-tab" })).resolves.toBe("unknown");
    expect(f.ended).not.toHaveBeenCalled();
  });

  it("does not reuse a durable Hardware termination checkpoint for another execution or worker attempt", async () => {
    const f = await hardwareWorker();
    await f.confirmQuiescence();
    await runtime.pause(f.tab.id);
    runtime = new ForgeRuntime(f.deps);
    const mismatches: Partial<AgentOwner>[] = [
      { executionId: randomUUID() }, { attemptId: "replacement-attempt" }, { providerId: "claude" },
      { workerId: "replacement-worker" }, { logicalRunId: "replacement-run" }, { ownerPluginId: "replacement-plugin" }, { tabId: "replacement-tab" }
    ];
    for (const mismatch of mismatches) expect(await runtime.hardwareOwnerState({ ...f.ownerAtLaunch, ...mismatch }), JSON.stringify(mismatch)).toBe("unknown");
    await expect(runtime.hardwareOwnerState(f.ownerAtLaunch)).resolves.toBe("confirmed_ended");
    expect(f.ended).toHaveBeenCalledExactlyOnceWith(f.ownerAtLaunch);
  });
});

describe("Legacy filesystem ownership reconciliation", () => {
  beforeEach(() => {
    // Exercise persisted ext4 evidence independently of the runner's mount type.
    vi.spyOn(filesystemEvidence, "filesystemIdentity").mockResolvedValue({ filesystemType: "ef53", filesystemId: "f00d1234" });
  });
  afterEach(() => vi.restoreAllMocks());
  async function blockedReviewer({ legacy = true, sourceHome = path.join(root, "shared-codex"), previousDevices = new Map<string, string>() } = {}) {
    const deps = dependencies();
    deps.reviewConversations = { prepare: vi.fn(async (launch, options) => {
      const binding = options.binding ?? conversationBinding(launch.tabId, sourceHome);
      await options.save(binding);
      return binding.threadId!;
    }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare("review-legacy", true);
    const tabs = installReviewTabs(deps, workspace, sourceHome);
    const createTab = vi.mocked(deps.workspaceCommands.createTab).getMockImplementation()!;
    let execution!: import("@cloudx/plugin-api").TerminalExecutionBinding;
    vi.mocked(deps.workspaceCommands.createTab).mockImplementation(async (request, options) => {
      const result = await createTab(request, options);
      execution = await options!.prepareTerminalExecution!(result.tab.id);
      return result;
    });
    const tabId = await runtime.launch(tabs.request);
    const workspaceFile = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const tabFile = path.join(deps.dataDir, "forge-workers", "tabs", `${tabId}.json`);
    const sourceFile = path.join(tabs.launchPath(), ".cloudx-source.json");
    const checkoutDevice = (await fs.stat(workspace.worktreePath, { bigint: true })).dev;
    const sourceDevice = (await fs.stat(sourceHome, { bigint: true })).dev;
    const oldDevice = ((checkoutDevice > sourceDevice ? checkoutDevice : sourceDevice) + 1n).toString();
    const rewriteIdentity = async (value: unknown): Promise<void> => {
      if (!value || typeof value !== "object") return;
      const record = value as Record<string, unknown>;
      if (typeof record.dev === "string" && typeof record.ino === "string") {
        if (legacy) delete record.durable;
        else record.durable = (await readDirectoryIdentity(String(record.path ?? record.home))).durable;
        record.dev = previousDevices.get(record.dev) ?? oldDevice;
      }
      await Promise.all(Object.values(record).map(rewriteIdentity));
    };
    for (const file of [workspaceFile, tabFile, sourceFile]) {
      const record = JSON.parse(await fs.readFile(file, "utf8"));
      await rewriteIdentity(record);
      if (file === tabFile) record.execution.bootId = randomUUID();
      await fs.writeFile(file, JSON.stringify(record));
    }
    vi.mocked(deps.sessions.listTabs).mockReturnValue([]);
    vi.mocked(deps.sessions.getTab).mockReturnValue(undefined as never);
    runtime = new ForgeRuntime(deps);
    return { deps, workspace, tabs, tabId, execution, workspaceFile, tabFile, sourceFile, oldDevice, authorize: vi.mocked(deps.workspaceCommands.createTab).mock.calls[0]![1]!.authorizeProjectTrust! };
  }

  function confirmations(preview: import("@cloudx/shared").DirectoryOwnershipPreview) {
    return { fingerprint: preview.fingerprint, attestations: preview.directories.map(({ device, filesystemId, filesystemType }) => ({ device, filesystemId, filesystemType })) };
  }

  it.each(["during final binding read", "while staging binding"])("rejects a replaced launch directory %s and preserves both source bindings", async stage => {
    const f = await blockedReviewer();
    const view = f.tabs.launchPath();
    const retained = `${view}-retained`;
    const binding = await fs.readFile(f.sourceFile, "utf8");
    const entries = await fs.readdir(view);
    const preview = await runtime.previewOwnership(f.workspace.id);
    let replaced = false;
    const replaceView = async () => {
      expect(replaced).toBe(false);
      await fs.rename(view, retained);
      await fs.mkdir(view);
      await fs.writeFile(f.sourceFile, binding);
      replaced = true;
    };
    const isBindingStaging = (file: unknown) => path.basename(String(file)).startsWith(".cloudx-source.json.") && String(file).endsWith(".tmp");
    const open = fs.open;
    let bindingReads = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (stage === "during final binding read" && path.basename(String(args[0])) === ".cloudx-source.json" && ++bindingReads === 2)
        await replaceView();
      const handle = await open(...args);
      if (stage === "while staging binding" && isBindingStaging(args[0])) {
        const writeFile = handle.writeFile.bind(handle);
        handle.writeFile = async (...writeArgs) => {
          await writeFile(...writeArgs);
          await replaceView();
        };
      }
      return handle;
    });
    const writeFile = fs.writeFile;
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      await writeFile(...args);
      if (stage === "while staging binding" && isBindingStaging(args[0])) await replaceView();
    });

    await expect(runtime.reconcileOwnership(f.workspace.id, confirmations(preview))).rejects.toThrow(/Codex launch ownership changed/);

    expect(replaced).toBe(true);
    expect(await fs.readFile(f.sourceFile, "utf8")).toBe(binding);
    expect(await fs.readFile(path.join(retained, ".cloudx-source.json"), "utf8")).toBe(binding);
    expect(await fs.readdir(view)).toEqual([".cloudx-source.json"]);
    expect(await fs.readdir(retained)).toEqual(entries);
    for (const name of ["sessions", "archived_sessions"])
      expect(await fs.realpath(path.join(retained, name))).toBe(path.join(conversationBinding().source.home, name));
    expect(f.deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    expect(f.deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  async function renderOwnershipRecovery(workspaceId: string) {
    const { JSDOM } = await vi.importActual<{ JSDOM: new (html: string, options: { url: string }) => { window: Window } }>("jsdom");
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { DirectoryOwnershipRecovery } = await vi.importActual<{ DirectoryOwnershipRecovery: ComponentType<{
      availability(): Promise<import("@cloudx/shared").DirectoryOwnershipAvailability>;
      preview(): Promise<DirectoryOwnershipPreview>;
      reconcile(input: DirectoryOwnershipReconciliation): Promise<void>;
    }> }>("../../../web/src/ui/DirectoryOwnershipRecovery.js");
    const container = document.createElement("div");
    document.body.append(container);
    const rendered = createRoot(container);
    const preview = vi.fn(() => runtime.previewOwnership(workspaceId));
    const reconcile = vi.fn((input: DirectoryOwnershipReconciliation) => runtime.reconcileOwnership(workspaceId, input));
    const availability = vi.fn(async (): Promise<import("@cloudx/shared").DirectoryOwnershipAvailability> => (await runtime.previewOwnership(workspaceId)).directories.length ? { status: "available", reason: "Device changed." } : { status: "not_needed" });
    await act(async () => rendered.render(createElement(DirectoryOwnershipRecovery, { availability, preview, reconcile })));
    await act(async () => { await availability.mock.results[0]!.value; });
    const click = async (label: string) => {
      await act(async () => {
        const button = Array.from(container.querySelectorAll("button")).find(candidate => candidate.textContent === label)!;
        expect(button.disabled).toBe(false);
        button.click();
        if (label === "Inspect directory ownership") await preview.mock.results.at(-1)!.value;
        if (label === "Reconcile verified ownership") {
          await reconcile.mock.results.at(-1)!.value.catch(() => undefined);
          await availability.mock.results.at(-1)!.value;
        }
      });
    };
    return {
      container, preview, reconcile, click,
      async confirmMappings() {
        await act(async () => {
          for (const checkbox of container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) checkbox.click();
        });
      },
      async close() {
        await act(async () => rendered.unmount());
        dom.window.close();
        vi.unstubAllGlobals();
      },
    };
  }

  it.each(["tab", "source"])("completes UI recovery after the %s metadata write fails with swapped device numbers", async interruptedRecord => {
    const sourceHome = await fs.mkdtemp("/dev/shm/cloudx-forge-source-");
    let ui: Awaited<ReturnType<typeof renderOwnershipRecovery>> | undefined;
    try {
      const checkoutDevice = (await fs.stat(root)).dev.toString();
      const sourceDevice = (await fs.stat(sourceHome)).dev.toString();
      expect(checkoutDevice).not.toBe(sourceDevice);
      vi.mocked(filesystemEvidence.filesystemIdentity).mockImplementation(async fd => ({
        filesystemType: "ef53", filesystemId: (await fs.realpath(`/proc/self/fd/${fd}`)).startsWith(sourceHome) ? "bbbb" : "aaaa",
      }));
      const f = await blockedReviewer({ sourceHome, previousDevices: new Map([[checkoutDevice, sourceDevice], [sourceDevice, checkoutDevice]]) });
      const files = [f.workspaceFile, f.tabFile, f.sourceFile];
      const before = await Promise.all(files.map(async file => JSON.parse(await fs.readFile(file, "utf8"))));
      await fs.writeFile(path.join(f.workspace.worktreePath, "README.md"), "Dirty reviewer notes\n");
      await fs.writeFile(path.join(f.workspace.worktreePath, "unfinished.txt"), "Untracked investigation");
      const gitStatus = await git(f.workspace.worktreePath, "status", "--porcelain");
      const reports = new ForgeWorkerReports(f.deps.dataDir);
      const { reportPath } = await reports.prepare(randomUUID(), { issue: "Retain original worker context" });
      const report = JSON.stringify({ kind: "review", body: "Retain report", threadId: before[0].reviewConversation.threadId });
      await fs.writeFile(reportPath, report);
      const publicationPath = path.join(f.deps.dataDir, "preserved-publication.json");
      const publication = JSON.stringify({ headSha, replyingToDiscussionId: "uncertain-reply" });
      await fs.writeFile(publicationPath, publication);
      const rename = fs.rename;
      const failure = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (interruptedRecord === "tab" ? String(to) === f.tabFile : path.basename(String(to)) === ".cloudx-source.json")
          throw new Error("Injected metadata write failure");
        await rename(from, to);
      });
      ui = await renderOwnershipRecovery(f.workspace.id);
      await ui.click("Inspect directory ownership");
      await ui.confirmMappings();
      await ui.click("Reconcile verified ownership");
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toBe("Injected metadata write failure");
      const partial = await Promise.all(files.map(async file => JSON.parse(await fs.readFile(file, "utf8"))));
      expect(partial[0].worktree.dev).toBe(checkoutDevice);
      expect(partial[0].reviewConversation.source.dev).toBe(sourceDevice);
      expect(partial[interruptedRecord === "tab" ? 1 : 2]).toEqual(before[interruptedRecord === "tab" ? 1 : 2]);
      failure.mockRestore();
      runtime = new ForgeRuntime(f.deps);

      await ui.click("Inspect directory ownership");
      await ui.confirmMappings();
      await ui.click("Reconcile verified ownership");

      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(ui.container.textContent).toContain("Directory ownership reconciled. Resume when ready.");
      expect(ui.reconcile).toHaveBeenCalledTimes(2);
      expect(ui.reconcile.mock.calls[1]![0].fingerprint).not.toBe(ui.reconcile.mock.calls[0]![0].fingerprint);
      const mappings = ui.reconcile.mock.calls[1]![0].attestations;
      expect(mappings).toContainEqual({ device: checkoutDevice, filesystemId: "bbbb", filesystemType: "ef53" });
      expect(mappings).toHaveLength(interruptedRecord === "tab" ? 2 : 1);
      if (interruptedRecord === "tab") expect(mappings).toContainEqual({ device: sourceDevice, filesystemId: "aaaa", filesystemType: "ef53" });
      await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace, tabIds: [f.tabId] });
      expect(await runtime.previewOwnership(f.workspace.id)).toMatchObject({ directories: [] });
      expect(JSON.parse(await fs.readFile(f.workspaceFile, "utf8")).reviewConversation.threadId).toBe(before[0].reviewConversation.threadId);
      expect(await git(f.workspace.worktreePath, "status", "--porcelain")).toBe(gitStatus);
      expect(await fs.readFile(reportPath, "utf8")).toBe(report);
      expect(await fs.readFile(publicationPath, "utf8")).toBe(publication);
      expect(f.deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
      expect(f.deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
    } finally {
      await ui?.close();
      await fs.rm(sourceHome, { recursive: true, force: true });
    }
  });

  it("automatically accepts renumbering across all durable nested identities and retires the stopped execution with its reviewer thread intact", async () => {
    const f = await blockedReviewer({ legacy: false });
    const recorded = JSON.parse(await fs.readFile(f.workspaceFile, "utf8")).reviewConversation;
    await expect(f.authorize()).resolves.toBe(f.workspace.worktreePath);
    await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace, tabIds: [f.tabId] });
    await runtime.close(f.tabId);
    await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace, tabIds: [] });
    expect(JSON.parse(await fs.readFile(f.workspaceFile, "utf8")).reviewConversation).toEqual(recorded);
    expect((await fs.stat(recorded.originView.path)).isDirectory()).toBe(true);
    expect((await fs.stat(recorded.source.home)).isDirectory()).toBe(true);
    expect(await git(f.workspace.worktreePath, "rev-parse", "HEAD")).toBe(headSha);
    expect(f.deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
  });

  it("repairs every nested legacy identity after reboot while preserving checkout work, report, publication, and native review thread", async () => {
    const f = await blockedReviewer();
    await fs.writeFile(path.join(f.workspace.worktreePath, "README.md"), "Dirty reviewer notes\n");
    await fs.writeFile(path.join(f.workspace.worktreePath, "unfinished.txt"), "Untracked investigation");
    const reports = new ForgeWorkerReports(f.deps.dataDir);
    const { reportPath: report } = await reports.prepare(randomUUID(), { issue: "Retain original worker context" });
    const publication = path.join(f.deps.dataDir, "preserved-publication.json");
    await fs.writeFile(report, JSON.stringify({ kind: "review", body: "Retain report", threadId: conversationBinding().threadId }));
    await fs.writeFile(publication, JSON.stringify({ headSha, replyingToDiscussionId: "uncertain-reply" }));
    const unchanged = await Promise.all([report, publication].map(file => fs.readFile(file, "utf8")));
    const gitStatus = await git(f.workspace.worktreePath, "status", "--porcelain");
    await expect(f.authorize()).rejects.toThrow(/device changed/);
    const preview = await runtime.previewOwnership(f.workspace.id);
    const paths = preview.directories.map(directory => directory.path);
    expect(paths).toEqual(expect.arrayContaining([
      f.workspace.worktreePath, path.join(f.workspace.worktreePath, ".git"),
      path.dirname(f.tabs.lastTab().contextPath!), f.tabs.launchPath(), f.execution.directory,
      conversationBinding().source.home,
    ]));
    const before = await Promise.all([f.workspaceFile, f.tabFile, f.sourceFile].map(file => fs.readFile(file, "utf8")));
    await expect(runtime.reconcileOwnership(f.workspace.id, { fingerprint: preview.fingerprint, attestations: [] })).rejects.toThrow("Confirm that saved device");
    expect(await Promise.all([f.workspaceFile, f.tabFile, f.sourceFile].map(file => fs.readFile(file, "utf8")))).toEqual(before);
    await runtime.reconcileOwnership(f.workspace.id, confirmations(preview));
    expect(await Promise.all([report, publication].map(file => fs.readFile(file, "utf8")))).toEqual(unchanged);
    expect(await git(f.workspace.worktreePath, "status", "--porcelain")).toBe(gitStatus);
    expect(await fs.readFile(path.join(f.workspace.worktreePath, "unfinished.txt"), "utf8")).toBe("Untracked investigation");
    const owned = JSON.parse(await fs.readFile(f.workspaceFile, "utf8"));
    expect(owned.reviewConversation.threadId).toBe(conversationBinding().threadId);
    for (const identity of [owned.repository, owned.worktree, owned.gitDirectory, owned.reviewConversation.source, owned.reviewConversation.sqliteHome, owned.reviewConversation.originView]) {
      expect(identity.dev).not.toBe(f.oldDevice);
      expect(identity.durable.filesystemId).toBeTruthy();
    }
    const tab = JSON.parse(await fs.readFile(f.tabFile, "utf8"));
    for (const identity of [tab.context, tab.launch, tab.execution.receiptDirectory]) {
      expect(identity.dev).not.toBe(f.oldDevice);
      expect(identity.durable.filesystemId).toBeTruthy();
    }
    expect(JSON.parse(await fs.readFile(f.sourceFile, "utf8")).durable.filesystemId).toBeTruthy();
    await expect(f.authorize()).resolves.toBe(f.workspace.worktreePath);
    await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace, tabIds: [f.tabId] });
    await expect(runtime.reconcileOwnership(f.workspace.id, confirmations(preview))).rejects.toThrow(/changed after inspection/);
    expect(f.deps.workspaceCommands.createTab).toHaveBeenCalledOnce();
    expect(f.deps.sessions.discardPreparedTab).not.toHaveBeenCalled();
  });

  it("reconciles a retained source after cleanup already removed its disposable context", async () => {
    const f = await blockedReviewer();
    const tab = JSON.parse(await fs.readFile(f.tabFile, "utf8"));
    tab.context = await readDirectoryIdentity(tab.context.path);
    tab.launch = await readDirectoryIdentity(tab.launch.path);
    await fs.writeFile(f.tabFile, JSON.stringify(tab));
    const owned = JSON.parse(await fs.readFile(f.workspaceFile, "utf8"));
    owned.reviewConversation.originView = await readDirectoryIdentity(owned.reviewConversation.originView.path);
    owned.reviewConversation.sqliteHome = await readDirectoryIdentity(owned.reviewConversation.sqliteHome.path);
    const sourceIdentity = await readDirectoryIdentity(owned.reviewConversation.source.home);
    Object.assign(owned.reviewConversation.source, { dev: sourceIdentity.dev, ino: sourceIdentity.ino, durable: sourceIdentity.durable });
    await fs.writeFile(f.workspaceFile, JSON.stringify(owned));
    await fs.writeFile(path.join(f.workspace.worktreePath, "unfinished.txt"), "Retain investigation");

    await expect(runtime.close(f.tabId)).rejects.toThrow("Codex source binding is stale");
    await expect(fs.lstat(tab.context.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(f.tabFile, "utf8"))).toMatchObject({ closed: false, quiescent: true });
    const preview = await runtime.previewOwnership(f.workspace.id);
    expect(preview.directories.some(directory => directory.path === tab.context.path)).toBe(false);
    await runtime.reconcileOwnership(f.workspace.id, confirmations(preview));
    await runtime.close(f.tabId);
    expect(JSON.parse(await fs.readFile(f.tabFile, "utf8"))).toMatchObject({ closed: true });
    expect(JSON.parse(await fs.readFile(f.workspaceFile, "utf8")).reviewConversation.threadId).toBe(owned.reviewConversation.threadId);
    expect(await fs.readFile(path.join(f.workspace.worktreePath, "unfinished.txt"), "utf8")).toBe("Retain investigation");
    expect((await fs.stat(owned.reviewConversation.originView.path)).isDirectory()).toBe(true);
  });

  it("accepts an already removed execution directory only after execution quiescence is proven", async () => {
    const f = await blockedReviewer();
    await fs.rm(f.execution.directory, { recursive: true });
    const preview = await runtime.previewOwnership(f.workspace.id);
    expect(preview.directories.some(directory => directory.path === f.execution.directory)).toBe(false);
    const tab = JSON.parse(await fs.readFile(f.tabFile, "utf8"));
    const oldBoot = tab.execution.bootId;
    tab.execution.bootId = f.execution.bootId;
    await fs.writeFile(f.tabFile, JSON.stringify(tab));
    await expect(runtime.previewOwnership(f.workspace.id)).rejects.toThrow("launch receipt is missing");
    tab.execution.bootId = oldBoot;
    await fs.writeFile(f.tabFile, JSON.stringify(tab));
    await runtime.reconcileOwnership(f.workspace.id, confirmations(preview));
    await runtime.close(f.tabId);
    expect(JSON.parse(await fs.readFile(f.tabFile, "utf8"))).toMatchObject({ closed: true });
  });

  it("rejects a removed disposable context that reappears after inspection", async () => {
    const f = await blockedReviewer();
    const context = path.dirname(f.tabs.lastTab().contextPath!);
    await fs.rm(context, { recursive: true });
    const preview = await runtime.previewOwnership(f.workspace.id);
    await fs.mkdir(context);
    const before = await fs.readFile(f.workspaceFile, "utf8");
    await expect(runtime.reconcileOwnership(f.workspace.id, confirmations(preview))).rejects.toThrow(/changed|reappeared/);
    expect(await fs.readFile(f.workspaceFile, "utf8")).toBe(before);
    expect((await fs.stat(context)).isDirectory()).toBe(true);
  });

  it.each(["origin", "source", "checkout"])("keeps a missing required reviewer %s blocked", async kind => {
    const f = await blockedReviewer();
    const required = kind === "origin" ? f.tabs.launchPath() : kind === "source" ? conversationBinding().source.home : f.workspace.worktreePath;
    await fs.rename(required, `${required}-missing`);
    const before = await fs.readFile(f.workspaceFile, "utf8");
    await expect(runtime.previewOwnership(f.workspace.id)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(f.workspaceFile, "utf8")).toBe(before);
  });

  it("rejects a stale inspected manifest and preserves all metadata", async () => {
    const f = await blockedReviewer();
    const preview = await runtime.previewOwnership(f.workspace.id);
    const tab = JSON.parse(await fs.readFile(f.tabFile, "utf8"));
    tab.quiescent = true;
    await fs.writeFile(f.tabFile, JSON.stringify(tab));
    const before = await Promise.all([f.workspaceFile, f.tabFile, f.sourceFile].map(file => fs.readFile(file, "utf8")));
    await expect(runtime.reconcileOwnership(f.workspace.id, confirmations(preview))).rejects.toThrow(/changed after inspection/);
    expect(await Promise.all([f.workspaceFile, f.tabFile, f.sourceFile].map(file => fs.readFile(file, "utf8")))).toEqual(before);
  });

  it("rejects live workers and missing execution evidence before repairing any legacy identity", async () => {
    const f = await blockedReviewer();
    vi.mocked(f.deps.sessions.listTabs).mockReturnValue([f.tabs.lastTab()]);
    vi.mocked(f.deps.sessions.getTab).mockReturnValue(f.tabs.lastTab());
    await expect(runtime.previewOwnership(f.workspace.id)).rejects.toThrow("Stop the worker process");
    vi.mocked(f.deps.sessions.listTabs).mockReturnValue([]);
    vi.mocked(f.deps.sessions.getTab).mockReturnValue(undefined as never);
    const tab = JSON.parse(await fs.readFile(f.tabFile, "utf8"));
    tab.execution.bootId = f.execution.bootId;
    await fs.writeFile(f.tabFile, JSON.stringify(tab));
    await expect(runtime.previewOwnership(f.workspace.id)).rejects.toThrow("launch receipt is missing");
    expect(JSON.parse(await fs.readFile(f.workspaceFile, "utf8")).worktree.dev).toBe(f.oldDevice);
  });

  it.each(["replacement", "symlink"])("preserves a nested %s directory despite a valid device attestation", async kind => {
    const f = await blockedReviewer();
    const preview = await runtime.previewOwnership(f.workspace.id);
    const context = path.dirname(f.tabs.lastTab().contextPath!);
    await fs.rename(context, `${context}-original`);
    if (kind === "symlink") await fs.symlink(`${context}-original`, context);
    else await fs.mkdir(context);
    const before = await fs.readFile(f.workspaceFile, "utf8");
    await expect(runtime.reconcileOwnership(f.workspace.id, confirmations(preview))).rejects.toThrow(/ownership changed|symbolic links/);
    expect(await fs.readFile(f.workspaceFile, "utf8")).toBe(before);
    expect(await fs.readFile(path.join(`${context}-original`, "context.md"), "utf8")).toBe("Worker context");
  });
});


describe("Forge permanent workspace cleanup", () => {
  it("deletes explicitly reviewed retained files through the runtime owner and reconciles workflow metadata", async () => {
    const workspace = await prepare("cleanup-reviewed");
    await fs.writeFile(path.join(workspace.worktreePath, "retained.txt"), "kept until explicit discard");
    const retained = await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    const worker: ForgeWorker = {
      id: workspace.id, kind: "issue", number: 152, title: "Completed cleanup fixture", repository: expectedRepository,
      repositoryPath: workspace.repositoryPath, baseBranch: "main", templateId: "worker", status: "completed", headSha,
      retainedWorkspace: retained!, autoPost: false, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    let saved = [worker];
    const service = new ForgeWorkflowService({
      settings: () => ({ repository: expectedRepository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker", workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "xhigh", maxRunMinutes: 60 }),
      refreshPublicationCredentials: async () => {},
      runtime, store: { read: async () => structuredClone(saved), write: async workers => { saved = structuredClone(workers); } },
      reports: new ForgeWorkerReports(path.join(root, "data")), notify: vi.fn(), provider: vi.fn(),
    });
    const cleanup = new WorkspaceCleanupService({ dataDir: path.join(root, "data"), pathPolicy: new PathPolicy([root]), forge: service, openDirectories: () => [], withInactiveDirectory: async (_directory, operation) => operation(), protectedDirectories: [], processDirectories: async () => [], trashDirectory: path.join(root, "trash") });
    try {
      const preview = await cleanup.preview();
      expect(preview.candidates[0]).toMatchObject({ eligible: true, requiresDiscard: true, sourceChanges: ["retained.txt"] });
      await cleanup.start({ previewId: preview.id, candidateIds: [preview.candidates[0]!.id], discardCandidateIds: [preview.candidates[0]!.id], emptyTrash: false, confirmation: "Delete permanently" });
      await cleanup.settled();
      expect((await cleanup.status())!.results[0]!.status).toBe("deleted");
      expect(saved[0]!.status).toBe("completed");
      expect(saved[0]!.retainedWorkspace).toBeUndefined();
      expect((await cleanup.preview()).candidates.some(item => item.workerId === workspace.id)).toBe(false);
      const owned = JSON.parse(await fs.readFile(path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
      expect(owned.cleaned).toBe(true); expect(owned.retainedWorkspace).toBeUndefined();
    } finally { await service.dispose(); }
  });

  it("protects a dependent worktree when retrying a durable Forge deletion after restart", async () => {
    const workspace = await prepare("cleanup-dependent-worktree");
    await fs.writeFile(path.join(workspace.worktreePath, "retained.txt"), "kept until explicit discard");
    const retained = await runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    await expect(runtime.discardWorkspace(workspace.id, async (directory, markDeleting) => {
      await markDeleting();
      await fs.unlink(path.join(directory, "README.md"));
      throw new Error("simulated interruption before deleting .git");
    })).rejects.toThrow("simulated interruption before deleting .git");
    const sibling = path.join(root, "active-dependent-worktree");
    await git(workspace.worktreePath, "worktree", "add", "-b", "new-work", sibling);
    await fs.writeFile(path.join(sibling, "new-work.txt"), "committed work after cleanup stopped");
    await git(sibling, "add", "new-work.txt");
    await git(sibling, "-c", "user.name=Forge Test", "-c", "user.email=forge-test@example.invalid", "commit", "-m", "Preserve dependent work");
    const siblingHead = await git(sibling, "rev-parse", "HEAD");

    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: true });
    let saved: ForgeWorker[] = [{
      id: workspace.id, kind: "issue", number: 152, title: "Interrupted cleanup fixture", repository: expectedRepository,
      repositoryPath: workspace.repositoryPath, baseBranch: "main", templateId: "worker", status: "completed", headSha,
      retainedWorkspace: retained!, autoPost: false, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }];
    const service = new ForgeWorkflowService({
      settings: () => ({ repository: expectedRepository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker", workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "xhigh", maxRunMinutes: 60 }),
      refreshPublicationCredentials: async () => {},
      runtime, store: { read: async () => structuredClone(saved), write: async workers => { saved = structuredClone(workers); } },
      reports: new ForgeWorkerReports(path.join(root, "data")), notify: vi.fn(), provider: vi.fn(),
    });
    const cleanup = new WorkspaceCleanupService({ dataDir: path.join(root, "data"), pathPolicy: new PathPolicy([root]), forge: service, openDirectories: () => [sibling], withInactiveDirectory: async (_directory, operation) => operation(), protectedDirectories: [], processDirectories: async () => [sibling], trashDirectory: path.join(root, "trash") });
    try {
      const preview = await cleanup.preview();
      const candidate = preview.candidates.find(item => item.workerId === workspace.id)!;
      expect(candidate).toMatchObject({ eligible: false, reason: "Other worktrees still depend on this repository." });
      await expect(cleanup.start({ previewId: preview.id, candidateIds: [candidate.id], discardCandidateIds: [candidate.id], emptyTrash: false, confirmation: "Delete permanently" })).rejects.toThrow("protected or unknown workspace");
      expect(await git(sibling, "show", `${siblingHead}:new-work.txt`)).toBe("committed work after cleanup stopped");
      expect(saved[0]!.retainedWorkspace).toEqual(retained);
      expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: true });
    } finally { await cleanup.settled(); await service.dispose(); }
  });

  it("allows a reviewed retry after interruption within .git while preserving replaced roots", async () => {
    const workspace = await prepare("cleanup-partial-git");
    await expect(runtime.discardWorkspace(workspace.id, async (directory, markDeleting) => {
      await markDeleting();
      await fs.unlink(path.join(directory, ".git", "config"));
      throw new Error("simulated crash inside .git");
    })).rejects.toThrow("simulated crash inside .git");
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: true });
    await runtime.discardWorkspace(workspace.id, async (directory, markDeleting) => { await markDeleting(); await fs.rm(directory, { recursive: true }); });
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reconciles a deletion interrupted after removal without permitting a replacement directory", async () => {
    const workspace = await prepare("cleanup-interrupted");
    await expect(runtime.discardWorkspace(workspace.id, async (directory, markDeleting) => {
      await markDeleting(); await fs.rm(directory, { recursive: true }); throw new Error("simulated interruption");
    })).rejects.toThrow("simulated interruption");
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.inspectWorkspaceCleanup(workspace.id)).toEqual({ path: workspace.worktreePath, discardPending: true });
    const remove = vi.fn(); await runtime.discardWorkspace(workspace.id, remove); expect(remove).not.toHaveBeenCalled();
    await fs.mkdir(workspace.worktreePath); await fs.writeFile(path.join(workspace.worktreePath, "new-work"), "preserve");
    await expect(runtime.discardWorkspace(workspace.id, remove)).rejects.toThrow(/ownership changed/);
    expect(await fs.readFile(path.join(workspace.worktreePath, "new-work"), "utf8")).toBe("preserve");
  });
});

describe("Forge completed retained checkout reconciliation", () => {
  afterEach(() => vi.restoreAllMocks());

  async function legacyRetention(workspace: ForgeWorkspace, retainedPaths: string[], explicitRetainedPaths?: string[]) {
    const manifest = path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`);
    const owned = JSON.parse(await fs.readFile(manifest, "utf8"));
    Object.assign(owned, { cleaned: true, cleanupHeadSha: headSha, retainedWorkspace: { worktreePath: workspace.worktreePath, retainedPaths }, explicitRetainedPaths });
    await fs.writeFile(manifest, JSON.stringify(owned));
    return { manifest, owned };
  }

  async function completedWorkflow(workspace: ForgeWorkspace, retainedPaths: string[], review = false, scope?: { root: string; headSha: string; runtime: ForgeRuntime; owner: RetainedSnapshotFixture }) {
    const fixtureRoot = scope?.root ?? root;
    const fixtureHead = scope?.headSha ?? headSha;
    const fixtureRuntime = scope?.runtime ?? runtime;
    const dataDir = path.join(fixtureRoot, "data");
    const store = new ForgeWorkflowStore(new PluginDataStore(dataDir));
    const reports = new ForgeWorkerReports(dataDir);
    const attemptId = randomUUID();
    const report = { kind: "issue", title: "Completed fixture", body: "Validation evidence survives cleanup" };
    const prepared = await reports.prepare(attemptId, { issue: 178 });
    await fs.writeFile(prepared.reportPath, JSON.stringify(report));
    const history = { tabId: "saved-tab", capturedAt: new Date().toISOString(), screen: { data: "Saved validation", cols: 80, rows: 24 } };
    await new ForgeWorkerHistoryStore(dataDir).write(workspace.id, history);
    const worker: ForgeWorker = { id: workspace.id, kind: review ? "review" : "issue", number: review ? 7 : 178,
      title: "Preexisting retained checkout", repository: expectedRepository, repositoryPath: workspace.repositoryPath,
      baseBranch: "main", templateId: "worker", status: "completed", headSha: fixtureHead, attemptId,
      retainedWorkspace: { worktreePath: workspace.worktreePath, retainedPaths }, autoPost: false,
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await store.write([worker]);
    const provider = { getIssue: vi.fn(async (number: number) => ({ number, state: "closed" })),
      getChangeRequestStatus: vi.fn(async (number: number) => ({ number, state: "merged", merged: true, headSha: fixtureHead,
        headBranch: workspace.branch, baseBranch: "main", linkedIssues: [] })) };
    const deps: ForgeWorkflowDependencies = {
      settings: () => ({ repository: expectedRepository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker", workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "xhigh", maxRunMinutes: 60 }),
      refreshPublicationCredentials: async () => {}, runtime: fixtureRuntime, store, reports, notify: vi.fn(),
      provider: () => provider as unknown as ReturnType<ForgeWorkflowDependencies["provider"]>,
    };
    return { service: scope ? scope.owner.service(() => new ForgeWorkflowService(deps)) : new ForgeWorkflowService(deps), deps, store, reports, provider, attemptId, report, history };
  }

  async function legacyDiagnosticSnapshot(kind: "source-only" | "repository" = "source-only", state: "ready" | "removing" | "removed" = "ready") {
    vi.spyOn(filesystemEvidence, "filesystemIdentity").mockResolvedValue({ filesystemType: "ef53", filesystemId: "f00d1234" });
    const workspace = await prepare(randomUUID());
    const manifest = path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`);
    let owned = JSON.parse(await fs.readFile(manifest, "utf8"));
    for (const identity of [owned.repository, owned.worktree, owned.gitDirectory]) delete identity.durable;
    await fs.writeFile(manifest, JSON.stringify(owned));
    const result = await runtime.createDiagnosticSnapshot(workspace, randomUUID(), { kind, commitSha: headSha });
    const source = path.join(workspace.worktreePath, result.path);
    const retiring = path.join(path.dirname(source), "retiring-source");
    owned = JSON.parse(await fs.readFile(manifest, "utf8"));
    owned.diagnosticSnapshots[0].state = state;
    if (state === "removing") await fs.rename(source, retiring);
    if (state === "removed") await fs.rm(source, { recursive: true });
    const oldDevice = (BigInt(owned.worktree.dev) + 1n).toString();
    const renumberLegacyIdentities = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const identity = value as Record<string, unknown>;
      if (typeof identity.dev === "string" && typeof identity.ino === "string") {
        delete identity.durable;
        identity.dev = oldDevice;
      }
      Object.values(identity).forEach(renumberLegacyIdentities);
    };
    renumberLegacyIdentities(owned);
    await fs.writeFile(manifest, JSON.stringify(owned));
    const reportPath = ".cloudx/validation/run.log";
    await fs.mkdir(path.dirname(path.join(workspace.worktreePath, reportPath)), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, reportPath), "Legacy snapshot validation passed");
    const f = await completedWorkflow(workspace, [".cloudx"]);
    return { ...f, workspace, manifest, source, retiring, oldDevice, reportPath };
  }

  function attestOwnership(preview: DirectoryOwnershipPreview): DirectoryOwnershipReconciliation {
    return { fingerprint: preview.fingerprint, attestations: preview.directories.map(({ device, filesystemId, filesystemType }) => ({ device, filesystemId, filesystemType })) };
  }

  it.each(["ready", "removing", "removed", "relocated", "missing-parent"] as const)("reconciles legacy diagnostic snapshot identities and retires through Resume from %s", async state => {
    const f = await legacyDiagnosticSnapshot("source-only", state === "relocated" || state === "missing-parent" ? "ready" : state);
    try {
      const relocated = path.join(root, "recovered-legacy-source");
      if (state === "relocated") await fs.rename(f.source, relocated);
      if (state === "missing-parent") await fs.rename(path.dirname(f.source), relocated);
      if (state === "removing") await fs.unlink(path.join(f.retiring, "README.md"));
      const parentPresent = state !== "missing-parent";
      const sourcePresent = state === "ready" || state === "removing";
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("legacy record") });
      const preview = await f.service.previewOwnership(f.workspace.id);
      expect(preview.directories.map(directory => directory.path)).toEqual(expect.arrayContaining([
        ...(parentPresent ? [path.dirname(f.source)] : []), ...(sourcePresent ? [state === "removing" ? f.retiring : f.source] : []),
      ]));
      await f.service.reconcileOwnership(f.workspace.id, attestOwnership(preview));
      const owned = JSON.parse(await fs.readFile(f.manifest, "utf8"));
      const snapshot = owned.diagnosticSnapshots[0];
      expect(snapshot.origin.checkout).toEqual(owned.worktree);
      expect(snapshot.origin.gitDirectory).toEqual(owned.gitDirectory);
      for (const identity of [...(parentPresent ? [snapshot.parentIdentity] : []), ...(sourcePresent ? [snapshot.identity] : [])]) {
        expect(identity.dev).not.toBe(f.oldDevice);
        expect(identity.durable.filesystemId).toBe("f00d1234");
      }
      await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace });
      await f.service.dispose();
      runtime = new ForgeRuntime(dependencies());
      f.deps.runtime = runtime;
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.resume(f.workspace.id, { windowId: "window", paneId: "pane" });
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(f.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      const evidence = new ForgeCheckoutEvidence(path.join(root, "data"));
      const [archive] = await evidence.list();
      const chunks: Buffer[] = [];
      for await (const chunk of await evidence.fileStream(archive!.archiveId, f.reportPath)) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("Legacy snapshot validation passed");
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
      if (state === "relocated" || state === "missing-parent")
        expect(await fs.readFile(path.join(relocated, state === "missing-parent" ? "source/README.md" : "README.md"), "utf8")).toBe("Initial content\n");
    } finally { await f.service.dispose(); }
  });

  it("automatically preserves a legacy repository snapshot after ownership reconciliation and Resume", async () => {
    const f = await legacyDiagnosticSnapshot("repository");
    try {
      await f.service.poll();
      const preview = await f.service.previewOwnership(f.workspace.id);
      await f.service.reconcileOwnership(f.workspace.id, attestOwnership(preview));
      await expect(runtime.recover(f.workspace.id)).resolves.toMatchObject({ workspace: f.workspace });
      const objectNames = (await git(f.source, `--git-dir=${f.source}/.git`, "rev-list", "--objects", "--all")).split("\n").map(line => line.split(" ")[0]!);
      const objects = new Map(await Promise.all(objectNames.map(async object => {
        const relative = path.join(".git", "objects", object.slice(0, 2), object.slice(2));
        return [relative, await fs.readFile(path.join(f.source, relative))] as const;
      })));
      expect(objects.size).toBeGreaterThan(0);
      await f.service.resume(f.workspace.id, { windowId: "window", paneId: "pane" });
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(f.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      const snapshot = JSON.parse(await fs.readFile(f.manifest, "utf8")).diagnosticSnapshots[0];
      expect(snapshot).toMatchObject({ state: "removed", recovery: { state: "verified" } });
      expect(snapshot.recovery.archivePath.startsWith(`${f.workspace.worktreePath}/`)).toBe(false);
      const restored = path.join(root, "verified-legacy-recovery");
      await fs.mkdir(restored);
      await extractTar({ file: snapshot.recovery.archivePath, cwd: restored, strict: true });
      for (const [relative, bytes] of objects) expect(await fs.readFile(path.join(restored, relative))).toEqual(bytes);
      expect(await git(restored, `--git-dir=${restored}/.git`, "rev-parse", "HEAD")).toBe(headSha);
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
    } finally { await f.service.dispose(); }
  });

  it.each(["parent", "source", "retiring-source"])("rejects a replaced diagnostic %s before changing ownership metadata", async target => {
    const f = await legacyDiagnosticSnapshot("source-only", target === "retiring-source" ? "removing" : "ready");
    try {
      const preview = await runtime.previewOwnership(f.workspace.id);
      const before = await fs.readFile(f.manifest, "utf8");
      const directory = target === "parent" ? path.dirname(f.source) : target === "source" ? f.source : f.retiring;
      await fs.rename(directory, `${directory}-original`);
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "investigation.txt"), "Preserve replacement source");
      await expect(runtime.reconcileOwnership(f.workspace.id, attestOwnership(preview))).rejects.toThrow(/ownership changed/);
      expect(await fs.readFile(f.manifest, "utf8")).toBe(before);
      expect(await fs.readFile(path.join(directory, "investigation.txt"), "utf8")).toBe("Preserve replacement source");
      expect(await fs.readFile(path.join(`${directory}-original`, target === "parent" ? "source/README.md" : "README.md"), "utf8")).toBe("Initial content\n");
    } finally { await f.service.dispose(); }
  });

  it.each(["replaced", "reappeared"])("rejects a diagnostic source that is %s during the final ownership record read", async change => {
    const f = await legacyDiagnosticSnapshot("source-only", change === "reappeared" ? "removed" : "ready");
    try {
      const preview = await runtime.previewOwnership(f.workspace.id);
      const before = await fs.readFile(f.manifest, "utf8");
      const open = fs.open;
      let manifestReads = 0;
      vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (String(args[0]) === f.manifest && ++manifestReads === 2) {
          if (change === "replaced") await fs.rename(f.source, `${f.source}-original`);
          await fs.mkdir(f.source);
          await fs.writeFile(path.join(f.source, "investigation.txt"), "Preserve late source");
        }
        return handle;
      });
      await expect(runtime.reconcileOwnership(f.workspace.id, attestOwnership(preview))).rejects.toThrow(/ownership changed|reappeared after inspection/);
      expect(manifestReads).toBe(2);
      expect(await fs.readFile(f.manifest, "utf8")).toBe(before);
      expect(await fs.readFile(path.join(f.source, "investigation.txt"), "utf8")).toBe("Preserve late source");
    } finally { await f.service.dispose(); }
  });

  it.each(["creating", "modified"])("reconciles identities while preserving a %s diagnostic copy for recovery", async state => {
    const f = await legacyDiagnosticSnapshot();
    try {
      if (state === "creating") {
        const owned = JSON.parse(await fs.readFile(f.manifest, "utf8"));
        owned.diagnosticSnapshots[0].state = "creating";
        await fs.writeFile(f.manifest, JSON.stringify(owned));
      } else await fs.writeFile(path.join(f.source, "README.md"), "Preserve diagnostic investigation\n");
      await f.service.poll();
      const preview = await f.service.previewOwnership(f.workspace.id);
      await f.service.reconcileOwnership(f.workspace.id, attestOwnership(preview));
      await f.service.resume(f.workspace.id, { windowId: "window", paneId: "pane" });
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining(state === "creating" ? "requires recovery" : "modified, missing or additional source") });
      expect(await fs.readFile(path.join(f.source, "README.md"), "utf8")).toBe(state === "creating" ? "Initial content\n" : "Preserve diagnostic investigation\n");
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
    } finally { await f.service.dispose(); }
  });

  it("names a partial diagnostic object copy, preserves all 114 objects, then retires the batch through Resume after verified recovery", async () => {
    const workspace = await prepare(randomUUID());
    const relative = ".cloudx/forge-evidence/continuation-8d8bf43c/source";
    const source = path.join(workspace.worktreePath, relative);
    const objects = new Map<string, string>();
    await fs.mkdir(path.join(source, ".git/objects"), { recursive: true });
    await fs.writeFile(path.join(source, "README.md"), "Diagnostic source, including unrecoverable working changes");
    for (let index = 0; index < 114; index++) {
      const data = randomBytes(148_000);
      const object = Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]);
      const sha = createHash("sha1").update(object).digest("hex");
      const relativeObject = `.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
      const bytes = deflateSync(object);
      await fs.mkdir(path.dirname(path.join(source, relativeObject)), { recursive: true });
      await fs.writeFile(path.join(source, relativeObject), bytes);
      objects.set(relativeObject, createHash("sha256").update(bytes).digest("hex"));
    }
    expect(await git(source, "rev-parse", "HEAD")).toBe(headSha);
    await expect(git(source, `--git-dir=${source}/.git`, "rev-parse", "--verify", "HEAD")).rejects.toThrow();
    const f = await completedWorkflow(workspace, [".cloudx"]);
    const workers = await f.store.read();
    workers[0]!.number = 196;
    workers[0]!.batch = { issues: [196, 197, 198].map(number => ({ number, title: `Closed issue ${number}`, url: `https://example.test/${number}`, state: "closed" })) };
    await f.store.write(workers);
    try {
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining(relative) });
      expect((await f.store.read())[0]!.error).toContain("verified archive outside the checkout");
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
      for (const [file, digest] of objects)
        expect(createHash("sha256").update(await fs.readFile(path.join(source, file))).digest("hex")).toBe(digest);

      const recovery = path.join(root, "recovered-diagnostic.tar");
      const restored = path.join(root, "verified-recovery");
      await createTar({ file: recovery, cwd: source }, ["."]);
      await fs.mkdir(restored);
      await extractTar({ file: recovery, cwd: restored, strict: true });
      for (const [file, digest] of objects)
        expect(createHash("sha256").update(await fs.readFile(path.join(restored, file))).digest("hex")).toBe(digest);
      expect(await fs.readFile(path.join(restored, "README.md"), "utf8")).toContain("unrecoverable working changes");
      await fs.rename(source, path.join(root, "relocated-diagnostic"));
      await f.service.resume(workspace.id, { windowId: "window", paneId: "pane" });
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      for (const [file, digest] of objects)
        expect(createHash("sha256").update(await fs.readFile(path.join(restored, file))).digest("hex")).toBe(digest);
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
    } finally { await f.service.dispose(); }
  });

  it("retires a declared source-only copy automatically while retaining downloadable report siblings", async () => {
    const workspace = await prepare(randomUUID());
    const snapshot = await runtime.createDiagnosticSnapshot(workspace, randomUUID(), { kind: "source-only", commitSha: headSha });
    const source = path.join(workspace.worktreePath, snapshot.path);
    expect(await fs.readFile(path.join(source, "README.md"), "utf8")).toBe(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8"));
    await expect(fs.lstat(path.join(source, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    const reportPath = ".cloudx/validation/run.log";
    await fs.mkdir(path.dirname(path.join(workspace.worktreePath, reportPath)), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, reportPath), "Snapshot validation passed");
    const f = await completedWorkflow(workspace, [".cloudx"]);
    try {
      runtime = new ForgeRuntime(dependencies());
      f.deps.runtime = runtime;
      await f.service.dispose();
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.poll();
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      const evidence = new ForgeCheckoutEvidence(path.join(root, "data"));
      const [manifest] = await evidence.list();
      expect(manifest!.files.map(file => file.path)).toEqual([reportPath]);
      const chunks: Buffer[] = [];
      for await (const chunk of await evidence.fileStream(manifest!.archiveId, reportPath)) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("Snapshot validation passed");
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
    } finally { await f.service.dispose(); }
  });

  it.for([false, true])(
    "retires every registered snapshot across attempts after authoritative completion (review: %s)",
    // Real four-snapshot integration: see the measured bounds in testing-map.md.
    { timeout: 10_000 },
    async (review, { signal }) => {
      const fixtureRoot = root;
      const fixtureHead = headSha;
      const fixtureDependencies = dependencies();
      const snapshotRuntime = runtime;
      const fixture = (retainedSnapshotFixture = new RetainedSnapshotFixture(fixtureRoot, signal, { name: `Snapshot retirement (review: ${review})` }));
      await fixture.run(async () => {
        const workspace = await fixture.phase("prepare workspace", () => prepare(randomUUID(), review));
        const manifestPath = path.join(fixtureRoot, "data", "forge-workers", "workspaces", `${workspace.id}.json`);
        const attempts = [randomUUID(), randomUUID()];
        await fixture.phase("source-only snapshot and dependencies", async () => {
          await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
          await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nnode_modules/\n");
          const sourceOnly = await snapshotRuntime.createDiagnosticSnapshot(workspace, attempts[0]!, {
            kind: "source-only",
            commitSha: fixtureHead,
          });
          const dependencyPath = path.join(workspace.worktreePath, "node_modules");
          await fs.mkdir(dependencyPath);
          await fs.writeFile(path.join(dependencyPath, "generated.bin"), "Disposable installed dependencies");
          await fs.symlink(dependencyPath, path.join(workspace.worktreePath, sourceOnly.path, "node_modules"));
        });
        const repositoryCopies: { path: string; object: string; bytes: Buffer; ref: string; refreshedIndex?: Buffer }[] =
          [];
        for (let index = 0; index < 3; index++)
          await fixture.phase(`repository snapshot ${index + 1}`, async () => {
            const objectFile = path.join(fixtureRoot, `diagnostic-object-${index}`);
            await fs.writeFile(objectFile, `Unpublished object unique to diagnostic copy ${index}\n`);
            const object = await git(workspace.worktreePath, "hash-object", "-w", objectFile);
            const ref = `refs/diagnostic/object-${index}`;
            await git(workspace.worktreePath, "update-ref", ref, object);
            const snapshot = await snapshotRuntime.createDiagnosticSnapshot(workspace, attempts[index % 2]!, {
              kind: "repository",
              commitSha: fixtureHead,
            });
            const relativeObject = path.join(".git", "objects", object.slice(0, 2), object.slice(2));
            const source = path.join(workspace.worktreePath, snapshot.path);
            let refreshedIndex: Buffer | undefined;
            if (index < 2) {
              const originalIndex = await fs.readFile(path.join(source, ".git/index"));
              expect(
                await gitWithEnvironment(
                  source,
                  ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
                  { GIT_OPTIONAL_LOCKS: "1" },
                ),
              ).toBe("");
              refreshedIndex = await fs.readFile(path.join(source, ".git/index"));
              expect(refreshedIndex).not.toEqual(originalIndex);
            }
            repositoryCopies.push({
              path: snapshot.path,
              object,
              bytes: await fs.readFile(path.join(source, relativeObject)),
              ref,
              refreshedIndex,
            });
            await git(workspace.worktreePath, "update-ref", "-d", ref);
          });
        const reportPath = ".cloudx/validation/snapshot-completion.log";
        const f = await fixture.phase("completed workflow setup", async () => {
          await fs.mkdir(path.dirname(path.join(workspace.worktreePath, reportPath)), { recursive: true });
          await fs.writeFile(path.join(workspace.worktreePath, reportPath), "All diagnostic attempts validated");
          return completedWorkflow(workspace, [".cloudx", "node_modules"], review, { root: fixtureRoot, headSha: fixtureHead, runtime: snapshotRuntime, owner: fixture });
        });
        await fixture.phase("authoritative completion after restart", async () => {
          await f.service.dispose();
          f.deps.runtime = new ForgeRuntime(fixtureDependencies);
          f.service = fixture.service(() => new ForgeWorkflowService(f.deps));
          await f.service.poll();
          expect(await f.store.read()).toEqual([]);
          await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
        });
        const owned = await fixture.phase("retirement receipt", async () => {
          const owned = JSON.parse(await fs.readFile(manifestPath, "utf8"));
          expect(owned.diagnosticSnapshots).toHaveLength(4);
          expect(owned.diagnosticSnapshots.every((snapshot: { state: string }) => snapshot.state === "removed")).toBe(
            true,
          );
          return owned;
        });
        for (const [index, copy] of repositoryCopies.entries())
          await fixture.phase(`verify recovered repository ${index + 1}`, async () => {
            const snapshot = owned.diagnosticSnapshots.find((entry: { path: string }) => entry.path === copy.path);
            expect(snapshot).toMatchObject({ attemptId: attempts[index % 2], recovery: { state: "verified" } });
            expect(snapshot.recovery.archivePath.startsWith(`${workspace.worktreePath}/`)).toBe(false);
            const restored = path.join(fixtureRoot, `verified-attempt-${index}`);
            await fs.mkdir(restored);
            await extractTar({ file: snapshot.recovery.archivePath, cwd: restored, strict: true });
            const relativeObject = path.join(".git", "objects", copy.object.slice(0, 2), copy.object.slice(2));
            expect(await fs.readFile(path.join(restored, relativeObject))).toEqual(copy.bytes);
            expect(await fs.readFile(path.join(restored, ".git", copy.ref), "utf8")).toBe(`${copy.object}\n`);
            if (copy.refreshedIndex)
              expect(await fs.readFile(path.join(restored, ".git/index"))).toEqual(copy.refreshedIndex);
            expect(await git(restored, `--git-dir=${restored}/.git`, "rev-parse", "HEAD")).toBe(fixtureHead);
          });
        await fixture.phase("evidence history and repeated completion", async () => {
          const evidence = new ForgeCheckoutEvidence(path.join(fixtureRoot, "data"));
          const [archive] = await evidence.list();
          const chunks: Buffer[] = [];
          for await (const chunk of await evidence.fileStream(archive!.archiveId, reportPath)) chunks.push(chunk);
          expect(Buffer.concat(chunks).toString()).toBe("All diagnostic attempts validated");
          expect(await f.reports.read(f.attemptId)).toEqual(f.report);
          expect(await f.service.workerHistory(workspace.id)).toEqual(f.history);
          await f.service.poll();
          expect(await f.store.read()).toEqual([]);
        });
      });
    },
  );

  it("reports all changed diagnostic copies while preserving other repositories and retiring verified source", async () => {
    const workspace = await prepare(randomUUID());
    const attemptId = randomUUID();
    const changed = await runtime.createDiagnosticSnapshot(workspace, attemptId, { kind: "source-only", commitSha: headSha });
    const added = await runtime.createDiagnosticSnapshot(workspace, attemptId, { kind: "source-only", commitSha: headSha });
    const foreign = await runtime.createDiagnosticSnapshot(workspace, attemptId, { kind: "source-only", commitSha: headSha });
    const verified = await runtime.createDiagnosticSnapshot(workspace, randomUUID(), { kind: "source-only", commitSha: headSha });
    const repository = await runtime.createDiagnosticSnapshot(workspace, randomUUID(), { kind: "repository", commitSha: headSha });
    await fs.writeFile(path.join(workspace.worktreePath, changed.path, "README.md"), "Preserve changed diagnostic source\n");
    await fs.writeFile(path.join(workspace.worktreePath, added.path, "investigation.txt"), "Preserve unknown diagnostic addition\n");
    const foreignDependencies = path.join(root, "foreign-node_modules");
    await fs.mkdir(foreignDependencies);
    await fs.writeFile(path.join(foreignDependencies, "owned-elsewhere.txt"), "Preserve foreign dependencies\n");
    await fs.symlink(foreignDependencies, path.join(workspace.worktreePath, foreign.path, "node_modules"));
    const f = await completedWorkflow(workspace, [".cloudx"]);
    try {
      await f.service.poll();
      const [held] = await f.store.read();
      expect(held).toMatchObject({ status: "cleanup_failed" });
      for (const snapshot of [changed, added, foreign]) expect(held!.error).toContain(snapshot.path);
      const manifest = JSON.parse(await fs.readFile(path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
      for (const snapshot of [changed, added, foreign])
        expect(manifest.diagnosticSnapshots.find((entry: { path: string }) => entry.path === snapshot.path)).toMatchObject({ state: "ready", hold: expect.any(String) });
      expect(manifest.diagnosticSnapshots.find((entry: { path: string }) => entry.path === verified.path)).toMatchObject({ state: "removed" });
      expect(manifest.diagnosticSnapshots.find((entry: { path: string }) => entry.path === repository.path)).toMatchObject({ state: "removed", recovery: { state: "verified" } });
      expect(await runtime.diagnosticSnapshots(workspace.id)).toEqual(expect.arrayContaining([
        ...[changed, added, foreign].map(snapshot => expect.objectContaining({ path: snapshot.path, hold: expect.any(String) })),
        expect.objectContaining({ path: repository.path, state: "removed", recovery: { state: "verified", archivePath: expect.any(String) } }),
      ]));
      expect(await fs.readFile(path.join(workspace.worktreePath, changed.path, "README.md"), "utf8")).toBe("Preserve changed diagnostic source\n");
      expect(await fs.readFile(path.join(workspace.worktreePath, added.path, "investigation.txt"), "utf8")).toBe("Preserve unknown diagnostic addition\n");
      expect(await fs.readlink(path.join(workspace.worktreePath, foreign.path, "node_modules"))).toBe(foreignDependencies);
      expect(await fs.readFile(path.join(foreignDependencies, "owned-elsewhere.txt"), "utf8")).toBe("Preserve foreign dependencies\n");
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
    } finally { await f.service.dispose(); }
  });

  it("preserves a changed repository and partial Git store through explicit recovery before completed worker retirement", async () => {
    const workspace = await prepare(randomUUID());
    const snapshot = await runtime.createDiagnosticSnapshot(workspace, randomUUID(), { kind: "repository", commitSha: headSha });
    const source = path.join(workspace.worktreePath, snapshot.path);
    await git(source, "config", "user.name", "Diagnostic investigation");
    await git(source, "config", "user.email", "diagnostic@example.test");
    await fs.writeFile(path.join(source, "README.md"), "Unpublished diagnostic history\n");
    await git(source, "add", "README.md");
    await git(source, "commit", "-m", "Preserve unpublished diagnostic history");
    const unpublishedHead = await git(source, "rev-parse", "HEAD");
    await git(source, "update-ref", "refs/diagnostic/unpublished", unpublishedHead);
    await fs.writeFile(path.join(source, "working.txt"), "Uncommitted diagnostic work\n");
    await fs.unlink(path.join(source, ".git", "HEAD"));
    const relativeObject = path.join(".git", "objects", unpublishedHead.slice(0, 2), unpublishedHead.slice(2));
    const objectBytes = await fs.readFile(path.join(source, relativeObject));
    await expect(runtime.recoverDiagnosticSnapshot(workspace.id, snapshot.path)).rejects.toThrow("authoritative completed worker");
    const f = await completedWorkflow(workspace, [".cloudx"]);
    try {
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining(snapshot.path) });
      expect(await fs.readFile(path.join(source, "working.txt"), "utf8")).toBe("Uncommitted diagnostic work\n");
      await expect(runtime.recoverDiagnosticSnapshot(workspace.id, ".cloudx/forge-snapshots/unknown/source")).rejects.toThrow("Unknown registered diagnostic snapshot");
      await runtime.recoverDiagnosticSnapshot(workspace.id, snapshot.path);
      await f.service.dispose();
      runtime = new ForgeRuntime(dependencies());
      f.deps.runtime = runtime;
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.resume(workspace.id, { windowId: "window", paneId: "pane" });
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      const manifest = JSON.parse(await fs.readFile(path.join(root, "data", "forge-workers", "workspaces", `${workspace.id}.json`), "utf8"));
      const recovered = manifest.diagnosticSnapshots[0];
      expect(recovered).toMatchObject({ state: "removed", recovery: { state: "verified" } });
      const restored = path.join(root, "verified-partial-repository");
      await fs.mkdir(restored);
      await extractTar({ file: recovered.recovery.archivePath, cwd: restored, strict: true });
      expect(await fs.readFile(path.join(restored, relativeObject))).toEqual(objectBytes);
      expect(await fs.readFile(path.join(restored, ".git", "refs/diagnostic/unpublished"), "utf8")).toBe(`${unpublishedHead}\n`);
      expect(await fs.readFile(path.join(restored, "README.md"), "utf8")).toBe("Unpublished diagnostic history\n");
      expect(await fs.readFile(path.join(restored, "working.txt"), "utf8")).toBe("Uncommitted diagnostic work\n");
      await expect(fs.lstat(path.join(restored, ".git", "HEAD"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await f.service.dispose(); }
  });

  it.each([false, true])("loads and removes a completed generated-only checkout through authoritative closure (review: %s)", async review => {
    const workspace = await prepare(randomUUID(), review);
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\nnode_modules/\ndist/\n*.tsbuildinfo\n");
    for (const directory of ["node_modules", "dist"]) {
      await fs.mkdir(path.join(workspace.worktreePath, directory));
      await fs.writeFile(path.join(workspace.worktreePath, directory, "generated.bin"), Buffer.alloc(4096));
    }
    await fs.writeFile(path.join(workspace.worktreePath, "tsconfig.tsbuildinfo"), JSON.stringify({ fileNames: ["./README.md"], fileInfos: ["fixture-hash"], version: "6.0.3" }));
    const { manifest } = await legacyRetention(workspace, ["dist", "node_modules", "tsconfig.tsbuildinfo", "already-missing"]);
    const f = await completedWorkflow(workspace, ["dist", "node_modules", "tsconfig.tsbuildinfo", "already-missing"], review);
    try {
      await f.service.poll();
      expect(await f.store.read()).toEqual([]);
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toMatchObject({ cleaned: true });
      expect(JSON.parse(await fs.readFile(manifest, "utf8")).retainedWorkspace).toBeUndefined();
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
      expect(await new ForgeWorkerHistoryStore(path.join(root, "data")).read(workspace.id)).toEqual(f.history);
      expect(await f.service.workerHistory(workspace.id)).toEqual(f.history);
      expect(review ? f.provider.getChangeRequestStatus : f.provider.getIssue).toHaveBeenCalledOnce();
      await f.service.dispose();
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.poll();
      expect(await f.store.read()).toEqual([]);
    } finally { await f.service.dispose(); }
  });

  it("archives report trees automatically while preserving compiler-shaped handwritten source", async () => {
    const workspace = await prepare(randomUUID());
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n.cloudx/\ntest-results/\n*.tsbuildinfo\n");
    for (const directory of [".cloudx/node_modules", "test-results/dist"]) {
      await fs.mkdir(path.join(workspace.worktreePath, directory), { recursive: true });
      await fs.writeFile(path.join(workspace.worktreePath, directory, "generated.bin"), Buffer.alloc(4096));
    }
    await fs.writeFile(path.join(workspace.worktreePath, ".cloudx/evidence.log"), "Named durable validation");
    await fs.writeFile(path.join(workspace.worktreePath, "test-results/reproduction.txt"), "Useful reproduction");
    await fs.writeFile(path.join(workspace.worktreePath, "research.tsbuildinfo"), "Human investigation, not a compiler cache");
    const { manifest } = await legacyRetention(workspace, [".cloudx", "test-results", "obsolete"], [".cloudx/evidence.log", "missing.log"]);
    const f = await completedWorkflow(workspace, [".cloudx", "test-results", "obsolete"]);
    try {
      await f.service.poll();
      const retained = (await f.store.read())[0]!.retainedWorkspace!;
      expect(retained.retainedPaths).toEqual(["research.tsbuildinfo"]);
      expect(retained.reason).toContain("research.tsbuildinfo");
      expect(retained.reason).not.toContain("missing.log");
      for (const directory of [".cloudx/node_modules", "test-results/dist"]) await expect(fs.lstat(path.join(workspace.worktreePath, directory))).rejects.toMatchObject({ code: "ENOENT" });
      const archive = new ForgeCheckoutEvidence(path.join(root, "data"));
      const [saved] = await archive.list();
      const chunks: Buffer[] = [];
      for await (const chunk of await archive.fileStream(saved!.archiveId, "test-results/reproduction.txt")) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("Useful reproduction");
      await fs.rm(path.join(workspace.worktreePath, "research.tsbuildinfo"));
      await f.service.dispose();
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.poll();
      expect(await f.store.read()).toEqual([]);
      expect(JSON.parse(await fs.readFile(manifest, "utf8")).retainedWorkspace).toBeUndefined();
      await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await f.service.dispose(); }
  });

  it("keeps retention status checks from changing the index authorized for removal", async () => {
    const deps = dependencies();
    const executeGit = deps.git!;
    const inspections: NodeJS.ProcessEnv[] = [];
    deps.git = async (cwd, args, signal, environment) => {
      if (args[0] === "status") inspections.push(environment!);
      return executeGit(cwd, args, signal, environment);
    };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare(randomUUID());
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).resolves.toBeUndefined();
    expect(inspections.length).toBeGreaterThan(0);
    expect(inspections.every(environment => environment.GIT_OPTIONAL_LOCKS === "0")).toBe(true);
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("clears a legacy retained receipt when the entire already-cleaned checkout is missing", async () => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["already-missing"]);
    await fs.rm(workspace.worktreePath, { recursive: true });
    runtime = new ForgeRuntime(dependencies());
    expect(await runtime.recover(workspace.id)).toMatchObject({ workspace });
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(manifest, "utf8")).retainedWorkspace).toBeUndefined();
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).resolves.toBeUndefined();
  });

  it("resumes partial owned removal after restart without requiring already-deleted Git metadata", async () => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) {
        await remove(path.join(String(target), ".git"), { recursive: true });
        throw new Error("Interrupted after partial checkout deletion");
      }
      return remove(target, options);
    });
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Interrupted after partial");
    interruption.mockRestore();
    const pending = JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval;
    expect(pending.path).toContain(`cleanup-${workspace.id}-`);
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(pending.path, "README.md"), "utf8")).toBe("Initial content\n");
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).resolves.toBeUndefined();
    await expect(fs.lstat(pending.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval).toBeUndefined();
    expect(JSON.parse(await fs.readFile(manifest, "utf8")).retainedWorkspace).toBeUndefined();
  });

  it("reconciles a failed partial removal through authoritative completion after workflow and runtime restart", async () => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const f = await completedWorkflow(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) {
        await remove(path.join(String(target), ".git"), { recursive: true });
        throw new Error("Interrupted removal needs restart reconciliation");
      }
      return remove(target, options);
    });
    try {
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Interrupted removal needs restart reconciliation" });
      interruption.mockRestore();
      await f.service.dispose();
      f.deps.runtime = new ForgeRuntime(dependencies());
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.poll();
      expect(await f.store.read()).toEqual([]);
      expect(JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval).toBeUndefined();
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
      expect(await f.service.workerHistory(workspace.id)).toEqual(f.history);
    } finally { interruption.mockRestore(); await f.service.dispose(); }
  });

  it.each(["added", "modified"] as const)("preserves %s surviving files after a partial removal and workflow restart", async changed => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const f = await completedWorkflow(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) {
        await remove(path.join(String(target), ".git"), { recursive: true });
        throw new Error("Interrupted after partial checkout deletion");
      }
      return remove(target, options);
    });
    try {
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
      interruption.mockRestore();
      const pending = JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval;
      const file = changed === "added" ? "recovered-investigation.txt" : "README.md";
      await fs.writeFile(path.join(pending.path, file), "Recovered investigation must survive restart\n");
      await f.service.dispose();
      f.deps.runtime = new ForgeRuntime(dependencies());
      f.service = new ForgeWorkflowService(f.deps);
      await f.service.poll();
      expect((await f.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining(file) });
      expect(await fs.readFile(path.join(pending.path, file), "utf8")).toBe("Recovered investigation must survive restart\n");
      expect(JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval).toEqual(pending);
      expect(await f.reports.read(f.attemptId)).toEqual(f.report);
      expect(await f.service.workerHistory(workspace.id)).toEqual(f.history);
      await f.service.poll();
      expect(await fs.readFile(path.join(pending.path, file), "utf8")).toBe("Recovered investigation must survive restart\n");
    } finally { interruption.mockRestore(); await f.service.dispose(); }
  });

  it.each(["canonical", "staged"] as const)("preserves a changed %s directory identity after removal interruption", async changed => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) throw new Error("Stopped before recursive removal");
      return remove(target, options);
    });
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Stopped before");
    interruption.mockRestore();
    const pending = JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval;
    const target = changed === "canonical" ? workspace.worktreePath : pending.path;
    if (changed === "staged") await fs.rename(target, `${target}-original`);
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "new-source.txt"), "Preserve unrelated work");
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("ownership changed");
    expect(await fs.readFile(path.join(target, "new-source.txt"), "utf8")).toBe("Preserve unrelated work");
    expect(JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval).toEqual(pending);
  });

  it.each(["missing", "invalid"] as const)("preserves interrupted removal with %s contents authorization", async authorization => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) {
        await remove(path.join(String(target), ".git"), { recursive: true });
        throw new Error("Stop partial removal");
      }
      return remove(target, options);
    });
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Stop partial removal");
    interruption.mockRestore();
    const owned = JSON.parse(await fs.readFile(manifest, "utf8"));
    if (authorization === "missing") delete owned.cleanupRemovalContents;
    else owned.cleanupRemovalContents = [{ path: "../escape", fingerprint: "a".repeat(64) }];
    await fs.writeFile(manifest, JSON.stringify(owned));
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow(authorization === "missing" ? "no authorized contents inventory" : "ownership record is missing or invalid");
    expect(await fs.readFile(path.join(owned.cleanupRemoval.path, "README.md"), "utf8")).toBe("Initial content\n");
    expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toEqual(owned);
  });

  it("revalidates staged ownership after the final asynchronous quiescence check", async () => {
    const workspace = await prepare(randomUUID());
    const { manifest } = await legacyRetention(workspace, ["obsolete"]);
    const remove = fs.rm.bind(fs);
    const interruption = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith(`cleanup-${workspace.id}-`)) throw new Error("Stop staged removal");
      return remove(target, options);
    });
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Stop staged removal");
    interruption.mockRestore();
    const pending = JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval;
    const deps = dependencies();
    let checks = 0;
    vi.mocked(deps.sessions.listTabs).mockImplementation(() => {
      if (++checks === 3) {
        renameSync(pending.path, `${pending.path}-original`);
        mkdirSync(pending.path);
        writeFileSync(path.join(pending.path, "new-source.txt"), "Preserve replacement during quiescence");
      }
      return [];
    });
    runtime = new ForgeRuntime(deps);
    const cleanup = runtime.cleanup({ ...workspace, expectedHeadSha: headSha });
    await expect(cleanup).rejects.toThrow("ownership changed");
    expect(await fs.readFile(path.join(pending.path, "new-source.txt"), "utf8")).toBe("Preserve replacement during quiescence");
    expect(JSON.parse(await fs.readFile(manifest, "utf8")).cleanupRemoval).toEqual(pending);
  });

  it("preserves an already-retained checkout while a worker process remains active", async () => {
    const workspace = await prepare(randomUUID());
    await legacyRetention(workspace, ["obsolete"]);
    const tabDirectory = path.join(root, "data", "forge-workers", "tabs");
    await fs.mkdir(tabDirectory, { recursive: true });
    await fs.writeFile(path.join(tabDirectory, "active-tab.json"), JSON.stringify({ workerId: workspace.id, tabId: "active-tab", closed: false, quiescent: false }));
    runtime = new ForgeRuntime(dependencies());
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("Stop the worker process");
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");
  });

  it("preserves retained contents used by an unrelated active session", async () => {
    const workspace = await prepare(randomUUID());
    await legacyRetention(workspace, ["obsolete"]);
    const deps = dependencies();
    vi.mocked(deps.sessions.listTabs).mockReturnValue([{ ...workerTab(workspace), ownerPluginId: "other-plugin", pluginMetadata: {} }]);
    runtime = new ForgeRuntime(deps);
    await expect(runtime.cleanup({ ...workspace, expectedHeadSha: headSha })).rejects.toThrow("An active session still uses");
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Initial content\n");
  });

  it("preserves tracked build-info source and symbolic links named as standalone build-info", async () => {
    const workspace = await prepare(randomUUID());
    const compilerCache = JSON.stringify({ root: ["./README.md"], version: "6.0.3" });
    await fs.writeFile(path.join(workspace.worktreePath, "tracked.tsbuildinfo"), compilerCache);
    await git(workspace.worktreePath, "add", "tracked.tsbuildinfo");
    await git(workspace.worktreePath, "-c", "user.name=Forge Test", "-c", "user.email=forge-test@example.invalid", "commit", "-m", "TEST: source fixture");
    const intended = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await fs.writeFile(path.join(workspace.worktreePath, "tracked.tsbuildinfo"), "Tracked source investigation");
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(workspace.worktreePath, ".git/info/exclude"), "\n*.tsbuildinfo\n");
    const outside = path.join(root, "outside.tsbuildinfo");
    await fs.writeFile(outside, compilerCache);
    await fs.symlink(outside, path.join(workspace.worktreePath, "linked.tsbuildinfo"));
    await legacyRetention(workspace, ["tracked.tsbuildinfo", "linked.tsbuildinfo"]);
    expect(await runtime.cleanup({ ...workspace, expectedHeadSha: intended })).toMatchObject({ retainedPaths: ["linked.tsbuildinfo", "tracked.tsbuildinfo"] });
    expect(await fs.readFile(path.join(workspace.worktreePath, "tracked.tsbuildinfo"), "utf8")).toBe("Tracked source investigation");
    expect(await fs.readlink(path.join(workspace.worktreePath, "linked.tsbuildinfo"))).toBe(outside);
    expect(await fs.readFile(outside, "utf8")).toBe(compilerCache);
  });
});

describe("terminal Forge native history eligibility", () => {
  async function terminalConversation() {
    const deps = dependencies();
    let disposable!: () => Promise<void>;
    const result = { state: "retained" as const, threadId: "01a08470-d118-7b72-b1df-439e72e5c744", selectedVersion: null, reason: "Fixture native version is not verified." };
    deps.nativeHistory = { retire: vi.fn(async (_id, _binding, check) => { disposable = check; await check(); return result; }) };
    runtime = new ForgeRuntime(deps);
    const workspace = await prepare();
    const home = path.join(root, "shared-codex");
    await fs.mkdir(home);
    await fs.mkdir(path.join(deps.dataDir, "codex-launches", "origin"), { recursive: true });
    const binding = conversationBinding("origin", home);
    const manifest = path.join(deps.dataDir, "forge-workers", "workspaces", `${workspace.id}.json`);
    const record = JSON.parse(await fs.readFile(manifest, "utf8"));
    record.cleaned = true; record.batchConversation = binding; record.batchConversationRequired = true;
    await fs.writeFile(manifest, JSON.stringify(record));
    return { deps, workspace, binding, manifest, record, result, disposable: () => disposable() };
  }

  it("requires a cleaned owned workspace and retains unbound legacy conversations", async () => {
    const f = await terminalConversation();
    expect(await runtime.retireNativeHistory(f.workspace.id)).toEqual(f.result);
    f.record.cleaned = false;
    await fs.writeFile(f.manifest, JSON.stringify(f.record));
    await expect(runtime.retireNativeHistory(f.workspace.id)).rejects.toThrow("working files");
    delete f.record.batchConversation; delete f.record.batchConversationRequired;
    await fs.writeFile(f.manifest, JSON.stringify(f.record));
    expect(await runtime.retireNativeHistory(f.workspace.id)).toBeUndefined();
    expect(await runtime.retireNativeHistory("missing-owner")).toBeUndefined();
  });

  it("preserves a closed interactive profile that selected the Forge conversation", async () => {
    const f = await terminalConversation();
    const view = path.join(f.deps.dataDir, "codex-launches", "interactive");
    await fs.mkdir(view);
    await fs.writeFile(path.join(view, ".cloudx-conversation.json"), JSON.stringify({ sessionId: f.binding.threadId, cwd: root }));
    await expect(runtime.retireNativeHistory(f.workspace.id)).rejects.toThrow("interactive or other worker");
  });

  it("preserves a saved recovery consumer and an unclosed owned execution", async () => {
    const f = await terminalConversation();
    const tab = workerTab(f.workspace);
    tab.recovery = { state: "missing", message: "Resume saved native work", conversationId: f.binding.threadId };
    vi.mocked(f.deps.sessions.listTabs).mockReturnValue([tab]);
    await expect(runtime.retireNativeHistory(f.workspace.id)).rejects.toThrow(/active session|saved or live/);
    vi.mocked(f.deps.sessions.listTabs).mockReturnValue([]);
    await fs.mkdir(path.join(f.deps.dataDir, "forge-workers", "tabs"), { recursive: true });
    await fs.writeFile(path.join(f.deps.dataDir, "forge-workers", "tabs", "origin.json"), JSON.stringify({ tabId: "origin", workerId: f.workspace.id, closed: false, quiescent: true }));
    await expect(runtime.retireNativeHistory(f.workspace.id)).rejects.toThrow("live or recovering");
  });
});


describe("Forge request scope and committed artifacts", () => {
  it("reads the exact committed artifact while preserving later working edits", async () => {
    const workspace = await prepare("request-artifact");
    expect(await runtime.humanRequestHead(workspace)).toBe(headSha);
    await fs.writeFile(path.join(workspace.worktreePath, "README.md"), "Later working content");
    expect(await runtime.humanRequestArtifact(workspace, headSha, "README.md")).toBe("Initial content");
    expect(await fs.readFile(path.join(workspace.worktreePath, "README.md"), "utf8")).toBe("Later working content");
  });

  it("rejects branch ownership changes even when HEAD is unchanged", async () => {
    const workspace = await prepare("request-branch");
    await git(workspace.worktreePath, "switch", "-c", "unrelated-branch");
    await expect(runtime.humanRequestHead(workspace)).rejects.toThrow();
  });

  it.each(["../secret", "/etc/passwd", ".git/config", "docs/../secret", "docs\\secret"])("rejects artifact path %s", async artifact => {
    const workspace = await prepare("request-path");
    await expect(runtime.humanRequestArtifact(workspace, headSha, artifact)).rejects.toThrow("repository-relative");
  });

  it("rejects oversized and binary committed artifacts", async () => {
    const workspace = await prepare("request-content");
    await fs.writeFile(path.join(workspace.worktreePath, "large.txt"), "x".repeat(100001));
    await fs.writeFile(path.join(workspace.worktreePath, "binary.dat"), Buffer.from([0, 1]));
    await git(workspace.worktreePath, "add", "large.txt", "binary.dat");
    await git(workspace.worktreePath, "commit", "-m", "TEST: artifact limits");
    const commit = await git(workspace.worktreePath, "rev-parse", "HEAD");
    await expect(runtime.humanRequestArtifact(workspace, commit, "large.txt")).rejects.toThrow("100 KB");
    await expect(runtime.humanRequestArtifact(workspace, commit, "binary.dat")).rejects.toThrow("must be text");
  });
});
