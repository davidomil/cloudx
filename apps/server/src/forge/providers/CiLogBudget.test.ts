import { describe, expect, it, vi } from "vitest";
import { MAX_FORGE_CI_DIAGNOSTIC_JOBS, MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH } from "@cloudx/shared";
import type { ForgeCiDiagnostic, ForgeRepository } from "@cloudx/shared";
import { ForgeCredentials } from "./ForgeCredentials.js";
import { ForgeHttpClient } from "./ForgeHttpClient.js";
import { CiLogBudget, finishCiDiagnostic, maxCiLogRequests, maxCiTotalLogScanBytes, readCiLog } from "./ciEvidence.js";

const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" };
const job: ForgeCiDiagnostic["jobs"][number] = {
  runId: "100", runAttempt: 1, jobId: "501", name: "test", url: "https://github.com/owner/repo/actions/jobs/501",
  conclusion: "failure", classification: "code", testedSha: "a".repeat(40), log: "error TS2300: Duplicate identifier 'Fastify'.",
};

describe("one-pass CI transport budgets", () => {
  it("stops before dispatching a log request beyond the transport budget", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(job.log));
    const http = new ForgeHttpClient(repository, new ForgeCredentials(repository, async () => ({ kind: "token", token: "private" }), fetcher), fetcher);
    const budget = new CiLogBudget();
    for (let index = 0; index < maxCiLogRequests; index++)
      await expect(http.ciLogEvidence("/repos/owner/repo/actions/jobs/501/logs", budget)).resolves.toMatchObject({ classification: "code" });
    await expect(http.ciLogEvidence("/repos/owner/repo/actions/jobs/501/logs", budget)).rejects.toThrow("job-log request limit");
    expect(fetcher).toHaveBeenCalledTimes(maxCiLogRequests);
    await expect(http.ciLogEvidence("/repos/owner/repo/actions/jobs/501/logs", new CiLogBudget())).resolves.toMatchObject({ classification: "code" });
  });

  it("counts full-stream bytes across logs, accepts the exact bound and cancels the overflowing stream", async () => {
    const budget = new CiLogBudget();
    budget.scan(maxCiTotalLogScanBytes - 2);
    await expect(readCiLog(new Response("\n\n"), [], repository.projectPath, budget)).resolves.toHaveProperty("log");
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("\n")); }, cancel,
    }));
    await expect(readCiLog(response, [], repository.projectPath, budget)).rejects.toThrow("total full-scan byte limit");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("applies the cumulative scan budget through the production HTTP reader", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response("abc"));
    const http = new ForgeHttpClient(repository, new ForgeCredentials(repository, async () => ({ kind: "token", token: "private" }), fetcher), fetcher);
    const budget = new CiLogBudget();
    budget.scan(maxCiTotalLogScanBytes - 2);
    await expect(http.ciLogEvidence("/repos/owner/repo/actions/jobs/501/logs", budget)).rejects.toThrow("total full-scan byte limit");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("bounds inventory entries independently of transport page size", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([{}, {}, {}]));
    const http = new ForgeHttpClient(repository, new ForgeCredentials(repository, async () => ({ kind: "token", token: "private" }), fetcher), fetcher);
    await expect(http.all("/jobs", { maxItems: 3 })).resolves.toHaveLength(3);
    await expect(http.all("/jobs", { maxItems: 2 })).rejects.toThrow("inventory exceeds");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("retained CI evidence budget", () => {
  function diagnostic(jobs: ForgeCiDiagnostic["jobs"]): ForgeCiDiagnostic {
    return { repository, changeNumber: 7, sourceHeadSha: "a".repeat(40), targetHeadSha: "b".repeat(40), state: "actionable", failureKey: "", jobs };
  }

  it("retains every leaf at the boundary and never offers a truncated subset above it", () => {
    const jobs = Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS }, (_, id) => ({ ...job, jobId: String(id) }));
    expect(finishCiDiagnostic(diagnostic(jobs))).toMatchObject({ state: "actionable", jobs });
    const oversized = finishCiDiagnostic(diagnostic([...jobs, { ...job, jobId: "extra" }]));
    expect(oversized).toMatchObject({ state: "blocked", jobs: [], reason: expect.stringContaining("complete failure set") });
    expect(oversized.failureKey).toMatch(/^[a-f0-9]{64}$/);
    expect(finishCiDiagnostic(diagnostic([...jobs, { ...job, jobId: "changed" }])).failureKey).not.toBe(oversized.failureKey);
  });

  it("counts repeated gate excerpts against the aggregate budget", () => {
    const jobs = Array.from({ length: MAX_FORGE_CI_DIAGNOSTIC_JOBS }, (_, id) => ({ ...job, jobId: String(id), log: "x".repeat(32_000),
      requiredGate: { jobId: "gate", name: "Verifier", url: job.url, log: "\n" } }));
    expect(jobs.reduce((length, job) => length + job.log.length, 0)).toBe(MAX_FORGE_CI_DIAGNOSTIC_LOG_LENGTH);
    expect(finishCiDiagnostic(diagnostic(jobs))).toMatchObject({ state: "blocked", jobs: [] });
    expect(finishCiDiagnostic(diagnostic(jobs.map(({ requiredGate, ...leaf }) => leaf)))).toMatchObject({ state: "actionable" });
  });
});
