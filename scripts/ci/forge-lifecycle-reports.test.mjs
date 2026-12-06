import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { fixtureReports, reportBytes } from "../../containers/ci/reports.mjs";
import { completeVerificationEvidence } from "../../containers/ci/run.mjs";

const execute = promisify(execFile);
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

it
  .skipIf(process.platform !== "linux")
  .each([
    "launch",
    "completion",
    "body-and-cleanup",
    "cleanup-timeout",
    "pass",
  ])(
  "exports bounded real Forge fixture evidence for %s",
  async (scenario) => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-forge-reports-"),
    );
    directories.push(root);
    const reports = path.join(root, "test-results/fixtures");
    await fs.mkdir(reports, { recursive: true });
    let exitCode = 0;
    let output;
    try {
      output = await execute(
        process.execPath,
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "apps/server/src/forge/ForgeLifecycle.integration.test.ts",
          "--testNamePattern=^Forge lifecycle diagnostic probe$",
          "--maxWorkers=1",
        ],
        {
          env: {
            ...process.env,
            CLOUDX_FORGE_LIFECYCLE_PROBE: scenario,
            CLOUDX_FORGE_LIFECYCLE_REPORTS: reports,
          },
          timeout: 25_000,
          maxBuffer: 128 * 1024,
        },
      );
    } catch (error) {
      exitCode = error.code;
      output = error;
    }
    expect(exitCode, `${output.stdout}\n${output.stderr}`.slice(-10_000)).toBe(
      scenario === "pass" ? 0 : 1,
    );
    const probe = JSON.parse(
      await fs.readFile(path.join(root, "test-results/probe.json"), "utf8"),
    );
    if (scenario === "cleanup-timeout") {
      // The runner can stop its hook before asynchronous cleanup finishes.
      // This probe launched no terminal; its parent owns the remaining temp data.
      expect(path.dirname(probe.root)).toBe(os.tmpdir());
      expect(path.basename(probe.root)).toMatch(/^cloudx-forge-lifecycle-/);
      directories.push(probe.root);
    } else {
      await expect(fs.access(probe.root)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    const collected = await fixtureReports(root);
    if (scenario === "pass") {
      expect(collected).toEqual([]);
      expect(probe.beforeRemoval).toBeUndefined();
      return;
    }
    expect(collected).toHaveLength(1);
    const bytes = reportBytes(collected[0]);
    expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
    const report = JSON.parse(bytes);
    expect(report).toMatchObject({
      kind: "forge-lifecycle-failure",
      trust: "untrusted-candidate-output",
    });
    expect(bytes.toString()).not.toMatch(
      /private body|private cleanup|auth_token|fixture-.*-secret|fixture-only-not-a-real-key|previousMessages|codex-home/,
    );
    if (scenario === "cleanup-timeout") {
      expect(report.primaryFailure).toBeUndefined();
      expect(report.cleanup.failure.kind).toBe("timeout-or-cancellation");
      expect(report.cleanupInterruption.phases).toContainEqual(
        expect.objectContaining({
          name: "teardown.workflow",
          state: "running",
        }),
      );
    } else {
      expect(probe.beforeRemoval.cleanup.state).toBe("running");
      expect(report.primaryFailure.kind).toBe(
        scenario === "body-and-cleanup"
          ? "test-failure"
          : "timeout-or-cancellation",
      );
      expect(report.cleanup.state).toBe(
        scenario === "body-and-cleanup" ? "failed" : "passed",
      );
      if (scenario === "body-and-cleanup")
        expect(report.cleanup.failure.kind).toBe("error");
      else {
        const phase = report.primaryFailure.activePhases.find(
          (phase) =>
            phase.name ===
            (scenario === "launch"
              ? "launch.readiness"
              : "completion.native-turn"),
        );
        expect(phase).toMatchObject({
          state: "running",
          workerId: expect.any(String),
          attemptId: expect.any(String),
        });
        expect(phase.durationMs).toBeGreaterThan(0);
        expect(phase.durationMs).toBeLessThan(8_000);
        expect(report.context.workers).toContainEqual(
          expect.objectContaining({
            workerId: phase.workerId,
            attemptId: phase.attemptId,
          }),
        );
      }
    }
    const evidence = await completeVerificationEvidence({
      root,
      lane: "coverage-1",
      evidence: { verdict: "failed" },
      settleCandidates: async () => {},
    });
    expect(evidence.verdict).toBe("failed");
    expect(evidence.fixture_reports).toEqual(collected);
    expect(evidence).not.toHaveProperty("report_error");
  },
  30_000,
);
