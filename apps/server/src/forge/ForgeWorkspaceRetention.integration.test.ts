import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ForgeChangeRequest, ForgeCiAdmissionLease, ForgeRepository, ForgeWorker, WorkspaceTab } from "@cloudx/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PathPolicy } from "../pathPolicy.js";
import { TabContextService } from "../context/TabContextService.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import * as FilesystemIdentity from "../filesystemIdentity.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { ForgeRuntime, type ForgeRuntimeDependencies, type ForgeWorkspace } from "./ForgeRuntime.js";
import { ForgeWorkerHistoryStore } from "./ForgeWorkerHistoryStore.js";
import { ForgeWorkflowService, type ForgeWorkflowDependencies } from "./ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { ForgeCheckoutEvidence } from "./ForgeCheckoutEvidence.js";
import { ForgeGitHistory } from "./ForgeGitHistory.js";
import { ForgeArchiveRetirement } from "./ForgeArchiveRetirement.js";
import { DisposableRemovalHelper } from "./ForgeDisposableRemovalHelper.js";
import { createHash } from "node:crypto";
import type { ForgeIssueCompletionReport } from "@cloudx/shared";

const execute = promisify(execFile);
const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "cloudx/test" };
const fixtures: RetentionFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.dispose();
  vi.restoreAllMocks();
});

