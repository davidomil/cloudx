import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import ExecutionReporter from "./execution-reporter.mjs";
import {
  readReport,
  vitestExecution,
  reportBytes,
} from "../../containers/ci/reports.mjs";

const execute = promisify(execFile);
const directories = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-execution-report-"),
  );
  directories.push(root);
  return root;
}

async function execution(root) {
  return readReport(root, "test-results/timings/execution.json");
}

async function runVitest(root, ...args) {
  return execute(
    process.execPath,
    [
      path.join(
        path.dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))),
        "vitest.mjs",
      ),
      "run",
      "--root",
      root,
      "--config",
      path.join(root, "vitest.config.mjs"),
      "--reporter=json",
      `--outputFile.json=${root}/json.json`,
      `--reporter=${fileURLToPath(new URL("./execution-reporter.mjs", import.meta.url))}`,
      ...args,
    ],
    { timeout: 30_000 },
  ).catch((error) => error);
}

const shardFiles = [
  ["install-profile.test.mjs", 20],
  ["history.integration.test.mjs", 10],
  ["a-unit.test.mjs", 80],
  ["b-unit.test.mjs", 70],
  ["c-unit.test.mjs", 20],
  ["d-unit.test.mjs", 10],
];

async function shardedFixture() {
  const root = await fixture();
  await fs.mkdir(path.join(root, "scripts/ci"), { recursive: true });
  await fs.writeFile(
    path.join(root, "scripts/ci/test-durations.json"),
    JSON.stringify({ files: Object.fromEntries(shardFiles) }),
  );
  for (const [name] of shardFiles)
    await fs.writeFile(
      path.join(root, name),
      'import { it } from "vitest"; it("passes", () => {});',
    );
  await fs.symlink(
    path.resolve("node_modules"),
    path.join(root, "node_modules"),
  );
  await fs.writeFile(
    path.join(root, "vitest.config.mjs"),
    `import MeasuredSequencer from ${JSON.stringify(fileURLToPath(new URL("./shards.mjs", import.meta.url)))};
      export default { test: { include: ["*.test.mjs"], maxWorkers: 2, sequence: { sequencer: MeasuredSequencer } } };`,
  );
  return root;
}

it.each([
  [1, ["install-profile.test.mjs"]],
  [2, ["history.integration.test.mjs"]],
  [3, ["a-unit.test.mjs", "d-unit.test.mjs"]],
  [4, ["b-unit.test.mjs", "c-unit.test.mjs"]],
])(
  "accepts complete execution of only the selected files in shard %s/4",
  async (index, expected) => {
    const root = await shardedFixture();
    const result = await runVitest(root, `--shard=${index}/4`);
    expect(result.code ?? 0).toBe(0);
    const summary = vitestExecution(await execution(root));
    expect(summary.files.map((file) => file.path).sort()).toEqual(expected);
    expect(summary.complete).toBe(true);
    expect(summary.unhandled_error_count).toBe(0);
  },
);

it("keeps selected files missing when no sharded module result arrives", async () => {
  const root = await shardedFixture();
  const reporter = new ExecutionReporter();
  reporter.onInit({ config: { root, shard: { index: 4, count: 4 } } });
  reporter.onTestRunStart(
    shardFiles.map(([name]) => ({
      project: { name: "" },
      moduleId: path.join(root, name),
    })),
  );
  reporter.onTestRunEnd([], [], "passed");
  const summary = vitestExecution(await execution(root));
  expect(summary.complete).toBe(false);
  expect(
    summary.files.map((file) => ({ path: file.path, state: file.state })),
  ).toEqual([
    { path: "b-unit.test.mjs", state: "missing" },
    { path: "c-unit.test.mjs", state: "missing" },
  ]);
});

