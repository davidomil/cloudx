import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitHubApi } from "./api.mjs";
import { parse } from "yaml";
import { substitute } from "../../ci/local.mjs";
import { validateLanes } from "../../../containers/ci/aggregate.mjs";
import { verificationCommands } from "../../../containers/ci/run.mjs";

import {
  buildCheckExternalId,
  checkRunTargetForPullRequest,
  ciIdentityArtifact,
  createCiIdentityArtifact,
  recordCiIdentity,
  listAllCheckRuns,
  managedIntentSha256,
  mergeIdentityForPullRequest,
  mergeIdentityDifferences,
  parseCheckExternalId,
  validateCiIdentityArtifact,
  verifyCiMergeIdentity,
  SupersededMergeIdentityError,
} from "./check-identity.mjs";

const identity = Object.freeze({
  pullRequest: 42,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  testMergeSha: "c".repeat(40),
  testMergeTreeSha: "d".repeat(40),
  policySha256: "1".repeat(64),
});

describe("canonical v2 merge identity", () => {
  it.each([
    ["ci", {}, {}],
    [
      "review",
      {
        subjectSha256: "2".repeat(64),
        manualReviewRequired: false,
      },
      {
        subjectSha256: "2".repeat(64),
        manualReviewRequired: false,
      },
    ],
    ["merge-intent", { actor: "Maintainer-1" }, { actor: "Maintainer-1" }],
    [
      "protected-intent",
      { actor: "Release-Owner" },
      { actor: "Release-Owner" },
    ],
    [
      "managed-intent",
      { managedSha256: "3".repeat(64) },
      { managedSha256: "3".repeat(64) },
    ],
  ])("round-trips one exact %s external ID", (kind, qualifier, expected) => {
    const externalId = buildCheckExternalId(kind, identity, qualifier);

    expect(parseCheckExternalId(externalId)).toEqual({
      kind,
      identity,
      ...expected,
    });
  });

  it("rejects appended, duplicated, non-canonical, and kind-specific fields", () => {
    const canonical = buildCheckExternalId("ci", identity);

    expect(() => parseCheckExternalId(`${canonical}:actor:abc`)).toThrow(
      /canonical v2/i,
    );
    expect(() =>
      parseCheckExternalId(canonical.replace(":base:", ":base:deadbeef:base:")),
    ).toThrow(/canonical v2/i);
    expect(() =>
      parseCheckExternalId(
        canonical.replace(identity.baseSha, identity.baseSha.toUpperCase()),
      ),
    ).toThrow(/canonical v2/i);
    expect(() =>
      parseCheckExternalId(canonical.replace(":pr:42:", ":pr:042:")),
    ).toThrow(/canonical v2/i);
    expect(() => buildCheckExternalId("review", identity)).toThrow(/subject/i);
    expect(() =>
      buildCheckExternalId("ci", identity, { subjectSha256: "2".repeat(64) }),
    ).toThrow(/does not accept/i);
  });

  it("binds the manual-review disposition into the exact review check identity", () => {
    const automatic = buildCheckExternalId("review", identity, {
      subjectSha256: "2".repeat(64),
      manualReviewRequired: false,
    });
    const manual = buildCheckExternalId("review", identity, {
      subjectSha256: "2".repeat(64),
      manualReviewRequired: true,
    });

    expect(manual).not.toBe(automatic);
    expect(parseCheckExternalId(manual)).toMatchObject({
      manualReviewRequired: true,
    });
    expect(() =>
      parseCheckExternalId(automatic.replace(":manual:not-required", "")),
    ).toThrow(/manual-review disposition|canonical v2/i);
  });

  it("resolves a live test merge only when its parents are the bound base and head", async () => {
    const api = {
      repository: "owner/repo",
      get: vi.fn().mockResolvedValue({
        sha: identity.testMergeSha,
        tree: { sha: identity.testMergeTreeSha },
        parents: [{ sha: identity.baseSha }, { sha: identity.headSha }],
      }),
    };
    const pullRequest = {
      number: identity.pullRequest,
      state: "open",
      merged: false,
      base: {
        ref: "main",
        sha: identity.baseSha,
        repo: { full_name: "owner/repo" },
      },
      head: { sha: identity.headSha },
      mergeable: true,
    };
    api.get
      .mockResolvedValueOnce({
        ref: "refs/pull/42/merge",
        object: { type: "commit", sha: identity.testMergeSha },
      })
      .mockResolvedValueOnce({
        sha: identity.testMergeSha,
        tree: { sha: identity.testMergeTreeSha },
        parents: [{ sha: identity.baseSha }, { sha: identity.headSha }],
      })
      .mockResolvedValueOnce({
        ref: "refs/heads/main",
        object: { type: "commit", sha: identity.baseSha },
      });

    await expect(
      mergeIdentityForPullRequest(api, pullRequest, identity.policySha256),
    ).resolves.toEqual(identity);
    expect(api.get).toHaveBeenCalledWith(
      `/repos/owner/repo/git/commits/${identity.testMergeSha}`,
    );

    api.get
      .mockResolvedValueOnce({
        ref: "refs/pull/42/merge",
        object: { type: "commit", sha: identity.testMergeSha },
      })
      .mockResolvedValueOnce({
        sha: identity.testMergeSha,
        tree: { sha: identity.testMergeTreeSha },
        parents: [{ sha: identity.headSha }, { sha: identity.baseSha }],
      })
      .mockResolvedValueOnce({
        ref: "refs/heads/main",
        object: { type: "commit", sha: identity.baseSha },
      });
    await expect(
      mergeIdentityForPullRequest(api, pullRequest, identity.policySha256),
    ).rejects.toThrow(/parents.*base.*head/i);
  });

  it("targets fork checks at the exact base-repository test merge", () => {
    const pullRequest = {
      number: identity.pullRequest,
      head: { sha: identity.headSha, repo: { full_name: "owner/repo" } },
    };

    expect(
      checkRunTargetForPullRequest(pullRequest, identity, "owner/repo"),
    ).toBe(identity.headSha);
    expect(
      checkRunTargetForPullRequest(
        {
          ...pullRequest,
          head: {
            ...pullRequest.head,
            repo: { full_name: "contributor/fork" },
          },
        },
        identity,
        "owner/repo",
      ),
    ).toBe(identity.testMergeSha);
    expect(() =>
      checkRunTargetForPullRequest(
        { ...pullRequest, head: { sha: identity.headSha, repo: null } },
        identity,
        "owner/repo",
      ),
    ).toThrow(/head repository/i);
  });

  it("validates an exact trusted CI artifact without accepting extra keys", () => {
    const artifact = ciIdentityArtifact({
      repository: "owner/repo",
      workflowRunId: 91,
      workflowRunAttempt: 1,
      ...identity,
    });

    expect(
      validateCiIdentityArtifact(artifact, {
        repository: "owner/repo",
        workflowRunId: 91,
        workflowRunAttempt: 1,
      }),
    ).toEqual({ artifact, identity });
    expect(() =>
      validateCiIdentityArtifact(
        { ...artifact, unexpected: true },
        {
          repository: "owner/repo",
          workflowRunId: 91,
          workflowRunAttempt: 1,
        },
      ),
    ).toThrow(/exact keys/i);
    expect(() =>
      validateCiIdentityArtifact(artifact, {
        repository: "owner/repo",
        workflowRunId: 92,
        workflowRunAttempt: 1,
      }),
    ).toThrow(/workflow run/i);
  });

  it("changes the managed intent digest when any durable authorization field changes", () => {
    const managed = {
      ...identity,
      issue: 7,
      runId: "run-7-1",
      workflowRunId: 99,
      snapshotSha256: "4".repeat(64),
      bundleSha256: "5".repeat(64),
      evidenceSha256: "6".repeat(64),
    };
    const digest = managedIntentSha256(managed);

    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    for (const [field, value] of [
      ["pullRequest", 43],
      ["issue", 8],
      ["runId", "run-7-2"],
      ["workflowRunId", 100],
      ["testMergeTreeSha", "e".repeat(40)],
      ["testMergeSha", "e".repeat(40)],
      ["evidenceSha256", "7".repeat(64)],
    ]) {
      expect(managedIntentSha256({ ...managed, [field]: value })).not.toBe(
        digest,
      );
    }
  });

  it("fails when GitHub cannot prove the complete check-run set", async () => {
    const api = {
      repository: "owner/repo",
      paginate: vi
        .fn()
        .mockResolvedValue(Array.from({ length: 1_000 }, (_, id) => ({ id }))),
    };

    await expect(listAllCheckRuns(api, identity.headSha)).rejects.toThrow(
      /1000-suite completeness limit/i,
    );
    expect(api.paginate).toHaveBeenCalledWith(
      `/repos/owner/repo/commits/${identity.headSha}/check-runs?filter=all`,
      { arrayKey: "check_runs" },
    );
  });
});