describe("Forge workflow retention after completed workspace discard", () => {
  it("keeps a late replacement in bound private recovery state across workflow restart", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(checkout, "test-results"));
    const selected = "test-results/generated.html";
    await fs.writeFile(path.join(checkout, selected), "Disposable output");
    await fs.writeFile(path.join(checkout, "test-results/valuable.json"), "Retained evidence");
    await fixture.declareDisposition([selected], ["test-results/valuable.json"]);
    const claim = DisposableRemovalHelper.prototype.claim;
    const replacement = vi.spyOn(DisposableRemovalHelper.prototype, "claim").mockImplementation(async function (this: DisposableRemovalHelper, ...args) {
      await fs.rename(path.join(checkout, selected), path.join(fixture.root, "original.html"));
      await fs.writeFile(path.join(checkout, selected), "New valuable replacement");
      return claim.apply(this, args);
    });
    await fixture.service.poll();
    replacement.mockRestore();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
    const receipt = (await fixture.receipt()).disposableRemoval as { state: string; stagePath: string; bindingSha256: string };
    expect(receipt.state).toBe("held");
    expect(await fs.readFile(path.join(receipt.stagePath, "entry-0"), "utf8")).toBe("New valuable replacement");
    expect(await fs.readFile(path.join(checkout, "test-results/valuable.json"), "utf8")).toBe("Retained evidence");
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
    expect((await fixture.receipt()).disposableRemoval).toEqual(receipt);
    expect(await fs.readFile(path.join(receipt.stagePath, "entry-0"), "utf8")).toBe("New valuable replacement");
  });

  it("holds a reported uncertain private purge across restart without recapturing disposition", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(checkout, "test-results/coverage"), { recursive: true });
    await fs.writeFile(path.join(checkout, "test-results/coverage/index.html"), "Disposable output");
    await fs.writeFile(path.join(checkout, "test-results/valuable.json"), "Retained evidence");
    await fixture.declareDisposition(["test-results/coverage"], ["test-results/valuable.json"]);
    const purge = DisposableRemovalHelper.prototype.purge;
    // A simulated process crash happens after the durable purge intent and syscall.
    // The next owner reads only persisted state, as a new runtime does on startup.
    const interrupted = vi.spyOn(DisposableRemovalHelper.prototype, "purge").mockImplementation(async function (this: DisposableRemovalHelper, ...args) {
      await purge.apply(this, args);
      throw new Error("Simulated process loss after purge");
    });
    await fixture.service.poll();
    interrupted.mockRestore();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
    const saved = await fixture.receipt();
    expect(saved.disposableRemoval).toMatchObject({ state: "held" });
    // A reported unknown error remains held. Restart must not convert it to authority.
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
    expect(await fs.readFile(path.join(checkout, "test-results/valuable.json"), "utf8")).toBe("Retained evidence");
  });
  it("retires the 4246-entry incident tree after verifying 472 disposable coverage entries and archiving all reports", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n.vitest-reports/\n");
    const coverage = "test-results/committed-focused-1-coverage";
    await fs.mkdir(path.join(checkout, coverage), { recursive: true });
    for (let index = 0; index < 471; index++)
      await fs.writeFile(path.join(checkout, coverage, `${index}.html`), Buffer.alloc(45_000));
    const named: string[] = [];
    const valuable = new Map<string, string>();
    for (let index = 0; index < 107; index++) {
      const root = `test-results/retained-${index}`;
      named.push(root);
      await fs.mkdir(path.join(checkout, root));
      for (let file = 0; file < (index < 40 ? 3 : 2); file++) valuable.set(`${root}/${file}.json`, `Retained report ${index}/${file}`);
    }
    for (let index = 0; index < 3412; index++) valuable.set(`test-results/report-${index}.json`, `Automatic report ${index}`);
    for (const [relative, content] of valuable) await fs.writeFile(path.join(checkout, relative), content);
    // 1 root + 472 disposable entries + 107 named directories + 3666 valuable files.
    expect(1 + 472 + named.length + valuable.size).toBe(4246);
    const evidence = new ForgeCheckoutEvidence(fixture.dataDir);
    const identity = (await fixture.receipt()).worktree as Parameters<ForgeCheckoutEvidence["planSelection"]>[0];
    await expect(evidence.planSelection(identity, named)).resolves.toHaveLength(1);
    await expect(evidence.planSelection(identity, ["test-results"])).rejects.toThrow("4096 traversal limit");
    await fs.mkdir(path.join(checkout, ".vitest-reports"));
    for (const [name, bytes] of [["blob-3-4.json", 21_613_589], ["blob-4-4.json", 22_434_176]] as const) {
      const handle = await fs.open(path.join(checkout, ".vitest-reports", name), "w");
      try { await handle.truncate(bytes); } finally { await handle.close(); }
    }
    await fixture.declareDisposition([coverage], named);
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const manifests = await archive.list();
    const files = manifests.flatMap(manifest => manifest.files);
    expect(manifests).toHaveLength(8);
    expect(manifests.every(manifest => manifest.workerId === fixture.worker.id && manifest.attemptId === fixture.worker.attemptId && manifest.commitSha === fixture.worker.headSha)).toBe(true);
    expect(files.map(file => file.path).sort()).toEqual([...valuable.keys(), ".vitest-reports/blob-3-4.json", ".vitest-reports/blob-4-4.json"].sort());
    for (const [relative, content] of valuable)
      expect(files.find(file => file.path === relative)?.sha256).toBe(createHash("sha256").update(content).digest("hex"));
    expect(files.find(file => file.path === ".vitest-reports/blob-3-4.json")?.bytes).toBe(21_613_589);
    expect(files.find(file => file.path === ".vitest-reports/blob-4-4.json")?.bytes).toBe(22_434_176);
  }, 60_000);

  it("archives retained coverage and unselected coverage while preserving an unknown ignored directory", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\nunknown/\n");
    for (const name of ["disposable-coverage", "retained-coverage", "unselected-coverage", "unknown"]) {
      const relative = name === "unknown" ? name : `test-results/${name}`;
      await fs.mkdir(path.join(checkout, relative), { recursive: true });
      await fs.writeFile(path.join(checkout, relative, "index.html"), name);
    }
    await fixture.declareDisposition(["test-results/disposable-coverage"], ["test-results/retained-coverage"]);
    await fixture.service.poll();
    const [completed] = await fixture.store.read();
    expect(completed).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: ["unknown"] } });
    expect(await fs.readFile(path.join(checkout, "unknown/index.html"), "utf8")).toBe("unknown");
    const files = (await new ForgeCheckoutEvidence(fixture.dataDir).list()).flatMap(manifest => manifest.files);
    expect(files.map(file => file.path).sort()).toEqual(["test-results/retained-coverage/index.html", "test-results/unselected-coverage/index.html"]);
  });

  it.each(["content", "identity", "new child"])("protects coverage with changed %s after the validated handoff", async change => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n");
    const coverage = path.join(checkout, "test-results/coverage");
    await fs.mkdir(coverage, { recursive: true });
    await fs.writeFile(path.join(coverage, "index.html"), "Original output");
    await fs.writeFile(path.join(checkout, "test-results/valuable.json"), "Valuable evidence");
    await fixture.declareDisposition(["test-results/coverage"]);
    if (change === "identity") {
      await fs.rename(coverage, path.join(fixture.root, "moved-coverage"));
      await fs.mkdir(coverage);
    }
    await fs.writeFile(path.join(coverage, change === "new child" ? "new.html" : "index.html"), "New output");
    await fixture.restart();
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed" });
    expect(await fs.readFile(path.join(checkout, "test-results/valuable.json"), "utf8")).toBe("Valuable evidence");
    expect(await fs.readFile(path.join(coverage, change === "new child" ? "new.html" : "index.html"), "utf8")).toBe("New output");
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
  });

  it("resumes interrupted report export after authorized coverage disposal without losing valuable source", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(checkout, "test-results/coverage"), { recursive: true });
    await fs.writeFile(path.join(checkout, "test-results/coverage/index.html"), "Disposable");
    for (let index = 0; index < 513; index++) await fs.writeFile(path.join(checkout, `test-results/${index}.json`), "Valuable");
    await fixture.declareDisposition(["test-results/coverage"]);
    const originalExport = ForgeCheckoutEvidence.prototype.export;
    let exports = 0;
    const interrupted = vi.spyOn(ForgeCheckoutEvidence.prototype, "export").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      if (++exports === 2) throw new Error("Interrupted report export");
      return originalExport.apply(this, args);
    });
    try { await fixture.service.poll(); } finally { interrupted.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Interrupted report export" });
    expect(await fs.readFile(path.join(checkout, "test-results/0.json"), "utf8")).toBe("Valuable");
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect(await fixture.store.read()).toEqual([]);
    expect((await new ForgeCheckoutEvidence(fixture.dataDir).list()).flatMap(manifest => manifest.files)).toHaveLength(513);
    await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("identifies the exact over-budget valuable root and a scoped recovery action without removing source", async () => {
    const fixture = await RetentionFixture.create();
    const checkout = fixture.workspace.worktreePath;
    await fs.mkdir(path.join(checkout, ".vitest-reports"));
    const handle = await fs.open(path.join(checkout, ".vitest-reports/blob.json"), "w");
    try { await handle.truncate(256 * 1024 * 1024 + 1); } finally { await handle.close(); }
    await fixture.service.poll();
    const [worker] = await fixture.store.read();
    expect(worker).toMatchObject({ status: "cleanup_failed" });
    expect(worker?.error).toContain('selected root ".vitest-reports"');
    expect(worker?.error).toContain("verified archive outside the checkout");
    expect(worker?.error).toContain("then use Resume");
    expect(worker?.error).toContain("Keep every source path named by the completion handoff unchanged");
    expect((await fs.stat(path.join(checkout, ".vitest-reports/blob.json"))).size).toBe(256 * 1024 * 1024 + 1);
    expect(await fs.readFile(path.join(checkout, "research.txt"), "utf8")).toBe("Useful investigation\n");

    const source = path.join(checkout, ".vitest-reports/blob.json");
    const preserved = path.join(fixture.root, "preserved-blob.json");
    const checksum = async (file: string) => {
      const handle = await fs.open(file, "r");
      const hash = createHash("sha256");
      try { for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk); }
      finally { await handle.close(); }
      return hash.digest("hex");
    };
    const expected = await checksum(source);
    await fs.copyFile(source, preserved);
    expect(await checksum(preserved)).toBe(expected);
    await fs.unlink(source);
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: ["research.txt"] } });
    expect(await checksum(preserved)).toBe(expected);
  });
  it.each([
    { phase: "observed", retainedFiles: true, resourceError: false },
    { phase: "observed", retainedFiles: false, resourceError: true },
    { phase: "observed", retainedFiles: true, resourceError: true },
    { phase: "superseded", retainedFiles: true, resourceError: false },
    { phase: "superseded", retainedFiles: false, resourceError: true },
    { phase: "superseded", retainedFiles: true, resourceError: true },
  ] as const)("persists settled CI recovery through issue closure and cleanup: %j", async ({ phase, retainedFiles, resourceError }) => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const source = fixture.worker.headSha!;
    const investigation = path.join(fixture.workspace.worktreePath, "research.txt");
    await fs.unlink(investigation);
    await fixture.workflowDependencies.runtime.publishBranch(fixture.workspace, undefined, source);
    if (retainedFiles) await fs.writeFile(investigation, "Useful investigation\n");
    Object.assign(fixture.worker, { status: "paused", worktreePath: fixture.workspace.worktreePath, branch: fixture.workspace.branch,
      changeNumber: 7, changeUrl: "https://github.com/cloudx/test/pull/7",
      pendingContinuation: { id: randomUUID(), message: "Preserve the undelivered investigation request." },
      ciRepair: { phase: "blocked", attempts: 1, attemptedHeads: [source] } });
    let issueState = "open";
    const change: ForgeChangeRequest = { number: 7, title: "Recovered CI", body: "", url: fixture.worker.changeUrl!, state: "open",
      labels: [], author: "fixture", updatedAt: new Date().toISOString(), draft: false, headSha: source,
      headBranch: fixture.workspace.branch, baseBranch: "main", merged: false, mergeable: false, requiresBaseUpdate: false,
      reviewReady: true, approved: true, unresolvedDiscussions: 0, linkedIssues: [], comments: [], baseSha: source, targetHeadSha: source,
      checks: { state: "unknown", url: "https://github.com/cloudx/test/pull/7/checks", admission: { state: "missing",
        sourceHeadSha: source, targetHeadSha: source, reason: "No PR-associated CI is visible.", action: "Recover PR CI admission.",
        gates: [{ context: "CI", state: "missing" }], runs: [] } } };
    const inspect = vi.fn(async (lease: ForgeCiAdmissionLease) => ({ ...lease, state: change.state as "open" | "closed",
      merged: false, reviewsDigest: "d".repeat(64) }));
    const mutate = vi.fn(async (lease: ForgeCiAdmissionLease, state: "open" | "closed") => {
      change.state = state;
      if (state === "open" && phase === "observed") {
        change.checks!.admission!.state = "eligible";
        change.checks!.admission!.runs.push({ runId: "200", runAttempt: 1, event: "pull_request", headSha: source,
          targetHeadSha: source, status: "queued", url: "https://github.com/cloudx/test/actions/runs/200", checkSuiteId: "201",
          createdAt: new Date().toISOString(), eligible: true, pullRequestNumber: 7 });
      }
      return inspect(lease);
    });
    const provider = { getIssue: vi.fn(async (number: number) => ({ number, state: issueState })),
      getChangeRequestStatus: vi.fn(async () => ({ ...change })), getChangeRequest: vi.fn(async () => structuredClone(change)),
      inspectCiAdmissionRequest: inspect, setCiAdmissionRequestState: mutate };
    fixture.workflowDependencies.provider = () => provider as unknown as ReturnType<ForgeWorkflowDependencies["provider"]>;
    if (resourceError)
      fixture.workflowDependencies.cleanupDisposableResources = async () => { throw new Error("Container evidence export is pending."); };
    await fixture.store.write([fixture.worker]);

    const input = { action: "recover" as const, headSha: source, targetHeadSha: source };
    let recovered = await fixture.service.recoverCiAdmission(fixture.worker.id, input);
    if (phase === "superseded") {
      change.targetHeadSha = "e".repeat(40);
      recovered = await fixture.service.recoverCiAdmission(fixture.worker.id, { ...input, action: "reconcile" });
    }
    expect(recovered.ciAdmissionRecovery?.phase).toBe(phase);
    expect(mutate.mock.calls.map(([, state]) => state)).toEqual(["closed", "open"]);
    issueState = "closed";

    await fixture.service.poll();

    const [completed] = await fixture.store.read();
    expect(completed).toMatchObject({ status: "completed", ciAdmissionRecovery: recovered.ciAdmissionRecovery,
      pendingContinuation: recovered.pendingContinuation, ciRepair: recovered.ciRepair });
    expect(completed!.branch).toBeUndefined();
    expect(completed!.worktreePath).toBeUndefined();
    expect(completed!.error).toBe(resourceError ? "Disposable resource cleanup pending: Container evidence export is pending." : undefined);
    if (retainedFiles) {
      expect(completed!.retainedWorkspace).toMatchObject({ worktreePath: fixture.workspace.worktreePath, retainedPaths: ["research.txt"] });
      expect(await fs.readFile(investigation, "utf8")).toBe("Useful investigation\n");
    } else {
      expect(completed!.retainedWorkspace).toBeUndefined();
      await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fixture.receipt()).toMatchObject({ cleaned: true,
      ...(retainedFiles ? { retainedWorkspace: completed!.retainedWorkspace } : {}) });
    await fixture.restart();
    const [restored] = (await fixture.service.dashboard()).workers;
    expect(restored).toEqual({ ...completed, updatedAt: expect.any(String) });
    expect(await fixture.store.read()).toEqual([restored]);
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
    expect(mutate.mock.calls.map(([, state]) => state)).toEqual(["closed", "open"]);
    expect(fixture.runtimeDependencies.workspaceCommands.createTab).not.toHaveBeenCalled();
  });

  it("retires reports after real runtime cleanup when an issue closes before publication", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    fixture.worker.headSha = undefined;
    fixture.worker.status = "paused";
    await fixture.store.write([fixture.worker]);
    const archives = new ForgeArchiveRetirement(fixture.dataDir);
    fixture.workflowDependencies.retireArchives = async (worker, workers) => { await archives.retire(worker, workers, []); };
    fixture.workflowDependencies.reconcileArchives = async workers => { await archives.reconcile(workers, []); };
    await fixture.restart();

    await fixture.service.poll();

    expect(await fixture.store.read()).toEqual([]);
    expect(await fixture.receipt()).toMatchObject({ cleaned: true, snapshotRetirement: true });
    expect((await fixture.receipt()).evidenceRetirement).toBeUndefined();
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toBeUndefined();
    await expect(fs.lstat(path.join(fixture.dataDir, "forge-reports", `${fixture.worker.attemptId}.context.json`))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await archives.audit()).payloads.every(payload => payload.state === "retired")).toBe(true);
    await fixture.restart();
    await expect(fixture.service.poll()).resolves.toBeUndefined();
  });

  it("reconciles another eligible owner after rediscovering an unpublished closed issue", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const headSha = fixture.worker.headSha!;
    fixture.worker.headSha = undefined;
    fixture.worker.status = "paused";
    await fixture.store.write([fixture.worker]);
    const archives = new ForgeArchiveRetirement(fixture.dataDir);
    fixture.workflowDependencies.retireArchives = async (worker, workers) => { await archives.retire(worker, workers, []); };
    fixture.workflowDependencies.reconcileArchives = async workers => { await archives.reconcile(workers, []); };
    await fixture.restart();
    await fixture.service.poll();
    const journal = await archives.audit();
    delete journal.owners[0]!.discovered;
    await fs.writeFile(path.join(fixture.dataDir, "forge-archive-retirement.json"), JSON.stringify(journal));

    const id = randomUUID();
    const runtime = fixture.workflowDependencies.runtime as ForgeRuntime;
    const workspace = await runtime.prepareWorkspace({ id, expectedRepository: repository, baseBranch: "main", review: false });
    const worker: ForgeWorker = { ...fixture.worker, id, number: 179, headSha, status: "completed", attemptId: randomUUID(),
      repositoryPath: workspace.repositoryPath, worktreePath: workspace.worktreePath, branch: workspace.branch };
    const report = await fixture.reports.prepare(worker.attemptId!, { issue: 179 });
    await fixture.reports.recordOwner(worker.attemptId!, worker.id);
    await fs.writeFile(report.reportPath, JSON.stringify(fixture.report));
    await fixture.restart();
    await fixture.store.write([worker]);

    await fixture.service.poll();

    expect(await fixture.store.read()).toEqual([]);
    const retired = await archives.audit();
    expect(retired.owners.map(owner => owner.workerId).sort()).toEqual([fixture.worker.id, worker.id].sort());
    expect(retired.payloads.filter(payload => payload.state !== "retired")).toEqual([]);
    expect(await fixture.reports.read(worker.attemptId!)).toBeUndefined();
    await expect(fs.lstat(workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(retired.owners.every(owner => owner.discovered)).toBe(true);
    expect(retired.payloads.every(payload => payload.state === "retired")).toBe(true);
    await fixture.restart();
    await expect(fixture.service.poll()).resolves.toBeUndefined();
  });

  it.each([16 * 1024 * 1024 + 1, 32 * 1024 * 1024 + 1, 34_048_143])("hands off a named %i-byte checkout report before retiring the worker, and serves it after restart", async bytes => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const reportPath = ".cloudx/validation/coverage.json";
    await fixture.nameEvidence(reportPath, bytes);
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest).toMatchObject({ workerId: fixture.worker.id, attemptId: fixture.worker.attemptId,
      commitSha: fixture.worker.headSha, bytes, paths: [".cloudx"], files: [{ path: reportPath, bytes }] });
    const hash = createHash("sha256");
    let read = 0;
    for await (const chunk of await archive.fileStream(manifest!.archiveId, reportPath)) { hash.update(chunk); read += chunk.length; }
    expect(read).toBe(bytes);
    expect(hash.digest("hex")).toBe(manifest!.files[0]!.sha256);
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).read(manifest!.archiveId)).toEqual(manifest);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  });

  it("archives the finished test report tree while preserving untracked source outside report directories", async () => {
    const fixture = await RetentionFixture.create();
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results/dist"), { recursive: true });
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/.last-run.json"), JSON.stringify({ status: "passed", failedTests: [] }));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/reproduction.ts"), "Preserve handwritten source");
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/dist/generated.bin"), "Reproducible build");
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: ["research.txt"] } });
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    const chunks: Buffer[] = [];
    for await (const chunk of await archive.fileStream(manifest!.archiveId, "test-results/reproduction.ts")) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe("Preserve handwritten source");
    await expect(fs.lstat(path.join(fixture.workspace.worktreePath, "test-results/reproduction.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(path.join(fixture.workspace.worktreePath, "test-results/dist"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(manifest?.files.map(file => file.path)).toEqual(["test-results/.last-run.json", "test-results/reproduction.ts"]);
  });

  it.each([false, true])("archives untracked and ignored reports beside tracked documentation validation while preserving modified source: %s", async modified => {
    const trackedPaths = ["debug_tooling/documentation-validation/README.md", "debug_tooling/documentation-validation/run_validation.py"];
    const fixture = await RetentionFixture.create("issue", false, { trackedReportPaths: trackedPaths });
    if (!modified) await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    if (modified) await fs.writeFile(path.join(fixture.workspace.worktreePath, trackedPaths[1]!), "Unpublished validation changes\n");
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ndebug_tooling/ignored-reports/\n");
    const reportPaths = ["debug_tooling/documentation-validation/run.log", "debug_tooling/ignored-reports/run.log", "debug_tooling/reports/run.log", "debug_tooling/root.log"];
    for (const relative of reportPaths) {
      await fs.mkdir(path.dirname(path.join(fixture.workspace.worktreePath, relative)), { recursive: true });
      await fs.writeFile(path.join(fixture.workspace.worktreePath, relative), "Finished validation\n");
    }
    await fixture.service.poll();
    const archives = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(archives.flatMap(manifest => manifest.files.map(file => file.path)).sort()).toEqual(reportPaths);
    expect(archives.every(manifest => manifest.paths.every(relative => !trackedPaths.some(tracked => tracked === relative || tracked.startsWith(`${relative}/`))))).toBe(true);
    if (modified) {
      expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: [trackedPaths[1], "research.txt"] } });
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, trackedPaths[0]!), "utf8")).toBe("Tracked validation source\n");
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, trackedPaths[1]!), "utf8")).toBe("Unpublished validation changes\n");
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, "research.txt"), "utf8")).toBe("Useful investigation\n");
      for (const relative of reportPaths)
        await expect(fs.lstat(path.join(fixture.workspace.worktreePath, relative))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fixture.store.read()).toEqual([]);
      await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.each(["new unknown file", "changed selected file"] as const)("preserves a %s appearing after report export", async changed => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    const reportPath = "test-results/run.log";
    const changedPath = changed === "new unknown file" ? "test-results/later-investigation.txt" : reportPath;
    await fs.writeFile(path.join(fixture.workspace.worktreePath, reportPath), "Finished validation\n");
    const originalExport = ForgeCheckoutEvidence.prototype.export;
    const changedSource = vi.spyOn(ForgeCheckoutEvidence.prototype, "export").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      const manifest = await originalExport.apply(this, args);
      await fs.writeFile(path.join(fixture.workspace.worktreePath, changedPath), "Unpublished investigation\n");
      return manifest;
    });
    try { await fixture.service.poll(); } finally { changedSource.mockRestore(); }
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, changedPath), "utf8")).toBe("Unpublished investigation\n");
    if (changed === "new unknown file") {
      expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: ["test-results"] } });
      await expect(fs.lstat(path.join(fixture.workspace.worktreePath, reportPath))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("changed after export") });
    }
    const [manifest] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(manifest?.files.map(file => file.path)).toEqual([reportPath]);
  });

  it("blocks a generated directory on another filesystem beside tracked report-root source before skipping it", async () => {
    const fixture = await RetentionFixture.create("issue", false, { trackedReportPaths: ["debug_tooling/documentation-validation/README.md"] });
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "debug_tooling/node_modules"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "debug_tooling/node_modules/generated.bin"), "Disposable dependency\n");
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "debug_tooling/run.log"), "Finished validation\n");
    const originalStat = fs.lstat.bind(fs);
    const crossedFilesystem = vi.spyOn(fs, "lstat").mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await originalStat(...args);
      return String(args[0]).endsWith("/node_modules")
        ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: BigInt(stat.dev) + 1n })
        : stat;
    });
    try { await fixture.service.poll(); } finally { crossedFilesystem.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("filesystem boundary") });
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, "debug_tooling/run.log"), "utf8")).toBe("Finished validation\n");
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
  });

  it("appends durable supplemental reports after partial archival, preserves all sources on export failure, and resumes pending receipts after restart", async () => {
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const namedPath = ".cloudx/validation/original.log";
    await fixture.nameEvidence(namedPath, 20);
    await fixture.workflowDependencies.runtime.preparePublication!(fixture.workspace, fixture.worker.attemptId!, {
      headSha: fixture.worker.headSha!, status: "ready", retainedPaths: ["research.txt"], retainedEvidencePaths: [namedPath], details: "Keep the original validated report",
    });
    const originalPaths = ["test-results/report-0000.log", "test-results/report-0512.log"];
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    for (let index = 0; index < 513; index++)
      await fs.writeFile(path.join(fixture.workspace.worktreePath, `test-results/report-${index.toString().padStart(4, "0")}.log`), "Original validation\n");
    const originalRemove = ForgeCheckoutEvidence.prototype.removeExported;
    let removals = 0;
    const interruptedRemoval = vi.spyOn(ForgeCheckoutEvidence.prototype, "removeExported").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      if (++removals === 2) throw new Error("Original source removal interrupted");
      return originalRemove.apply(this, args);
    });
    try { await fixture.service.poll(); } finally { interruptedRemoval.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Original source removal interrupted" });
    const originalReceipt = await fixture.receipt();
    expect(originalReceipt.checkoutEvidenceRemovalStarted).toBe(true);
    expect(originalReceipt.additionalCheckoutEvidence).toHaveLength(1);
    await expect(fs.lstat(path.join(fixture.workspace.worktreePath, namedPath))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(path.join(fixture.workspace.worktreePath, originalPaths[0]!))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, originalPaths[1]!), "utf8")).toBe("Original validation\n");
    const supplementalPaths = [".cloudx/validation/supplemental.log", "debug_tooling/reports/supplemental.log", "test-results/supplemental.log"];
    for (const relative of supplementalPaths) {
      await fs.mkdir(path.dirname(path.join(fixture.workspace.worktreePath, relative)), { recursive: true });
      await fs.writeFile(path.join(fixture.workspace.worktreePath, relative), "Supplemental validation\n");
    }
    await fixture.restart();
    const originalExport = ForgeCheckoutEvidence.prototype.export;
    const failedSupplement = vi.spyOn(ForgeCheckoutEvidence.prototype, "export").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      if (!args[2].manifestSha256) {
        const owned = await fixture.receipt();
        expect(owned.checkoutEvidenceRemovalStarted).toBe(true);
        expect(owned.checkoutEvidence).toEqual(originalReceipt.checkoutEvidence);
        expect(owned.additionalCheckoutEvidence).toContainEqual(args[2]);
        throw new Error("Supplemental archive storage unavailable");
      }
      return originalExport.apply(this, args);
    });
    try { await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" }); }
    finally { failedSupplement.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Supplemental archive storage unavailable" });
    const failedReceipt = await fixture.receipt();
    const supplementalReceipts = (failedReceipt.additionalCheckoutEvidence as { archiveId: string; manifestSha256?: string }[]).slice(1);
    expect(supplementalReceipts).toHaveLength(1);
    expect(supplementalReceipts[0]!.manifestSha256).toBeUndefined();
    for (const relative of supplementalPaths)
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, relative), "utf8")).toBe("Supplemental validation\n");
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, originalPaths[1]!), "utf8")).toBe("Original validation\n");
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const completedReceipt = await fixture.receipt();
    expect(completedReceipt.checkoutEvidence).toEqual(originalReceipt.checkoutEvidence);
    expect((completedReceipt.additionalCheckoutEvidence as { archiveId: string }[]).map(receipt => receipt.archiveId)).toEqual(
      (failedReceipt.additionalCheckoutEvidence as { archiveId: string }[]).map(receipt => receipt.archiveId));
    const archives = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(archives).toHaveLength(3);
    expect(archives.every(manifest => manifest.workerId === fixture.worker.id && manifest.attemptId === fixture.worker.attemptId && manifest.commitSha === fixture.worker.headSha)).toBe(true);
    expect(archives.flatMap(manifest => manifest.files).filter(file => supplementalPaths.includes(file.path)).map(file => file.path).sort()).toEqual(supplementalPaths);
  }, 30_000);

  it.each(["issue", "review"] as const)("automatically retires a completed %s using its saved completion attempt after the active attempt was cleared", async kind => {
    const fixture = await RetentionFixture.create(kind);
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const attemptId = fixture.worker.attemptId!;
    fixture.worker.completion = { attemptId, deadlineAt: new Date().toISOString() };
    fixture.worker.attemptId = undefined;
    await fixture.store.write([fixture.worker]);
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/reproduction.log"), "Finished validation");
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest).toMatchObject({ attemptId, commitSha: fixture.worker.headSha, paths: ["test-results"] });
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  });

  it("splits completed report trees above one archive's file limit without requiring a cleanup selection", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    for (let index = 0; index < 513; index++)
      await fs.writeFile(path.join(fixture.workspace.worktreePath, `test-results/report-${index.toString().padStart(4, "0")}.log`), "Saved validation");
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    await fixture.restart();
    const archives = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(archives.map(manifest => manifest.files.length).sort((left, right) => left - right)).toEqual([1, 512]);
    expect(archives.flatMap(manifest => manifest.files).map(file => file.path)).toHaveLength(513);
  }, 30_000);

  it.each(["branch", "tag", "annotated tag", "stash"] as const)("preserves a completed reviewer's unpublished %s after report archival and restart", async history => {
    const fixture = await RetentionFixture.create("review");
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await git(checkout, ["switch", "-c", "private-experiment"]);
    await fs.writeFile(path.join(checkout, "README.md"), "Private reviewer investigation\n");
    await git(checkout, ["add", "README.md"]);
    let ref = "refs/heads/private-experiment";
    if (history === "stash") {
      await git(checkout, ["stash", "push", "-m", "Private reviewer investigation"]);
      ref = "refs/stash";
    } else {
      await git(checkout, ["commit", "-m", "TEST: private reviewer investigation"]);
      if (history === "tag" || history === "annotated tag") {
        await git(checkout, history === "tag" ? ["tag", "private-review"] : ["tag", "-a", "private-review", "-m", "Private reviewer investigation"]);
        ref = "refs/tags/private-review";
      }
    }
    const privateCommit = await git(checkout, ["rev-parse", `${ref}^{commit}`]);
    await git(checkout, ["checkout", "--detach", fixture.worker.headSha!]);
    if (history !== "branch") await git(checkout, ["branch", "-D", "private-experiment"]);
    const attemptId = await fixture.completeReviewWithReport();
    await fixture.service.poll();
    const retained = { worktreePath: checkout, retainedPaths: [".git"], reason: expect.stringContaining(ref) };
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: retained });
    expect(await git(checkout, ["rev-parse", "HEAD"])).toBe(fixture.worker.headSha);
    expect(await git(checkout, ["rev-parse", `${ref}^{commit}`])).toBe(privateCommit);
    expect(await git(checkout, ["show", `${ref}:README.md`])).toBe("Private reviewer investigation");
    const [report] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(report).toMatchObject({ workerId: fixture.worker.id, attemptId, commitSha: fixture.worker.headSha,
      files: [{ path: "test-results/reproduction.log" }] });
    await expect(fs.lstat(path.join(checkout, "test-results/reproduction.log"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await new ForgeGitHistory(fixture.dataDir).list()).toEqual([]);
    await fixture.restart();
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: retained });
    expect(await git(checkout, ["rev-parse", `${ref}^{commit}`])).toBe(privateCommit);
    expect(await fixture.reports.read(attemptId)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  }, 20_000);

  it("preserves a private reviewer ref introduced between the initial Git scan and removal authorization", async () => {
    const fixture = await RetentionFixture.create("review");
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const runGit = fixture.runtimeDependencies.git!;
    const ref = "refs/heads/private-review-race";
    let privateCommit: string | undefined;
    fixture.runtimeDependencies.git = async (...args) => {
      const output = await runGit(...args);
      if (!privateCommit && args[1][0] === "for-each-ref" && args[1].some(argument => argument.startsWith("--no-merged="))) {
        privateCommit = await git(fixture.workspace.worktreePath, ["commit-tree", `${fixture.worker.headSha}^{tree}`,
          "-p", fixture.worker.headSha!, "-m", "Private reviewer history introduced during cleanup"]);
        await git(fixture.workspace.worktreePath, ["update-ref", ref, privateCommit]);
      }
      return output;
    };
    await fixture.completeReviewWithReport();
    await fixture.service.poll();
    expect(privateCommit).toBeDefined();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed",
      retainedWorkspace: { retainedPaths: [".git"], reason: expect.stringContaining(ref) } });
    expect(await git(fixture.workspace.worktreePath, ["rev-parse", ref])).toBe(privateCommit);
    expect((await fixture.receipt()).cleanupRemoval).toBeUndefined();
  }, 20_000);

  it.each(["refs/heads/private-review", "refs/cloudx/review-base", `refs/cloudx/reviews/${"a".repeat(40)}/${"b".repeat(40)}/head`])("preserves unpublished reviewer history in %s without an evidence retirement receipt", async ref => {
    const fixture = await RetentionFixture.create("review", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    const privateCommit = await git(checkout, ["commit-tree", `${fixture.worker.headSha}^{tree}`,
      "-p", fixture.worker.headSha!, "-m", "Private reviewer investigation"]);
    await git(checkout, ["update-ref", ref, privateCommit]);
    const retained = { retainedPaths: [".git"], reason: expect.stringContaining(ref) };
    expect(await fixture.workflowDependencies.runtime.cleanup({ ...fixture.workspace, expectedHeadSha: fixture.worker.headSha })).toMatchObject(retained);
    expect((await fixture.receipt()).evidenceRetirement).toBeUndefined();
    await fixture.restart();
    expect(await fixture.workflowDependencies.runtime.cleanup({ ...fixture.workspace, expectedHeadSha: fixture.worker.headSha })).toMatchObject(retained);
    expect(await git(checkout, ["rev-parse", ref])).toBe(privateCommit);
  }, 20_000);

  it("blocks removal when a private reviewer ref appears after the final Git scan", async () => {
    const fixture = await RetentionFixture.create("review");
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const runGit = fixture.runtimeDependencies.git!;
    const ref = "refs/heads/private-review-late-race";
    let scans = 0;
    let privateCommit: string | undefined;
    fixture.runtimeDependencies.git = async (...args) => {
      const output = await runGit(...args);
      if (args[1][0] === "for-each-ref" && args[1].some(argument => argument.startsWith("--no-merged=")) && ++scans === 2) {
        privateCommit = await git(fixture.workspace.worktreePath, ["commit-tree", `${fixture.worker.headSha}^{tree}`,
          "-p", fixture.worker.headSha!, "-m", "Private reviewer history introduced after the final scan"]);
        await git(fixture.workspace.worktreePath, ["update-ref", ref, privateCommit]);
      }
      return output;
    };
    const attemptId = await fixture.completeReviewWithReport();
    await fixture.service.poll();
    expect(privateCommit).toBeDefined();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("new or modified contents") });
    const removal = (await fixture.receipt()).cleanupRemoval as { path: string };
    expect(await git(removal.path, ["rev-parse", ref])).toBe(privateCommit);
    await fixture.restart();
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: expect.stringContaining("new or modified contents") });
    expect(await git(removal.path, ["rev-parse", ref])).toBe(privateCommit);
    expect(await fixture.reports.read(attemptId)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  }, 20_000);

  it.each(["advanced beyond", "diverged from"] as const)("retires a clean completed reviewer when its recorded comparison base has %s its pinned head", async relationship => {
    const fixture = await RetentionFixture.create("review", false, { initiallyRetained: false });
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const source = path.join(fixture.root, "source");
    if (relationship === "diverged from") {
      await git(source, ["switch", "-c", "reviewed-change"]);
      await fs.writeFile(path.join(source, "reviewed-change.txt"), "Published change under review\n");
      await git(source, ["add", "reviewed-change.txt"]);
      await git(source, ["commit", "-m", "TEST: published change under review"]);
      await git(source, ["push", "origin", "reviewed-change"]);
      fixture.worker.headSha = await git(source, ["rev-parse", "HEAD"]);
      await git(source, ["switch", "main"]);
    }
    await fs.writeFile(path.join(source, "new-target.txt"), "Published target branch update\n");
    await git(source, ["add", "new-target.txt"]);
    await git(source, ["commit", "-m", "TEST: published target branch update"]);
    await git(source, ["push", "origin", "main"]);
    const baseSha = await git(source, ["rev-parse", "HEAD"]);
    const runtime = new ForgeRuntime(fixture.runtimeDependencies);
    await runtime.refreshReviewWorkspace(fixture.workspace, { headSha: fixture.worker.headSha!, baseSha, baseBranch: "main" });
    const comparison = await runtime.prepareReviewScope(fixture.workspace);
    await runtime.retainReviewBaseline(fixture.workspace, comparison.current);
    await git(fixture.workspace.worktreePath, ["branch", "known-published-base", baseSha]);
    const attemptId = await fixture.completeReviewWithReport();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const [report] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(report).toMatchObject({ workerId: fixture.worker.id, attemptId, commitSha: fixture.worker.headSha });
    expect(await new ForgeGitHistory(fixture.dataDir).list()).toEqual([]);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  }, 20_000);

  it("retires a completed checkout with pre-rebase history only after saving a restorable Git bundle", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "before-rebase.txt"), "Original implementation\n");
    await git(fixture.workspace.worktreePath, ["add", "before-rebase.txt"]);
    await git(fixture.workspace.worktreePath, ["-c", "user.name=Forge Test", "-c", "user.email=forge-test@example.invalid", "commit", "-m", "TEST: original implementation"]);
    const originalHead = await git(fixture.workspace.worktreePath, ["rev-parse", "HEAD"]);
    const ref = `refs/cloudx/before-rebase/${originalHead}`;
    await git(fixture.workspace.worktreePath, ["update-ref", ref, originalHead]);
    await git(fixture.workspace.worktreePath, ["reset", "--hard", fixture.worker.headSha!]);
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    await fixture.restart();
    const archive = new ForgeGitHistory(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest?.refs).toEqual([{ name: ref, commitSha: originalHead }]);
    const bundlePath = path.join(fixture.root, "saved-history.bundle");
    const chunks: Buffer[] = [];
    for await (const chunk of await archive.fileStream(manifest!.archiveId)) chunks.push(chunk);
    await fs.writeFile(bundlePath, Buffer.concat(chunks));
    const restored = path.join(fixture.root, "restored.git");
    await git(fixture.root, ["init", "--bare", restored]);
    await git(restored, ["fetch", bundlePath, `${ref}:${ref}`]);
    expect(await git(restored, ["show", `${ref}:before-rebase.txt`])).toBe("Original implementation");
  });

  it("saves all size-split archives before removing any source, then completes after a failed second export", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    const bytes = 136 * 1024 * 1024;
    const reportPaths = ["test-results/first.log", "test-results/second.log"];
    for (const relative of reportPaths) {
      const handle = await fs.open(path.join(fixture.workspace.worktreePath, relative), "w");
      try { await handle.truncate(bytes); } finally { await handle.close(); }
    }
    const originalExport = ForgeCheckoutEvidence.prototype.export;
    let exports = 0;
    const interrupted = vi.spyOn(ForgeCheckoutEvidence.prototype, "export").mockImplementation(async function (this: ForgeCheckoutEvidence, ...args) {
      if (++exports === 2) throw new Error("Second archive storage unavailable");
      return originalExport.apply(this, args);
    });
    try { await fixture.service.poll(); } finally { interrupted.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Second archive storage unavailable" });
    for (const relative of reportPaths) expect((await fs.stat(path.join(fixture.workspace.worktreePath, relative))).size).toBe(bytes);
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const archives = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(archives.map(manifest => manifest.bytes)).toEqual([bytes, bytes]);
    expect(archives.flatMap(manifest => manifest.files).map(file => file.path).sort()).toEqual(reportPaths);
  }, 30_000);

  it("preserves a Git-only checkout when the removal ownership receipt cannot synchronize", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "before-rebase.txt"), "Original implementation\n");
    await git(fixture.workspace.worktreePath, ["add", "before-rebase.txt"]);
    await git(fixture.workspace.worktreePath, ["-c", "user.name=Forge Test", "-c", "user.email=forge-test@example.invalid", "commit", "-m", "TEST: original implementation"]);
    const originalHead = await git(fixture.workspace.worktreePath, ["rev-parse", "HEAD"]);
    const ref = "refs/cloudx/before-rebase/" + originalHead;
    await git(fixture.workspace.worktreePath, ["update-ref", ref, originalHead]);
    await git(fixture.workspace.worktreePath, ["reset", "--hard", fixture.worker.headSha!]);
    let historySaved = false;
    const originalPreserve = ForgeGitHistory.prototype.preserve;
    const savedHistory = vi.spyOn(ForgeGitHistory.prototype, "preserve").mockImplementation(async function (this: ForgeGitHistory, ...args) {
      const manifest = await originalPreserve.apply(this, args);
      historySaved = true;
      return manifest;
    });
    const originalOpen = fs.open.bind(fs);
    const failures: ReturnType<typeof vi.spyOn>[] = [];
    const unavailableDevice = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (historySaved && String(args[0]).includes("/forge-workers/workspaces/") && String(args[0]).endsWith(".evidence.tmp"))
        failures.push(vi.spyOn(handle, "sync").mockRejectedValue(new Error("Git-only removal receipt sync failed")));
      return handle;
    });
    try { await fixture.service.poll(); }
    finally { unavailableDevice.mockRestore(); savedHistory.mockRestore(); for (const failure of failures) failure.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Git-only removal receipt sync failed" });
    expect((await fixture.receipt()).checkoutEvidence).toBeUndefined();
    expect(await git(fixture.workspace.worktreePath, ["rev-parse", ref])).toBe(originalHead);
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await new ForgeGitHistory(fixture.dataDir).list())[0]?.refs).toEqual([{ name: ref, commitSha: originalHead }]);
  });

  it("retires a named report directory after handoff while excluding its generated siblings", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    await fs.mkdir(path.join(fixture.workspace.worktreePath, ".cloudx/validation/node_modules"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, ".cloudx/validation/node_modules/generated.bin"), "Reproducible dependency");
    const report = fixture.worker.completion!.report!;
    if (report.kind !== "issue") throw new Error("Expected issue report");
    report.handoff!.retainedEvidencePaths = [".cloudx/validation"];
    await fixture.store.write([fixture.worker]);
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const [manifest] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(manifest?.files.map(file => file.path)).toEqual([".cloudx/validation/run.log"]);
  });

  it("excludes linked dependencies from automatic report archival without following their target", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    const outside = path.join(fixture.root, "outside-dependencies");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "source.txt"), "Keep outside content");
    await fs.symlink(outside, path.join(fixture.workspace.worktreePath, ".cloudx/node_modules"));
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    expect(await fs.readFile(path.join(outside, "source.txt"), "utf8")).toBe("Keep outside content");
    const [manifest] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(manifest?.files.map(file => file.path)).toEqual([".cloudx/validation/run.log"]);
  });

  it("retires stale tool links into disposable dependency trees without following them", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    await fs.mkdir(path.join(fixture.workspace.worktreePath, ".cloudx/native/bin"), { recursive: true });
    await fs.symlink("../lib/node_modules/@openai/codex/bin/codex.js", path.join(fixture.workspace.worktreePath, ".cloudx/native/bin/codex"));
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const [manifest] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(manifest?.files.map(file => file.path)).toEqual([".cloudx/validation/run.log"]);
  });

  it("retires a completed report checkout after reboot changes transient device numbers but durable ownership matches", async () => {
    vi.spyOn(FilesystemIdentity, "filesystemIdentity").mockResolvedValue({ filesystemType: "ef53", filesystemId: "f00d1234" });
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    const owned = await fixture.receipt();
    for (const key of ["repository", "worktree", "gitDirectory"]) (owned[key] as { dev: string }).dev = "0";
    await fs.writeFile(fixture.manifestPath, JSON.stringify(owned));
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    const [manifest] = await new ForgeCheckoutEvidence(fixture.dataDir).list();
    expect(manifest).toMatchObject({ checkoutIdentity: { dev: "0" }, files: [{ path: ".cloudx/validation/run.log", bytes: 20 }] });
  });

  it.each([
    { filesystemType: "ef53", output: "generated-coverage.html" },
    { filesystemType: "ef53", output: "test-results/generated-coverage" },
    { filesystemType: "9123683e", output: "generated-coverage.html" },
    { filesystemType: "9123683e", output: "test-results/generated-coverage" },
  ])("retires captured disposable output after supported device reassignment: %j", async ({ filesystemType, output }) => {
    vi.spyOn(FilesystemIdentity, "filesystemIdentity").mockResolvedValue({ filesystemType, filesystemId: "f00d1234" });
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\n/generated-coverage.html\ntest-results/\n");
    const generated = output.endsWith(".html") ? output : `${output}/nested/index.html`;
    const valuable = "test-results/valuable.json";
    for (const [relative, content] of [[generated, "Disposable coverage"], [valuable, "Validated evidence"]] as const) {
      await fs.mkdir(path.dirname(path.join(checkout, relative)), { recursive: true });
      await fs.writeFile(path.join(checkout, relative), content);
    }
    await fixture.declareDisposition([output], [valuable]);
    const captured = await fixture.receipt();
    await fixture.restart();
    reassignObservedDevice();
    expect(String((await fs.lstat(checkout, { bigint: true })).dev)).not.toBe((captured.worktree as { dev: string }).dev);

    await fixture.service.poll();

    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fixture.receipt()).publicationHandoffs).toEqual(captured.publicationHandoffs);
    const archive = new ForgeCheckoutEvidence(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest).toMatchObject({ workerId: fixture.worker.id, attemptId: fixture.worker.attemptId, commitSha: fixture.worker.headSha,
      files: [{ path: valuable, bytes: Buffer.byteLength("Validated evidence"), sha256: createHash("sha256").update("Validated evidence").digest("hex") }] });
    expect(manifest?.files).toHaveLength(1);
  });

  it.each(["content", "inode", "filesystem"])("preserves captured outputs with changed %s after device reassignment", async changed => {
    vi.spyOn(FilesystemIdentity, "filesystemIdentity").mockResolvedValue({ filesystemType: "ef53", filesystemId: "f00d1234" });
    const fixture = await RetentionFixture.create("issue", false, { initiallyRetained: false });
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    await fs.appendFile(path.join(checkout, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(checkout, "test-results/coverage"), { recursive: true });
    const selected = "test-results/coverage/index.html";
    await fs.writeFile(path.join(checkout, selected), "Original coverage");
    await fs.writeFile(path.join(checkout, "test-results/000-first.html"), "Other disposable output");
    await fs.writeFile(path.join(checkout, "test-results/valuable.json"), "Valuable evidence");
    await fixture.declareDisposition(["test-results/000-first.html", "test-results/coverage"], ["test-results/valuable.json"]);
    await fixture.restart();
    reassignObservedDevice(changed === "filesystem" ? "/index.html" : undefined);
    if (changed === "inode") await fs.rename(path.join(checkout, selected), path.join(fixture.root, "original.html"));
    if (changed !== "filesystem") await fs.writeFile(path.join(checkout, selected), changed === "inode" ? "Original coverage" : "Changed coverage");

    await fixture.service.poll();

    const [worker] = await fixture.store.read();
    expect(worker).toMatchObject({ status: "cleanup_failed" });
    expect(worker?.error).toContain(changed === "filesystem" ? "filesystem boundary" : "contents changed");
    expect(await fs.readFile(path.join(checkout, selected), "utf8")).toBe(changed === "content" ? "Changed coverage" : "Original coverage");
    expect(await fs.readFile(path.join(checkout, "test-results/000-first.html"), "utf8")).toBe("Other disposable output");
    expect(await fs.readFile(path.join(checkout, "test-results/valuable.json"), "utf8")).toBe("Valuable evidence");
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
  });

  it("preserves a completed checkout when its durable receipt fails, then retires it after explicit retry", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    const originalOpen = fs.open.bind(fs);
    const failures: ReturnType<typeof vi.spyOn>[] = [];
    const intercept = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]).includes("/forge-workers/workspaces/") && String(args[0]).endsWith(".evidence.tmp"))
        failures.push(vi.spyOn(handle, "sync").mockRejectedValue(new Error("Checkout receipt device sync failed")));
      return handle;
    });
    try { await fixture.service.poll(); }
    finally { intercept.mockRestore(); for (const failure of failures) failure.mockRestore(); }
    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Checkout receipt device sync failed" });
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, ".cloudx/validation/run.log"), "utf8")).toBe("v".repeat(20));
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
    await fixture.restart();
    await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await new ForgeCheckoutEvidence(fixture.dataDir).list())[0]).toMatchObject({ bytes: 20, commitSha: fixture.worker.headSha });
  });

  it("keeps named checkout reports across restart until the renamed evidence archive directory is durable", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const reportPath = ".cloudx/validation/run.log";
    await fixture.nameEvidence(reportPath, 20);
    const namespace = path.join(fixture.dataDir, "forge-checkout-evidence");
    const originalOpen = fs.open.bind(fs);
    const failures: ReturnType<typeof vi.spyOn>[] = [];
    let syncAttempts = 0;
    let deviceAvailable = false;
    const intercept = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === namespace) {
        const sync = handle.sync.bind(handle);
        failures.push(vi.spyOn(handle, "sync").mockImplementation(async () => {
          syncAttempts++;
          if (!deviceAvailable) throw new Error("Checkout archive directory sync failed");
          await sync();
        }));
      }
      return handle;
    });
    try {
      await fixture.service.poll();
      expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed", error: "Checkout archive directory sync failed" });
      const [archiveId] = await fs.readdir(namespace);
      expect(await fs.readFile(path.join(namespace, archiveId!, "manifest.json"), "utf8")).toContain(fixture.worker.id);
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, reportPath), "utf8")).toBe("v".repeat(20));
      const failedAttempts = syncAttempts;
      await fixture.restart();
      await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
      expect((await fixture.store.read())[0]?.status).toBe("cleanup_failed");
      expect(await fs.readFile(path.join(fixture.workspace.worktreePath, reportPath), "utf8")).toBe("v".repeat(20));
      expect(syncAttempts).toBeGreaterThan(failedAttempts);

      deviceAvailable = true;
      await fixture.service.resume(fixture.worker.id, { windowId: "main", paneId: "pane-1" });
      expect(await fixture.store.read()).toEqual([]);
      await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
      await fixture.restart();
      const archive = new ForgeCheckoutEvidence(fixture.dataDir);
      const [manifest] = await archive.list();
      expect(manifest?.archiveId).toBe(archiveId);
      const chunks: Buffer[] = [];
      for await (const chunk of await archive.fileStream(archiveId!, reportPath)) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toBe("v".repeat(20));
    } finally { intercept.mockRestore(); for (const failure of failures) failure.mockRestore(); }
  });

  it("retires a restored checkout containing only verified Playwright last-run metadata", async () => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/.last-run.json"), JSON.stringify({ status: "failed", failedTests: ["test-id"] }));
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    await expect(fs.lstat(fixture.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await new ForgeCheckoutEvidence(fixture.dataDir).list())[0]).toMatchObject({ paths: ["test-results"] });
  });

  it("preserves tracked last-run metadata even when it has the recognized report shape", async () => {
    const fixture = await RetentionFixture.create("issue", true);
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: ["research.txt"] } });
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, "test-results/.last-run.json"), "utf8")).toBe('{"status":"passed","failedTests":[]}');
    expect(await new ForgeCheckoutEvidence(fixture.dataDir).list()).toEqual([]);
    expect(await git(fixture.workspace.worktreePath, ["status", "--porcelain=v1", "--", "test-results/.last-run.json"])).toBe("");
  });

  it("archives unknown report contents while keeping arbitrary unpublished Git refs and outside source protected", async () => {
    const fixture = await RetentionFixture.create();
    await fixture.nameEvidence(".cloudx/validation/run.log", 20);
    await fs.appendFile(path.join(fixture.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(fixture.workspace.worktreePath, "test-results"));
    await fs.writeFile(path.join(fixture.workspace.worktreePath, "test-results/.last-run.json"), '{"source":"Unpublished investigation"}');
    await git(fixture.workspace.worktreePath, ["branch", "unpublished-ref"]);
    await git(fixture.workspace.worktreePath, ["update-ref", "refs/stash", fixture.worker.headSha!]);
    await fixture.service.poll();
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed", retainedWorkspace: { retainedPaths: [".git", "research.txt"], reason: expect.stringContaining("Unpublished Git history") } });
    expect(await git(fixture.workspace.worktreePath, ["rev-parse", "refs/stash"])).toBe(fixture.worker.headSha);
    expect((await new ForgeCheckoutEvidence(fixture.dataDir).list())[0]?.files.map(file => file.path)).toEqual([".cloudx/validation/run.log", "test-results/.last-run.json"]);
  });
  it.each(["issue", "review"] as const)("retires a stale retained %s after runtime discard completed before the workflow save", async kind => {
    const fixture = await RetentionFixture.create(kind);
    await fixture.discardWithoutWorkflowSave();
    expect((await fixture.store.read())[0]).toMatchObject({ retainedWorkspace: fixture.worker.retainedWorkspace });
    expect((await fixture.store.read())[0]!.worktreePath).toBeUndefined();
    await fixture.restart();
    await fixture.service.poll();

    expect(await fixture.store.read()).toEqual([]);
    expect((await fixture.service.dashboard()).workers).toEqual([]);
    expect(await fixture.receipt()).toMatchObject({ cleaned: true });
    expect((await fixture.receipt()).retainedWorkspace).toBeUndefined();
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
    expect(kind === "issue" ? fixture.provider.getIssue : fixture.provider.getChangeRequestStatus).toHaveBeenCalledOnce();
    await fixture.restart();
    await fixture.service.poll();
    expect(await fixture.store.read()).toEqual([]);
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  });

  it.each(["head", "base", "head with a private branch"] as const)("archives an unreachable reviewer snapshot %s without exempting private refs", async snapshot => {
    const fixture = await RetentionFixture.create("review");
    const checkout = fixture.workspace.worktreePath;
    await fs.unlink(path.join(checkout, "research.txt"));
    const previousCommit = await git(checkout, ["commit-tree", `${fixture.worker.headSha}^{tree}`,
      "-p", fixture.worker.headSha!, "-m", "Previous reviewer snapshot"]);
    const ref = snapshot === "base" ? `refs/cloudx/reviews/${fixture.worker.headSha}/${previousCommit}/base`
      : `refs/cloudx/reviews/${previousCommit}/${fixture.worker.headSha}/head`;
    await git(checkout, ["update-ref", ref, previousCommit]);
    const privateBranch = "refs/heads/private-review-snapshot";
    if (snapshot === "head with a private branch") await git(checkout, ["update-ref", privateBranch, previousCommit]);
    const attemptId = await fixture.completeReviewWithReport();
    await fixture.service.poll();
    if (snapshot === "head with a private branch") {
      expect((await fixture.store.read())[0]).toMatchObject({ status: "completed",
        retainedWorkspace: { retainedPaths: [".git"], reason: expect.stringContaining(privateBranch) } });
      expect(await git(checkout, ["rev-parse", privateBranch])).toBe(previousCommit);
    } else {
      expect(await fixture.store.read()).toEqual([]);
      await expect(fs.lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await fixture.restart();
    const archive = new ForgeGitHistory(fixture.dataDir);
    const [manifest] = await archive.list();
    expect(manifest).toMatchObject({ workerId: fixture.worker.id, attemptId, commitSha: fixture.worker.headSha,
      refs: [{ name: ref, commitSha: previousCommit }] });
    const bundlePath = path.join(fixture.root, "review-history.bundle");
    const chunks: Buffer[] = [];
    for await (const chunk of await archive.fileStream(manifest!.archiveId)) chunks.push(chunk);
    await fs.writeFile(bundlePath, Buffer.concat(chunks));
    const restored = path.join(fixture.root, "restored-review.git");
    await git(fixture.root, ["init", "--bare", restored]);
    await git(restored, ["fetch", bundlePath, `${ref}:${ref}`]);
    expect(await git(restored, ["rev-parse", ref])).toBe(previousCommit);
    expect(await git(restored, ["show", "-s", "--format=%s", ref])).toBe("Previous reviewer snapshot");
    expect(await fixture.reports.read(attemptId)).toEqual(fixture.report);
  }, 20_000);

  it.each(["missing", "invalid"] as const)("preserves stale workflow retention when the ownership receipt is %s", async receipt => {
    const fixture = await RetentionFixture.create();
    await fixture.discardWithoutWorkflowSave();
    if (receipt === "missing") await fs.unlink(fixture.manifestPath);
    else await fs.writeFile(fixture.manifestPath, JSON.stringify({ ...await fixture.receipt(), id: randomUUID() }));
    await fixture.restart();
    await fixture.service.poll();

    expect((await fixture.store.read())[0]).toMatchObject({
      status: receipt === "invalid" ? "cleanup_failed" : "completed",
      retainedWorkspace: fixture.worker.retainedWorkspace,
    });
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await new ForgeWorkerHistoryStore(fixture.dataDir).read(fixture.worker.id)).toEqual(fixture.history);
  });

  it("preserves stale workflow retention when a recovered active tab conflicts with the cleaned receipt", async () => {
    const fixture = await RetentionFixture.create();
    await fixture.discardWithoutWorkflowSave();
    const tab: WorkspaceTab = { id: "active-tab", pluginId: "codex-terminal", ownerPluginId: "forge", title: "Active worker",
      cwd: fixture.workspace.worktreePath, status: "running", indicator: { color: "green", label: "Running", updatedAt: new Date().toISOString() },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), pluginMetadata: { "forge-workers": { workerId: fixture.worker.id } } };
    fixture.runtimeDependencies.sessions.listTabs = () => [tab];
    await fixture.restart();
    await fixture.service.poll();

    expect((await fixture.store.read())[0]).toMatchObject({ status: "cleanup_failed",
      error: "Recovered worker tab does not match its workspace ownership.", retainedWorkspace: fixture.worker.retainedWorkspace });
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
  });

  it("clears completed checkout retention while preserving a pending disposable-resource error", async () => {
    const fixture = await RetentionFixture.create();
    await fixture.discardWithoutWorkflowSave();
    fixture.workflowDependencies.cleanupDisposableResources = async () => { throw new Error("Container evidence export is pending."); };
    await fixture.restart();
    await fixture.service.poll();

    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed",
      error: "Disposable resource cleanup pending: Container evidence export is pending." });
    expect((await fixture.store.read())[0]!.retainedWorkspace).toBeUndefined();
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  });

  it.each(["added", "modified"] as const)("preserves %s files introduced between the initial retention scan and removal authorization", async changed => {
    const fixture = await RetentionFixture.create();
    await fs.unlink(path.join(fixture.workspace.worktreePath, "research.txt"));
    const git = fixture.runtimeDependencies.git!;
    const file = changed === "added" ? "recovered-investigation.txt" : "README.md";
    let inserted = false;
    fixture.runtimeDependencies.git = async (...args) => {
      const output = await git(...args);
      if (!inserted && args[1][0] === "for-each-ref" && args[1].some(argument => argument.startsWith("--no-merged="))) {
        await fs.writeFile(path.join(fixture.workspace.worktreePath, file), "Recovered investigation must survive cleanup\n");
        inserted = true;
      }
      return output;
    };
    await fixture.restart();
    await fixture.service.poll();

    expect(inserted).toBe(true);
    expect((await fixture.store.read())[0]).toMatchObject({ status: "completed",
      retainedWorkspace: { worktreePath: fixture.workspace.worktreePath, retainedPaths: [file] } });
    expect(await fs.readFile(path.join(fixture.workspace.worktreePath, file), "utf8")).toBe("Recovered investigation must survive cleanup\n");
    expect((await fixture.receipt()).cleanupRemoval).toBeUndefined();
    expect(await fixture.reports.read(fixture.worker.attemptId!)).toEqual(fixture.report);
    expect(await fixture.service.workerHistory(fixture.worker.id)).toEqual(fixture.history);
  });
});

