import type { ForgeCiAdmission, ForgeCiAdmissionRun } from "@cloudx/shared";
import { ForgeHttpClient, hasNextPage } from "./ForgeHttpClient.js";
import { ForgeProviderError, ForgeProviderUnavailableError } from "./ForgeProvider.js";
import { boolean, list, record, string } from "./validation.js";
import { ciId, ciSha, ciUrl } from "./ciEvidence.js";
import { readGitHubTargetHead } from "./githubTargetRef.js";

interface RequestIdentity {
  number: number;
  headSha: string;
  targetHeadSha: string;
  headBranch: string;
  baseBranch: string;
  sourceRepository?: string;
}
type CheckState = "passed" | "pending" | "failed" | "unknown";
interface AdmissionResult { admission: ForgeCiAdmission; state?: CheckState }
interface RequiredGate { context: string; appId?: number }

const eligibleEvents = new Set(["push", "pull_request", "pull_request_review", "pull_request_target", "deployment", "deployment_status"]);
const activeRunStates = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const runConclusions = new Set(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "startup_failure", "stale"]);

/** Event admission is separate from a check's conclusion and the tested merge identity. */
export class GitHubCiAdmission {
  private readonly path: string;

  constructor(private readonly http: ForgeHttpClient) {
    this.path = `/repos/${http.repository.projectPath.split("/").map(encodeURIComponent).join("/")}`;
  }

  async collect(identity: RequestIdentity): Promise<AdmissionResult> {
    const admission: ForgeCiAdmission = {
      state: "unknown", reason: "GitHub has not confirmed PR-eligible CI evidence.",
      action: "Refresh CI evidence before requesting recovery.",
      sourceHeadSha: identity.headSha, targetHeadSha: identity.targetHeadSha, gates: [], runs: [],
    };
    try {
      if (!identity.sourceRepository || !/^[^/\s]+\/[^/\s]+$/.test(identity.sourceRepository))
        throw new ForgeProviderError("The pull request has no verified source repository.");
      await this.requireCurrentTarget(identity);
      const evidence = await this.readEvidence(identity);
      const gates = await this.requiredGates(identity, evidence.classic);
      admission.gates = gates.map(gate => ({ ...gate, state: "unknown" }));
      const runs = await this.currentRuns(identity);
      const contexts = evidence.contexts;
      admission.runs = runs;
      admission.gates = gates.map(gate => ({ ...gate, state: this.gateAdmission(gate, contexts, runs) }));
      if (evidence.mergeSha) await this.requireCurrentMerge(identity, evidence.mergeSha);
      await this.requireCurrentRequest(identity);
      if (admission.gates.some(gate => gate.state === "unknown"))
        return this.unknown(admission, "Required CI has incomplete event, publisher, or workflow-run identity.");
      const eligibleRuns = runs.filter(run => run.eligible);
      const missing = admission.gates.filter(gate => gate.state === "missing");
      const running = eligibleRuns.some(run => activeRunStates.has(run.status));
      if ((!missing.length && gates.length) || running) {
        admission.state = "eligible";
        admission.reason = missing.length || evidence.rollupState === undefined
          ? "A current PR-eligible workflow run is awaiting required check results."
          : "Current required checks have PR-eligible event and publisher evidence.";
        admission.action = "Wait for current required checks and provider merge requirements.";
        const state = !missing.length && evidence.rollupState !== undefined
          ? rollupCheckState(evidence.rollupState) : running ? "pending" : undefined;
        return { admission, ...(state ? { state } : {}) };
      }
      if (!gates.length) {
        admission.state = "eligible";
        admission.reason = "The target branch has no required CI contexts.";
        admission.action = "Follow the provider's remaining merge requirements.";
        return { admission, ...(evidence.rollupState ? { state: rollupCheckState(evidence.rollupState) } : {}) };
      }
      if (eligibleRuns.length || runs.some(run => eligibleEvents.has(run.event)))
        return this.unknown(admission, "An eligible-event workflow has no confirmed current required gates or target binding. Refresh lagging metadata before recovery.");
      const validation = runs.some(run => !run.eligible && !eligibleEvents.has(run.event));
      admission.state = validation ? "validation_only" : "missing";
      const names = missing.map(gate => `${gate.context}${gate.appId === undefined ? "" : ` (app ${gate.appId})`}`).join(", ");
      admission.reason = validation
        ? `Required PR-eligible CI is missing for ${names}. Current validation runs use ineligible workflow events.`
        : `Required PR-eligible CI is missing for ${names}. No current eligible workflow event was confirmed.`;
      admission.action = "Request the owned PR CI recovery to obtain an eligible pull_request event.";
      return { admission, state: "unknown" };
    } catch (error) {
      if (error instanceof ForgeProviderUnavailableError) throw error;
      if (!(error instanceof ForgeProviderError)) throw error;
      return this.unknown(admission, `CI admission could not be verified: ${error.message}`);
    }
  }