const repositories = [];
afterEach(() => {
  for (const directory of repositories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function gitFixture() {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "ci-merge-identity-"),
  );
  repositories.push(directory);
  const git = (...args) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--initial-branch=main");
  git("config", "user.name", "CI identity test");
  git("config", "user.email", "ci-identity@example.invalid");
  const commit = (name) => {
    fs.writeFileSync(path.join(directory, name), name);
    git("add", name);
    git("commit", "-m", name);
    return git("rev-parse", "HEAD");
  };
  const eventBase = commit("initial");
  git("checkout", "-b", "feature");
  const head = commit("feature");
  git("checkout", "main");
  const base = commit("target");
  git("checkout", "--detach", base);
  git("merge", "--no-ff", "feature", "-m", "test merge");
  const merge = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/42/merge", merge);
  const pullRequest = {
    number: 42,
    state: "open",
    merged: false,
    mergeable: true,
    base: { ref: "main", sha: base, repo: { full_name: "owner/repo" } },
    head: { sha: head, repo: { full_name: "contributor/fork" } },
  };
  const api = {
    repository: "owner/repo",
    get: vi.fn(async (route) => {
      if (route === "/repos/owner/repo/pulls/42")
        return structuredClone(pullRequest);
      if (route === "/repos/owner/repo/git/ref/heads/main")
        return {
          ref: "refs/heads/main",
          object: { type: "commit", sha: git("rev-parse", "main") },
        };
      if (route === "/repos/owner/repo/git/ref/pull/42/merge")
        return {
          ref: "refs/pull/42/merge",
          object: {
            type: "commit",
            sha: git("rev-parse", "refs/pull/42/merge"),
          },
        };
      if (route.startsWith("/repos/owner/repo/git/commits/")) {
        const [sha, tree, ...parents] = git(
          "show",
          "--no-patch",
          "--format=%H %T %P",
          route.split("/").at(-1),
        ).split(" ");
        return {
          sha,
          tree: { sha: tree },
          parents: parents.map((sha) => ({ sha })),
        };
      }
      throw new Error(`Unexpected API route ${route}`);
    }),
  };
  const input = {
    api,
    source: directory,
    policySha256: identity.policySha256,
    workflowRunId: 91,
    workflowRunAttempt: 1,
    event: {
      eventName: "pull_request",
      baseRepository: api.repository,
      baseRef: "main",
      baseSha: base,
      headSha: head,
      testMergeSha: merge,
      pullRequest: 42,
    },
  };
  return { git, commit, pullRequest, api, input, base, head, merge, eventBase };
}

async function regeneratedFixture() {
  const f = gitFixture();
  const { artifact } = await createCiIdentityArtifact(f.input);
  const regenerated = f.git(
    "commit-tree",
    artifact.test_merge_tree_sha,
    "-p",
    f.base,
    "-p",
    f.head,
    "-m",
    "regenerated metadata",
  );
  f.git("update-ref", "refs/pull/42/merge", regenerated);
  const current = await mergeIdentityForPullRequest(
    f.api,
    f.pullRequest,
    identity.policySha256,
  );
  const expected = {
    repository: f.api.repository,
    workflowRunId: 91,
    workflowRunAttempt: 1,
  };
  const tested = validateCiIdentityArtifact(artifact, expected).identity;
  f.api.get.mockClear();
  return { ...f, artifact, tested, current, regenerated };
}

describe("CI merge equivalence", () => {
  it.each([false, true])(
    "retains the tested identity after regeneration: %s",
    async (regenerated) => {
      const f = await regeneratedFixture();
      if (!regenerated) f.git("update-ref", "refs/pull/42/merge", f.merge);
      const result = await createCiIdentityArtifact(f.input);
      expect(result.artifact).toEqual(f.artifact);
      expect(result.reconciliation.state).toBe("current");
      expect(result.reconciliation.equivalentMergeSha ?? null).toBe(
        regenerated ? f.regenerated : null,
      );
      for (const sha of new Set([
        f.merge,
        regenerated ? f.regenerated : f.merge,
      ]))
        expect(f.api.get).toHaveBeenCalledWith(
          `/repos/owner/repo/git/commits/${sha}`,
        );
    },
  );

  it.each([
    ["pullRequest", 43],
    ["baseSha", "e".repeat(40)],
    ["headSha", "e".repeat(40)],
    ["testMergeTreeSha", "e".repeat(40)],
    ["policySha256", "e".repeat(64)],
  ])(
    "rejects a changed %s even with the same claimed tree",
    async (field, value) => {
      const f = await regeneratedFixture();
      await expect(
        verifyCiMergeIdentity({
          ...f,
          current: { ...f.current, [field]: value },
        }),
      ).rejects.toMatchObject({
        code: "SUPERSEDED_MERGE_IDENTITY",
        observed: { differences: expect.arrayContaining([field]) },
      });
      expect(f.api.get).not.toHaveBeenCalled();
    },
  );

  it("rejects changed controller bytes with the same ordered parents", async () => {
    const f = await regeneratedFixture();
    fs.writeFileSync(
      path.join(f.input.source, "controller.mjs"),
      "changed controller\n",
    );
    f.git("add", "controller.mjs");
    const changedTree = f.git("write-tree");
    const changedMerge = f.git(
      "commit-tree",
      changedTree,
      "-p",
      f.base,
      "-p",
      f.head,
      "-m",
      "changed controller",
    );
    f.git("update-ref", "refs/pull/42/merge", changedMerge);
    await expect(createCiIdentityArtifact(f.input)).rejects.toMatchObject({
      code: "SUPERSEDED_MERGE_IDENTITY",
      observed: { differences: ["testMergeSha", "testMergeTreeSha"] },
    });
  });

  it.each(["tested", "current"])(
    "requires complete %s Git proof",
    async (side) => {
      const f = await regeneratedFixture();
      const get = f.api.get;
      for (const fault of [
        "unavailable",
        "missing",
        "sha",
        "tree",
        "parents",
        "order",
        "base",
        "head",
        "extra",
        "empty",
      ]) {
        f.api.get = vi.fn(async (route) => {
          const commit = await get(route);
          if (!route.endsWith(`/git/commits/${f[side].testMergeSha}`))
            return commit;
          if (fault === "unavailable") throw new Error("Git proof unavailable");
          if (fault === "missing") return null;
          if (fault === "sha") commit.sha = f.base;
          if (fault === "tree")
            commit.tree.sha = f.git("rev-parse", "main^{tree}");
          if (fault === "parents") commit.parents = {};
          if (fault === "order") commit.parents.reverse();
          if (fault === "base") commit.parents[0].sha = f.eventBase;
          if (fault === "head") commit.parents[1].sha = f.eventBase;
          if (fault === "extra") commit.parents.push({ sha: f.eventBase });
          if (fault === "empty") delete commit.parents;
          return commit;
        });
        await expect(
          verifyCiMergeIdentity(f),
          `${side} ${fault}`,
        ).rejects.toThrow(/Git proof unavailable|independently verified/);
      }
    },
  );

  it("records an equivalent merge separately and retains the tested SHA in files and outputs", async () => {
    const f = await regeneratedFixture();
    const files = {
      artifactFile: path.join(f.input.source, "identity.json"),
      reconciliationFile: path.join(f.input.source, "reconciliation.json"),
      githubOutput: path.join(f.input.source, "github-output"),
    };
    await recordCiIdentity({ ...f.input, ...files });
    expect(JSON.parse(fs.readFileSync(files.artifactFile))).toEqual(f.artifact);
    expect(JSON.parse(fs.readFileSync(files.reconciliationFile))).toMatchObject(
      {
        state: "current",
        tested: f.tested,
        current: f.current,
        equivalentMergeSha: f.regenerated,
      },
    );
    expect(fs.readFileSync(files.githubOutput, "utf8")).toBe(
      "identity-state=current\n",
    );
    expect(f.git("rev-parse", "HEAD")).toBe(f.merge);
  });

  it("publishes no artifact or passing output when the tested Git proof is unavailable", async () => {
    const f = await regeneratedFixture();
    const get = f.api.get;
    f.api.get = async (route) => {
      if (route.endsWith(`/git/commits/${f.merge}`))
        throw new Error("Git proof unavailable");
      return get(route);
    };
    const files = {
      artifactFile: path.join(f.input.source, "identity.json"),
      reconciliationFile: path.join(f.input.source, "reconciliation.json"),
      githubOutput: path.join(f.input.source, "github-output"),
    };
    await expect(recordCiIdentity({ ...f.input, ...files })).rejects.toThrow(
      "Git proof unavailable",
    );
    expect(fs.existsSync(files.artifactFile)).toBe(false);
    expect(fs.existsSync(files.githubOutput)).toBe(false);
    expect(JSON.parse(fs.readFileSync(files.reconciliationFile))).toMatchObject(
      { state: "rejected" },
    );
  });

  it.each(["current", "superseded", "pending", "rejected"])(
    "feeds the actual workflow gates from %s producer output",
    async (state) => {
      const f = await regeneratedFixture();
      if (state === "superseded")
        f.git("update-ref", "refs/heads/main", f.eventBase);
      if (state === "pending") f.pullRequest.mergeable = null;
      if (state === "rejected") f.input.event.headSha = f.base;
      const workflow = parse(
        fs.readFileSync(
          new URL("../../../.github/workflows/ci.yml", import.meta.url),
          "utf8",
        ),
      );
      const identityJob = workflow.jobs.identity;
      const record = identityJob.steps.find((step) => step.id === "record");
      expect(record.env.GITHUB_SHA).toBe("${{ github.sha }}");
      expect(record.env.CI_SOURCE_DIRECTORY).toBe("../source");
      expect(record["working-directory"]).toBe("controller");
      expect(record.run).toContain(
        "node scripts/ai-change/github/check-identity.mjs create-ci-artifact",
      );
      const controller = path.join(f.input.source, "controller");
      const files = {
        artifactFile: path.resolve(controller, record.env.CI_IDENTITY_OUTPUT),
        reconciliationFile: path.resolve(
          controller,
          record.env.CI_RECONCILIATION_OUTPUT,
        ),
        githubOutput: path.join(f.input.source, "github-output"),
      };
      fs.mkdirSync(path.dirname(files.artifactFile), { recursive: true });
      const operation = recordCiIdentity({ ...f.input, ...files });
      if (state === "rejected") await expect(operation).rejects.toThrow();
      else await operation;
      const output = fs.existsSync(files.githubOutput)
        ? fs.readFileSync(files.githubOutput, "utf8")
        : "";
      const identityState = output.trim().split("=")[1] ?? "";
      expect(JSON.parse(fs.readFileSync(files.reconciliationFile)).state).toBe(
        state,
      );
      expect(identityState).toBe(state === "rejected" ? "" : state);
      expect(identityJob.outputs["identity-state"]).toBe(
        "${{ steps.record.outputs.identity-state }}",
      );
      const upload = identityJob.steps.find(
        (step) => step.with?.name === "cloudx-ci-identity-v2",
      );
      expect(upload.if).toBe(
        "steps.record.outputs.identity-state == 'current'",
      );
      expect(fs.existsSync(files.artifactFile)).toBe(state === "current");
      if (state === "current")
        expect(JSON.parse(fs.readFileSync(files.artifactFile))).toEqual(
          f.artifact,
        );
      const gate = workflow.jobs.aggregate.steps[0];
      expect(gate.env.IDENTITY_STATE).toBe(
        "${{ needs.identity.outputs.identity-state }}",
      );
      const results = Object.fromEntries(
        Object.keys(gate.env)
          .filter((name) => name.endsWith("_RESULT"))
          .map((name) => [name, "success"]),
      );
      const runGate = (overrides = {}) =>
        spawnSync("bash", ["-e", "-c", gate.run], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            ...results,
            WORKFLOW_EVENT: "pull_request",
            IDENTITY_STATE: identityState,
            IDENTITY_RESULT: state === "rejected" ? "failure" : "success",
            ...overrides,
          },
        });
      expect(runGate().status).toBe(state === "current" ? 0 : 1);
      if (state === "current") {
        expect(runGate({ POLICY_RESULT: "failure" }).status).toBe(1);
        expect(runGate({ IDENTITY_RESULT: "skipped" }).status).toBe(1);
      }
      for (const held of ["superseded", "pending"])
        expect(workflow.jobs[`${held}-identity`].if).toBe(
          `needs.identity.outputs.identity-state == '${held}'`,
        );
    },
  );

  it("keeps actual workflow artifact selectors and command evidence bound to the tested revision", async () => {
    const f = await regeneratedFixture();
    const { artifact, reconciliation } = await createCiIdentityArtifact(
      f.input,
    );
    expect(reconciliation.equivalentMergeSha).toBe(f.regenerated);
    const workflow = parse(
      fs.readFileSync(
        new URL("../../../.github/workflows/ci.yml", import.meta.url),
        "utf8",
      ),
    );
    for (const name of ["identity", "isolated-lanes", "coverage-merge"]) {
      const checkouts = workflow.jobs[name].steps.filter((step) =>
        step.uses?.startsWith("actions/checkout@"),
      );
      expect(checkouts.map((step) => step.with.path)).toEqual([
        "controller",
        "source",
      ]);
      for (const step of checkouts)
        expect(
          substitute(step.with.ref, { sha: artifact.test_merge_sha }),
        ).toBe(f.merge);
    }
    for (const name of [
      "isolated-lanes",
      "coverage-merge",
      "isolated-verifier",
    ]) {
      for (const step of workflow.jobs[name].steps) {
        if (/^actions\/(?:upload|download)-artifact@/.test(step.uses ?? "")) {
          const selector = substitute(step.with.name ?? step.with.pattern, {
            sha: artifact.test_merge_sha,
            lane: "static",
          });
          expect(selector.endsWith(`-${f.merge}`)).toBe(true);
          expect(selector).not.toContain(f.regenerated);
        }
        if (step.run?.includes("aggregate.mjs")) {
          const command = substitute(step.run, {
            sha: artifact.test_merge_sha,
          });
          expect(command).toContain(`"${f.merge}"`);
          expect(command).not.toContain(f.regenerated);
        }
      }
    }
    const tree = "1".repeat(64);
    const evidence = [
      {
        kind: "managed-container-verification",
        lane: "static",
        verdict: "passed",
        candidate_sha: f.merge,
        tree_sha256_before: tree,
        tree_sha256_after: tree,
        commands: verificationCommands("static").map(({ command, args }) => ({
          command: [command, ...args].join(" "),
          exit_code: 0,
          tree_sha256_before: tree,
          tree_sha256_after: tree,
        })),
      },
    ];
    expect(
      validateLanes(evidence, artifact.test_merge_sha, ["static"]),
    ).toMatchObject({ candidate_sha: f.merge });
    expect(() => validateLanes(evidence, f.regenerated, ["static"])).toThrow(
      "another candidate",
    );
    expect(() =>
      validateLanes(
        [{ ...evidence[0], candidate_sha: f.regenerated }],
        artifact.test_merge_sha,
        ["static"],
      ),
    ).toThrow("another candidate");
  });
});

