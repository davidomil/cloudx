import { describe, expect, it, vi } from "vitest";
import type { ForgeRepository } from "@cloudx/shared";
import { createForgeProvider, ForgeCredentials } from "./index.js";

const source = "a".repeat(40);
const target = "b".repeat(40);
const other = "c".repeat(40);
const mergeSha = "d".repeat(40);
const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" };
const linked = { number: 7, head: { sha: source }, base: { sha: target } };
const run = {
  id: 100, run_attempt: 1, check_suite_id: 200, event: "pull_request", head_sha: source, head_branch: "fix",
  status: "completed", conclusion: "success", repository: { full_name: "owner/repo" }, head_repository: { full_name: "owner/repo" },
  pull_requests: [linked], html_url: "https://github.com/owner/repo/actions/runs/100", created_at: "2026-12-02T00:00:00Z",
};
const check = {
  __typename: "CheckRun", databaseId: 300, name: "CI", status: "COMPLETED", conclusion: "SUCCESS", isRequired: true,
  checkSuite: { databaseId: 200, app: { databaseId: 15368, slug: "github-actions" }, workflowRun: { databaseId: 100, runAttempt: 1 } },
};
const externalCheck = { ...check, checkSuite: { databaseId: 201, app: { databaseId: 999, slug: "external-ci" }, workflowRun: null } };
const externalRule = { type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: 999 }] } };

function checkedMerge(state: string | null = "SUCCESS", contexts?: unknown[], parents = [target, source]) {
  return { oid: mergeSha, parents: { nodes: parents.map(oid => ({ oid })) }, statusCheckRollup: state === null ? null : {
    state, contexts: { nodes: contexts ?? [{ ...externalCheck, status: state === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
      conclusion: state === "PENDING" ? null : state === "FAILURE" ? "FAILURE" : "SUCCESS" }], pageInfo: { hasNextPage: false } },
  } };
}
const pull = {
  number: 7, title: "Fix CI", body: "", html_url: "https://github.com/owner/repo/pull/7", state: "open", merged: false,
  draft: false, labels: [], user: { login: "worker" }, updated_at: "2026-12-02T00:00:00Z",
  head: { sha: source, ref: "fix", repo: { full_name: "owner/repo" } },
  base: { sha: target, ref: "main", repo: { full_name: "owner/repo" } },
};

function fixture(options: {
  runs?: unknown[]; contexts?: unknown[]; rollup?: string | null;
  rules?: unknown[]; classic?: unknown; graph?: Record<string, unknown>;
  finalPull?: Record<string, unknown>; deny?: number; incompleteContexts?: boolean;
  pull?: Record<string, unknown>;
  merge?: Record<string, unknown> | null; mergeRef?: string; finalMergeRef?: string; mergeStateStatus?: string; identityChecks?: unknown[];
  intercept?: (url: URL, init: RequestInit) => Response | undefined;
} = {}) {
  let pulls = 0;
  let mergeReads = 0;
  const fetcher = vi.fn<typeof fetch>(async (value, init = {}) => {
    const url = new URL(String(value));
    const intercepted = options.intercept?.(url, init);
    if (intercepted) return intercepted;
    const path = url.pathname;
    if (path === "/repos/owner/repo/pulls/7") return Response.json({ ...pull, ...options.pull, ...(++pulls > 1 ? options.finalPull : {}) });
    if (path === "/repos/owner/repo/git/ref/heads/main")
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: target } });
    if (path.endsWith("/comments")) return Response.json([]);
    if (path.endsWith("/reviews")) return Response.json([{ id: 1, state: "APPROVED", commit_id: source, user: { login: "reviewer" }, body: "", html_url: `${pull.html_url}#review` }]);
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: options.identityChecks ?? [] });
    if (path === "/repos/owner/repo/git/ref/pull/7/merge") return Response.json({ ref: "refs/pull/7/merge", object: {
      type: "commit", sha: ++mergeReads > 1 ? options.finalMergeRef ?? options.mergeRef ?? mergeSha : options.mergeRef ?? mergeSha,
    } });
    if (path === "/repos/owner/repo/rules/branches/main") return Response.json(options.rules ?? [
      { type: "required_status_checks", ruleset_id: 1, ruleset_source: "owner/repo", ruleset_source_type: "Repository", parameters: { required_status_checks: [{ context: "CI", integration_id: 15368 }] } },
    ]);
    if (path === "/repos/owner/repo/actions/runs") {
      if (options.deny) return new Response(null, { status: options.deny });
      expect(url.searchParams.get("head_sha")).toBe(source);
      return Response.json({ workflow_runs: options.runs ?? [run] });
    }
    if (path === `/repos/owner/repo/compare/${target}...${source}`)
      return Response.json({ base_commit: { sha: target }, merge_base_commit: { sha: target } });
    if (path === "/graphql") {
      const query = JSON.parse(String(init.body)).query as string;
      const admission = query.includes("query ForgeCiAdmission");
      const rollup = options.rollup === null ? null : {
        state: options.rollup ?? "SUCCESS",
        contexts: { nodes: options.contexts ?? [check], pageInfo: { hasNextPage: options.incompleteContexts ?? false } },
      };
      return Response.json({ data: { repository: {
        ref: { name: "main", prefix: "refs/heads/", refUpdateRule: options.classic ? { requiredStatusCheckContexts: ["CI"] } : null, branchProtectionRule: options.classic ?? null },
        pullRequest: {
          number: 7, state: "OPEN", merged: false, headRefOid: source, baseRefOid: target,
          headRefName: "fix", baseRefName: "main", closingIssuesReferences: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          headRef: { target: { oid: source, statusCheckRollup: rollup } }, reviewDecision: "APPROVED", mergeable: "MERGEABLE",
          potentialMergeCommit: options.merge ?? null,
          mergeStateStatus: options.mergeStateStatus ?? (options.rollup === null ? "BLOCKED" : "CLEAN"),
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          ...(admission ? options.graph : {}),
        },
      } } });
    }
    throw new Error(`Unexpected request ${init.method ?? "GET"} ${path}`);
  });
  const credentials = new ForgeCredentials(repository, async role => ({ kind: "token", token: `${role}-token` }), fetcher);
  return { provider: createForgeProvider(repository, credentials, { fetcher }), fetcher };
}

