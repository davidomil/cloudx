import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  calculateWorktreeDigest,
  completeVerificationEvidence,
} from "../../containers/ci/run.mjs";
import { readReport, reportBytes } from "../../containers/ci/reports.mjs";

const directories = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-verification-reports-"),
  );
  directories.push(root);
  await fs.mkdir(path.join(root, "test-results/timings"), { recursive: true });
  await fs.writeFile(
    path.join(root, "test-results/timings/vitest.json"),
    JSON.stringify({ tests: 1 }),
  );
  await fs.writeFile(
    path.join(root, "test-results/timings/execution.json"),
    JSON.stringify({
      schema_version: 1,
      reason: "passed",
      files: [fileExecution()],
      unhandled_errors: [],
    }),
  );
  return root;
}

function fileExecution(overrides = {}) {
  return {
    project: "",
    path: "apps/server/src/forge/ForgeWorkflowService.test.ts",
    state: "passed",
    tests: { passed: 919, failed: 0, skipped: 0, pending: 0 },
    pendingTests: [],
    ...overrides,
  };
}

it("does not export outside reports from a replaced root even when source mutation already failed verification", async () => {
  const root = await fixture();
  const outside = await fixture();
  const relative = "test-results/timings/vitest.json";
  await fs.writeFile(
    path.join(outside, relative),
    "generated outside-root marker",
  );
  const before = await calculateWorktreeDigest(root, [relative]);
  const original = `${root}-original`;
  await fs.rename(root, original);
  directories.push(original);
  await fs.symlink(outside, root);
  const after = await calculateWorktreeDigest(root, [relative]);
  expect(after).not.toBe(before);
  const open = vi.spyOn(fs, "open");

  const result = await completeVerificationEvidence({
    root,
    lane: "coverage-1",
    evidence: {
      verdict: "failed",
      tree_sha256_before: before,
      tree_sha256_after: after,
    },
    settleCandidates: async () => {},
  });

  expect(result.verdict).toBe("failed");
  expect(result.report_error).toBe("Report root must not be a symlink.");
  expect(result).not.toHaveProperty("coverage_report");
  expect(result).not.toHaveProperty("timing_report");
  expect(result).not.toHaveProperty("fixture_reports");
  expect(result).not.toHaveProperty("lifecycle_reports");
  await expect(readReport(root, relative)).rejects.toThrow(
    "Report root must not be a symlink.",
  );
  expect(open).not.toHaveBeenCalled();
});

