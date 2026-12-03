import { describe, expect, it, vi } from "vitest";
import type { ForgeChangeRequest, ForgeCiAdmissionLease, ForgeRepository, ForgeWorker } from "@cloudx/shared";
import { ciAdmissionBindings, ForgeCiAdmissionOperation } from "../ForgeCiAdmissionOperation.js";
import { ForgeCredentials } from "./ForgeCredentials.js";
import { ForgeHttpClient } from "./ForgeHttpClient.js";
import { GitHubCiAdmissionRequest } from "./GitHubCiAdmissionRequest.js";
import { GitHubProvider } from "./GitHubProvider.js";

const source = "a".repeat(40);
const target = "b".repeat(40);
const other = "c".repeat(40);
const historical = "d".repeat(40);
const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" };
const lease: ForgeCiAdmissionLease = {
  repository, changeNumber: 7, headSha: source, targetHeadSha: target, headBranch: "fix", baseBranch: "main",
};
const pull = {
  number: 7, state: "open", merged: false,
  head: { sha: source, ref: "fix", repo: { full_name: "owner/repo" } },
  base: { sha: target, ref: "main", repo: { full_name: "owner/repo" } },
};
const review = { id: 10, state: "APPROVED", body: "Reviewed", commit_id: source, user: { id: 5, login: "reviewer" } };
const refFailures = [
  { failure: "target movement", response: () => Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: other } }) },
  { failure: "missing ref", response: () => new Response(null, { status: 404 }) },
  { failure: "denied ref", response: () => new Response(null, { status: 403 }) },
  { failure: "unavailable ref", response: () => new Response(null, { status: 503 }) },
  { failure: "wrong ref", response: () => Response.json({ ref: "refs/heads/other", object: { type: "commit", sha: target } }) },
  { failure: "non-commit ref", response: () => Response.json({ ref: "refs/heads/main", object: { type: "tag", sha: target } }) },
  { failure: "invalid target SHA", response: () => Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: "invalid" } }) },
  { failure: "unreadable ref", response: () => new Response("unreadable JSON") },
  { failure: "lost ref response", response: (): Response => { throw new TypeError("Connection reset"); } },
];

function fixture(options: {
  state?: "open" | "closed";
  pull?: Record<string, unknown>;
  reviews?: unknown[];
  intercept?: (url: URL, request: RequestInit, pullReads: number) => Response | undefined;
  mutation?: (state: "open" | "closed") => Response;
} = {}) {
  let state = options.state ?? "open";
  let pullReads = 0;
  const mutations = vi.fn((next: "open" | "closed") => {
    state = next;
    return options.mutation?.(next) ?? Response.json({ ...pull, state, ...options.pull });
  });
  const fetcher = vi.fn<typeof fetch>(async (value, request = {}) => {
    const url = new URL(String(value));
    if (url.pathname === "/repos/owner/repo/pulls/7" && request.method === "GET") pullReads++;
    const intercepted = options.intercept?.(url, request, pullReads);
    if (intercepted) return intercepted;
    if (url.pathname.startsWith("/repos/owner/repo/git/ref/heads/"))
      return Response.json({ ref: `refs/heads/${decodeURIComponent(url.pathname.split("/git/ref/heads/")[1])}`,
        object: { type: "commit", sha: target } });
    if (url.pathname === "/repos/owner/repo/pulls/7" && request.method === "PATCH")
      return mutations(JSON.parse(String(request.body)).state);
    if (url.pathname === "/repos/owner/repo/pulls/7") return Response.json({ ...pull, state, ...options.pull });
    if (url.pathname === "/repos/owner/repo/pulls/7/reviews") return Response.json(options.reviews ?? [review]);
    throw new Error(`Unexpected ${request.method} ${url.pathname}`);
  });
  const credentials = new ForgeCredentials(repository, async role => ({ kind: "token", token: `${role}-token` }), fetcher);
  const http = new ForgeHttpClient(repository, credentials, fetcher, "reviewer");
  const adapter = new GitHubCiAdmissionRequest(http);
  return { adapter, provider: new GitHubProvider(http), fetcher, mutations };
}

