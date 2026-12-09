import childProcess, { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import nativeFs from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { PluginSessionOwnershipError, type PreparedTabAgentLaunch } from "@cloudx/plugin-api";
import type {
  ForgeChangeRequest,
  ForgeChangeRequestStatus,
  ForgeCiDiagnostic,
  ForgeCreateChangeRequest,
  ForgeCredentialRole,
  ForgeIssueDetail,
  ForgeIssueHandoff,
  ForgeRepository,
  ForgeReviewDraft,
  ForgeReviewPublication,
  ForgeReviewScope,
  ForgeReviewSubmission,
  ForgeWorker,
} from "@cloudx/shared";

import { TabContextService } from "../context/TabContextService.js";
import { ForgeCheckoutEvidence } from "./ForgeCheckoutEvidence.js";
import { ForgeGitHistory } from "./ForgeGitHistory.js";
import { ConfigService } from "../configService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { CodexStateSources } from "../plugins/CodexStateSources.js";
import { CodexTerminalPlugin } from "../plugins/CodexTerminalPlugin.js";
import { ForgePlugin } from "../plugins/ForgePlugin.js";
import { NotificationsPlugin } from "../plugins/NotificationsPlugin.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { RulesSkillsCatalogService } from "../rulesSkills/RulesSkillsCatalogService.js";
import { SessionStore } from "../sessionStore.js";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { NodePtyTerminalProcessFactory } from "../terminal/NodePtyTerminalProcess.js";
import type { TerminalProcess } from "../terminal/TerminalProcess.js";
import { WorkspaceCommandService } from "../workspace/WorkspaceCommandService.js";
import { WorkspaceLayoutStore } from "../workspace/WorkspaceLayoutStore.js";
import { ForgeRuntime, type ForgeRuntimeDependencies } from "./ForgeRuntime.js";
import { ForgeReviewConversation } from "./ForgeReviewConversation.js";
import { OwnedAppServerTransport } from "../appServer/OwnedAppServerTransport.js";
import { ForgeDisposableResources, type ContainerIdentity, type DisposableContainerHost, type DisposableContainerInput } from "./ForgeDisposableResources.js";
import { ForgeSettingsService } from "./ForgeSettingsService.js";
import { ForgeWorkflowService, type ForgeSettings, type ForgeWorkflowDependencies } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { ForgeRequestFailures } from "./providers/ForgeRequestFailures.js";
import { ForgeLifecycleDiagnostics } from "./fixtures/ForgeLifecycleDiagnostics.js";
import { ForgeProviderUnavailableError, type ForgeProvider } from "./providers/ForgeProvider.js";
// @ts-expect-error The standalone update coordinator intentionally has no built-package dependency.
import { assertTerminalMigrationSafe } from "../../../../scripts/terminal-upgrade-recovery.mjs";

const execute = promisify(execFile);
const wallClockNow = Date.now.bind(Date);
const repository: ForgeRepository = {
  provider: "github",
  apiUrl: "https://api.github.com",
  projectPath: "fixture/cloudx",
};
const fixtures: LifecycleFixture[] = [];
let testContext: TestContext;
beforeEach(context => { testContext = context; });

afterEach(async () => {
  try {
    const failures: unknown[] = [];
    for (const fixture of fixtures.splice(0)) {
      try { await fixture.dispose(); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Forge lifecycle fixture cleanup failed.");
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});

function preparationDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

function startUnpublishedPreparation(
  sessions: SessionStore,
  launch: PreparedTabAgentLaunch,
) {
  const ready = preparationDeferred<OwnedAppServerTransport>();
  const released = preparationDeferred();
  const child = sessions.withAppServerContext(undefined, async (owner) => {
    ready.resolve(await OwnedAppServerTransport.create(owner, launch));
    await released.promise;
  });
  void child.catch(ready.reject);
  return {
    transport: ready.promise,
    terminate() {
      released.resolve();
      return child;
    },
  };
}

it.skipIf(process.platform !== "linux")(
  "synthetic preparation child: stays live across failure until original cleanup is released and joined",
  async () => {
    const sessions = new SessionStore(
      new PluginRegistry(),
      new PathPolicy([os.tmpdir()]),
      new TabContextService(os.tmpdir()),
    );
    const domain = new LifecycleDomainAdmission({
      domainId: "sessions",
      ownerInstanceId: randomUUID(),
      generation: "synthetic-preparation",
    });
    sessions.setLifecycleAdmission(domain);
    let alive = true;
    let automaticClose = true;
    const cleanupStarted = preparationDeferred();
    const native = Object.assign(new EventEmitter(), {
      pid: 91_000_003,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(() => {
        cleanupStarted.resolve();
        if (automaticClose) queueMicrotask(close);
        return true;
      }),
    });
    function close() {
      alive = false;
      native.emit("close", 0);
    }
    const execution = {
      executionId: "synthetic-preparation",
      directory: "/synthetic/preparation",
      bootId: "synthetic-boot",
      pidNamespace: "synthetic-namespace",
    };
    const receipt = {
      ...execution,
      pid: native.pid,
      started: "1234",
      exitCode: 0,
    };
    const readFile = fs.readFile;
    vi.spyOn(fs, "readFile").mockImplementation(async (file, ...args) => {
      if (
        [
          `${execution.directory}/ready.json`,
          `${execution.directory}/complete.json`,
        ].includes(String(file))
      )
        return JSON.stringify(receipt);
      return readFile(file, ...args);
    });
    const readdir = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation(async (directory, ...args) =>
      directory === execution.directory ? [] : readdir(directory, ...args),
    );
    const readFileSync = nativeFs.readFileSync;
    vi.spyOn(nativeFs, "readFileSync").mockImplementation((file, ...args) =>
      file === `/proc/${native.pid}/stat`
        ? `${native.pid} (synthetic) ${"0 ".repeat(19)}1234`
        : readFileSync(file, ...args),
    );
    const spawn = vi
      .spyOn(childProcess, "spawn")
      .mockReturnValue(native as never);
    syncBuiltinESMExports();
    const preparation = startUnpublishedPreparation(sessions, {
      command: "/synthetic/codex",
      configurationArgs: [],
      cwd: "/synthetic/workspace",
      env: {},
      tabId: "synthetic-tab",
      prepareExecution: async () => execution,
    });
    let disposed: Promise<void> | undefined;
    try {
      const failure = new PluginSessionOwnershipError(
        "Synthetic preparation fails while its original helper remains active.",
      );
      const injectedPrepare = async () => {
        await preparation.transport;
        throw failure;
      };
      await expect(injectedPrepare()).rejects.toBe(failure);
      const cleanup = vi.spyOn(await preparation.transport, "dispose");
      expect(alive).toBe(true);
      expect(native.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledOnce();
      domain.close();
      expect(domain.snapshot()).toMatchObject({
        admission: "closed",
        pending: 1,
      });
      automaticClose = false;
      let disposalFinished = false;
      disposed = sessions.dispose().then(() => {
        disposalFinished = true;
      });
      const terminating = preparation.terminate();
      await cleanupStarted.promise;
      expect(alive).toBe(true);
      expect(disposalFinished).toBe(false);
      expect(domain.snapshot()).toMatchObject({
        admission: "closed",
        pending: 1,
      });
      close();
      await terminating;
      await disposed;
      expect(alive).toBe(false);
      expect(domain.snapshot()).toMatchObject({
        admission: "closed",
        pending: 0,
      });
      await preparation.terminate();
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      automaticClose = true;
      close();
      await preparation.terminate();
      await (disposed ?? sessions.dispose());
    }
  },
  1_000,
);

it.skipIf(process.platform !== "linux")(
  "synthetic preparation child: rejects readiness and joins the original child after startup failure",
  async () => {
    const sessions = new SessionStore(
      new PluginRegistry(),
      new PathPolicy([os.tmpdir()]),
      new TabContextService(os.tmpdir()),
    );
    const failure = new Error(
      "Synthetic helper access failed before preparation.",
    );
    vi.spyOn(fs, "access").mockRejectedValue(failure);
    const spawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("A failed preparation must not spawn a helper.");
    });
    syncBuiltinESMExports();
    const preparation = startUnpublishedPreparation(sessions, {
      command: "/synthetic/codex",
      configurationArgs: [],
      cwd: "/synthetic/workspace",
      env: {},
      tabId: "synthetic-tab",
    });
    try {
      await expect(preparation.transport).rejects.toBe(failure);
      await expect(preparation.terminate()).rejects.toBe(failure);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await preparation.terminate().catch((error) => {
        expect(error).toBe(failure);
      });
      await sessions.dispose();
    }
  },
  1_000,
);

describe.skipIf(process.platform !== "linux")("Forge lifecycle through real Codex tabs", () => {
  it("retires held issue and reviewer snapshots across attempts after merge and restart", async () => {
    const fixture = await LifecycleFixture.create();
    const issue = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    expect(await fixture.sessionRequests("config/read")).toEqual([{ includeLayers: false }]);
    const implementation = await fixture.completedAssistantTurn(issue);
    await fs.mkdir(path.join(issue.worktreePath!, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(issue.worktreePath!, ".git/info/exclude"), "\n.cloudx/\nnode_modules/\n");
    const source = await fixture.workflow.createDiagnosticSnapshot(issue.id, issue.attemptId!,
      { kind: "source-only", commitSha: implementation.headSha });
    await fs.mkdir(path.join(issue.worktreePath!, "node_modules"));
    await fs.symlink(path.join(issue.worktreePath!, "node_modules"), path.join(issue.worktreePath!, source.path, "node_modules"));
    await fixture.workflow.createDiagnosticSnapshot(issue.id, issue.attemptId!, { kind: "repository", commitSha: implementation.headSha });
    await fixture.workflow.poll();

    const firstReview = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const firstReceipt = await fixture.completedAssistantTurn(firstReview);
    await fs.mkdir(path.join(firstReview.worktreePath!, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(firstReview.worktreePath!, ".git/info/exclude"), "\n.cloudx/\n");
    await fixture.workflow.createDiagnosticSnapshot(firstReview.id, firstReview.attemptId!, { kind: "repository", commitSha: firstReceipt.headSha });
    await fixture.workflow.poll();
    const secondReview = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    expect(secondReview.id).toBe(firstReview.id);
    expect(secondReview.attemptId).not.toBe(firstReview.attemptId);
    const secondReceipt = await fixture.completedAssistantTurn(secondReview);
    await fixture.workflow.createDiagnosticSnapshot(secondReview.id, secondReview.attemptId!, { kind: "repository", commitSha: secondReceipt.headSha });
    await fixture.workflow.poll();

    await fixture.workflow.dispose();
    await fixture.store.write((await fixture.store.read()).map(worker => ({ ...worker,
      status: "cleanup_failed", tabId: undefined, error: "Diagnostic snapshot requires recovery." })));
    await fixture.provider.mergeExternally(7);
    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();

    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    await expectMissing(issue.worktreePath!);
    await expectMissing(firstReview.worktreePath!);
    for (const owner of [issue, firstReview]) {
      const snapshots = await fixture.workflow.diagnosticSnapshots(owner.id);
      expect(snapshots).toHaveLength(2);
      expect(snapshots.every(snapshot => snapshot.state === "removed")).toBe(true);
      for (const snapshot of snapshots.filter(snapshot => snapshot.kind === "repository")) {
        expect(snapshot.recovery).toMatchObject({ state: "verified", archivePath: expect.any(String) });
        expect((await fs.stat(snapshot.recovery!.archivePath)).size).toBeGreaterThan(1024);
      }
    }
    expect(fixture.provider.submissions).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(3);
    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    for (const owner of [issue, firstReview]) {
      for (const snapshot of (await fixture.workflow.diagnosticSnapshots(owner.id)).filter(snapshot => snapshot.recovery)) {
        let bytes = 0;
        for await (const chunk of await fixture.workflow.diagnosticSnapshotArchive(owner.id, snapshot.path)) bytes += chunk.length;
        expect(bytes).toBe((await fs.stat(snapshot.recovery!.archivePath)).size);
      }
    }
  }, 30_000);

  it.each([false, true])("retires snapshots of an externally closed unpublished issue while retaining its Git history (changed copy: %s)", async changed => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    const worker = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(worker, false);
    await fs.mkdir(path.join(worker.worktreePath!, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(worker.worktreePath!, ".git/info/exclude"), "\n.cloudx/\n");
    const source = await fixture.workflow.createDiagnosticSnapshot(worker.id, worker.attemptId!,
      { kind: "source-only", commitSha: receipt.headSha });
    const repositoryCopy = await fixture.workflow.createDiagnosticSnapshot(worker.id, worker.attemptId!,
      { kind: "repository", commitSha: receipt.headSha });
    if (changed) await fs.writeFile(path.join(worker.worktreePath!, repositoryCopy.path, "investigation.txt"), "Unpublished investigation evidence.\n");
    expect((await fixture.worker(worker.id)).headSha).toBeUndefined();
    fixture.provider.issue.state = "closed";

    await fixture.workflow.poll();

    if (changed) {
      expect(await fixture.worker(worker.id)).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining(repositoryCopy.path) });
      expect((await fixture.workflow.diagnosticSnapshots(worker.id)).find(snapshot => snapshot.path === repositoryCopy.path))
        .toMatchObject({ state: "ready", hold: expect.stringContaining("additional source") });
      await fixture.workflow.recoverDiagnosticSnapshot(worker.id, repositoryCopy.path);
    }
    const completed = await fixture.worker(worker.id);
    expect(completed).toMatchObject({ status: "completed", retainedWorkspace: {
      worktreePath: worker.worktreePath, retainedPaths: expect.arrayContaining([".git"]), reason: expect.stringContaining("unpublished Git history"),
    } });
    expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(fixture.provider.changes.size).toBe(0);
    expect(fixture.gitPushes).toEqual([]);
    expect(await processIsRunning(receipt.pid)).toBe(false);
    for (const snapshot of [source, repositoryCopy]) await expectMissing(path.join(worker.worktreePath!, snapshot.path));
    const snapshots = await fixture.workflow.diagnosticSnapshots(worker.id);
    expect(snapshots).toHaveLength(2);
    expect(snapshots.every(snapshot => snapshot.state === "removed")).toBe(true);
    const recovered = snapshots.find(snapshot => snapshot.path === repositoryCopy.path)!;
    expect(recovered.recovery).toMatchObject({ state: "verified", archivePath: expect.any(String) });
    expect((await fs.stat(recovered.recovery!.archivePath)).size).toBeGreaterThan(1024);

    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "completed", retainedWorkspace: completed.retainedWorkspace });
    expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    let archiveBytes = 0;
    for await (const chunk of await fixture.workflow.diagnosticSnapshotArchive(worker.id, repositoryCopy.path)) archiveBytes += chunk.length;
    expect(archiveBytes).toBe((await fs.stat(recovered.recovery!.archivePath)).size);
  }, 20_000);

  it("publishes named ignored evidence and serves its archive after automatic retirement and restart", async () => {
    const fixture = await LifecycleFixture.create();
    const { resources, host } = await disposableEnvironments(fixture);
    const worker = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    await resources.create(worker, { image: "fixture", name: "ignored-evidence-environment", command: [] });
    const receipt = await fixture.completedAssistantTurn(worker);
    const checkout = worker.worktreePath!;
    const evidence = Buffer.from([0, 255, 10, 128]);
    await fs.mkdir(path.join(checkout, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\n.cache/\n");
    await fs.mkdir(path.join(checkout, ".cache"));
    await fs.writeFile(path.join(checkout, ".cache/evidence.log"), evidence);
    await fs.writeFile(path.join(checkout, ".cache/generated.bin"), Buffer.alloc(128 * 1024));
    await declareHandoff(receipt, { headSha: receipt.headSha, status: "ready", retainedPaths: [], retainedEvidencePaths: [".cache/evidence.log"], details: "Committed content validated separately; retain the ignored evidence log only." });
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "awaiting_review", headSha: receipt.headSha, completion: { report: { handoff: { retainedPaths: [], retainedEvidencePaths: [".cache/evidence.log"] } } } });
    expect(await git(fixture.origin, "rev-parse", worker.branch!)).toBe(receipt.headSha);
    expect(await host.allocatedBytes()).toBe(64 * 1024);
    await fixture.restartWorkflow();
    fixture.provider.issue.state = "closed";
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toBeUndefined();
    await expectMissing(checkout);
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest).toMatchObject({ attemptId: worker.attemptId, commitSha: receipt.headSha, files: [{ path: ".cache/evidence.log", bytes: evidence.length }] });
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(await host.allocatedBytes()).toBe(0);
    expect((await resources.records())[0]).toMatchObject({ state: "deleted", reclaimedBytes: 64 * 1024 });
    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toBeUndefined();
    const chunks: Buffer[] = [];
    for await (const chunk of await new ForgeCheckoutEvidence(fixture.dataDir).fileStream(manifest!.archiveId, ".cache/evidence.log")) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(evidence);
    expect(host.removed).toHaveLength(1);
  }, 20_000);

  it("quiesces an externally closed issue and reclaims owned environments without a request while retaining unpublished history", async () => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    const { resources, host } = await disposableEnvironments(fixture);
    const worker = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(worker, false);
    await fixture.workflow.withRunningWorkerResources(worker.id, worker.attemptId!, current => resources.create(current, { image: "fixture", name: "cloudx-128-feedback", command: [] }));
    await resources.create(worker, { image: "fixture", name: "cloudx-128-feedback-upgrade", command: [] });
    const generated = path.join(worker.worktreePath!, "node_modules");
    await fs.mkdir(generated);
    await fs.mkdir(path.join(worker.worktreePath!, ".git/info"), { recursive: true });
    await fs.appendFile(path.join(worker.worktreePath!, ".git/info/exclude"), "\nnode_modules/\n");
    await fs.writeFile(path.join(generated, "generated.bin"), Buffer.alloc(64 * 1024));
    await fs.writeFile(path.join(worker.worktreePath!, "research.bin"), Buffer.from([0, 255, 128]));
    const allocated = await host.allocatedBytes();
    expect(allocated).toBe(128 * 1024);
    fixture.provider.issue.state = "closed";
    await fixture.workflow.poll();

    const completed = await fixture.worker(worker.id);
    expect(completed).toMatchObject({ status: "completed", retainedWorkspace: {
      worktreePath: worker.worktreePath, retainedPaths: [".git", "research.bin"], reason: expect.stringContaining("unpublished Git history"),
    } });
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(await fs.readFile(path.join(worker.worktreePath!, "research.bin"))).toEqual(Buffer.from([0, 255, 128]));
    await expectMissing(generated);
    expect(await host.allocatedBytes()).toBe(0);
    expect((await resources.records()).map(resource => ({ state: resource.state, reclaimed: resource.reclaimedBytes }))).toEqual([
      { state: "deleted", reclaimed: 64 * 1024 }, { state: "deleted", reclaimed: 64 * 1024 },
    ]);
    expect(fixture.provider.changes.size).toBe(0);
    expect(fixture.gitPushes).toEqual([]);
    expect(await fixture.workflow.workerHistory(worker.id)).toMatchObject({ tabId: worker.tabId });
    await fixture.restartWorkflow();
    const restartedResources = new ForgeDisposableResources(fixture.dataDir, async () => (await fixture.workflow.dashboard()).workers, host);
    expect(await restartedResources.records()).toEqual(await resources.records());
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "completed", retainedWorkspace: completed.retainedWorkspace });
    expect(host.removed).toHaveLength(2);
  }, 20_000);

  it("preserves a finished unmerged review environment then reclaims it on merge with linked issues still open", async () => {
    const fixture = await LifecycleFixture.create();
    const { resources, host } = await disposableEnvironments(fixture);
    await fixture.seedReview();
    const worker = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    await resources.create(worker, { image: "fixture", name: "review-environment", command: [] });
    const receipt = await fixture.completedAssistantTurn(worker);
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "completed", worktreePath: worker.worktreePath });
    expect((await resources.records())[0]?.state).toBe("owned");
    expect(await host.allocatedBytes()).toBe(64 * 1024);
    await fixture.provider.mergeExternally(7);
    fixture.provider.issue.state = "open";
    const issueReads = vi.spyOn(fixture.provider, "getIssue").mockRejectedValue(new Error("Issue observation unavailable"));
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    expect(issueReads).not.toHaveBeenCalled();
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(await host.allocatedBytes()).toBe(0);
    expect((await resources.records())[0]).toMatchObject({ state: "deleted", reclaimedBytes: 64 * 1024 });
    await expectMissing(worker.worktreePath!);
  }, 20_000);

  it("protects a shared environment until every batch member and independent consumer closes", async () => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    fixture.provider.issues.set(3, { ...fixture.provider.issue, number: 3, title: "Shared environment consumer" });
    const { resources, host } = await disposableEnvironments(fixture);
    const draft = await fixture.workflow.saveBatch(repository, "Shared inputs", [1, 2]);
    const batch = await fixture.workflow.startBatch(draft.id, fixture.placement);
    await fixture.completedAssistantTurn(batch, false);
    const other = await fixture.workflow.startIssue(repository, 3, fixture.placement);
    await fixture.completedAssistantTurn(other, false);
    await resources.create(batch, { image: "fixture", name: "shared-batch-environment", command: [], consumers: [{ workerId: other.id, attemptId: other.attemptId! }] });
    fixture.provider.issue.state = "closed";
    fixture.provider.issues.get(3)!.state = "closed";
    await fixture.workflow.poll();
    expect(await fixture.worker(batch.id)).toMatchObject({ status: "running", batch: { issues: [{ state: "closed" }, { state: "open" }] } });
    expect(await fixture.worker(other.id)).toMatchObject({ status: "completed", error: expect.stringContaining("shared consumer") });
    expect((await resources.records())[0]).toMatchObject({ state: "blocked" });
    expect(await host.allocatedBytes()).toBe(64 * 1024);
    await fixture.restartWorkflow();
    fixture.provider.issues.get(2)!.state = "closed";
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect((await resources.records())[0]).toMatchObject({ state: "deleted", reclaimedBytes: 64 * 1024 });
    expect(await host.allocatedBytes()).toBe(0);
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(batch.id)).toMatchObject({ status: "completed", retainedWorkspace: { reason: expect.stringContaining("unpublished") } });
    expect((await fixture.worker(other.id)).error).toBeUndefined();
    expect(host.removed).toHaveLength(1);
  }, 30_000);

  it("reclaims delayed shared resources when a closed consumer has a separate checkout cleanup failure", async () => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    fixture.provider.issues.set(3, { ...fixture.provider.issue, number: 3, title: "Shared consumer" });
    const { resources, host } = await disposableEnvironments(fixture);
    const first = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    await fixture.completedAssistantTurn(first, false);
    const second = await fixture.workflow.startIssue(repository, 3, fixture.placement);
    await fixture.completedAssistantTurn(second, false);
    await resources.create(first, { image: "fixture", name: "shared-source-blocker", command: [], consumers: [{ workerId: second.id, attemptId: second.attemptId! }] });
    const cleanup = fixture.workflowDependencies.runtime.cleanup.bind(fixture.workflowDependencies.runtime);
    vi.spyOn(fixture.workflowDependencies.runtime, "cleanup").mockImplementation(async workspace => {
      if (workspace.id === first.id) throw new Error("Checkout ownership changed; source files require review.");
      return cleanup(workspace);
    });
    fixture.provider.issue.state = "closed";
    await fixture.workflow.poll();
    expect(await fixture.worker(first.id)).toMatchObject({ status: "cleanup_failed", tabId: undefined, error: expect.stringContaining("source files require review") });
    expect((await resources.records())[0]?.state).toBe("blocked");
    fixture.provider.issues.get(3)!.state = "closed";
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect((await resources.records())[0]).toMatchObject({ state: "deleted", reclaimedBytes: 64 * 1024 });
    expect(await host.allocatedBytes()).toBe(0);
    expect((await fs.stat(first.worktreePath!)).isDirectory()).toBe(true);
    expect((await fixture.worker(first.id)).status).toBe("cleanup_failed");
  }, 20_000);

  it("persists an unstarted batch and resumes every member in the same checkout after pause and restart", async () => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    const draft = await fixture.workflow.saveBatch(repository, "Input handling", [1, 2]);
    expect(draft).toMatchObject({ status: "draft", title: "Input handling", batch: { issues: [{ number: 1 }, { number: 2 }] } });
    expect(draft.worktreePath).toBeUndefined();
    expect(fixture.factory.processes).toEqual([]);
    await fixture.restartWorkflow();
    expect(await fixture.worker(draft.id)).toMatchObject({ id: draft.id, status: "draft", title: draft.title, batch: draft.batch });
    expect(fixture.factory.processes).toEqual([]);

    const started = await fixture.workflow.startBatch(draft.id, fixture.placement);
    const first = await fixture.completedAssistantTurn(started, false);
    const checkout = await fs.stat(started.worktreePath!);
    await fs.writeFile(path.join(started.worktreePath!, "README.md"), "Retained tracked research\n");
    await fs.writeFile(path.join(started.worktreePath!, "notes.bin"), Buffer.from([0, 255, 128]));
    expect(first.context.batch).toMatchObject({ name: "Input handling", issues: [{ number: 1 }, { number: 2 }] });
    expect(first.context.issues).toEqual([...fixture.provider.issues.values()]);
    expect(first.args.at(-1)).toContain("Include exactly one issueResults entry per member");
    expect(await fs.readdir(path.join(fixture.dataDir, "forge-workers", "checkouts"))).toEqual([started.id]);
    await fixture.workflow.pause(started.id);
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", id: draft.id, branch: started.branch, worktreePath: started.worktreePath });
    expect(await processIsRunning(first.pid)).toBe(false);
    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", batch: started.batch });
    expect(fixture.factory.processes).toHaveLength(1);

    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "false");
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect(resumed).toMatchObject({ id: draft.id, branch: started.branch, worktreePath: started.worktreePath, title: draft.title });
    expect(resumed.attemptId).not.toBe(started.attemptId);
    expect((await fs.stat(resumed.worktreePath!)).ino).toBe(checkout.ino);
    expect(receipt.sessionId).toBe(first.sessionId);
    expect(receipt.resumedSessionId).toBe(first.sessionId);
    expect(receipt.sessionPath).toBe(first.sessionPath);
    expect(receipt.previousMessages).toEqual(expect.arrayContaining([
      { role: "user", content: first.args.at(-1) },
      { role: "assistant", content: expect.stringContaining('"issueResults"') },
    ]));
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    expect(await fs.readFile(path.join(resumed.worktreePath!, "README.md"), "utf8")).toBe("Retained tracked research\n");
    expect(await fs.readFile(path.join(resumed.worktreePath!, "notes.bin"))).toEqual(Buffer.from([0, 255, 128]));
    await declareHandoff(receipt, { headSha: receipt.headSha, status: "ready", retainedPaths: ["README.md", "notes.bin"], details: "Verified the committed solution with git show HEAD:solution.txt; retain unrelated research files." });
    expect(await git(resumed.worktreePath!, "status", "--porcelain=v1", "--untracked-files=all")).toBe("M README.md\n?? notes.bin");
    expect(await git(resumed.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(receipt.context.issues).toEqual([...fixture.provider.issues.values()]);
    const report = await fixture.reports.read(resumed.attemptId!);
    expect(report).toMatchObject({ issueResults: [
      { number: 1, status: "completed", changes: expect.any(String), validation: expect.stringContaining("git show HEAD:solution.txt") },
      { number: 2, status: "completed", changes: expect.any(String), validation: expect.stringContaining("git show HEAD:solution.txt") },
    ] });
    await fixture.workflow.poll();
    const published = await fixture.worker(started.id);
    expect(published, published.error).toMatchObject({ status: "awaiting_review", changeNumber: 7, batch: { issues: started.batch!.issues, results: (report as { issueResults: unknown }).issueResults } });
    expect(fixture.provider.changes.size).toBe(1);
    expect(fixture.provider.changes.get(7)).toMatchObject({ title: "Input handling", body: expect.stringContaining("Closes #1") });
    expect(fixture.provider.changes.get(7)!.body).toContain("Closes #2");
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(receipt.headSha);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
  }, 30_000);

  it("reviews every batch member through one shared request and waits for each actual issue closure after merge", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true });
    const updating = vi.spyOn(fixture.provider, "updateChangeRequest");
    const draft = await fixture.workflow.saveBatch(repository, "Input handling", [1, 2]);
    const started = await fixture.workflow.startBatch(draft.id, fixture.placement, true);
    const first = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const firstReview = await fixture.runningWorker("review");
    const reviewed = await fixture.completedAssistantTurn(firstReview);
    expect(reviewed.context.issues).toEqual([...fixture.provider.issues.values()]);
    expect(reviewed.context.batch).toMatchObject({ name: draft.title, results: [{ number: 1, status: "completed" }, { number: 2, status: "completed" }] });
    await fixture.workflow.poll();

    const revision = await fixture.runningWorker("issue");
    expect(revision).toMatchObject({ id: started.id, worktreePath: started.worktreePath, branch: started.branch, batch: { issues: started.batch!.issues } });
    const revised = await fixture.completedAssistantTurn(revision);
    expect(revised.sessionId).toBe(first.sessionId);
    expect(revised.resumedSessionId).toBe(first.sessionId);
    expect(revised.previousMessages).toEqual(expect.arrayContaining([{ role: "assistant", content: expect.stringContaining('"issueResults"') }]));
    expect(revised.context.issues).toEqual([...fixture.provider.issues.values()]);
    expect(revised.context.change?.comments).toEqual(expect.arrayContaining([expect.objectContaining({ discussionId: "review-1-finding-1", resolved: false })]));
    expect(revised.headSha).not.toBe(first.headSha);
    await fixture.workflow.poll();
    const lastReview = await fixture.runningWorker("review");
    const approved = await fixture.completedAssistantTurn(lastReview);
    expect(approved.context.issues).toEqual([...fixture.provider.issues.values()]);
    expect(lastReview).toMatchObject({ id: firstReview.id, issueWorkerId: started.id });
    await fixture.workflow.poll();

    expect(fixture.provider.changes.size).toBe(1);
    expect(updating).toHaveBeenCalledWith(7, { title: draft.title, body: expect.stringContaining("Closes #2") });
    expect(fixture.provider.changes.get(7)!.body.match(/Closes #1/g)).toHaveLength(1);
    expect(fixture.provider.changes.get(7)!.body.match(/Closes #2/g)).toHaveLength(1);
    expect(fixture.provider.merges).toEqual([revised.headSha]);
    expect(fixture.provider.submissions.map(({ event }) => event)).toEqual(["request_changes", "approve"]);
    expect(fixture.provider.resolvedDiscussions).toEqual(["review-1-finding-1"]);
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", error: expect.stringContaining("#2"), batch: { issues: [{ number: 1, state: "closed" }, { number: 2, state: "open" }] } });
    expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", batch: { issues: [{ number: 1, state: "closed" }, { number: 2, state: "open" }] } });

    fixture.provider.issues.get(2)!.state = "closed";
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(4);
    expect(fixture.gitPushes).toHaveLength(2);
    await expectMissing(started.worktreePath!, firstReview.worktreePath!);
  }, 30_000);

  it.each(["issue", "review"] as const)("keeps the %s final response visible and waits for native completion before handoff", async kind => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    if (kind === "review") await fixture.seedReview();
    const started = kind === "issue"
      ? await fixture.workflow.startIssue(repository, 1, fixture.placement)
      : await fixture.workflow.startReview(repository, 7, true, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started, false);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "running", completion: { report: { kind }, turn: { status: "running" } } });
    expect(await processIsRunning(receipt.pid)).toBe(true);
    expect(fixture.gitPushes).toEqual([]);
    expect(fixture.provider.submissions).toEqual([]);
    expect(fixture.sessions.getSession(started.tabId!).snapshot().recentOutput).not.toContain("FORGE_FIXTURE_FINAL_RESPONSE");

    fixture.factory.processes[0]!.write("finish the response\n");
    await vi.waitFor(async () => expect(await fixture.workflowDependencies.runtime.readTurnCompletion(started.id, started.attemptId!)).toMatchObject({ status: "completed" }), { timeout: 5_000, interval: 20 });
    await fixture.workflow.poll();
    await fixture.workflow.poll();
    const completed = await fixture.worker(started.id);
    expect(completed.status, completed.error).toBe(kind === "issue" ? "awaiting_review" : "completed");
    expect(completed.attemptId).toBeUndefined();
    expect(completed.tabId).toBe(started.tabId);
    expect(() => assertTerminalMigrationSafe({ dataDir: fixture.dataDir })).not.toThrow();
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(fixture.sessions.getTab(started.tabId!).status).toBe("completed");
    expect(fixture.sessions.getSession(started.tabId!).snapshot().recentOutput).toContain("FORGE_FIXTURE_FINAL_RESPONSE");
    const history = await fixture.workflow.workerHistory(started.id);
    expect(history).toMatchObject({ tabId: started.tabId, screen: { data: expect.stringContaining("FORGE_FIXTURE_FINAL_RESPONSE") } });
    expect(await new ForgeRuntime(fixture.runtimeDependencies).workerHistory(started.id)).toEqual(history);
    expect(fixture.factory.processes).toHaveLength(1);
    expect((await fixture.worker(started.id)).status).toBe(kind === "issue" ? "awaiting_review" : "completed");
    expect(fixture.gitPushes).toHaveLength(kind === "issue" ? 1 : 0);
    expect(fixture.provider.submissions).toHaveLength(kind === "review" ? 1 : 0);
    if (kind === "issue") {
      await fixture.workflow.pause(started.id);
      expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", tabId: started.tabId });
      expect(() => assertTerminalMigrationSafe({ dataDir: fixture.dataDir })).not.toThrow();
    }
  }, 20_000);

  it("reaps an owned detached child before publishing a successfully completed turn", async () => {
    vi.stubEnv("FORGE_FIXTURE_OWNED_CHILD", "true");
    const fixture = await LifecycleFixture.create();
    const worker = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(worker);
    expect(receipt.ownedChildPid).toEqual(expect.any(Number));
    expect(await processIsRunning(receipt.ownedChildPid!)).toBe(true);
    const publish = fixture.workflowDependencies.runtime.publishBranch.bind(fixture.workflowDependencies.runtime);
    const publishing = vi.spyOn(fixture.workflowDependencies.runtime, "publishBranch").mockImplementation(async (...args) => {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      expect(await processIsRunning(receipt.ownedChildPid!)).toBe(false);
      return publish(...args);
    });
    await fixture.workflow.poll();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "awaiting_review" });
    expect(publishing).toHaveBeenCalledOnce();
    expect(fixture.gitPushes).toHaveLength(1);
  }, 20_000);

  it.each([
    [17, "failed", "Terminal exited with code 17."],
    [0, "completed", "Terminal exited cleanly."]
  ] as const)("fails promptly when exit code %s arrives before session registration without a report", async (exitCode, status, statusMessage) => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.startIssueThatExitsBeforeRegistration(exitCode);
    const terminal = fixture.factory.processes[0]!;
    await expect(new Promise(resolve => terminal.onExit(resolve))).resolves.toEqual({ exitCode });

    expect(fixture.sessions.getTab(started.tabId!)).toMatchObject({ status, statusMessage });
    expect(fixture.sessions.getSession(started.tabId!).snapshot()).toMatchObject({ status, statusMessage });
    expect(fixture.workflowDependencies.runtime.isActive(started.tabId!)).toBe(false);
    expect(await fixture.reports.read(started.attemptId!)).toBeUndefined();
    await fixture.workflow.poll();

    expect(await fixture.worker(started.id)).toMatchObject({ status: "failed", error: expect.stringContaining("without successful native turn completion or a completion report") });
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(1);
    const history = await fixture.workflow.workerHistory(started.id);
    expect(history).toMatchObject({ tabId: started.tabId, screen: { data: expect.stringContaining("FORGE_FIXTURE_EARLY_EXIT") } });
    expect(await new ForgeRuntime(fixture.runtimeDependencies).workerHistory(started.id)).toEqual(history);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    expect(await fixture.sessionRequests("thread/inject_items")).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(1);
    await expect(terminal.terminate()).resolves.toBeUndefined();
    expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    expect(fixture.gitPushes).toEqual([]);
  }, 15_000);

  it("publishes an issue after the coding process exits normally before Forge reads its report", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started);
    await fixture.exitAssistantNormally(receipt, fixture.factory.processes[0]!);

    expect(fixture.sessions.getTab(started.tabId!)).toMatchObject({ status: "completed", ownerPluginId: "forge" });
    await fixture.workflow.poll();

    const published = await fixture.worker(started.id);
    expect(published).toMatchObject({ status: "awaiting_review", headSha: receipt.headSha, changeNumber: 7 });
    expect(fixture.sessions.getTab(started.tabId!).status).toBe("completed");
    expect(await git(fixture.origin, "rev-parse", published.branch!)).toBe(receipt.headSha);
    const manifest = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "forge-workers", "tabs", `${started.tabId}.json`), "utf8"));
    expect(manifest.quiescent).toBe(true);
    await expectMissing(receipt.reportPath, receipt.contextPath);
  }, 15_000);

  it("publishes and reviews the declared commit while preserving working files and the index through merge and restart", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    const checkout = started.worktreePath!;
    const diagnostics = Buffer.from([0, 255, 128, 10, 13, 0, 42]);
    const ignored = Buffer.from([255, 0, 1, 2, 3]);
    const tracked = Buffer.from("Retained working notes\n");
    const staged = "Intentionally staged notes\n";
    await fs.mkdir(path.join(checkout, "debug_tooling"));
    await fs.writeFile(path.join(checkout, "debug_tooling", "diagnostics.bin"), diagnostics);
    await fs.writeFile(path.join(checkout, "README.md"), staged);
    await git(checkout, "add", "--", "README.md");
    await fs.writeFile(path.join(checkout, "README.md"), tracked);
    await fs.mkdir(path.join(checkout, ".git", "info"), { recursive: true });
    await fs.appendFile(path.join(checkout, ".git", "info", "exclude"), "\nignored-diagnostics.bin\n");
    await fs.writeFile(path.join(checkout, "ignored-diagnostics.bin"), ignored);
    const status = await git(checkout, "status", "--porcelain=v1", "--untracked-files=all");
    await declareHandoff(implementation, { headSha: implementation.headSha, status: "ready", retainedPaths: ["README.md", "debug_tooling/diagnostics.bin"], details: "The committed implementation is complete; preserve staged and working research notes and binary diagnostics." });

    await fixture.workflow.poll();
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(implementation.headSha);
    const reviewer = await fixture.runningWorker("review");
    const reviewed = await fixture.completedAssistantTurn(reviewer);
    expect(reviewed.localReview).toMatchObject({ headSha: implementation.headSha });
    expect(reviewed.localReview!.diff).toContain("diff --git a/solution.txt b/solution.txt");
    expect(reviewed.localReview!.diff).not.toContain("README.md");
    expect(reviewed.localReview!.diff).not.toContain("diagnostics");
    await fixture.workflow.poll();

    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ headSha: implementation.headSha, event: "approve" })]);
    expect(fixture.provider.merges).toEqual([implementation.headSha]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(implementation.headSha);
    expect(await git(fixture.origin, "show", `${implementation.headSha}:README.md`)).toBe("Fixture project");
    const retained = await fixture.worker(started.id);
    expect(retained).toMatchObject({ status: "completed", headSha: implementation.headSha, retainedWorkspace: { worktreePath: checkout, retainedPaths: ["README.md", "ignored-diagnostics.bin"] } });
    expect(retained.worktreePath).toBeUndefined();
    expect(retained.error).toBeUndefined();
    expect(retained.mergeAttempted).toBeUndefined();
    expect(() => assertTerminalMigrationSafe({ dataDir: fixture.dataDir })).not.toThrow();
    await expectMissing(reviewer.worktreePath!, implementation.reportPath, implementation.contextPath);
    expect(fixture.sessions.listTabs()).toEqual([]);

    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", retainedWorkspace: retained.retainedWorkspace });
    expect((await fixture.worker(started.id)).worktreePath).toBeUndefined();
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    const chunks: Buffer[] = [];
    for await (const chunk of await archive.fileStream(manifest!.archiveId, "debug_tooling/diagnostics.bin")) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(diagnostics);
    expect(await fs.readFile(path.join(checkout, "ignored-diagnostics.bin"))).toEqual(ignored);
    expect(await fs.readFile(path.join(checkout, "README.md"))).toEqual(tracked);
    expect((await execute("git", ["show", ":README.md"], { cwd: checkout })).stdout).toBe(staged);
    expect(await git(checkout, "status", "--porcelain=v1", "--untracked-files=all")).toBe(status.split("\n").filter(entry => !entry.endsWith("debug_tooling/diagnostics.bin")).join("\n"));
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(implementation.headSha);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(2);
  }, 20_000);

  it.each(["skip-worktree", "assume-unchanged", "ignored submodule"] as const)("retains %s contents omitted by status through merge, cleanup and restart", async hidden => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    const checkout = started.worktreePath!;
    const submodule = path.join(checkout, "dependency");
    if (hidden === "ignored submodule") {
      await git(checkout, "init", "-b", "main", submodule);
      await fs.writeFile(path.join(submodule, ".gitignore"), "diagnostics.bin\n");
      await git(submodule, "add", ".gitignore");
      await git(submodule, "-c", "user.name=Forge Fixture", "-c", "user.email=forge-fixture@example.invalid", "commit", "-m", "TEST: dependency");
      await fs.writeFile(path.join(checkout, ".gitmodules"), '[submodule "dependency"]\n\tpath = dependency\n\turl = https://example.invalid/dependency.git\n');
      await git(checkout, "add", "dependency", ".gitmodules");
      await git(checkout, "commit", "-m", "TEST: committed dependency");
    }
    const intended = await git(checkout, "rev-parse", "HEAD");
    await declareHandoff(implementation, { headSha: intended, status: "ready", retainedPaths: [], details: "The committed implementation is complete." });
    await fixture.workflow.poll();
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(intended);

    const retainedPath = hidden === "ignored submodule" ? "dependency" : "README.md";
    const file = hidden === "ignored submodule" ? path.join(submodule, "diagnostics.bin") : path.join(checkout, retainedPath);
    const bytes = Buffer.from([0, 255, 128, 13, 10, 0, 42]);
    if (hidden !== "ignored submodule") await git(checkout, "update-index", `--${hidden}`, "--", retainedPath);
    await fs.writeFile(file, bytes);
    expect(await git(checkout, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching")).toBe("");
    const indexPath = path.join(checkout, ".git", "index");
    const index = await fs.readFile(indexPath);
    const submoduleIndex = hidden === "ignored submodule" ? await fs.readFile(path.join(submodule, ".git", "index")) : undefined;
    const flags = await git(checkout, "ls-files", "-v", "--stage", "-z");
    await fixture.workflowDependencies.runtime.verifyPublishedWorkspace({ id: started.id, repositoryPath: started.repositoryPath!, worktreePath: checkout, branch: started.branch! }, intended);

    const reviewer = await fixture.runningWorker("review");
    const reviewed = await fixture.completedAssistantTurn(reviewer);
    expect(reviewed.localReview).toMatchObject({ headSha: intended });
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([intended]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(intended);
    const retained = { worktreePath: checkout, retainedPaths: [retainedPath] };
    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", headSha: intended, retainedWorkspace: retained });

    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    const completed = await fixture.worker(started.id);
    expect(completed).toMatchObject({ status: "completed", retainedWorkspace: retained });
    expect(completed.worktreePath).toBeUndefined();
    expect(completed.error).toBeUndefined();
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(await fs.readFile(indexPath)).toEqual(index);
    if (submoduleIndex) expect(await fs.readFile(path.join(submodule, ".git", "index"))).toEqual(submoduleIndex);
    expect(await git(checkout, "ls-files", "-v", "--stage", "-z")).toBe(flags);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(intended);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(2);
  }, 20_000);

  it("resumes an interrupted dirty handoff after restart without repeating execution or publication", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started);
    const diagnostics = Buffer.from([0, 255, 1, 2, 128]);
    const diagnosticsPath = path.join(started.worktreePath!, "diagnostics.bin");
    await fs.writeFile(diagnosticsPath, diagnostics);
    await declareHandoff(receipt, { headSha: receipt.headSha, status: "ready", retainedPaths: ["diagnostics.bin"], details: "The implementation is complete; retain diagnostic bytes." });
    const create = fixture.provider.createChangeRequest.bind(fixture.provider);
    const creating = vi.spyOn(fixture.provider, "createChangeRequest").mockImplementation(async input => {
      await create(input);
      throw new Error("Connection interrupted after creating the change request.");
    });
    await fixture.workflow.poll();
    const interrupted = await fixture.worker(started.id);
    expect(interrupted).toMatchObject({ status: "failed", publicationState: "uncertain", pendingPublication: { headSha: receipt.headSha, handoff: { headSha: receipt.headSha, retainedPaths: ["diagnostics.bin"] } } });
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(receipt.headSha);

    await fixture.restartWorkflow();
    await fixture.workflow.resume(started.id, fixture.placement);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_review", headSha: receipt.headSha, changeNumber: 7 });
    expect((await fixture.worker(started.id)).pendingPublication).toBeUndefined();
    expect(await fs.readFile(diagnosticsPath)).toEqual(diagnostics);
    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(creating).toHaveBeenCalledOnce();
    expect(fixture.factory.processes).toHaveLength(1);
    expect(fixture.gitPushes).toHaveLength(1);
  }, 20_000);

  it("recovers an absent request after DNS failure through the saved native turn and owned remote branch", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started);
    const diagnosticsPath = path.join(started.worktreePath!, "diagnostics.bin");
    const diagnostics = Buffer.from([0, 255, 128, 1]);
    await fs.writeFile(diagnosticsPath, diagnostics);
    await declareHandoff(receipt, { headSha: receipt.headSha, status: "ready", retainedPaths: ["diagnostics.bin"], details: "Implementation validated; retain diagnostic bytes." });
    const failures = new ForgeRequestFailures(repository, "worker", "/repos/fixture/cloudx/pulls", "POST", "request");
    const dns = failures.transport(new TypeError("fetch failed", { cause: Object.assign(new Error("private DNS information"), { code: "EAI_AGAIN" }) }), new AbortController().signal, true);
    const creating = vi.spyOn(fixture.provider, "createChangeRequest").mockRejectedValueOnce(dns);
    await fixture.workflow.poll();
    const interrupted = await fixture.worker(started.id);
    expect(interrupted).toMatchObject({ status: "failed", publicationState: "uncertain", publicationFailure: { failure: "connection", causeCodes: ["EAI_AGAIN"], dispatch: "unknown" } });
    expect(interrupted.publicationFailure).not.toHaveProperty("httpStatus");
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(receipt.headSha);
    const status = await git(started.worktreePath!, "status", "--porcelain=v1", "--untracked-files=all");

    await fixture.restartWorkflow();
    await fixture.workflow.resume(started.id, fixture.placement);
    expect(creating).toHaveBeenCalledTimes(1);
    const checked = await fixture.workflow.recoverPublication(started.id, { action: "reconcile" }, fixture.placement);
    expect(checked.publicationRecovery).toMatchObject({ phase: "absent", headSha: receipt.headSha });
    await fixture.restartWorkflow();
    const ready = await fixture.workflow.recoverPublication(started.id, { action: "create", recoveryId: checked.publicationRecovery!.id }, fixture.placement);
    expect(ready).toMatchObject({ status: "awaiting_review", headSha: receipt.headSha, changeNumber: 7, publicationRecovery: { phase: "adopted" } });
    expect(ready.completion).toEqual(interrupted.completion);
    expect(ready.publicationFailure).toEqual(interrupted.publicationFailure);
    expect(await fs.readFile(diagnosticsPath)).toEqual(diagnostics);
    expect(await git(started.worktreePath!, "status", "--porcelain=v1", "--untracked-files=all")).toBe(status);
    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(creating).toHaveBeenCalledTimes(2);
    expect(fixture.factory.processes).toHaveLength(1);
    expect(fixture.gitPushes).toHaveLength(1);
  }, 20_000);

  it.each(["unfinished implementation", "undeclared working files"] as const)("continues %s in one new attempt while preserving prior work", async reason => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const first = await fixture.completedAssistantTurn(started);
    const checkout = started.worktreePath!;
    const solution = path.join(checkout, "solution.txt");
    const notes = Buffer.from([0, 1, 255, 128]);
    await fs.writeFile(solution, "Unfinished implementation\n");
    await fs.writeFile(path.join(checkout, "research.bin"), notes);
    if (reason === "unfinished implementation")
      await declareHandoff(first, { headSha: first.headSha, status: "needs_work", retainedPaths: ["solution.txt", "research.bin"], details: "Finish the solution and validate it before publishing." });
    await fixture.workflow.poll();
    const blocked = await fixture.worker(started.id);
    expect(blocked).toMatchObject({ status: "failed", completion: { continuationRequired: expect.stringContaining("Continue with message") } });
    expect(blocked.pendingPublication).toBeUndefined();
    expect(await fixture.reports.read(started.attemptId!)).toBeDefined();
    expect(fixture.gitPushes).toEqual([]);
    expect(fixture.provider.changes.size).toBe(0);

    await fixture.restartWorkflow();
    const message = "Finish the solution, commit only the implementation, and retain research.bin in the handoff.";
    const continued = await fixture.workflow.continueWorker(started.id, message, fixture.placement);
    expect(continued).toMatchObject({ id: started.id, status: "running", worktreePath: checkout });
    expect(continued.attemptId).not.toBe(started.attemptId);
    const second = await fixture.completedAssistantTurn(continued);
    expect(second.context).toMatchObject({ manualContinuation: { message, previousError: expect.stringContaining("Continue with message") } });
    expect(await fs.readFile(solution, "utf8")).toBe("Unfinished implementation\n");
    expect(await fs.readFile(path.join(checkout, "research.bin"))).toEqual(notes);
    await fs.writeFile(solution, "Completed implementation\n");
    await git(checkout, "add", "--", "solution.txt");
    await git(checkout, "commit", "-m", "FIX: complete the retained implementation");
    const headSha = await git(checkout, "rev-parse", "HEAD");
    await declareHandoff(second, { headSha, status: "ready", retainedPaths: ["research.bin"], details: "Implementation completed and committed; retain research bytes." });
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_review", headSha });
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(headSha);
    expect(await fs.readFile(path.join(checkout, "research.bin"))).toEqual(notes);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
  }, 20_000);

  it("retains a normally exited reviewer until Forge verifies termination and saves its draft", async () => {
    const fixture = await LifecycleFixture.create();
    const headSha = await fixture.seedReview();
    const started = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started);
    await fixture.exitAssistantNormally(receipt, fixture.factory.processes[0]!);

    expect(fixture.sessions.getTab(started.tabId!)).toMatchObject({ status: "completed", ownerPluginId: "forge" });
    await fixture.workflow.poll();

    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", worktreePath: started.worktreePath, draft: { id: started.attemptId, status: "draft", headSha } });
    expect(fixture.sessions.getTab(started.tabId!).status).toBe("completed");
    expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    expect((await fs.stat(receipt.sessionPath!)).isFile()).toBe(true);
    await fixture.expectFinishedAttempt(receipt);
    expect(fixture.factory.processes).toHaveLength(1);
  }, 15_000);

  it("recovers lost terminal ownership without a clean workflow shutdown and resumes the same dirty checkout", async () => {
    const fixture = await LifecycleFixture.create({ largeOutput: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    expect(started.status, started.error).toBe("running");
    const checkout = await fs.stat(started.worktreePath!);
    await fs.writeFile(path.join(started.worktreePath!, "README.md"), "Unfinished tracked change\n");
    await fs.writeFile(path.join(started.worktreePath!, "unfinished.txt"), "Untracked work\n");
    const tabManifest = path.join(fixture.dataDir, "forge-workers", "tabs", `${started.tabId}.json`);
    const ownership = JSON.parse(await fs.readFile(tabManifest, "utf8"));
    expect(ownership).toMatchObject({ closed: false, quiescent: false, execution: { executionId: expect.any(String), bootId: expect.any(String) } });
    await expect(fixture.sessions.restartTab(started.tabId!)).rejects.toThrow("Resume the worker through Forge");
    expect(fixture.sessions.getSession(started.tabId!).snapshot().status).not.toBe("stopped");
    const providerCalls = fixture.providerRoles.length;
    const gitCalls = fixture.gitAccessRoles.length;

    // Reconstruct while the original supervisor is still alive: no dispose/pause/stop.
    await fixture.loseTerminalRegistry();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("still alive") });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await fixture.workflow.resume(started.id, fixture.placement)).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("still alive") });
    }
    expect(fixture.factory.processes).toHaveLength(1);
    expect(fixture.providerRoles).toHaveLength(providerCalls);
    expect(fixture.gitAccessRoles).toHaveLength(gitCalls);

    // Only the supervisor records completion; Forge never records a clean stop.
    await fixture.factory.processes[0]!.terminate();
    expect(JSON.parse(await fs.readFile(tabManifest, "utf8"))).toMatchObject({ closed: false, quiescent: false });
    await fixture.loseTerminalRegistry();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", attemptId: started.attemptId, worktreePath: started.worktreePath });
    expect(JSON.parse(await fs.readFile(tabManifest, "utf8"))).toMatchObject({ closed: true, quiescent: true });
    await fixture.loseTerminalRegistry();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused" });
    expect(fixture.factory.processes).toHaveLength(1);
    expect(await fs.readFile(path.join(started.worktreePath!, "README.md"), "utf8")).toBe("Unfinished tracked change\n");
    expect(await fs.readFile(path.join(started.worktreePath!, "unfinished.txt"), "utf8")).toBe("Untracked work\n");
    expect((await fs.stat(started.worktreePath!)).ino).toBe(checkout.ino);
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    expect(resumed).toMatchObject({ status: "running", worktreePath: started.worktreePath });
    expect(resumed.tabId).not.toBe(started.tabId);
    expect(fixture.factory.processes).toHaveLength(2);
    await fixture.workflow.pause(resumed.id);
  }, 20_000);

  it("cleans a paused worker after log rotation and a server restart", async () => {
    const fixture = await LifecycleFixture.create({ largeOutput: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    expect(started.status, started.error).toBe("running");
    const contextPath = fixture.sessions.getTab(started.tabId!).contextPath!;
    const originalFile = await fs.open(contextPath, "r");
    try {
      const original = await originalFile.stat({ bigint: true });
      fixture.factory.processes[0]!.write("emit fixture output\n");
      const receipt = await fixture.completedAssistantTurn(started);
      await fixture.workflow.pause(started.id);
      const history = await fixture.workflow.workerHistory(started.id);
      expect(history).toMatchObject({ tabId: started.tabId, screen: { data: expect.stringContaining("FORGE_FIXTURE_REPORT_READY") } });
      expect(fixture.factory.processes).toHaveLength(1);
      const rotated = await fs.stat(contextPath, { bigint: true });
      expect(rotated.ino).not.toBe(original.ino);
      expect(rotated.size).toBeLessThanOrEqual(64_000n);
      expect(await fs.readFile(contextPath, "utf8")).toContain("Trimmed to the latest 64000 bytes");
      await fixture.workflow.dispose();
      await fixture.sessions.dispose();
      const restarted = new ForgeRuntime(fixture.runtimeDependencies);
      expect((await restarted.recover(started.id)).tabIds).toEqual([started.tabId]);
      await restarted.close(started.tabId!);
      expect(await restarted.workerHistory(started.id)).toEqual(history);
      expect(fixture.factory.processes).toHaveLength(1);
      await expectMissing(path.dirname(contextPath));
      await fixture.expectRetiredConversationView(receipt);
      expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    } finally {
      await originalFile.close();
    }
  }, 20_000);

  it("blocks an issue for a different configured repository and resumes the retained checkout after settings are restored", async () => {
    const fixture = await LifecycleFixture.create();
    await fixture.config.update({ plugins: { forge: { projectPath: "fixture/other" } } });
    const blocked = await fixture.workflow.startIssue(repository, 1, fixture.placement);

    expect(fixture.factory.processes).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(blocked).toMatchObject({ status: "failed", error: expect.stringContaining("must match the current Forge settings") });
    expect(blocked.tabId).toBeUndefined();
    expect(await fixture.workspaceRecord(blocked.id)).toMatchObject({ launchPending: false });
    const checkout = await fs.stat(blocked.worktreePath!);
    expect(await git(blocked.worktreePath!, "status", "--porcelain")).toBe("");
    await expectMissing(path.join(fixture.dataDir, "codex-launches"), path.join(blocked.worktreePath!, "solution.txt"));
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);

    await fixture.config.update({ plugins: { forge: { ...repository } } });
    const resumed = await fixture.workflow.resume(blocked.id, fixture.placement);
    expect(resumed).toMatchObject({ id: blocked.id, status: "running", worktreePath: blocked.worktreePath });
    expect((await fs.stat(resumed.worktreePath!)).ino).toBe(checkout.ino);
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect(receipt.trustedProjectPath).toBe(await fs.realpath(blocked.worktreePath!));
    expect(fixture.sessions.getSession(resumed.tabId!).snapshot().recentOutput).not.toContain("Do you trust the contents of this directory?");
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
    await fixture.workflow.pause(resumed.id);
  }, 15_000);

  it("blocks an issue resume after repository settings change and preserves unfinished work until they are restored", async () => {
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    await fixture.completedAssistantTurn(started, false);
    await fixture.workflow.pause(started.id);
    const unfinished = path.join(started.worktreePath!, "unfinished.txt");
    await fs.writeFile(unfinished, "Retain unfinished issue work.\n");
    const head = await git(started.worktreePath!, "rev-parse", "HEAD");
    await fixture.config.update({ plugins: { forge: { projectPath: "fixture/other" } } });

    const blocked = await fixture.workflow.resume(started.id, fixture.placement);

    expect(blocked).toMatchObject({ id: started.id, status: "failed", worktreePath: started.worktreePath, error: expect.stringContaining("must match the current Forge settings") });
    expect(blocked.tabId).toBeUndefined();
    expect(fixture.factory.processes).toHaveLength(1);
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(await fixture.workspaceRecord(started.id)).toMatchObject({ launchPending: false });
    expect(await fs.readFile(unfinished, "utf8")).toBe("Retain unfinished issue work.\n");
    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(head);

    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "false");
    await fixture.config.update({ plugins: { forge: { ...repository } } });
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    expect(resumed).toMatchObject({ id: started.id, status: "running", worktreePath: started.worktreePath });
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect(receipt.trustedProjectPath).toBe(await fs.realpath(started.worktreePath!));
    expect(await fs.readFile(unfinished, "utf8")).toBe("Retain unfinished issue work.\n");
    await fixture.workflow.pause(resumed.id);
  }, 15_000);

  it("automatically trusts an issue checkout without a saved repository approval", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    expect(started.status, started.error).toBe("running");
    const receipt = await fixture.completedAssistantTurn(started);
    expect(fixture.config.getPluginConfig("forge")).not.toHaveProperty("trustedRepository");
    expect(await fs.readFile(path.join(started.worktreePath!, "solution.txt"), "utf8")).toBe("Issue resolved\n");
    expect(fixture.sessions.getSession(started.tabId!).snapshot().recentOutput).not.toContain("Do you trust the contents of this directory?");
    await fixture.workflow.pause(started.id);
    expect(await processIsRunning(receipt.pid)).toBe(false);
  }, 15_000);

  it("automatically trusts a review checkout without a saved repository approval", async () => {
    const fixture = await LifecycleFixture.create();
    const headSha = await fixture.seedReview();
    const started = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    expect(started.status, started.error).toBe("running");
    const receipt = await fixture.completedAssistantTurn(started);
    expect(fixture.config.getPluginConfig("forge")).not.toHaveProperty("trustedRepository");
    expect((await fixture.nativeStarts()).sort()).toEqual(["app-server", "app-server", "tui"]);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", draft: { headSha } });
    expect(fixture.provider.submissions).toEqual([]);
    await fixture.expectFinishedAttempt(receipt);
  }, 20_000);

  it("resumes the retained reviewer at the current head after proved no-dispatch preparation failure", async () => {
    const fixture = await LifecycleFixture.create();
    const originalHead = await fixture.seedReview();
    const conversations = new ForgeReviewConversation(fixture.dataDir, fixture.sessions);
    let preparingTabId!: string;
    const failure = Object.assign(new Error("Fixture preparation failed before process dispatch."), { code: "EIO" });
    vi.spyOn(conversations, "prepare").mockImplementationOnce(async launch => {
      preparingTabId = launch.tabId;
      const ownership = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "forge-workers", "tabs", `${launch.tabId}.json`), "utf8"));
      expect(ownership).toMatchObject({ tabId: launch.tabId, closed: false, quiescent: false, preparationExecutions: [] });
      expect(ownership.execution).toBeUndefined();
      throw failure;
    });
    fixture.runtimeDependencies.reviewConversations = conversations;
    await fixture.workflow.dispose();
    fixture.workflow = new ForgeWorkflowService({ ...fixture.workflowDependencies, runtime: new ForgeRuntime(fixture.runtimeDependencies) });
    await fixture.workflow.dashboard();

    const failed = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const checkout = await fs.stat(failed.worktreePath!);
    expect(failed).toMatchObject({ status: "failed", headSha: originalHead });
    expect(failed.executionFailures?.launch?.causes).toContainEqual(expect.objectContaining({ code: "EIO" }));
    expect(failed.executionFailures?.cleanup).toBeUndefined();
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(fixture.factory.processes).toEqual([]);
    expect(await fixture.nativeStarts()).toEqual([]);
    expect(JSON.parse(await fs.readFile(path.join(fixture.dataDir, "forge-workers", "tabs", `${preparingTabId}.json`), "utf8")))
      .toMatchObject({ closed: true, quiescent: true, preparationExecutions: [] });
    expect(await fixture.workspaceRecord(failed.id)).toMatchObject({ launchPending: false });

    const currentHead = await fixture.advanceReview("The current request head still requires review.\n");
    const resumed = await fixture.workflow.resume(failed.id, fixture.placement);
    expect(resumed).toMatchObject({ id: failed.id, status: "running", worktreePath: failed.worktreePath, headSha: currentHead });
    expect(resumed.attemptId).not.toBe(failed.attemptId);
    expect((await fs.stat(resumed.worktreePath!)).ino).toBe(checkout.ino);
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect(receipt.headSha).toBe(currentHead);
    await fixture.workflow.poll();
    expect(await fixture.worker(failed.id)).toMatchObject({ status: "completed", draft: { headSha: currentHead } });
    expect((await fixture.workflow.dashboard()).workers.filter(worker => worker.kind === "review")).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(1);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    expect(fixture.provider.submissions).toEqual([]);
  }, 20_000);

  it("holds a failed unpublished reviewer preparation until its exact supervisor confirms termination", async () => {
    const fixture = await LifecycleFixture.create();
    await fixture.seedReview();
    const conversations = new ForgeReviewConversation(fixture.dataDir, fixture.sessions);
    let preparingTabId!: string;
    let preparation: ReturnType<typeof startUnpublishedPreparation> | undefined;
    let executionDirectory!: string;
    vi.spyOn(conversations, "prepare").mockImplementationOnce(async launch => {
      preparingTabId = launch.tabId;
      preparation = startUnpublishedPreparation(fixture.sessions, {
        ...launch, command: process.execPath, configurationArgs: ["-e", "setInterval(() => {}, 1000)"],
      });
      await preparation.transport;
      const ownership = JSON.parse(await fs.readFile(path.join(fixture.dataDir, "forge-workers", "tabs", `${launch.tabId}.json`), "utf8"));
      expect(ownership.execution).toBeUndefined();
      expect(ownership.preparationExecutions).toHaveLength(1);
      executionDirectory = ownership.preparationExecutions[0].directory;
      throw new PluginSessionOwnershipError("Fixture preparation failed while its supervised helper remains active.", {
        cause: Object.assign(new Error("Fixture native preparation failure."), { code: "EIO" }),
      });
    });
    fixture.runtimeDependencies.reviewConversations = conversations;
    await fixture.workflow.dispose();
    fixture.workflow = new ForgeWorkflowService({ ...fixture.workflowDependencies, runtime: new ForgeRuntime(fixture.runtimeDependencies) });
    await fixture.workflow.dashboard();
    try {
      const failed = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
      expect(failed).toMatchObject({ status: "cleanup_failed", executionFailures: { cleanup: { recovery: "wait" } } });
      expect(failed.executionFailures?.launch?.causes).toContainEqual(expect.objectContaining({ code: "EIO" }));
      expect(fixture.sessions.getTab(preparingTabId)).toMatchObject({ status: "failed", ownerPluginId: "forge" });
      expect(fixture.sessions.listTabs()).toEqual([]);
      expect(fixture.factory.processes).toEqual([]);
      const ready = JSON.parse(await fs.readFile(path.join(executionDirectory, "ready.json"), "utf8"));
      expect(ready.owner).toEqual({ workerId: failed.id, attemptId: failed.attemptId, tabId: preparingTabId });
      expect(await processIsRunning(ready.pid)).toBe(true);
      expect(await fixture.workflow.resume(failed.id, fixture.placement)).toMatchObject({ status: "cleanup_failed" });
      expect(fixture.factory.processes).toEqual([]);
      expect(await fixture.nativeStarts()).toEqual([]);

      await preparation!.terminate();
      const complete = JSON.parse(await fs.readFile(path.join(executionDirectory, "complete.json"), "utf8"));
      expect(complete).toMatchObject({ owner: ready.owner, executionId: ready.executionId, pid: ready.pid, started: ready.started });
      const currentHead = await fixture.advanceReview("Review the new head only after preparation termination.\n");
      const resumed = await fixture.workflow.resume(failed.id, fixture.placement);
      expect(resumed).toMatchObject({ id: failed.id, status: "running", worktreePath: failed.worktreePath, headSha: currentHead });
      expect(() => fixture.sessions.getTab(preparingTabId)).toThrow();
      expect(JSON.parse(await fs.readFile(path.join(fixture.dataDir, "forge-workers", "tabs", `${preparingTabId}.json`), "utf8")))
        .toMatchObject({ closed: true, quiescent: true });
      const receipt = await fixture.completedAssistantTurn(resumed);
      expect(receipt.headSha).toBe(currentHead);
      await fixture.workflow.poll();
      expect(await fixture.worker(failed.id)).toMatchObject({ status: "completed", draft: { headSha: currentHead } });
      expect((await fixture.workflow.dashboard()).workers.filter(worker => worker.kind === "review")).toHaveLength(1);
      expect(fixture.factory.processes).toHaveLength(1);
      expect(fixture.provider.submissions).toEqual([]);
    } finally { await preparation?.terminate(); }
  }, 20_000);

  it("blocks a reviewer for a different configured repository and resumes after settings are restored", async () => {
    const fixture = await LifecycleFixture.create();
    await fixture.config.update({ plugins: { forge: { projectPath: "fixture/other" } } });
    const headSha = await fixture.seedReview();
    const blocked = await fixture.workflow.startReview(repository, 7, false, fixture.placement);

    expect(await fixture.nativeStarts()).toEqual([]);
    expect(fixture.factory.processes).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(blocked).toMatchObject({ status: "failed", error: expect.stringContaining("must match the current Forge settings") });
    expect(blocked.tabId).toBeUndefined();
    const checkout = await fs.stat(blocked.worktreePath!);
    expect(await git(blocked.worktreePath!, "rev-parse", "HEAD")).toBe(headSha);
    expect(await git(blocked.worktreePath!, "status", "--porcelain")).toBe("");
    expect(await fixture.sessionRequests("thread/start")).toEqual([]);
    expect(await fixture.workspaceRecord(blocked.id)).toMatchObject({ launchPending: false });
    expect((await fixture.workspaceRecord(blocked.id)).reviewConversation).toBeUndefined();
    await expectMissing(path.join(fixture.dataDir, "codex-launches"), path.join(blocked.worktreePath!, ".codex"));
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);

    await fixture.config.update({ plugins: { forge: { ...repository } } });
    const resumed = await fixture.workflow.resume(blocked.id, fixture.placement);
    expect(resumed).toMatchObject({ id: blocked.id, worktreePath: blocked.worktreePath, headSha });
    expect((await fs.stat(resumed.worktreePath!)).ino).toBe(checkout.ino);
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect((await fixture.nativeStarts()).sort()).toEqual(["app-server", "app-server", "tui"]);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    await fixture.workflow.poll();
    expect(await fixture.worker(blocked.id)).toMatchObject({ status: "completed", draft: { headSha } });
    expect(fixture.provider.submissions).toEqual([]);
    await fixture.expectFinishedAttempt(receipt);
  }, 20_000);

  it("preserves a reviewer conversation when repository settings change and resumes after they are restored", async () => {
    const fixture = await LifecycleFixture.create();
    await fixture.seedReview();
    const first = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const firstReceipt = await fixture.completedAssistantTurn(first);
    await fixture.workflow.poll();
    const firstDraft = (await fixture.worker(first.id)).draft!;
    const conversation = await fs.readFile(firstReceipt.sessionPath!, "utf8");
    const binding = (await fixture.workspaceRecord(first.id)).reviewConversation;
    const starts = await fixture.nativeStarts();
    const views = await fs.readdir(path.join(fixture.dataDir, "codex-launches"));
    const checkout = await fs.stat(first.worktreePath!);
    const nextHead = await fixture.advanceReview("Documented after the first review.\n");
    await fixture.config.update({ plugins: { forge: { projectPath: "fixture/other" } } });

    const blocked = await fixture.workflow.startReview(repository, 7, false, fixture.placement);

    expect(await fixture.nativeStarts()).toEqual(starts);
    expect(fixture.factory.processes).toHaveLength(1);
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(blocked).toMatchObject({ id: first.id, status: "failed", worktreePath: first.worktreePath, headSha: nextHead, reviewHistory: [firstDraft], error: expect.stringContaining("must match the current Forge settings") });
    expect(await git(blocked.worktreePath!, "status", "--porcelain")).toBe("");
    expect((await fs.stat(blocked.worktreePath!)).ino).toBe(checkout.ino);
    expect(await fs.readFile(firstReceipt.sessionPath!, "utf8")).toBe(conversation);
    expect(await fs.readdir(path.join(fixture.dataDir, "codex-launches"))).toEqual(views);
    expect(await fixture.workspaceRecord(first.id)).toMatchObject({ launchPending: false, reviewConversation: binding });
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
    await fixture.expectFinishedAttempt(firstReceipt);

    await fixture.config.update({ plugins: { forge: { ...repository } } });
    const resumed = await fixture.workflow.resume(first.id, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(resumed);
    expect(resumed).toMatchObject({ id: first.id, worktreePath: first.worktreePath, headSha: nextHead, reviewHistory: [firstDraft] });
    expect(receipt.resumedSessionId).toBe(firstReceipt.sessionId);
    expect(receipt.sessionPath).toBe(firstReceipt.sessionPath);
    expect(receipt.previousMessages).toEqual([
      ...firstReceipt.previousMessages!,
      { role: "user", content: firstReceipt.args.at(-1) },
      { role: "assistant", content: expect.stringContaining("The return value needs documentation.") },
    ]);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    expect(await fixture.sessionRequests("thread/inject_items")).toHaveLength(1);
    await fixture.workflow.poll();
    expect(await fixture.worker(first.id)).toMatchObject({ status: "completed", reviewHistory: [firstDraft], draft: { headSha: nextHead } });
    expect(fixture.provider.submissions).toEqual([]);
    await fixture.expectFinishedAttempt(firstReceipt);
    await fixture.expectFinishedAttempt(receipt);
  }, 25_000);

  it("publishes an ordinary continuation that merges the target without replacing published history", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const first = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const targetHead = await fixture.advanceMain();
    await git(started.worktreePath!, "fetch", fixture.origin, "main");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_INTEGRATION", "merge");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_TARGET", targetHead);

    const continued = await fixture.workflow.continueWorker(started.id, "Include the current target and address the review feedback.", fixture.placement);
    const second = await fixture.completedAssistantTurn(continued);
    expect(second.args.at(-1)).toContain(first.headSha);
    expect(await git(started.worktreePath!, "merge-base", first.headSha, second.headSha)).toBe(first.headSha);
    expect(await git(started.worktreePath!, "merge-base", targetHead, second.headSha)).toBe(targetHead);
    await fixture.workflow.poll();

    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_review", headSha: second.headSha });
    expect((await fixture.worker(started.id)).completedRewrite).toBeUndefined();
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(second.headSha);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.gitPushes[1]!.some(argument => argument.startsWith("--force") || argument.startsWith("+"))).toBe(false);
    expect(fixture.factory.processes).toHaveLength(2);
  }, 25_000);

  it.each(["blocked", "publishing", "reviewing"] as const)("retires a completed rewrite when its issue closes during %s without blocking other workers", async phase => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const first = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const targetHead = await fixture.advanceMain();
    await git(started.worktreePath!, "fetch", fixture.origin, "main");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_INTEGRATION", "rebase");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_TARGET", targetHead);
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_EVIDENCE", "true");
    const continued = await fixture.workflow.continueWorker(started.id, "Include the current target and retain the validation evidence.", fixture.placement);
    const second = await fixture.completedAssistantTurn(continued);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "failed", completedRewrite: { phase: "blocked" } });
    if (phase !== "blocked") {
      const runGit = fixture.runtimeDependencies.git!;
      let rejectedRewriteDispatches = 0;
      const transport = vi.spyOn(fixture.runtimeDependencies, "git").mockImplementation(async (...args) => {
        if (phase === "publishing" && args[1][0] === "push" && args[1].some(argument => argument.startsWith("--force-with-lease="))) {
          rejectedRewriteDispatches += 1;
          throw new Error("Fixture Git transport rejected the rewrite before dispatch.");
        }
        return runGit(...args);
      });
      const recovered = await fixture.workflow.recoverCompletedRewrite(started.id, {
        attemptId: continued.attemptId!, previousHeadSha: first.headSha, headSha: second.headSha,
      }, fixture.placement);
      transport.mockRestore();
      expect(recovered).toMatchObject({ status: phase === "publishing" ? "failed" : "awaiting_review", completedRewrite: { phase } });
      expect(rejectedRewriteDispatches).toBe(phase === "publishing" ? 1 : 0);
      if (phase === "publishing") {
        const owned = await fixture.workspaceRecord(started.id);
        expect(owned).toMatchObject({ completedRewrite: {
          attemptId: continued.attemptId, previousHeadSha: first.headSha, headSha: second.headSha, confirmed: false,
        } });
        expect(owned.gitPending).not.toBe(true);
      }
    }
    const beforeClosure = await fixture.worker(started.id);
    expect(beforeClosure.completedRewrite).toMatchObject({
      repository, branch: started.branch, changeNumber: 7, attemptId: continued.attemptId,
      previousHeadSha: first.headSha, headSha: second.headSha, handoffDigest: expect.stringMatching(/^[a-f0-9]{64}$/), phase,
    });
    const checkout = started.worktreePath!;
    const unpublished = Buffer.from([0, 255, 1, 128]);
    await fs.writeFile(path.join(checkout, "solution.txt"), "Uncommitted investigation after the completed handoff\n");
    await fs.writeFile(path.join(checkout, "unpublished-notes.bin"), unpublished);
    const workingFiles = await git(checkout, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames");
    fixture.provider.issue.state = "closed";
    fixture.advanceCleanupInterval();

    await fixture.workflow.poll();

    const retired = await fixture.worker(started.id);
    expect(retired, retired.error).toMatchObject({
      status: "completed", completion: beforeClosure.completion,
      completedRewrite: { ...beforeClosure.completedRewrite, phase: "retired" },
      retainedWorkspace: { worktreePath: checkout, retainedPaths: expect.arrayContaining([
        "solution.txt", "unpublished-notes.bin", ...(phase === "reviewing" ? [] : [".git"]),
      ]) },
    });
    expect(retired.error).toBeUndefined();
    expect(retired.worktreePath).toBeUndefined();
    expect(retired.branch).toBeUndefined();
    expect(retired.pendingPublication).toBeUndefined();
    expect((await fixture.store.read()).find(worker => worker.id === started.id)).toMatchObject({
      status: "completed", completion: beforeClosure.completion,
      completedRewrite: retired.completedRewrite, retainedWorkspace: retired.retainedWorkspace,
    });
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(second.headSha);
    for (const commit of [first.headSha, second.headSha])
      expect(await git(checkout, "show", `${commit}:solution.txt`)).toBe("Issue resolved");
    expect(await git(checkout, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")).toBe(workingFiles);
    expect(await fs.readFile(path.join(checkout, "solution.txt"), "utf8")).toBe("Uncommitted investigation after the completed handoff\n");
    expect(await fs.readFile(path.join(checkout, "unpublished-notes.bin"))).toEqual(unpublished);
    if (phase === "reviewing") {
      const evidence = new ForgeCheckoutEvidence(fixture.dataDir);
      const manifest = (await evidence.list()).find(archive => archive.workerId === started.id)!;
      expect(manifest).toMatchObject({ attemptId: continued.attemptId, commitSha: second.headSha });
      const chunks: Buffer[] = [];
      for await (const chunk of await evidence.fileStream(manifest.archiveId, ".cache/continuation-validation.log")) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("Issue fix and target behavior passed.\n");
    } else {
      expect(await fs.readFile(path.join(checkout, ".cache/continuation-validation.log"), "utf8")).toBe("Issue fix and target behavior passed.\n");
    }
    expect(await fixture.workflow.inspectWorkspaceCleanup(started.id)).toMatchObject({ path: checkout });
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", completedRewrite: retired.completedRewrite, retainedWorkspace: retired.retainedWorkspace });
    expect((await fixture.worker(started.id)).branch).toBeUndefined();
    expect((await fixture.worker(started.id)).worktreePath).toBeUndefined();

    const other = await fixture.workflow.startIssue(repository, 2, fixture.placement);
    await fixture.completedAssistantTurn(other);
    await fixture.workflow.pause(other.id);
    expect((await fixture.store.read()).find(worker => worker.id === other.id)).toMatchObject({ status: "paused" });
    await fixture.restartWorkflow();
    expect(await fixture.worker(started.id)).toMatchObject({
      status: "completed", completedRewrite: retired.completedRewrite, retainedWorkspace: retired.retainedWorkspace,
    });
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.workflow.inspectWorkspaceCleanup(started.id)).toMatchObject({ path: checkout });
    await fixture.workflow.setAutoReview(other.id, false, fixture.placement);
    const reloaded = await fixture.store.read();
    expect(reloaded.find(worker => worker.id === started.id)).toMatchObject({ status: "completed", completedRewrite: retired.completedRewrite, retainedWorkspace: retired.retainedWorkspace });
    expect(reloaded.find(worker => worker.id === other.id)).toMatchObject({ status: "paused", autoReview: { enabled: false } });
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(second.headSha);
    for (const commit of [first.headSha, second.headSha])
      expect(await git(checkout, "show", `${commit}:solution.txt`)).toBe("Issue resolved");
    expect(await fs.readFile(path.join(checkout, "solution.txt"), "utf8")).toBe("Uncommitted investigation after the completed handoff\n");
    expect(await fs.readFile(path.join(checkout, "unpublished-notes.bin"))).toEqual(unpublished);
    if (phase !== "reviewing")
      expect(await fs.readFile(path.join(checkout, ".cache/continuation-validation.log"), "utf8")).toBe("Issue fix and target behavior passed.\n");
    fixture.provider.issue.state = "open";
    await expect(fixture.workflow.resume(started.id, fixture.placement)).rejects.toThrow(/retired/i);
    await expect(fixture.workflow.continueWorker(started.id, "Continue the reopened issue.", fixture.placement)).rejects.toThrow(/retired/i);
    expect((await fixture.store.read()).find(worker => worker.id === started.id)).toMatchObject({ status: "completed", completedRewrite: retired.completedRewrite });
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(phase === "reviewing" ? second.headSha : first.headSha);
    expect(fixture.gitPushes).toHaveLength(phase === "reviewing" ? 2 : 1);
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.provider.merges).toEqual([]);
  }, 30_000);

  it("finishes retired cleanup after a terminal checkpoint write fails and the issue reopens", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const first = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const targetHead = await fixture.advanceMain();
    const checkout = started.worktreePath!;
    await git(checkout, "fetch", fixture.origin, "main");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_INTEGRATION", "rebase");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_TARGET", targetHead);
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_EVIDENCE", "true");
    const continued = await fixture.workflow.continueWorker(started.id, "Include the target and retain validation evidence.", fixture.placement);
    const second = await fixture.completedAssistantTurn(continued);
    await fixture.workflow.poll();
    const blocked = await fixture.worker(started.id);
    expect(blocked).toMatchObject({ status: "failed", completedRewrite: { phase: "blocked" } });
    const unpublished = Buffer.from([0, 255, 1, 128]);
    await fs.writeFile(path.join(checkout, "solution.txt"), "Uncommitted investigation before terminal cleanup\n");
    await fs.writeFile(path.join(checkout, "unpublished-notes.bin"), unpublished);
    const workingFiles = await git(checkout, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames");
    const write = fixture.store.write.bind(fixture.store);
    let rejectedTerminalWrites = 0;
    const persistence = vi.spyOn(fixture.store, "write").mockImplementation(async workers => {
      if (!rejectedTerminalWrites && workers.some(worker => worker.id === started.id &&
          worker.status === "completed" && worker.completedRewrite?.phase === "retired" && worker.retainedWorkspace)) {
        rejectedTerminalWrites += 1;
        throw new Error("Fixture terminal checkpoint write failed once.");
      }
      await write(workers);
    });
    fixture.provider.issue.state = "closed";
    fixture.advanceCleanupInterval();

    await fixture.workflow.poll();

    persistence.mockRestore();
    expect(rejectedTerminalWrites).toBe(1);
    const failed = (await fixture.store.read()).find(worker => worker.id === started.id)!;
    expect(failed).toMatchObject({
      status: "cleanup_failed", error: "Fixture terminal checkpoint write failed once.", completion: blocked.completion,
      completedRewrite: { ...blocked.completedRewrite, phase: "retired" },
      retainedWorkspace: { worktreePath: checkout, retainedPaths: expect.arrayContaining([".git", "solution.txt", "unpublished-notes.bin"]) },
    });
    expect(failed.worktreePath).toBeUndefined();
    expect(failed.branch).toBeUndefined();
    expect(failed.pendingPublication).toBeUndefined();
    await fixture.restartWorkflow();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "cleanup_failed", completedRewrite: failed.completedRewrite, retainedWorkspace: failed.retainedWorkspace });
    fixture.provider.issue.state = "open";

    const completed = await fixture.workflow.resume(started.id, fixture.placement);

    expect(fixture.provider.issue.state).toBe("open");
    expect(completed, completed.error).toMatchObject({
      status: "completed", completion: blocked.completion,
      completedRewrite: failed.completedRewrite, retainedWorkspace: failed.retainedWorkspace,
    });
    expect(completed.error).toBeUndefined();
    expect(completed.worktreePath).toBeUndefined();
    expect(completed.branch).toBeUndefined();
    expect(completed.pendingPublication).toBeUndefined();
    expect(await fixture.workflow.inspectWorkspaceCleanup(started.id)).toMatchObject({ path: checkout });
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(second.headSha);
    for (const commit of [first.headSha, second.headSha])
      expect(await git(checkout, "show", `${commit}:solution.txt`)).toBe("Issue resolved");
    expect(await git(checkout, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")).toBe(workingFiles);
    expect(await fs.readFile(path.join(checkout, "solution.txt"), "utf8")).toBe("Uncommitted investigation before terminal cleanup\n");
    expect(await fs.readFile(path.join(checkout, "unpublished-notes.bin"))).toEqual(unpublished);
    expect(await fs.readFile(path.join(checkout, ".cache/continuation-validation.log"), "utf8")).toBe("Issue fix and target behavior passed.\n");
    await expect(fixture.workflow.resume(started.id, fixture.placement)).rejects.toThrow(/retired/i);
    await expect(fixture.workflow.continueWorker(started.id, "Continue reopened work.", fixture.placement)).rejects.toThrow(/retired/i);
    await expect(fixture.workflow.recoverCompletedRewrite(started.id, {
      attemptId: continued.attemptId!, previousHeadSha: first.headSha, headSha: second.headSha,
    }, fixture.placement)).rejects.toThrow("Stop the issue worker before recovering its completed rewrite.");
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(first.headSha);
    expect(fixture.provider.merges).toEqual([]);

    const replacement = await fixture.workflow.startIssue(repository, 1, fixture.placement);

    expect(replacement).toMatchObject({ status: "running", number: 1 });
    expect(replacement.id).not.toBe(started.id);
    expect(replacement.worktreePath).not.toBe(checkout);
    expect(replacement.branch).not.toBe(started.branch);
    await fixture.completedAssistantTurn(replacement);
    await fixture.workflow.pause(replacement.id);
    const persisted = await fixture.store.read();
    expect(persisted.find(worker => worker.id === started.id)).toMatchObject({ status: "completed", completedRewrite: failed.completedRewrite, retainedWorkspace: failed.retainedWorkspace });
    expect(persisted.find(worker => worker.id === replacement.id)).toMatchObject({ status: "paused", number: 1 });
    expect(await fixture.workflow.inspectWorkspaceCleanup(started.id)).toMatchObject({ path: checkout });
    expect(await fs.readFile(path.join(checkout, "solution.txt"), "utf8")).toBe("Uncommitted investigation before terminal cleanup\n");
    expect(await fs.readFile(path.join(checkout, "unpublished-notes.bin"))).toEqual(unpublished);
    expect(fixture.provider.issue.state).toBe("open");
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.gitPushes).toHaveLength(1);
  }, 30_000);

  it.each([false, true])("recovers a completed ordinary-continuation rebase with its exact source lease and fresh review and CI (uncertain delivery: %s)", async uncertainDelivery => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const first = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const firstReview = await fixture.runningWorker("review");
    await fixture.completedAssistantTurn(firstReview);
    const change = fixture.provider.changes.get(7)!;
    change.mergeable = false;
    change.checks = { state: "passed", url: "https://github.com/fixture/cloudx/actions/runs/old-head" };
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge" });
    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ event: "approve", headSha: first.headSha })]);

    const targetHead = await fixture.advanceMain();
    await git(started.worktreePath!, "fetch", fixture.origin, "main");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_INTEGRATION", "rebase");
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_TARGET", targetHead);
    vi.stubEnv("FORGE_FIXTURE_CONTINUATION_EVIDENCE", "true");
    const continued = await fixture.workflow.continueWorker(started.id, "Include the current target and address the review feedback.", fixture.placement);
    const second = await fixture.completedAssistantTurn(continued);
    const report = await fixture.reports.read(continued.attemptId!);
    expect(second.args.at(-1)).toContain(first.headSha);
    expect(second.context.rebaseRecovery).toBeUndefined();
    expect(second.headSha).not.toBe(first.headSha);
    expect(await git(started.worktreePath!, "merge-base", first.headSha, second.headSha)).not.toBe(first.headSha);
    await fixture.workflow.poll();
    const blocked = await fixture.worker(started.id);
    const identity = { attemptId: continued.attemptId!, previousHeadSha: first.headSha, headSha: second.headSha };
    expect(blocked, blocked.error).toMatchObject({
      status: "failed", headSha: first.headSha,
      completedRewrite: { ...identity, repository, branch: started.branch, changeNumber: 7, phase: "blocked" },
      completion: { report, turn: { status: "completed" } },
      pendingPublication: { previousHeadSha: first.headSha, handoff: { headSha: second.headSha } },
    });
    expect(blocked.error).toMatch(/publish completed rewrite/i);
    expect(blocked.rebaseRecovery).toBeUndefined();
    expect(blocked.ciRepair).toBeUndefined();
    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(second.headSha);
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(first.headSha);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.provider.merges).toEqual([]);
    await fixture.restartWorkflow();
    expect((await fixture.worker(started.id)).completedRewrite).toEqual(blocked.completedRewrite);
    expect((await fixture.worker(started.id)).completion).toEqual(blocked.completion);
    change.checks = undefined;
    change.mergeable = true;
    vi.stubEnv("FORGE_FIXTURE_HOLD_REVIEW", "true");

    const runGit = fixture.runtimeDependencies.git!;
    let delivered = false;
    const gitTransport = vi.spyOn(fixture.runtimeDependencies, "git").mockImplementation(async (...args) => {
      if (uncertainDelivery && delivered && args[1][0] === "ls-remote") throw new Error("Fixture Git response unavailable after delivery.");
      const result = await runGit(...args);
      if (uncertainDelivery && args[1][0] === "push" && args[1].some(argument => argument.startsWith("--force-with-lease="))) {
        delivered = true;
        throw new Error("Fixture connection lost after the exact leased push reached the remote.");
      }
      return result;
    });
    if (uncertainDelivery) {
      expect(await fixture.workflow.recoverCompletedRewrite(started.id, identity, fixture.placement)).toMatchObject({ status: "failed", error: expect.stringContaining("Fixture connection lost") });
      expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(second.headSha);
      expect(await fixture.worker(started.id)).toMatchObject({ completedRewrite: { ...identity, phase: "publishing" }, completion: blocked.completion });
      gitTransport.mockRestore();
      await fixture.restartWorkflow();
      await fixture.workflow.resume(started.id, fixture.placement);
    } else {
      await fixture.workflow.recoverCompletedRewrite(started.id, identity, fixture.placement);
      gitTransport.mockRestore();
    }
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_review", headSha: second.headSha, completedRewrite: { ...identity, phase: "reviewing" } });
    expect((await fixture.worker(started.id)).pendingPublication).toBeUndefined();
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(second.headSha);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.gitPushes[1]).toContain(`--force-with-lease=refs/heads/${started.branch}:${first.headSha}`);
    expect(await git(started.worktreePath!, "rev-parse", `refs/cloudx/before-continuation-rewrite/${first.headSha}`)).toBe(first.headSha);
    expect(await git(started.worktreePath!, "rev-parse", `refs/cloudx/completed-continuation-rewrite/${second.headSha}`)).toBe(second.headSha);
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ event: "approve", headSha: first.headSha })]);

    const secondReview = await fixture.runningWorker("review");
    expect(secondReview).toMatchObject({ id: firstReview.id, headSha: second.headSha, reviewHistory: [expect.objectContaining({ headSha: first.headSha, event: "approve" })] });
    await vi.waitFor(() => expect(fixture.sessions.getSession(secondReview.tabId!).snapshot().recentOutput).toContain("FORGE_FIXTURE_REVIEW_WAITING"));
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    fixture.factory.processes.at(-1)!.write("review now\n");
    const reviewed = await fixture.completedAssistantTurn(secondReview);
    expect(reviewed.headSha).toBe(second.headSha);
    await fixture.workflow.poll();
    expect(fixture.provider.submissions.map(({ headSha }) => headSha)).toEqual([first.headSha, second.headSha]);
    expect(fixture.provider.merges).toEqual([]);
    expect(await fixture.worker(started.id)).toMatchObject({ autoReview: { ciWait: { headSha: second.headSha, targetHeadSha: targetHead } } });

    change.checks = { state: "pending", url: "https://github.com/fixture/cloudx/actions/runs/new-head" };
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    change.checks.state = "passed";
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([second.headSha]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(second.headSha);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.factory.processes).toHaveLength(4);
    expect(await fixture.store.read()).toEqual([]);
    await expectMissing(started.worktreePath!, secondReview.worktreePath!);
    const history = new ForgeGitHistory(fixture.dataDir);
    const manifest = (await history.list()).find(current => current.workerId === started.id);
    expect(manifest).toMatchObject({
      workerId: started.id, attemptId: continued.attemptId, commitSha: second.headSha,
      refs: [{ name: `refs/cloudx/before-continuation-rewrite/${first.headSha}`, commitSha: first.headSha }],
    });
    const historyFile = path.join(fixture.root, "retained-history.bundle");
    const historyChunks: Buffer[] = [];
    for await (const chunk of await history.fileStream(manifest!.archiveId)) historyChunks.push(chunk);
    await fs.writeFile(historyFile, Buffer.concat(historyChunks));
    expect(await git(fixture.root, "bundle", "list-heads", historyFile)).toBe(`${first.headSha} refs/cloudx/before-continuation-rewrite/${first.headSha}`);
    const evidence = new ForgeCheckoutEvidence(fixture.dataDir);
    const [evidenceManifest] = await evidence.list();
    expect(evidenceManifest).toMatchObject({ attemptId: continued.attemptId, commitSha: second.headSha, files: [{ path: ".cache/continuation-validation.log" }] });
    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.store.read()).toEqual([]);
    expect(await history.read(manifest!.archiveId)).toEqual(manifest);
    const evidenceChunks: Buffer[] = [];
    for await (const chunk of await evidence.fileStream(evidenceManifest!.archiveId, ".cache/continuation-validation.log")) evidenceChunks.push(chunk);
    expect(Buffer.concat(evidenceChunks).toString()).toBe("Issue fix and target behavior passed.\n");
    expect(fixture.provider.merges).toEqual([second.headSha]);
    expect(fixture.gitPushes).toHaveLength(2);
  }, 35_000);

  it("implements an issue, reconciles a delayed publication, replies to feedback, then merges the approved result", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const first = await fixture.completedAssistantTurn(started);
    expect(await processIsRunning(first.pid)).toBe(true);
    expect(first.templateId).toBe("fixture-worker");
    expect(first.args.slice(first.args.indexOf("--model"), first.args.indexOf("--model") + 4)).toEqual(["--model", "gpt-6-astra", "--config", 'model_reasoning_effort="xhigh"']);
    expect(first.gitAuthorizationPresent).toBe(false);
    expect(started.repositoryPath).toBe(started.worktreePath);
    expect(started.worktreePath).toBe(path.join(fixture.dataDir, "forge-workers", "checkouts", started.id));
    await expectMissing(fixture.repositoryPath);
    expect(first.skillIds).toBe("fixture-implementation");
    expect(first.args.at(-2)).toBe("--");
    expect(first.args.at(-1)).toContain("Read the complete current task");
    expect(first.context.item.comments).toEqual([]);
    await fixture.workflow.poll();

    const awaiting = await fixture.worker(started.id);
    expect(awaiting).toMatchObject({ status: "awaiting_review", changeNumber: 7 });
    expect(fixture.sessions.getTab(started.tabId!).status).toBe("completed");
    expect(await processIsRunning(first.pid)).toBe(false);
    expect(await git(fixture.origin, "rev-parse", awaiting.branch!)).toBe(awaiting.headSha);
    expect(await fs.readFile(path.join(awaiting.worktreePath!, "solution.txt"), "utf8")).toBe("Issue resolved\n");
    expect(fixture.notifications.list().some((notification) => notification.title === "Ready for review")).toBe(true);
    await expectMissing(first.reportPath, first.contextPath);

    fixture.provider.issue.comments.push({ id: "issue-feedback", body: "Please cover empty input too.", author: "maintainer" });
    const change = fixture.provider.changes.get(7)!;
    change.comments.push({ id: "review-feedback", body: "Add an empty-input regression test.", author: "reviewer", discussionId: "empty-input", resolved: false });
    change.unresolvedDiscussions = 1;
    fixture.models.workerModel = "gpt-5.6-sol";
    fixture.models.workerReasoningEffort = "high";
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    expect(resumed.tabId).not.toBe(started.tabId);
    await fixture.expectFinishedAttempt(first);
    const second = await fixture.completedAssistantTurn(resumed);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.sessionPath).toBe(first.sessionPath);
    expect(second.previousMessages).toEqual([
      ...first.previousMessages!,
      { role: "user", content: first.args.at(-1) },
      { role: "assistant", content: expect.stringContaining('"kind":"issue"') },
    ]);
    expect(second.args.slice(second.args.indexOf("--model"), second.args.indexOf("--model") + 4)).toEqual(["--model", "gpt-5.6-sol", "--config", 'model_reasoning_effort="high"']);
    expect(second.context.item.comments.map((comment) => comment.id)).toContain("issue-feedback");
    expect(second.context.change?.comments.map((comment) => comment.id)).toContain("review-feedback");
    const previousHead = await fixture.provider.getChangeRequest(7);
    vi.spyOn(fixture.provider, "getChangeRequest").mockResolvedValueOnce(previousHead);
    await fixture.workflow.poll();
    const waitingForPublication = await fixture.worker(started.id);
    expect(waitingForPublication.status).toBe("awaiting_publication");
    expect(waitingForPublication.pendingPublication?.headSha).toBe(second.headSha);
    expect(waitingForPublication.pendingPublication?.previousHeadSha).toBe(previousHead.headSha);
    expect(waitingForPublication.pendingPublication?.confirmationStartedAt).toEqual(expect.any(String));
    expect(waitingForPublication.pendingPublication?.report.resolvedDiscussionIds).toEqual(["empty-input"]);
    expect(await git(fixture.origin, "rev-parse", waitingForPublication.branch!)).toBe(second.headSha);
    expect(fixture.provider.discussionReplies).toEqual([]);
    expect(fixture.provider.resolvedDiscussions).toEqual([]);
    expect(await processIsRunning(second.pid)).toBe(false);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    await expectMissing(second.reportPath, second.contextPath);
    await fixture.workflow.poll();
    expect((await fixture.worker(started.id)).status).toBe("awaiting_publication");
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    const revised = await fixture.worker(started.id);
    expect(revised.status).toBe("awaiting_review");
    expect(revised.pendingPublication).toBeUndefined();
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(revised.headSha).not.toBe(awaiting.headSha);
    expect(await fs.readFile(path.join(revised.worktreePath!, "regression.txt"), "utf8")).toBe("Empty input is covered\n");
    expect(fixture.provider.resolvedDiscussions).toEqual(["empty-input"]);
    expect(fixture.provider.discussionReplies).toEqual([{ discussionId: "empty-input", body: "Added and verified the empty-input regression.", headSha: revised.headSha }]);

    change.approved = true;
    const approved = await fixture.workflow.resume(started.id, fixture.placement);
    await expectMissing(second.codexHome, second.tabContextPath);
    const third = await fixture.completedAssistantTurn(approved);
    expect(third.sessionId).toBe(first.sessionId);
    expect(third.sessionPath).toBe(first.sessionPath);
    expect(third.previousMessages).toEqual([
      ...second.previousMessages!,
      { role: "user", content: second.args.at(-1) },
      { role: "assistant", content: expect.stringContaining("Added and verified the empty-input regression.") },
    ]);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(1);
    expect(third.context.change?.approved).toBe(true);
    expect(third.headSha).toBe(revised.headSha);
    await fixture.workflow.poll();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    expect(fixture.provider.merges).toEqual([revised.headSha]);
    expect(await processIsRunning(third.pid)).toBe(false);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(revised.headSha);
    await expectMissing(fixture.repositoryPath);
    expect(fixture.gitAccessRoles.every((role) => role === "worker")).toBe(true);
    await expectMissing(revised.worktreePath!);
    for (const receipt of [first, second, third]) await fixture.expectFinishedAttempt(receipt);
    expect(fixture.sessions.listTabs()).toEqual([]);
    expect(fixture.workspace.getActiveWindow().layout.root).toMatchObject({ type: "pane", pane: { tabIds: [] } });
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.notifications.list().some((notification) => notification.title === "Issue merged")).toBe(true);
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
  }, 20_000);

  it("automatically implements, reviews, addresses findings, reviews again, and merges without a final coding run", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const firstImplementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();

    const firstReview = await fixture.runningWorker("review");
    expect(firstReview).toMatchObject({ issueWorkerId: started.id, autoPost: true, headSha: firstImplementation.headSha });
    const firstReviewReceipt = await fixture.completedAssistantTurn(firstReview);
    await fixture.workflow.poll();
    const firstDraft = (await fixture.worker(firstReview.id)).draft!;
    expect(firstDraft).toMatchObject({ id: firstReview.attemptId, startedAt: firstReview.startedAt, status: "posted" });
    expect((await fs.stat(firstReview.worktreePath!)).isDirectory()).toBe(true);
    expect(await processIsRunning(firstReviewReceipt.pid)).toBe(false);
    expect(fixture.sessions.getTab(firstReview.tabId!).status).toBe("completed");
    await fixture.expectFinishedAttempt(firstReviewReceipt);

    const revision = await fixture.runningWorker("issue");
    expect(revision.id).toBe(started.id);
    const secondImplementation = await fixture.completedAssistantTurn(revision);
    expect(secondImplementation.context.change?.comments).toEqual(expect.arrayContaining([
      expect.objectContaining({ discussionId: "review-1-finding-1", body: "Cover empty input before merging.", resolved: false }),
    ]));
    expect(secondImplementation.headSha).not.toBe(firstImplementation.headSha);
    await fixture.workflow.poll();

    const secondReview = await fixture.runningWorker("review");
    expect(secondReview).toMatchObject({ id: firstReview.id, worktreePath: firstReview.worktreePath, issueWorkerId: started.id, autoPost: true, headSha: secondImplementation.headSha, reviewHistory: [firstDraft] });
    expect((await fixture.workflow.dashboard()).workers.filter(worker => worker.kind === "review")).toHaveLength(1);
    const secondReviewReceipt = await fixture.completedAssistantTurn(secondReview);
    expect(firstReviewReceipt.sessionId).toMatch(/^[a-f0-9-]{36}$/);
    expect(secondReviewReceipt.sessionId).toBe(firstReviewReceipt.sessionId);
    expect(secondReviewReceipt.resumedSessionId).toBe(firstReviewReceipt.sessionId);
    expect(secondReviewReceipt.previousMessages).toEqual(expect.arrayContaining([
      { role: "assistant", content: expect.stringContaining("Add regression coverage before merging.") },
    ]));
    await fixture.workflow.poll();
    await vi.waitFor(async () => {
      fixture.advanceTime(5_001);
      await fixture.workflow.poll();
      expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    }, { timeout: 2_000, interval: 20 });

    expect(fixture.provider.submissions.map(({ event, headSha }) => ({ event, headSha }))).toEqual([
      { event: "request_changes", headSha: firstImplementation.headSha },
      { event: "approve", headSha: secondImplementation.headSha },
    ]);
    expect(fixture.provider.discussionReplies).toEqual([
      { discussionId: "review-1-finding-1", body: "Added and verified the empty-input regression.", headSha: secondImplementation.headSha },
    ]);
    expect(fixture.provider.resolvedDiscussions).toEqual(["review-1-finding-1"]);
    expect(fixture.provider.merges).toEqual([secondImplementation.headSha]);
    expect(fixture.provider.issue.state).toBe("closed");
    expect(fixture.factory.processes).toHaveLength(4);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.gitAccessRoles).toEqual(["worker", "worker", "reviewer", "worker", "reviewer", "worker"]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(secondImplementation.headSha);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    for (const worker of [started, firstReview, secondReview]) await expectMissing(worker.worktreePath!);
    for (const receipt of [firstImplementation, firstReviewReceipt, secondImplementation, secondReviewReceipt]) {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      await fixture.expectFinishedAttempt(receipt);
    }
  }, 30_000);

  it("merges after the first reviewer explicitly approves with no findings and never launches another coder", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const reviewed = await fixture.completedAssistantTurn(reviewer);
    expect(reviewed.headSha).toBe(implementation.headSha);
    await fixture.workflow.poll();
    await vi.waitFor(async () => {
      fixture.advanceTime(5_001);
      await fixture.workflow.poll();
      expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    }, { timeout: 2_000, interval: 20 });

    expect(fixture.provider.submissions).toEqual([
      expect.objectContaining({ event: "approve", headSha: implementation.headSha, comments: [] }),
    ]);
    expect(fixture.provider.merges).toEqual([implementation.headSha]);
    expect(fixture.provider.discussionReplies).toEqual([]);
    expect(fixture.provider.issue.state).toBe("closed");
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(implementation.headSha);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    await expectMissing(started.worktreePath!, reviewer.worktreePath!);
    for (const receipt of [implementation, reviewed]) {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      await fixture.expectFinishedAttempt(receipt);
    }
  }, 20_000);

  it.each(["previous", "published"])("syncs an externally rewritten branch with checkout at the %s head and reviews before merging", async localHead => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    await fixture.completedAssistantTurn(reviewer);
    fixture.provider.changes.get(7)!.mergeable = false;
    await fixture.workflow.poll();

    await git(fixture.root, "clone", "--branch", started.branch!, fixture.origin, fixture.repositoryPath);
    await git(fixture.repositoryPath, "config", "user.name", "Forge Fixture");
    await git(fixture.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
    await git(fixture.repositoryPath, "commit", "--amend", "--allow-empty", "-m", "TEST: externally rewritten issue");
    const rewrittenHead = await git(fixture.repositoryPath, "rev-parse", "HEAD");
    await git(fixture.repositoryPath, "push", "--force", "origin", started.branch!);
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "failed", headSha: implementation.headSha });

    if (localHead === "published") {
      await git(started.worktreePath!, "fetch", fixture.origin, `refs/heads/${started.branch}`);
      await git(started.worktreePath!, "reset", "--keep", rewrittenHead);
      expect(await git(started.worktreePath!, "status", "--porcelain=v1", "-z", "--untracked-files=all")).toBe("");
      await fixture.restartWorkflow();
    }

    await fixture.workflow.syncAndReview(started.id, fixture.placement);

    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(rewrittenHead);
    expect(await git(started.worktreePath!, "rev-parse", `refs/cloudx/before-sync/${implementation.headSha}`)).toBe(implementation.headSha);
    const newReview = await fixture.runningWorker("review");
    expect(newReview).toMatchObject({ id: reviewer.id, headSha: rewrittenHead, reviewHistory: [expect.objectContaining({ headSha: implementation.headSha, status: "posted" })] });
    expect(fixture.provider.merges).toEqual([]);
    const receipt = await fixture.completedAssistantTurn(newReview);
    expect(receipt.headSha).toBe(rewrittenHead);
    fixture.provider.changes.get(7)!.mergeable = true;
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([rewrittenHead]);
    expect(fixture.provider.submissions.map(review => review.headSha)).toEqual([implementation.headSha, rewrittenHead]);
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(await fixture.store.read()).toEqual([]);
    await expectMissing(started.worktreePath!, newReview.worktreePath!);
    const history = new ForgeGitHistory(fixture.dataDir);
    const manifest = (await history.list()).find(current => current.workerId === started.id);
    const originalRefs = ["before-continuation-rewrite", "before-sync"].map(prefix => ({
      name: `refs/cloudx/${prefix}/${implementation.headSha}`, commitSha: implementation.headSha,
    }));
    expect(manifest).toMatchObject({ workerId: started.id, attemptId: started.attemptId, commitSha: rewrittenHead, refs: originalRefs });
    const historyFile = path.join(fixture.root, "synced-history.bundle");
    const historyChunks: Buffer[] = [];
    for await (const chunk of await history.fileStream(manifest!.archiveId)) historyChunks.push(chunk);
    await fs.writeFile(historyFile, Buffer.concat(historyChunks));
    expect((await git(fixture.root, "bundle", "list-heads", historyFile)).split("\n")).toEqual(originalRefs.map(ref => `${ref.commitSha} ${ref.name}`));
  }, 20_000);

  it("retains a one-hour provider reset across restart and resumes the completed approval automatically", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    await fixture.completedAssistantTurn(reviewer);
    fixture.provider.changes.get(7)!.mergeable = false;
    await fixture.workflow.poll();
    vi.spyOn(fixture.provider, "getChangeRequest").mockRejectedValueOnce(new ForgeProviderUnavailableError("rate_limited", "request", { retryable: true, retryAfterMs: 3_600_000 }));
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    const waiting = await fixture.worker(started.id);
    expect(waiting).toMatchObject({ status: "paused", providerRetryAt: expect.any(String) });
    const resetAt = Date.parse(waiting.providerRetryAt!);
    await fixture.restartWorkflow();
    fixture.provider.changes.get(7)!.mergeable = true;
    vi.spyOn(Date, "now").mockReturnValue(resetAt - 1);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    vi.spyOn(Date, "now").mockReturnValue(resetAt);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([implementation.headSha]);
    expect(fixture.provider.submissions).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(await fixture.store.read()).toEqual([]);
  }, 20_000);

  it.each(["automatic recovery", "server restart", "local edits"])("retains completed work after a provider outage during %s", async recovery => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const reviewed = await fixture.completedAssistantTurn(reviewer);
    fixture.provider.changes.get(7)!.mergeable = false;
    await fixture.workflow.poll();
    const completedReview = await fixture.worker(reviewer.id);
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge" });
    expect(completedReview).toMatchObject({ status: "completed", draft: { status: "posted", event: "approve" } });

    vi.spyOn(fixture.provider, "getChangeRequest").mockRejectedValueOnce(new ForgeProviderUnavailableError("timeout", "authentication", { retryable: true }));
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge", error: expect.stringMatching(/retry/i), autoReview: { phase: "merging" } });
    expect(await fixture.worker(reviewer.id)).toEqual({ ...completedReview, updatedAt: expect.any(String) });
    for (const worker of [started, reviewer]) expect((await fs.stat(worker.worktreePath!)).isDirectory()).toBe(true);
    for (const receipt of [implementation, reviewed]) expect(await processIsRunning(receipt.pid)).toBe(false);

    fixture.provider.changes.get(7)!.mergeable = true;
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    if (recovery === "server restart") await fixture.restartWorkflow();
    const localEdit = path.join(started.worktreePath!, "local-edit.txt");
    if (recovery === "local edits") await fs.writeFile(localEdit, "Keep this local change\n");
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    if (recovery === "server restart") {
      expect(await fixture.worker(started.id)).toMatchObject({ status: "paused" });
      expect(fixture.provider.merges).toEqual([]);
      await fixture.workflow.resume(started.id, fixture.placement);
    }
    if (recovery === "local edits") {
      expect(await fixture.worker(started.id)).toMatchObject({ status: "failed" });
      expect(await fs.readFile(localEdit, "utf8")).toBe("Keep this local change\n");
      expect(fixture.provider.merges).toEqual([]);
      expect(fixture.provider.submissions).toHaveLength(1);
      expect(fixture.factory.processes).toHaveLength(2);
      expect(await fixture.worker(reviewer.id)).toEqual({ ...completedReview, updatedAt: expect.any(String) });
      return;
    }
    expect(fixture.provider.merges).toEqual([implementation.headSha]);
    expect(fixture.provider.submissions).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    await expectMissing(started.worktreePath!, reviewer.worktreePath!);
  }, 20_000);

  it.each([
    { previousTargetMerge: false, batch: false },
    { previousTargetMerge: true, batch: false },
    { previousTargetMerge: false, batch: true },
  ])("rebases a conflicting approved branch in a coding worker and requires fresh review and checks (previous target merge: $previousTargetMerge, batch: $batch)", async ({ previousTargetMerge, batch }) => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = batch
      ? await fixture.workflow.startBatch((await fixture.workflow.saveBatch(repository, "Input handling", [1, 2])).id, fixture.placement, true)
      : await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    if (previousTargetMerge) {
      const previousTarget = await fixture.advanceMain();
      await git(started.worktreePath!, "fetch", fixture.origin, "main");
      await git(started.worktreePath!, "merge", "--no-ff", "-m", "TEST: previous target update", previousTarget);
      expect((await git(started.worktreePath!, "show", "-s", "--format=%P", "HEAD")).split(" ")).toEqual([implementation.headSha, previousTarget]);
    }
    const approvedHead = await git(started.worktreePath!, "rev-parse", "HEAD");
    await fixture.workflow.poll();
    const firstReview = await fixture.runningWorker("review");
    const firstReviewReceipt = await fixture.completedAssistantTurn(firstReview);
    fixture.provider.changes.get(7)!.mergeable = false;
    await fixture.workflow.poll();
    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ event: "approve", headSha: approvedHead })]);
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge" });

    const targetHead = await fixture.conflictMainWithIssue();
    fixture.provider.detectConflicts = true;
    expect(await fixture.provider.getChangeRequest(7)).toMatchObject({ approved: true, hasConflicts: true, requiresBaseUpdate: false });
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    const resolving = await fixture.runningWorker("issue");
    expect(resolving).toMatchObject({
      id: started.id,
      worktreePath: started.worktreePath,
      headSha: approvedHead,
      rebaseRecovery: { branch: started.branch, baseBranch: "main", expectedHeadSha: approvedHead, originalHeadSha: approvedHead, targetHeadSha: targetHead, phase: "resolving" },
    });
    expect((await fixture.store.read()).find(worker => worker.id === started.id)?.rebaseRecovery).toEqual(resolving.rebaseRecovery);
    const resolution = await fixture.completedAssistantTurn(resolving);
    expect(resolution.sessionId).toBe(implementation.sessionId);
    expect(resolution.resumedSessionId).toBe(implementation.sessionId);
    expect(resolution.sessionPath).toBe(implementation.sessionPath);
    expect(resolution.previousMessages).toEqual([
      ...implementation.previousMessages!,
      { role: "user", content: implementation.args.at(-1) },
      { role: "assistant", content: expect.stringContaining('"kind":"issue"') },
    ]);
    if (batch) {
      expect(resolution.previousMessages).toEqual(expect.arrayContaining([{ role: "assistant", content: expect.stringContaining('"issueResults"') }]));
      expect(resolution.context.issues).toEqual([...fixture.provider.issues.values()]);
    }
    expect(resolution.context.rebaseRecovery).toEqual({ ...resolving.rebaseRecovery,
      launch: { repository, changeNumber: 7, state: "prepared" } });
    expect(resolution.context.item.body).toBe(fixture.provider.issue.body);
    expect(resolution.context.change?.comments).toEqual(expect.arrayContaining([expect.objectContaining({ body: expect.stringContaining("No actionable findings. The change is ready to merge.") })]));
    expect(await fixture.reports.read(resolving.attemptId!)).toMatchObject({
      rebase: { outcome: "resolved", validation: "passed", details: expect.stringContaining("node --test rebase-resolution.test.mjs") },
    });
    expect(resolution.headSha).not.toBe(approvedHead);
    expect(await git(started.worktreePath!, "merge-base", resolution.headSha, targetHead)).toBe(targetHead);
    expect(await fs.readFile(path.join(started.worktreePath!, "solution.txt"), "utf8")).toBe("Target behavior preserved\nIssue resolved\n");
    if (previousTargetMerge) expect(await fs.readFile(path.join(started.worktreePath!, "target.txt"), "utf8")).toBe("Target branch advanced\n");
    expect(fixture.provider.merges).toEqual([]);

    vi.stubEnv("FORGE_FIXTURE_HOLD_REVIEW", "true");
    fixture.provider.changes.get(7)!.mergeable = true;
    await fixture.workflow.poll();
    const secondReview = await fixture.runningWorker("review");
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(resolution.headSha);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.gitPushes[1]).toContain(`--force-with-lease=refs/heads/${started.branch}:${approvedHead}`);
    expect(secondReview).toMatchObject({
      id: firstReview.id,
      headSha: resolution.headSha,
      reviewHistory: [expect.objectContaining({ headSha: approvedHead, event: "approve", status: "posted" })],
    });
    expect(await fixture.provider.getChangeRequest(7)).toMatchObject({ headSha: resolution.headSha, hasConflicts: false, approved: true, mergeable: true });
    await vi.waitFor(() => expect(fixture.sessions.getSession(secondReview.tabId!).snapshot().recentOutput).toContain("FORGE_FIXTURE_REVIEW_WAITING"));
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ event: "approve", headSha: approvedHead })]);
    expect(fixture.provider.merges).toEqual([]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(targetHead);
    fixture.provider.changes.get(7)!.mergeable = false;
    fixture.factory.processes.at(-1)!.write("review now\n");
    const secondReviewReceipt = await fixture.completedAssistantTurn(secondReview);
    expect(secondReviewReceipt.sessionId).toBe(firstReviewReceipt.sessionId);
    expect(secondReviewReceipt.localReview).toMatchObject({ baseSha: targetHead, mergeBaseSha: targetHead, headSha: resolution.headSha });
    expect(secondReviewReceipt.previousMessages).toEqual(expect.arrayContaining([{ role: "assistant", content: expect.stringContaining("No actionable findings.") }]));
    await fixture.workflow.poll();
    expect(fixture.provider.submissions.map(({ event, headSha }) => ({ event, headSha }))).toEqual([
      { event: "approve", headSha: approvedHead },
      { event: "approve", headSha: resolution.headSha },
    ]);
    expect(fixture.provider.merges).toEqual([]);
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge" });

    fixture.provider.changes.get(7)!.mergeable = true;
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    expect(await fixture.worker(started.id)).toMatchObject({
      error: expect.stringContaining("fresh passing CI"),
      autoReview: { ciWait: { headSha: resolution.headSha, targetHeadSha: targetHead } },
    });
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(targetHead);
    const change = fixture.provider.changes.get(7)!;
    change.checks = { state: "pending", url: "https://github.com/fixture/cloudx/actions/runs/rebased-head" };
    expect(await fixture.provider.getChangeRequest(7)).toMatchObject({
      headSha: resolution.headSha, targetHeadSha: targetHead, checks: { state: "pending" },
    });
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([]);
    change.checks.state = "passed";
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.merges).toEqual([resolution.headSha]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(resolution.headSha);
    expect(fixture.provider.issue.state).toBe("closed");
    if (batch) {
      fixture.provider.issues.get(2)!.state = "closed";
      fixture.advanceCleanupInterval();
      await fixture.workflow.poll();
    }
    expect(fixture.factory.processes).toHaveLength(4);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    for (const worker of [started, firstReview]) await expectMissing(worker.worktreePath!);
    for (const receipt of [implementation, firstReviewReceipt, resolution, secondReviewReceipt]) {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      await fixture.expectFinishedAttempt(receipt);
    }
  }, 25_000);

  it("resumes a local conflict checkpoint after the target advances and the server restarts", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const firstReview = await fixture.runningWorker("review");
    await fixture.completedAssistantTurn(firstReview);
    fixture.provider.changes.get(7)!.mergeable = false;
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_merge" });

    const targetHeadSha = await fixture.conflictMainWithIssue();
    fixture.provider.changes.get(7)!.requiresBaseUpdate = true;
    const updateBranch = fixture.workflowDependencies.runtime.updateIssueBranch.bind(fixture.workflowDependencies.runtime);
    let advancedTargetHeadSha: string | undefined;
    vi.spyOn(fixture.workflowDependencies.runtime, "updateIssueBranch").mockImplementation(async (...args) => {
      try {
        return await updateBranch(...args);
      } catch (error) {
        expect(error).toMatchObject({ name: "ForgeBranchConflictError", targetHeadSha });
        advancedTargetHeadSha = await fixture.advanceMain();
        throw error;
      }
    });
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();

    const blocked = await fixture.worker(started.id);
    expect(blocked).toMatchObject({
      status: "paused", error: expect.stringContaining("target branch changed"),
      rebaseRecovery: { expectedHeadSha: implementation.headSha, originalHeadSha: implementation.headSha, targetHeadSha, phase: "resolving" },
    });
    expect(await fixture.workspaceRecord(started.id)).toMatchObject({ issueRebase: {
      expectedHeadSha: implementation.headSha, originalHeadSha: implementation.headSha, targetHeadSha,
    } });
    expect(await git(started.worktreePath!, "rev-parse", "HEAD")).toBe(implementation.headSha);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);

    const notesPath = path.join(started.worktreePath!, "notes.txt");
    await fs.writeFile(notesPath, "Preserve unfinished recovery notes\n");
    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    expect((await fixture.worker(started.id)).rebaseRecovery).toEqual(blocked.rebaseRecovery);
    expect(fixture.factory.processes).toHaveLength(2);
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    expect(resumed).toMatchObject({ status: "running", rebaseRecovery: { ...blocked.rebaseRecovery,
      launch: { ...blocked.rebaseRecovery!.launch, state: "dispatched", attemptId: resumed.attemptId } } });
    const resolution = await fixture.completedAssistantTurn(resumed);
    expect(resolution.context.rebaseRecovery).toEqual(blocked.rebaseRecovery);
    expect(await fs.readFile(notesPath, "utf8")).toBe("Preserve unfinished recovery notes\n");
    expect(await git(started.worktreePath!, "merge-base", resolution.headSha, targetHeadSha)).toBe(targetHeadSha);
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(implementation.headSha);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(advancedTargetHeadSha);

    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({
      status: "failed", error: expect.stringContaining("Continue with message"),
      completion: { continuationRequired: expect.stringContaining("explicit publication handoff") },
      rebaseRecovery: { phase: "resolving" },
    });
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.provider.submissions).toHaveLength(1);
    expect(fixture.provider.merges).toEqual([]);
  }, 25_000);

  it("updates an approved branch with newer target work, confirms publication, and reviews the new merge commit before merging", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const firstReview = await fixture.runningWorker("review");
    const firstReviewReceipt = await fixture.completedAssistantTurn(firstReview);
    const targetHead = await fixture.advanceMain();
    fixture.provider.changes.get(7)!.requiresBaseUpdate = true;
    expect(await fixture.provider.getChangeRequest(7)).toMatchObject({ requiresBaseUpdate: true, mergeable: false });
    const previousStatus = await fixture.provider.getChangeRequestStatus(7);
    const visibility = vi.spyOn(fixture.provider, "getChangeRequestStatus").mockResolvedValue(previousStatus);
    const merge = vi.spyOn(fixture.provider, "merge");

    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    const publishing = await fixture.worker(started.id);
    const updatedHead = await git(fixture.origin, "rev-parse", started.branch!);
    expect(updatedHead).not.toBe(implementation.headSha);
    expect(publishing, publishing.error).toMatchObject({
      status: "awaiting_publication",
      headSha: implementation.headSha,
      pendingPublication: {
        headSha: updatedHead,
        previousHeadSha: implementation.headSha,
        baseUpdate: { expectedHeadSha: implementation.headSha, baseBranch: "main", headSha: updatedHead },
      },
    });
    expect((await fixture.store.read()).find(worker => worker.id === started.id)?.pendingPublication).toEqual(publishing.pendingPublication);
    expect((await git(fixture.origin, "show", "-s", "--format=%P", updatedHead)).split(" ")).toEqual([implementation.headSha, targetHead]);
    expect(await git(fixture.origin, "show", `${updatedHead}:target.txt`)).toBe("Target branch advanced");
    expect(await git(fixture.origin, "show", `${updatedHead}:solution.txt`)).toBe("Issue resolved");
    expect(fixture.provider.submissions).toEqual([expect.objectContaining({ event: "approve", headSha: implementation.headSha })]);
    expect(merge).not.toHaveBeenCalled();
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(fixture.gitPushes[1]!.some(argument => argument.startsWith("--force") || argument.startsWith("+"))).toBe(false);

    visibility.mockRestore();
    expect(await fixture.provider.getChangeRequest(7)).toMatchObject({ headSha: updatedHead, requiresBaseUpdate: false, approved: true });
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    const secondReview = await fixture.runningWorker("review");
    expect(secondReview).toMatchObject({ id: firstReview.id, worktreePath: firstReview.worktreePath, issueWorkerId: started.id, headSha: updatedHead });
    const secondReviewReceipt = await fixture.completedAssistantTurn(secondReview);
    expect(secondReviewReceipt.sessionId).toBe(firstReviewReceipt.sessionId);
    expect(secondReviewReceipt.resumedSessionId).toBe(firstReviewReceipt.sessionId);
    expect(secondReviewReceipt.previousMessages).toEqual(expect.arrayContaining([
      { role: "assistant", content: expect.stringContaining("No actionable findings.") },
    ]));
    expect(secondReviewReceipt.localReview).toMatchObject({ baseSha: targetHead, mergeBaseSha: targetHead, headSha: updatedHead });
    expect(secondReviewReceipt.context.reviewScope).toMatchObject({ kind: "rewritten", previous: { headSha: implementation.headSha }, current: { headSha: updatedHead } });
    expect(secondReviewReceipt.localReview!.diff).not.toContain("diff --git a/solution.txt b/solution.txt");
    expect(secondReviewReceipt.localReview!.diff).toContain("diff --git a/target.txt b/target.txt");
    expect(secondReviewReceipt.args.at(-1)).toContain("Inspect their resolutions with git show --remerge-diff");
    expect((await fixture.worker(started.id)).pendingPublication).toBeUndefined();
    expect(merge).not.toHaveBeenCalled();
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(targetHead);

    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    await vi.waitFor(async () => {
      fixture.advanceTime(5_001);
      await fixture.workflow.poll();
      expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    }, { timeout: 2_000, interval: 20 });
    expect(fixture.provider.submissions.map(({ event, headSha }) => ({ event, headSha }))).toEqual([
      { event: "approve", headSha: implementation.headSha },
      { event: "approve", headSha: updatedHead },
    ]);
    expect(merge).toHaveBeenCalledExactlyOnceWith(7, updatedHead, targetHead);
    expect(fixture.provider.merges).toEqual([updatedHead]);
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(updatedHead);
    expect(fixture.provider.issue.state).toBe("closed");
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    for (const worker of [started, firstReview, secondReview]) await expectMissing(worker.worktreePath!);
    for (const receipt of [implementation, firstReviewReceipt, secondReviewReceipt]) {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      await fixture.expectFinishedAttempt(receipt);
    }
  }, 30_000);

  it.each(["pause", "stop"] as const)("%s stops the issue and its automatic reviewer until the issue is resumed", async action => {
    const fixture = await LifecycleFixture.create({ autoReview: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    await fixture.completedAssistantTurn(started);
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const receipt = await fixture.completedAssistantTurn(reviewer, false);

    await fixture.workflow[action](action === "pause" ? started.id : reviewer.id);
    const expectedStatus = action === "pause" ? "paused" : "stopped";
    expect(await fixture.worker(started.id)).toMatchObject({ status: expectedStatus, autoReview: { enabled: true, phase: "reviewing", reviewWorkerId: reviewer.id } });
    expect(await fixture.worker(reviewer.id)).toMatchObject({ status: expectedStatus });
    expect(await processIsRunning(receipt.pid)).toBe(false);
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.provider.submissions).toEqual([]);
    expect(fixture.provider.merges).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);

    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "false");
    await fixture.workflow.resume(started.id, fixture.placement);
    const resumed = await fixture.runningWorker("review");
    expect(resumed).toMatchObject({ id: reviewer.id, worktreePath: reviewer.worktreePath, issueWorkerId: started.id, headSha: reviewer.headSha, startedAt: reviewer.startedAt });
    const resumedReceipt = await fixture.completedAssistantTurn(resumed);
    expect(resumedReceipt.resumedSessionId).toBe(receipt.sessionId);
    expect(resumedReceipt.previousMessages).toEqual(expect.arrayContaining([
      { role: "assistant", content: expect.stringContaining("Add regression coverage before merging.") },
    ]));
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.provider.submissions).toEqual([]);
  }, 25_000);

  it("keeps an interrupted automatic review paused across restart and resumes from the saved review phase", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    await fixture.completedAssistantTurn(started);
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const receipt = await fixture.completedAssistantTurn(reviewer, false);

    await fixture.restartWorkflow();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "paused", autoReview: { enabled: true, phase: "reviewing", placement: fixture.placement, reviewWorkerId: reviewer.id } });
    expect(await fixture.worker(reviewer.id)).toMatchObject({ status: "paused" });
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect((await fs.stat(reviewer.worktreePath!)).isDirectory()).toBe(true);
    expect((await fs.stat(receipt.sessionPath!)).isFile()).toBe(true);
    expect((await fs.stat(receipt.reportPath)).isFile()).toBe(true);
    await expectMissing(receipt.tabContextPath);
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.provider.submissions).toEqual([]);

    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "false");
    await fixture.workflow.resume(started.id, fixture.placement);
    const resumed = await fixture.runningWorker("review");
    expect(resumed).toMatchObject({ id: reviewer.id, worktreePath: reviewer.worktreePath, issueWorkerId: started.id, headSha: reviewer.headSha, startedAt: reviewer.startedAt });
    const resumedReceipt = await fixture.completedAssistantTurn(resumed);
    expect(resumedReceipt.resumedSessionId).toBe(receipt.sessionId);
    expect(resumedReceipt.previousMessages).toEqual(expect.arrayContaining([
      { role: "assistant", content: expect.stringContaining("Add regression coverage before merging.") },
    ]));
    expect(fixture.factory.processes).toHaveLength(3);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.provider.submissions).toEqual([]);
  }, 25_000);

  it.each(["pause", "stop", "restart"] as const)("resumes a reviewer after %s when the target conflicts, then rebases and reviews the new commit", async interruption => {
    const fixture = await LifecycleFixture.create({ autoReview: true, approveFirst: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    const implementation = await fixture.completedAssistantTurn(started);
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const receipt = await fixture.completedAssistantTurn(reviewer, false);
    if (interruption === "restart") await fixture.restartWorkflow();
    else await fixture.workflow[interruption](reviewer.id);
    expect(await processIsRunning(receipt.pid)).toBe(false);

    const targetHead = await fixture.conflictMainWithIssue();
    fixture.provider.detectConflicts = true;
    vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "false");
    await fixture.workflow.resume(interruption === "stop" ? started.id : reviewer.id, fixture.placement);
    const resumed = await fixture.runningWorker("review");
    expect(resumed).toMatchObject({ id: reviewer.id, worktreePath: reviewer.worktreePath, headSha: implementation.headSha });
    expect(await fixture.worker(started.id)).toMatchObject({ status: "awaiting_review" });
    const resumedReceipt = await fixture.completedAssistantTurn(resumed);
    expect(resumedReceipt.resumedSessionId).toBe(receipt.sessionId);
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();

    const resolving = await fixture.runningWorker("issue");
    expect(resolving).toMatchObject({ id: started.id, rebaseRecovery: { phase: "resolving", targetHeadSha: targetHead } });
    const resolution = await fixture.completedAssistantTurn(resolving);
    expect(await fixture.reports.read(resolving.attemptId!)).toMatchObject({ rebase: { outcome: "resolved", validation: "passed" } });
    await fixture.workflow.poll();

    const freshReview = await fixture.runningWorker("review");
    expect(freshReview).toMatchObject({
      id: reviewer.id,
      headSha: resolution.headSha,
      reviewHistory: [expect.objectContaining({ headSha: implementation.headSha, event: "approve", status: "draft" })],
    });
    expect(resolution.headSha).not.toBe(implementation.headSha);
    expect(await git(fixture.origin, "rev-parse", started.branch!)).toBe(resolution.headSha);
    expect(fixture.gitPushes[1]).toContain(`--force-with-lease=refs/heads/${started.branch}:${implementation.headSha}`);
    expect(fixture.provider.submissions).toEqual([]);
    expect(fixture.provider.merges).toEqual([]);
  }, 30_000);

  it("retains an uncertain automatic review without reposting or launching more work", async () => {
    const fixture = await LifecycleFixture.create({ autoReview: true });
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement, true);
    await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const reviewer = await fixture.runningWorker("review");
    const receipt = await fixture.completedAssistantTurn(reviewer);
    const postReview = vi.spyOn(fixture.provider, "postReview").mockImplementationOnce(async (number, review) => {
      await LocalForgeProvider.prototype.postReview.call(fixture.provider, number, review);
      throw new Error("The review was submitted but its response was lost.");
    });

    await fixture.workflow.poll();
    expect(await fixture.worker(reviewer.id)).toMatchObject({ draft: { status: "post_failed", event: "request_changes", headSha: reviewer.headSha }, worktreePath: reviewer.worktreePath });
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(fixture.sessions.getTab(reviewer.tabId!).status).toBe("completed");
    expect((await fs.stat(reviewer.worktreePath!)).isDirectory()).toBe(true);
    expect((await fs.stat(receipt.sessionPath!)).isFile()).toBe(true);
    await fixture.expectFinishedAttempt(receipt);
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();
    await expect(fixture.workflow.resume(started.id, fixture.placement)).rejects.toThrow(/reconciled.*will not repost/i);
    await fixture.workflow.poll();

    expect(postReview).toHaveBeenCalledTimes(1);
    expect(fixture.provider.submissions).toHaveLength(1);
    expect(fixture.provider.merges).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    expect(await fixture.worker(reviewer.id)).toMatchObject({ draft: { status: "post_failed" } });
  }, 20_000);

  it("pauses publication confirmation without losing its report or launching another worker on resume", async () => {
    const fixture = await LifecycleFixture.create();
    const { worker, receipt, showCurrentHead } = await fixture.startAwaitingPublication();
    const checkpoint = worker.pendingPublication;
    const reads = vi.spyOn(fixture.provider, "getChangeRequestStatus");
    await fixture.workflow.pause(worker.id);
    reads.mockClear();
    showCurrentHead();
    fixture.advanceTime(5_001);
    await fixture.workflow.poll();

    expect(await fixture.worker(worker.id)).toMatchObject({ status: "paused", pendingPublication: checkpoint });
    expect(reads).not.toHaveBeenCalled();
    expect(fixture.provider.discussionReplies).toEqual([]);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(await processIsRunning(receipt.pid)).toBe(false);

    const confirmed = await fixture.workflow.resume(worker.id, fixture.placement);
    expect(confirmed.status).toBe("awaiting_review");
    expect(confirmed.pendingPublication).toBeUndefined();
    expect(fixture.provider.discussionReplies).toHaveLength(1);
    expect(fixture.provider.resolvedDiscussions).toEqual(["empty-input"]);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    await expectMissing(receipt.codexHome, receipt.tabContextPath);
  }, 20_000);

  it("reconciles delayed publication across restart without another coding turn, push, or discussion reply", async () => {
    const fixture = await LifecycleFixture.create();
    const createRequest = vi.spyOn(fixture.provider, "createChangeRequest");
    const { worker, receipt, showCurrentHead } = await fixture.startAwaitingPublication();
    const confirmationStartedAt = worker.pendingPublication!.confirmationStartedAt!;
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(confirmationStartedAt) + 120_001);
    await fixture.workflow.poll();
    const deferred = await fixture.worker(worker.id);
    const checkpoint = deferred.pendingPublication!;
    expect(deferred).toMatchObject({ status: "awaiting_publication", error: expect.stringContaining("once per minute"), pendingPublication: { confirmationStartedAt } });
    expect(checkpoint.confirmationObservations).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "status", heads: [{ source: "github.graphql.status", headSha: checkpoint.headSha }] }),
      expect.objectContaining({ source: "change", heads: [{ source: "github.snapshot", headSha: checkpoint.previousHeadSha }] }),
      expect.objectContaining({ reason: "deferred" }),
    ]));
    expect(Date.parse(checkpoint.nextConfirmationAt!)).toBe(Date.now() + 60_000);

    await fixture.restartWorkflow();
    expect(await fixture.worker(worker.id)).toMatchObject({ status: "awaiting_publication", pendingPublication: checkpoint });
    expect((await fixture.store.read())[0]?.pendingPublication).toEqual(checkpoint);
    const reads = vi.spyOn(fixture.provider, "getChangeRequestStatus");
    showCurrentHead();
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkpoint.nextConfirmationAt!) - 1);
    await fixture.workflow.poll();
    expect(reads).not.toHaveBeenCalled();
    expect(fixture.provider.discussionReplies).toEqual([]);
    expect(fixture.provider.resolvedDiscussions).toEqual([]);

    await fixture.restartWorkflow();
    await fixture.workflow.poll();
    expect(reads).not.toHaveBeenCalled();
    expect((await fixture.worker(worker.id)).pendingPublication).toEqual(checkpoint);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(checkpoint.nextConfirmationAt!));
    await fixture.workflow.poll();
    await fixture.workflow.poll();
    await fixture.restartWorkflow();
    await fixture.workflow.poll();

    const confirmed = await fixture.worker(worker.id);
    expect(confirmed).toMatchObject({ status: "awaiting_review", headSha: checkpoint.headSha });
    expect(confirmed.pendingPublication).toBeUndefined();
    expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(checkpoint.headSha);
    expect(await git(fixture.origin, "rev-parse", worker.branch!)).toBe(checkpoint.headSha);
    expect(fixture.provider.discussionReplies).toHaveLength(1);
    expect(fixture.provider.discussionReplies[0]).toMatchObject({ discussionId: "empty-input", headSha: checkpoint.headSha });
    expect(fixture.provider.resolvedDiscussions).toEqual(["empty-input"]);
    expect(createRequest).toHaveBeenCalledOnce();
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(await processIsRunning(receipt.pid)).toBe(false);
    await expectMissing(receipt.codexHome, receipt.tabContextPath);
  }, 20_000);

  it("stops automatic publication confirmation after thirty minutes while preserving the completed work", async () => {
    const fixture = await LifecycleFixture.create();
    const { worker, receipt, showCurrentHead } = await fixture.startAwaitingPublication();
    const { confirmationStartedAt, headSha, previousHeadSha, report } = worker.pendingPublication!;
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(confirmationStartedAt!) + 30 * 60_000);
    await fixture.workflow.poll();

    const stopped = await fixture.worker(worker.id);
    expect(stopped).toMatchObject({ status: "failed", error: expect.stringContaining("after 30 minutes"), worktreePath: worker.worktreePath,
      pendingPublication: { confirmationStartedAt, headSha, previousHeadSha, report } });
    expect(stopped.pendingPublication!.nextConfirmationAt).toBeUndefined();
    expect(stopped.pendingPublication!.confirmationObservations).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "exhausted" })]));
    expect((await fixture.store.read())[0]?.pendingPublication).toEqual(stopped.pendingPublication);
    expect(await git(worker.worktreePath!, "rev-parse", "HEAD")).toBe(headSha);
    expect(await git(fixture.origin, "rev-parse", worker.branch!)).toBe(headSha);
    const reads = vi.mocked(fixture.provider.getChangeRequest).mock.calls.length;
    fixture.advanceTime(60_001);
    await fixture.workflow.poll();
    expect(fixture.provider.getChangeRequest).toHaveBeenCalledTimes(reads);
    expect(fixture.provider.discussionReplies).toEqual([]);
    expect(fixture.provider.resolvedDiscussions).toEqual([]);

    showCurrentHead();
    expect(await fixture.workflow.resume(worker.id, fixture.placement)).toMatchObject({ status: "awaiting_review", headSha });
    expect(fixture.provider.discussionReplies).toHaveLength(1);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(2);
    expect(await processIsRunning(receipt.pid)).toBe(false);
    await expectMissing(receipt.codexHome, receipt.tabContextPath);
  }, 20_000);

  it("removes coding and running review workers after an external merge closes their issue and deletes the branch", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    const codingReceipt = await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const coding = await fixture.worker(started.id);
    expect(coding.status).toBe("awaiting_review");

    const review = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const reviewReceipt = await fixture.completedAssistantTurn(review);
    expect(await processIsRunning(reviewReceipt.pid)).toBe(true);
    expect(await fixture.reports.read(review.attemptId!)).toBeDefined();
    const unrelatedDirectory = path.join(fixture.root, "unrelated-work");
    await fs.mkdir(unrelatedDirectory);
    await fs.writeFile(path.join(unrelatedDirectory, "keep.txt"), "Unrelated work\n");
    const unrelatedTab = await fixture.sessions.createTab({ pluginId: "forge", cwd: unrelatedDirectory, title: "Unrelated Forge tab" });

    await fixture.provider.mergeExternally(7);
    await git(fixture.origin, "update-ref", "-d", `refs/heads/${coding.branch}`);
    const status = await fixture.provider.getChangeRequestStatus(7);
    expect(status).toMatchObject({ merged: true, headSha: coding.headSha, linkedIssues: [{ number: 1, state: "closed" }] });
    const details = vi.spyOn(fixture.provider, "getChangeRequest");
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();

    expect(details).not.toHaveBeenCalled();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.provider.submissions).toEqual([]);
    expect(await processIsRunning(reviewReceipt.pid)).toBe(false);
    expect(await processIsRunning(codingReceipt.pid)).toBe(false);
    await expectMissing(coding.worktreePath!, review.worktreePath!);
    for (const receipt of [codingReceipt, reviewReceipt]) {
      await fixture.expectFinishedAttempt(receipt, { retainReport: receipt === reviewReceipt });
      await expectMissing(path.dirname(receipt.tabContextPath));
    }
    expect(await fixture.workflow.workerHistory(review.id)).toMatchObject({ tabId: review.tabId });
    expect(fixture.sessions.listTabs().map(tab => tab.id)).toEqual([unrelatedTab.id]);
    expect(await fs.readFile(path.join(unrelatedDirectory, "keep.txt"), "utf8")).toBe("Unrelated work\n");
    expect(await git(fixture.origin, "rev-parse", "main")).toBe(coding.headSha);
    expect(await fs.readFile(path.join(fixture.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
  }, 20_000);

  it("retains unpublished files when an external merge retires a completed worker", async () => {
    const fixture = await LifecycleFixture.create();
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    await fixture.completedAssistantTurn(started);
    await fixture.workflow.poll();
    const resumed = await fixture.workflow.resume(started.id, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(resumed);
    const localEdit = path.join(resumed.worktreePath!, "unpublished.txt");
    await fs.writeFile(localEdit, "Keep this local edit\n");
    await fixture.provider.mergeExternally(7);
    await git(fixture.origin, "update-ref", "-d", `refs/heads/${resumed.branch}`);

    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    const retired = await fixture.worker(started.id);
    expect(retired).toMatchObject({ status: "completed", retainedWorkspace: { worktreePath: resumed.worktreePath, retainedPaths: ["unpublished.txt"] } });
    expect(retired.worktreePath).toBeUndefined();
    expect(retired.error).toBeUndefined();
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect(await fs.readFile(localEdit, "utf8")).toBe("Keep this local edit\n");
    await fixture.expectFinishedAttempt(receipt, { retainReport: true });
    await expectMissing(path.dirname(receipt.tabContextPath));

    await fixture.restartWorkflow();
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect(await fixture.worker(started.id)).toMatchObject({ status: "completed", retainedWorkspace: retired.retainedWorkspace });
    expect((await fixture.worker(started.id)).worktreePath).toBeUndefined();
    expect(await fs.readFile(localEdit, "utf8")).toBe("Keep this local edit\n");
    expect(await git(resumed.worktreePath!, "rev-parse", "HEAD")).toBe(receipt.headSha);
    expect(fixture.factory.processes).toHaveLength(2);
    expect(fixture.gitPushes).toHaveLength(1);
    expect(fixture.sessions.listTabs()).toEqual([]);
  }, 20_000);

  it("reviews a complete local diff larger than the provider limit, stops the process, and submits the edited draft", async () => {
    const fixture = await LifecycleFixture.create();
    const reviewContent = ["A public return value", ...Array.from({ length: 20_049 }, (_, index) => `Review line ${index + 2}`)].join("\n") + "\n";
    const reviewBase = await git(fixture.origin, "rev-parse", "main");
    const reviewHead = await fixture.seedReview(reviewContent);
    const started = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const receipt = await fixture.completedAssistantTurn(started);
    expect(receipt.templateId).toBe("fixture-review");
    expect(receipt.args.slice(receipt.args.indexOf("--model"), receipt.args.indexOf("--model") + 4)).toEqual(["--model", "gpt-6-astra", "--config", 'model_reasoning_effort="max"']);
    expect(receipt.gitAuthorizationPresent).toBe(false);
    await expectMissing(fixture.repositoryPath);
    expect(receipt.skillIds).toBe("fixture-reviewing");
    expect(receipt.headSha).toBe(reviewHead);
    expect(receipt.context.item).toMatchObject({ baseSha: reviewBase, headSha: reviewHead });
    expect(receipt.context.item).not.toHaveProperty("diff");
    expect(receipt.localReview).toMatchObject({ baseSha: reviewBase, mergeBaseSha: reviewBase, headSha: reviewHead });
    expect(receipt.localReview!.diff).toContain("diff --git a/review.txt b/review.txt");
    const addedLines = receipt.localReview!.diff.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++"));
    expect(addedLines).toHaveLength(20_050);
    expect(addedLines.map(line => line.slice(1)).join("\n")).toBe(reviewContent.trimEnd());
    expect(await git(started.worktreePath!, "status", "--porcelain")).toBe("");
    await fixture.workflow.poll();

    const reviewed = await fixture.worker(started.id);
    expect(reviewed).toMatchObject({ status: "completed", draft: { status: "draft", headSha: reviewHead, comments: [{ body: "Explain the public return value.", path: "review.txt", line: 1, side: "RIGHT" }] } });
    expect(fixture.provider.submissions).toEqual([]);
    expect(fixture.sessions.getTab(started.tabId!).status).toBe("completed");
    expect(await processIsRunning(receipt.pid)).toBe(false);
    expect((await fs.stat(started.worktreePath!)).isDirectory()).toBe(true);
    expect((await fs.stat(receipt.sessionPath!)).isFile()).toBe(true);
    await fixture.expectFinishedAttempt(receipt);

    await fixture.workflow.saveReview(started.id, reviewed.draft!.id, {
      event: "request_changes",
      body: "Please clarify this contract before merging.",
      comments: [{ body: "Document the result for an empty input.", path: "review.txt", line: 1, side: "RIGHT" }],
    });
    const submitted = await fixture.workflow.submitReview(started.id, reviewed.draft!.id);
    expect(submitted.draft?.status).toBe("posted");
    expect(fixture.provider.submissions).toEqual([{
      headSha: reviewHead,
      event: "request_changes",
      body: "Please clarify this contract before merging.",
      comments: [{ body: "Document the result for an empty input.", path: "review.txt", line: 1, side: "RIGHT" }],
    }]);
    expect(fixture.providerRoles.every((role) => role === "reviewer")).toBe(true);
    expect(fixture.gitAccessRoles).toEqual(["reviewer"]);
    expect((await fixture.store.read())[0]?.draft?.status).toBe("posted");
  }, 20_000);

  it("reuses the retained reviewer for rewritten history and a README-only follow-up after restart", async () => {
    const fixture = await LifecycleFixture.create();
    const firstHead = await fixture.seedReview();
    const first = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const firstReceipt = await fixture.completedAssistantTurn(first);
    expect(firstReceipt.context.reviewScope).toMatchObject({ kind: "initial", current: { headSha: firstHead } });
    expect(firstReceipt.args.at(-1)).toContain(`git diff --no-ext-diff --no-textconv ${firstReceipt.context.item.baseSha}...${firstHead} --`);
    expect(firstReceipt.sessionPath).toBe(path.join(firstReceipt.codexHome, "sessions", "fixture", `rollout-${firstReceipt.sessionId}.jsonl`));
    expect(firstReceipt.previousMessages).toHaveLength(1);
    const checkout = await fs.stat(first.worktreePath!);
    await fixture.workflow.poll();
    expect(fixture.sessions.getTab(first.tabId!).status).toBe("completed");
    await fixture.expectFinishedAttempt(firstReceipt);
    const initialDraft = (await fixture.worker(first.id)).draft!;
    await fixture.workflow.saveReview(first.id, initialDraft.id, {
      event: "request_changes",
      body: "Please document empty inputs.",
      comments: [{ body: "Describe the empty-input result.", path: "review.txt", line: 1, side: "RIGHT" }],
    });
    const posted = await fixture.workflow.submitReview(first.id, initialDraft.id);
    const firstDraft = posted.draft!;
    expect(firstDraft).toMatchObject({ id: first.attemptId, startedAt: first.startedAt, headSha: firstHead, status: "posted" });
    expect((await fs.stat(first.worktreePath!)).ino).toBe(checkout.ino);
    expect(await processIsRunning(firstReceipt.pid)).toBe(false);

    const nextBase = await fixture.advanceMain();
    const nextHead = await fixture.advanceReview("An empty input returns no value.\n");
    const second = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    expect(second).toMatchObject({ id: first.id, worktreePath: first.worktreePath, autoPost: false, headSha: nextHead, reviewHistory: [firstDraft] });
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(second.startedAt).not.toBe(first.startedAt);
    expect((await fs.stat(second.worktreePath!)).ino).toBe(checkout.ino);
    const secondReceipt = await fixture.completedAssistantTurn(second);
    expect(secondReceipt.resumedSessionId).toBe(firstReceipt.sessionId);
    expect(secondReceipt.sessionPath).toBe(firstReceipt.sessionPath);
    expect(secondReceipt.previousMessages).toEqual([
      ...firstReceipt.previousMessages!,
      { role: "user", content: firstReceipt.args.at(-1) },
      { role: "assistant", content: expect.stringContaining("The return value needs documentation.") },
    ]);
    expect(secondReceipt.context.item.comments).toEqual(expect.arrayContaining([
      expect.objectContaining({ body: "Describe the empty-input result." }),
    ]));
    expect(secondReceipt.localReview).toMatchObject({ baseSha: nextBase, mergeBaseSha: nextBase, headSha: nextHead });
    expect(secondReceipt.context.reviewScope).toMatchObject({ kind: "rewritten", previous: { headSha: firstHead }, current: { headSha: nextHead, baseSha: nextBase } });
    expect(secondReceipt.localReview!.diff).toContain("+An empty input returns no value.");
    expect(secondReceipt.localReview!.diff).toContain("diff --git a/target.txt b/target.txt");
    expect(secondReceipt.args.at(-1)).toContain("Distinguish already-reviewed work and upstream changes");
    expect(await git(second.worktreePath!, "status", "--porcelain")).toBe("");
    await fixture.workflow.poll();
    expect(fixture.sessions.getTab(second.tabId!).status).toBe("completed");
    await fixture.expectFinishedAttempt(secondReceipt);

    const completed = await fixture.worker(first.id);
    expect(completed).toMatchObject({ status: "completed", reviewHistory: [firstDraft], draft: { id: second.attemptId, startedAt: second.startedAt, headSha: nextHead, status: "draft" } });
    expect(fixture.provider.submissions).toHaveLength(1);
    await fixture.restartWorkflow();
    expect(await fixture.worker(first.id)).toMatchObject({ status: "completed", worktreePath: first.worktreePath, reviewHistory: [firstDraft], draft: completed.draft });
    expect((await fs.stat(first.worktreePath!)).ino).toBe(checkout.ino);
    const readmeHead = await fixture.advanceReview("# Return value\n\nAn empty input returns no value.\n", "README.md");
    const third = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const thirdReceipt = await fixture.completedAssistantTurn(third);
    expect(thirdReceipt.resumedSessionId).toBe(firstReceipt.sessionId);
    expect(thirdReceipt.context.reviewScope).toEqual({
      kind: "incremental",
      previous: { headSha: nextHead, baseSha: nextBase, mergeBaseSha: nextBase },
      current: { headSha: readmeHead, baseSha: nextBase, mergeBaseSha: nextBase },
    });
    expect(thirdReceipt.context.previousReviews).toEqual([firstDraft, completed.draft]);
    expect(thirdReceipt.args.at(-1)).toContain(`git diff --no-ext-diff --no-textconv ${nextHead} ${readmeHead} --`);
    expect(thirdReceipt.args.at(-1)).not.toContain(`${nextBase}...${readmeHead}`);
    expect(thirdReceipt.args.at(-1)).not.toContain("Inspect every changed file");
    expect(thirdReceipt.args.at(-1)).toContain("a documentation-only follow-up needs the documentation delta");
    expect(thirdReceipt.localReview!.diff).toContain("diff --git a/README.md b/README.md");
    expect(thirdReceipt.localReview!.diff).not.toContain("diff --git a/review.txt b/review.txt");
    expect(thirdReceipt.localReview!.diff).not.toContain("diff --git a/target.txt b/target.txt");
    expect(await git(third.worktreePath!, "diff", "--name-only", nextHead, readmeHead, "--")).toBe("README.md");
    await fixture.workflow.poll();
    expect(await fixture.worker(first.id)).toMatchObject({
      status: "completed", reviewBaseline: { reviewId: third.attemptId, revision: { headSha: readmeHead } },
      draft: { headSha: readmeHead, body: expect.stringContaining(`Review scope: incremental, ${nextHead} → ${readmeHead}`) },
    });
    expect(fixture.factory.processes).toHaveLength(3);
    expect(await fixture.sessionRequests("thread/start")).toEqual([expect.objectContaining({ cwd: first.worktreePath, ephemeral: false })]);
    expect(await fixture.sessionRequests("thread/inject_items")).toHaveLength(1);

    await fixture.provider.mergeExternally(7);
    fixture.advanceCleanupInterval();
    await fixture.workflow.poll();
    expect((await fixture.workflow.dashboard()).workers).toEqual([]);
    expect(await fixture.store.read()).toEqual([]);
    expect(fixture.sessions.listTabs()).toEqual([]);
    await expectMissing(first.worktreePath!);
    for (const receipt of [firstReceipt, secondReceipt, thirdReceipt]) {
      expect(await processIsRunning(receipt.pid)).toBe(false);
      await fixture.expectFinishedAttempt(receipt);
    }
    const retainedConversation = await fs.readFile(firstReceipt.sessionPath!, "utf8");
    expect(retainedConversation).toContain(firstHead);
    expect(retainedConversation).toContain(nextHead);
    expect(retainedConversation).toContain(readmeHead);
    expect(retainedConversation).toContain("The return value needs documentation.");
  }, 30_000);

  it("keeps conversations separate for different requests at the same commit and resumes the older request explicitly", async () => {
    const fixture = await LifecycleFixture.create();
    const headSha = await fixture.seedReview();
    await git(fixture.origin, "branch", "review-other", headSha);
    fixture.provider.changes.set(8, { ...structuredClone(fixture.provider.changes.get(7)!), number: 8, title: "An independent request", url: "https://github.com/fixture/cloudx/pull/8", headBranch: "review-other" });
    const first = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const firstReceipt = await fixture.completedAssistantTurn(first);
    const other = await fixture.workflow.startReview(repository, 8, false, fixture.placement);
    const otherReceipt = await fixture.completedAssistantTurn(other);
    expect(other.id).not.toBe(first.id);
    expect(other.worktreePath).not.toBe(first.worktreePath);
    expect(otherReceipt.headSha).toBe(firstReceipt.headSha);
    expect(otherReceipt.sessionId).not.toBe(firstReceipt.sessionId);
    expect(otherReceipt.sessionPath).not.toBe(firstReceipt.sessionPath);
    expect(firstReceipt.previousMessages).toHaveLength(1);
    expect(otherReceipt.previousMessages).toHaveLength(1);
    expect(otherReceipt.previousMessages).not.toEqual(firstReceipt.previousMessages);
    await fixture.workflow.poll();

    const resumed = await fixture.workflow.startReview(repository, 7, false, fixture.placement);
    const resumedReceipt = await fixture.completedAssistantTurn(resumed);
    expect(resumed.id).toBe(first.id);
    expect(resumedReceipt.resumedSessionId).toBe(firstReceipt.sessionId);
    expect(resumedReceipt.resumedSessionId).not.toBe(otherReceipt.sessionId);
    expect(resumedReceipt.previousMessages).toEqual([
      ...firstReceipt.previousMessages!,
      { role: "user", content: firstReceipt.args.at(-1) },
      { role: "assistant", content: expect.stringContaining("The return value needs documentation.") },
    ]);
    expect(await fixture.sessionRequests("thread/start")).toHaveLength(2);
    expect(await fixture.sessionRequests("thread/inject_items")).toHaveLength(2);
    expect((await fixture.worker(other.id)).reviewHistory ?? []).toEqual([]);
    await fixture.workflow.poll();
    expect(fixture.factory.processes).toHaveLength(3);
    for (const receipt of [firstReceipt, otherReceipt, resumedReceipt]) expect(await processIsRunning(receipt.pid)).toBe(false);
  }, 30_000);
});

