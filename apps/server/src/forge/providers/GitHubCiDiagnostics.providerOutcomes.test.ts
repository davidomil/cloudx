import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ForgeChangeRequest, ForgeRepository } from "@cloudx/shared";
import { createForgeProvider, ForgeCredentials } from "./index.js";

const source = "a".repeat(40);
const target = "b".repeat(40);
const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" };
const change: ForgeChangeRequest = {
  number: 7, title: "Fix tests", body: "", url: "https://github.com/owner/repo/pull/7", state: "open", author: "worker",
  labels: [], updatedAt: "2026-11-30T00:00:00Z", headSha: source, headBranch: "fix", baseBranch: "main", baseSha: target,
  targetHeadSha: target, draft: false, approved: false, reviewReady: true, mergeable: false, unresolvedDiscussions: 0,
  requiresBaseUpdate: false, merged: false, linkedIssues: [], comments: [], checks: { state: "failed", url: "https://github.com/owner/repo/pull/7/checks" },
};
const setup = { name: "Free unused runner SDKs before building the verifier", number: 3, status: "completed", conclusion: "timed_out" };
const testStep = { name: "Run with no network and read-only source", number: 4, status: "completed", conclusion: "failure" };
const assertion = 'AssertionError: expected { "jobId": "521", "runId": "999", "runAttempt": 9, "name": "Isolated verifier (browser-1)", "failedStep": { "number": 3, "conclusion": "timed_out" }, "log": "##[error]The action \'Free unused runner SDKs before building the verifier\' has timed out after 5 minutes." } to equal {}\nTests: 1 failed\n';
const checkout = `Syncing repository: owner/repo\n[command]/usr/bin/git log -1 --format=%H\n${source}\n`;
const run = {
  event: "push", id: 100, run_attempt: 2, head_sha: source, status: "completed", conclusion: "failure", repository: { full_name: "owner/repo" },
  pull_requests: [{ number: 7, head: { sha: source }, base: { sha: target } }], workflow_id: 19, path: ".github/workflows/ci.yml",
};
const job = {
  id: 501, run_id: 100, run_attempt: 2, name: "Isolated verifier (coverage-4)", status: "completed", conclusion: "failure", head_sha: source,
  check_run_url: "https://api.github.com/repos/owner/repo/check-runs/901",
  html_url: "https://github.com/owner/repo/actions/runs/100/job/501",
};

function fixture(options: {
  steps?: Record<string, unknown>[];
  log?: string;
  finalSteps?: Record<string, unknown>[];
  finalWorkflow?: Record<string, unknown>;
  jobConclusion?: string;
} = {}) {
  let runsRead = 0;
  let jobsRead = 0;
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname === "/graphql") return Response.json({ data: { repository: { pullRequest: {
      number: 7, state: "OPEN", headRefOid: source, baseRefOid: target, headRefName: "fix", baseRefName: "main",
      headRef: { target: { oid: source, statusCheckRollup: { contexts: {
        nodes: [{ __typename: "CheckRun", databaseId: 901, name: job.name, status: "COMPLETED",
          conclusion: (options.jobConclusion ?? job.conclusion).toUpperCase(), isRequired: true,
          checkSuite: { workflowRun: { databaseId: 100, runAttempt: 2 } } }], pageInfo: { hasNextPage: false, endCursor: null },
      } } } },
    } } } });
    if (url.pathname === "/repos/owner/repo/actions/runs/100") return Response.json({ ...run,
      conclusion: options.jobConclusion ?? run.conclusion, ...(++runsRead === 2 ? options.finalWorkflow : {}),
    });
    if (url.pathname === "/repos/owner/repo/git/ref/heads/main")
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: target } });
    if (url.pathname === "/repos/owner/repo/pulls/7") return Response.json({ number: 7, state: "open", merged: false,
      head: { sha: source, ref: "fix" }, base: { sha: target, ref: "main", repo: { full_name: "owner/repo" } },
    });
    if (url.pathname === "/repos/owner/repo/actions/runs/100/attempts/2/jobs") return Response.json({ jobs: [{ ...job,
      conclusion: options.jobConclusion ?? job.conclusion,
      steps: ++jobsRead === 2 && options.finalSteps ? options.finalSteps : options.steps ?? [testStep],
    }] });
    if (url.pathname === "/repos/owner/repo/actions/jobs/501/logs") return new Response(checkout + (options.log ?? assertion));
    if (url.pathname === "/repos/owner/repo/contents/.github/workflows/ci.yml") {
      expect(url.searchParams.get("ref")).toBe(source);
      const content = Buffer.from("jobs: {lanes: {name: 'Isolated verifier (${{ matrix.lane }})', strategy: {matrix: {lane: [coverage-4]}}}}");
      return Response.json({ type: "file", path: ".github/workflows/ci.yml", encoding: "base64", size: content.length,
        content: content.toString("base64"), sha: createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex") });
    }
    if (url.pathname === `/repos/owner/repo/compare/${target}...${source}`)
      return Response.json({ base_commit: { sha: target }, merge_base_commit: { sha: target } });
    throw new Error(`Unexpected provider request ${url.pathname}`);
  });
  const credentials = new ForgeCredentials(repository, async () => ({ kind: "token", token: "private-worker-token" }), fetcher);
  return { provider: createForgeProvider(repository, credentials, { fetcher }), fetcher };
}

