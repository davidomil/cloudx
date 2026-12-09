import { createHash } from "node:crypto";
import { MAX_FORGE_CI_DIAGNOSTIC_JOBS, hasManualCiRepairEvidence, type ForgeChangeRequest, type ForgeCiDiagnostic } from "@cloudx/shared";
import { ForgeHttpClient, hasNextPage } from "./ForgeHttpClient.js";
import { ForgeProviderError } from "./ForgeProvider.js";
import { boolean, integer, invalid, list, record, string } from "./validation.js";
import { CiLogBudget, ciDiagnostic, ciEvidenceFailure, ciId, ciJobName, ciSha, ciUrl, classifyDiagnostic, finishCiDiagnostic, maxCiCurrentRuns, maxCiDependencyJobs, maxCiInventoryJobs, maxCiRequiredFailures, type CiJob } from "./ciEvidence.js";

import { GitHubWorkflowDependencies } from "./GitHubWorkflowDependencies.js";
import { readGitHubTargetHead } from "./githubTargetRef.js";

interface WorkflowRunIdentity {
  runId: number;
  runAttempt: number;
}

interface RequiredFailure extends WorkflowRunIdentity {
  checkId: number;
  name: string;
  conclusion: string;
}

export class GitHubCiDiagnostics {
  private readonly path: string;

  constructor(private readonly http: ForgeHttpClient) {
    this.path = `/repos/${http.repository.projectPath.split("/").map(encodeURIComponent).join("/")}`;
  }

