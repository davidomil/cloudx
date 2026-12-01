import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fixtureSetupTimeout } from "./vitestAssertion.fixture.js";

export const vitestComparisonKinds = ["scalar", "scalarQuote", "scalarBraces", "scalarExpectedBrace", "scalarRoot", "scalarCommon", "Map", "Set", "Error"] as const;
export type VitestComparisonKind = typeof vitestComparisonKinds[number];

// Run only these deliberate failures, using the installed CLI's complete report.
export async function vitestComparisonReports(): Promise<Record<VitestComparisonKind, string>> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cloudx-vitest-comparisons-"));
  const vitest = path.dirname(createRequire(import.meta.url).resolve("vitest/package.json"));
  const source = [
    `import { expect, it } from ${JSON.stringify(path.join(vitest, "dist/index.js"))};`,
    "const timeout = process.env.CLOUDX_ASSERTION_FIXTURE_TIMEOUT;",
    'it(process.env.CLOUDX_ASSERTION_SCALAR_NAME ?? "scalar comparison", () => expect(process.env.CLOUDX_ASSERTION_SCALAR).toBe(process.env.CLOUDX_ASSERTION_EXPECTED));',
    'it("Map comparison", () => expect(new Map([["log", timeout]])).toEqual(new Map([["log", "success"]])));',
    'it("Set comparison", () => expect(new Set([timeout])).toEqual(new Set(["success"])));',
    'it("Error comparison", () => expect(new Error(timeout)).toEqual(new Error("success")));',
  ].join("\n");
  try {
    await writeFile(path.join(directory, "comparisons.test.mjs"), source);
    await writeFile(path.join(directory, "vitest.config.mjs"), 'export default { test: { include: ["comparisons.test.mjs"], maxWorkers: 1, pool: "threads" } };\n');
    const reports = {} as Record<VitestComparisonKind, string>;
    for (const kind of vitestComparisonKinds) {
      const outputPath = path.join(directory, `${kind}.log`);
      const output = await open(outputPath, "w");
      let exitCode: number | null;
      try {
        exitCode = await new Promise<number | null>((resolve, reject) => {
          const child = spawn(process.execPath, [path.join(vitest, "vitest.mjs"), "run", "--config", "vitest.config.mjs",
            "--reporter=verbose", `--testNamePattern=^${kind} comparison$`, "--color"], {
            cwd: directory, stdio: ["ignore", output.fd, output.fd], timeout: 8_000, killSignal: "SIGKILL",
            env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TZ: "UTC", FORCE_COLOR: "1",
              CLOUDX_ASSERTION_SCALAR_NAME: `${kind.startsWith("scalar") ? kind : "scalar"} comparison`,
              CLOUDX_ASSERTION_SCALAR: kind === "scalarQuote" ? '"unclosed\nline' :
                kind === "scalarBraces" ? "{fixture's brace\nline" : kind === "scalarCommon" ? "common\nrunner offline\nline" : "can't connect\nline",
              CLOUDX_ASSERTION_EXPECTED: kind === "scalarExpectedBrace" ? "{expected\nother" : kind === "scalarRoot" ? "{\nexpected\nother" :
                kind === "scalarCommon" ? "common\nrunner online\nline" : "expected\nline",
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