class RetentionFixture {
  readonly dataDir: string;
  readonly manifestPath: string;
  readonly store: ForgeWorkflowStore;
  readonly reports: ForgeWorkerReports;
  readonly report = { kind: "issue", title: "Completed fixture", body: "Validation evidence survives workspace discard." };
  readonly history = { tabId: "saved-tab", capturedAt: new Date().toISOString(), screen: { data: "Saved validation", cols: 80, rows: 24 } };
  readonly provider = {
    getIssue: vi.fn(async (number: number) => ({ number, state: "closed" })),
    getChangeRequestStatus: vi.fn(async (number: number) => ({ number, state: "merged", merged: true,
      headSha: this.worker.headSha!, headBranch: this.workspace.branch, baseBranch: "main", linkedIssues: [] })),
  };
  readonly workflowDependencies: ForgeWorkflowDependencies;
  service: ForgeWorkflowService;

  private constructor(readonly root: string, readonly runtimeDependencies: ForgeRuntimeDependencies,
    readonly workspace: ForgeWorkspace, readonly worker: ForgeWorker, private readonly contextSessions: SessionStore) {
    this.dataDir = runtimeDependencies.dataDir;
    this.manifestPath = path.join(this.dataDir, "forge-workers", "workspaces", `${worker.id}.json`);
    this.store = new ForgeWorkflowStore(new PluginDataStore(this.dataDir));
    this.reports = new ForgeWorkerReports(this.dataDir);
    this.workflowDependencies = {
      settings: () => ({ repository, baseBranch: "main", workerTemplateId: "worker", reviewTemplateId: "worker",
        workerModel: "gpt-6-astra", workerReasoningEffort: "xhigh", reviewModel: "gpt-6-astra", reviewReasoningEffort: "xhigh", maxRunMinutes: 60 }),
      refreshPublicationCredentials: async () => {}, runtime: new ForgeRuntime(runtimeDependencies), store: this.store, reports: this.reports,
      notify: vi.fn(), provider: () => this.provider as unknown as ReturnType<ForgeWorkflowDependencies["provider"]>,
    };
    this.service = new ForgeWorkflowService(this.workflowDependencies);
  }