describe("exact test-merge reconciliation with real Git commits", () => {
  it("records the exact merge through the pinned 2026 API without the removed PR merge SHA field", async () => {
    const f = gitFixture();
    expect(f.pullRequest).not.toHaveProperty("merge_commit_sha");
    const fetchImpl = vi.fn(async (url, options) => {
      expect(options.method).toBe("GET");
      expect(options.headers["x-github-api-version"]).toBe("2026-03-10");
      return Response.json(await f.api.get(new URL(url).pathname));
    });
    const api = createGitHubApi({
      token: "test-token",
      repository: f.api.repository,
      fetchImpl,
    });

    const result = await createCiIdentityArtifact({ ...f.input, api });

    expect(result.artifact).toMatchObject({
      base_sha: f.base,
      head_sha: f.head,
      test_merge_sha: f.merge,
    });
    expect(
      fetchImpl.mock.calls.map(([url]) => new URL(url).pathname),
    ).toContain("/repos/owner/repo/git/ref/pull/42/merge");
  });

  it.each([false, true])(
    "binds artifact and downstream authorization to the tested parents (stale event: %s)",
    async (staleEvent) => {
      const f = gitFixture();
      if (staleEvent) {
        f.input.event.baseSha = f.eventBase;
        f.pullRequest.base.sha = f.eventBase;
      }
      const result = await createCiIdentityArtifact(f.input);
      const { identity: tested } = validateCiIdentityArtifact(result.artifact, {
        repository: f.api.repository,
        workflowRunId: 91,
        workflowRunAttempt: 1,
      });
      const live = await mergeIdentityForPullRequest(
        f.api,
        f.pullRequest,
        identity.policySha256,
      );
      expect(mergeIdentityDifferences(tested, live)).toEqual([]);
      expect(tested).toMatchObject({
        baseSha: f.base,
        headSha: f.head,
        testMergeSha: f.merge,
        testMergeTreeSha: f.git("rev-parse", "HEAD^{tree}"),
      });
      expect(result.reconciliation).toEqual({
        state: "current",
        eventBaseSha: f.input.event.baseSha,
        testedBaseSha: f.base,
        eventBaseReconciled: staleEvent,
      });
      const changedPolicy = await mergeIdentityForPullRequest(
        f.api,
        f.pullRequest,
        "2".repeat(64),
      );
      expect(mergeIdentityDifferences(tested, changedPolicy)).toEqual([
        "policySha256",
      ]);
    },
  );

  it("refuses authorization after target movement and never schedules repeated stale processing", async () => {
    const f = gitFixture();
    f.api.post = vi.fn();
    const { artifact } = await createCiIdentityArtifact(f.input);
    f.git("checkout", "main");
    const nextBase = f.commit("later-target");
    f.git("checkout", "--detach", f.merge);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(createCiIdentityArtifact(f.input)).rejects.toMatchObject({
        code: "SUPERSEDED_MERGE_IDENTITY",
        reason: "target_moved",
        observed: {
          testedBaseSha: artifact.base_sha,
          currentBaseSha: nextBase,
        },
      });
      await expect(
        mergeIdentityForPullRequest(
          f.api,
          f.pullRequest,
          identity.policySha256,
        ),
      ).rejects.toBeInstanceOf(SupersededMergeIdentityError);
    }
    expect(f.api.post).not.toHaveBeenCalled();
  });

  it("classifies a later PR head and regenerated test merge as superseded", async () => {
    const f = gitFixture();
    f.git("checkout", "feature");
    f.pullRequest.head.sha = f.commit("later-feature");
    f.git("checkout", "--detach", f.base);
    f.git("merge", "--no-ff", "feature", "-m", "new test merge");
    f.git("update-ref", "refs/pull/42/merge", f.git("rev-parse", "HEAD"));
    f.git("checkout", "--detach", f.merge);
    await expect(createCiIdentityArtifact(f.input)).rejects.toMatchObject({
      code: "SUPERSEDED_MERGE_IDENTITY",
      reason: "head_moved",
      observed: {
        currentHeadSha: f.pullRequest.head.sha,
        tested: { headSha: f.head },
      },
    });
  });

  it("classifies head movement before GitHub finishes regenerating its merge", async () => {
    const f = gitFixture();
    f.git("checkout", "feature");
    f.pullRequest.head.sha = f.commit("pending-feature");
    f.pullRequest.merge_commit_sha = null;
    f.pullRequest.mergeable = null;
    f.git("checkout", "--detach", f.merge);
    await expect(createCiIdentityArtifact(f.input)).rejects.toMatchObject({
      code: "SUPERSEDED_MERGE_IDENTITY",
      reason: "head_moved",
    });
  });

  it.each(["previous", "missing"])(
    "records moved main as superseded while the merge is pending with a %s SHA",
    async (mergeSha) => {
      const f = gitFixture();
      f.api.post = vi.fn();
      f.git("checkout", "main");
      const currentBaseSha = f.commit("pending-target");
      f.git("checkout", "--detach", f.merge);
      f.pullRequest.mergeable = null;
      f.pullRequest.merge_commit_sha = mergeSha === "previous" ? f.merge : null;

      for (let attempt = 1; attempt <= 2; attempt++) {
        const artifactFile = path.join(
          f.input.source,
          `identity-${attempt}.json`,
        );
        const reconciliationFile = path.join(
          f.input.source,
          `reconciliation-${attempt}.json`,
        );
        const githubOutput = path.join(
          f.input.source,
          `github-output-${attempt}`,
        );
        const result = await recordCiIdentity({
          ...f.input,
          workflowRunAttempt: attempt,
          artifactFile,
          reconciliationFile,
          githubOutput,
        });

        expect(result.reconciliation).toMatchObject({
          state: "superseded",
          code: "SUPERSEDED_MERGE_IDENTITY",
          reason: "target_moved",
          observed: {
            testedBaseSha: f.base,
            currentBaseSha,
            headSha: f.head,
            testMergeSha: f.merge,
          },
        });
        expect(JSON.parse(fs.readFileSync(reconciliationFile, "utf8"))).toEqual(
          result.reconciliation,
        );
        expect(fs.readFileSync(githubOutput, "utf8")).toBe(
          "identity-state=superseded\n",
        );
        expect(fs.existsSync(artifactFile)).toBe(false);
      }
      expect(
        f.api.get.mock.calls.some(([route]) => route.includes("/git/commits/")),
      ).toBe(false);
      expect(f.api.post).not.toHaveBeenCalled();
    },
  );

  it.each(["previous", "missing"])(
    "records pending without authorization for a %s SHA until merge metadata is complete",
    async (mergeSha) => {
      const f = gitFixture();
      f.pullRequest.mergeable = null;
      f.pullRequest.merge_commit_sha = mergeSha === "previous" ? f.merge : null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const artifactFile = path.join(
          f.input.source,
          `identity-${attempt}.json`,
        );
        const reconciliationFile = path.join(
          f.input.source,
          `reconciliation-${attempt}.json`,
        );
        const githubOutput = path.join(
          f.input.source,
          `github-output-${attempt}`,
        );
        const result = await recordCiIdentity({
          ...f.input,
          workflowRunAttempt: attempt,
          artifactFile,
          reconciliationFile,
          githubOutput,
        });
        expect(result.reconciliation).toMatchObject({
          state: "pending",
          code: "PENDING_MERGE_IDENTITY",
          reason: "mergeability_pending",
          observed: { currentBaseSha: f.base, currentHeadSha: f.head },
        });
        expect(JSON.parse(fs.readFileSync(reconciliationFile, "utf8"))).toEqual(
          result.reconciliation,
        );
        expect(fs.existsSync(artifactFile)).toBe(false);
        expect(fs.readFileSync(githubOutput, "utf8")).toBe(
          "identity-state=pending\n",
        );
      }
      expect(f.api.get).not.toHaveBeenCalledWith(
        "/repos/owner/repo/git/ref/pull/42/merge",
      );
      f.pullRequest.mergeable = true;
      delete f.pullRequest.merge_commit_sha;
      const current = await createCiIdentityArtifact(f.input);
      expect(current.reconciliation.state).toBe("current");
      expect(current.artifact).toMatchObject({
        base_sha: f.base,
        head_sha: f.head,
        test_merge_sha: f.merge,
      });
    },
  );

  it.each([false, undefined])(
    "requires confirmed mergeability rather than inferring pending from mergeable=%s",
    async (mergeable) => {
      const f = gitFixture();
      f.pullRequest.mergeable = mergeable;
      f.pullRequest.merge_commit_sha = null;
      const artifactFile = path.join(f.input.source, "identity.json");
      const reconciliationFile = path.join(
        f.input.source,
        "reconciliation.json",
      );
      const githubOutput = path.join(f.input.source, "github-output");
      await expect(
        recordCiIdentity({
          ...f.input,
          artifactFile,
          reconciliationFile,
          githubOutput,
        }),
      ).rejects.toThrow(/not currently mergeable/);
      expect(JSON.parse(fs.readFileSync(reconciliationFile, "utf8"))).toEqual({
        state: "rejected",
        code: "INVALID_MERGE_IDENTITY",
      });
      expect(fs.existsSync(artifactFile)).toBe(false);
      expect(fs.existsSync(githubOutput)).toBe(false);
    },
  );

  it("accepts a regenerated CI merge while generic identities remain exact", async () => {
    const f = gitFixture();
    const { artifact } = await createCiIdentityArtifact(f.input);
    const regeneratedMerge = f.git(
      "commit-tree",
      f.git("rev-parse", "HEAD^{tree}"),
      "-p",
      f.base,
      "-p",
      f.head,
      "-m",
      "regenerated merge",
    );
    f.git("update-ref", "refs/pull/42/merge", regeneratedMerge);
    const current = await mergeIdentityForPullRequest(
      f.api,
      f.pullRequest,
      identity.policySha256,
    );
    expect(
      mergeIdentityDifferences(
        validateCiIdentityArtifact(artifact, {
          repository: f.api.repository,
          workflowRunId: 91,
          workflowRunAttempt: 1,
        }).identity,
        current,
      ),
    ).toEqual(["testMergeSha"]);
    const result = await createCiIdentityArtifact(f.input);
    expect(result.artifact).toEqual(artifact);
    expect(result.reconciliation).toMatchObject({
      state: "current",
      equivalentMergeSha: regeneratedMerge,
      tested: { testMergeSha: f.merge },
      current: { testMergeSha: regeneratedMerge },
    });
    expect(buildCheckExternalId("ci", current)).not.toBe(
      buildCheckExternalId(
        "ci",
        validateCiIdentityArtifact(artifact, {
          repository: f.api.repository,
          workflowRunId: 91,
          workflowRunAttempt: 1,
        }).identity,
      ),
    );
  });

  it.each(["current", "superseded", "rejected"])(
    "records %s diagnostics and only emits a current identity artifact",
    async (state) => {
      const f = gitFixture();
      const artifactFile = path.join(f.input.source, "identity.json");
      const reconciliationFile = path.join(
        f.input.source,
        "reconciliation.json",
      );
      const githubOutput = path.join(f.input.source, "github-output");
      if (state === "superseded") {
        f.git("checkout", "main");
        f.commit("next-target");
        f.git("checkout", "--detach", f.merge);
      }
      if (state === "rejected") f.input.event.headSha = f.base;
      const operation = recordCiIdentity({
        ...f.input,
        artifactFile,
        reconciliationFile,
        githubOutput,
      });
      if (state === "rejected")
        await expect(operation).rejects.toThrow("exact GitHub test merge");
      else await operation;
      expect(
        JSON.parse(fs.readFileSync(reconciliationFile, "utf8")).state,
      ).toBe(state);
      expect(fs.existsSync(artifactFile)).toBe(state === "current");
      if (state === "current") {
        expect(JSON.parse(fs.readFileSync(artifactFile, "utf8"))).toMatchObject(
          { base_sha: f.base, head_sha: f.head, test_merge_sha: f.merge },
        );
      }
      if (state === "rejected") expect(fs.existsSync(githubOutput)).toBe(false);
      else
        expect(fs.readFileSync(githubOutput, "utf8")).toBe(
          `identity-state=${state}\n`,
        );
    },
  );

  it.each([
    "wrong repository",
    "wrong target",
    "wrong event repository",
    "wrong event target",
    "wrong target reference",
    "noncommit target",
    "wrong merge reference",
    "noncommit merge reference",
    "missing merge reference SHA",
    "wrong API commit",
    "substituted head",
    "substituted merge",
    "reversed parents",
    "extra parent",
    "wrong tree",
  ])("rejects %s", async (scenario) => {
    const f = gitFixture();
    if (scenario === "wrong repository")
      f.pullRequest.base.repo.full_name = "other/repo";
    if (scenario === "wrong target") f.pullRequest.base.ref = "release";
    if (scenario === "wrong event repository")
      f.input.event.baseRepository = "other/repo";
    if (scenario === "wrong event target") f.input.event.baseRef = "release";
    if (
      [
        "wrong target reference",
        "noncommit target",
        "wrong merge reference",
        "noncommit merge reference",
        "missing merge reference SHA",
        "wrong API commit",
      ].includes(scenario)
    ) {
      const get = f.api.get;
      f.api.get = async (route) => {
        const result = await get(route);
        if (route.endsWith("/git/ref/heads/main")) {
          if (scenario === "wrong target reference")
            return { ...result, ref: "refs/heads/release" };
          if (scenario === "noncommit target")
            return { ...result, object: { ...result.object, type: "tag" } };
        }
        if (route.endsWith("/git/ref/pull/42/merge")) {
          if (scenario === "wrong merge reference")
            return { ...result, ref: "refs/pull/43/merge" };
          if (scenario === "noncommit merge reference")
            return { ...result, object: { ...result.object, type: "tag" } };
          if (scenario === "missing merge reference SHA")
            return { ...result, object: { type: "commit" } };
        }
        if (scenario === "wrong API commit" && route.includes("/git/commits/"))
          return { ...result, sha: f.base };
        return result;
      };
    }
    if (scenario === "substituted head") f.input.event.headSha = f.base;
    if (scenario === "substituted merge") f.input.event.testMergeSha = f.base;
    if (scenario === "reversed parents" || scenario === "extra parent") {
      const parents =
        scenario === "reversed parents"
          ? [f.head, f.base]
          : [f.base, f.head, f.eventBase];
      const invalidMerge = f.git(
        "commit-tree",
        f.git("rev-parse", "HEAD^{tree}"),
        ...parents.flatMap((sha) => ["-p", sha]),
        "-m",
        scenario,
      );
      f.input.event.testMergeSha = invalidMerge;
      f.git("update-ref", "refs/pull/42/merge", invalidMerge);
      f.git("checkout", "--detach", invalidMerge);
    }
    if (scenario === "wrong tree") {
      const get = f.api.get;
      f.api.get = async (route) => {
        const result = await get(route);
        return route.includes("/git/commits/")
          ? { ...result, tree: { sha: f.git("rev-parse", "main^{tree}") } }
          : result;
      };
    }
    await expect(createCiIdentityArtifact(f.input)).rejects.toThrow();
  });
});