  private unknown(admission: ForgeCiAdmission, reason: string): AdmissionResult {
    admission.state = "unknown";
    admission.reason = reason;
    admission.action = "Refresh and reconcile the CI evidence before requesting recovery.";
    return { admission };
  }

  private async readEvidence(identity: RequestIdentity): Promise<{
    classic: Record<string, unknown> | null; contexts: Record<string, unknown>[]; rollupState?: string; mergeSha?: string;
  }> {
    const [owner, name] = this.http.repository.projectPath.split("/");
    const response = record((await this.http.request("/graphql", {
      method: "POST", graphql: true,
      body: {
        query: `query ForgeCiAdmission($owner:String!,$name:String!,$number:Int!,$base:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$base){name prefix refUpdateRule{requiredStatusCheckContexts} branchProtectionRule{requiredStatusChecks{context app{databaseId}}}} pullRequest(number:$number){headRefOid headRefName baseRefName state headRef{target{... on Commit{...AdmissionCommit}}} potentialMergeCommit{...AdmissionCommit}}}}
          fragment AdmissionCommit on Commit{oid parents(first:3){nodes{oid}} statusCheckRollup{state contexts(first:100){nodes{__typename ... on CheckRun{databaseId name status conclusion isRequired(pullRequestNumber:$number) checkSuite{databaseId app{databaseId slug} workflowRun{databaseId runAttempt}}} ... on StatusContext{context state isRequired(pullRequestNumber:$number)}} pageInfo{hasNextPage}}}}`,
        variables: { owner, name, number: identity.number, base: `refs/heads/${identity.baseBranch}` },
      },
    })).body);
    if (response.errors !== undefined) throw new ForgeProviderError("GitHub denied the CI admission query.");
    const repository = record(record(response.data).repository);
    const ref = record(repository.ref);
    if (ref.name !== identity.baseBranch || ref.prefix !== "refs/heads/")
      throw new ForgeProviderError("The target branch CI policy is not bound to this request.");
    const request = record(repository.pullRequest);
    if (request.headRefOid !== identity.headSha ||
        request.headRefName !== identity.headBranch || request.baseRefName !== identity.baseBranch || request.state !== "OPEN")
      throw new ForgeProviderError("The source or target changed during CI admission inspection.", 409);
    const sourceCommit = record(record(request.headRef).target);
    if (ciSha(sourceCommit.oid) !== identity.headSha) throw new ForgeProviderError("The CI rollup belongs to another source.");
    const classic = ref.branchProtectionRule === null ? null : record(ref.branchProtectionRule);
    if (classic === null && ref.refUpdateRule !== null && list(record(ref.refUpdateRule).requiredStatusCheckContexts).length)
      throw new ForgeProviderError("Classic required CI publisher metadata is unavailable.");
    const mergeCommit = request.potentialMergeCommit === null ? undefined : record(request.potentialMergeCommit);
    const commit = mergeCommit?.statusCheckRollup === null ? sourceCommit : mergeCommit ?? sourceCommit;
    let mergeSha: string | undefined;
    if (commit === mergeCommit) {
      mergeSha = ciSha(commit.oid);
      const parents = list(record(commit.parents).nodes).map(value => ciSha(record(value).oid));
      if (parents.length !== 2 || parents[0] !== identity.targetHeadSha || parents[1] !== identity.headSha)
        throw new ForgeProviderError("The checked merge parents do not match the exact current target and source in order.", 409);
      await this.requireCurrentMerge(identity, mergeSha);
    }
    if (commit.statusCheckRollup === null) return { classic, contexts: [] };
    const rollup = record(commit.statusCheckRollup);
    const contexts = record(rollup.contexts);
    if (boolean(record(contexts.pageInfo).hasNextPage))
      throw new ForgeProviderError("CI admission exceeds the 100-context inspection bound.");
    const rollupState = string(rollup.state);
    rollupCheckState(rollupState);
    return { classic, contexts: list(contexts.nodes).map(record), rollupState, ...(mergeSha ? { mergeSha } : {}) };
  }

