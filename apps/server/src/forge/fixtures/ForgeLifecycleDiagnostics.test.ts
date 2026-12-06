import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ForgeWorker } from "@cloudx/shared";
import { ForgeLifecycleDiagnostics } from "./ForgeLifecycleDiagnostics.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "forge-phase-diagnostics-"));
  directories.push(directory);
  const root = path.join(directory, "fixture");
  await fs.mkdir(root);
  const diagnostics = new ForgeLifecycleDiagnostics(path.join(directory, "reports"));
  const cancellation = new AbortController();
  return {
    directory, root, diagnostics, cancellation,
    outcome: (failed = true) => ({ name: "Controlled Forge lifecycle", failed, signal: cancellation.signal }),
    report: async () => JSON.parse(await fs.readFile(diagnostics.file, "utf8")),
    remove: () => fs.rm(root, { recursive: true, force: true }),
  };
}

function worker(overrides: Partial<ForgeWorker> = {}): ForgeWorker {
  return {
    id: randomUUID(), attemptId: randomUUID(), tabId: randomUUID(), kind: "issue", number: 381,
    title: "Preserve the failed fixture phase", repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/cloudx" },
    status: "running", baseBranch: "main", templateId: "fixture", autoPost: false,
    startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), ...overrides,
  };
}

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

it("emits no report after successful work and teardown", async () => {
  const f = await fixture();
  await expect(f.diagnostics.phase("completion.report", async () => "completed")).resolves.toBe("completed");
  await f.diagnostics.teardown(f.outcome(false), { workers: [], terminalCount: 0 }, f.remove);
  await expect(fs.access(f.diagnostics.file)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(f.root)).rejects.toMatchObject({ code: "ENOENT" });
  const lateReview = vi.fn(async () => {});
  await expect(f.diagnostics.phase("review.readiness", lateReview)).rejects.toThrow("fixture is closing");
  expect(lateReview).not.toHaveBeenCalled();
});

it("measures elapsed phases independently of the advanced fixture wall clock", async () => {
  const f = await fixture();
  let wallClock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => wallClock);
  await f.diagnostics.phase("restart.workflow", async () => { wallClock += 365 * 24 * 60 * 60 * 1_000; });
  await f.diagnostics.phase("review.readiness", async () => { wallClock -= 2 * 365 * 24 * 60 * 60 * 1_000; });
  await f.diagnostics.teardown(f.outcome(), { workers: [], terminalCount: 0 }, f.remove);
  const report = await f.report();
  expect(report.phases.map((phase: { name: string }) => phase.name)).toEqual(["restart.workflow", "review.readiness"]);
  for (const phase of report.phases) {
    expect(phase.startedMs).toBeGreaterThanOrEqual(0);
    expect(phase.startedMs).toBeLessThan(60_000);
    expect(phase.durationMs).toBeGreaterThanOrEqual(0);
    expect(phase.durationMs).toBeLessThan(60_000);
  }
  expect(report.phases[1].startedMs).toBeGreaterThanOrEqual(report.phases[0].startedMs);
});

