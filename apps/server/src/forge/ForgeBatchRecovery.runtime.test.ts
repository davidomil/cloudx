import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PathPolicy } from "../pathPolicy.js";
import { ForgeRuntime, type ForgeRuntimeDependencies, type ForgeWorkspace } from "./ForgeRuntime.js";

const execute = promisify(execFile);
const expectedRepository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "cloudx/test" };
const cloneUrl = "https://github.com/cloudx/test.git";
let root: string;
let origin: string;
let baseSha: string;
let selectedSha: string;
let sourceHeadSha: string;
let runtime: ForgeRuntime;
let dependencies: ForgeRuntimeDependencies;
let source: ForgeWorkspace;
let commands: Array<{ cwd: string; args: string[] }>;
let failTargetFetch: boolean;

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execute("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 10_000 });
  return args.includes("-z") ? stdout : stdout.trim();
}
async function commit(workspace: string, file: string, content: string) {
  await fs.writeFile(path.join(workspace, file), content);
  await git(workspace, "add", "--", file);
  await git(workspace, "commit", "-m", `TEST: change ${file}`);
  return git(workspace, "rev-parse", "HEAD");
}
function manifest(id: string) { return path.join(dependencies.dataDir, "forge-workers", "workspaces", `${id}.json`); }
async function changeManifest(id: string, patch: Record<string, unknown>) {
  const current = JSON.parse(await fs.readFile(manifest(id), "utf8"));
  await fs.writeFile(manifest(id), JSON.stringify({ ...current, ...patch }));
}
async function sourceEvidence() {
  return { head: await git(source.worktreePath, "rev-parse", "HEAD"), branch: await git(source.worktreePath, "symbolic-ref", "HEAD"),
    index: await fs.readFile(path.join(source.worktreePath, ".git", "index")), manifest: await fs.readFile(manifest(source.id), "utf8"),
    readme: await fs.readFile(path.join(source.worktreePath, "README.md"), "utf8"),
    evidence: await fs.readFile(path.join(source.worktreePath, "evidence.log"), "utf8"),
    working: await git(source.worktreePath, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all") };
}
function subsetInput(id = "selected") { return { id, headSha: selectedSha, sourceHeadSha }; }

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-batch-recovery-"));
  origin = path.join(root, "origin.git");
  const repository = path.join(root, "repository");
  await fs.mkdir(repository);
  await git(root, "init", "--bare", origin);
  await git(repository, "init", "-b", "main");
  await git(repository, "config", "user.name", "Forge test");
  await git(repository, "config", "user.email", "forge@example.invalid");
  await fs.writeFile(path.join(repository, "README.md"), "initial\n");
  await fs.writeFile(path.join(repository, "legacy.txt"), "obsolete\n");
  await fs.writeFile(path.join(repository, ".gitignore"), "evidence.log\n");
  await git(repository, "add", ".");
  await git(repository, "commit", "-m", "TEST: initial");
  baseSha = await git(repository, "rev-parse", "HEAD");
  await git(repository, "push", origin, "main");
  commands = [];
  failTargetFetch = false;
  dependencies = {
    dataDir: path.join(root, "data"), pathPolicy: new PathPolicy([root]),
    gitAccess: vi.fn(async () => ({ cloneUrl, authorization: "Basic fixture" })),
    git: async (cwd, args, _signal, environment) => {
      commands.push({ cwd, args });
      if (failTargetFetch && args[0] === "fetch" && cwd.endsWith("/selected")) throw new Error("injected local fetch failure");
      const actualArgs = args.map(arg => arg === cloneUrl && ["fetch", "push", "ls-remote"].includes(args[0]!) ? origin : arg);
      const { stdout } = await execute("git", actualArgs, { cwd, env: { ...process.env, ...environment,
        GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 10_000 });
      return args.includes("-z") ? stdout : stdout.trim();
    },
    sessions: { listTabs: vi.fn(() => []), getTab: vi.fn(), getSession: vi.fn(), getContextDirectory: vi.fn(),
      executePluginAction: vi.fn(), discardPreparedTab: vi.fn(), getActiveTabId: vi.fn() },
    workspaceCommands: { createTab: vi.fn() }, workspace: { state: vi.fn() }, rulesSkills: { list: vi.fn() },
  };
  runtime = new ForgeRuntime(dependencies);
  source = { id: "source", ...await runtime.prepareWorkspace({ id: "source", expectedRepository, baseBranch: "main", review: false }) };
  await git(source.worktreePath, "rm", "legacy.txt");
  selectedSha = await commit(source.worktreePath, "done.txt", "completed\n");
  sourceHeadSha = await commit(source.worktreePath, "pending.ts", "unfinished\n");
  await fs.writeFile(path.join(source.worktreePath, "README.md"), "retained tracked diagnostic\n");
  await fs.writeFile(path.join(source.worktreePath, "notes.txt"), "retained untracked notes\n");
  await fs.writeFile(path.join(source.worktreePath, "evidence.log"), "retained ignored evidence\n");
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("owned batch recovery", () => {
  it("inspects a linear history including deleted paths without changing source files, index or ownership", async () => {
    const before = await sourceEvidence();
    expect(await runtime.inspectBatchRecovery(source, sourceHeadSha)).toEqual({ headSha: sourceHeadSha, baseSha, commits: [
      { sha: selectedSha, parents: [baseSha], paths: ["done.txt", "legacy.txt"] },
      { sha: sourceHeadSha, parents: [selectedSha], paths: ["pending.ts"] },
    ] });
    expect(await sourceEvidence()).toEqual(before);
    await expect(runtime.inspectBatchRecovery(source, selectedSha)).rejects.toThrow("head differs");
    expect(await sourceEvidence()).toEqual(before);
  });

  it.each([
    ["launch", { launchPending: true }], ["Git", { gitPending: true }],
    ["publication", { branchPublication: { headSha: sourceHeadSha, confirmed: false } }],
  ])("rejects unresolved %s ownership before creating a subset", async (_name, patch) => {
    await changeManifest(source.id, patch as Record<string, unknown>);
    const before = await sourceEvidence();
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow();
    expect(await sourceEvidence()).toEqual(before);
    await expect(fs.stat(path.join(dependencies.dataDir, "forge-workers", "checkouts", "selected"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an active tab or interrupted Git command without changing files", async () => {
    const tabs = path.join(dependencies.dataDir, "forge-workers", "tabs");
    await fs.mkdir(tabs, { recursive: true });
    await fs.writeFile(path.join(tabs, "active.json"), JSON.stringify({ tabId: "active", workerId: source.id, closed: false, quiescent: false }));
    await expect(runtime.inspectBatchRecovery(source, sourceHeadSha)).rejects.toThrow("Stop the worker");
    await fs.writeFile(path.join(tabs, "active.json"), JSON.stringify({ tabId: "active", workerId: source.id, closed: true, quiescent: true }));
    await fs.writeFile(path.join(source.worktreePath, ".git", "CHERRY_PICK_HEAD"), selectedSha);
    await expect(runtime.inspectBatchRecovery(source, sourceHeadSha)).rejects.toThrow("Git operation");
  });

  it("creates only the selected prefix locally, preserves retained evidence and resumes the same target after restart", async () => {
    const before = await sourceEvidence();
    const accessCalls = vi.mocked(dependencies.gitAccess).mock.calls.length;
    const commandStart = commands.length;
    const target = await runtime.prepareBatchSubset(source, subsetInput());
    expect(await git(target.worktreePath, "rev-parse", "HEAD")).toBe(selectedSha);
    expect(await git(target.worktreePath, "remote", "get-url", "origin")).toBe(cloneUrl);
    expect(await fs.readFile(path.join(target.worktreePath, "done.txt"), "utf8")).toBe("completed\n");
    await expect(fs.stat(path.join(target.worktreePath, "pending.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(target.worktreePath, ".git", "objects", "info", "alternates"))).rejects.toMatchObject({ code: "ENOENT" });
    const owned = JSON.parse(await fs.readFile(manifest("selected"), "utf8"));
    expect(owned.baseCommit).toBe(baseSha);
    expect(owned.batchSubset).toMatchObject({ sourceId: source.id, sourceHeadSha, headSha: selectedSha, baseSha,
      excludedCommits: [sourceHeadSha], excludedPaths: ["pending.ts"] });
    runtime = new ForgeRuntime(dependencies);
    expect(await runtime.prepareBatchSubset(source, subsetInput())).toEqual(target);
    expect(vi.mocked(dependencies.gitAccess).mock.calls).toHaveLength(accessCalls);
    expect(commands.slice(commandStart).filter(command => command.args[0] === "fetch").every(command => command.args.includes(source.worktreePath))).toBe(true);
    expect(await sourceEvidence()).toEqual(before);
    await runtime.preparePublication({ id: "selected", ...target }, "attempt-1", { headSha: selectedSha, status: "ready", retainedPaths: [], details: "Validated independent prefix" });
  });

  it("copies the full committed head when deferred work has no committed changes", async () => {
    const target = await runtime.prepareBatchSubset(source, { id: "selected", headSha: sourceHeadSha, sourceHeadSha });
    expect(await git(target.worktreePath, "rev-parse", "HEAD")).toBe(sourceHeadSha);
    expect(JSON.parse(await fs.readFile(manifest("selected"), "utf8")).batchSubset.excludedCommits).toEqual([]);
  });

  it("preserves a failed owned target and completes an identical retry", async () => {
    const before = await sourceEvidence();
    failTargetFetch = true;
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow("injected local fetch failure");
    const interrupted = JSON.parse(await fs.readFile(manifest("selected"), "utf8"));
    expect(interrupted).toMatchObject({ prepared: false, gitPending: false, batchSubset: { sourceHeadSha } });
    expect(await fs.stat(interrupted.worktreePath)).toBeDefined();
    await expect(new ForgeRuntime(dependencies).recover("selected")).rejects.toThrow("saved subset checkout preparation is incomplete");
    expect(await fs.stat(interrupted.worktreePath)).toBeDefined();
    expect(await sourceEvidence()).toEqual(before);
    failTargetFetch = false;
    runtime = new ForgeRuntime(dependencies);
    const target = await runtime.prepareBatchSubset(source, subsetInput());
    expect(await git(target.worktreePath, "rev-parse", "HEAD")).toBe(selectedSha);
    expect(await sourceEvidence()).toEqual(before);
  });

  it("preserves working files added to an incomplete target", async () => {
    failTargetFetch = true;
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow();
    const target = JSON.parse(await fs.readFile(manifest("selected"), "utf8"));
    await fs.writeFile(path.join(target.worktreePath, "important.txt"), "keep me");
    failTargetFetch = false;
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow("acquired working files");
    expect(await fs.readFile(path.join(target.worktreePath, "important.txt"), "utf8")).toBe("keep me");
  });

  it("rejects changed Git configuration in an incomplete target", async () => {
    failTargetFetch = true;
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow();
    const target = JSON.parse(await fs.readFile(manifest("selected"), "utf8"));
    await git(target.worktreePath, "config", "core.hooksPath", "/untrusted/hooks");
    failTargetFetch = false;
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow("configuration or origin changed");
    expect(await git(target.worktreePath, "config", "core.hooksPath")).toBe("/untrusted/hooks");
  });

  it("rejects a different selection, another owned target and an unowned existing directory", async () => {
    await runtime.prepareBatchSubset(source, subsetInput());
    await expect(runtime.prepareBatchSubset(source, { id: "selected", sourceHeadSha, headSha: sourceHeadSha })).rejects.toThrow("another recovery selection");
    await runtime.prepareWorkspace({ id: "other", expectedRepository, baseBranch: "main", review: false });
    await expect(runtime.prepareBatchSubset(source, subsetInput("other"))).rejects.toThrow("another recovery selection");
    const unowned = path.join(dependencies.dataDir, "forge-workers", "checkouts", "unowned");
    await fs.mkdir(unowned);
    await fs.writeFile(path.join(unowned, "important.txt"), "keep me");
    await expect(runtime.prepareBatchSubset(source, subsetInput("unowned"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(path.join(unowned, "important.txt"), "utf8")).toBe("keep me");
  });

  it("refuses shared paths and non-prefix commits", async () => {
    await expect(runtime.prepareBatchSubset(source, { id: "selected", sourceHeadSha, headSha: baseSha })).rejects.toThrow("committed prefix");
    sourceHeadSha = await commit(source.worktreePath, "done.txt", "unfinished change to completed implementation\n");
    await expect(runtime.prepareBatchSubset(source, subsetInput())).rejects.toThrow('share "done.txt"');
  });

  it("refuses merge history instead of dropping a dependency", async () => {
    await git(source.worktreePath, "switch", "-c", "side", selectedSha);
    await commit(source.worktreePath, "side.txt", "side\n");
    await git(source.worktreePath, "switch", source.branch);
    await git(source.worktreePath, "merge", "--no-ff", "side", "-m", "TEST: merge");
    sourceHeadSha = await git(source.worktreePath, "rev-parse", "HEAD");
    await expect(runtime.inspectBatchRecovery(source, sourceHeadSha)).rejects.toThrow("linear commit history");
  });

  it("blocks original deferred commits and new changes to excluded paths before publication", async () => {
    const target = { id: "selected", ...await runtime.prepareBatchSubset(source, subsetInput()) };
    await git(target.worktreePath, "fetch", source.worktreePath, sourceHeadSha);
    await git(target.worktreePath, "merge", "--ff-only", sourceHeadSha);
    await expect(runtime.preparePublication(target, "attempt-1", { headSha: sourceHeadSha, status: "ready", retainedPaths: [], details: "Wrong scope" })).rejects.toThrow("deferred batch commits");
    await git(target.worktreePath, "reset", "--hard", selectedSha);
    const newHead = await commit(target.worktreePath, "pending.ts", "different deferred implementation\n");
    await expect(runtime.publishBranch(target, undefined, newHead)).rejects.toThrow('deferred path "pending.ts"');
    expect(commands.filter(command => command.args[0] === "push" && command.cwd === target.worktreePath)).toEqual([]);
  });

  it("keeps excluded path history blocked when a later commit reverts its net change", async () => {
    const target = { id: "selected", ...await runtime.prepareBatchSubset(source, subsetInput()) };
    await commit(target.worktreePath, "pending.ts", "deferred implementation\n");
    await git(target.worktreePath, "rm", "pending.ts");
    await git(target.worktreePath, "commit", "-m", "TEST: revert deferred file");
    const headSha = await git(target.worktreePath, "rev-parse", "HEAD");
    await expect(runtime.preparePublication(target, "attempt-1", { headSha, status: "ready", retainedPaths: [], details: "Net diff hides deferred commit" })).rejects.toThrow('deferred path "pending.ts"');
  });

  it("retains the exact validated scoped fix and permits deferred publication after the latest squash is integrated", async () => {
    const subset = { id: "selected", ...await runtime.prepareBatchSubset(source, subsetInput()) };
    const firstFix = await commit(subset.worktreePath, "done.txt", "completed with first scoped fix\n");
    await commit(source.worktreePath, "pending-extra.ts", "deferred continuation\n");
    await runtime.preparePublication(subset, "attempt-1", { headSha: firstFix, status: "ready", retainedPaths: [], details: "Validated first scoped fix" });
    const before = await sourceEvidence();
    const accessCalls = vi.mocked(dependencies.gitAccess).mock.calls.length;
    await runtime.retainBatchSubsetRevision(source, subset, firstFix);
    expect(await sourceEvidence()).toEqual(before);
    expect(await git(source.worktreePath, "rev-parse", `refs/cloudx/batch-subsets/${subset.id}`)).toBe(firstFix);
    expect(await git(source.worktreePath, "rev-parse", `refs/cloudx/batch-subset-revisions/${subset.id}/${firstFix}`)).toBe(firstFix);
    await new ForgeRuntime(dependencies).retainBatchSubsetRevision(source, subset, firstFix);
    expect(await sourceEvidence()).toEqual(before);
    expect(vi.mocked(dependencies.gitAccess).mock.calls).toHaveLength(accessCalls);

    const latestFix = await commit(subset.worktreePath, "done.txt", "completed with latest scoped fix\n");
    await runtime.preparePublication(subset, "attempt-2", { headSha: latestFix, status: "ready", retainedPaths: [], details: "Validated latest scoped fix" });
    await runtime.retainBatchSubsetRevision(source, subset, latestFix);
    expect(await sourceEvidence()).toEqual(before);
    expect(await git(source.worktreePath, "rev-parse", `refs/cloudx/batch-subsets/${subset.id}`)).toBe(latestFix);
    expect(await git(source.worktreePath, "rev-parse", `refs/cloudx/batch-subset-revisions/${subset.id}/${firstFix}`)).toBe(firstFix);
    expect(await git(source.worktreePath, "rev-parse", `refs/cloudx/batch-subset-revisions/${subset.id}/${latestFix}`)).toBe(latestFix);

    const repository = path.join(root, "repository");
    await git(repository, "fetch", subset.worktreePath, latestFix);
    await git(repository, "merge", "--squash", latestFix);
    await git(repository, "commit", "-m", "TEST: squash validated subset with scoped fixes");
    await git(repository, "push", origin, "main");
    const targetHead = await git(repository, "rev-parse", "HEAD");
    await expect(runtime.verifyBatchRecoveryBase(source, latestFix, "main")).rejects.toThrow("Continue deferred worker to merge or rebase");
    expect(await sourceEvidence()).toEqual(before);
    await git(source.worktreePath, "merge", "--no-ff", latestFix, "-m", "TEST: retain validated subset corrections");
    await git(source.worktreePath, "merge", "--no-ff", targetHead, "-m", "TEST: integrate squashed target before fresh validation");
    expect((await git(source.worktreePath, "diff", "--name-only", `${targetHead}...HEAD`)).split("\n")).toEqual(["pending-extra.ts", "pending.ts"]);
    expect(await fs.readFile(path.join(source.worktreePath, "done.txt"), "utf8")).toBe("completed with latest scoped fix\n");
    expect(await fs.readFile(path.join(source.worktreePath, "pending.ts"), "utf8")).toBe("unfinished\n");
    const independentlyVerified = await sourceEvidence();
    await runtime.verifyBatchRecoveryBase(source, latestFix, "main");
    expect(await sourceEvidence()).toEqual(independentlyVerified);
  });

  it("requires the exact saved subset handoff before retaining a revision", async () => {
    const subset = { id: "selected", ...await runtime.prepareBatchSubset(source, subsetInput()) };
    const before = await sourceEvidence();
    await expect(runtime.retainBatchSubsetRevision(source, subset, selectedSha)).rejects.toThrow("exact saved publication handoff");
    expect(await sourceEvidence()).toEqual(before);
    await runtime.preparePublication(subset, "attempt-1", { headSha: selectedSha, status: "ready", retainedPaths: [], details: "Validated selected subset" });
    const changed = await commit(subset.worktreePath, "done.txt", "unvalidated change\n");
    await expect(runtime.retainBatchSubsetRevision(source, subset, changed)).rejects.toThrow("exact saved publication handoff");
    await expect(runtime.retainBatchSubsetRevision(source, subset, selectedSha)).rejects.toThrow("head differs");
    expect(await sourceEvidence()).toEqual(before);
  });

  it.each(["source", "selected"])("rejects revision capture while the %s worker remains active", async activeId => {
    const subset = { id: "selected", ...await runtime.prepareBatchSubset(source, subsetInput()) };
    await runtime.preparePublication(subset, "attempt-1", { headSha: selectedSha, status: "ready", retainedPaths: [], details: "Validated selected subset" });
    const tabs = path.join(dependencies.dataDir, "forge-workers", "tabs");
    await fs.mkdir(tabs, { recursive: true });
    await fs.writeFile(path.join(tabs, "active.json"), JSON.stringify({ tabId: "active", workerId: activeId, closed: false, quiescent: false }));
    const before = await sourceEvidence();
    await expect(runtime.retainBatchSubsetRevision(source, subset, selectedSha)).rejects.toThrow("Stop the worker process");
    expect(await sourceEvidence()).toEqual(before);
  });

  it("requires the deferred branch comparison base to contain the selected squash before accepting a fresh handoff", async () => {
    const repository = path.join(root, "repository");
    await git(repository, "fetch", source.worktreePath, selectedSha);
    await git(repository, "merge", "--squash", selectedSha);
    await git(repository, "commit", "-m", "TEST: squash selected implementation");
    await commit(repository, "target-only.txt", "unrelated target update\n");
    await git(repository, "push", origin, "main");
    const targetHead = await git(repository, "rev-parse", "HEAD");
    await expect(git(repository, "merge-base", "--is-ancestor", selectedSha, targetHead)).rejects.toMatchObject({ code: 1 });
    const before = await sourceEvidence();
    await expect(runtime.verifyBatchRecoveryBase(source, selectedSha, "main")).rejects.toThrow(`Continue deferred worker to merge or rebase onto ${targetHead}, validate, and submit fresh handoff before publication`);
    expect(await sourceEvidence()).toEqual(before);
    expect((await git(source.worktreePath, "diff", "--name-only", `${targetHead}...HEAD`)).split("\n")).toContain("done.txt");
    await git(source.worktreePath, "merge", "--no-ff", targetHead, "-m", "TEST: establish deferred publication comparison base");
    expect(await git(source.worktreePath, "diff", "--name-only", `${targetHead}...HEAD`)).toBe("pending.ts");
    expect(await fs.readFile(path.join(source.worktreePath, "done.txt"), "utf8")).toBe("completed\n");
    expect(await fs.readFile(path.join(source.worktreePath, "pending.ts"), "utf8")).toBe("unfinished\n");
    const independentlyVerified = await sourceEvidence();
    await runtime.verifyBatchRecoveryBase(source, selectedSha, "main");
    expect(await sourceEvidence()).toEqual(independentlyVerified);
  });

  it.each(["content", "mode", "deletion"])("rejects a squash target with a changed selected %s", async change => {
    const repository = path.join(root, "repository");
    await git(repository, "fetch", source.worktreePath, selectedSha);
    await git(repository, "merge", "--squash", selectedSha);
    await git(repository, "commit", "-m", "TEST: squash selected implementation");
    if (change === "content") await commit(repository, "done.txt", "conflicting implementation\n");
    else if (change === "deletion") await commit(repository, "legacy.txt", "restored deleted file\n");
    else {
      await git(repository, "update-index", "--chmod=+x", "done.txt");
      await git(repository, "commit", "-m", "TEST: change selected file mode");
    }
    await git(repository, "push", origin, "main");
    const before = await sourceEvidence();
    await expect(runtime.verifyBatchRecoveryBase(source, selectedSha, "main")).rejects.toThrow("exact selected file contents, modes and deletions");
    expect(await sourceEvidence()).toEqual(before);
  });

  it("requires the selected commit on the remote target before deferred publication and leaves the source HEAD intact", async () => {
    const before = await sourceEvidence();
    await expect(runtime.verifyBatchRecoveryBase(source, selectedSha, "main")).rejects.toThrow("Merge the selected subset into main");
    await git(source.worktreePath, "push", origin, `${selectedSha}:refs/heads/main`);
    await runtime.verifyBatchRecoveryBase(source, selectedSha, "main");
    expect(await sourceEvidence()).toEqual(before);
  });
});
