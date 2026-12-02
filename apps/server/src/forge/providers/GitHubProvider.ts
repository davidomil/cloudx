import type {
  ForgeChangeRequest,
  ForgeCiDiagnostic,
  ForgeCiAdmissionLease,
  ForgeCiAdmissionSnapshot,
  ForgeChangeRequestStatus,
  ForgeChangeRequestSummary,
  ForgeComment,
  ForgeCreateChangeRequest,
  ForgeIssue,
  ForgeIssueDetail,
  ForgeLinkedIssue,
  ForgeListQuery,
  ForgeMergeResult,
  ForgePage,
  ForgeReviewPublication,
  ForgeReviewSubmission,
} from "@cloudx/shared";
import { ForgeHttpClient, hasNextPage, pagination } from "./ForgeHttpClient.js";
import { ForgeRequestFailures } from "./ForgeRequestFailures.js";
import {
  ForgeDiscussionReplyNotStartedError,
  ForgeHeadChangedError,
  ForgeMergeNotStartedError,
  ForgeMergeRejectedError,
  ForgeMutationUncertainError,
  ForgeProviderUnavailableError,
  ForgeProviderError,
  requireDiscussion,
  requireMergeReady,
  validateDiscussionReply,
  type ForgeCiRunState,
  type ForgeListIdentity,
  type ForgeProvider,
} from "./ForgeProvider.js";
import {
  boolean,
  integer,
  invalid,
  issueNumber,
  list,
  optionalText,
  record,
  string,
  webUrl,
} from "./validation.js";
import { validateCreateRequest, validateRequestText, validateReview } from "./reviewValidation.js";
import { assertGitHubScopedFilter, resolveListScope } from "./listScope.js";
import { GitHubCiDiagnostics } from "./GitHubCiDiagnostics.js";
import { GitHubCiAdmission } from "./GitHubCiAdmission.js";
import { GitHubCiAdmissionRequest } from "./GitHubCiAdmissionRequest.js";
import { ciId, ciSha } from "./ciEvidence.js";
import { readGitHubTargetHead } from "./githubTargetRef.js";

interface GitHubReadiness {
  headSha: string;
  reviewDecision: string | null;
  mergeable: string;
  mergeStateStatus: string;
  headChecks: GitHubHeadChecks;
  unresolved: number;
  threads: Map<string, { discussionId: string; resolved: boolean }>;
}
type GitHubHeadChecks = "passed" | "absent" | "pending" | "failed" | "blocked";
type GitHubSnapshot = Pick<ForgeChangeRequest, "headSha" | "headBranch" | "baseBranch" | "state">;
const githubMergeMethods = ["squash", "merge", "rebase"] as const;
type GitHubMergeMethod = typeof githubMergeMethods[number];

export class GitHubProvider implements ForgeProvider {
  private readonly path: string;

  constructor(private readonly http: ForgeHttpClient, private readonly listIdentity?: () => ForgeListIdentity) {
    this.path = `/repos/${http.repository.projectPath.split("/").map(encodeURIComponent).join("/")}`;
  }

  async listIssues(query: ForgeListQuery = {}): Promise<ForgePage<ForgeIssue>> {
    return this.search("issue", query, githubIssue);
  }

  async listChangeRequests(
    query: ForgeListQuery = {},
  ): Promise<ForgePage<ForgeChangeRequestSummary>> {
    return this.search("pr", query, (value) => ({
      ...githubIssue(value),
      draft: boolean(record(value).draft),
    }));
  }

  async getIssue(number: number): Promise<ForgeIssueDetail> {
    const path = `${this.path}/issues/${issueNumber(number)}`;
    const [response, comments] = await Promise.all([
      this.http.request(path),
      this.http.all(`${path}/comments`),
    ]);
    if (record(response.body).pull_request)
      throw new ForgeProviderError(
        "Select an issue, rather than a pull request.",
      );
    return {
      ...githubIssue(response.body),
      comments: comments.map(githubComment),
    };
  }