it("retains the scheduled file when no module result arrives", async () => {
  const root = await fixture();
  const reporter = new ExecutionReporter();
  reporter.onInit({ config: { root } });
  await reporter.onTestRunStart([
    { project: { name: "" }, moduleId: path.join(root, "missing.test.ts") },
  ]);
  expect(vitestExecution(await execution(root))).toMatchObject({
    complete: false,
    reason: null,
    files: [{ path: "missing.test.ts", state: "missing" }],
  });
  await reporter.onTestRunEnd([], [], "passed");
  expect(vitestExecution(await execution(root))).toMatchObject({
    complete: false,
    reason: "passed",
    files: [{ path: "missing.test.ts", state: "missing" }],
  });
});

it.each(["completed", "worker-exit", "unhandled-error"])(
  "retains final file states for a real Vitest %s run",
  async (failure) => {
    const root = await fixture();
    await fs.writeFile(
      path.join(root, "vitest.config.mjs"),
      'export default {test: {include: ["*.test.mjs"], maxWorkers: 2}};',
    );
    await fs.symlink(
      path.resolve("node_modules"),
      path.join(root, "node_modules"),
    );
    const source =
      failure === "completed"
        ? 'it("passing case", () => {}); it.skip("skipped case", () => {}); it.todo("planned case");'
        : failure === "worker-exit"
          ? 'it("interrupted case", () => process.kill(process.pid, "SIGKILL")); it("unreported case", () => {});'
          : 'it("passing case", async () => { setTimeout(() => { throw new Error("outside test failure"); }, 0); await new Promise(resolve => setTimeout(resolve, 20)); });';
    await fs.writeFile(
      path.join(root, "responsible.test.mjs"),
      `import { it } from "vitest"; ${source}`,
    );
    if (failure === "completed")
      await fs.writeFile(
        path.join(root, "parallel.test.mjs"),
        `import { it } from "vitest"; ${source}`,
      );
    const result = await runVitest(root);

    expect(result.code ?? 0).toBe(failure === "completed" ? 0 : 1);
    const report = await execution(root);
    const summary = vitestExecution(report);
    expect(summary.complete).toBe(failure === "completed");
    expect(summary.files).toHaveLength(failure === "completed" ? 2 : 1);
    expect(summary.files.map((file) => file.path)).toContain(
      "responsible.test.mjs",
    );
    if (failure === "completed") {
      for (const file of summary.files)
        expect(file.tests).toEqual({
          passed: 1,
          failed: 0,
          skipped: 2,
          pending: 0,
        });
      expect(summary.unhandled_error_count).toBe(0);
      return;
    }
    expect(
      JSON.parse(await fs.readFile(path.join(root, "json.json"), "utf8"))
        .success,
    ).toBe(true);
    if (failure === "worker-exit") {
      expect(summary.files[0].tests.pending).toBe(2);
      expect(summary.files[0].pendingTests).toEqual([
        "interrupted case",
        "unreported case",
      ]);
    } else {
      expect(summary.files[0].tests.passed).toBe(1);
      expect(summary.files[0].tests.pending).toBe(0);
    }
    expect(summary.unhandled_error_count).toBeGreaterThan(0);
    expect(
      JSON.parse(reportBytes(report)).unhandled_errors.length,
    ).toBeGreaterThan(0);
  },
);

it.each([
  { schema_version: 2 },
  { reason: "unknown" },
  { files: null },
  { unhandled_errors: null },
  {
    files: [
      {
        project: "",
        path: "test.ts",
        state: "passed",
        tests: { passed: 1, failed: 0, skipped: 0, pending: -1 },
        pendingTests: [],
      },
    ],
  },
  {
    files: [
      {
        project: "",
        path: "test.ts",
        state: "passed",
        tests: { passed: 1, failed: 0, skipped: 0, pending: 1 },
        pendingTests: [],
      },
    ],
  },
])("rejects malformed execution evidence: %j", async (override) => {
  const root = await fixture();
  const reporter = new ExecutionReporter();
  reporter.onInit({ config: { root } });
  await reporter.onTestRunStart([]);
  const report = JSON.parse(reportBytes(await execution(root)));
  await fs.writeFile(
    path.join(root, "test-results/timings/execution.json"),
    JSON.stringify({ ...report, ...override }),
  );
  const invalid = await execution(root);
  expect(() => vitestExecution(invalid)).toThrow(/Invalid Vitest/);
});