  private async requiredGates(identity: RequestIdentity, classic: Record<string, unknown> | null): Promise<RequiredGate[]> {
    const gates: RequiredGate[] = [];
    for (const value of await this.http.all(`${this.path}/rules/branches/${encodeURIComponent(identity.baseBranch)}`)) {
      const rule = record(value);
      if (rule.type !== "required_status_checks") continue;
      for (const value of list(record(rule.parameters).required_status_checks)) {
        const check = record(value);
        const context = string(check.context);
        if (!context) throw new ForgeProviderError("A required CI rule has no context name.");
        gates.push({ context, ...(check.integration_id == null ? {} : { appId: ciId(check.integration_id) }) });
      }
    }
    if (classic !== null) for (const value of list(classic.requiredStatusChecks)) {
      const check = record(value);
      const context = string(check.context);
      if (!context) throw new ForgeProviderError("A required CI context has no name.");
      gates.push({ context, ...(check.app === null ? {} : { appId: ciId(record(check.app).databaseId) }) });
    }
    return [...new Map(gates.map(gate => [`${gate.context}:${gate.appId ?? "any"}`, gate])).values()];
  }

  private async currentRuns(identity: RequestIdentity): Promise<ForgeCiAdmissionRun[]> {
    const runs: ForgeCiAdmissionRun[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await this.http.request(`${this.path}/actions/runs?head_sha=${identity.headSha}&per_page=100&page=${page}`);
      for (const value of list(record(response.body).workflow_runs)) {
        const raw = record(value);
        if (typeof raw.head_branch === "string" && raw.head_branch && raw.head_branch !== identity.headBranch) continue;
        if (ciSha(raw.head_sha) !== identity.headSha || record(raw.repository).full_name !== this.http.repository.projectPath)
          throw new ForgeProviderError("A workflow run does not match the requested source and repository.");
        if (identity.sourceRepository === undefined || record(raw.head_repository).full_name !== identity.sourceRepository)
          throw new ForgeProviderError("A workflow run does not confirm the pull request source repository.");
        const event = string(raw.event);
        if (!event || raw.head_branch !== identity.headBranch)
          throw new ForgeProviderError("A workflow run has no current source branch or event identity.");
        const linked = list(raw.pull_requests).some(value => {
          const request = record(value);
          return request.number === identity.number && record(request.head).sha === identity.headSha &&
            record(request.base).sha === identity.targetHeadSha;
        });
        let bound = linked;
        if (!bound && event === "push" && !list(raw.pull_requests).length &&
            raw.head_branch === identity.headBranch && identity.sourceRepository === this.http.repository.projectPath) {
          const comparison = record((await this.http.request(`${this.path}/compare/${identity.targetHeadSha}...${identity.headSha}`)).body);
          bound = ciSha(record(comparison.base_commit).sha) === identity.targetHeadSha &&
            ciSha(record(comparison.merge_base_commit).sha) === identity.targetHeadSha;
        }
        const status = string(raw.status);
        if (status !== "completed" && !activeRunStates.has(status)) throw new ForgeProviderError("A workflow run has an unknown status.");
        if (status === "completed" ? !runConclusions.has(String(raw.conclusion)) : raw.conclusion !== null)
          throw new ForgeProviderError("A workflow run has an incomplete or inconsistent conclusion.");
        const createdAt = string(raw.created_at);
        if (!Number.isFinite(Date.parse(createdAt))) throw new ForgeProviderError("A workflow run has no creation identity.");
        const run: ForgeCiAdmissionRun = {
          runId: String(ciId(raw.id)), runAttempt: ciId(raw.run_attempt), checkSuiteId: String(ciId(raw.check_suite_id)),
          event, headSha: identity.headSha, status, createdAt, url: ciUrl(raw.html_url),
          ...(raw.conclusion === null ? {} : { conclusion: string(raw.conclusion) }),
          eligible: eligibleEvents.has(event) && bound,
          ...(bound ? { pullRequestNumber: identity.number, targetHeadSha: identity.targetHeadSha } : {}),
        };
        if (runs.some(previous => previous.runId === run.runId))
          throw new ForgeProviderError("GitHub returned duplicate workflow-run identities.");
        runs.push(run);
      }
      if (!hasNextPage(response.headers)) return runs;
    }
    throw new ForgeProviderError("CI admission exceeds the workflow-run inventory bound.");
  }

