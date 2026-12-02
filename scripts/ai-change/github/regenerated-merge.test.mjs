import { createHash } from "node:crypto";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createCiIdentityArtifact } from "./check-identity.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

const incident = JSON.parse(
  fs.readFileSync(
    new URL("./fixtures/regenerated-merge-351.json", import.meta.url),
  ),
);
const { tested, current } = incident.reconciliation.observed;

describe("PR #350 retained synthetic merge regeneration", () => {
  it("retains the real Git object identities rather than inventing equivalent SHAs", () => {
    for (const commit of incident.commits) {
      const [headers, message] = commit.verification.payload.split("\n\n");
      const signature = commit.verification.signature.replaceAll("\n", "\n ");
      const bytes = `${headers}\ngpgsig ${signature}\n\n${message}`;
      expect(
        createHash("sha1")
          .update(`commit ${Buffer.byteLength(bytes)}\0${bytes}`)
          .digest("hex"),
      ).toBe(commit.sha);
    }
    expect(incident.reconciliation).toMatchObject({
      state: "superseded",
      code: "SUPERSEDED_MERGE_IDENTITY",
      observed: { differences: ["testMergeSha"] },
    });
  });

  it("accepts the retained metadata-only regeneration without relabeling the tested checkout", async () => {
    const pullRequest = {
      number: tested.pullRequest,
      state: "open",
      merged: false,
      mergeable: true,
      base: {
        ref: "main",
        sha: tested.baseSha,
        repo: { full_name: "davidomil/cloudx" },
      },
      head: { sha: tested.headSha },
    };
    const api = {
      repository: "davidomil/cloudx",
      get: vi.fn(async (route) => {
        if (route.endsWith(`/pulls/${tested.pullRequest}`)) return pullRequest;
        if (route.endsWith("/git/ref/heads/main"))
          return {
            ref: "refs/heads/main",
            object: { type: "commit", sha: tested.baseSha },
          };
        if (route.endsWith(`/git/ref/pull/${tested.pullRequest}/merge`))
          return {
            ref: `refs/pull/${tested.pullRequest}/merge`,
            object: { type: "commit", sha: current.testMergeSha },
          };
        const commit = incident.commits.find((commit) =>
          route.endsWith(`/git/commits/${commit.sha}`),
        );
        if (commit) return commit;
        throw new Error(`Unexpected GitHub route ${route}`);
      }),
    };
    execFileSync.mockImplementation((_command, args) => {
      const operation = args.slice(2).join(" ");
      if (operation === "rev-parse HEAD") return tested.testMergeSha;
      if (operation === "rev-parse HEAD^{tree}") return tested.testMergeTreeSha;
      if (operation === "rev-list --parents -n 1 HEAD")
        return `${tested.testMergeSha} ${tested.baseSha} ${tested.headSha}`;
      throw new Error(`Unexpected Git command ${operation}`);
    });

    const result = await createCiIdentityArtifact({
      api,
      source: "/retained-checkout",
      event: {
        eventName: "pull_request",
        baseRef: "main",
        baseRepository: api.repository,
        pullRequest: tested.pullRequest,
        baseSha: tested.baseSha,
        headSha: tested.headSha,
        testMergeSha: tested.testMergeSha,
      },
      policySha256: tested.policySha256,
      workflowRunId: 46940412862,
      workflowRunAttempt: 1,
    });

    expect(result.artifact.test_merge_sha).toBe(tested.testMergeSha);
    expect(result.reconciliation).toMatchObject({
      state: "current",
      equivalentMergeSha: current.testMergeSha,
    });
  });
});