  async collect(change: ForgeChangeRequest): Promise<ForgeCiDiagnostic> {
    const diagnostic = ciDiagnostic(this.http.repository, change);
    const retryableJobs = new Set<CiJob>();
    const logBudget = new CiLogBudget();
    const inspectedJobs = new Set<string>();
    const runEvidence = new Map<number, {
      failure: RequiredFailure;
      run: Record<string, unknown>;
      sourceWorkflowEventMatches?: (candidate: Record<string, unknown>) => boolean;
      identities: Map<number, string>;
      gates: Array<{ workflow: GitHubWorkflowDependencies; id: number; dependencies: string[] }>;
      artifactSteps: Array<{ workflow: GitHubWorkflowDependencies; id: number; failedStep: NonNullable<CiJob["failedStep"]> }>;
    }>();
    const provedCheckouts = new Set<CiJob>();
    try {
      if (!change.targetHeadSha) throw new ForgeProviderError("CI repair requires a current target head.");
      if (change.checks?.reason === "superseded_merge_identity") {
        diagnostic.state = "obsolete"; diagnostic.reason = "CI tested a superseded merge identity.";
        return finishCiDiagnostic(diagnostic);
      }
      if (change.checks?.reason === "pending_merge_identity") {
        diagnostic.state = "pending"; diagnostic.reason = "CI is waiting for the current merge identity.";
        return finishCiDiagnostic(diagnostic);
      }
      const failures = await this.requiredFailures(change, diagnostic);
      if (!failures || !failures.length) return finishCiDiagnostic(diagnostic);
      if (failures.length > maxCiRequiredFailures) throw new ForgeProviderError("Too many required CI failures to diagnose safely.");
      for (const failure of failures) {
        const run = record((await this.http.request(`${this.path}/actions/runs/${failure.runId}`)).body);
        if (!this.currentRun(run, failure, change)) {
          diagnostic.state = "obsolete"; diagnostic.reason = "CI run no longer matches the current source, base, or run attempt.";
          return finishCiDiagnostic(diagnostic);
        }
        if (run.status !== "completed") {
          diagnostic.state = "pending"; diagnostic.reason = "The required CI run is still running.";
          return finishCiDiagnostic(diagnostic);
        }
        if (!["failure", "timed_out"].includes(string(run.conclusion)))
          throw new ForgeProviderError("The CI run does not confirm a terminal failure.");
        let snapshot = runEvidence.get(failure.runId);
        if (!snapshot) {
          snapshot = { failure, run, identities: new Map(), gates: [], artifactSteps: [] };
          runEvidence.set(failure.runId, snapshot);
        }
        const jobs = await this.jobs(failure);
        const job = jobs.find(job => this.checkId(job) === failure.checkId);
        if (!job || ciId(job.run_id) !== failure.runId || ciSha(job.head_sha) !== ciSha(run.head_sha) ||
            job.status !== "completed" || string(job.conclusion).toUpperCase() !== failure.conclusion)
          throw new ForgeProviderError("The failed check does not match a terminal workflow job.");
        if (job.name !== failure.name) throw new ForgeProviderError("The required check and workflow job names differ.");
        const identities = new Map<number, string>();
        const dependencyIdentities = new Map<number, string>();
        const observeDependency = (dependency: Record<string, unknown>): void => {
          if (ciId(dependency.run_id) !== failure.runId || ciSha(dependency.head_sha) !== change.headSha ||
              dependency.run_attempt !== undefined && ciId(dependency.run_attempt) !== failure.runAttempt)
            throw new ForgeProviderError("A CI dependency does not match this run attempt and source.");
          dependencyIdentities.set(ciId(dependency.id), this.jobIdentity(dependency));
        };
        const active = new Set<number>();
        const completed = new Set<number>();
        const resolvedGates = new Set<number>();
        const artifactSteps = new Map<number, NonNullable<CiJob["failedStep"]>>();
        let workflow: GitHubWorkflowDependencies | undefined;
        let workflowSha: string | undefined;
        let workflowBlobSha: string | undefined;
        let sourceWorkflowVerified = false;
        const sourceWorkflowEventMatches = (candidate: Record<string, unknown>): boolean => candidate.event === "pull_request" &&
          list(candidate.pull_requests).some(value => {
            const request = record(value);
            return request.number === change.number && record(request.head).sha === change.headSha &&
              record(request.base).sha === change.targetHeadSha;
          });
        const loadWorkflow = async (testedSha?: string): Promise<boolean> => {
          if (!workflow) {
            workflowSha = await this.workflowRevision(run, change, diagnostic);
            if (!workflowSha) return false;
            const pinned = await this.pinnedWorkflow(run, workflowSha);
            workflow = pinned.dependencies;
            workflowBlobSha = pinned.blobSha;
          }
          if (testedSha && testedSha !== workflowSha) {
            if (testedSha !== change.headSha || run.event !== "pull_request")
              throw new ForgeProviderError("The dependency checkout differs from the pinned aggregate workflow revision.");
            if (!sourceWorkflowVerified) {
              if (!sourceWorkflowEventMatches(run))
                throw new ForgeProviderError("The source checkout does not bind the workflow event to the current target.");
              const checkedOut = await this.pinnedWorkflow(run, testedSha);
              if (checkedOut.blobSha !== workflowBlobSha)
                throw new ForgeProviderError("The source checkout workflow differs from the pinned event workflow.");
              sourceWorkflowVerified = true;
            }
          }
          return true;
        };
        const inspect = async (producer: Record<string, unknown>, gate?: CiJob["requiredGate"]): Promise<boolean> => {
          const jobId = ciId(producer.id);
          if (active.has(jobId)) throw new ForgeProviderError("Aggregate dependencies form a cycle.");
          inspectedJobs.add(`${failure.runId}:${failure.runAttempt}:${jobId}`);
          if (inspectedJobs.size > maxCiDependencyJobs)
            throw new ForgeProviderError("Too many failed CI dependencies to diagnose safely.");
          if (ciId(producer.run_id) !== failure.runId || ciSha(producer.head_sha) !== change.headSha ||
              producer.run_attempt !== undefined && ciId(producer.run_attempt) !== failure.runAttempt ||
              producer.status !== "completed" || !["failure", "timed_out"].includes(string(producer.conclusion)))
            throw new ForgeProviderError("A failed dependency does not match this terminal run attempt and source.");
          const identity = this.jobIdentity(producer);
          if (identities.has(jobId) && identities.get(jobId) !== identity)
            throw new ForgeProviderError("A shared dependency changed its job identity.");
          identities.set(jobId, identity);
          if (completed.has(jobId)) return true;
          active.add(jobId);
          try {
            const existing = diagnostic.jobs.find(job => job.runId === String(failure.runId) && job.runAttempt === failure.runAttempt && job.jobId === String(jobId));
            if (existing) {
              if (!await loadWorkflow(existing.testedSha)) return false;
              const inspected = Boolean(existing.testedSha);
              if (inspected) completed.add(jobId);
              return inspected;
            }
            // An aggregate gate needs one temporary slot until its leaves are resolved.
            if (diagnostic.jobs.length > MAX_FORGE_CI_DIAGNOSTIC_JOBS)
              throw new ForgeProviderError("Too many failed CI leaves to retain safely.");
            const evidence: CiJob = {
              runId: String(failure.runId), runAttempt: failure.runAttempt, jobId: String(jobId),
              name: ciJobName(producer.name), url: ciUrl(producer.html_url), conclusion: string(producer.conclusion),
              classification: "unknown", ...(gate ? { requiredGate: gate } : {}),
            };
            const failedSteps = this.failedSteps(producer);
            const failedStep = failedSteps.length === 1 ? { name: failedSteps[0].name, number: failedSteps[0].number } : undefined;
            const providerTimeout = failedSteps.some(step => step.conclusion === "timed_out");
            if (failedStep) evidence.failedStep = failedStep;
            diagnostic.jobs.push(evidence);
            const collected = await this.http.ciLogEvidence(`${this.path}/actions/jobs/${jobId}/logs`, logBudget);
            Object.assign(evidence, { log: collected.log, classification: collected.classification });
            if (providerTimeout && !["credentials", "policy"].includes(evidence.classification))
              evidence.classification = "infrastructure";
            if (["credentials", "policy"].includes(evidence.classification) ||
                evidence.classification === "infrastructure" && (providerTimeout || !collected.artifactTransportFailure)) {
              classifyDiagnostic(diagnostic);
              return false;
            }
            if (collected.checkout.invalid || collected.checkout.shas.length > 1)
              throw new ForgeProviderError("The complete job log does not prove one tested checkout revision in the configured repository.");
            const testedSha = collected.checkout.shas[0];
            if (testedSha) {
              if (workflow && !await loadWorkflow(testedSha)) return false;
              if (!await this.testedCurrentCommit(testedSha, change, diagnostic)) return false;
              evidence.testedSha = testedSha;
              provedCheckouts.add(evidence);
            }
            if (collected.artifactTransportFailure && failedStep && evidence.classification !== "code") {
              if (!await loadWorkflow(testedSha)) return false;
              if (testedSha && testedSha !== workflowSha)
                throw new ForgeProviderError("The artifact checkout differs from the pinned aggregate workflow revision.");
              if (workflow!.pinnedArtifactStep(producer, failedStep, jobs, observeDependency)) {
                const step = await this.http.ciLogEvidence(`${this.path}/actions/jobs/${jobId}/steps/${failedStep.number}/logs`, logBudget);
                if (step.artifactTransportFailure && !["code", "credentials", "policy"].includes(step.classification)) {
                  evidence.classification = "infrastructure";
                  retryableJobs.add(evidence);
                  evidence.testedSha ??= workflowSha;
                  completed.add(jobId);
                  artifactSteps.set(jobId, failedStep);
                  return true;
                }
              }
            }
            if (evidence.classification === "infrastructure") {
              classifyDiagnostic(diagnostic);
              return false;
            }
            if (!await loadWorkflow(testedSha)) return false;
            const dependencies = workflow!.failedDependencies(producer, jobs, observeDependency);
            resolvedGates.add(jobId);
            if (!dependencies.length) {
              if (!testedSha && workflow!.isLeaf(producer))
                throw new ForgeProviderError("The complete leaf job log does not prove a tested checkout revision in the configured repository.");
              evidence.testedSha ??= workflowSha;
              completed.add(jobId);
              return true;
            }
            diagnostic.jobs.pop();
            const requiredGate = gate ?? { jobId: evidence.jobId, name: evidence.name, url: evidence.url, log: evidence.log! };
            for (const dependency of dependencies) if (!await inspect(dependency, requiredGate)) return false;
            completed.add(jobId);
            return true;
          } finally {
            active.delete(jobId);
          }
        };
        const inspected = await inspect(job);
        if (sourceWorkflowVerified) snapshot.sourceWorkflowEventMatches = sourceWorkflowEventMatches;
        if (diagnostic.jobs.length > MAX_FORGE_CI_DIAGNOSTIC_JOBS)
          throw new ForgeProviderError("Too many failed CI leaves to retain safely.");
        const producers = diagnostic.jobs.filter(job => job.runId === String(failure.runId) && job.runAttempt === failure.runAttempt);
        const runTestedSha = producers.at(-1)?.testedSha;
        if (inspected) {
          if (new Set(producers.map(job => job.testedSha)).size !== 1)
            throw new ForgeProviderError("The failed producers do not prove one tested checkout revision.");
          const testedShas = new Set(diagnostic.jobs.map(job => job.testedSha));
          if (testedShas.size === 1) diagnostic.testedSha = runTestedSha;
          else delete diagnostic.testedSha;
        }
        const current = record((await this.http.request(`${this.path}/actions/runs/${failure.runId}`)).body);
        const currentJobs = await this.jobs(failure);
        if (!this.currentRun(current, failure, change) || current.status !== "completed" || current.conclusion !== run.conclusion ||
            current.path !== run.path || current.workflow_id !== run.workflow_id || current.event !== run.event ||
            sourceWorkflowVerified && !sourceWorkflowEventMatches(current) ||
            [...identities, ...dependencyIdentities].some(([id, identity]) => {
              const matches = currentJobs.filter(job => ciId(job.id) === id);
              return matches.length !== 1 || this.jobIdentity(matches[0]) !== identity;
            })) {
          diagnostic.state = "obsolete"; diagnostic.reason = "CI was rerun or its job or workflow identity changed while reading logs.";
          return finishCiDiagnostic(diagnostic);
        }
        // Re-resolve the pinned dependency graph too: a successful sibling becoming
        // a failed dependency must invalidate this evidence, even if selected IDs stayed fixed.
        if (workflow) {
          for (const [id, failedStep] of artifactSteps) {
            const selected = currentJobs.find(job => ciId(job.id) === id)!;
            if (!workflow.pinnedArtifactStep(selected, failedStep, currentJobs)) {
              diagnostic.state = "obsolete"; diagnostic.reason = "Artifact action dependencies changed while reading failure evidence.";
              return finishCiDiagnostic(diagnostic);
            }
            snapshot.artifactSteps.push({ workflow, id, failedStep });
          }
          for (const id of resolvedGates) {
            const previous = jobs.find(job => ciId(job.id) === id)!;
            const selected = currentJobs.find(job => ciId(job.id) === id)!;
            const before = workflow.failedDependencies(previous, jobs).map(job => this.jobIdentity(job)).sort();
            const after = workflow.failedDependencies(selected, currentJobs).map(job => this.jobIdentity(job)).sort();
            if (JSON.stringify(before) !== JSON.stringify(after)) {
              diagnostic.state = "obsolete"; diagnostic.reason = "Aggregate dependencies changed while reading failure evidence.";
              return finishCiDiagnostic(diagnostic);
            }
            snapshot.gates.push({ workflow, id, dependencies: before });
          }
        }
        for (const [id, identity] of [...identities, ...dependencyIdentities]) {
          const previous = snapshot.identities.get(id);
          if (previous && previous !== identity) {
            diagnostic.state = "obsolete"; diagnostic.reason = "A shared CI dependency changed while reading the complete failure set.";
            return finishCiDiagnostic(diagnostic);
          }
          snapshot.identities.set(id, identity);
        }
        if (!inspected) return finishCiDiagnostic(diagnostic);
        if (!await this.testedCurrentCommit(runTestedSha!, change, diagnostic)) return finishCiDiagnostic(diagnostic);
      }
      // Earlier roots must still match after the last leaf was scanned.
      for (const { failure, run, identities, gates, artifactSteps, sourceWorkflowEventMatches } of runEvidence.values()) {
        const current = record((await this.http.request(`${this.path}/actions/runs/${failure.runId}`)).body);
        const currentJobs = await this.jobs(failure);
        if (!this.currentRun(current, failure, change) || current.status !== "completed" || current.conclusion !== run.conclusion ||
            current.path !== run.path || current.workflow_id !== run.workflow_id || current.event !== run.event ||
            sourceWorkflowEventMatches && !sourceWorkflowEventMatches(current) ||
            [...identities].some(([id, identity]) => {
              const selected = currentJobs.filter(job => ciId(job.id) === id);
              return selected.length !== 1 || this.jobIdentity(selected[0]) !== identity;
            }) || gates.some(({ workflow, id, dependencies }) => {
              const selected = currentJobs.find(job => ciId(job.id) === id)!;
              return JSON.stringify(workflow.failedDependencies(selected, currentJobs).map(job => this.jobIdentity(job)).sort()) !== JSON.stringify(dependencies);
            }) || artifactSteps.some(({ workflow, id, failedStep }) => {
              const selected = currentJobs.find(job => ciId(job.id) === id)!;
              return !workflow.pinnedArtifactStep(selected, failedStep, currentJobs);
            })) {
          diagnostic.state = "obsolete"; diagnostic.reason = "CI run or dependency identities changed before the complete failure set was verified.";
          return finishCiDiagnostic(diagnostic);
        }
      }
      const latest = await this.requiredFailures(change, diagnostic);
      if (!latest || JSON.stringify(latest) !== JSON.stringify(failures)) {
        diagnostic.state = "obsolete"; diagnostic.reason = "Required CI changed while reading failure evidence.";
      } else {
        classifyDiagnostic(diagnostic);
        if (diagnostic.jobs.every(job => provedCheckouts.has(job)) &&
            hasManualCiRepairEvidence({ ...diagnostic, manualRepairEligible: true })) {
          diagnostic.manualRepairEligible = true;
          diagnostic.reason += " After inspecting the cause, use Continue CI repair with specific instructions.";
        }
        for (const job of retryableJobs) job.retryableFailure = "artifact_transport";
      }
    } catch (error) {
      diagnostic.state = "blocked"; diagnostic.reason = ciEvidenceFailure(error);
    }
    return finishCiDiagnostic(diagnostic);
  }

