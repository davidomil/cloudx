import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { parseDocument } from "yaml";
import { pathToFileURL } from "node:url";

const { jobs, permissions } = parseDocument(
  fs.readFileSync(".github/workflows/ci.yml", "utf8"),
).toJS();
const job = jobs["release-assembly"];
const step = (name) => job.steps.find((candidate) => candidate.name === name);

it("adds only an unprivileged assembly job without changing existing merge gate identities", () => {
  expect(job.name).toBe("Unqualified release assembly");
  expect(job["runs-on"]).toBe("ubuntu-24.04");
  expect(job.permissions ?? permissions).toEqual({ contents: "read" });
  expect(job).not.toHaveProperty("environment");
  expect(job).not.toHaveProperty("if");
  expect(jobs.aggregate.name).toBe("CI aggregate");
  expect(jobs.aggregate.if).toBe("always()");
  expect(jobs.aggregate.needs).toEqual([
    "policy",
    "typescript",
    "codex-native",
    "claude-native",
    "terminal-stress",
    "lifecycle-revisions",
    "clean-install",
    "installed-upgrade",
    "python-services",
    "browser",
    "isolated-verifier",
    "identity",
  ]);
  expect(
    Object.fromEntries(
      jobs.aggregate.needs.map((name) => [name, jobs[name].name]),
    ),
  ).toEqual({
    policy: "Repository policy",
    typescript: "TypeScript (build, type-check, test)",
    "codex-native": "Codex native recovery (${{ matrix.codex }})",
    "claude-native": "Claude Code native contract (${{ matrix.claude }})",
    "terminal-stress": "Terminal stress (Node 22, 2 CPUs, 7 GiB)",
    "lifecycle-revisions": "Pinned lifecycle revisions",
    "clean-install": "Clean installation",
    "installed-upgrade": "Installed previous-version upgrade",
    "python-services": "Python services (pytest)",
    browser: "Browser smoke (desktop and mobile)",
    "isolated-verifier": "Isolated full verifier",
    identity: "Trusted merge identity",
  });
});

it("checks out the selected exact source and records it before locked installation and build", () => {
  const checkout = job.steps.find((candidate) =>
    candidate.uses?.startsWith("actions/checkout@"),
  );
  const node = job.steps.find((candidate) =>
    candidate.uses?.startsWith("actions/setup-node@"),
  );
  expect(checkout.with).toEqual({
    ref: "${{ steps.source.outputs.sha }}",
    "persist-credentials": false,
  });
  expect(node.with["node-version"]).toBe("22.23.1");
  expect(step("Record clean source and build interpreter").run).toContain(
    'test "$(node --version)" = v22.23.1',
  );
  const names = job.steps.map((candidate) => candidate.name ?? candidate.run);
  expect(
    names.indexOf("Record clean source and build interpreter"),
  ).toBeLessThan(names.indexOf("npm ci"));
  expect(names.indexOf("npm ci")).toBeLessThan(names.indexOf("npm run build"));
  expect(names.indexOf("npm run build")).toBeLessThan(
    names.indexOf("Assemble exact unqualified components"),
  );
});

it.each(["pull_request", "push", "workflow_dispatch"])(
  "selects the exact %s source without confusing the merge SHA with PR head",
  (event) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "cloudx-assembly-source-step-"),
    );
    try {
      const output = path.join(directory, "output"),
        environment = path.join(directory, "environment");
      const result = spawnSync(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-euo",
          "pipefail",
          "-c",
          step("Select exact assembly source").run,
        ],
        {
          env: {
            PATH: process.env.PATH,
            GITHUB_EVENT_NAME: event,
            GITHUB_SHA: "a".repeat(40),
            PR_HEAD_SHA: "b".repeat(40),
            GITHUB_OUTPUT: output,
            GITHUB_ENV: environment,
          },
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const selected = (event === "pull_request" ? "b" : "a").repeat(40);
      expect(fs.readFileSync(output, "utf8")).toBe(`sha=${selected}\n`);
      expect(fs.readFileSync(environment, "utf8")).toBe(
        `SOURCE_SHA=${selected}\n`,
      );
    } finally {
      fs.rmSync(directory, { recursive: true });
    }
  },
);

it("the actual workflow shell passes seven ordered assembly arguments and propagates producer failure", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "cloudx-assembly-command-"),
  );
  try {
    const repository = path.join(directory, "source");
    const temporary = path.join(directory, "temporary");
    const output = path.join(temporary, "release-assembly-artifact");
    fs.mkdirSync(path.join(repository, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(temporary, "release-assembly-work"), {
      recursive: true,
    });
    fs.mkdirSync(output);
    const source = '{"kind":"unqualified-assembly-source"}\n';
    fs.writeFileSync(path.join(output, "source.json"), source);
    const producer = path.join(repository, "scripts/assemble-release.mjs");
    fs.writeFileSync(
      producer,
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
    );
    const run = () =>
      spawnSync(
        "bash",
        [
          "--noprofile",
          "--norc",
          "-euo",
          "pipefail",
          "-c",
          step("Assemble exact unqualified components").run,
        ],
        {
          cwd: repository,
          env: {
            PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
            GITHUB_WORKSPACE: repository,
            RUNNER_TEMP: temporary,
            SOURCE_SHA: "a".repeat(40),
          },
          encoding: "utf8",
          timeout: 5000,
        },
      );
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(path.join(output, "assembly.json"), "utf8")),
    ).toEqual([
      repository,
      path.join(temporary, "release-assembly-work"),
      output,
      fs.realpathSync(process.execPath),
      `unqualified-${"a".repeat(40)}`,
      source.trim(),
      pathToFileURL(output + "/").href,
    ]);
    fs.writeFileSync(
      producer,
      'process.stderr.write("assembly stopped\\n"); process.exitCode=17;\n',
    );
    expect(run().status).toBe(17);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});

it("invokes the existing seven-argument producer exactly once and verifies before upload", () => {
  const assemble = step("Assemble exact unqualified components");
  expect(
    assemble.run.match(/node scripts\/assemble-release\.mjs/g),
  ).toHaveLength(1);
  expect(assemble.run).toContain(
    'node scripts/assemble-release.mjs "$GITHUB_WORKSPACE" "$RUNNER_TEMP/release-assembly-work" "$output" "$node_executable" "unqualified-$SOURCE_SHA" "$(cat "$output/source.json")" "$source_url" > "$output/assembly.json"',
  );
  const verify = step("Verify complete unqualified assembly");
  expect(verify.run).toBe(
    'node scripts/ci/release-assembly.mjs verify "$GITHUB_WORKSPACE" "$SOURCE_SHA" "$RUNNER_TEMP/release-assembly-artifact"',
  );
  const upload = step("Retain verified unqualified assembly");
  expect(job.steps.indexOf(assemble)).toBeLessThan(job.steps.indexOf(verify));
  expect(job.steps.indexOf(verify)).toBeLessThan(job.steps.indexOf(upload));
  for (const candidate of job.steps) {
    expect(candidate).not.toHaveProperty("if");
    expect(candidate).not.toHaveProperty("continue-on-error");
  }
  expect(upload.with).toMatchObject({
    name: "unqualified-assembly-linux-x64-${{ steps.source.outputs.sha }}-${{ steps.identity.outputs.tree }}-${{ github.run_attempt }}",
    path: "${{ runner.temp }}/release-assembly-artifact/",
    "if-no-files-found": "error",
  });
  expect(JSON.stringify(job)).not.toMatch(
    /approveRelease|channels\.json|privateKey|secrets\.|systemctl|systemd-run|cloudx-release\.mjs/,
  );
});