describe("GitHub controlled CI admission request state", () => {
  it("inspects, closes and reopens on the current target while PR base metadata remains historical", async () => {
    const { adapter, mutations } = fixture({ pull: { base: { ...pull.base, sha: historical } } });
    const before = await adapter.inspect(lease);
    expect(before).toMatchObject({ targetHeadSha: target, state: "open" });
    const closed = await adapter.setState(lease, "closed", before.reviewsDigest);
    expect(closed).toEqual({ ...before, state: "closed" });
    expect(await adapter.setState(lease, "open", before.reviewsDigest)).toEqual(before);
    expect(mutations.mock.calls).toEqual([["closed"], ["open"]]);
  });

  it("rejects a moved target even when PR base metadata still matches the lease", async () => {
    const { adapter, mutations } = fixture({ intercept: url => {
      if (url.pathname.endsWith("/git/ref/heads/main"))
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: other } });
    } });
    await expect(adapter.inspect(lease)).rejects.toMatchObject({ statusCode: 409,
      message: expect.stringContaining(`expected ${target}, observed ${other}`),
    });
    expect(mutations).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses the operation's exact-target lease with historical PR metadata (target moves after close: %s)", async moves => {
    let moved = false;
    const { provider, mutations } = fixture({ pull: { base: { ...pull.base, sha: historical } },
      mutation: state => {
        moved = moves;
        return Response.json({ ...pull, state, base: { ...pull.base, sha: historical } });
      },
      intercept: url => {
        if (moved && url.pathname.endsWith("/git/ref/heads/main"))
          return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: other } });
      },
    });
    const now = "2026-12-03T00:00:00.000Z";
    const worker: ForgeWorker = { id: "worker", kind: "issue", number: 1, title: "Preserve the paused issue",
      repository, baseBranch: "main", branch: "fix", headSha: source, changeNumber: 7, templateId: "worker",
      status: "paused", autoPost: false, startedAt: now, updatedAt: now,
      pendingContinuation: { id: "saved", message: "Preserve the resolution work." },
      ciRepair: { phase: "blocked", attempts: 0, attemptedHeads: [], reason: "Inspect CI admission.", diagnosticStatus: "unavailable" },
    };
    const bindings = ciAdmissionBindings([worker]);
    const change: ForgeChangeRequest = { number: 7, title: "The owned change", body: "", url: "https://github.com/owner/repo/pull/7",
      state: "open", labels: [], author: "worker", updatedAt: now, draft: false, merged: false,
      headSha: source, baseSha: historical, targetHeadSha: target, headBranch: "fix", baseBranch: "main", linkedIssues: [],
      reviewReady: true, mergeable: false, requiresBaseUpdate: false, approved: true, unresolvedDiscussions: 0, comments: [],
      checks: { state: "unknown", url: "https://github.com/owner/repo/pull/7/checks", admission: {
        state: "missing", reason: "No PR-eligible run.", action: "Recover CI admission.",
        sourceHeadSha: source, targetHeadSha: target, gates: [{ context: "CI", state: "missing" }], runs: [],
      } },
    };
    vi.spyOn(provider, "getChangeRequest").mockResolvedValue(change);
    const save = vi.fn(async () => {});
    const operation = new ForgeCiAdmissionOperation(worker, provider, () => ciAdmissionBindings([worker]), save, new AbortController().signal);
    await operation.start(source, target);
    expect(worker.ciAdmissionRecovery).toMatchObject({ lease,
      phase: moves ? "closing" : "waiting", close: { outcome: moves ? "unknown" : "confirmed" },
    });
    expect(mutations.mock.calls).toEqual(moves ? [["closed"]] : [["closed"], ["open"]]);
    if (moves) expect(worker.ciAdmissionRecovery?.reopen).toBeUndefined();
    else expect(worker.ciAdmissionRecovery?.reopen?.outcome).toBe("confirmed");
    expect(ciAdmissionBindings([worker])).toBe(bindings);
    expect(save).toHaveBeenCalled();
  });

  it("inspects the leased request and complete reviews without changing remote state", async () => {
    const { adapter, fetcher, mutations } = fixture();
    const snapshot = await adapter.inspect(lease);
    expect(snapshot).toEqual({ ...lease, state: "open", merged: false, reviewsDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(fetcher.mock.calls.map(([url, request]) => [String(url), request?.method])).toEqual([
      ["https://api.github.com/repos/owner/repo/git/ref/heads/main", "GET"],
      ["https://api.github.com/repos/owner/repo/pulls/7", "GET"],
      ["https://api.github.com/repos/owner/repo/pulls/7/reviews?per_page=100&page=1", "GET"],
      ["https://api.github.com/repos/owner/repo/pulls/7", "GET"],
      ["https://api.github.com/repos/owner/repo/git/ref/heads/main", "GET"],
    ]);
    expect(mutations).not.toHaveBeenCalled();
  });

  it("confirms the exact encoded target branch before and after inspection", async () => {
    const baseBranch = "release/v1";
    const { adapter, fetcher } = fixture({ pull: { base: { ...pull.base, ref: baseBranch, sha: historical } } });
    expect(await adapter.inspect({ ...lease, baseBranch })).toMatchObject({ baseBranch, targetHeadSha: target });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/git/ref/")).map(([url]) => String(url))).toEqual(
      Array(2).fill("https://api.github.com/repos/owner/repo/git/ref/heads/release%2Fv1"),
    );
  });

  it.each(refFailures.flatMap(failure => [1, 2].map(refRead => ({ ...failure, refRead }))))(
    "prevents PATCH for $failure at target confirmation $refRead", async ({ response, refRead }) => {
      const before = await fixture().adapter.inspect(lease);
      let refs = 0;
      const { adapter, fetcher, mutations } = fixture({ intercept: url => {
        if (url.pathname.endsWith("/git/ref/heads/main") && ++refs === refRead) return response();
      } });
      await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toThrow();
      expect(refs).toBe(refRead);
      expect(mutations).not.toHaveBeenCalled();
      expect(fetcher.mock.calls.some(([, request]) => request?.method === "PATCH")).toBe(false);
    },
  );

  it("fences target movement while reading later review pages", async () => {
    const before = await fixture().adapter.inspect(lease);
    let moved = false;
    const { adapter, mutations } = fixture({ intercept: url => {
      if (url.pathname.endsWith("/reviews")) {
        if (url.searchParams.get("page") === "1") return Response.json([review], {
          headers: { link: '<https://api.github.com/repos/owner/repo/pulls/7/reviews?per_page=100&page=2>; rel="next"' },
        });
        moved = true;
        return Response.json([{ ...review, id: 20 }]);
      }
      if (moved && url.pathname.endsWith("/git/ref/heads/main"))
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: other } });
    } });
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ statusCode: 409,
      message: expect.stringContaining(`expected ${target}, observed ${other}`),
    });
    expect(mutations).not.toHaveBeenCalled();
  });

  it.each(refFailures.flatMap(failure => [1, 2].map(refRead => ({ ...failure, refRead }))))(
    "retains an uncertain mutation for $failure at postflight target confirmation $refRead", async ({ response, refRead }) => {
      let patched = false;
      let refs = 0;
      const { adapter, mutations } = fixture({
        mutation: state => { patched = true; return Response.json({ ...pull, state }); },
        intercept: url => {
          if (patched && url.pathname.endsWith("/git/ref/heads/main") && ++refs === refRead) return response();
        },
      });
      const before = await adapter.inspect(lease);
      await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({
        name: "ForgeMutationUncertainError", statusCode: 409, cause: expect.any(Error),
      });
      expect(refs).toBe(refRead);
      expect(mutations).toHaveBeenCalledExactlyOnceWith("closed");
    },
  );

  it("canonicalizes every review field and nested object without depending on object key or review order", async () => {
    const second = { ...review, id: 20, body: "Second" };
    const original = await fixture({ reviews: [review, second] }).adapter.inspect(lease);
    const reordered = { user: { login: "reviewer", id: 5 }, commit_id: source, body: "Reviewed", state: "APPROVED", id: 10 };
    expect((await fixture({ reviews: [second, reordered] }).adapter.inspect(lease)).reviewsDigest).toBe(original.reviewsDigest);
    for (const changed of [{ ...review, body: "Edited" }, { ...review, user: { ...review.user, login: "another" } }, { ...review, metadata: "new" }])
      expect((await fixture({ reviews: [changed, second] }).adapter.inspect(lease)).reviewsDigest).not.toBe(original.reviewsDigest);
  });

  it("includes all review pages in the preserved digest", async () => {
    const second = { ...review, id: 20 };
    const { adapter, fetcher } = fixture({ intercept: url => {
      if (!url.pathname.endsWith("/reviews")) return;
      return url.searchParams.get("page") === "1"
        ? Response.json([review], { headers: { link: '<https://api.github.com/repos/owner/repo/pulls/7/reviews?per_page=100&page=2>; rel="next"' } })
        : Response.json([second]);
    } });
    const snapshot = await adapter.inspect(lease);
    expect(snapshot.reviewsDigest).toBe((await fixture({ reviews: [review, second] }).adapter.inspect(lease)).reviewsDigest);
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith("reviews?per_page=100&page=2"))).toBe(true);
  });

  it.each(["closed", "open"] as const)("sets %s once using only the state body and worker credentials", async state => {
    const { adapter, fetcher, mutations } = fixture({ state: state === "open" ? "closed" : "open" });
    const before = await adapter.inspect(lease);
    await expect(adapter.setState(lease, state, before.reviewsDigest)).resolves.toEqual({ ...before, state });
    expect(mutations).toHaveBeenCalledExactlyOnceWith(state);
    const patches = fetcher.mock.calls.filter(([, request]) => request?.method === "PATCH");
    expect(patches).toEqual([["https://api.github.com/repos/owner/repo/pulls/7", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ state }), headers: expect.objectContaining({ Authorization: "Bearer worker-token" }),
    })]]);
    await expect(adapter.setState(lease, state, before.reviewsDigest)).rejects.toMatchObject({ statusCode: 409 });
    expect(mutations).toHaveBeenCalledOnce();
  });

  it("preserves an empty review inventory", async () => {
    const { adapter } = fixture({ reviews: [] });
    const before = await adapter.inspect(lease);
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).resolves.toMatchObject({ reviewsDigest: before.reviewsDigest });
  });

  it.each([
    { state: "merged", digest: "a".repeat(64) }, { state: "closed", digest: "" }, { state: "closed", digest: "A".repeat(64) },
  ])("rejects an invalid recovery state or digest before HTTP: %j", async ({ state, digest }) => {
    const { adapter, fetcher } = fixture();
    await expect(adapter.setState(lease, state as "closed", digest)).rejects.toMatchObject({ statusCode: 400 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { changeNumber: 0 }, { changeNumber: 1.5 }, { headSha: "invalid" }, { targetHeadSha: "" }, { headBranch: "" }, { baseBranch: "" },
    { repository: { ...repository, provider: "gitlab" } },
    { repository: { ...repository, apiUrl: "https://other.example/api/v3" } },
    { repository: { ...repository, projectPath: "other/repo" } },
  ])("rejects an invalid or unrelated lease before HTTP: %j", async changed => {
    const { adapter, fetcher } = fixture();
    await expect(adapter.inspect({ ...lease, ...changed } as ForgeCiAdmissionLease)).rejects.toMatchObject({ statusCode: 409 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { number: 8 }, { merged: true }, { merged: null }, { state: "merged" },
    { head: { ...pull.head, sha: other } },
    { head: { ...pull.head, ref: "other" } }, { base: { ...pull.base, ref: "release" } },
    { head: { ...pull.head, repo: { full_name: "fork/repo" } } },
    { base: { ...pull.base, repo: { full_name: "other/repo" } } },
  ])("does not mutate a changed request: %j", async changed => {
    const before = await fixture().adapter.inspect(lease);
    const { adapter, mutations } = fixture({ pull: changed });
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ statusCode: 409 });
    expect(mutations).not.toHaveBeenCalled();
  });

  it.each([
    { state: "closed" }, { head: { ...pull.head, sha: other } }, { base: { ...pull.base, ref: "release" } },
  ])("rechecks request identity after reading reviews: %j", async changed => {
    const before = await fixture().adapter.inspect(lease);
    const { adapter, mutations } = fixture({ intercept: (url, request, reads) => {
      if (url.pathname.endsWith("/7") && request.method === "GET" && reads === 2) return Response.json({ ...pull, ...changed });
    } });
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ statusCode: 409 });
    expect(mutations).not.toHaveBeenCalled();
  });

  it("does not mutate when reviews changed since approval of the recovery", async () => {
    const before = await fixture().adapter.inspect(lease);
    const { adapter, mutations } = fixture({ reviews: [{ ...review, state: "DISMISSED" }] });
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ statusCode: 409 });
    expect(mutations).not.toHaveBeenCalled();
  });

  it.each([
    [review, review], [{ ...review, id: 0 }], [{ ...review, state: "UNKNOWN" }],
    [{ ...review, body: null }], [{ ...review, commit_id: "invalid" }],
  ].map(reviews => ({ reviews })))("rejects incomplete or duplicate review evidence: $reviews", async ({ reviews }) => {
    const { adapter, mutations } = fixture({ reviews });
    await expect(adapter.inspect(lease)).rejects.toMatchObject({ statusCode: 502 });
    expect(mutations).not.toHaveBeenCalled();
  });

  it("does not mutate when review pagination is inconsistent", async () => {
    const { adapter, mutations } = fixture({ intercept: url => {
      if (url.pathname.endsWith("/reviews")) return Response.json([review], { headers: { "x-next-page": "3" } });
    } });
    await expect(adapter.inspect(lease)).rejects.toMatchObject({ statusCode: 502 });
    expect(mutations).not.toHaveBeenCalled();
  });

  it.each(["response identity", "response state", "postflight target", "postflight state", "postflight reviews", "postflight transport"])("requires reconciliation after %s changes following PATCH", async failure => {
    let patched = false;
    const { adapter, mutations } = fixture({
      mutation: state => {
        patched = true;
        return Response.json({ ...pull, state: failure === "response state" ? "open" : state,
          ...(failure === "response identity" ? { number: 8 } : {}),
        });
      },
      intercept: (url, request) => {
        if (!patched) return;
        if (url.pathname.endsWith("/git/ref/heads/main") && failure === "postflight target")
          return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: other } });
        if (url.pathname.endsWith("/7") && request.method === "GET") {
          if (failure === "postflight transport") throw new TypeError("Connection reset");
          return Response.json({ ...pull, state: failure === "postflight state" ? "open" : "closed" });
        }
        if (url.pathname.endsWith("/reviews") && failure === "postflight reviews") return Response.json([{ ...review, state: "DISMISSED" }]);
      },
    });
    const before = await adapter.inspect(lease);
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ name: "ForgeMutationUncertainError", statusCode: 409 });
    expect(mutations).toHaveBeenCalledOnce();
  });

  it.each([401, 403, 422])("does not retry a rejected HTTP %s mutation", async status => {
    const { adapter, mutations } = fixture({ mutation: () => new Response(null, { status }) });
    const before = await adapter.inspect(lease);
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ statusCode: status });
    expect(mutations).toHaveBeenCalledOnce();
  });

  it.each(["transport", "server", "unreadable"])("does not retry a mutation with an uncertain %s outcome", async failure => {
    const { adapter, mutations } = fixture({ mutation: () => {
      if (failure === "transport") throw new TypeError("Connection reset");
      return failure === "server" ? new Response(null, { status: 503 }) : new Response("unreadable JSON");
    } });
    const before = await adapter.inspect(lease);
    await expect(adapter.setState(lease, "closed", before.reviewsDigest)).rejects.toMatchObject({ name: "ForgeMutationUncertainError", statusCode: 409 });
    expect(mutations).toHaveBeenCalledOnce();
  });
});