describe("GitHub PR CI event admission", () => {
  it("admits exact current CI while PR base metadata remains historical", async () => {
    const { provider } = fixture({ pull: { base: { ...pull.base, sha: other } }, graph: { baseRefOid: other } });
    expect(await provider.getChangeRequest(7)).toMatchObject({ baseSha: other, targetHeadSha: target,
      mergeable: true, checks: { state: "passed", admission: { state: "eligible", targetHeadSha: target } },
    });
  });

  it("fences target movement during CI admission even when PR metadata stays unchanged", async () => {
    let refs = 0;
    const { provider } = fixture({ intercept: url => {
      if (url.pathname === "/repos/owner/repo/git/ref/heads/main")
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: ++refs >= 3 ? other : target } });
    } });
    await expect(provider.getChangeRequest(7)).rejects.toMatchObject({ statusCode: 409,
      message: expect.stringContaining(`expected ${target}, observed ${other}`),
    });
  });

  it.each([403, 404, "malformed"])("keeps CI admission unknown if its final target confirmation is %s", async failure => {
    let refs = 0;
    const { provider } = fixture({ intercept: url => {
      if (url.pathname !== "/repos/owner/repo/git/ref/heads/main" || ++refs !== 3) return;
      return failure === "malformed"
        ? Response.json({ ref: "refs/heads/other", object: { type: "commit", sha: target } })
        : new Response(null, { status: Number(failure) });
    } });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false,
      checks: { state: "unknown", admission: { state: "unknown", targetHeadSha: target } },
    });
  });

  it("keeps a successful manual run validation-only even when its suite lists this PR and the PR rollup is null", async () => {
    const { provider, fetcher } = fixture({ rollup: null, runs: [{ ...run, event: "workflow_dispatch" }] });
    const change = await provider.getChangeRequest(7);
    expect(change).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: {
      state: "validation_only", sourceHeadSha: source, targetHeadSha: target,
      gates: [{ context: "CI", appId: 15368, state: "missing" }],
      runs: [{ runId: "100", runAttempt: 1, checkSuiteId: "200", event: "workflow_dispatch", eligible: false, conclusion: "success" }],
    } } });
    expect(change.checks?.admission?.reason).toContain("CI (app 15368)");
    expect(change.checks?.admission?.action).toContain("recovery");
    expect(fetcher.mock.calls.some(([, init]) => ["PATCH", "PUT"].includes(init?.method ?? "GET"))).toBe(false);
  });

  it("does not use manual success as an eligible required context even if included in a successful rollup", async () => {
    const { provider } = fixture({ runs: [{ ...run, event: "workflow_dispatch" }] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "validation_only" } } });
  });

  it("identifies the missing gate when there are no current runs", async () => {
    const { provider } = fixture({ rollup: null, runs: [] });
    expect((await provider.getChangeRequest(7)).checks?.admission).toMatchObject({ state: "missing", gates: [{ context: "CI", state: "missing" }], runs: [] });
  });

  it.each(["before", "after"])("ignores another branch's run %s an exact PR run in the SHA-wide inventory", async order => {
    const unrelated = { ...run, id: 101, event: "push", head_branch: "release-copy", pull_requests: [] };
    const { provider } = fixture({ runs: order === "before" ? [unrelated, run] : [run, unrelated] });
    const change = await provider.getChangeRequest(7);
    expect(change).toMatchObject({ mergeable: true, checks: { state: "passed", admission: { state: "eligible" } } });
    expect(change.checks?.admission?.runs.map(run => run.runId)).toEqual(["100"]);
  });

  it("keeps manual validation distinct from an unrelated eligible event at the same SHA", async () => {
    const { provider } = fixture({ rollup: null, runs: [
      { ...run, id: 101, event: "push", head_branch: "release-copy", pull_requests: [] },
      { ...run, event: "workflow_dispatch" },
    ] });
    const change = await provider.getChangeRequest(7);
    expect(change).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "validation_only" } } });
    expect(change.checks?.admission?.runs.map(run => run.event)).toEqual(["workflow_dispatch"]);
  });

  it("retains validation-only evidence alongside eligible PR CI without admitting another branch's run", async () => {
    const { provider } = fixture({ runs: [
      { ...run, id: 101, check_suite_id: 201, event: "workflow_dispatch" },
      { ...run, id: 102, event: "push", head_branch: "release-copy", pull_requests: [] }, run,
    ] });
    const change = await provider.getChangeRequest(7);
    expect(change).toMatchObject({ mergeable: true, checks: { state: "passed", admission: { state: "eligible" } } });
    expect(change.checks?.admission?.runs.map(({ runId, eligible }) => ({ runId, eligible }))).toEqual([
      { runId: "101", eligible: false }, { runId: "100", eligible: true },
    ]);
  });

  it("does not validate run details after an explicit unrelated branch binding", async () => {
    const { provider } = fixture({ runs: [{ head_branch: "release-copy" }, run] });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("eligible");
  });

  it.each([undefined, null, ""])("keeps incomplete branch metadata %s unknown alongside exact eligible CI", async head_branch => {
    const { provider } = fixture({ runs: [run, { ...run, id: 101, head_branch }] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "unknown" } } });
  });

  it.each(["pull_request", "pull_request_review", "pull_request_target", "deployment", "deployment_status", "push"])("accepts a %s event only with its exact PR source and target binding", async event => {
    const { provider } = fixture({ runs: [{ ...run, event }] });
    expect((await provider.getChangeRequest(7)).checks).toMatchObject({ state: "passed", admission: { state: "eligible", runs: [{ event, eligible: true, pullRequestNumber: 7, targetHeadSha: target }] } });
  });

  it("binds a same-repository push without PR metadata through source branch and current target ancestry", async () => {
    const { provider, fetcher } = fixture({ runs: [{ ...run, event: "push", pull_requests: [] }] });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("eligible");
    expect(fetcher.mock.calls.some(([url]) => String(url).includes(`/compare/${target}...${source}`))).toBe(true);
  });

  it.each(["workflow_dispatch", "workflow_run", "schedule", "repository_dispatch"])("does not admit a successful %s event from suite/PR association alone", async event => {
    const { provider } = fixture({ runs: [{ ...run, event }] });
    expect((await provider.getChangeRequest(7)).checks).toMatchObject({ state: "unknown", admission: { state: "validation_only", runs: [{ eligible: false }] } });
  });

  it.each(["queued", "in_progress", "waiting", "requested", "pending"])("reports genuinely %s CI while the rollup lags", async status => {
    const { provider } = fixture({ rollup: null, runs: [{ ...run, status, conclusion: null }] });
    expect((await provider.getChangeRequest(7)).checks).toMatchObject({ state: "pending", admission: { state: "eligible", runs: [{ status, eligible: true }] } });
  });

  it("keeps failed eligible checks distinct from missing admission", async () => {
    const { provider } = fixture({ rollup: "FAILURE", runs: [{ ...run, conclusion: "failure" }], contexts: [{ ...check, conclusion: "FAILURE" }] });
    expect((await provider.getChangeRequest(7)).checks).toMatchObject({ state: "failed", admission: { state: "eligible" } });
  });

  it("does not accept the right context name from the wrong publisher", async () => {
    const { provider } = fixture({ runs: [], contexts: [{ ...check, checkSuite: { ...check.checkSuite, app: { databaseId: 999, slug: "other" }, workflowRun: null } }] });
    expect((await provider.getChangeRequest(7)).checks).toMatchObject({ state: "unknown", admission: { state: "missing", gates: [{ context: "CI", appId: 15368, state: "missing" }] } });
  });

  it("accepts a required external app without applying Actions event restrictions", async () => {
    const { provider } = fixture({ runs: [], rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: 999 }] } }],
      contexts: [{ ...check, checkSuite: { ...check.checkSuite, app: { databaseId: 999, slug: "external-ci" }, workflowRun: null } }] });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("eligible");
  });

  it("accepts the correct publisher after a same-name status with unknown publisher", async () => {
    const { provider } = fixture({ contexts: [{ __typename: "StatusContext", context: "CI", isRequired: true, state: "SUCCESS" }, check] });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("eligible");
  });

  it("does not allow an unrelated queued workflow to satisfy a missing required gate", async () => {
    const { provider } = fixture({ runs: [{ ...run, status: "queued", conclusion: null }], contexts: [] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "pending", admission: { state: "eligible", gates: [{ state: "missing" }] } } });
  });

  it("reads the required publisher from classic protection as well as rulesets", async () => {
    const { provider } = fixture({ rules: [], classic: { requiredStatusChecks: [{ context: "CI", app: { databaseId: 15368 } }] } });
    expect((await provider.getChangeRequest(7)).checks?.admission).toMatchObject({ state: "eligible", gates: [{ appId: 15368 }] });
  });

  it.each([null, undefined])("allows an unrestricted external commit status with optional integration_id %s", async integration_id => {
    const { provider } = fixture({ runs: [], rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id }] } }],
      contexts: [{ __typename: "StatusContext", context: "CI", isRequired: true, state: "SUCCESS" }] });
    expect((await provider.getChangeRequest(7)).checks?.admission).toMatchObject({ state: "eligible", runs: [] });
  });

  it.each([
    { runs: [{ ...run, pull_requests: [] }] },
    { runs: [{ ...run, pull_requests: [{ ...linked, number: 8 }] }] },
    { runs: [{ ...run, pull_requests: [{ ...linked, base: { sha: other } }] }] },
    { runs: [{ ...run, head_sha: other }] },
    { runs: [{ ...run, repository: { full_name: "other/repo" } }] },
    { runs: [{ ...run, head_repository: { full_name: "other/repo" } }] },
    { runs: [{ ...run, head_repository: undefined }] },
    { runs: [{ ...run, run_attempt: undefined }] },
    { runs: [{ ...run, check_suite_id: undefined }] },
    { runs: [{ ...run, created_at: undefined }] },
    { runs: [{ ...run, event: "" }] },
    { runs: [{ ...run, head_branch: "other" }] },
    { runs: [{ ...run, conclusion: null }] },
    { runs: [{ ...run, conclusion: "new-conclusion" }] },
    { runs: [{ ...run, status: "queued" }] },
    { runs: [run, run] },
    { runs: [{ ...run, status: "new-state" }] },
    { contexts: [{ ...check, checkSuite: { ...check.checkSuite, app: undefined } }] },
    { contexts: [{ ...check, checkSuite: { ...check.checkSuite, app: { databaseId: 15368 }, workflowRun: null } }] },
    { contexts: [{ ...check, checkSuite: { ...check.checkSuite, workflowRun: null } }] },
    { contexts: [{ ...check, isRequired: undefined }] },
    { incompleteContexts: true },
    { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: "15368" }] } }] },
  ])("keeps incomplete or stale event metadata unknown: %#", async options => {
    const { provider } = fixture(options);
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("unknown");
  });

  it("does not treat a completed eligible run with an empty rollup as an absent event to recover", async () => {
    const { provider } = fixture({ rollup: null });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("unknown");
  });

  it.each([
    ["SUCCESS", "passed", true], ["PENDING", "pending", false], ["FAILURE", "failed", false],
  ] as const)("uses required external checks with %s on the exact current merge when the head rollup is null", async (state, expected, mergeable) => {
    const { provider, fetcher } = fixture({ rollup: null, runs: [], merge: checkedMerge(state), rules: [externalRule], mergeStateStatus: "CLEAN" });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable, checks: { state: expected, admission: {
      state: "eligible", gates: [{ context: "CI", appId: 999, state: "eligible" }], runs: [],
    } } });
    expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/repos/owner/repo/git/ref/pull/7/merge")).toHaveLength(2);
  });

  it("uses the merge check result even when head checks have passed", async () => {
    const { provider } = fixture({ merge: checkedMerge("FAILURE"), rules: [externalRule], runs: [] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "failed", admission: { state: "eligible" } } });
  });

  it("reports the effective merge result when the target has no required contexts", async () => {
    const { provider } = fixture({ rollup: "FAILURE", merge: checkedMerge(), rules: [], runs: [] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: true, checks: { state: "passed", admission: { state: "eligible", gates: [] } } });
  });

  it("uses head checks when the current merge has no status", async () => {
    const { provider, fetcher } = fixture({ merge: checkedMerge(null) });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: true, checks: { state: "passed", admission: { state: "eligible" } } });
    expect(fetcher.mock.calls.some(([url]) => new URL(String(url)).pathname.includes("/git/ref/pull/"))).toBe(false);
  });

  it.each([
    [target, other], [other, source], [source, target], [target], [target, source, other],
  ])("rejects a checked merge with superseded or invalid ordered parents %j", async (...parents) => {
    const { provider } = fixture({ rollup: null, runs: [], merge: checkedMerge("SUCCESS", [externalCheck], parents), rules: [externalRule], mergeStateStatus: "CLEAN" });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "unknown", reason: expect.stringContaining("merge parents") } } });
  });

  it.each([{ mergeRef: other }, { finalMergeRef: other }])("rejects a checked merge that is no longer the current PR merge ref: %j", async ref => {
    const { provider } = fixture({ rollup: null, runs: [], merge: checkedMerge(), rules: [externalRule], mergeStateStatus: "CLEAN", ...ref });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "unknown", reason: expect.stringContaining("merge identity") } } });
  });

  it("does not accept the required merge check from the wrong publisher", async () => {
    const { provider } = fixture({ rollup: null, runs: [], merge: checkedMerge(), mergeStateStatus: "CLEAN" });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "missing", gates: [{ appId: 15368, state: "missing" }] } } });
  });

  it("keeps manual workflow checks ineligible on the checked merge", async () => {
    const { provider } = fixture({ rollup: null, merge: checkedMerge("SUCCESS", [check]), runs: [{ ...run, event: "workflow_dispatch" }], mergeStateStatus: "CLEAN" });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "validation_only" } } });
  });

  it.each([
    ["Superseded merge identity", "superseded_merge_identity"], ["Pending merge identity", "pending_merge_identity"],
  ])("preserves the separate %s guard even with passing current merge checks", async (name, reason) => {
    const { provider } = fixture({ rollup: "FAILURE", merge: checkedMerge(), rules: [externalRule], runs: [], identityChecks: [{
      name, head_sha: source, status: "completed", conclusion: "failure", app: { slug: "github-actions", owner: { login: "github" } },
    }] });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "failed", reason, admission: { state: "eligible" } } });
  });

  it("keeps a missing PR source repository unknown even with an empty workflow inventory", async () => {
    const { provider } = fixture({ rollup: null, runs: [], intercept: url => url.pathname === "/repos/owner/repo/pulls/7"
      ? Response.json({ ...pull, head: { sha: source, ref: "fix" } }) : undefined });
    expect((await provider.getChangeRequest(7)).checks?.admission).toMatchObject({ state: "unknown", reason: expect.stringContaining("source repository") });
  });

  it.each([{ headRefOid: other }, { headRefName: "moved" }, { baseRefName: "release" }])("rejects a changed admission snapshot: %j", async graph => {
    const { provider } = fixture({ rollup: null, runs: [], graph });
    expect((await provider.getChangeRequest(7)).checks?.admission).toMatchObject({ state: "unknown", reason: expect.stringContaining("changed") });
  });

  it.each([
    { head: { ...pull.head, sha: other } }, { base: { ...pull.base, ref: "release" } },
    { head: { ...pull.head, repo: { full_name: "other/repo" } } },
    { base: { ...pull.base, repo: { full_name: "other/repo" } } },
  ])("rechecks source, target branch and repository after run inspection: %j", async finalPull => {
    const { provider } = fixture({ rollup: null, runs: [], finalPull });
    expect((await provider.getChangeRequest(7)).checks?.admission?.state).toBe("unknown");
  });

  it.each([401, 403, 404])("keeps unavailable Actions metadata unknown after HTTP %s without retry", async deny => {
    const { provider, fetcher } = fixture({ deny });
    expect(await provider.getChangeRequest(7)).toMatchObject({ mergeable: false, checks: { state: "unknown", admission: { state: "unknown" } } });
    expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/repos/owner/repo/actions/runs")).toHaveLength(1);
  });
});