  async getChangeRequest(number: number): Promise<ForgeChangeRequest> {
    const path = this.pullPath(number);
    const [response, discussion, inline, reviews] = await Promise.all([
      this.http.request(path),
      this.http.all(`${this.path}/issues/${number}/comments`),
      this.http.all(`${path}/comments`),
      this.http.all(`${path}/reviews`),
    ]);
    const raw = record(response.body);
    const issue = githubIssue(raw);
    const head = record(raw.head);
    const headSha = githubHeadSha(head.sha);
    const base = record(raw.base);
    const baseSha = githubHeadSha(base.sha);
    const baseBranch = string(base.ref);
    if (issue.number !== number || string(record(base.repo).full_name).toLowerCase() !== this.http.repository.projectPath.toLowerCase())
      throw new ForgeProviderError("GitHub did not confirm the request target repository.", 409);
    const targetHeadSha = await this.readTargetHead(baseBranch);
    const { status, readiness } = await this.readSnapshot(number, {
      headSha, headBranch: string(head.ref), baseBranch, state: issue.state,
    });
    const latestReviews = new Map<string, Record<string, unknown>>();
    for (const value of reviews) {
      const review = record(value);
      const state = string(review.state);
      if (state !== "PENDING" && state !== "COMMENTED")
        latestReviews.set(githubAuthor(review.user), review);
    }
    const decisions = [...latestReviews.values()];
    const approved =
      decisions.some(
        (review) => review.state === "APPROVED" && review.commit_id === headSha,
      ) &&
      !decisions.some((review) => review.state === "CHANGES_REQUESTED") &&
      (readiness.reviewDecision === null ||
        readiness.reviewDecision === "APPROVED");
    const draft = boolean(raw.draft);
    const canUseUpdatePermission =
      readiness.mergeStateStatus === "BLOCKED" &&
      readiness.mergeable === "MERGEABLE" &&
      status.state === "open" && !draft && approved &&
      readiness.unresolved === 0 &&
      (readiness.headChecks === "passed" || readiness.headChecks === "absent") &&
      await this.canMergeThroughUpdateRestriction(status.baseBranch, readiness.headChecks);
    const identityFailure = readiness.headChecks === "failed"
      ? await this.mergeIdentityFailureReason(headSha) : undefined;
    const admission = status.state === "open" ? await new GitHubCiAdmission(this.http).collect({
      number, headSha, headBranch: status.headBranch, baseBranch: status.baseBranch, targetHeadSha,
      ...(recordOrUndefined(head.repo)?.full_name === undefined ? {} : { sourceRepository: string(record(head.repo).full_name) }),
    }) : undefined;
    const checksState = identityFailure ? "failed" : admission?.admission.state === "unknown" ? "unknown" :
      admission?.state ?? (readiness.headChecks === "absent" || readiness.headChecks === "blocked" ? "unknown" : readiness.headChecks);
    const ciAdmitted = admission === undefined || admission.admission.state === "eligible" &&
      admission.admission.gates.every(gate => gate.state === "eligible");
    await this.readTargetHead(baseBranch, targetHeadSha);
    return {
      ...issue,
      ...status,
      draft,
      reviewReady: true,
      mergeable:
        readiness.mergeable === "MERGEABLE" &&
        (readiness.mergeStateStatus === "CLEAN" || canUseUpdatePermission) &&
        ciAdmitted && checksState !== "pending" && checksState !== "failed",
      requiresBaseUpdate: readiness.mergeStateStatus === "BEHIND",
      hasConflicts: readiness.mergeStateStatus === "DIRTY" || readiness.mergeable === "CONFLICTING",
      checks: {
        state: checksState,
        url: `${issue.url}/checks`,
        ...(identityFailure ? { reason: identityFailure } : {}),
        ...(admission ? { admission: admission.admission } : {}),
      },
      approved,
      unresolvedDiscussions: readiness.unresolved,
      comments: [
        ...discussion.map(githubComment),
        ...githubInlineComments(inline, readiness.threads),
        ...reviews.map(githubReviewComment),
      ],
      baseSha,
      targetHeadSha,
    };
  }

  async getChangeRequestStatus(number: number): Promise<ForgeChangeRequestStatus> {
    return this.readStatus(number);
  }

  async getCiFailure(change: ForgeChangeRequest): Promise<ForgeCiDiagnostic> {
    return new GitHubCiDiagnostics(this.http).collect(change);
  }

  async inspectCiAdmissionRequest(lease: ForgeCiAdmissionLease): Promise<ForgeCiAdmissionSnapshot> {
    return new GitHubCiAdmissionRequest(this.http).inspect(lease);
  }

  async setCiAdmissionRequestState(lease: ForgeCiAdmissionLease, state: "closed" | "open", reviewsDigest: string): Promise<ForgeCiAdmissionSnapshot> {
    return new GitHubCiAdmissionRequest(this.http).setState(lease, state, reviewsDigest);
  }

  async getCiRun(change: ForgeChangeRequest, runId: string, testedSha: string): Promise<ForgeCiRunState> {
    if (!/^[1-9]\d*$/.test(runId) || !Number.isSafeInteger(Number(runId)))
      throw new ForgeProviderError("CI recovery requires a valid workflow run ID.");
    const request = await this.requireCurrentCiRequest(change);
    await this.requireCurrentCiCheckout(change, request, ciSha(testedSha));
    await this.requireCurrentCiRequest(change);
    const run = record((await this.http.request(`${this.path}/actions/runs/${runId}`)).body);
    if (ciId(run.id) !== Number(runId) || ciSha(run.head_sha) !== change.headSha ||
        record(run.repository).full_name !== this.http.repository.projectPath ||
        !["push", "pull_request"].includes(string(run.event)))
      throw new ForgeProviderError("The CI run does not match this request source and repository.", 409);
    const requests = list(run.pull_requests);
    const bound = requests.length ? requests.some(value => {
      const linked = record(value);
      return integer(linked.number) === change.number && ciSha(record(linked.head).sha) === change.headSha;
    }) : run.event === "push" && run.head_branch === change.headBranch &&
      record(record(request.head).repo).full_name === this.http.repository.projectPath;
    if (!bound)
      throw new ForgeProviderError("The CI run has no current request and target binding.", 409);
    const state: ForgeCiRunState = {
      runAttempt: ciId(run.run_attempt), status: string(run.status),
      ...(run.conclusion === null ? {} : { conclusion: string(run.conclusion) }),
    };
    if (!["queued", "in_progress", "completed", "waiting", "requested", "pending"].includes(state.status))
      return invalid();
    return state;
  }

