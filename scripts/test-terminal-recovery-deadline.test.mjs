import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { OwnedTestFixture } from "./helpers/owned-test-fixture.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

it("joins operations after actual Playwright body and startup deadlines before releasing their resources", async () => {
  await fs.mkdir(path.join(repoRoot, "test-results"), { recursive: true });
  const evidence = await fs.mkdtemp(
    path.join(repoRoot, "test-results/terminal-recovery-deadline-"),
  );
  const fixture = await OwnedTestFixture.create("terminal recovery deadline", {
    diagnostics: evidence,
  });
  let bodyState = "failed";
  try {
    const result = await fixture
      .run(
        "Playwright deadlines",
        process.execPath,
        [
          fileURLToPath(
            new URL("cli.js", import.meta.resolve("playwright/package.json")),
          ),
          "test",
          "--config",
          path.join(
            repoRoot,
            "scripts/fixtures/terminal-recovery-deadline.config.mjs",
          ),
        ],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            CLOUDX_TERMINAL_DEADLINE_EVIDENCE: evidence,
          },
          timeout: 60_000,
          maxBuffer: 1024 * 1024,
        },
      )
      .then(
        (output) => ({ code: 0, ...output }),
        (error) => ({
          code: error.code ?? error.signal ?? "unknown failure",
          signal: error.signal,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
        }),
      );
    await fs.writeFile(
      path.join(evidence, "execution.json"),
      JSON.stringify(result),
    );
    await fs.writeFile(
      path.join(evidence, "playwright.log"),
      result.stdout + result.stderr,
    );
    await verifyDeadlineProbe(evidence, result);
    bodyState = "passed";
  } finally {
    await fixture.close(bodyState);
  }
}, 65_000);

async function verifyDeadlineProbe(evidence, result) {
  expect(result.code, `Deadline probe evidence: ${evidence}`).toBe(1);
  const results = JSON.parse(
    await fs.readFile(path.join(evidence, "results.json"), "utf8"),
  );
  expect(results.errors).toEqual([]);
  expect(results.stats).toMatchObject({
    expected: 1,
    unexpected: 3,
    skipped: 0,
    flaky: 0,
  });
  const outcomes = results.suites
    .flatMap((suite) => suite.specs)
    .flatMap((spec) => spec.tests)
    .flatMap((test) => test.results);
  expect(outcomes.map(({ status }) => status)).toEqual([
    "timedOut",
    "timedOut",
    "timedOut",
    "passed",
  ]);
  for (const outcome of outcomes.slice(0, 2))
    expect(outcome.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("Test timeout of 1ms exceeded"),
        }),
      ]),
    );
  expect(outcomes[2].errors).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        message: expect.stringContaining(
          'Fixture "recoveryServer" timeout of 1ms exceeded during setup',
        ),
      }),
    ]),
  );

  for (const scenario of [
    "host-deadline",
    "page-deadline",
    "startup-deadline",
    "startup-budget",
  ]) {
    const report = JSON.parse(
      await fs.readFile(path.join(evidence, `${scenario}.json`), "utf8"),
    );
    const journal = (
      await fs.readFile(path.join(evidence, `${scenario}.jsonl`), "utf8")
    )
      .trim()
      .split("\n")
      .map(JSON.parse);
    const phases = journal.map(({ phase }) => phase);
    expect(report, scenario).toMatchObject({
      status: scenario === "startup-budget" ? "passed" : "timedOut",
      pending: 0,
    });
    expect(report.failure, scenario).toBeUndefined();
    expect(phases, scenario).not.toContain("late body success");
    expect(phases, scenario).not.toContain("late startup success");
    expect(phases.at(-1), scenario).toBe("cleanup verified");
    expect(phases.indexOf("cleanup started"), scenario).toBeLessThan(
      phases.indexOf("server received SIGTERM"),
    );
    if (scenario !== "startup-budget") {
      const settled = phases.indexOf("operation finally settled");
      expect(settled, scenario).toBeGreaterThan(
        phases.indexOf("resources ready"),
      );
      expect(settled, scenario).toBeLessThan(phases.indexOf("cleanup started"));
    } else {
      expect(
        journal.find(({ phase }) => phase === "startup delay complete")
          .durationMs,
      ).toBeGreaterThanOrEqual(2_500);
      expect(phases, scenario).toContain("body completed");
    }
    expect(
      report.events.find(({ phase }) => phase === "operations settled"),
      scenario,
    ).toMatchObject({ pending: 0 });
    for (const pid of [report.serverPid, report.brokerPid]) {
      expect(() => process.kill(pid, 0), scenario).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
    }
    for (const removed of [report.root, report.socketPath])
      await expect(fs.stat(removed), scenario).rejects.toMatchObject({
        code: "ENOENT",
      });
  }
}
