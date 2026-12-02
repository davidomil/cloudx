import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  attempts,
  requiredCases,
  requireStressRuntime,
  runCommand,
  runTerminalStress,
  stressRuntime,
} from "./terminal-stress/run.mjs";
import { measureReplay } from "./terminal-stress/measure-replay.mjs";

const roots = [];
const runtime = {
  node: "v22.23.1",
  platform: "linux",
  cpu_max: "200000 100000",
  memory_max: String(7 * 1024 ** 3),
  memory_swap_max: "0",
};
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture(behavior = "") {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-terminal-stress-"),
  );
  roots.push(root);
  const script = path.join(root, "fixture.mjs");
  await fs.writeFile(
    script,
    `
import fs from 'node:fs/promises';
const number = Number(process.env.CLOUDX_TERMINAL_STRESS_ATTEMPT);
const filename = process.argv.find(value => value.startsWith('--outputFile=')).slice('--outputFile='.length);
const cases = ${JSON.stringify(requiredCases)}.map(title => ({ title, fullName: title, status: 'passed', duration: number }));
const report = { success: true, numFailedTests: 0, numFailedTestSuites: 0, testResults: [{ assertionResults: cases }] };
${behavior}
await fs.writeFile(filename, JSON.stringify(report));
`,
  );
  const directory = path.join(root, "results");
  return { root, directory, command: [process.execPath, script], runtime };
}

async function coveredFixture(behavior = "") {
  const input = await fixture();
  const config = path.join(input.root, "vitest.config.mjs");
  const vitest = fileURLToPath(
    new URL("../node_modules/vitest/vitest.mjs", import.meta.url),
  );
  await fs.writeFile(
    config,
    `export default {
      resolve: {
        alias: [{ find: /^vitest$/, replacement: ${JSON.stringify(
          fileURLToPath(
            new URL("../node_modules/vitest/dist/index.js", import.meta.url),
          ),
        )} }],
      },
      ...${JSON.stringify({
        root: input.root,
        cacheDir: path.join(input.root, "cache"),
        test: {
          include: ["*.test.mjs"],
          maxWorkers: 1,
          coverage: {
            enabled: true,
            provider: "v8",
            include: ["value.mjs"],
            reporter: ["json-summary"],
            reportOnFailure: true,
          },
        },
      })}
    };`,
  );
  await fs.writeFile(
    path.join(input.root, "value.mjs"),
    "export const double = value => value * 2;",
  );
  await fs.writeFile(
    path.join(input.root, "outcomes.test.mjs"),
    `
import { expect, it } from 'vitest';
import { double } from './value.mjs';
it('executes covered code', () => expect(double(21)).toBe(42));
it.skip('retains a skipped test', () => { throw new Error('must not execute'); });
it.todo('retains a todo test');
${behavior}
`,
  );
  await fs.writeFile(
    input.command[1],
    `
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2).map(value => value.startsWith('--reporter=./')
  ? '--reporter=' + path.resolve(value.slice('--reporter='.length)) : value);
args[args.indexOf('--config') + 1] = ${JSON.stringify(config)};
const result = spawnSync(process.execPath, [${JSON.stringify(vitest)}, ...args], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.signal) throw new Error('Vitest terminated with ' + result.signal);
const filename = args.find(value => value.startsWith('--outputFile=')).slice('--outputFile='.length);
fs.copyFileSync(filename, filename + '.raw');
process.exitCode = result.status;
`,
  );
  return input;
}