it.each(["passed", "failed"])(
  "never reads mutable candidate files after cleanup fails following a %s result",
  async (verdict) => {
    const root = await fixture();
    const lstat = vi.spyOn(fs, "lstat");
    const open = vi.spyOn(fs, "open");
    const settleCandidates = vi
      .fn()
      .mockRejectedValue(
        new Error("Candidate UID 10001 still owns live processes."),
      );

    const result = await completeVerificationEvidence({
      root,
      lane: "coverage-1",
      evidence: { verdict },
      settleCandidates,
    });

    expect(settleCandidates).toHaveBeenCalledOnce();
    expect(result.verdict).toBe("failed");
    expect(result.commands).toContainEqual(
      expect.objectContaining({
        command: "terminate candidate processes",
        exit_code: 1,
      }),
    );
    expect(result.unavailable_reports).toEqual([
      {
        name: "candidate-reports",
        reason: "candidate-processes-not-quiescent",
      },
    ]);
    expect(lstat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("timing_report");
    expect(result).not.toHaveProperty("lifecycle_reports");
  },
);

it("retains available failure evidence after final process quiescence and marks missing reports", async () => {
  const root = await fixture();
  let quiescent = false;
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation((...args) => {
    expect(quiescent).toBe(true);
    return open(...args);
  });

  const result = await completeVerificationEvidence({
    root,
    lane: "coverage-1",
    evidence: { verdict: "failed" },
    settleCandidates: async () => {
      quiescent = true;
    },
  });

  expect(result.verdict).toBe("failed");
  expect(JSON.parse(reportBytes(result.timing_report))).toEqual({ tests: 1 });
  expect(result.unavailable_reports).toEqual([
    { name: "coverage_report", reason: "not-produced" },
  ]);
  expect(result.lifecycle_reports.files).toEqual([]);
});

it("accepts complete reports only after quiescence and rejects missing success evidence", async () => {
  const root = await fixture();
  await fs.mkdir(path.join(root, ".vitest-reports"));
  await fs.writeFile(
    path.join(root, ".vitest-reports/blob-1-4.json"),
    "coverage fixture",
  );
  const options = {
    root,
    lane: "coverage-1",
    settleCandidates: async () => {},
  };

  const complete = await completeVerificationEvidence({
    ...options,
    evidence: { verdict: "passed" },
  });
  expect(complete.verdict).toBe("passed");
  expect(reportBytes(complete.coverage_report).toString()).toBe(
    "coverage fixture",
  );

  await fs.unlink(path.join(root, ".vitest-reports/blob-1-4.json"));
  const missing = await completeVerificationEvidence({
    ...options,
    evidence: { verdict: "passed" },
  });
  expect(missing.verdict).toBe("failed");
  expect(missing.report_error).toContain("ENOENT");
});

it.each([
  "unfinished-tests",
  "missing-file",
  "unhandled-error",
  "nonzero-exit",
])(
  "rejects %s execution despite a successful JSON reporter",
  async (scenario) => {
    const root = await fixture();
    await fs.mkdir(path.join(root, ".vitest-reports"));
    await fs.writeFile(path.join(root, ".vitest-reports/blob-1-4.json"), "{}");
    await fs.writeFile(
      path.join(root, "test-results/timings/vitest.json"),
      JSON.stringify({ success: true, testResults: [{ status: "passed" }] }),
    );
    const pending = scenario === "unfinished-tests";
    const unfinished = fileExecution({
      state: scenario === "missing-file" ? "missing" : "passed",
      tests: {
        passed: pending ? 864 : 919,
        failed: 0,
        skipped: 0,
        pending: pending ? 55 : 0,
      },
      pendingTests: pending
        ? Array.from(
            { length: 55 },
            (_, index) => `Forge scoped human waits > unfinished case ${index}`,
          )
        : [],
    });
    await fs.writeFile(
      path.join(root, "test-results/timings/execution.json"),
      JSON.stringify({
        schema_version: 1,
        reason: "passed",
        files: [unfinished],
        unhandled_errors:
          scenario === "unhandled-error"
            ? [{ message: "Worker exited unexpectedly" }]
            : [],
      }),
    );

    const result = await completeVerificationEvidence({
      root,
      lane: "coverage-1",
      evidence: {
        verdict: "passed",
        commands: [{ exit_code: scenario === "nonzero-exit" ? 1 : 0 }],
      },
      settleCandidates: async () => {},
    });

    expect(result.verdict).toBe("failed");
    expect(JSON.parse(reportBytes(result.timing_report)).success).toBe(true);
    expect(result.test_execution.files).toEqual([unfinished]);
    expect(
      JSON.parse(reportBytes(result.execution_report)).unhandled_errors,
    ).toHaveLength(scenario === "unhandled-error" ? 1 : 0);
  },
);

it("keeps a failed command verdict after every test result is terminal", async () => {
  const root = await fixture();
  await fs.mkdir(path.join(root, ".vitest-reports"));
  await fs.writeFile(path.join(root, ".vitest-reports/blob-1-4.json"), "{}");
  const result = await completeVerificationEvidence({
    root,
    lane: "coverage-1",
    evidence: { verdict: "failed", commands: [{ exit_code: 1 }] },
    settleCandidates: async () => {},
  });
  expect(result.test_execution.complete).toBe(true);
  expect(result.verdict).toBe("failed");
});