  async rerunFailedCi(change: ForgeChangeRequest, runId: string, runAttempt: number, testedSha: string): Promise<void> {
    if (!Number.isSafeInteger(runAttempt) || runAttempt < 1)
      throw new ForgeProviderError("CI recovery requires a valid workflow run attempt.");
    const current = await this.getCiRun(change, runId, testedSha);
    if (current.runAttempt !== runAttempt || current.status !== "completed" ||
        !["failure", "timed_out"].includes(current.conclusion ?? ""))
      throw new ForgeProviderError("The failed CI run attempt changed. Refresh before requesting recovery.", 409);
    await this.http.request(`${this.path}/actions/runs/${runId}/rerun-failed-jobs`, {
      method: "POST", role: "worker",
    });
  }

  private async requireCurrentCiRequest(change: ForgeChangeRequest): Promise<Record<string, unknown>> {
    const request = record((await this.http.request(this.pullPath(change.number))).body);
    if (integer(request.number) !== change.number || record(record(request.base).repo).full_name !== this.http.repository.projectPath)
      throw new ForgeProviderError("GitHub did not confirm the CI request repository.", 409);
    if (change.state !== "open" || change.merged || request.state !== "open" || request.merged !== false ||
        ciSha(record(request.head).sha) !== change.headSha ||
        record(request.head).ref !== change.headBranch || record(request.base).ref !== change.baseBranch ||
        change.checks?.reason === "superseded_merge_identity" || change.checks?.reason === "pending_merge_identity")
      throw new ForgeProviderError("The request source, target, or merge identity changed before CI recovery.", 409);
    await this.readTargetHead(change.baseBranch, ciSha(change.targetHeadSha));
    return request;
  }

  private async requireCurrentCiCheckout(change: ForgeChangeRequest, request: Record<string, unknown>, testedSha: string): Promise<void> {
    if (testedSha === change.headSha) {
      const comparison = record((await this.http.request(`${this.path}/compare/${change.targetHeadSha}...${testedSha}`)).body);
      if (ciSha(record(comparison.base_commit).sha) === change.targetHeadSha &&
          ciSha(record(comparison.merge_base_commit).sha) === change.targetHeadSha) return;
    } else {
      if (request.mergeable !== true)
        throw new ForgeProviderError("GitHub has not confirmed a current merge identity for CI recovery.", 409);
      const merge = record((await this.http.request(`${this.path}/git/ref/pull/${change.number}/merge`)).body);
      if (merge.ref !== `refs/pull/${change.number}/merge` || record(merge.object).type !== "commit" ||
          ciSha(record(merge.object).sha) !== testedSha)
        throw new ForgeProviderError("The tested CI merge identity changed before recovery.", 409);
      const commit = record((await this.http.request(`${this.path}/git/commits/${testedSha}`)).body);
      const parents = list(commit.parents).map(value => ciSha(record(value).sha));
      if (ciSha(commit.sha) === testedSha && parents.length === 2 &&
          parents[0] === change.targetHeadSha && parents[1] === change.headSha) return;
    }
    throw new ForgeProviderError("The CI checkout no longer proves the current source and target identity.", 409);
  }

  private async mergeIdentityFailureReason(headSha: string) {
    for (const [name, reason] of [
      ["Superseded merge identity", "superseded_merge_identity"],
      ["Pending merge identity", "pending_merge_identity"],
    ] as const) {
      const response = await this.http.request(`${this.path}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`);
      if (hasNextPage(response.headers))
        throw new ForgeProviderError("The merge identity check results are incomplete. Inspect CI before proceeding.", 409);
      if (list(record(response.body).check_runs).some(value => {
        const check = record(value);
        const app = record(check.app);
        return check.name === name && check.head_sha === headSha &&
          check.status === "completed" && check.conclusion === "failure" &&
          app.slug === "github-actions" && record(app.owner).login === "github";
      })) return reason;
    }
    return undefined;
  }