  static async create(kind: ForgeWorker["kind"] = "issue", trackedLastRun = false,
    { trackedReportPaths = [], initiallyRetained = true }: { trackedReportPaths?: string[]; initiallyRetained?: boolean } = {}): Promise<RetentionFixture> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-forge-retention-"));
    const source = path.join(root, "source");
    const origin = path.join(root, "origin.git");
    await fs.mkdir(source);
    await git(root, ["init", "--bare", origin]);
    await git(source, ["init", "-b", "main"]);
    await git(source, ["config", "user.name", "Forge Test"]);
    await git(source, ["config", "user.email", "forge-test@example.invalid"]);
    await fs.writeFile(path.join(source, "README.md"), "Initial content\n");
    await git(source, ["add", "README.md"]);
    for (const relative of trackedReportPaths) {
      await fs.mkdir(path.dirname(path.join(source, relative)), { recursive: true });
      await fs.writeFile(path.join(source, relative), "Tracked validation source\n");
      await git(source, ["add", relative]);
    }
    if (trackedLastRun) {
      await fs.mkdir(path.join(source, "test-results"));
      await fs.writeFile(path.join(source, "test-results/.last-run.json"), '{"status":"passed","failedTests":[]}');
      await git(source, ["add", "test-results/.last-run.json"]);
    }
    await git(source, ["commit", "-m", "TEST: initial commit"]);
    await git(source, ["remote", "add", "origin", origin]);
    await git(source, ["push", "origin", "main"]);
    const headSha = await git(source, ["rev-parse", "HEAD"]);
    const contextSessions = new SessionStore(new PluginRegistry(), new PathPolicy([root]), new TabContextService(path.join(root, "context")));
    const runtimeDependencies: ForgeRuntimeDependencies = {
      dataDir: path.join(root, "data"), pathPolicy: new PathPolicy([root]),
      isRepositoryTrusted: () => true,
      gitAccess: async () => ({ cloneUrl: "https://github.com/cloudx/test.git", authorization: "Basic fixture-secret" }),
      git: (cwd, args, _signal, environment) => git(cwd, args.map(argument => argument === "https://github.com/cloudx/test.git" &&
        ["fetch", "push", "ls-remote"].includes(args[0]!) ? origin : argument), environment),
      sessions: { withAppServerContext: contextSessions.withAppServerContext.bind(contextSessions), getTab: vi.fn(), getSession: vi.fn(), getContextDirectory: vi.fn(), listTabs: () => [],
        executePluginAction: vi.fn(), discardPreparedTab: vi.fn(), getActiveTabId: vi.fn() },
      workspaceCommands: { createTab: vi.fn() }, workspace: { state: vi.fn() },
      rulesSkills: { list: vi.fn() },
    };
    const runtime = new ForgeRuntime(runtimeDependencies);
    const id = randomUUID();
    const review = kind === "review";
    const workspace = { id, ...await runtime.prepareWorkspace({ id, expectedRepository: repository, baseBranch: "main", review,
      ...(review ? { headSha, baseSha: headSha } : {}) }) };
    await fs.mkdir(path.join(workspace.worktreePath, ".git/info"), { recursive: true });
    await fs.writeFile(path.join(workspace.worktreePath, "research.txt"), "Useful investigation\n");
    const retainedWorkspace = initiallyRetained ? await runtime.cleanup({ ...workspace, expectedHeadSha: headSha }) : undefined;
    if (initiallyRetained) expect(retainedWorkspace).toMatchObject({ retainedPaths: ["research.txt"] });
    const worker: ForgeWorker = { id, kind, number: review ? 7 : 178, title: "Retained completed workspace", repository,
      repositoryPath: workspace.repositoryPath, baseBranch: "main", templateId: "worker", status: "completed", headSha,
      attemptId: randomUUID(), ...(retainedWorkspace ? { retainedWorkspace } : {}), autoPost: false,
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const fixture = new RetentionFixture(root, runtimeDependencies, workspace, worker, contextSessions);
    fixtures.push(fixture);
    await fixture.store.write([worker]);
    const prepared = await fixture.reports.prepare(worker.attemptId!, { issue: 178 });
    await fs.writeFile(prepared.reportPath, JSON.stringify(fixture.report));
    await new ForgeWorkerHistoryStore(fixture.dataDir).write(worker.id, fixture.history);
    return fixture;
  }