  private gateAdmission(gate: RequiredGate, contexts: Record<string, unknown>[], runs: ForgeCiAdmissionRun[]): "missing" | "eligible" | "unknown" {
    const matching = contexts.filter(context => (context.__typename === "CheckRun" ? context.name : context.context) === gate.context);
    let unknown = false;
    for (const context of matching) {
      if (!boolean(context.isRequired)) continue;
      if (context.__typename === "StatusContext") {
        if (gate.appId === undefined) return "eligible";
        unknown = true;
        continue;
      }
      if (context.__typename !== "CheckRun") return "unknown";
      const suite = record(context.checkSuite);
      const app = record(suite.app);
      const appId = ciId(app.databaseId);
      const slug = string(app.slug);
      if (!slug) throw new ForgeProviderError("A CI check has no publisher slug.");
      if (gate.appId !== undefined && appId !== gate.appId) continue;
      if (slug !== "github-actions") {
        if (suite.workflowRun === null) return "eligible";
        unknown = true;
        continue;
      }
      const workflow = record(suite.workflowRun);
      const run = runs.find(run => run.runId === String(ciId(workflow.databaseId)) &&
        run.runAttempt === ciId(workflow.runAttempt) && run.checkSuiteId === String(ciId(suite.databaseId)));
      if (!run) { unknown = true; continue; }
      if (run.eligible) return "eligible";
    }
    return unknown ? "unknown" : "missing";
  }

  private async requireCurrentRequest(identity: RequestIdentity): Promise<void> {
    const request = record((await this.http.request(`${this.path}/pulls/${identity.number}`)).body);
    if (request.number !== identity.number || request.state !== "open" || request.merged !== false ||
        record(request.head).sha !== identity.headSha ||
        record(request.head).ref !== identity.headBranch || record(request.base).ref !== identity.baseBranch ||
        record(record(request.head).repo).full_name !== identity.sourceRepository ||
        record(record(request.base).repo).full_name !== this.http.repository.projectPath)
      throw new ForgeProviderError("The source or target changed during CI admission inspection.", 409);
    await this.requireCurrentTarget(identity);
  }

  private async requireCurrentTarget(identity: RequestIdentity): Promise<void> {
    const observed = await readGitHubTargetHead(this.http, identity.baseBranch);
    if (observed !== identity.targetHeadSha)
      throw new ForgeProviderError(`The target refs/heads/${identity.baseBranch} changed during CI admission: expected ${identity.targetHeadSha}, observed ${observed}.`, 409);
  }

  private async requireCurrentMerge(identity: RequestIdentity, mergeSha: string): Promise<void> {
    const merge = record((await this.http.request(`${this.path}/git/ref/pull/${identity.number}/merge`)).body);
    if (merge.ref !== `refs/pull/${identity.number}/merge` || record(merge.object).type !== "commit" ||
        ciSha(record(merge.object).sha) !== mergeSha)
      throw new ForgeProviderError("The checked merge is no longer the current pull-request merge identity.", 409);
  }
}

function rollupCheckState(state: string): CheckState {
  if (state === "SUCCESS") return "passed";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  if (state === "FAILURE" || state === "ERROR") return "failed";
  throw new ForgeProviderError("The CI rollup has an unknown state.");
}