  private async readStatus(number: number, expected?: GitHubSnapshot): Promise<ForgeChangeRequestStatus> {
    issueNumber(number);
    const [owner, name] = this.http.repository.projectPath.split("/");
    const linkedIssues: ForgeLinkedIssue[] = [];
    const issueIds = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null;
    let status: Omit<ForgeChangeRequestStatus, "linkedIssues"> | undefined;
    for (let page = 0; page < 20; page++) {
      const response = record((await this.http.request("/graphql", {
        method: "POST",
        graphql: true,
        body: {
          query: "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){number state merged headRefOid headRefName baseRefName closingIssuesReferences(first:100,after:$cursor){nodes{id number title url state repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}}",
          variables: { owner, name, number, cursor },
        },
      })).body);
      if (response.errors !== undefined)
        throw new ForgeProviderError("GitHub could not verify the request status and linked issues.", 502);
      const request = record(record(record(response.data).repository).pullRequest);
      const current = githubStatus(request, number);
      if (expected && (current.headBranch !== expected.headBranch || current.baseBranch !== expected.baseBranch || current.state !== expected.state))
        throw new ForgeProviderError("The request changed while loading. Refresh before proceeding.", 409);
      if (status && (current.state !== status.state || current.headBranch !== status.headBranch || current.baseBranch !== status.baseBranch))
        throw new ForgeProviderError("The request changed while loading. Refresh before proceeding.", 409);
      if (status && current.headSha !== status.headSha)
        throw new ForgeHeadChangedError([status.headSha, current.headSha], [
          { source: "github.graphql.status", headSha: status.headSha },
          { source: "github.graphql.status", headSha: current.headSha },
        ]);
      status = current;
      const connection = record(request.closingIssuesReferences);
      const nodes = list(connection.nodes);
      if (nodes.length > 100) return invalid();
      for (const value of nodes) {
        const issue = githubLinkedIssue(value);
        if (issueIds.has(issue.id)) return invalid();
        issueIds.add(issue.id);
        linkedIssues.push(issue);
      }
      const pageInfo = record(connection.pageInfo);
      if (!boolean(pageInfo.hasNextPage)) return { ...status, linkedIssues };
      const next = string(pageInfo.endCursor);
      if (!next || cursors.has(next)) return invalid();
      cursors.add(next);
      cursor = next;
    }
    throw new ForgeProviderError("This pull request exceeds 2,000 linked issues.", 422);
  }

  async createChangeRequest(
    input: ForgeCreateChangeRequest,
  ): Promise<ForgeChangeRequestSummary> {
    const path = `${this.path}/pulls`;
    const failures = new ForgeRequestFailures(this.http.repository, "worker", path, "POST", "request");
    try { validateCreateRequest(input); }
    catch (error) { throw failures.beforeDispatch(error); }
    const response = await this.http.request(path, {
      method: "POST",
      role: "worker",
      body: {
        title: input.title,
        body: input.body,
        head: input.headBranch,
        base: input.baseBranch,
        draft: false,
      },
    });
    failures.received(response);
    try {
      return { ...githubIssue(response.body), draft: boolean(record(response.body).draft) };
    } catch {
      throw failures.unreadableResponse(true);
    }
  }

  async updateChangeRequest(number: number, input: { title: string; body: string }): Promise<void> {
    validateRequestText(input);
    await this.http.request(this.pullPath(number), {
      method: "PATCH",
      role: "worker",
      body: { title: input.title, body: input.body },
    });
  }

  async findChangeRequestByBranch(
    headBranch: string,
    baseBranch: string,
  ): Promise<ForgeChangeRequestSummary | undefined> {
    validateCreateRequest({
      title: "Find existing request",
      body: "",
      headBranch,
      baseBranch,
    });
    const params = new URLSearchParams({
      state: "all",
      head: `${this.http.repository.projectPath.split("/")[0]}:${headBranch}`,
    });
    const requests = (await this.http.all(`${this.path}/pulls?${params}`, { requireCompletePages: true }))
      .map(record);
    for (const request of requests) {
      const head = record(request.head);
      const base = record(request.base);
      const repository = this.http.repository.projectPath.toLowerCase();
      if (string(head.ref) !== headBranch || string(base.ref) !== baseBranch ||
          string(record(head.repo).full_name).toLowerCase() !== repository ||
          string(record(base.repo).full_name).toLowerCase() !== repository)
        throw new ForgeProviderError("The pull request lookup returned a different repository or branch. Reconcile it before continuing.", 409);
    }
    if (requests.length > 1)
      throw new ForgeProviderError(
        "Multiple pull requests use this worker branch. Reconcile them before continuing.",
        409,
      );
    return requests.length
      ? { ...githubIssue(requests[0]), draft: boolean(requests[0].draft) }
      : undefined;
  }

  async postReview(
    number: number,
    input: ForgeReviewSubmission,
  ): Promise<ForgeReviewPublication> {
    validateReview(input);
    const path = this.pullPath(number);
    const current = record((await this.http.request(path)).body);
    if (string(record(current.head).sha) !== input.headSha)
      throw new ForgeProviderError(
        "The request head changed. Run a fresh review before posting.",
        409,
      );
    if (current.state !== "open")
      throw new ForgeProviderError("Reviews require an open request.", 409);
    const body = [
      input.body,
      ...input.comments
        .filter((comment) => !comment.path)
        .map((comment) => comment.body),
    ]
      .filter(Boolean)
      .join("\n\n");
    const inlineComments = input.comments.filter((comment) => comment.path);
    const response = await this.http.request(`${path}/reviews`, {
      method: "POST",
      role: "reviewer",
      body: {
        commit_id: input.headSha,
        event: {
          comment: "COMMENT",
          approve: "APPROVE",
          request_changes: "REQUEST_CHANGES",
        }[input.event],
        body:
          body || (input.comments.length ? "Review comments attached." : ""),
        comments: inlineComments.map((comment) => ({
          path: comment.path,
          line: comment.line,
          side: comment.side ?? "RIGHT",
          body: comment.body,
        })),
      },
    });
    const id = String(integer(record(response.body).id));
    return {
      commentIds: [`review-${id}`],
      ...(inlineComments.length ? { inlineReview: { id, commentCount: inlineComments.length } } : {}),
    };
  }