describe("GitHub provider step outcomes", () => {
  it("retains actual provider and checkout identities when assertion data prints another timeout and job", async () => {
    const { provider, fetcher } = fixture({ steps: [{ ...setup, conclusion: "success" }, testStep] });
    const diagnostic = await provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "actionable", repository, changeNumber: 7,
      sourceHeadSha: source, targetHeadSha: target, testedSha: source,
      jobs: [{ runId: "100", runAttempt: 2, jobId: "501", name: job.name, conclusion: "failure", testedSha: source,
        classification: "code", failedStep: { name: testStep.name, number: 4 }, log: checkout + assertion }] });
    expect(fetcher.mock.calls.some(([input]) => /\/jobs\/(?:521|999)\//.test(String(input)))).toBe(false);
  });

  it.each([
    { name: "one timed-out setup step", steps: [setup], failedStep: { name: setup.name, number: 3 } },
    { name: "a timed-out setup step beside another failed step", steps: [setup, testStep], failedStep: undefined },
  ])("keeps $name authoritative beside assertion-only code evidence", async ({ steps, failedStep }) => {
    const diagnostic = await fixture({ steps }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "blocked", sourceHeadSha: source, targetHeadSha: target,
      reason: expect.stringContaining("infrastructure failure evidence"),
      jobs: [{ runId: "100", runAttempt: 2, jobId: "501", classification: "infrastructure", log: checkout + assertion }] });
    expect(diagnostic.jobs[0].failedStep).toEqual(failedStep);
    expect(diagnostic.jobs[0].retryableFailure).toBeUndefined();
  });

  it("does not make a provider step timeout retryable because its log also contains artifact transport text", async () => {
    const log = assertion + "##[error]Unable to download artifact(s): Failed to GetSignedArtifactURL: Unable to make request: ECONNRESET\n";
    const diagnostic = await fixture({ steps: [setup], log }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "blocked", jobs: [{ classification: "infrastructure", log: checkout + log }] });
    expect(diagnostic.jobs[0].retryableFailure).toBeUndefined();
  });

  it.each([
    ["credentials", "fatal: authentication failed"], ["policy", "Approval required by policy"],
  ])("preserves %s precedence over a provider step timeout", async (classification, blocker) => {
    const diagnostic = await fixture({ steps: [setup], log: assertion + blocker + "\n" }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "blocked", jobs: [{ classification }] });
  });

  it("does not turn a timed-out test job into an infrastructure failure without a provider step timeout", async () => {
    const diagnostic = await fixture({ jobConclusion: "timed_out", log: "Test foo timed out after 10000ms\n" }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "actionable", testedSha: source, jobs: [{ conclusion: "timed_out", classification: "code" }] });
  });

  it.each([
    { name: "number", finalSteps: [{ ...setup, number: 8 }] },
    { name: "name", finalSteps: [{ ...setup, name: "Another setup step" }] },
    { name: "outcome", finalSteps: [{ ...setup, conclusion: "success" }] },
  ])("invalidates a provider timeout when its step $name changes during collection", async ({ finalSteps }) => {
    const diagnostic = await fixture({ steps: [setup], finalSteps }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "obsolete", reason: expect.stringContaining("job or workflow identity changed") });
  });

  it.each([
    { workflow_id: 20 }, { path: ".github/workflows/another.yml" },
  ])("invalidates changed workflow identity for direct code evidence: %j", async finalWorkflow => {
    const diagnostic = await fixture({ finalWorkflow }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "obsolete", reason: expect.stringContaining("job or workflow identity changed") });
  });

  it("rejects duplicate provider step numbers before using timeout authority", async () => {
    const diagnostic = await fixture({ steps: [setup, { ...testStep, number: setup.number }] }).provider.getCiFailure(change);
    expect(diagnostic).toMatchObject({ state: "blocked", reason: expect.stringContaining("duplicate workflow step identities") });
    expect(diagnostic.jobs).toEqual([]);
  });
});