  private async requiredFailures(change: ForgeChangeRequest, diagnostic: ForgeCiDiagnostic): Promise<RequiredFailure[] | undefined> {
    if (!await this.currentTarget(change, diagnostic)) return;
    const [owner, name] = this.http.repository.projectPath.split("/");
    const failures: RequiredFailure[] = [];
    let cursor: string | null = null;
    let pending = false;
    let cancelledRequired = false;
    const observedRuns = new Map<number, WorkflowRunIdentity>();
    let contextCount = 0;
    for (let page = 0; page < 20; page++) {
      const response = record((await this.http.request("/graphql", {
        method: "POST", graphql: true, body: {
          query: "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){number state headRefOid headRefName baseRefName headRef{target{... on Commit{oid statusCheckRollup{contexts(first:100,after:$cursor){nodes{__typename ... on CheckRun{databaseId name status conclusion isRequired(pullRequestNumber:$number) checkSuite{workflowRun{databaseId runAttempt}}} ... on StatusContext{context state isRequired(pullRequestNumber:$number)}} pageInfo{hasNextPage endCursor}}}}}}}}}",
          variables: { owner, name, number: change.number, cursor },
        },
      })).body);
      if (response.errors !== undefined) throw new ForgeProviderError("GitHub could not verify required CI evidence.");
      const request = record(record(record(response.data).repository).pullRequest);
      if (integer(request.number) !== change.number) return invalid();
      if (request.state !== "OPEN" || ciSha(request.headRefOid) !== change.headSha ||
          request.headRefName !== change.headBranch || request.baseRefName !== change.baseBranch) {
        diagnostic.state = "obsolete"; diagnostic.reason = "The request source, branches, or open state changed.";
        return;
      }
      const commit = record(record(request.headRef).target);
      if (ciSha(commit.oid) !== change.headSha) return invalid();
      if (commit.statusCheckRollup === null) break;
      const contexts = record(record(commit.statusCheckRollup).contexts);
      const nodes = list(contexts.nodes);
      contextCount += nodes.length;
      if (contextCount > maxCiInventoryJobs) throw new ForgeProviderError("Required CI context evidence exceeds the supported inventory bound.");
      for (const value of nodes) {
        const context = record(value);
        const required = boolean(context.isRequired);
        if (context.__typename === "CheckRun" && context.checkSuite !== null) {
          const workflowRun = record(context.checkSuite).workflowRun;
          if (workflowRun !== null && workflowRun !== undefined) {
            const run = record(workflowRun);
            const identity = { runId: ciId(run.databaseId), runAttempt: ciId(run.runAttempt) };
            const previous = observedRuns.get(identity.runId);
            if (previous && previous.runAttempt !== identity.runAttempt)
              throw new ForgeProviderError("CI contexts contain conflicting workflow run attempts.");
            observedRuns.set(identity.runId, identity);
          }
        }
        if (!required) continue;
        if (context.__typename === "StatusContext") {
          if (["FAILURE", "ERROR"].includes(string(context.state)))
            throw new ForgeProviderError("A required external CI status has no supported job-log identity.");
          pending ||= ["PENDING", "EXPECTED"].includes(string(context.state));
          continue;
        }
        if (context.__typename !== "CheckRun") return invalid();
        if (context.status !== "COMPLETED") { pending = true; continue; }
        if (["ACTION_REQUIRED", "STARTUP_FAILURE"].includes(String(context.conclusion)))
          throw new ForgeProviderError("Required CI needs policy or infrastructure intervention.");
        if (!["FAILURE", "TIMED_OUT"].includes(String(context.conclusion))) {
          cancelledRequired ||= context.conclusion === "CANCELLED";
          continue;
        }
        const run = record(record(context.checkSuite).workflowRun);
        failures.push({ checkId: ciId(context.databaseId), runId: ciId(run.databaseId), runAttempt: ciId(run.runAttempt), name: string(context.name), conclusion: string(context.conclusion) });
      }
      const pageInfo = record(contexts.pageInfo);
      if (!boolean(pageInfo.hasNextPage)) break;
      const next = string(pageInfo.endCursor);
      if (!next || next === cursor || page === 19) throw new ForgeProviderError("Required CI context evidence exceeds the supported bound.");
      cursor = next;
    }
    if (observedRuns.size > maxCiCurrentRuns)
      throw new ForgeProviderError("Too many current CI runs to inspect safely.");
    if (!await this.currentTarget(change, diagnostic)) return;
    if (!failures.length && !pending && !cancelledRequired) {
      for (const observed of observedRuns.values()) {
        const run = record((await this.http.request(`${this.path}/actions/runs/${observed.runId}`)).body);
        if (!this.currentRun(run, observed, change)) {
          diagnostic.state = "obsolete"; diagnostic.reason = "CI run no longer matches the current source or run attempt.";
          return;
        }
        pending ||= run.status !== "completed";
      }
    }
    if (!failures.length) {
      diagnostic.state = pending ? "pending" : "blocked";
      diagnostic.reason = pending ? "Required CI is pending; the current run may still be producing required gates." : "No current required failed or timed-out CI job was found; cancelled, skipped, and optional jobs do not trigger repair.";
    }
    if (new Set(failures.map(failure => failure.checkId)).size !== failures.length)
      throw new ForgeProviderError("GitHub returned duplicate failed check identities.");
    return failures.sort((a, b) => a.checkId - b.checkId);
  }