  async merge(
    number: number,
    expectedHeadSha: string,
    expectedTargetHeadSha?: string,
  ): Promise<ForgeMergeResult> {
    let request: ForgeChangeRequest | undefined;
    let mergeMethod: GitHubMergeMethod;
    try {
      request = await this.getChangeRequest(number);
      requireMergeReady(request, expectedHeadSha);
      if (expectedTargetHeadSha && request.targetHeadSha !== expectedTargetHeadSha)
        throw new ForgeProviderError("The target branch advanced after final verification. Prepare a fresh candidate before merging.", 409);
      mergeMethod = await this.chooseMergeMethod(request.baseBranch);
    } catch (error) {
      throw new ForgeMergeNotStartedError(error, request);
    }
    try {
      const response = record(
        (
          await this.http.request(`${this.pullPath(number)}/merge`, {
            method: "PUT",
            role: "worker",
            body: { sha: expectedHeadSha, merge_method: mergeMethod },
          })
        ).body,
      );
      if (!boolean(response.merged))
        throw new ForgeProviderError("GitHub did not confirm the merge.", 409);
      return { merged: true, sha: string(response.sha) };
    } catch (error) {
      if (error instanceof ForgeProviderError && !(error instanceof ForgeProviderUnavailableError) &&
          !(error instanceof ForgeMutationUncertainError) &&
          error.statusCode >= 400 && error.statusCode < 500)
        throw new ForgeMergeRejectedError(error);
      throw error;
    }
  }

  private async chooseMergeMethod(baseBranch: string): Promise<GitHubMergeMethod> {
    const [response, rules, classicLinearHistory] = await Promise.all([
      this.http.request(this.path),
      this.http.all(`${this.path}/rules/branches/${encodeURIComponent(baseBranch)}`),
      this.requiresClassicLinearHistory(baseBranch),
    ]);
    const repository = record(response.body);
    const enabled = {
      squash: boolean(repository.allow_squash_merge),
      merge: boolean(repository.allow_merge_commit),
      rebase: boolean(repository.allow_rebase_merge),
    };
    let allowed = githubMergeMethods.filter(method => enabled[method] && !(classicLinearHistory && method === "merge"));
    for (const value of rules) {
      const rule = record(value);
      const type = string(rule.type);
      if (!type) return invalid();
      if (type === "required_linear_history")
        allowed = allowed.filter(method => method !== "merge");
      if (type !== "pull_request" || rule.parameters === undefined) continue;
      const parameters = record(rule.parameters);
      if (parameters.allowed_merge_methods === undefined) continue;
      const methods = list(parameters.allowed_merge_methods).map(string);
      if (!methods.length || methods.some(method => !githubMergeMethods.some(known => known === method)))
        return invalid();
      allowed = allowed.filter(method => methods.includes(method));
    }
    if (!allowed.length)
      throw new ForgeProviderError("The repository and branch rules have no permitted merge method in common.", 409);
    return allowed[0];
  }

  private async requiresClassicLinearHistory(baseBranch: string): Promise<boolean> {
    const rule = await this.readClassicProtection(baseBranch);
    return rule === null ? false : boolean(rule.requiresLinearHistory);
  }

  private async readClassicProtection(baseBranch: string): Promise<Record<string, unknown> | null> {
    const [owner, name] = this.http.repository.projectPath.split("/");
    const response = record((await this.http.request("/graphql", {
      method: "POST",
      role: "worker",
      graphql: true,
      body: {
        query: "query($owner:String!,$name:String!,$qualifiedName:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$qualifiedName){name prefix refUpdateRule{requiresLinearHistory requiredStatusCheckContexts}}}}",
        variables: { owner, name, qualifiedName: `refs/heads/${baseBranch}` },
      },
    })).body);
    if (response.errors !== undefined)
      throw new ForgeProviderError("GitHub could not verify the base branch protection before merging.", 502);
    const ref = record(record(record(response.data).repository).ref);
    if (ref.name !== baseBranch || ref.prefix !== "refs/heads/") return invalid();
    return ref.refUpdateRule === null ? null : record(ref.refUpdateRule);
  }