describe("terminal stress evidence", () => {
  it("omits an oversized coverage payload during JSON generation without inventing passed tests", async () => {
    const input = await fixture();
    const { JsonReporter } = await import("vitest/node");
    const { default: JsonWithoutCoverageReporter } =
      await import("./terminal-stress/json-without-coverage-reporter.mjs");
    const coverageMap = { payload: "x".repeat(32 * 1024 * 1024) };
    for (const Reporter of [JsonReporter, JsonWithoutCoverageReporter]) {
      const filename = path.join(input.root, `${Reporter.name}.json`);
      const reporter = new Reporter({ outputFile: filename });
      reporter.onInit({
        config: { root: input.root, passWithNoTests: false },
        snapshot: { summary: {} },
        logger: { log() {} },
      });
      reporter.onCoverage(coverageMap);
      await reporter.onTestRunEnd([]);
      const size = (await fs.stat(filename)).size;
      if (Reporter === JsonReporter) {
        expect(size).toBeGreaterThan(32 * 1024 * 1024);
      } else {
        expect(size).toBeLessThan(32 * 1024 * 1024);
        const report = JSON.parse(await fs.readFile(filename, "utf8"));
        expect(report).not.toHaveProperty("coverageMap");
        expect(report).toMatchObject({
          success: false,
          numTotalTests: 0,
          numPassedTests: 0,
          testResults: [],
        });
      }
    }
  });

  it.each(["passing", "assertion failure", "suite error", "unhandled error"])(
    "omits coverage from real %s reports without inventing stress passes",
    async (scenario) => {
      const input = await coveredFixture(
        scenario === "assertion failure"
          ? "it('retains an assertion failure', () => expect(double(21)).toBe(43));"
          : scenario === "unhandled error"
            ? "it('retains an unhandled error', () => process.emit('unhandledRejection', new Error('fixture unhandled error')));"
            : "",
      );
      if (scenario === "suite error")
        await fs.writeFile(
          path.join(input.root, "collection.test.mjs"),
          "throw new Error('fixture suite error');",
        );
      const results = await runTerminalStress(input);
      expect(results.verdict).toBe("failed");
      expect(results.attempts).toHaveLength(attempts);
      for (const attempt of results.attempts) {
        expect(attempt.exit_code, attempt.stderr.text).toBe(
          scenario === "passing" ? 0 : 1,
        );
        const directory = path.join(
          input.directory,
          `attempt-${attempt.number}`,
        );
        const report = JSON.parse(
          await fs.readFile(path.join(directory, "vitest.json.raw"), "utf8"),
        );
        expect(report).not.toHaveProperty("coverageMap");
        expect(report).toMatchObject({
          success: scenario === "passing" || scenario === "unhandled error",
          numPassedTests: scenario === "unhandled error" ? 2 : 1,
          numFailedTests: scenario === "assertion failure" ? 1 : 0,
          numFailedTestSuites:
            scenario === "assertion failure" || scenario === "suite error"
              ? 1
              : 0,
          numPendingTests: 1,
          numTodoTests: 1,
        });
        const cases = report.testResults.flatMap(
          (file) => file.assertionResults,
        );
        expect(cases).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              title: "executes covered code",
              status: "passed",
            }),
            expect.objectContaining({
              title: "retains a skipped test",
              status: "skipped",
            }),
            expect.objectContaining({
              title: "retains a todo test",
              status: "todo",
            }),
          ]),
        );
        if (scenario === "assertion failure")
          expect(
            cases
              .find((test) => test.status === "failed")
              .failureMessages.join("\n"),
          ).toContain("expected 42 to be 43");
        if (scenario === "suite error")
          expect(report.testResults).toContainEqual(
            expect.objectContaining({
              status: "failed",
              message: "fixture suite error",
            }),
          );
        if (scenario === "unhandled error")
          expect(attempt.stderr.text).toContain("fixture unhandled error");
        expect(attempt.outcome).toBe("failed");
        for (const title of requiredCases)
          expect(attempt.report_errors).toContain(
            `Required case did not pass exactly once: ${title}`,
          );
        const coverage = JSON.parse(
          await fs.readFile(
            path.join(directory, "coverage/coverage-summary.json"),
            "utf8",
          ),
        );
        expect(coverage.total.statements.covered).toBeGreaterThan(0);
      }
    },
    30_000,
  );

  it("rejects oversized reports without raising the limit or cancelling attempts", async () => {
    const input = await fixture(`
await fs.writeFile(filename, '');
await fs.truncate(filename, 32 * 1024 * 1024 + 1);
process.exit(0);
`);
    const results = await runTerminalStress(input);
    expect(results.verdict).toBe("failed");
    expect(results.attempts).toHaveLength(attempts);
    for (const attempt of results.attempts) {
      expect(attempt).toMatchObject({
        exit_code: 0,
        outcome: "failed",
        report_errors: ["Vitest report exceeded the 32 MiB diagnostic limit."],
      });
      await expect(
        fs.stat(
          path.join(input.directory, `attempt-${attempt.number}/vitest.json`),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("keeps every attempt and duration after an initial failure and bounds noisy output", async () => {
    const input = await fixture(`
process.stdout.write('x'.repeat(100000));
process.stderr.write('y'.repeat(100000));
if (number === 1) process.exitCode = 1;
`);
    const results = await runTerminalStress(input);
    expect(results.verdict).toBe("failed");
    expect(results.attempts.map((attempt) => attempt.outcome)).toEqual([
      "failed",
      "passed",
      "passed",
    ]);
    expect(results.attempts).toHaveLength(attempts);
    for (const attempt of results.attempts) {
      expect(attempt.duration_ms).toBeGreaterThan(0);
      expect(
        attempt.cases.every((test) => test.duration_ms === attempt.number),
      ).toBe(true);
      for (const stream of [attempt.stdout, attempt.stderr]) {
        expect(stream.total_bytes).toBe(100000);
        expect(Buffer.byteLength(stream.text)).toBe(64 * 1024);
        expect(stream.omitted_bytes).toBe(100000 - 64 * 1024);
      }
    }
    expect(
      JSON.parse(
        await fs.readFile(path.join(input.directory, "results.json"), "utf8"),
      ),
    ).toEqual(results);
    expect(await fs.readdir(input.directory)).not.toContain("results.json.tmp");
  });

  it.each(["skipped", "failed", "missing"])(
    "rejects a %s required case despite a successful command",
    async (status) => {
      const input = await fixture(
        status === "missing"
          ? "cases.pop();"
          : `cases.at(-1).status = '${status}';`,
      );
      const results = await runTerminalStress(input);
      expect(results.verdict).toBe("failed");
      expect(
        results.attempts.every(
          (attempt) => attempt.exit_code === 0 && attempt.outcome === "failed",
        ),
      ).toBe(true);
      expect(results.attempts[0].report_errors).toContain(
        `Required case did not pass exactly once: ${requiredCases.at(-1)}`,
      );
    },
  );

  it("records signals and incomplete reports as failures without cancelling remaining attempts", async () => {
    const input = await fixture(
      "if (number === 1) process.kill(process.pid, 'SIGTERM');",
    );
    const results = await runTerminalStress(input);
    expect(results.verdict).toBe("failed");
    expect(results.attempts[0]).toMatchObject({
      exit_code: null,
      signal: "SIGTERM",
      outcome: "failed",
    });
    expect(results.attempts[0].report_errors[0]).toContain("ENOENT");
    expect(results.attempts.slice(1).map((attempt) => attempt.outcome)).toEqual(
      ["passed", "passed"],
    );
  });

  it("records an unfinished attempt before starting its process", async () => {
    const input = await fixture(`
const aggregate = JSON.parse(await fs.readFile(new URL('./results.json', 'file://' + filename.replace(/attempt-\\d+\\/vitest.json$/, '')), 'utf8'));
if (aggregate.verdict !== 'incomplete' || aggregate.attempts.at(-1).outcome !== 'incomplete') process.exitCode = 1;
`);
    expect((await runTerminalStress(input)).verdict).toBe("passed");
  });

  it("rejects a passing required case whose duration was not recorded", async () => {
    const input = await fixture("delete cases.at(-1).duration;");
    const results = await runTerminalStress(input);
    expect(results.verdict).toBe("failed");
    expect(results.attempts[0].report_errors).toContain(
      "A selected terminal case has no valid duration.",
    );
  });

  it("refuses stale attempt reports before launching a new run", async () => {
    const input = await fixture();
    await fs.mkdir(input.directory);
    await fs.writeFile(
      path.join(input.directory, "vitest.json"),
      '{"success":true}',
    );
    await expect(runTerminalStress(input)).rejects.toThrow(
      "output directory must be empty",
    );
    expect(await fs.readdir(input.directory)).toEqual(["vitest.json"]);
  });

  it("preserves runtime prerequisite failures as machine-readable evidence", async () => {
    const input = await fixture();
    const results = await runTerminalStress({
      ...input,
      runtime: { ...runtime, node: "v25.0.0" },
    });
    expect(results).toMatchObject({
      verdict: "failed",
      attempts: [],
      error: expect.stringContaining("Terminal stress requires"),
    });
    expect(
      JSON.parse(
        await fs.readFile(path.join(input.directory, "results.json"), "utf8"),
      ),
    ).toEqual(results);
  });

  it("reports launch errors with bounded diagnostic output", async () => {
    const result = await runCommand(["/missing/cloudx-terminal-stress"]);
    expect(result.exit_code).not.toBe(0);
    expect(result.stderr.text).toContain("ENOENT");
  });

  it("reads enforced resource limits and refuses a different runtime", async () => {
    const input = await fixture();
    for (const [name, value] of [
      ["cpu.max", runtime.cpu_max],
      ["memory.max", runtime.memory_max],
      ["memory.swap.max", runtime.memory_swap_max],
    ])
      await fs.writeFile(path.join(input.root, name), `${value}\n`);
    const observed = await stressRuntime(input.root);
    expect(observed).toEqual({
      ...runtime,
      node: process.version,
      platform: process.platform,
    });
    expect(() => requireStressRuntime(runtime)).not.toThrow();
    for (const overrides of [
      { node: "v25.0.0" },
      { platform: "darwin" },
      { cpu_max: "max 100000" },
      { memory_max: "max" },
      { memory_swap_max: "1024" },
    ])
      expect(() => requireStressRuntime({ ...runtime, ...overrides })).toThrow(
        "Terminal stress requires",
      );
  });

  it("measures a full 32 MiB replay separately without imposing an elapsed-time threshold", () => {
    const result = measureReplay();
    expect(result).toMatchObject({
      kind: "terminal-replay-throughput",
      bytes: 32 * 1024 * 1024,
      chunk_bytes: 4096,
      retained_bytes: 32 * 1024 * 1024,
    });
    expect(Number.isFinite(result.append_mib_per_second)).toBe(true);
  });
});