// The collector regression launches this opt-in test in a separate Vitest run.
// Its failures and deadlines must reach the real afterEach hook.
if (process.env.CLOUDX_FORGE_LIFECYCLE_PROBE) {
  it("Forge lifecycle diagnostic probe", async ({ signal }) => {
    const scenario = process.env.CLOUDX_FORGE_LIFECYCLE_PROBE;
    const fixture = await LifecycleFixture.create();
    const evidence = path.resolve(process.env.CLOUDX_FORGE_LIFECYCLE_REPORTS!, "..", "probe.json");
    await fs.writeFile(evidence, JSON.stringify({ root: fixture.root }));
    const remove = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (file === fixture.root) {
        let beforeRemoval;
        try { beforeRemoval = JSON.parse(await fs.readFile(fixture.diagnostics.file, "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        await fs.writeFile(evidence, JSON.stringify({ root: fixture.root, beforeRemoval }));
      }
      return remove(file, options);
    });
    if (scenario === "launch") {
      vi.spyOn(OwnedAppServerTransport, "create").mockImplementation(async (owner, _launch, signal) => {
        const operationSignal = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal;
        operationSignal.throwIfAborted();
        await new Promise<void>(resolve => operationSignal.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("Controlled launch released by shutdown.");
      });
      await fixture.workflow.startIssue(repository, 1, fixture.placement);
      return;
    }
    if (scenario === "cleanup-timeout") {
      const dispose = fixture.workflow.dispose.bind(fixture.workflow);
      vi.spyOn(fixture.workflow, "dispose").mockImplementation(async () => {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        await dispose();
      });
      return;
    }
    if (scenario === "completion") vi.stubEnv("FORGE_FIXTURE_HOLD_COMPLETION", "true");
    const started = await fixture.workflow.startIssue(repository, 1, fixture.placement);
    if (scenario === "completion") {
      // Keep the real report and assistant alive while native completion stalls.
      // The fixture's wall clock must not affect diagnostic elapsed durations.
      fixture.advanceTime(3_600_000);
      await fixture.completedAssistantTurn(started);
      return;
    }
    await fixture.completedAssistantTurn(started);
    if (scenario === "body-and-cleanup") {
      const dispose = fixture.workflow.dispose.bind(fixture.workflow);
      vi.spyOn(fixture.workflow, "dispose").mockImplementation(async () => {
        await dispose();
        throw new Error("private cleanup detail: " + sourceAuth);
      });
      throw new Error("private body detail: " + sourceAuth);
    }
    if (scenario !== "pass") throw new Error("Unknown Forge diagnostic probe.");
  });
}

interface AssistantReceipt {
  pid: number;
  ownedChildPid?: number;
  trustedProjectPath: string;
  gitAuthorizationPresent: boolean;
  args: string[];
  templateId: string;
  skillIds: string;
  codexHome: string;
  reportPath: string;
  contextPath: string;
  tabContextPath: string;
  headSha: string;
  sessionId?: string;
  resumedSessionId?: string;
  sessionPath?: string;
  previousMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  localReview?: { baseSha: string; mergeBaseSha: string; headSha: string; diff: string };
  context: { item: ForgeIssueDetail & Partial<ForgeChangeRequest>; issues?: ForgeIssueDetail[]; batch?: ForgeWorker["batch"] & { name: string }; change?: ForgeChangeRequest; rebaseRecovery?: ForgeWorker["rebaseRecovery"]; reviewScope?: ForgeReviewScope; previousReviews?: ForgeReviewDraft[] };
}

class RecordingTerminalFactory extends NodePtyTerminalProcessFactory {
  readonly processes: TerminalProcess[] = [];
  override async spawn(...args: Parameters<NodePtyTerminalProcessFactory["spawn"]>) {
    const terminal = await super.spawn(...args);
    this.processes.push(terminal);
    return terminal;
  }
}

class LifecycleFixture {
  readonly origin: string;
  readonly repositoryPath: string;
  readonly dataDir: string;
  readonly codexHome: string;
  readonly provider: LocalForgeProvider;
  private readonly testContext = testContext;
  readonly diagnostics = new ForgeLifecycleDiagnostics(process.env.CLOUDX_FORGE_LIFECYCLE_REPORTS);
  readonly factory = new RecordingTerminalFactory();
  private observedWorkers: ForgeWorker[] = [];
  readonly notifications = new NotificationsPlugin();
  readonly providerRoles: ForgeCredentialRole[] = [];
  readonly gitAccessRoles: ForgeCredentialRole[] = [];
  readonly gitPushes: string[][] = [];
  readonly sources: CodexStateSources;
  readonly workspace: WorkspaceLayoutStore;
  sessions: SessionStore;
  readonly reports: ForgeWorkerReports;
  readonly store: ForgeWorkflowStore;
  workflow: ForgeWorkflowService;
  readonly workflowDependencies: ForgeWorkflowDependencies;
  readonly catalog: RulesSkillsCatalogService;
  readonly runtimeDependencies: ForgeRuntimeDependencies;
  readonly config: ConfigService;
  private readonly plugins = new PluginRegistry();
  private readonly lostSessions: SessionStore[] = [];
  readonly models: Pick<ForgeSettings, "workerModel" | "workerReasoningEffort" | "reviewModel" | "reviewReasoningEffort"> = {
    workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "max",
  };

  private constructor(readonly root: string) {
    this.origin = path.join(root, "origin.git");
    this.repositoryPath = path.join(root, "repository");
    this.dataDir = path.join(root, "data");
    this.codexHome = path.join(root, "codex-home");
    const pathPolicy = new PathPolicy([root]);
    this.workspace = new WorkspaceLayoutStore(this.dataDir, pathPolicy);
    this.catalog = new RulesSkillsCatalogService(this.dataDir);
    this.sources = new CodexStateSources(this.dataDir);
    this.plugins.register(new CodexTerminalPlugin(this.factory, undefined, this.dataDir, this.sources));
    this.plugins.register(new ForgePlugin(() => { throw new Error("Forge hooks are outside this runtime fixture."); }));
    this.config = new ConfigService(this.dataDir, () => this.plugins.list());
    const settings = new ForgeSettingsService(this.config, {
      credential: () => { throw new Error("Provider credentials are outside this runtime fixture."); },
      workerAuthors: () => [],
    });
    this.sessions = new SessionStore(this.plugins, pathPolicy, new TabContextService(this.dataDir), undefined, this.workspace, this.catalog);
    this.runtimeDependencies = {
      sessions: this.sessions,
      workspace: this.workspace,
      workspaceCommands: new WorkspaceCommandService(this.sessions, this.workspace),
      rulesSkills: this.catalog,
      dataDir: this.dataDir,
      pathPolicy,
      isRepositoryTrusted: candidate => settings.isRepositoryTrusted(candidate),
      gitAccess: async (_repository, role) => {
        this.gitAccessRoles.push(role);
        return { cloneUrl: "https://github.com/fixture/cloudx.git", authorization: `Basic fixture-${role}-secret` };
      },
      git: async (cwd, args, _signal, environment) => {
        if (args[0] === "push") this.gitPushes.push([...args]);
        return executeGit(cwd, args.map((argument) => argument === "https://github.com/fixture/cloudx.git" && ["fetch", "push", "ls-remote"].includes(args[0]!) ? this.origin : argument), environment);
      },
    };
    const spawn = this.factory.spawn.bind(this.factory);
    this.factory.spawn = (...args) => {
      const owner = args[2].execution?.owner;
      return this.diagnostics.phase("launch.terminal", () => spawn(...args), owner && "workerId" in owner ? owner : undefined);
    };
    const runtime = this.createRuntime();
    this.provider = new LocalForgeProvider(this.origin);
    this.store = new ForgeWorkflowStore(new PluginDataStore(this.dataDir));
    this.reports = new ForgeWorkerReports(this.dataDir);
    this.workflowDependencies = {
      refreshPublicationCredentials: vi.fn(async () => {}),
      runtime,
      store: this.store,
      reports: this.reports,
      provider: (_repository, role) => { this.providerRoles.push(role); return this.provider; },
      settings: () => ({ repository, baseBranch: "main", workerTemplateId: "fixture-worker", reviewTemplateId: "fixture-review", ...this.models, maxRunMinutes: 1 }),
      notify: (title, body) => { this.notifications.send({ title, body }); },
    };
    this.workflow = this.observeWorkflow(new ForgeWorkflowService(this.workflowDependencies));
  }

  static async create({ largeOutput = false, autoReview = false, approveFirst = false } = {}): Promise<LifecycleFixture> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-forge-lifecycle-"));
    const codexHome = path.join(root, "codex-home");
    const assistant = path.join(root, "fixture-assistant.mjs");
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_SQLITE_HOME", codexHome);
    vi.stubEnv("CLOUDX_ASSISTANT_BIN", assistant);
    vi.stubEnv("SHELL", "/bin/sh");
    vi.stubEnv("FORGE_FIXTURE_RECEIPTS", path.join(root, "receipts"));
    vi.stubEnv("FORGE_FIXTURE_LARGE_OUTPUT", String(largeOutput));
    vi.stubEnv("FORGE_FIXTURE_AUTO_REVIEW", String(autoReview));
    vi.stubEnv("FORGE_FIXTURE_APPROVE_FIRST", String(approveFirst));
    const fixture = new LifecycleFixture(root);
    fixtures.push(fixture);
    return fixture.diagnostics.phase("setup", async () => {
      const imagegen = path.join(codexHome, "skills", ".system", "imagegen");
      await fs.mkdir(imagegen, { recursive: true });
      await fs.writeFile(path.join(imagegen, "SKILL.md"), "---\nname: imagegen\ndescription: Fixture image skill\n---\nFixture only.\n");
      await fs.writeFile(path.join(codexHome, "config.toml"), sourceConfig);
      await fs.writeFile(path.join(codexHome, "auth.json"), sourceAuth, { mode: 0o600 });
      await fs.writeFile(assistant, fakeAssistant, { mode: 0o700 });
      await fs.mkdir(path.join(root, "receipts"));
      await fixture.config.update({ plugins: { forge: { ...repository } } });
      await fs.mkdir(fixture.repositoryPath);
      await git(root, "init", "--bare", fixture.origin);
      await git(fixture.repositoryPath, "init", "-b", "main");
      await git(fixture.repositoryPath, "config", "user.name", "Forge Fixture");
      await git(fixture.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
      await fs.writeFile(path.join(fixture.repositoryPath, "README.md"), "Fixture project\n");
      await git(fixture.repositoryPath, "add", "README.md");
      await git(fixture.repositoryPath, "commit", "-m", "TEST: fixture project");
      await git(fixture.repositoryPath, "remote", "add", "origin", fixture.origin);
      await git(fixture.repositoryPath, "push", "origin", "main");
      for (const [id, skillId] of [["fixture-worker", "fixture-implementation"], ["fixture-review", "fixture-reviewing"]]) {
        await fixture.catalog.saveSkill({ id: skillId, name: skillId, description: "Fixture skill", instructions: "Complete only the fixture task." });
        await fixture.catalog.saveTemplate({ id, name: id, color: "green", ruleIds: [], skillIds: [skillId] });
      }
      await fs.rm(fixture.repositoryPath, { recursive: true });
      return fixture;
    });
  }

  private createRuntime(): ForgeRuntime {
    const runtime = new ForgeRuntime(this.runtimeDependencies);
    const launch = runtime.launch.bind(runtime);
    runtime.launch = (input, signal) => this.diagnostics.phase("launch.readiness", () => launch(input, signal), { workerId: input.id, attemptId: input.attemptId });
    const prepare = runtime.prepareWorkspace.bind(runtime);
    runtime.prepareWorkspace = (input, signal) => this.diagnostics.phase(input.review ? "review.prepare" : "launch.checkout", () => prepare(input, signal), { workerId: input.id });
    const rebase = runtime.prepareIssueRebase.bind(runtime);
    runtime.prepareIssueRebase = (...args) => this.diagnostics.phase("rebase.prepare", () => rebase(...args), { workerId: args[0].id });
    const update = runtime.updateIssueBranch.bind(runtime);
    runtime.updateIssueBranch = (...args) => this.diagnostics.phase("rebase.update", () => update(...args), { workerId: args[0].id });
    const review = runtime.prepareReviewScope.bind(runtime);
    runtime.prepareReviewScope = (...args) => this.diagnostics.phase("review.scope", () => review(...args), { workerId: args[0].id });
    return runtime;
  }

  private observeWorkflow(workflow: ForgeWorkflowService): ForgeWorkflowService {
    workflow.onStateChange(workers => { this.observedWorkers = workers; });
    const startIssue = workflow.startIssue.bind(workflow);
    workflow.startIssue = (...args) => this.diagnostics.phase("issue.start", () => startIssue(...args));
    const startReview = workflow.startReview.bind(workflow);
    workflow.startReview = (...args) => this.diagnostics.phase("review.start", () => startReview(...args));
    const resume = workflow.resume.bind(workflow);
    workflow.resume = (...args) => this.diagnostics.phase("worker.resume", () => resume(...args), { workerId: args[0] });
    const pause = workflow.pause.bind(workflow);
    workflow.pause = (...args) => this.diagnostics.phase("worker.pause", () => pause(...args), { workerId: args[0] });
    const stop = workflow.stop.bind(workflow);
    workflow.stop = (...args) => this.diagnostics.phase("worker.stop", () => stop(...args), { workerId: args[0] });
    const poll = workflow.poll.bind(workflow);
    workflow.poll = () => this.diagnostics.phase("workflow.poll", poll);
    return workflow;
  }

  get placement() {
    const window = this.workspace.getActiveWindow();
    if (window.layout.root.type !== "pane") throw new Error("The fixture expects its initial pane.");
    return { windowId: window.id, paneId: window.layout.root.pane.id };
  }

  async worker(id: string): Promise<ForgeWorker> {
    return (await this.workflow.dashboard()).workers.find((worker) => worker.id === id)!;
  }

  async runningWorker(kind: ForgeWorker["kind"]): Promise<ForgeWorker> {
    return this.diagnostics.phase("worker.readiness", () => vi.waitFor(async () => {
      const running = () => this.workflow.dashboard().then(({ workers }) => workers.find(worker => worker.kind === kind && worker.status === "running"));
      const existing = await running();
      if (existing) return existing;
      this.advanceTime(5_001);
      await this.workflow.poll();
      const started = await running();
      expect(started, JSON.stringify((await this.workflow.dashboard()).workers)).toBeDefined();
      return started!;
    }, { timeout: 2_000, interval: 20 }));
  }

  advanceCleanupInterval(): void {
    this.advanceTime(30_001);
  }

  advanceTime(milliseconds: number): void {
    const elapsed = Date.now() - wallClockNow() + milliseconds;
    vi.spyOn(Date, "now").mockImplementation(() => wallClockNow() + elapsed);
  }

  async startIssueThatExitsBeforeRegistration(exitCode: number): Promise<ForgeWorker> {
    vi.stubEnv("FORGE_FIXTURE_EARLY_EXIT", String(exitCode));
    const spawn = this.factory.spawn.bind(this.factory);
    const spawning = vi.spyOn(this.factory, "spawn").mockImplementation(async (...args) => {
      const terminal = await spawn(...args);
      await new Promise<void>(resolve => terminal.onExit(() => resolve()));
      return terminal;
    });
    try {
      return await this.workflow.startIssue(repository, 1, this.placement);
    } finally {
      spawning.mockRestore();
    }
  }

  async exitAssistantNormally(receipt: AssistantReceipt, terminal: TerminalProcess): Promise<void> {
    this.advanceTime(3_001);
    const exited = new Promise(resolve => terminal.onExit(resolve));
    process.kill(receipt.pid, "SIGUSR2");
    await expect(exited).resolves.toEqual({ exitCode: 0 });
    expect(await processIsRunning(receipt.pid)).toBe(false);
  }

  async loseTerminalRegistry(): Promise<void> {
    this.lostSessions.push(this.sessions);
    this.sessions = new SessionStore(this.plugins, new PathPolicy([this.root]), new TabContextService(this.dataDir), undefined, this.workspace, this.catalog);
    this.runtimeDependencies.sessions = this.sessions;
    this.runtimeDependencies.workspaceCommands = new WorkspaceCommandService(this.sessions, this.workspace);
    this.workflow = this.observeWorkflow(new ForgeWorkflowService({ ...this.workflowDependencies, runtime: this.createRuntime() }));
    await this.workflow.dashboard();
  }

  async restartWorkflow(): Promise<void> {
    return this.diagnostics.phase("restart", async () => {
      await this.diagnostics.phase("restart.workflow-stop", () => this.workflow.dispose());
      await this.diagnostics.phase("restart.sessions-stop", () => this.sessions.dispose());
      this.sessions = new SessionStore(this.plugins, new PathPolicy([this.root]), new TabContextService(this.dataDir), undefined, this.workspace, this.catalog);
      this.runtimeDependencies.sessions = this.sessions;
      this.runtimeDependencies.workspaceCommands = new WorkspaceCommandService(this.sessions, this.workspace);
      this.workflow = this.observeWorkflow(new ForgeWorkflowService({ ...this.workflowDependencies, runtime: this.createRuntime() }));
      await this.diagnostics.phase("restart.recover", () => this.workflow.dashboard());
    });
  }

  async startAwaitingPublication() {
    const started = await this.workflow.startIssue(repository, 1, this.placement);
    await this.completedAssistantTurn(started);
    await this.workflow.poll();
    const change = this.provider.changes.get(7)!;
    change.comments.push({ id: "review-feedback", body: "Cover empty input.", author: "reviewer", discussionId: "empty-input", resolved: false });
    change.unresolvedDiscussions = 1;
    const previous = await this.provider.getChangeRequest(7);
    const resumed = await this.workflow.resume(started.id, this.placement);
    const receipt = await this.completedAssistantTurn(resumed);
    const stale = vi.spyOn(this.provider, "getChangeRequest").mockResolvedValue(previous);
    await this.workflow.poll();
    const worker = await this.worker(started.id);
    expect(worker.status, worker.error).toBe("awaiting_publication");
    expect(worker.pendingPublication).toMatchObject({ headSha: receipt.headSha, previousHeadSha: previous.headSha, confirmationStartedAt: expect.any(String) });
    return { worker, receipt, showCurrentHead: () => stale.mockRestore() };
  }

  async completedAssistantTurn(worker: ForgeWorker, waitForCompletion = true): Promise<AssistantReceipt> {
    expect(worker, worker.error).toMatchObject({ status: "running", tabId: expect.any(String), attemptId: expect.any(String) });
    const receiptPath = path.join(this.root, "receipts", `${worker.attemptId}.json`);
    await this.diagnostics.phase("completion.report", () => vi.waitFor(async () => {
      const report = await this.reports.read(worker.attemptId!);
      if (!report) {
        const session = this.sessions.listTabs().find((tab) => tab.id === worker.tabId);
        const output = session ? this.sessions.getSession(session.id).snapshot().recentOutput : "The terminal closed.";
        throw new Error(`Waiting for fixture completion report: ${output}`);
      }
    }, { timeout: 8_000, interval: 20 }), { workerId: worker.id, attemptId: worker.attemptId });
    await this.diagnostics.phase("completion.native-turn", () => vi.waitFor(async () => {
      expect(await this.workflowDependencies.runtime.readTurnCompletion(worker.id, worker.attemptId!)).toMatchObject({ workerId: worker.id, attemptId: worker.attemptId, ...(waitForCompletion ? { status: "completed" } : {}) });
    }, { timeout: 8_000, interval: 20 }), { workerId: worker.id, attemptId: worker.attemptId });
    return this.diagnostics.phase("completion.receipt", async () => {
      const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8")) as AssistantReceipt;
      receipt.tabContextPath = this.sessions.getTab(worker.tabId!).contextPath!;
      expect(this.sessions.getTab(worker.tabId!).pluginMetadata?.["rules-skills"]?.selectedTemplateId).toBe(receipt.templateId);
      expect(receipt.args.filter((argument) => argument.includes("forge-report.mjs"))).toHaveLength(1);
      expect(receipt.trustedProjectPath).toBe(await fs.realpath(worker.worktreePath!));
      expect(receipt.sessionId).toMatch(/^[a-f0-9-]{36}$/);
      expect(receipt.resumedSessionId).toBe(receipt.sessionId);
      expect(receipt.args.slice(receipt.args.indexOf("resume"), -1)).toEqual(["resume", receipt.sessionId, "--"]);
      expect(receipt.previousMessages).toEqual(expect.any(Array));
      const setup = receipt.previousMessages![0]!;
      expect(setup).toEqual({ role: "user", content: expect.stringContaining(JSON.stringify(worker.worktreePath)) });
      expect(setup.content).toContain(worker.kind === "review" ? "Wait for the review request before starting work." : "Wait for the batch request before starting work.");
      expect(await this.workspaceRecord(worker.id)).toMatchObject({
        [worker.kind === "review" ? "reviewConversation" : "batchConversation"]: {
          creating: false, threadId: receipt.sessionId,
          source: { sourceId: "shared", home: this.codexHome },
        },
      });
      expect((await this.sessionRequests("thread/inject_items")).filter(request => request.threadId === receipt.sessionId)).toEqual([{
        threadId: receipt.sessionId,
        items: [{ type: "message", role: "user", content: [{ type: "input_text", text: setup.content }] }],
      }]);
      if (worker.kind === "review") {
        expect(receipt.context.item).not.toHaveProperty("diff");
        expect(receipt.localReview).toMatchObject({ baseSha: receipt.context.item.baseSha, headSha: worker.headSha });
        expect(receipt.localReview!.mergeBaseSha).toMatch(/^[a-f0-9]{40,64}$/);
      }
      expect(await fs.readFile(path.join(receipt.codexHome, "auth.json"), "utf8")).toBe(sourceAuth);
      expect(await fs.readFile(path.join(this.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
      const state = await this.workspace.state(() => ({ tabs: this.sessions.listTabs(), activeTabId: this.sessions.getActiveTabId() }));
      expect(state.tabs.find(tab => tab.id === worker.tabId)).toMatchObject({ ownerPluginId: "forge" });
      expect(state.windows[0]!.layout.root).toMatchObject({ type: "pane", pane: { tabIds: [] } });
      expect(this.sessions.getActiveTabId()).toBeUndefined();
      return receipt;
    }, { workerId: worker.id, attemptId: worker.attemptId });
  }

  async seedReview(content = "A public return value\n"): Promise<string> {
    await git(this.root, "clone", "--no-checkout", this.origin, this.repositoryPath);
    await git(this.repositoryPath, "config", "user.name", "Forge Fixture");
    await git(this.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
    await git(this.repositoryPath, "switch", "-c", "review-target", "origin/main");
    await fs.writeFile(path.join(this.repositoryPath, "review.txt"), content);
    await git(this.repositoryPath, "add", "review.txt");
    await git(this.repositoryPath, "commit", "-m", "TEST: review target");
    await git(this.repositoryPath, "push", "origin", "review-target");
    await fs.rm(this.repositoryPath, { recursive: true });
    await this.provider.createChangeRequest({ title: "Review the return value", body: "Document the contract", headBranch: "review-target", baseBranch: "main" });
    return (await this.provider.getChangeRequest(7)).headSha;
  }

  async advanceMain(): Promise<string> {
    await git(this.root, "clone", "--branch", "main", this.origin, this.repositoryPath);
    await git(this.repositoryPath, "config", "user.name", "Forge Fixture");
    await git(this.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
    await fs.writeFile(path.join(this.repositoryPath, "target.txt"), "Target branch advanced\n");
    await git(this.repositoryPath, "add", "target.txt");
    await git(this.repositoryPath, "commit", "-m", "TEST: advance target branch");
    await git(this.repositoryPath, "push", "origin", "main");
    const headSha = await git(this.repositoryPath, "rev-parse", "HEAD");
    await fs.rm(this.repositoryPath, { recursive: true });
    return headSha;
  }

  async conflictMainWithIssue(): Promise<string> {
    return this.diagnostics.phase("rebase.target-conflict", async () => {
      await git(this.root, "clone", "--branch", "main", this.origin, this.repositoryPath);
      await git(this.repositoryPath, "config", "user.name", "Forge Fixture");
      await git(this.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
      await fs.writeFile(path.join(this.repositoryPath, "solution.txt"), "Target behavior preserved\n");
      await fs.writeFile(path.join(this.repositoryPath, "rebase-resolution.test.mjs"), `import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
test("retains the target behavior and issue fix", () => {
  assert.equal(fs.readFileSync("solution.txt", "utf8"), "Target behavior preserved\\nIssue resolved\\n");
});
`);
      await git(this.repositoryPath, "add", "--", "solution.txt", "rebase-resolution.test.mjs");
      await git(this.repositoryPath, "commit", "-m", "TEST: conflict with the issue fix");
      await git(this.repositoryPath, "push", "origin", "main");
      const headSha = await git(this.repositoryPath, "rev-parse", "HEAD");
      await fs.rm(this.repositoryPath, { recursive: true });
      return headSha;
    });
  }

  async advanceReview(content: string, file = "review.txt"): Promise<string> {
    await git(this.root, "clone", "--branch", "review-target", this.origin, this.repositoryPath);
    await git(this.repositoryPath, "config", "user.name", "Forge Fixture");
    await git(this.repositoryPath, "config", "user.email", "forge-fixture@example.invalid");
    await git(this.repositoryPath, "merge", "--no-edit", "origin/main");
    await fs.writeFile(path.join(this.repositoryPath, file), content);
    await git(this.repositoryPath, "add", "--", file);
    await git(this.repositoryPath, "commit", "-m", "TEST: address review feedback");
    await git(this.repositoryPath, "push", "origin", "review-target");
    const headSha = await git(this.repositoryPath, "rev-parse", "HEAD");
    await fs.rm(this.repositoryPath, { recursive: true });
    return headSha;
  }

  async sessionRequests(method: string): Promise<Array<Record<string, unknown>>> {
    const directory = path.join(this.root, "receipts");
    const records = await Promise.all((await fs.readdir(directory)).filter(file => file.startsWith("app-server-")).map(file => fs.readFile(path.join(directory, file), "utf8")));
    return records.flatMap(record => record.trim().split("\n").map(line => JSON.parse(line))).filter(request => request.method === method).map(request => request.params);
  }

  async nativeStarts(): Promise<string[]> {
    const directory = path.join(this.root, "receipts");
    const records = await Promise.all((await fs.readdir(directory)).filter(file => file.startsWith("native-start-")).map(file => fs.readFile(path.join(directory, file), "utf8")));
    return records.map(record => JSON.parse(record).mode);
  }

  async workspaceRecord(id: string): Promise<Record<string, unknown>> {
    return JSON.parse(await fs.readFile(path.join(this.dataDir, "forge-workers", "workspaces", `${id}.json`), "utf8"));
  }

  async expectFinishedAttempt(receipt: AssistantReceipt, { retainReport = false } = {}): Promise<void> {
    if (retainReport) {
      expect(await this.reports.read(path.basename(receipt.reportPath, ".json"))).toBeDefined();
      expect(JSON.parse(await fs.readFile(receipt.contextPath, "utf8"))).toEqual(receipt.context);
    } else await expectMissing(receipt.reportPath, receipt.contextPath);
    const tab = this.sessions.listTabs().find(tab => tab.contextPath === receipt.tabContextPath);
    if (tab) {
      expect(tab.status).toBe("completed");
      expect((await fs.stat(receipt.tabContextPath)).isFile()).toBe(true);
      return;
    }
    await expectMissing(receipt.tabContextPath);
    await this.expectRetiredConversationView(receipt);
  }

  async expectRetiredConversationView(receipt: AssistantReceipt): Promise<void> {
    expect((await fs.stat(receipt.sessionPath!)).isFile()).toBe(true);
    expect(await fs.readFile(path.join(this.codexHome, "auth.json"), "utf8")).toBe(sourceAuth);
    expect(await fs.readFile(path.join(this.codexHome, "config.toml"), "utf8")).toBe(sourceConfig);
    if (!receipt.sessionPath!.startsWith(`${receipt.codexHome}${path.sep}`)) {
      await expectMissing(receipt.codexHome);
      return;
    }
    expect((await fs.readdir(receipt.codexHome)).sort()).toEqual([".cloudx-source.json", "archived_sessions", "sessions"]);
    expect(JSON.parse(await fs.readFile(path.join(receipt.codexHome, ".cloudx-source.json"), "utf8"))).toMatchObject({ sourceId: "shared", home: this.codexHome });
    for (const name of ["sessions", "archived_sessions"]) {
      const link = path.join(receipt.codexHome, name);
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      expect(await fs.realpath(link)).toBe(path.join(this.codexHome, name));
    }
  }

  async dispose(): Promise<void> {
    await this.diagnostics.teardown({
      name: this.testContext.task.name,
      failed: this.testContext.task.result?.state === "fail",
      signal: this.testContext.signal,
    }, { workers: this.observedWorkers, terminalCount: this.factory.processes.length }, async () => {
      try {
        await this.diagnostics.phase("teardown.workflow", () => this.workflow.dispose());
      } finally {
        await this.diagnostics.phase("teardown.terminals", () => Promise.all(this.factory.processes.map(terminal => terminal.terminate())));
        await this.diagnostics.phase("teardown.sessions", async () => {
          await this.sessions.dispose();
          for (const sessions of this.lostSessions) await sessions.dispose();
        });
        await this.diagnostics.phase("teardown.sources", () => this.sources.dispose());
        await this.diagnostics.phase("teardown.remove", () => fs.rm(this.root, { recursive: true, force: true }));
      }
    });
  }
}

class FixtureContainerHost implements DisposableContainerHost {
  readonly containers = new Map<string, ContainerIdentity>();
  readonly removed: string[] = [];
  constructor(private readonly directory: string) {}
  async engineId() { return "lifecycle-fixture-engine"; }
  async create(_input: DisposableContainerInput, labels: Record<string, string>) {
    const id = `${this.containers.size + this.removed.length + 1}`.padStart(64, "0");
    await fs.writeFile(path.join(this.directory, id), Buffer.alloc(64 * 1024));
    this.containers.set(id, { id, created: new Date().toISOString(), labels, running: false, writableBytes: 64 * 1024 });
    return id;
  }
  async find(id: string) { return [...this.containers.values()].filter(container => container.labels["cloudx.forge.resource"] === id).map(container => container.id); }
  async inspect(id: string) { return this.containers.get(id); }
  async stop(id: string) { this.containers.get(id)!.running = false; }
  async remove(id: string) { await fs.rm(path.join(this.directory, id)); this.containers.delete(id); this.removed.push(id); }
  async allocatedBytes() { return (await Promise.all((await fs.readdir(this.directory)).map(async file => (await fs.stat(path.join(this.directory, file))).size))).reduce((total, bytes) => total + bytes, 0); }
}

async function disposableEnvironments(fixture: LifecycleFixture) {
  const directory = path.join(fixture.root, "owned-environments");
  await fs.mkdir(directory);
  const host = new FixtureContainerHost(directory);
  const resources = new ForgeDisposableResources(fixture.dataDir, async () => (await fixture.workflow.dashboard()).workers, host);
  fixture.workflowDependencies.cleanupDisposableResources = async worker => {
    expect(worker.tabId).toBeUndefined();
    expect((await fixture.store.read()).find(current => current.id === worker.id)?.status).toBe("completed");
    await resources.retire(worker);
  };
  return { resources, host };
}

class LocalForgeProvider implements ForgeProvider {
  detectConflicts = false;
  readonly issue: ForgeIssueDetail = { number: 1, title: "Handle empty input", body: "Implement the missing operation.", url: "https://github.com/fixture/cloudx/issues/1", state: "open", labels: [], author: "maintainer", updatedAt: new Date(0).toISOString(), comments: [] };
  readonly issues = new Map<number, ForgeIssueDetail>([
    [1, this.issue],
    [2, { ...this.issue, number: 2, title: "Cover empty input", body: "Validate empty input handling alongside the operation.", url: "https://github.com/fixture/cloudx/issues/2", comments: [{ id: "second-issue-context", body: "Use the shared input behavior.", author: "maintainer" }] }],
  ]);
  readonly changes = new Map<number, ForgeChangeRequest>();
  readonly submissions: ForgeReviewSubmission[] = [];
  readonly discussionReplies: Array<{ discussionId: string; body: string; headSha: string }> = [];
  readonly resolvedDiscussions: string[] = [];
  readonly merges: string[] = [];

  constructor(private readonly origin: string) {}
  async getCiFailure(change: ForgeChangeRequest): Promise<ForgeCiDiagnostic> {
    return { repository, changeNumber: change.number, sourceHeadSha: change.headSha, targetHeadSha: change.targetHeadSha,
      failureKey: "fixture-no-ci", state: "blocked", jobs: [], reason: "This local fixture has no CI jobs." };
  }
  async listIssues() { return { items: [...this.issues.values()].map(issue => structuredClone(issue)) }; }
  async listChangeRequests() { return { items: [...this.changes.values()].map((change) => structuredClone(change)) }; }
  async getIssue(number: number) {
    const issue = this.issues.get(number);
    if (!issue) throw new Error("Unknown fixture issue.");
    return structuredClone(issue);
  }
  async getChangeRequestStatus(number: number): Promise<ForgeChangeRequestStatus> {
    const change = this.changes.get(number);
    if (!change) throw new Error("Unknown fixture change request.");
    const { state, merged, headBranch, baseBranch } = change;
    const headSha = merged ? change.headSha : await git(this.origin, "rev-parse", headBranch);
    return { number, state, merged, headSha, headBranch, baseBranch, linkedIssues: [{ id: "issue-1", number: this.issue.number, title: this.issue.title, url: this.issue.url, state: this.issue.state === "closed" ? "closed" : "open", projectPath: repository.projectPath }] };
  }
  async getChangeRequest(number: number): Promise<ForgeChangeRequest> {
    const change = this.changes.get(number);
    if (!change) throw new Error("Unknown fixture change request.");
    const status = await this.getChangeRequestStatus(number);
    const baseSha = await git(this.origin, "rev-parse", change.baseBranch);
    const requiresBaseUpdate = change.requiresBaseUpdate && await git(this.origin, "merge-base", baseSha, status.headSha) !== baseSha;
    let hasConflicts = false;
    if (this.detectConflicts) {
      try {
        await git(this.origin, "merge-tree", "--write-tree", baseSha, status.headSha);
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw error;
        hasConflicts = true;
      }
    }
    return { ...structuredClone(change), ...status, baseSha, targetHeadSha: baseSha, requiresBaseUpdate, hasConflicts, mergeable: change.mergeable && !requiresBaseUpdate && !hasConflicts };
  }
  async findChangeRequestByBranch(headBranch: string, baseBranch: string) {
    const change = [...this.changes.values()].find((request) => request.headBranch === headBranch && request.baseBranch === baseBranch);
    return change ? this.getChangeRequest(change.number) : undefined;
  }
  async createChangeRequest(input: ForgeCreateChangeRequest) {
    const targetHeadSha = await git(this.origin, "rev-parse", input.baseBranch);
    this.changes.set(7, { number: 7, title: input.title, body: input.body, url: "https://github.com/fixture/cloudx/pull/7", state: "open", labels: [], author: "worker-bot", updatedAt: new Date().toISOString(), draft: false, headSha: "", baseSha: targetHeadSha, targetHeadSha, headBranch: input.headBranch, baseBranch: input.baseBranch, merged: false, reviewReady: true, mergeable: true, requiresBaseUpdate: false, approved: false, unresolvedDiscussions: 0, comments: [], linkedIssues: [] });
    return this.getChangeRequest(7);
  }
  async updateChangeRequest(number: number, input: { title: string; body: string }): Promise<void> {
    const change = this.changes.get(number);
    if (!change) throw new Error("Unknown fixture change request.");
    Object.assign(change, input);
  }
  async postReview(number: number, review: ForgeReviewSubmission): Promise<ForgeReviewPublication> {
    if ((await this.getChangeRequest(number)).headSha !== review.headSha) throw new Error("Fixture review head changed.");
    this.submissions.push(structuredClone(review));
    const change = this.changes.get(number)!;
    const reviewId = `review-${this.submissions.length}`;
    const commentIds = [`${reviewId}-summary`];
    change.comments.push({ id: commentIds[0]!, body: review.body, author: "reviewer-bot" });
    for (const [index, comment] of review.comments.entries()) {
      const id = `${reviewId}-finding-${index + 1}`;
      change.comments.push({ ...comment, id, author: "reviewer-bot", discussionId: id, resolved: false });
      commentIds.push(id);
      change.unresolvedDiscussions += 1;
    }
    if (review.event !== "comment") change.approved = review.event === "approve";
    return { commentIds };
  }
  async replyToDiscussion(number: number, discussionId: string, body: string, expectedHeadSha: string) {
    if ((await this.getChangeRequest(number)).headSha !== expectedHeadSha) throw new Error("Fixture head changed.");
    const change = this.changes.get(number)!;
    if (!change.comments.some(comment => comment.discussionId === discussionId && comment.resolved === false)) throw new Error("Fixture discussion is not open.");
    change.comments.push({ id: `reply-${this.discussionReplies.length}`, discussionId, body, author: "worker-bot", resolved: false });
    this.discussionReplies.push({ discussionId, body, headSha: expectedHeadSha });
  }
  async resolveDiscussion(number: number, discussionId: string, expectedHeadSha: string) {
    if ((await this.getChangeRequest(number)).headSha !== expectedHeadSha) throw new Error("Fixture head changed.");
    const change = this.changes.get(number)!;
    for (const comment of change.comments.filter(comment => comment.discussionId === discussionId)) comment.resolved = true;
    change.unresolvedDiscussions = 0;
    this.resolvedDiscussions.push(discussionId);
  }
  async merge(number: number, expectedHeadSha: string) {
    const change = await this.getChangeRequest(number);
    if (!change.approved || change.requiresBaseUpdate || change.unresolvedDiscussions || change.headSha !== expectedHeadSha) throw new Error("Fixture request is not approved at this head.");
    await this.mergeExternally(number);
    this.merges.push(expectedHeadSha);
    return { merged: true as const, sha: expectedHeadSha };
  }
  async mergeExternally(number: number): Promise<void> {
    const change = await this.getChangeRequestStatus(number);
    await git(this.origin, "update-ref", `refs/heads/${change.baseBranch}`, change.headSha, await git(this.origin, "rev-parse", change.baseBranch));
    Object.assign(this.changes.get(number)!, { merged: true, state: "merged", headSha: change.headSha });
    this.issue.state = "closed";
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return executeGit(cwd, args);
}

async function executeGit(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execute("git", args, { cwd, timeout: 10_000, env: { ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } });
  return args.includes("-z") ? stdout : stdout.trim();
}

async function declareHandoff(receipt: AssistantReceipt, handoff: ForgeIssueHandoff): Promise<void> {
  const report = JSON.parse(await fs.readFile(receipt.reportPath, "utf8"));
  await fs.writeFile(`${receipt.reportPath}.tmp`, JSON.stringify({ ...report, handoff }));
  await fs.rename(`${receipt.reportPath}.tmp`, receipt.reportPath);
}

async function expectMissing(...files: string[]): Promise<void> {
  for (const file of files) await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
}

async function processIsRunning(pid: number): Promise<boolean> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

const sourceConfig = 'model_provider = "openai"\nmodel = "gpt-5.5"\nmodel_reasoning_effort = "low"\n[projects."/unrelated/project"]\ntrust_level = "untrusted"\n';
const sourceAuth = '{"OPENAI_API_KEY":"fixture-only-not-a-real-key"}\n';

const fakeAssistant = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { parse } from ${JSON.stringify(import.meta.resolve("smol-toml"))};
import WebSocket from ${JSON.stringify(import.meta.resolve("ws"))};
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--version") {
  console.log("codex-cli 0.153.4");
  process.exit(0);
}
fs.writeFileSync(path.join(process.env.FORGE_FIXTURE_RECEIPTS, "native-start-" + process.pid + ".json"), JSON.stringify({ mode: args.includes("app-server") ? "app-server" : "tui" }));
const sessionFile = id => path.join(process.env.CODEX_HOME, "sessions", "fixture", "rollout-" + id + ".jsonl");
function readConversation(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Fixture requires an exact session UUID.");
  const file = sessionFile(id);
  const records = fs.readFileSync(file, "utf8").trim().split("\\n").map(line => JSON.parse(line));
  const meta = records[0];
  if (meta.type !== "session_meta" || meta.payload.id !== id) throw new Error("Fixture session identity does not match.");
  if (fs.readFileSync(meta.payload.fixtureOriginPath, "utf8") !== fs.readFileSync(file, "utf8")) throw new Error("Fixture conversation origin alias does not resolve to its history.");
  const messages = records.filter(record => record.type === "response_item").map(record => ({ role: record.payload.role, content: record.payload.content.map(item => item.text).join("") }));
  return { id, cwd: meta.payload.cwd, ephemeral: false, path: meta.payload.fixtureOriginPath, messages };
}
if (args.includes("app-server")) {
  const turns = new Map();
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    fs.appendFileSync(path.join(process.env.FORGE_FIXTURE_RECEIPTS, "app-server-" + process.pid + ".jsonl"), JSON.stringify(request) + "\\n");
    if (request.id === undefined) continue;
    try {
      let result;
      if (request.method === "initialize") result = { userAgent: "Forge native CLI fixture", codexHome: process.env.CODEX_HOME };
      else if (request.method === "config/read") {
        if (Object.keys(request.params ?? {}).length !== 1 || request.params.includeLayers !== false)
          throw new Error("Forge requires effective configuration without layers.");
        const config = parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8"));
        result = { config, origins: {}, layers: null };
      }
      else if (request.method === "thread/start") {
        if (request.params.ephemeral !== false) throw new Error("Forge must create a durable conversation.");
        fs.mkdirSync(path.join(process.env.CODEX_HOME, "sessions"), { recursive: true });
        const id = randomUUID();
        const file = sessionFile(id);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const record = { timestamp: new Date().toISOString(), type: "session_meta", payload: { id, cwd: fs.realpathSync(request.params.cwd), fixtureOriginPath: file, cli_version: "0.153.4", source: "vscode" } };
        fs.writeFileSync(file, JSON.stringify(record) + "\\n", { mode: 0o600, flag: "wx" });
        result = { thread: readConversation(id) };
      } else if (request.method === "thread/read") result = { thread: readConversation(request.params.threadId) };
      else if (request.method === "thread/inject_items") {
        const conversation = readConversation(request.params.threadId);
        const items = request.params.items;
        const item = items?.[0];
        if (conversation.messages.length || items?.length !== 1 || item?.type !== "message" || item.role !== "user" || item.content?.length !== 1 || item.content[0].type !== "input_text" || typeof item.content[0].text !== "string")
          throw new Error("The reviewer requires exactly one initial USER setup item.");
        fs.appendFileSync(conversation.path, JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: item }) + "\\n");
        result = {};
      }
      else if (request.method === "thread/resume") {
        if ("cwd" in request.params || request.params.excludeTurns !== true) throw new Error("Reviewer resume requires metadata only and the saved conversation directory.");
        const conversation = readConversation(request.params.threadId);
        if (!conversation.messages.length) throw new Error("The reviewer setup item must be persisted before resume.");
        result = { thread: conversation };
      }
      else if (request.method === "thread/unsubscribe") result = { status: "unsubscribed" };
      else if (request.method === "turn/start") {
        readConversation(request.params.threadId);
        const turn = { id: randomUUID(), status: "inProgress", items: [] };
        turns.set(request.params.threadId, turn);
        result = { turn };
        console.log(JSON.stringify({ method: "turn/started", params: { threadId: request.params.threadId, turn } }));
      } else if (request.method === "fixture/complete") {
        const turn = turns.get(request.params.threadId);
        if (!turn || turn.id !== request.params.turnId) throw new Error("The completion must belong to the active fixture turn.");
        turn.status = "completed";
        turn.items = [{ type: "agentMessage", id: randomUUID(), phase: "final_answer", text: "FORGE_FIXTURE_FINAL_RESPONSE" }];
        console.log(JSON.stringify({ method: "turn/completed", params: { threadId: request.params.threadId, turn } }));
        result = {};
      }
      else throw new Error("Unexpected fixture app-server method: " + request.method);
      console.log(JSON.stringify({ id: request.id, result }));
    } catch (error) {
      console.log(JSON.stringify({ id: request.id, error: { code: -32602, message: error.message } }));
    }
  }
} else {
if (process.env.FORGE_FIXTURE_EARLY_EXIT !== undefined) {
  console.log("FORGE_FIXTURE_EARLY_EXIT");
  process.exit(Number(process.env.FORGE_FIXTURE_EARLY_EXIT));
}
const trustedProjectPath = fs.realpathSync(process.cwd());
const config = parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "utf8"));
if (config.projects?.[trustedProjectPath]?.trust_level !== "trusted") {
  console.log("Do you trust the contents of this directory?");
  await new Promise(() => setInterval(() => {}, 1000));
}
const prompt = args.at(-1);
const remote = args[args.indexOf("--remote") + 1];
if (!args.includes("--remote")) throw new Error("Every Forge turn must use its owned app-server connection.");
const socket = new WebSocket(remote, { headers: { Authorization: "Bearer " + process.env.CLOUDX_CODEX_WORKER_TOKEN } });
const pending = new Map();
let requestId = 0;
socket.on("message", data => {
  const message = JSON.parse(data.toString());
  if (!pending.has(message.id)) return;
  const { resolve, reject } = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
});
await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
function request(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
await request("initialize", { clientInfo: { name: "fixture-tui", version: "1" } });
const reportPath = JSON.parse(prompt.split("before atomically saving ")[1].split(". Correct validation errors")[0]);
const contextPath = JSON.parse(prompt.split("Read the complete current task and feedback from ")[1].split(" before beginning.")[0]);
const context = JSON.parse(fs.readFileSync(contextPath, "utf8"));
if (process.env.FORGE_FIXTURE_LARGE_OUTPUT === "true") {
  await new Promise(resolve => process.stdin.once("data", resolve));
  process.stdin.pause();
  for (let entry = 0; entry < 12; entry++) {
    console.log("Fixture terminal output ".repeat(450));
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const isReview = prompt.startsWith("Review the exact checked-out commit");
const resumedSessionId = args.includes("resume") ? args[args.indexOf("resume") + 1] : undefined;
if (!resumedSessionId) throw new Error("Every Forge turn must resume its exact Codex conversation.");
const conversation = readConversation(resumedSessionId);
if (!conversation.messages.length) throw new Error("The worker setup item must be persisted before a TUI turn.");
if (conversation.cwd !== trustedProjectPath) throw new Error("The resumed conversation belongs to a different checkout.");
const { turn } = await request("turn/start", { threadId: conversation.id, input: [{ type: "text", text: prompt }] });
if (isReview && process.env.FORGE_FIXTURE_HOLD_REVIEW === "true") {
  console.log("FORGE_FIXTURE_REVIEW_WAITING");
  await new Promise(resolve => process.stdin.once("data", resolve));
  process.stdin.pause();
}
const git = (...command) => execFileSync("git", command, { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_EDITOR: "true" } }).trim();
const continuationIntegration = !isReview && context.manualContinuation && context.change
  ? process.env.FORGE_FIXTURE_CONTINUATION_INTEGRATION : undefined;
if (continuationIntegration) {
  const target = process.env.FORGE_FIXTURE_CONTINUATION_TARGET;
  if (!target || context.rebaseRecovery || context.ciRepair) throw new Error("Ordinary continuation integration requires a pinned target without another recovery purpose.");
  if (continuationIntegration === "rebase") git("rebase", target);
  else if (continuationIntegration === "merge") git("merge", "--no-ff", "-m", "TEST: include the current target without rewriting", target);
  else throw new Error("Unknown fixture continuation integration.");
}
let rebase;
if (!isReview && context.rebaseRecovery) {
  const recovery = context.rebaseRecovery;
  if (!prompt.includes(recovery.targetHeadSha)) throw new Error("The recovery prompt must name the pinned target commit.");
  if (git("rev-parse", "HEAD") !== recovery.originalHeadSha) throw new Error("The recovery must start from the preserved issue head.");
  try {
    git("rebase", "--rebase-merges=rebase-cousins", "--no-autostash", "--no-update-refs", recovery.targetHeadSha);
    throw new Error("The fixture rebase must stop at the seeded content conflict.");
  } catch (error) {
    if (error.status !== 1 || git("diff", "--name-only", "--diff-filter=U") !== "solution.txt") throw error;
  }
  fs.writeFileSync("solution.txt", "Target behavior preserved\\nIssue resolved\\n");
  git("add", "--", "solution.txt");
  git("rebase", "--continue");
  const validation = execFileSync(process.execPath, ["--test", "rebase-resolution.test.mjs"], { encoding: "utf8" });
  rebase = { outcome: "resolved", validation: "passed", details: "git rebase --rebase-merges=rebase-cousins --no-autostash --no-update-refs " + recovery.targetHeadSha + "; resolved solution.txt; git rebase --continue; node --test rebase-resolution.test.mjs:\\n" + validation };
}
const changed = [];
if (!isReview && !rebase && !fs.existsSync("solution.txt")) { fs.writeFileSync("solution.txt", "Issue resolved\\n"); changed.push("solution.txt"); }
if (!isReview && !rebase && context.change?.comments.length && !fs.existsSync("regression.txt")) { fs.writeFileSync("regression.txt", "Empty input is covered\\n"); changed.push("regression.txt"); }
if (changed.length) { git("add", "--", ...changed); git("commit", "-m", "FIX: deterministic fixture change"); }
const headSha = git("rev-parse", "HEAD");
let localReview;
if (isReview) {
  const scope = context.reviewScope;
  if (!scope || scope.current.headSha !== headSha) throw new Error("The reviewer context must identify its pinned comparison.");
  const revisions = scope.previous ? [scope.previous.headSha, headSha] : [scope.current.baseSha + "..." + headSha];
  if (!prompt.includes("git diff --no-ext-diff --no-textconv " + revisions.join(" ") + " --")) throw new Error("The reviewer prompt must identify the scoped local diff command.");
  localReview = { baseSha: git("rev-parse", "refs/cloudx/review-base"), mergeBaseSha: git("merge-base", "--all", scope.current.baseSha, headSha), headSha, diff: git("diff", "--no-ext-diff", "--no-textconv", ...revisions, "--") };
}
const review = process.env.FORGE_FIXTURE_AUTO_REVIEW === "true"
  ? process.env.FORGE_FIXTURE_APPROVE_FIRST === "true" || fs.existsSync("regression.txt")
    ? { kind: "review", headSha, event: "approve", body: "No actionable findings. The change is ready to merge.", comments: [] }
    : { kind: "review", headSha, event: "request_changes", body: "Add regression coverage before merging.", comments: [{ body: "Cover empty input before merging.", path: "solution.txt", line: 1, side: "RIGHT" }] }
  : { kind: "review", headSha, event: "comment", body: "The return value needs documentation.", comments: [{ body: "Explain the public return value.", path: "review.txt", line: 1, side: "RIGHT" }] };
const report = isReview
  ? review
  : { kind: "issue", title: "Handle empty input", body: "Implemented and verified the fixture changes.", rebase, discussionReplies: (context.change?.comments ?? []).filter(comment => comment.discussionId && comment.resolved === false).map(comment => ({ discussionId: comment.discussionId, body: "Added and verified the empty-input regression." })), resolvedDiscussionIds: (context.change?.comments ?? []).filter(comment => comment.discussionId && comment.resolved === false).map(comment => comment.discussionId) };
if (continuationIntegration) {
  const validation = execFileSync(process.execPath, ["--input-type=module", "--eval", 'import assert from "node:assert/strict"; import fs from "node:fs"; assert.equal(fs.readFileSync("solution.txt", "utf8"), "Issue resolved\\\\n"); assert.equal(fs.readFileSync("target.txt", "utf8"), "Target branch advanced\\\\n"); console.log("Issue fix and target behavior passed.");'], { encoding: "utf8" });
  report.handoff = { headSha, status: "ready", retainedPaths: [], details: "node --input-type=module --eval: " + validation.trim() };
  if (process.env.FORGE_FIXTURE_CONTINUATION_EVIDENCE === "true") {
    fs.mkdirSync(".git/info", { recursive: true });
    fs.appendFileSync(".git/info/exclude", "\\n.cache/\\n");
    fs.mkdirSync(".cache", { recursive: true });
    fs.writeFileSync(".cache/continuation-validation.log", validation);
    report.handoff.retainedEvidencePaths = [".cache/continuation-validation.log"];
  }
}
if (!isReview && context.batch) {
  report.title = context.batch.name;
  report.issueResults = context.issues.map(issue => ({ number: issue.number, status: "completed", changes: "Implemented shared input handling for #" + issue.number + ".", validation: "git show HEAD:solution.txt: " + git("show", "HEAD:solution.txt") }));
}
let ownedChildPid;
if (process.env.FORGE_FIXTURE_OWNED_CHILD === "true") {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);"], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await new Promise(resolve => child.once("message", resolve));
  ownedChildPid = child.pid;
  child.disconnect();
  child.unref();
}
const receipt = { pid: process.pid, ownedChildPid, trustedProjectPath, gitAuthorizationPresent: Object.entries(process.env).some(([key, value]) => key.startsWith("GIT_CONFIG_VALUE_") && value?.includes("Authorization:")), args, templateId: process.env.CLOUDX_PERSONALITY_TEMPLATE_ID, skillIds: process.env.CLOUDX_ENABLED_SKILL_IDS, codexHome: process.env.CODEX_HOME, reportPath, contextPath, context, headSha, localReview, sessionId: conversation?.id, resumedSessionId, sessionPath: conversation?.path, previousMessages: conversation?.messages };
if (conversation) {
  const messages = [{ role: "user", content: prompt }, { role: "assistant", content: JSON.stringify(report) }];
  for (const message of messages) fs.appendFileSync(conversation.path, JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: message.role, content: [{ type: message.role === "user" ? "input_text" : "output_text", text: message.content }] } }) + "\\n");
}
fs.writeFileSync(path.join(process.env.FORGE_FIXTURE_RECEIPTS, path.basename(reportPath)), JSON.stringify(receipt));
process.on("SIGUSR2", () => process.exit(0));
fs.writeFileSync(reportPath + ".tmp", JSON.stringify(report));
fs.renameSync(reportPath + ".tmp", reportPath);
console.log("FORGE_FIXTURE_REPORT_READY");
if (process.env.FORGE_FIXTURE_HOLD_COMPLETION === "true") {
  process.stdin.resume();
  await new Promise(resolve => process.stdin.once("data", resolve));
}
console.log("FORGE_FIXTURE_FINAL_RESPONSE");
await request("fixture/complete", { threadId: conversation.id, turnId: turn.id });
process.stdin.resume();
process.stdin.on("data", data => { if (data.toString().includes("/quit")) process.exit(0); });
setInterval(() => {}, 1000);
}
`;