  private async canMergeThroughUpdateRestriction(baseBranch: string, headChecks: GitHubHeadChecks): Promise<boolean> {
    const rules = await this.http.all(`${this.path}/rules/branches/${encodeURIComponent(baseBranch)}`);
    const supported = ["update", "deletion", "non_fast_forward", "required_linear_history", "pull_request", "required_status_checks"];
    const rulesets = new Map<number, { source: string; sourceType: string; types: string[] }>();
    for (const value of rules) {
      const rule = record(value);
      const type = string(rule.type);
      if (!supported.includes(type)) return false;
      const id = integer(rule.ruleset_id);
      const source = string(rule.ruleset_source);
      const sourceType = string(rule.ruleset_source_type);
      if (!id || !source || !["Repository", "Organization"].includes(sourceType)) return invalid();
      const existing = rulesets.get(id);
      if (existing && (existing.source !== source || existing.sourceType !== sourceType)) return invalid();
      if (existing) existing.types.push(type);
      else rulesets.set(id, { source, sourceType, types: [type] });
    }
    if (![...rulesets.values()].some(ruleset => ruleset.types.includes("update"))) return false;
    if (headChecks === "absent" && githubHasRequiredChecks(rules)) return false;
    for (const [id, expected] of rulesets) {
      const ruleset = record((await this.http.request(`${this.path}/rulesets/${id}`, { role: "worker" })).body);
      if (integer(ruleset.id) !== id || string(ruleset.source) !== expected.source || string(ruleset.source_type) !== expected.sourceType ||
          ruleset.enforcement !== "active" || ruleset.target !== "branch") return invalid();
      const currentRules = list(ruleset.rules);
      const types = currentRules.map(value => string(record(value).type));
      if (types.sort().join(",") !== expected.types.sort().join(",")) return invalid();
      if (headChecks === "absent" && githubHasRequiredChecks(currentRules)) return false;
      const permission = string(ruleset.current_user_can_bypass);
      if (types.includes("update")) {
        if (types.some(type => type !== "update") || permission !== "pull_requests_only") return false;
      } else if (permission !== "never") return false;
    }
    if (headChecks === "absent") {
      const classic = await this.readClassicProtection(baseBranch);
      if (classic !== null && list(classic.requiredStatusCheckContexts).map(string).length) return false;
    }
    return true;
  }

  async replyToDiscussion(
    number: number,
    discussionId: string,
    body: string,
    expectedHeadSha: string,
  ): Promise<void> {
    let request: ForgeChangeRequest | undefined;
    try {
      validateDiscussionReply(body, expectedHeadSha);
      request = await this.getChangeRequest(number);
      requireDiscussion(request, discussionId, expectedHeadSha);
    } catch (error) {
      throw new ForgeDiscussionReplyNotStartedError(error, request);
    }
    try {
      const response = record((await this.http.request("/graphql", {
        method: "POST",
        role: "worker",
        graphql: true,
        body: {
          query: "mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id state pullRequest{number}}}}",
          variables: { threadId: discussionId, body },
        },
      })).body);
      if (response.errors !== undefined) return invalid();
      const comment = record(record(record(response.data).addPullRequestReviewThreadReply).comment);
      if (!string(comment.id) || comment.state !== "SUBMITTED" || integer(record(comment.pullRequest).number) !== number)
        return invalid();
    } catch {
      throw new ForgeProviderError("GitHub did not confirm the discussion reply. Inspect the request before replying again.", 409);
    }
  }

  async resolveDiscussion(
    number: number,
    discussionId: string,
    expectedHeadSha: string,
  ): Promise<void> {
    requireDiscussion(
      await this.getChangeRequest(number),
      discussionId,
      expectedHeadSha,
    );
    const response = record(
      (
        await this.http.request("/graphql", {
          method: "POST",
          role: "worker",
          graphql: true,
          body: {
            query:
              "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}",
            variables: { threadId: discussionId },
          },
        })
      ).body,
    );
    if (response.errors !== undefined)
      throw new ForgeProviderError(
        "GitHub refused to resolve this review thread.",
        422,
      );
    const thread = record(
      record(record(response.data).resolveReviewThread).thread,
    );
    if (string(thread.id) !== discussionId || !boolean(thread.isResolved))
      return invalid();
  }

  private pullPath(number: number): string {
    return `${this.path}/pulls/${issueNumber(number)}`;
  }

  private async readTargetHead(branch: string, expectedSha?: string): Promise<string> {
    const sha = await readGitHubTargetHead(this.http, branch);
    if (expectedSha && sha !== expectedSha)
      throw new ForgeProviderError(`The target branch changed while loading refs/heads/${branch}: expected ${expectedSha}, observed ${sha}. Refresh before proceeding.`, 409);
    return sha;
  }

