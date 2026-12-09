import { createHash } from "node:crypto";
import type { ForgeCiAdmissionLease, ForgeCiAdmissionSnapshot } from "@cloudx/shared";
import { ForgeHttpClient } from "./ForgeHttpClient.js";
import { ForgeMutationUncertainError, ForgeProviderError, ForgeProviderUnavailableError } from "./ForgeProvider.js";
import { integer, record, string } from "./validation.js";
import { readGitHubTargetHead } from "./githubTargetRef.js";

export class GitHubCiAdmissionRequest {
  constructor(private readonly http: ForgeHttpClient) {}

  async inspect(lease: ForgeCiAdmissionLease): Promise<ForgeCiAdmissionSnapshot> {
    this.requireLease(lease);
    await this.requireCurrentTarget(lease);
    const before = await this.readRequest(lease);
    const reviews = await this.http.all(`${this.path(lease)}/reviews`, { requireCompletePages: true });
    const reviewsDigest = digestReviews(reviews);
    const after = await this.readRequest(lease);
    if (before !== after)
      throw new ForgeProviderError("The pull request state changed while checking CI recovery. Reconcile it before continuing.", 409);
    await this.requireCurrentTarget(lease);
    return { ...lease, state: after, merged: false, reviewsDigest };
  }

  async setState(
    lease: ForgeCiAdmissionLease,
    state: "open" | "closed",
    expectedReviewsDigest: string,
  ): Promise<ForgeCiAdmissionSnapshot> {
    if (!["open", "closed"].includes(state) || !/^[a-f0-9]{64}$/.test(expectedReviewsDigest))
      throw new ForgeProviderError("CI recovery requires a request state and a verified reviews digest.");
    const before = await this.inspect(lease);
    if (before.state === state || before.reviewsDigest !== expectedReviewsDigest)
      throw new ForgeProviderError("The pull request state or reviews changed before CI recovery. Reconcile it before continuing.", 409);
    const response = await this.http.request(this.path(lease), {
      method: "PATCH", role: "worker", body: { state },
    });
    try {
      if (this.requireRequest(response.body, lease) !== state)
        throw new ForgeProviderError("GitHub did not confirm the requested pull request state.", 409);
      const after = await this.inspect(lease);
      if (after.state !== state || after.reviewsDigest !== expectedReviewsDigest)
        throw new ForgeProviderError("The pull request state or reviews changed during CI recovery.", 409);
      return after;
    } catch (error) {
      const uncertain = new ForgeMutationUncertainError(new ForgeProviderUnavailableError("unknown", "request", {
        diagnostic: error instanceof ForgeProviderError ? error.diagnostic : undefined,
      }));
      uncertain.cause = error;
      throw uncertain;
    }
  }

  private requireLease(lease: ForgeCiAdmissionLease): void {
    const expected = this.http.repository;
    const repository = lease?.repository;
    if (expected.provider !== "github" || repository?.provider !== "github" ||
        typeof repository.apiUrl !== "string" || repository.apiUrl.replace(/\/$/, "") !== expected.apiUrl.replace(/\/$/, "") ||
        typeof repository.projectPath !== "string" || repository.projectPath.toLowerCase() !== expected.projectPath.toLowerCase() ||
        !Number.isSafeInteger(lease.changeNumber) || lease.changeNumber < 1 ||
        !validSha(lease.headSha) || !validSha(lease.targetHeadSha) ||
        typeof lease.headBranch !== "string" || !lease.headBranch ||
        typeof lease.baseBranch !== "string" || !lease.baseBranch)
      throw new ForgeProviderError("CI recovery requires the current source and target in the configured GitHub repository.", 409);
  }

  private path(lease: ForgeCiAdmissionLease): string {
    return `/repos/${this.http.repository.projectPath.split("/").map(encodeURIComponent).join("/")}/pulls/${lease.changeNumber}`;
  }

  private async readRequest(lease: ForgeCiAdmissionLease): Promise<"open" | "closed"> {
    return this.requireRequest((await this.http.request(this.path(lease))).body, lease);
  }

  private async requireCurrentTarget(lease: ForgeCiAdmissionLease): Promise<void> {
    const observed = await readGitHubTargetHead(this.http, lease.baseBranch);
    if (observed !== lease.targetHeadSha)
      throw new ForgeProviderError(`The target refs/heads/${lease.baseBranch} changed during CI recovery: expected ${lease.targetHeadSha}, observed ${observed}.`, 409);
  }

  private requireRequest(value: unknown, lease: ForgeCiAdmissionLease): "open" | "closed" {
    const request = record(value);
    const head = record(request.head);
    const base = record(request.base);
    const repository = this.http.repository.projectPath.toLowerCase();
    if (integer(request.number) !== lease.changeNumber || request.merged !== false ||
        request.state !== "open" && request.state !== "closed" ||
        string(record(head.repo).full_name).toLowerCase() !== repository ||
        string(record(base.repo).full_name).toLowerCase() !== repository ||
        head.ref !== lease.headBranch || base.ref !== lease.baseBranch ||
        head.sha !== lease.headSha)
      throw new ForgeProviderError("The pull request source, target, repository, or merge state changed before CI recovery.", 409);
    return request.state;
  }
}

function validSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-fA-F0-9]{40,64}$/.test(value);
}

function digestReviews(values: unknown[]): string {
  const ids = new Set<number>();
  const reviews = values.map(value => {
    const review = record(value);
    const id = integer(review.id);
    if (!id || ids.has(id) || !["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"].includes(string(review.state)) ||
        typeof review.body !== "string" || !validSha(review.commit_id))
      throw new ForgeProviderError("GitHub did not confirm a complete review inventory for CI recovery.", 502);
    ids.add(id);
    return review;
  }).sort((left, right) => Number(left.id) - Number(right.id));
  return createHash("sha256").update(JSON.stringify(canonical(reviews))).digest("hex");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, entry]) => [key, canonical(entry)]));
  return value;
}