  async discardWithoutWorkflowSave(): Promise<void> {
    await this.workflowDependencies.runtime.discardWorkspace!(this.worker.id, async (directory, markDeleting) => {
      await markDeleting();
      await fs.rm(directory, { recursive: true });
    });
    await expect(fs.lstat(this.workspace.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await this.receipt()).toMatchObject({ cleaned: true });
    expect((await this.receipt()).retainedWorkspace).toBeUndefined();
    expect((await this.receipt()).cleanupDiscardPending).toBeUndefined();
  }

  receipt(): Promise<Record<string, unknown>> {
    return fs.readFile(this.manifestPath, "utf8").then(content => JSON.parse(content));
  }

  async declareDisposition(disposableGeneratedPaths: string[], retainedEvidencePaths: string[] = []): Promise<void> {
    const handoff = { headSha: this.worker.headSha!, status: "ready" as const, retainedPaths: [], retainedEvidencePaths,
      disposableGeneratedPaths, details: "Preserve named evidence. Generated coverage is reproducible and disposable." };
    await this.workflowDependencies.runtime.preparePublication(this.workspace, this.worker.attemptId!, handoff);
    await this.workflowDependencies.runtime.publishBranch(this.workspace);
    this.worker.completion = { attemptId: this.worker.attemptId!, deadlineAt: new Date().toISOString(),
      report: { ...this.report, kind: "issue", discussionReplies: [], resolvedDiscussionIds: [], handoff } };
    await this.store.write([this.worker]);
  }

  async completeReviewWithReport(): Promise<string> {
    const attemptId = this.worker.attemptId!;
    this.worker.completion = { attemptId, deadlineAt: new Date().toISOString() };
    this.worker.attemptId = undefined;
    await this.store.write([this.worker]);
    await fs.appendFile(path.join(this.workspace.worktreePath, ".git/info/exclude"), "\ntest-results/\n");
    await fs.mkdir(path.join(this.workspace.worktreePath, "test-results"));
    await fs.writeFile(path.join(this.workspace.worktreePath, "test-results/reproduction.log"), "Completed reviewer validation\n");
    await this.restart();
    return attemptId;
  }

  async nameEvidence(relative: string, bytes: number): Promise<void> {
    await fs.appendFile(path.join(this.workspace.worktreePath, ".git/info/exclude"), "\n.cloudx/\n");
    await fs.mkdir(path.dirname(path.join(this.workspace.worktreePath, relative)), { recursive: true });
    const file = await fs.open(path.join(this.workspace.worktreePath, relative), "w");
    try {
      const chunk = Buffer.alloc(Math.min(64 * 1024, bytes), "v");
      for (let remaining = bytes; remaining > 0; remaining -= Math.min(remaining, chunk.length)) await file.write(chunk.subarray(0, Math.min(remaining, chunk.length)));
    } finally { await file.close(); }
    const report: ForgeIssueCompletionReport = { ...this.report, kind: "issue", discussionReplies: [], resolvedDiscussionIds: [],
      handoff: { headSha: this.worker.headSha!, status: "ready", retainedPaths: [], retainedEvidencePaths: [relative], details: "Preserve this specific validation report." } };
    this.worker.completion = { attemptId: this.worker.attemptId!, deadlineAt: new Date().toISOString(), report };
    await this.store.write([this.worker]);
    await this.restart();
  }

  async restart(): Promise<void> {
    await this.service.dispose();
    this.workflowDependencies.runtime = new ForgeRuntime(this.runtimeDependencies);
    this.service = new ForgeWorkflowService(this.workflowDependencies);
  }

  async dispose(): Promise<void> {
    await this.service.dispose();
    await this.contextSessions.dispose();
    await fs.rm(this.root, { recursive: true, force: true });
  }
}

function reassignObservedDevice(crossedPath?: string): void {
  const reassigned = <T extends { dev: number | bigint }>(stat: T, extra = false): T => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
    dev: typeof stat.dev === "bigint" ? stat.dev + (extra ? 2n : 1n) : stat.dev + (extra ? 2 : 1),
  });
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args: Parameters<typeof fs.lstat>) =>
    reassigned(await lstat(...args), Boolean(crossedPath && String(args[0]).endsWith(crossedPath))));
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    const stat = handle.stat.bind(handle);
    vi.spyOn(handle, "stat").mockImplementation(async (...options: Parameters<typeof handle.stat>) => reassigned(await stat(...options)));
    return handle;
  });
}

async function git(cwd: string, args: string[], environment?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execute("git", args, { cwd, timeout: 10_000,
    env: { ...process.env, ...environment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  return args.includes("-z") ? stdout : stdout.trim();
}