  private currentRun(run: Record<string, unknown>, failure: WorkflowRunIdentity, change: ForgeChangeRequest): boolean {
    if (ciId(run.id) !== failure.runId || ciId(run.run_attempt) !== failure.runAttempt || !failure.runAttempt ||
        ciSha(run.head_sha) !== change.headSha || record(run.repository).full_name !== this.http.repository.projectPath) return false;
    const requests = list(run.pull_requests);
    if (!requests.length) {
      if (run.event === "push" && run.head_branch === change.headBranch) return true;
      throw new ForgeProviderError("GitHub supplied no request or source-branch binding for this CI run.");
    }
    return requests.some(value => {
      const request = record(value);
      return integer(request.number) === change.number && ciSha(record(request.head).sha) === change.headSha;
    });
  }

  private async currentTarget(change: ForgeChangeRequest, diagnostic: ForgeCiDiagnostic): Promise<boolean> {
    const observed = await readGitHubTargetHead(this.http, change.baseBranch);
    const expected = ciSha(change.targetHeadSha);
    if (observed === expected) return true;
    diagnostic.state = "obsolete";
    diagnostic.reason = `The target refs/heads/${change.baseBranch} changed: expected ${expected}, observed ${observed}.`;
    return false;
  }

  private jobIdentity(job: Record<string, unknown>): string {
    return JSON.stringify([ciId(job.id), this.checkId(job), ciId(job.run_id), job.run_attempt,
      ciSha(job.head_sha), ciJobName(job.name), ciUrl(job.html_url), job.status, job.conclusion, job.steps]);
  }

