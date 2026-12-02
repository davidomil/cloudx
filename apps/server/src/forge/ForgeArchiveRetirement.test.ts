import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { DisposableResource, ForgeCheckoutEvidenceReceipt, ForgeWorker } from "@cloudx/shared";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { ForgeArchiveRetirement, type ForgeArchiveRetirementLifecycle } from "./ForgeArchiveRetirement.js";
import { retainForgeArchive } from "./ForgeArchiveAccess.js";
import { ForgeCheckoutEvidence } from "./ForgeCheckoutEvidence.js";
import { ForgeContainerEvidence } from "./ForgeContainerEvidence.js";
import { captureForgeRemovalContents } from "./ForgeCheckoutRemoval.js";
import { ForgeDiagnosticSnapshotRecovery } from "./ForgeDiagnosticSnapshotRecovery.js";
import { ForgeDiagnosticSnapshotInventory } from "./ForgeDiagnosticSnapshotInventory.js";
import type { OwnedDiagnosticSnapshot } from "./ForgeDiagnosticSnapshots.js";
import { ForgeDisposableResources } from "./ForgeDisposableResources.js";
import { ForgeWorkerReports } from "./ForgeWorkflowStore.js";
import { ForgeEvidenceFiles } from "./ForgeEvidenceFiles.js";
import { ForgeGitHistory } from "./ForgeGitHistory.js";

const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "fixture/cloudx" };
const commitSha = "a".repeat(40);