  private async search<T>(
    kind: "issue" | "pr",
    query: ForgeListQuery,
    map: (value: unknown) => T,
  ): Promise<ForgePage<T>> {
    const { page, perPage } = pagination(query);
    if (page * perPage > 1000)
      throw new ForgeProviderError(
        "GitHub search returns at most 1,000 matches. Narrow the filter.",
      );
    const filter = query.filter?.trim() || "is:open";
    if (
      /(?:^|\s|\()[+-]?(?:repo|org|user|type):|(?:^|\s|\()is:(?:issue|pr)\b/i.test(
        filter,
      )
    ) {
      throw new ForgeProviderError(
        "Repository and issue/request type are fixed by this panel; remove scope qualifiers.",
      );
    }
    const scope = resolveListScope(query.scope, "github", this.listIdentity);
    let qualifier = "";
    if (scope) {
      assertGitHubScopedFilter(filter, scope.field);
      const users = scope.users.map(user => `${scope.field}:${user}`);
      qualifier = ` ${users.length === 1 ? users[0] : `(${users.join(" OR ")})`}`;
    }
    const params = new URLSearchParams({
      q: `repo:${this.http.repository.projectPath} is:${kind} (${filter})${qualifier}`,
      advanced_search: "true",
      per_page: String(perPage),
      page: String(page),
    });
    const response = await this.http.request(`/search/issues?${params}`);
    const result = record(response.body);
    if (boolean(result.incomplete_results))
      throw new ForgeProviderError(
        "GitHub returned incomplete search results. Narrow the filter.",
        422,
      );
    const items = list(result.items);
    for (const value of items) {
      const item = record(value);
      const repository = string(item.repository_url);
      if (
        repository.toLowerCase() !==
          `${this.http.repository.apiUrl.replace(/\/$/, "")}${this.path}`.toLowerCase() ||
        Boolean(item.pull_request) !== (kind === "pr")
      )
        return invalid();
    }
    return {
      items: items.map(map),
      ...(hasNextPage(response.headers) ? { nextPage: page + 1 } : {}),
    };
  }

  private async readSnapshot(number: number, expected: GitHubSnapshot): Promise<{ status: ForgeChangeRequestStatus; readiness: GitHubReadiness }> {
    const results = await Promise.allSettled([
      this.readStatus(number, expected),
      this.readiness(number, expected),
    ]);
    for (const result of results)
      if (result.status === "rejected" && !(result.reason instanceof ForgeHeadChangedError)) throw result.reason;
    const [status, readiness] = results;
    const observedHeadShas = [expected.headSha];
    const observations = [{ source: "github.rest.pull", headSha: expected.headSha }];
    if (status.status === "fulfilled") {
      observedHeadShas.push(status.value.headSha);
      observations.push({ source: "github.graphql.status", headSha: status.value.headSha });
    }
    if (readiness.status === "fulfilled") observations.push({ source: "github.graphql.readiness", headSha: readiness.value.headSha });
    for (const result of results)
      if (result.status === "rejected" && result.reason instanceof ForgeHeadChangedError) {
        observedHeadShas.push(...result.reason.observedHeadShas);
        observations.push(...result.reason.observations);
      }
    if (new Set(observedHeadShas).size > 1) throw new ForgeHeadChangedError(observedHeadShas, observations);
    if (status.status === "rejected") throw status.reason;
    if (readiness.status === "rejected") throw readiness.reason;
    return { status: status.value, readiness: readiness.value };
  }

  private async readiness(
    number: number,
    expected: GitHubSnapshot,
  ): Promise<GitHubReadiness> {
    const [owner, name] = this.http.repository.projectPath.split("/");
    const observations = [{ source: "github.rest.pull", headSha: expected.headSha }];
    let cursor: string | null = null;
    let unresolved = 0;
    const threadsByComment = new Map<
      string,
      { discussionId: string; resolved: boolean }
    >();
    for (let page = 0; page < 20; page++) {
      const response = record(
        (
          await this.http.request("/graphql", {
            method: "POST",
            graphql: true,
            body: {
              query:
                "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName baseRefName state headRef{target{... on Commit{oid statusCheckRollup{state}}}} reviewDecision mergeable mergeStateStatus reviewThreads(first:100,after:$cursor){nodes{id isResolved comments(first:1){nodes{id}}} pageInfo{hasNextPage endCursor}}}}}",
              variables: { owner, name, number, cursor },
            },
          })
        ).body,
      );
      if (response.errors !== undefined)
        throw new ForgeProviderError(
          "GitHub could not verify review and merge readiness.",
          502,
        );
      const request = record(
        record(record(response.data).repository).pullRequest,
      );
      const observedHeadSha = githubHeadSha(request.headRefOid);
      if (string(request.headRefName) !== expected.headBranch || string(request.baseRefName) !== expected.baseBranch || string(request.state).toLowerCase() !== expected.state)
        throw new ForgeProviderError("The request changed while loading. Refresh before proceeding.", 409);
      observations.push({ source: "github.graphql.readiness", headSha: observedHeadSha });
      if (observedHeadSha !== expected.headSha)
        throw new ForgeHeadChangedError([expected.headSha, observedHeadSha], observations);
      const threads = record(request.reviewThreads);
      for (const value of list(threads.nodes)) {
        const thread = record(value);
        const resolved = boolean(thread.isResolved);
        if (!resolved) unresolved++;
        for (const comment of list(record(thread.comments).nodes)) {
          threadsByComment.set(string(record(comment).id), {
            discussionId: string(thread.id),
            resolved,
          });
        }
      }
      const pageInfo = record(threads.pageInfo);
      if (!boolean(pageInfo.hasNextPage))
        return {
          headSha: observedHeadSha,
          unresolved,
          threads: threadsByComment,
          reviewDecision:
            request.reviewDecision === null
              ? null
              : string(request.reviewDecision),
          mergeable: string(request.mergeable),
          mergeStateStatus: string(request.mergeStateStatus),
          headChecks: githubHeadChecks(request.headRef, expected.headSha),
        };
      const next = string(pageInfo.endCursor);
      if (!next || next === cursor) return invalid();
      cursor = next;
    }
    throw new ForgeProviderError(
      "This pull request exceeds 2,000 review threads.",
      422,
    );
  }
}

function githubHeadChecks(value: unknown, expectedHeadSha: string): GitHubHeadChecks {
  if (value === null) return "blocked";
  const commit = record(record(value).target);
  const headSha = githubHeadSha(commit.oid);
  if (headSha !== expectedHeadSha) throw new ForgeHeadChangedError([expectedHeadSha, headSha], [
    { source: "github.graphql.readiness", headSha: expectedHeadSha },
    { source: "github.graphql.readiness.head-ref", headSha },
  ]);
  if (commit.statusCheckRollup === null) return "absent";
  const state = string(record(commit.statusCheckRollup).state);
  if (!["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"].includes(state)) return invalid();
  if (state === "SUCCESS") return "passed";
  return state === "FAILURE" || state === "ERROR" ? "failed" : "pending";
}

function githubHasRequiredChecks(rules: unknown[]): boolean {
  return rules.some(value => {
    const rule = record(value);
    if (rule.type !== "required_status_checks") return false;
    const checks = list(record(rule.parameters).required_status_checks);
    for (const check of checks)
      if (!string(record(check).context)) return invalid();
    return checks.length > 0;
  });
}

function githubHeadSha(value: unknown): string {
  const sha = string(value);
  if (!/^[a-fA-F0-9]{40,64}$/.test(sha)) return invalid();
  return sha;
}

function githubStatus(request: Record<string, unknown>, expectedNumber: number): Omit<ForgeChangeRequestStatus, "linkedIssues"> {
  const number = integer(request.number);
  const state = string(request.state);
  const merged = boolean(request.merged);
  const headSha = githubHeadSha(request.headRefOid);
  const headBranch = string(request.headRefName);
  const baseBranch = string(request.baseRefName);
  if (number !== expectedNumber || !["OPEN", "CLOSED", "MERGED"].includes(state) || merged !== (state === "MERGED") || !headBranch || !baseBranch)
    return invalid();
  return { number, state: state.toLowerCase() as ForgeChangeRequestStatus["state"], merged, headSha, headBranch, baseBranch };
}

function githubLinkedIssue(value: unknown): ForgeLinkedIssue {
  const issue = record(value);
  const id = string(issue.id);
  const state = string(issue.state);
  const projectPath = string(record(issue.repository).nameWithOwner);
  if (!id || !["OPEN", "CLOSED"].includes(state) || !/^[^/\s]+\/[^/\s]+$/.test(projectPath)) return invalid();
  return {
    id,
    number: issueNumber(integer(issue.number)),
    title: string(issue.title),
    url: webUrl(issue.url),
    state: state === "OPEN" ? "open" : "closed",
    projectPath,
  };
}

function githubAuthor(value: unknown): string {
  return value === null ? "[deleted]" : string(record(value).login);
}

function githubIssue(value: unknown): ForgeIssue {
  const item = record(value);
  const state = string(item.state);
  if (state !== "open" && state !== "closed") return invalid();
  return {
    number: issueNumber(integer(item.number)),
    title: string(item.title),
    body: optionalText(item.body),
    url: webUrl(item.html_url),
    state:
      item.merged === true || recordOrUndefined(item.pull_request)?.merged_at
        ? "merged"
        : state,
    labels: list(item.labels).map((value) => string(record(value).name)),
    author: githubAuthor(item.user),
    updatedAt: string(item.updated_at),
  };
}

function recordOrUndefined(
  value: unknown,
): Record<string, unknown> | undefined {
  return value === undefined ? undefined : record(value);
}

function githubComment(value: unknown): ForgeComment {
  const comment = record(value);
  return {
    id: String(integer(comment.id)),
    body: string(comment.body),
    author: githubAuthor(comment.user),
    url: webUrl(comment.html_url),
    ...(comment.path === undefined ? {} : { path: string(comment.path) }),
    ...(comment.line == null ? {} : { line: integer(comment.line) }),
  };
}

function githubInlineComments(values: unknown[], threads: GitHubReadiness["threads"]): ForgeComment[] {
  const comments = values.map(record);
  const nodeIds = new Map(comments.map(comment => [integer(comment.id), string(comment.node_id)]));
  return comments.map(comment => {
    const rootId = integer(comment.in_reply_to_id === undefined ? comment.id : comment.in_reply_to_id);
    const nodeId = nodeIds.get(rootId);
    const thread = nodeId === undefined ? undefined : threads.get(nodeId);
    if (!thread)
      throw new ForgeProviderError("GitHub review comments changed while loading. Refresh before proceeding.", 409);
    return {
      ...githubComment(comment),
      ...thread,
      reviewId: String(integer(comment.pull_request_review_id)),
      ...(comment.in_reply_to_id === undefined ? {} : { replyToCommentId: String(rootId) }),
    };
  });
}

function githubReviewComment(value: unknown): ForgeComment {
  const review = record(value);
  return {
    id: `review-${integer(review.id)}`,
    body: `[${string(review.state)}] ${optionalText(review.body)}`,
    author: githubAuthor(review.user),
    url: webUrl(review.html_url),
  };
}