  private failedSteps(job: Record<string, unknown>): { name: string; number: number; conclusion: string }[] {
    if (job.steps === undefined) return [];
    const steps = list(job.steps).map(record);
    if (new Set(steps.map(step => ciId(step.number))).size !== steps.length)
      throw new ForgeProviderError("GitHub returned duplicate workflow step identities.");
    return steps.filter(step => step.status === "completed" && ["failure", "timed_out"].includes(String(step.conclusion)))
      .map(step => ({ name: ciJobName(step.name), number: ciId(step.number), conclusion: string(step.conclusion) }));
  }

  private async workflowRevision(run: Record<string, unknown>, change: ForgeChangeRequest, diagnostic: ForgeCiDiagnostic): Promise<string | undefined> {
    let revision: string;
    if (run.event === "push") revision = change.headSha;
    else if (run.event === "pull_request") {
      const merge = record((await this.http.request(`${this.path}/git/ref/pull/${change.number}/merge`)).body);
      if (merge.ref !== `refs/pull/${change.number}/merge` || record(merge.object).type !== "commit") return invalid();
      revision = ciSha(record(merge.object).sha);
    } else throw new ForgeProviderError("The job has no checkout revision or supported immutable aggregate workflow event binding.");
    return await this.testedCurrentCommit(revision, change, diagnostic) ? revision : undefined;
  }

