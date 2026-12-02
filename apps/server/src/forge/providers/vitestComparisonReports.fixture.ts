import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fixtureSetupTimeout } from "./vitestAssertion.fixture.js";

export const vitestComparisonKinds = ["scalar", "scalarQuote", "scalarBraces", "scalarExpectedBrace", "scalarRoot", "scalarCommon",
  "scalarRUN", "scalarLeadingRUN", "scalarTests", "scalarExpectedLabel", "scalarReceivedLabel", "scalarStatusLabel", "scalarQuotedExpectedLabel", "scalarQuotedReceivedLabel",
  "toContain", "notToContain", "toMatch", "toMatchSlashClass", "toHaveLength", "toHaveProperty", "Map", "Set", "Error"] as const;
export type VitestComparisonKind = typeof vitestComparisonKinds[number];
const scalarComparisons: Partial<Record<VitestComparisonKind, { actual: string; expected: string; matcher: string }>> = {
  scalar: { actual: "can't connect\nline", expected: "expected\nline", matcher: "toBe" },
  scalarQuote: { actual: '"unclosed\nline', expected: "expected\nline", matcher: "toBe" },
  scalarBraces: { actual: "{fixture's brace\nline", expected: "expected\nline", matcher: "toBe" },
  scalarExpectedBrace: { actual: "can't connect\nline", expected: "{expected\nother", matcher: "toBe" },
  scalarRoot: { actual: "can't connect\nline", expected: "{\nexpected\nother", matcher: "toBe" },
  scalarCommon: { actual: "common\nrunner offline\nline", expected: "common\nrunner online\nline", matcher: "toBe" },
  scalarRUN: { actual: `RUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "RUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarLeadingRUN: { actual: `  RUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "  RUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarTests: { actual: `Tests 1 failed\n${fixtureSetupTimeout}\nlast line`, expected: "Tests 1 failed\nsuccess\nlast line", matcher: "toBe" },
  scalarExpectedLabel: { actual: `common\nExpected: ready\nRUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "common\nExpected: old\nRUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarReceivedLabel: { actual: `common\nReceived: ready\nRUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "common\nReceived: old\nRUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarStatusLabel: { actual: `common\nStatus: ready\nRUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "common\nStatus: old\nRUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarQuotedExpectedLabel: { actual: `common\nExpected: 'ready\nRUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "common\nExpected: old\nRUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  scalarQuotedReceivedLabel: { actual: `common\nReceived: 'ready\nRUN v4.1.11 /fixture\n${fixtureSetupTimeout}\nlast line`, expected: "common\nReceived: old\nRUN v4.1.11 /fixture\nsuccess\nlast line", matcher: "toBe" },
  toContain: { actual: "runner offline", expected: "ready", matcher: "toContain" },
  notToContain: { actual: "runner offline", expected: "offline", matcher: "notToContain" },
  toMatch: { actual: "runner offline", expected: "^ready$", matcher: "toMatch" },
  toMatchSlashClass: { actual: "runner offline", expected: "[/]", matcher: "toMatch" },
  toHaveLength: { actual: "runner offline", expected: "42", matcher: "toHaveLength" },
  toHaveProperty: { actual: "runner offline", expected: "ready", matcher: "toHaveProperty" },
};

// Run only these deliberate failures, using the installed CLI's complete report.
export async function vitestComparisonReports(): Promise<Record<VitestComparisonKind, string>> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cloudx-vitest-comparisons-"));
  const vitest = path.dirname(createRequire(import.meta.url).resolve("vitest/package.json"));
  const source = [
    `import { expect, it } from ${JSON.stringify(path.join(vitest, "dist/index.js"))};`,
    "const timeout = process.env.CLOUDX_ASSERTION_FIXTURE_TIMEOUT;",
    'it(process.env.CLOUDX_ASSERTION_SCALAR_NAME ?? "scalar comparison", () => {',
    '  const actual = process.env.CLOUDX_ASSERTION_SCALAR;',
    '  const expected = process.env.CLOUDX_ASSERTION_EXPECTED;',
    '  switch (process.env.CLOUDX_ASSERTION_MATCHER) {',
    '    case "toBe": return expect(actual).toBe(expected);',
    '    case "toContain": return expect(actual).toContain(expected);',
    '    case "notToContain": return expect(actual).not.toContain(expected);',
    '    case "toMatch": return expect(actual).toMatch(new RegExp(expected));',
    '    case "toHaveLength": return expect(actual).toHaveLength(Number(expected));',
    '    case "toHaveProperty": return expect({ status: actual }).toHaveProperty(expected);',
    '    default: throw new Error("Unsupported assertion fixture matcher");',
    '  }',
    '});',
    'it("Map comparison", () => expect(new Map([["log", timeout]])).toEqual(new Map([["log", "success"]])));',
    'it("Set comparison", () => expect(new Set([timeout])).toEqual(new Set(["success"])));',
    'it("Error comparison", () => expect(new Error(timeout)).toEqual(new Error("success")));',
  ].join("\n");
  try {
    await writeFile(path.join(directory, "comparisons.test.mjs"), source);
    await writeFile(path.join(directory, "vitest.config.mjs"), 'export default { test: { include: ["comparisons.test.mjs"], maxWorkers: 1, pool: "threads" } };\n');
    const reports = {} as Record<VitestComparisonKind, string>;
    for (const kind of vitestComparisonKinds) {
      const scalar = scalarComparisons[kind];
      const outputPath = path.join(directory, `${kind}.log`);
      const output = await open(outputPath, "w");
      let exitCode: number | null;
      try {
        exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath, [path.join(vitest, "vitest.mjs"), "run", "--config", "vitest.config.mjs",
            "--reporter=verbose", `--testNamePattern=^${kind} comparison$`, "--color"], {
            cwd: directory, stdio: ["ignore", output.fd, output.fd], timeout: 8_000, killSignal: "SIGKILL",
            env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TZ: "UTC", FORCE_COLOR: "1",
              CLOUDX_ASSERTION_SCALAR_NAME: scalar ? `${kind} comparison` : undefined,
              CLOUDX_ASSERTION_SCALAR: scalar?.actual, CLOUDX_ASSERTION_EXPECTED: scalar?.expected,
              CLOUDX_ASSERTION_MATCHER: scalar?.matcher,
              CLOUDX_ASSERTION_FIXTURE_TIMEOUT: fixtureSetupTimeout },
          });
          child.once("error", reject);
          child.once("close", resolve);
        });
      } finally { await output.close(); }
      const report = await readFile(outputPath, "utf8");
      if (exitCode !== 1 || !report.includes("AssertionError"))
        throw new Error(`The ${kind} fixture did not produce its expected Vitest assertion failure:\n${report}`);
      reports[kind] = report;
    }
    return reports;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