describe("Forge archive retirement", () => {
  it("reclaims completed ordinary archives and all owned report attempts, retaining only audit metadata", async () => {
    const fixture = await setup();
    fixture.worker.batch = { issues: [294, 293].map(number => ({ number, title: `Issue ${number}`,
      url: `https://github.com/fixture/cloudx/issues/${number}`, state: "closed" })) };
    await fixture.checkoutEvidence();
    const reports = new ForgeWorkerReports(fixture.root);
    const oldAttempt = randomUUID();
    for (const attemptId of [oldAttempt, fixture.worker.attemptId!]) {
      const report = await reports.prepare(attemptId, { item: { number: 294 } });
      await reports.recordOwner(attemptId, fixture.worker.id);
      await fs.writeFile(report.reportPath, JSON.stringify({ title: "Completed", body: "Validated" }));
    }
    const before = await allocated(path.join(fixture.root, "forge-checkout-evidence")) + await allocated(path.join(fixture.root, "forge-reports"));
    const result = await fixture.retirement.retire(fixture.worker, lifecycle([fixture.worker]), async () => []);
    expect(result.eligible).toBe(true);
    expect(result.reclaimedBytes).toBeGreaterThanOrEqual(16_384);
    expect(await allocated(path.join(fixture.root, "forge-checkout-evidence")) + await allocated(path.join(fixture.root, "forge-reports"))).toBeLessThan(before);
    expect(await reports.read(oldAttempt)).toBeUndefined();
    const audit = await fixture.retirement.audit();
    expect(audit.owners[0]!.batchNumbers).toEqual([294, 293]);
    expect(audit.payloads.every(payload => payload.state === "retired" && !payload.inventory && !payload.identity)).toBe(true);
    expect(audit.payloads).toHaveLength(7);
    expect(audit.payloads.every(payload => payload.workerId === fixture.worker.id && payload.reason)).toBe(true);
    const restart = new ForgeArchiveRetirement(fixture.root);
    expect(await restart.reconcile(lifecycle([]), async () => [])).toEqual(result);
    expect(await new ForgeCheckoutEvidence(fixture.root).list()).toEqual([]);
  });

  it("preserves deliberate evidence and published references after work completion", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence(["validation.log"]);
    const result = await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    expect(result).toMatchObject({ eligible: false, reclaimedBytes: 0, heldPaths: [`forge-checkout-evidence/${receipt.archiveId}`] });
    expect((await new ForgeCheckoutEvidence(fixture.root).read(receipt.archiveId)).files).toHaveLength(1);
    const referenced = await setup();
    const archive = await referenced.checkoutEvidence();
    referenced.worker.completion = { attemptId: referenced.worker.attemptId!, deadlineAt: new Date().toISOString(),
      report: { kind: "issue", title: "Done", body: `/api/forge/checkout-evidence/${archive.archiveId}`, discussionReplies: [], resolvedDiscussionIds: [] } };
    expect((await referenced.retirement.retire(referenced.worker, lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await referenced.retirement.audit()).payloads[0]!.hold).toMatch(/published completion/);
  });

  it.each(["[validation output](validation.log)", "[validation output](<validation.log>)", "`validation.log`"])("preserves published source reference %s before an archive identifier exists", async reference => {
    const fixture = await setup();
    await fixture.checkoutEvidence();
    fixture.worker.completion = { attemptId: fixture.worker.attemptId!, deadlineAt: new Date().toISOString(), report: {
      kind: "issue", title: "Done", body: `See ${reference}.`, discussionReplies: [], resolvedDiscussionIds: [],
    } };
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/published/);
  });

  it("holds active downloads and resumes automatic retirement when the stream closes", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const archive = new ForgeCheckoutEvidence(fixture.root);
    const stream = await archive.fileStream(receipt.archiveId, "validation.log");
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).heldPaths).toEqual([`forge-checkout-evidence/${receipt.archiveId}`]);
    expect((await buffer(stream)).toString()).toBe("passed\n".repeat(2000));
    if (!stream.closed) await once(stream, "close");
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => [])).eligible).toBe(true);
  });

  it.each(["checkout", "Git history", "container", "legacy container"] as const)("retains a %s download while manifest verification is paused", async kind => {
    const fixture = await downloadFixture(kind);
    let entered!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const open = fs.open.bind(fs);
    let waiting = true;
    const pause = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      if (waiting && String(args[0]) === fixture.manifestFile) {
        waiting = false;
        entered();
        await gate;
      }
      return open(...args);
    });
    let stream: Readable | undefined;
    const request = fixture.download().then(value => { stream = value; return { stream: value, error: undefined }; }, error => ({ stream: undefined, error }));
    onTestFinished(async () => { resume(); pause.mockRestore(); await request; stream?.destroy(); });
    await paused;
    let retirement;
    try { retirement = await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => fixture.resources); }
    finally { resume(); pause.mockRestore(); }
    const outcome = await request;
    expect(retirement.eligible).toBe(false);
    expect(retirement.heldPaths).toEqual([fixture.archivePath]);
    expect(outcome.error).toBeUndefined();
    expect((await buffer(outcome.stream!)).toString()).toBe(fixture.contents);
    if (!outcome.stream!.closed) await once(outcome.stream!, "close");
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => fixture.resources)).eligible).toBe(true);
    await expect(fs.lstat(path.join(fixture.root, fixture.archivePath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["checkout", "Git history", "container", "legacy container"] as const)("releases %s download retention when verification fails", async kind => {
    const fixture = await downloadFixture(kind);
    const open = fs.open.bind(fs);
    const failure = vi.spyOn(fs, "open").mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]) === fixture.manifestFile) throw new Error("Manifest verification unavailable");
      return open(...args);
    });
    try { await expect(fixture.download()).rejects.toThrow("Manifest verification unavailable"); }
    finally { failure.mockRestore(); }
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => fixture.resources)).eligible).toBe(true);
  });

  it("holds active reviewers and shared consumers until each has terminal authority", async () => {
    const fixture = await setup();
    const consumer = { ...fixture.worker, id: randomUUID(), attemptId: randomUUID(), status: "running" as const, tabId: randomUUID() };
    const resource = await fixture.containerEvidence(consumer);
    const result = await fixture.retirement.retire(fixture.worker, lifecycle([consumer]), async () => [resource]);
    expect(result.eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/active|recoverable/);
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => [resource])).eligible).toBe(false);
    const ended = { ...consumer, status: "completed" as const, tabId: undefined };
    expect((await fixture.retirement.retire(ended, lifecycle([]), async () => [resource])).eligible).toBe(true);
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => [resource])).eligible).toBe(true);
    await expect(fs.stat(path.join(fixture.root, "forge-evidence", resource.id))).rejects.toMatchObject({ code: "ENOENT" });
    const file = new JsonStateFile(fixture.root, "forge-disposable-resources.json", "Fixture resources");
    await file.write({ resources: [resource], terminalWorkers: [resource.owner] });
    const resources = new ForgeDisposableResources(fixture.root, async () => []);
    expect((await resources.records())[0]!.evidence).toMatchObject({ state: "retired", files: undefined });
    await resources.compactRetiredArchives();
    const compacted = (await file.read<{ resources: DisposableResource[] }>())!.resources[0]!.evidence!;
    expect(compacted.state).toBe("retired");
    expect(compacted.files).toBeUndefined();
    expect((await resources.records())[0]!.evidence?.state).toBe("retired");
  });

  it("preserves references in other current workers", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const reviewer = { ...fixture.worker, id: randomUUID(), status: "running" as const,
      error: `Review forge-checkout-evidence/${receipt.archiveId}` };
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([reviewer]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => [])).eligible).toBe(true);
  });

  it.each(["reference", "consumer", "consumer attempt", "owner binding"] as const)("preserves an archive when its %s changes during removal hashing", async change => {
    const fixture = await setup();
    const resources = change === "reference" ? [] : [await fixture.containerEvidence(fixture.worker)];
    const archivePath = resources[0] ? `forge-evidence/${resources[0].id}`
      : `forge-checkout-evidence/${(await fixture.checkoutEvidence()).archiveId}`;
    const target = path.join(fixture.root, archivePath);
    const release = retainForgeArchive(target);
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => structuredClone(resources));
    release();
    const files = (await fs.readdir(target)).sort();
    const workers: ForgeWorker[] = [];
    const scope = lifecycle(workers);
    const reserved = vi.spyOn(scope, "withWorkers");
    const firstFile = await firstArchiveFile(target);
    const contents = await fs.readFile(firstFile);
    const hashing = pauseArchiveHash(path.basename(firstFile));
    const retirement = fixture.retirement.reconcile(scope, async () => structuredClone(resources));
    onTestFinished(async () => { hashing.resume(); hashing.restore(); await retirement; });
    await hashing.started;
    const consumer = { ...fixture.worker, id: randomUUID(), attemptId: randomUUID(), status: "running" as const, tabId: randomUUID() };
    if (change === "reference") workers.push({ ...consumer, error: `Review ${archivePath}` });
    else if (change === "consumer") resources[0]!.consumers.push({ workerId: consumer.id, attemptId: consumer.attemptId });
    else if (change === "consumer attempt") resources[0]!.consumers[0]!.attemptId = randomUUID();
    else resources[0]!.owner.attemptId = randomUUID();
    hashing.resume();
    const result = await retirement;
    hashing.restore();
    expect(result).toMatchObject({ eligible: false, reclaimedBytes: 0, heldPaths: [archivePath] });
    expect(reserved.mock.calls.map(([ids]) => ids)).toEqual([[fixture.worker.id]]);
    expect((await fs.readdir(target)).sort()).toEqual(files);
    expect(await fs.readFile(firstFile)).toEqual(contents);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/references|consumers changed|consumer attempt|binding changed/);
  });

  it("preserves a file replaced while the final resource read waits", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const target = path.join(fixture.root, "forge-checkout-evidence", receipt.archiveId);
    const release = retainForgeArchive(target);
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    release();
    const firstFile = await firstArchiveFile(target);
    const hashing = pauseArchiveHash(path.basename(firstFile));
    let enter!: () => void;
    let resume!: () => void;
    const reading = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let pauseResources = false;
    const retirement = fixture.retirement.reconcile(lifecycle([]), async () => {
      if (pauseResources) { pauseResources = false; enter(); await gate; }
      return [];
    });
    onTestFinished(async () => { hashing.resume(); resume(); hashing.restore(); await retirement; });
    await hashing.started;
    pauseResources = true;
    hashing.resume();
    await reading;
    await fs.rename(firstFile, path.join(fixture.root, "original-archive-file"));
    await fs.writeFile(firstFile, "New evidence must survive.");
    resume();
    expect((await retirement).eligible).toBe(false);
    hashing.restore();
    expect(await fs.readFile(firstFile, "utf8")).toBe("New evidence must survive.");
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/identity changed/);
  });

  it("keeps published references through interrupted owner discovery", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    fixture.worker.completion = { attemptId: fixture.worker.attemptId!, deadlineAt: new Date().toISOString(), report: {
      kind: "issue", title: "Done", body: `/api/forge/checkout-evidence/${receipt.archiveId}`, discussionReplies: [], resolvedDiscussionIds: [],
    } };
    const tab = new JsonStateFile(fixture.root, `forge-workers/tabs/${randomUUID()}.json`, "Fixture terminal");
    await tab.write({ workerId: fixture.worker.id, attemptId: fixture.worker.attemptId, closed: false, quiescent: false });
    await expect(fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).rejects.toThrow(/terminal still needs/);
    await tab.write({ workerId: fixture.worker.id, attemptId: fixture.worker.attemptId, closed: true, quiescent: true });
    expect((await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/published/);
  });

  it.each(["earlier report", "task context", "draft", "review history"])("preserves archive references from %s before removing report payloads", async source => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const body = `/api/forge/checkout-evidence/${receipt.archiveId}`;
    const attemptId = randomUUID();
    if (source === "earlier report" || source === "task context") {
      const reports = new ForgeWorkerReports(fixture.root);
      const prepared = await reports.prepare(attemptId, source === "task context" ? { item: { body } } : {});
      await reports.recordOwner(attemptId, fixture.worker.id);
      if (source === "earlier report") await fs.writeFile(prepared.reportPath, JSON.stringify({ kind: "issue", title: "Earlier attempt", body }));
    } else {
      const draft = { id: attemptId, startedAt: new Date().toISOString(), headSha: commitSha,
        event: "comment" as const, body, comments: [], status: "post_failed" as const };
      if (source === "draft") fixture.worker.draft = draft;
      else fixture.worker.reviewHistory = [draft];
    }
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads.find(payload => payload.path === `forge-checkout-evidence/${receipt.archiveId}`)?.retained).toBe(true);
    expect((await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await new ForgeCheckoutEvidence(fixture.root).read(receipt.archiveId)).files).toHaveLength(1);
  });

  it("preserves cross-worker published references after both worker cards disappear", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const release = retainForgeArchive(path.join(fixture.root, "forge-checkout-evidence", receipt.archiveId));
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    release();
    const publisher: ForgeWorker = { ...fixture.worker, id: randomUUID(), attemptId: randomUUID(), completion: {
      attemptId: randomUUID(), deadlineAt: new Date().toISOString(), report: { kind: "issue", title: "Reference", body: `/api/forge/checkout-evidence/${receipt.archiveId}`,
        discussionReplies: [], resolvedDiscussionIds: [] },
    } };
    await fixture.retirement.retire(publisher, lifecycle([]), async () => []);
    expect((await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await new ForgeCheckoutEvidence(fixture.root).read(receipt.archiveId)).files).toHaveLength(1);
  });

  it("preserves unknown legacy archives and reports without guessing ownership", async () => {
    const fixture = await setup();
    const unknownId = randomUUID();
    const unknown = path.join(fixture.root, "forge-checkout-evidence", unknownId);
    await fs.mkdir(unknown, { recursive: true });
    await fs.writeFile(path.join(unknown, "manifest.json"), "{}");
    await fs.mkdir(path.join(fixture.root, "forge-reports"));
    const report = path.join(fixture.root, "forge-reports", `${randomUUID()}.context.json`);
    await fs.writeFile(report, JSON.stringify({ item: { number: fixture.worker.number } }));
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    await fixture.retirement.reconcile(lifecycle([]), async () => []);
    expect(await fs.readFile(path.join(unknown, "manifest.json"), "utf8")).toBe("{}");
    expect(await fs.stat(report)).toBeTruthy();
  });

  it.each(["checkout", "Git history"])("holds a misbound %s receipt and preserves both workers' payloads", async kind => {
    const fixture = await setup();
    const otherSource = path.join(fixture.root, "other-source");
    await fs.mkdir(otherSource);
    const otherWorker: ForgeWorker = { ...fixture.worker, id: randomUUID(), attemptId: randomUUID(), status: "running", worktreePath: otherSource };
    const namespace = kind === "checkout" ? "forge-checkout-evidence" : "forge-git-history";
    const archives = [];
    for (const worker of [fixture.worker, otherWorker]) {
      const worktree = worker === fixture.worker ? fixture.workspace.worktree : await readDirectoryIdentity(otherSource);
      const archiveId = randomUUID();
      const writer = await new ForgeEvidenceFiles(fixture.root).begin(namespace, archiveId);
      const file = kind === "checkout" ? "validation.log" : "history.bundle";
      await writer.add(file, [Buffer.from(`Evidence owned by ${worker.id}`)]);
      const selection = kind === "checkout" ? { paths: [file] } : { refs: [{ name: `refs/cloudx/before-rebase/${commitSha}`, commitSha }] };
      const manifest = { archiveId, workerId: worker.id, attemptId: worker.attemptId!, commitSha,
        checkoutIdentity: { dev: worktree.dev, ino: worktree.ino }, ...selection,
        exportedAt: new Date().toISOString(), files: writer.files, bytes: writer.bytes };
      const receipt = { archiveId, attemptId: worker.attemptId!, commitSha, ...selection,
        manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"), publication: "complete" };
      const owned = { ...fixture.workspace, id: worker.id, worktree,
        ...(kind === "checkout" ? { checkoutEvidence: receipt } : { gitHistory: receipt }) };
      const ownership = new JsonStateFile(fixture.root, `forge-workers/workspaces/${worker.id}.json`, "Fixture ownership");
      await writer.commit(manifest, () => ownership.write(owned));
      await writer.abort();
      archives.push({ manifest, receipt, owned, ownership });
    }
    const [completed, active] = archives;
    await completed!.ownership.write({ ...completed!.owned,
      ...(kind === "checkout" ? { checkoutEvidence: active!.receipt } : { gitHistory: active!.receipt }) });
    const read = (archiveId: string) => kind === "checkout" ? new ForgeCheckoutEvidence(fixture.root).read(archiveId) : new ForgeGitHistory(fixture.root).read(archiveId);
    expect((await read(active!.receipt.archiveId)).workerId).toBe(otherWorker.id);
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([otherWorker]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/candidate owner/);
    for (const archive of archives) {
      const location = path.join(fixture.root, namespace, archive.receipt.archiveId);
      expect(JSON.parse(await fs.readFile(path.join(location, "manifest.json"), "utf8"))).toEqual(archive.manifest);
      expect((await buffer(await new ForgeEvidenceFiles(fixture.root).fileStream(namespace, archive.receipt.archiveId, archive.manifest.files[0]!.path))).toString())
        .toBe(`Evidence owned by ${archive.manifest.workerId}`);
    }
    expect((await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([otherWorker]), async () => [])).eligible).toBe(false);
    expect((await read(active!.receipt.archiveId)).workerId).toBe(otherWorker.id);
  });

  it("resumes an interrupted unlink inventory after restart without retaining another payload copy", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const location = path.join(fixture.root, "forge-checkout-evidence", receipt.archiveId);
    const release = retainForgeArchive(location);
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    release();
    const journal = await fixture.retirement.audit();
    journal.payloads[0]!.state = "retiring";
    await new JsonStateFile(fixture.root, "forge-archive-retirement.json", "Interrupted fixture").write(journal);
    const blob = (await fs.readdir(location)).find(name => name !== "manifest.json")!;
    await fs.unlink(path.join(location, blob));
    const result = await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([]), async () => []);
    expect(result.eligible).toBe(true);
    expect(await fs.readdir(path.dirname(location))).toEqual([]);
  });

  it.each(["file", "symlink", "unknown"])("preserves a %s replacement after the deletion inventory was recorded", async mode => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const location = path.join(fixture.root, "forge-checkout-evidence", receipt.archiveId);
    const release = retainForgeArchive(location);
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    release();
    const blob = (await fs.readdir(location)).find(name => name !== "manifest.json")!;
    const outside = path.join(fixture.root, "user-artifact");
    await fs.writeFile(outside, "user content");
    if (mode === "unknown") await fs.writeFile(path.join(location, "new-file"), "user content");
    else {
      await fs.unlink(path.join(location, blob));
      if (mode === "symlink") await fs.symlink(outside, path.join(location, blob));
      else await fs.writeFile(path.join(location, blob), "replacement");
    }
    expect((await new ForgeArchiveRetirement(fixture.root).reconcile(lifecycle([]), async () => [])).eligible).toBe(false);
    expect(await fs.readFile(outside, "utf8")).toBe("user content");
    expect(await fs.stat(location)).toBeTruthy();
  });

  it("never follows a substituted archive parent", async () => {
    const fixture = await setup();
    const receipt = await fixture.checkoutEvidence();
    const parent = path.join(fixture.root, "forge-checkout-evidence");
    const location = path.join(parent, receipt.archiveId);
    const release = retainForgeArchive(location);
    await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
    release();
    const original = path.join(fixture.root, "original-archives");
    await fs.rename(parent, original);
    await fs.symlink(original, parent);
    expect((await fixture.retirement.reconcile(lifecycle([]), async () => [])).eligible).toBe(false);
    expect(await fs.stat(path.join(original, receipt.archiveId, "manifest.json"))).toBeTruthy();
  });

  it("retires routine recovery copies and preserves explicitly recovered diagnostics", async () => {
    for (const retained of [false, true]) {
      const fixture = await setup();
      const snapshot = await fixture.recoveryEvidence(retained);
      const result = await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => []);
      expect(result.eligible).toBe(!retained);
      expect((await new ForgeDiagnosticSnapshotInventory(fixture.root).list()).snapshots).toHaveLength(retained ? 1 : 0);
      if (retained) await new ForgeDiagnosticSnapshotRecovery(fixture.root).verify(snapshot);
      else await expect(fs.stat(snapshot.recovery!.archivePath)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("rejects unconfirmed completion and preserves unresolved workspace recovery", async () => {
    const fixture = await setup();
    await expect(fixture.retirement.retire({ ...fixture.worker, status: "awaiting_merge" }, lifecycle([]), async () => [])).rejects.toThrow(/authoritative/);
    await fixture.checkoutEvidence();
    fixture.workspace.cleaned = false;
    await fixture.saveWorkspace();
    await expect(fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).rejects.toThrow(/recoverable/);
  });

  it("holds legacy recovery copies whose deliberate-retention history is unknown", async () => {
    const fixture = await setup();
    const snapshot = await fixture.recoveryEvidence(false);
    delete snapshot.recovery!.lifecycle;
    await fixture.saveWorkspace();
    expect((await fixture.retirement.retire(fixture.worker, lifecycle([]), async () => [])).eligible).toBe(false);
    expect((await fixture.retirement.audit()).payloads[0]!.hold).toMatch(/Legacy recovery ownership/);
    expect(await fs.stat(snapshot.recovery!.archivePath)).toBeTruthy();
  });
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-retirement-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const worker: ForgeWorker = { id: randomUUID(), attemptId: randomUUID(), kind: "issue", number: 294, title: "Retire archives", repository,
    status: "completed", baseBranch: "main", templateId: "fixture", headSha: commitSha, autoPost: false, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const checkout = path.join(root, "source");
  await fs.mkdir(checkout);
  const worktree = await readDirectoryIdentity(checkout);
  const workspace = { id: worker.id, worktree, cleaned: true, gitPending: false, launchPending: false,
    evidenceRetirement: { attemptId: worker.attemptId!, commitSha, paths: [] as string[] },
    checkoutEvidence: undefined as ForgeCheckoutEvidenceReceipt | undefined, diagnosticSnapshots: [] as OwnedDiagnosticSnapshot[] };
  const saveWorkspace = () => new JsonStateFile(root, `forge-workers/workspaces/${worker.id}.json`, "Fixture ownership").write(workspace);
  return { root, worker, workspace, saveWorkspace, retirement: new ForgeArchiveRetirement(root),
    async checkoutEvidence(retained: string[] = []) {
      await fs.writeFile(path.join(checkout, "validation.log"), "passed\n".repeat(2000));
      const receipt = { archiveId: randomUUID(), attemptId: worker.attemptId!, commitSha, paths: ["validation.log"] };
      workspace.checkoutEvidence = receipt;
      workspace.evidenceRetirement.paths = retained;
      await saveWorkspace();
      await new ForgeCheckoutEvidence(root).export(worker.id, worktree, receipt, async intent => { workspace.checkoutEvidence = intent; await saveWorkspace(); });
      return workspace.checkoutEvidence!;
    },
    async containerEvidence(consumer: ForgeWorker) {
      const resource: DisposableResource = { id: randomUUID(), kind: "container", engineId: "engine", containerId: "b".repeat(64), created: new Date().toISOString(),
        name: "validation", owner: { workerId: worker.id, attemptId: worker.attemptId! },
        consumers: [{ workerId: worker.id, attemptId: worker.attemptId! }, { workerId: consumer.id, attemptId: consumer.attemptId! }],
        state: "deleted", reason: "Completed", reclaimedBytes: 1, updatedAt: new Date().toISOString(),
        evidence: { state: "pending", paths: ["/work/validation.log"], commitSha, commitSource: "declared" } };
      resource.evidence = await new ForgeContainerEvidence(root).export(resource, async write => {
        await write("work/validation.log", Readable.from([Buffer.from("passed")]), 6);
      }, async receipt => { resource.evidence = receipt; });
      return resource;
    },
    async recoveryEvidence(retained: boolean) {
      const relative = `.cloudx/forge-snapshots/${randomUUID()}/source`;
      const source = path.join(checkout, relative);
      await fs.mkdir(source, { recursive: true });
      await fs.writeFile(path.join(source, "diagnostic.log"), "verified diagnostic\n");
      const snapshot: OwnedDiagnosticSnapshot = { workerId: worker.id, attemptId: worker.attemptId!, path: relative,
        kind: "repository", retentionPolicy: "recover", state: "ready", identity: await readDirectoryIdentity(source),
        parentIdentity: await readDirectoryIdentity(path.dirname(source)), origin: { checkout: worktree,
          gitDirectory: { ...worktree, path: path.join(checkout, ".git") }, commitSha, url: "https://github.com/fixture/cloudx" },
        removalContents: await captureForgeRemovalContents(await readDirectoryIdentity(source)),
        ...(retained ? { recoveryRetention: { reason: "Explicitly recovered diagnostic", heldAt: new Date().toISOString() } } : {}) };
      workspace.diagnosticSnapshots.push(snapshot);
      await saveWorkspace();
      await new ForgeDiagnosticSnapshotRecovery(root).preserve(snapshot, snapshot.identity, saveWorkspace);
      snapshot.state = "removed";
      await saveWorkspace();
      return snapshot;
    },
  };
}
async function allocated(target: string): Promise<number> {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory()) return stat.blocks * 512;
  return stat.blocks * 512 + (await Promise.all((await fs.readdir(target)).map(name => allocated(path.join(target, name))))).reduce((a, b) => a + b, 0);
}

async function downloadFixture(kind: "checkout" | "Git history" | "container" | "legacy container") {
  const fixture = await setup();
  const resources: DisposableResource[] = [];
  if (kind === "checkout") {
    const receipt = await fixture.checkoutEvidence();
    const archivePath = `forge-checkout-evidence/${receipt.archiveId}`;
    return { ...fixture, resources, archivePath, manifestFile: path.join(fixture.root, archivePath, "manifest.json"),
      contents: "passed\n".repeat(2000), download: () => new ForgeCheckoutEvidence(fixture.root).fileStream(receipt.archiveId, "validation.log") };
  }
  if (kind === "Git history") {
    const archiveId = randomUUID();
    const writer = await new ForgeEvidenceFiles(fixture.root).begin("forge-git-history", archiveId);
    const contents = "Generated history fixture\n";
    await writer.add("history.bundle", [Buffer.from(contents)]);
    const refs = [{ name: `refs/cloudx/before-rebase/${commitSha}`, commitSha }];
    const manifest = { archiveId, workerId: fixture.worker.id, attemptId: fixture.worker.attemptId!, commitSha,
      checkoutIdentity: { dev: fixture.workspace.worktree.dev, ino: fixture.workspace.worktree.ino }, refs,
      exportedAt: new Date().toISOString(), files: writer.files, bytes: writer.bytes };
    const receipt = { archiveId, attemptId: fixture.worker.attemptId!, commitSha, refs, publication: "complete",
      manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex") };
    await writer.commit(manifest, () => new JsonStateFile(fixture.root, `forge-workers/workspaces/${fixture.worker.id}.json`, "Fixture ownership")
      .write({ ...fixture.workspace, gitHistory: receipt }));
    await writer.abort();
    const archivePath = `forge-git-history/${archiveId}`;
    return { ...fixture, resources, archivePath, contents, manifestFile: path.join(fixture.root, archivePath, "manifest.json"),
      download: () => new ForgeGitHistory(fixture.root).fileStream(archiveId) };
  }
  const resource = await fixture.containerEvidence(fixture.worker);
  resources.push(resource);
  const contents = "passed";
  let archivePath = `forge-evidence/${resource.id}`;
  let manifestFile = path.join(fixture.root, archivePath, "manifest.json");
  if (kind === "legacy container") {
    const { manifest } = await new ForgeContainerEvidence(fixture.root).read(resource);
    archivePath = `forge-evidence/${resource.id}.json`;
    manifestFile = path.join(fixture.root, archivePath);
    await fs.writeFile(manifestFile, JSON.stringify({ manifest, contents: { "work/validation.log": Buffer.from(contents).toString("base64") } }));
    resource.evidence!.archivePath = archivePath;
  }
  return { ...fixture, resources, archivePath, contents, manifestFile,
    download: () => new ForgeContainerEvidence(fixture.root).fileStream(resource, "work/validation.log") };
}

function lifecycle(workers: ForgeWorker[] = []): ForgeArchiveRetirementLifecycle {
  return { workers: () => structuredClone(workers), withWorkers: async (_ids, operation) => operation() };
}

function pauseArchiveHash(filename: string) {
  let enter!: () => void;
  let resume!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const open = fs.open.bind(fs);
  let reads = 0;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const file = await open(...args);
    if (String(args[0]).endsWith(`/${filename}`) && ++reads === 2) {
      const createReadStream = file.createReadStream.bind(file);
      vi.spyOn(file, "createReadStream").mockImplementation(options => {
        const stream = createReadStream(options);
        const iterator = stream[Symbol.asyncIterator]();
        const next = iterator.next.bind(iterator);
        iterator.next = async (...args) => { enter(); await gate; return next(...args); };
        vi.spyOn(stream, Symbol.asyncIterator).mockReturnValue(iterator);
        return stream;
      });
    }
    return file;
  });
  return { started, resume, restore: () => spy.mockRestore() };
}

async function firstArchiveFile(directory: string): Promise<string> {
  const first = (await fs.readdir(directory)).sort()[0]!;
  const location = path.join(directory, first);
  return (await fs.lstat(location)).isDirectory() ? firstArchiveFile(location) : location;
}