  private async pinnedWorkflow(run: Record<string, unknown>, revision: string): Promise<{ dependencies: GitHubWorkflowDependencies; blobSha: string }> {
    ciId(run.workflow_id);
    const path = string(run.path);
    if (!/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(path))
      throw new ForgeProviderError("The CI run does not identify a supported workflow path.");
    const file = record((await this.http.request(`${this.path}/contents/${path}?ref=${revision}`)).body);
    if (file.type !== "file" || file.path !== path || file.encoding !== "base64" ||
        !Number.isSafeInteger(file.size) || Number(file.size) > 1_000_000) return invalid();
    const content = Buffer.from(string(file.content), "base64");
    const sha = ciSha(file.sha);
    const identity = createHash(sha.length === 40 ? "sha1" : "sha256").update(`blob ${content.length}\0`).update(content).digest("hex");
    if (content.length !== file.size || identity !== sha) throw new ForgeProviderError("The pinned workflow content does not match its Git blob identity.");
    return { dependencies: new GitHubWorkflowDependencies(content.toString("utf8")), blobSha: sha };
  }

  private async testedCurrentCommit(testedSha: string, change: ForgeChangeRequest, diagnostic: ForgeCiDiagnostic): Promise<boolean> {
    if (!await this.currentTarget(change, diagnostic)) return false;
    const request = record((await this.http.request(`${this.path}/pulls/${change.number}`)).body);
    if (integer(request.number) !== change.number || record(record(request.base).repo).full_name !== this.http.repository.projectPath)
      throw new ForgeProviderError("GitHub did not confirm the tested request repository.");
    if (request.state !== "open" || request.merged !== false || ciSha(record(request.head).sha) !== change.headSha ||
        record(request.head).ref !== change.headBranch || record(request.base).ref !== change.baseBranch) {
      diagnostic.state = "obsolete"; diagnostic.reason = "The source, target branch, or open state changed before confirming the tested checkout.";
      return false;
    }
    if (testedSha === change.headSha) {
      const comparison = record((await this.http.request(`${this.path}/compare/${change.targetHeadSha}...${testedSha}`)).body);
      if (ciSha(record(comparison.base_commit).sha) !== change.targetHeadSha || ciSha(record(comparison.merge_base_commit).sha) !== change.targetHeadSha) {
        diagnostic.state = "obsolete"; diagnostic.reason = "The tested source checkout does not include the current target commit.";
        return false;
      }
      return true;
    }
    if (request.mergeable === null) {
      diagnostic.state = "pending"; diagnostic.reason = "GitHub is still computing the current test merge.";
      return false;
    }
    if (request.mergeable !== true) throw new ForgeProviderError("GitHub has not confirmed a mergeable test identity.");
    const mergeRef = record((await this.http.request(`${this.path}/git/ref/pull/${change.number}/merge`)).body);
    const object = record(mergeRef.object);
    if (mergeRef.ref !== `refs/pull/${change.number}/merge` || object.type !== "commit")
      throw new ForgeProviderError("GitHub did not confirm the exact pull-request merge ref.");
    if (ciSha(object.sha) !== testedSha) {
      diagnostic.state = "obsolete"; diagnostic.reason = "The failing job checked out a superseded test merge.";
      return false;
    }
    const commit = record((await this.http.request(`${this.path}/git/commits/${testedSha}`)).body);
    const parents = list(commit.parents).map(value => ciSha(record(value).sha));
    if (ciSha(commit.sha) !== testedSha || parents.length !== 2 || parents[0] !== change.targetHeadSha || parents[1] !== change.headSha) {
      diagnostic.state = "obsolete"; diagnostic.reason = "The tested merge parents do not match the exact current target and source in order.";
      return false;
    }
    return true;
  }