it("captures stalled work and identity before cleanup removes the fixture", async () => {
  const f = await fixture();
  const attempt = worker();
  const stalled = gate();
  const pending = f.diagnostics.phase("completion.report", () => stalled.waiting, { workerId: attempt.id, attemptId: attempt.attemptId });
  try {
    await f.diagnostics.teardown(f.outcome(), { workers: [attempt], terminalCount: 1 }, async () => {
      await fs.access(f.root);
      expect(await f.report()).toMatchObject({
        trust: "untrusted-candidate-output",
        primaryFailure: { kind: "test-failure", activePhases: [{ name: "completion.report", state: "running", workerId: attempt.id, attemptId: attempt.attemptId }] },
        context: { terminalCount: 1, workers: [{ workerId: attempt.id, attemptId: attempt.attemptId, tabId: attempt.tabId }] },
        cleanup: { state: "running" },
      });
      await f.remove();
    });
    await expect(fs.access(f.root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await f.report()).toMatchObject({ cleanup: { state: "passed" }, phases: [{ name: "completion.report", state: "running" }] });
  } finally {
    stalled.release();
    await pending;
  }
});

it("keeps the failed body phase separate from cleanup failure", async () => {
  const f = await fixture();
  const assertion = Object.assign(new Error("Private assertion text"), { name: "AssertionError" });
  await expect(f.diagnostics.phase("review.result", async () => { throw assertion; })).rejects.toBe(assertion);
  const cleanup = Object.assign(new Error("Private shutdown text"), { code: "ENOTEMPTY" });
  await expect(f.diagnostics.teardown(f.outcome(), { workers: [], terminalCount: 0 }, () =>
    f.diagnostics.phase("teardown.sessions", async () => { throw cleanup; }),
  )).rejects.toBe(cleanup);
  expect(await f.report()).toMatchObject({
    primaryFailure: { kind: "test-failure", lastRejectedPhase: { name: "review.result", state: "failed" } },
    cleanup: { state: "failed", failure: { kind: "error", code: "ENOTEMPTY" } },
    cleanupPhases: [{ name: "teardown.sessions", state: "failed" }],
  });
});

it("preserves the specific rejected phase when its enclosing phase rethrows the same error", async () => {
  const f = await fixture();
  const failure = new Error("Workflow shutdown failed.");
  await expect(f.diagnostics.phase("restart", () =>
    f.diagnostics.phase("restart.workflow-stop", async () => { throw failure; }),
  )).rejects.toBe(failure);
  await f.diagnostics.teardown(f.outcome(), { workers: [], terminalCount: 0 }, f.remove);
  expect(await f.report()).toMatchObject({
    primaryFailure: { lastRejectedPhase: { name: "restart.workflow-stop", state: "failed" } },
    phases: [{ name: "restart.workflow-stop", state: "failed" }, { name: "restart", state: "failed" }],
  });
});

it("exports cleanup failure when the body passed", async () => {
  const f = await fixture();
  const cleanup = Object.assign(new Error("Secret assertion details"), { name: "AssertionError" });
  await expect(f.diagnostics.teardown(f.outcome(false), { workers: [], terminalCount: 0 }, async () => { throw cleanup; })).rejects.toBe(cleanup);
  const report = await f.report();
  expect(report).not.toHaveProperty("primaryFailure");
  expect(report.cleanup).toMatchObject({ state: "failed", failure: { kind: "assertion" } });
});

it("saves interrupted cleanup synchronously before the gated operation settles", async () => {
  const f = await fixture();
  const stalled = gate();
  let interruption: unknown;
  const closing = f.diagnostics.teardown(f.outcome(false), { workers: [], terminalCount: 0 }, () =>
    f.diagnostics.phase("teardown.sessions", () => stalled.waiting),
  );
  try {
    f.cancellation.abort(new Error("The real hook deadline expired."));
    const report = JSON.parse(readFileSync(f.diagnostics.file, "utf8"));
    expect(report).not.toHaveProperty("primaryFailure");
    expect(report).toMatchObject({
      cleanup: { state: "interrupted", failure: { kind: "timeout-or-cancellation" } },
      cleanupPhases: [{ name: "teardown.sessions", state: "running" }],
    });
    interruption = report.cleanupInterruption;
    expect(interruption).toMatchObject({ phases: [{ name: "teardown.sessions", state: "running" }] });
  } finally {
    stalled.release();
    await closing;
  }
  const settled = await f.report();
  expect(settled.cleanup).toMatchObject({ state: "interrupted", failure: { kind: "timeout-or-cancellation" } });
  expect(settled.cleanupInterruption).toEqual(interruption);
  expect(settled.cleanupPhases).toMatchObject([{ name: "teardown.sessions", state: "passed" }]);
});

it("fits maximum phase names and identities into the export limit during a large cleanup interruption", async () => {
  const f = await fixture();
  const attempt = worker({ headSha: "a".repeat(64) });
  const name = `teardown.${"a".repeat(55)}`;
  const stalled = gate();
  const pending = Array.from({ length: 100 }, () => f.diagnostics.phase(name, () => stalled.waiting, { workerId: attempt.id, attemptId: attempt.attemptId }));
  try {
    await f.diagnostics.teardown({ ...f.outcome(), name: "\u0001".repeat(256) }, { workers: Array(8).fill(attempt), terminalCount: 100 }, async () => {
      f.cancellation.abort(new Error("Cleanup exceeded its deadline."));
      await f.remove();
    });
    const encoded = await fs.readFile(f.diagnostics.file);
    const report = JSON.parse(encoded.toString());
    expect(encoded.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(report.phases).toHaveLength(80);
    expect(report.primaryFailure.activePhases).toHaveLength(16);
    expect(report.cleanupPhases).toHaveLength(16);
    expect(report.cleanupInterruption.phases).toHaveLength(16);
    expect(report.cleanupInterruption.phases[0]).toMatchObject({ name, workerId: attempt.id, attemptId: attempt.attemptId, state: "running" });
    expect(report.cleanup.state).toBe("interrupted");
    expect(report.omittedPhases).toBe(20);
  } finally {
    stalled.release();
    await Promise.all(pending);
  }
});

it("bounds hostile history, identities, context and errors without exporting private text", async () => {
  const f = await fixture();
  const secret = "PRIVATE_PROMPT_AUTH_AND_CONVERSATION=/credential";
  const hostile = `${secret}${"\u0001".repeat(80_000)}`;
  const attempt = worker({ title: hostile, worktreePath: hostile, headSha: hostile });
  attempt.completion = {
    attemptId: attempt.attemptId!, deadlineAt: hostile, reportError: hostile,
    report: { kind: "issue", title: hostile, body: hostile, discussionReplies: [], resolvedDiscussionIds: [] },
  };
  for (let index = 0; index < 130; index++)
    await f.diagnostics.phase(hostile, async () => {}, { workerId: hostile, attemptId: hostile });
  const stalled = gate();
  const pending = Array.from({ length: 100 }, (_, index) => f.diagnostics.phase(index % 2 ? hostile : "completion.report", () => stalled.waiting,
    index % 2 ? { workerId: hostile, attemptId: hostile } : { workerId: attempt.id, attemptId: attempt.attemptId }));
  const failure = Object.assign(new Error(hostile), { code: hostile, stack: hostile });
  try {
    await expect(f.diagnostics.teardown(f.outcome(), { workers: Array(20).fill(attempt), terminalCount: 100 }, async () => { throw failure; })).rejects.toBe(failure);
    const encoded = await fs.readFile(f.diagnostics.file);
    const report = JSON.parse(encoded.toString());
    expect(encoded.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(encoded.toString()).not.toContain(secret);
    expect(encoded.toString()).not.toContain("\\u0001");
    expect(report.phases.length).toBeLessThanOrEqual(80);
    expect(report.phases).toContainEqual(expect.objectContaining({ name: "omitted" }));
    expect(report.omittedPhases).toBeGreaterThan(0);
    expect(report.context.workers).toHaveLength(8);
    expect(report.context.omittedWorkers).toBe(12);
    expect(report.context.workers[0]).toMatchObject({ workerId: attempt.id, attemptId: attempt.attemptId, completionReportAttached: true });
    expect(report.cleanup.failure).toEqual({ kind: "error" });
  } finally {
    stalled.release();
    await Promise.all(pending);
  }
});

it("still removes the fixture when diagnostic export fails", async () => {
  const f = await fixture();
  const blockedDirectory = path.join(f.directory, "blocked");
  await fs.writeFile(blockedDirectory, "This path is a regular file.");
  const diagnostics = new ForgeLifecycleDiagnostics(blockedDirectory);
  await expect(diagnostics.teardown(f.outcome(), { workers: [], terminalCount: 0 }, f.remove)).rejects.toMatchObject({ code: "EEXIST" });
  await expect(fs.access(f.root)).rejects.toMatchObject({ code: "ENOENT" });
});
