import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";

const { jobs } = parseDocument(
  fs.readFileSync(".github/workflows/ci.yml", "utf8"),
).toJS();
const aggregate = jobs.aggregate;
const gate = aggregate.steps.find(
  (step) => step.name === "Require every merge gate",
);
const requiredResults = {
  policy: "POLICY_RESULT",
  typescript: "TYPESCRIPT_RESULT",
  "codex-native": "CODEX_NATIVE_RESULT",
  "claude-native": "CLAUDE_NATIVE_RESULT",
  "terminal-stress": "TERMINAL_STRESS_RESULT",
  "lifecycle-revisions": "LIFECYCLE_REVISIONS_RESULT",
  "clean-install": "CLEAN_INSTALL_RESULT",
  "installed-upgrade": "INSTALLED_UPGRADE_RESULT",
  "python-services": "PYTHON_RESULT",
  browser: "BROWSER_RESULT",
  "isolated-verifier": "ISOLATED_VERIFIER_RESULT",
  identity: "IDENTITY_RESULT",
};

function runGate({
  event = "pull_request",
  identityState = "current",
  results = {},
} = {}) {
  const values = {
    "github.event_name": event,
    "needs.identity.outputs.identity-state": identityState,
  };
  for (const job of aggregate.needs) {
    values[`needs.${job}.result`] = Object.hasOwn(results, job)
      ? results[job]
      : job === "identity" && event !== "pull_request"
        ? "skipped"
        : "success";
  }
  const env = Object.fromEntries(
    Object.entries(gate.env).map(([name, expression]) => {
      const reference = expression.match(/^\$\{\{ (.+) \}\}$/)[1];
      return [name, values[reference] ?? ""];
    }),
  );
  return spawnSync(
    "bash",
    ["--noprofile", "--norc", "-euo", "pipefail", "-c", gate.run],
    {
      env: {
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
        ...env,
      },
      encoding: "utf8",
      timeout: 5_000,
    },
  );
}

describe("required CI aggregate", () => {
  it("keeps its required-check name and runs after unsuccessful dependencies", () => {
    expect(aggregate.name).toBe("CI aggregate");
    expect(aggregate.if).toBe("always()");
  });

  it.each(Object.entries(requiredResults))(
    "waits for %s and validates its result through %s",
    (job, variable) => {
      expect(jobs).toHaveProperty(job);
      expect(aggregate.needs).toContain(job);
      expect(gate.env[variable]).toBe(`\${{ needs.${job}.result }}`);
    },
  );

  it("keeps conditional merge-identity alternatives outside the required gate", () => {
    for (const job of ["pending-identity", "superseded-identity"]) {
      expect(aggregate.needs).not.toContain(job);
      expect(Object.values(gate.env)).not.toContain(
        `\${{ needs.${job}.result }}`,
      );
    }
  });

  it.each(["pull_request", "push", "workflow_dispatch"])(
    "accepts successful gates and the expected identity result on %s",
    (event) => {
      const result = runGate({
        event,
        identityState: event === "pull_request" ? "current" : "",
      });
      expect(result.status, result.stderr).toBe(0);
    },
  );

  describe.each(
    Object.entries(requiredResults).filter(([job]) => job !== "identity"),
  )("%s result validation", (job, variable) => {
    it.each(["failure", "cancelled", "skipped", "", undefined])(
      "rejects %s while every other gate succeeds",
      (value) => {
        const result = runGate({ results: { [job]: value } });
        expect(result.status, result.stderr).toBe(1);
        expect(result.stderr).toContain(
          `${variable} was ${value ?? ""}; expected success`,
        );
      },
    );
  });

  it.each(["failure", "cancelled", "skipped", "", undefined])(
    "rejects an unsuccessful or missing PR identity result (%s)",
    (identity) => {
      const result = runGate({ results: { identity } });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("IDENTITY_RESULT was");
    },
  );

  it.each(["pending", "superseded", ""])(
    "rejects a successful PR identity job without current merge identity (%s)",
    (identityState) => {
      const result = runGate({ identityState });
      expect(result.status, result.stderr).toBe(1);
    },
  );

  it.each(["push", "workflow_dispatch"])(
    "requires the intentionally skipped identity result on %s",
    (event) => {
      const result = runGate({ event, results: { identity: "success" } });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        "IDENTITY_RESULT was success; expected skipped",
      );
    },
  );
});