  private async jobs(failure: RequiredFailure): Promise<Record<string, unknown>[]> {
    const jobs: Record<string, unknown>[] = [];
    for (let page = 1; page <= 20; page++) {
      const response = await this.http.request(`${this.path}/actions/runs/${failure.runId}/attempts/${failure.runAttempt}/jobs?per_page=100&page=${page}`);
      jobs.push(...list(record(response.body).jobs).map(record));
      if (jobs.length > maxCiInventoryJobs) throw new ForgeProviderError("The CI run exceeds the job inventory bound.");
      if (!hasNextPage(response.headers)) {
        if (new Set(jobs.map(job => ciId(job.id))).size !== jobs.length) throw new ForgeProviderError("GitHub returned duplicate workflow job identities.");
        return jobs;
      }
    }
    throw new ForgeProviderError("The CI run exceeds 2,000 jobs.");
  }

  private checkId(job: Record<string, unknown>): number {
    const url = new URL(ciUrl(job.check_run_url));
    const expected = new URL(`${this.http.repository.apiUrl}${this.path}/check-runs/`);
    if (url.origin !== expected.origin || !url.pathname.startsWith(expected.pathname)) return invalid();
    const id = url.pathname.slice(expected.pathname.length);
    if (!/^\d+$/.test(id)) return invalid();
    return ciId(Number(id));
  }
}
