import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  ForgeBatchRecoveryPreview,
  ForgeCiAdmissionRun,
  ForgeWorker,
  ForgeWorkerHistory,
  HumanRequest,
  HumanRequestAnswerInput,
  HumanRequestRecoveryInput,
} from "@cloudx/shared";
import react from "@vitejs/plugin-react";
import { createServer as createHttpServer, type Server } from "node:http";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { TerminalScreen } from "../../apps/server/src/terminal/TerminalScreen.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
let server: ViteDevServer;
let httpServer: Server;
let baseUrl: string;

test.beforeAll(async () => {
  httpServer = createHttpServer();
  server = await createServer({
    configFile: false,
    root: repoRoot,
    plugins: [react()],
    resolve: {
      alias: {
        "@cloudx/shared": path.join(repoRoot, "packages/shared/src/index.ts"),
      },
    },
    server: { middlewareMode: { server: httpServer }, ws: false },
    optimizeDeps: { entries: ["tests/browser/fixtures/forge-panel.html"] },
  });
  httpServer.on("request", server.middlewares);
  await new Promise<void>((resolve) =>
    httpServer.listen(0, "127.0.0.1", resolve),
  );
  const address = httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("Missing browser fixture port");
  baseUrl = `http://127.0.0.1:${address.port}/tests/browser/fixtures/forge-panel.html`;
});

test.afterAll(async () => {
  await server?.close();
  await new Promise<void>((resolve, reject) =>
    httpServer.close((error) => (error ? reject(error) : resolve())),
  );
});

async function workers(
  page: Page,
  options: {
    holdFirstContinuation?: boolean;
    holdFirstCancellation?: boolean;
    holdFirstRewrite?: boolean;
    historyScreen?: ForgeWorkerHistory["screen"];
    issueWorker?: Partial<ForgeWorker>;
    secondWorker?: Partial<ForgeWorker>;
  } = {},
) {
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const common = {
    repository,
    repositoryPath: "/fixture/repository",
    baseBranch: "main",
    templateId: "worker-template",
    autoPost: false,
    startedAt: "2026-09-15",
    updatedAt: "2026-09-15",
  };
  const entries: ForgeWorker[] = [
    {
      ...common,
      id: "issue-worker",
      kind: "issue",
      number: 7,
      title: "Repair deployment",
      status: "failed",
      error: "The dependency is unavailable.",
      ...options.issueWorker,
    },
    {
      ...common,
      id: "review-worker",
      kind: "review",
      number: 12,
      title: "Review deployment changes",
      status: "completed",
      ...options.secondWorker,
    },
  ];
  const continuations: Array<{
    input: Record<string, unknown>;
    tabId: string;
  }> = [];
  const historyRequests: string[] = [];
  const admissions: Array<{ input: Record<string, unknown>; tabId: string }> =
    [];
  const resumes: Array<{ input: Record<string, unknown>; tabId: string }> = [];
  const cancellations: Array<{
    input: Record<string, unknown>;
    tabId: string;
  }> = [];
  const rewritePublications: Array<{
    input: Record<string, unknown>;
    tabId: string;
  }> = [];
  let held!: Route;
  let requested!: () => void;
  const pending = new Promise<void>((resolve) => {
    requested = resolve;
  });

  await page.route("**/api/forge/checkout-evidence", (route) =>
    route.fulfill({ json: { archives: [] } }),
  );
  await page.route("**/api/forge/git-history", (route) =>
    route.fulfill({ json: { archives: [] } }),
  );
  await page.route("**/fixture-hooks/**", async (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop();
    const body = route.request().postDataJSON();
    switch (hook) {
      case "forge.worker.ownershipAvailability":
        return route.fulfill({
          json: { availability: { status: "not_needed" } },
        });
      case "forge.dashboard":
        return route.fulfill({
          json: { configured: true, repository, workers: entries },
        });
      case "forge.issues.list":
        return route.fulfill({ json: { items: [] } });
      case "forge.worker.history":
        historyRequests.push(body.input.id);
        return route.fulfill({
          json: {
            history: {
              tabId: `${body.input.id}-terminal`,
              capturedAt: "2026-09-21T12:00:00.000Z",
              screen: options.historyScreen ?? {
                cols: 100,
                rows: 30,
                data: `Starting deployment check\r\n${Array.from({ length: 80 }, (_, index) => `Checking dependency ${index + 1}`).join("\r\n")}\r\n\x1b[31mDeployment check failed: missing dependency.\x1b[0m\x1b[?1003h`,
              },
            },
          },
        });
      case "forge.worker.recoverCiAdmission": {
        admissions.push(body);
        const worker = entries.find((entry) => entry.id === body.input.id)!;
        if (body.input.action === "recover") {
          worker.ciAdmissionRecovery = {
            id: "11111111-1111-4111-8111-111111111111",
            requestedAt: new Date().toISOString(),
            quiescentAt: new Date().toISOString(),
            lease: {
              repository,
              changeNumber: worker.changeNumber!,
              headSha: body.input.headSha,
              targetHeadSha: body.input.targetHeadSha,
              headBranch: worker.branch!,
              baseBranch: worker.baseBranch,
            },
            bindingsDigest: "a".repeat(64),
            reviewsDigest: "b".repeat(64),
            baselineRunIds: [],
            phase: "waiting",
            close: {
              outcome: "confirmed",
              completedAt: new Date().toISOString(),
            },
            reopen: {
              outcome: "confirmed",
              completedAt: new Date().toISOString(),
            },
            runs: [],
            reason:
              "The reopen was confirmed. Waiting for a new PR-associated CI run.",
          };
        }
        return route.fulfill({ json: { worker } });
      }
      case "forge.worker.resume": {
        resumes.push(body);
        const worker = entries.find((entry) => entry.id === body.input.id);
        return route.fulfill({ json: { worker } });
      }
      case "forge.worker.recoverCompletedRewrite": {
        rewritePublications.push(body);
        if (options.holdFirstRewrite && rewritePublications.length === 1) {
          held = route;
          requested();
          return;
        }
        const worker = entries.find(
          (entry) => entry.id === body.input.workerId,
        );
        if (!worker?.completedRewrite)
          throw new Error("Missing completed rewrite fixture");
        worker.status = "awaiting_review";
        worker.headSha = worker.completedRewrite.headSha;
        worker.completedRewrite.phase = "reviewing";
        delete worker.pendingPublication;
        delete worker.error;
        return route.fulfill({ json: { worker } });
      }
      case "forge.worker.cancelContinuation": {
        cancellations.push(body);
        const worker = entries.find((entry) => entry.id === body.input.id);
        if (
          !worker?.pendingContinuation ||
          !body.input.continuationId ||
          body.input.continuationId !== worker.pendingContinuation.id
        )
          return route.fulfill({
            status: 409,
            json: {
              error:
                "The selected saved continuation is stale or already cancelled. Refresh Forge.",
            },
          });
        if (options.holdFirstCancellation && cancellations.length === 1) {
          held = route;
          requested();
          return;
        }
        worker.cancelledContinuations = [
          ...(worker.cancelledContinuations ?? []),
          {
            cancelledAt: "2026-11-30T09:00:00.000Z",
            continuation: worker.pendingContinuation,
            ciRepair: worker.ciRepair,
            error: worker.error,
            attemptId: worker.attemptId,
          },
        ];
        delete worker.pendingContinuation;
        return route.fulfill({ json: { worker } });
      }
      case "forge.worker.continue": {
        continuations.push(body);
        if (options.holdFirstContinuation && continuations.length === 1) {
          held = route;
          requested();
          return;
        }
        const worker = entries.find((entry) => entry.id === body.input.id);
        if (!worker) throw new Error(`Unknown worker ${body.input.id}`);
        worker.status = "running";
        if (body.input.ciRepair && worker.ciRepair) {
          worker.ciRepair.manual = true;
          worker.ciRepair.phase = "repairing";
          delete worker.ciRepair.reason;
        }
        delete worker.error;
        return route.fulfill({ json: { worker } });
      }
      default:
        throw new Error(`Unexpected hook ${hook}`);
    }
  });
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Workers (2)", exact: true }).click();
  return {
    entries,
    admissions,
    resumes,
    cancellations,
    rewritePublications,
    continuations,
    historyRequests,
    pending,
    fail: (error = "The checkout needs attention.") =>
      held.fulfill({
        status: 409,
        json: { error },
      }),
  };
}

function exhaustedRepair(): Partial<ForgeWorker> {
  return {
    status: "paused",
    changeNumber: 12,
    headSha: "c".repeat(40),
    error: "The automatic CI repair budget is exhausted.",
    ciRepair: {
      phase: "blocked",
      attempts: 2,
      attemptedHeads: ["a".repeat(40), "b".repeat(40)],
      diagnosticStatus: "current",
      reason: "The automatic CI repair budget is exhausted.",
      diagnostic: {
        repository: {
          provider: "github",
          apiUrl: "https://api.github.com",
          projectPath: "cloudx/example",
        },
        changeNumber: 12,
        sourceHeadSha: "c".repeat(40),
        targetHeadSha: "d".repeat(40),
        testedSha: "e".repeat(40),
        failureKey: "coverage-4",
        state: "actionable",
        reason: "coverage-4 failed in WorkspaceCleanupService.test.ts",
        jobs: [
          {
            runId: "303",
            runAttempt: 3,
            jobId: "404",
            name: "coverage-4",
            url: "https://github.com/cloudx/example/actions/runs/303/job/404",
            conclusion: "failure",
            classification: "code",
            requiredGate: {
              jobId: "405",
              name: "CI aggregate",
              url: "https://github.com/cloudx/example/actions/runs/303/job/405",
              log: "Downstream failure",
            },
          },
        ],
      },
    },
  };
}

for (const phase of ["blocked", "publishing"] as const) {
  test(`recovers the exact completed rewrite from ${phase}`, async ({
    page,
  }, testInfo) => {
    const repository = {
      provider: "github" as const,
      apiUrl: "https://api.github.com",
      projectPath: "cloudx/example",
    };
    const previousHeadSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const report = {
      kind: "issue" as const,
      title: "Repair deployment",
      body: "The deployment reproduction passes.",
      discussionReplies: [],
      resolvedDiscussionIds: [],
      handoff: {
        headSha,
        status: "ready" as const,
        retainedPaths: [],
        details: "The deployment reproduction passes.",
      },
    };
    const fixture = await workers(page, {
      holdFirstRewrite: true,
      issueWorker: {
        status: "failed",
        changeNumber: 12,
        headSha: previousHeadSha,
        branch: "cloudx/forge/issue-worker",
        worktreePath: "/fixture/checkout",
        error:
          "The completed commit rewrites the published head. Use Publish completed rewrite.",
        completion: {
          attemptId: "completed-attempt",
          deadlineAt: "2026-12-02T12:00:00.000Z",
          readyAt: "2026-12-02T11:00:00.000Z",
          report,
          turn: {
            workerId: "issue-worker",
            attemptId: "completed-attempt",
            threadId: "thread",
            turnId: "turn",
            status: "completed",
          },
        },
        pendingPublication: {
          report,
          previousHeadSha,
          handoff: { headSha, retainedPaths: [] },
          repliedDiscussionIds: [],
        },
        completedRewrite: {
          repository,
          branch: "cloudx/forge/issue-worker",
          changeNumber: 12,
          attemptId: "completed-attempt",
          previousHeadSha,
          headSha,
          phase,
          handoffDigest: "c".repeat(64),
        },
      },
    });
    const card = page.getByRole("article", { name: "issue worker #7" });
    const recovery = card.getByRole("region", {
      name: "Completed rewrite recovery",
    });
    await expect(recovery).toContainText(
      `Original published commit: ${previousHeadSha}`,
    );
    await expect(recovery).toContainText(`Completed commit: ${headSha}`);
    await expect(recovery).toContainText(
      "fresh Forge review and passing hosted CI",
    );
    const action = recovery.getByRole("button", {
      name:
        phase === "blocked"
          ? "Publish completed rewrite"
          : "Reconcile rewrite publication",
      exact: true,
    });
    await expect(
      card.getByRole("button", { name: "Retry publication", exact: true }),
    ).toHaveCount(0);
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
    const screenshot = testInfo.outputPath(`completed-rewrite-${phase}.png`);
    await page.screenshot({ path: screenshot });
    await testInfo.attach("completed-rewrite", {
      path: screenshot,
      contentType: "image/png",
    });
    await action.click();
    await fixture.pending;
    await expect(action).toBeDisabled();
    expect(fixture.rewritePublications).toEqual([
      {
        input: {
          workerId: "issue-worker",
          attemptId: "completed-attempt",
          previousHeadSha,
          headSha,
          windowId: "window-1",
          paneId: "pane-2",
        },
        tabId: "forge-tab",
      },
    ]);
    await fixture.fail(
      "The remote head changed. The completed work is retained.",
    );
    await expect(
      page.getByRole("alert").filter({
        hasText: "The remote head changed. The completed work is retained.",
      }),
    ).toBeVisible();
    await expect(recovery).toContainText(headSha);
    await action.click();
    await expect(card).toContainText("awaiting review");
    await expect(recovery).toContainText("reviewing");
    await expect(action).toHaveCount(0);
    expect(fixture.continuations).toHaveLength(0);
    expect(fixture.resumes).toHaveLength(0);
    expect(fixture.rewritePublications).toHaveLength(2);
  });
}

test("cancels an undelivered saved repair and preserves history before an ordinary continuation", async ({
  page,
}, testInfo) => {
  const savedMessage =
    "Repair the pinned CI failure.\nPreserve the diagnostic evidence.";
  const fixture = await workers(page, {
    issueWorker: {
      ...exhaustedRepair(),
      attemptId: "previous-attempt",
      pendingContinuation: {
        id: "11111111-1111-4111-8111-111111111111",
        message: savedMessage,
        ciRepair: true,
        previousError: "The previous test run failed.",
      },
    },
  });
  const worker = page.getByRole("article", { name: "issue worker #7" });
  const saved = worker.getByRole("region", {
    name: "Saved continuation",
    exact: true,
  });
  await expect(
    saved.getByRole("textbox", { name: "Saved message" }),
  ).toHaveValue(savedMessage);
  const cancel = saved.getByRole("button", {
    name: "Cancel saved continuation",
    exact: true,
  });
  await expect(cancel).toBeEnabled();
  await cancel.click();
  await expect(saved).toHaveCount(0);
  expect(fixture.cancellations).toEqual([
    {
      input: {
        id: "issue-worker",
        continuationId: "11111111-1111-4111-8111-111111111111",
      },
      tabId: "forge-tab",
    },
  ]);
  expect(fixture.continuations).toEqual([]);
  expect(fixture.resumes).toEqual([]);
  await worker
    .getByText("Cancelled continuations (1)", { exact: true })
    .click();
  const history = worker.getByLabel("Cancelled continuations", { exact: true });
  await expect(
    history.getByRole("textbox", { name: "Cancelled message" }),
  ).toBeVisible();
  await expect(
    history.getByRole("textbox", { name: "Cancelled message" }),
  ).toHaveValue(savedMessage);
  await expect(history).toContainText("The previous test run failed.");
  await expect(history).toContainText(
    "The automatic CI repair budget is exhausted.",
  );
  await expect(history).toContainText(
    "CI repair · blocked · 2/2 automatic attempts used",
  );
  await expect(history).toContainText(
    "coverage-4 failed in WorkspaceCleanupService.test.ts",
  );
  await expect(history).toContainText("Run 303, attempt 3 · Job 404");
  const screenshot = testInfo.outputPath("cancelled-continuation-history.png");
  await worker.screenshot({ path: screenshot });
  await testInfo.attach("cancelled-continuation-history", {
    path: screenshot,
    contentType: "image/png",
  });
  await worker
    .getByRole("button", { name: "Continue with message", exact: true })
    .click();
  const form = worker.getByRole("form", {
    name: "Continue worker with a message",
  });
  const message = "Address the ordinary review feedback in the owned checkout.";
  await form.getByRole("textbox", { name: "Message to worker" }).fill(message);
  await form
    .getByRole("button", { name: "Send and continue", exact: true })
    .click();
  await expect(form).toHaveCount(0);
  expect(fixture.continuations).toEqual([
    {
      input: {
        id: "issue-worker",
        message,
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
  expect(fixture.entries[0].ciRepair?.attempts).toBe(2);
  await expect(
    history.getByRole("textbox", { name: "Cancelled message" }),
  ).toHaveValue(savedMessage);
});

test("shows the third-head producer failure after two automatic repairs and deliberately continues with evidence", async ({
  page,
}, testInfo) => {
  const fixture = await workers(page, { issueWorker: exhaustedRepair() });
  const worker = page.getByRole("article", { name: "issue worker #7" });
  const status = worker.getByRole("region", { name: "CI repair", exact: true });
  await expect(status).toContainText("2/2 automatic attempts used");
  await expect(status).toContainText(
    "Resume only rechecks the existing loop; it cannot replenish the automatic budget.",
  );
  await expect(status.getByLabel("Current CI failure")).toContainText(
    "coverage-4 failed in WorkspaceCleanupService.test.ts",
  );
  await expect(status).toContainText(
    "Source cccccccc · Target dddddddd · Tested eeeeeeee",
  );
  await expect(
    status.getByRole("link", { name: "coverage-4", exact: true }),
  ).toHaveAttribute("href", /job\/404$/);
  await expect(status).toContainText(
    "Downstream required gate: CI aggregate. Inspect the producer lane above.",
  );
  await worker.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(status).toContainText("2/2 automatic attempts used");
  expect(fixture.continuations).toEqual([]);
  expect(fixture.resumes).toHaveLength(1);
  const screenshot = testInfo.outputPath("exhausted-ci-current-evidence.png");
  await status.screenshot({ path: screenshot });
  await testInfo.attach("exhausted-ci-current-evidence", {
    path: screenshot,
    contentType: "image/png",
  });
  await status
    .getByRole("button", { name: "Continue CI repair", exact: true })
    .click();
  await expect(status).toContainText(
    "Manual repair · repairing · 2/2 automatic attempts used",
  );
  await expect(
    status.getByRole("button", { name: "Continue CI repair", exact: true }),
  ).toHaveCount(0);
  expect(fixture.continuations).toEqual([
    {
      input: {
        id: "issue-worker",
        ciRepair: true,
        message:
          "Continue CI repair using the current pinned failure evidence and actionable review findings.",
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
});

test("keeps an unavailable diagnosis historical and prevents duplicate explicit continuation delivery", async ({
  page,
}) => {
  const issueWorker = exhaustedRepair();
  issueWorker.ciRepair!.diagnosticStatus = "stale";
  issueWorker.ciRepair!.diagnosticReason = "Current run logs are unavailable.";
  const fixture = await workers(page, {
    issueWorker,
    holdFirstContinuation: true,
  });
  const status = page.getByRole("region", { name: "CI repair", exact: true });
  await expect(status.getByLabel("Current CI failure")).toHaveCount(0);
  await expect(status).toContainText(
    "Current CI evidence is unavailable. Current run logs are unavailable.",
  );
  await expect(
    status.getByRole("link", { name: "coverage-4", exact: true }),
  ).toBeHidden();
  await status
    .getByText("Historical CI diagnosis · not the current failure", {
      exact: true,
    })
    .click();
  await expect(
    status.getByRole("link", { name: "coverage-4", exact: true }),
  ).toBeVisible();
  const button = status.getByRole("button", {
    name: "Continue CI repair",
    exact: true,
  });
  await button.click();
  await fixture.pending;
  await expect(button).toBeDisabled();
  expect(fixture.continuations).toHaveLength(1);
  await fixture.fail();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "The checkout needs attention." }),
  ).toContainText("The checkout needs attention.");
  await expect(button).toBeEnabled();
  expect(fixture.continuations).toHaveLength(1);
});

test("shows retained checkout files without offering another worker attempt", async ({
  page,
}, testInfo) => {
  const retainedWorkspace = {
    worktreePath:
      "/home/developer/cloudx/.cloudx/forge-workers/checkouts/5691781c-745a-4876-a8a4-9b7d3ab128c5",
    retainedPaths: [
      "debug_tooling/issue114/publication-diagnostics.bin",
      "apps/server/src/forge/unfinished-research-notes.md",
    ],
  };
  const fixture = await workers(page, {
    issueWorker: { status: "completed", error: undefined, retainedWorkspace },
  });
  const worker = page.getByRole("article", { name: "issue worker #7" });
  const recovery = worker.getByRole("region", {
    name: "Retained working files",
  });
  await expect(recovery).toContainText(retainedWorkspace.worktreePath);
  await expect(recovery).toContainText(
    "Its Git index remains intact, including staged edits",
  );
  await recovery.getByText("Retained paths (2)", { exact: true }).click();
  await expect(recovery.getByRole("listitem")).toHaveText(
    retainedWorkspace.retainedPaths,
  );
  for (const text of [
    retainedWorkspace.worktreePath,
    ...retainedWorkspace.retainedPaths,
  ]) {
    const entry = recovery.getByText(text, { exact: true });
    await expect(entry).toBeInViewport({ ratio: 1 });
    const bounds = (await entry.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      page.viewportSize()!.width,
    );
  }
  await expect(
    worker.getByRole("button", { name: "Resume", exact: true }),
  ).toHaveCount(0);
  await expect(
    worker.getByRole("button", { name: "Continue with message", exact: true }),
  ).toHaveCount(0);
  expect(fixture.continuations).toEqual([]);
  const screenshot = testInfo.outputPath("retained-working-files.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("retained-working-files", {
    path: screenshot,
    contentType: "image/png",
  });
});

test("keeps saved evidence downloadable without manual cleanup or evidence decisions", async ({
  page,
}, testInfo) => {
  const resource = {
    id: "evidence-resource",
    name: "completed-regression-env",
    kind: "container",
    engineId: "fixture-engine",
    owner: { workerId: "issue-worker", attemptId: "earlier-attempt" },
    consumers: [],
    state: "deleted",
    reason: "Completed environment cleaned automatically",
    reclaimedBytes: 8192,
    updatedAt: "2026-10-06",
    evidence: {
      state: "verified",
      paths: ["/evidence"],
      commitSha: "a".repeat(40),
      bytes: 1024,
      files: [
        { path: "evidence/test.log", bytes: 1024, sha256: "b".repeat(64) },
      ],
    },
  };
  const manualCleanupRequests: string[] = [];
  page.on("request", (request) => {
    if (/workspace-cleanup|evidence-decision/.test(request.url()))
      manualCleanupRequests.push(request.url());
  });
  await page.route("**/api/forge/resources", (route) =>
    route.fulfill({ json: { resources: [resource] } }),
  );
  await page.route(
    "**/api/forge/resources/evidence-resource/evidence-file?*",
    (route) =>
      route.fulfill({
        body: "saved regression log",
        contentType: "text/plain",
        headers: { "content-disposition": "attachment" },
      }),
  );
  await workers(page);
  await page.getByRole("button", { name: "Evidence", exact: true }).click();
  const evidence = page.getByRole("article", {
    name: "Saved evidence for completed-regression-env",
    exact: true,
  });
  await expect(evidence).toContainText(resource.evidence.commitSha);
  await expect(
    evidence.getByRole("link", { name: "Download manifest" }),
  ).toHaveAttribute("href", "/api/forge/resources/evidence-resource/evidence");
  await expect(
    evidence.locator("button, input, textarea, select, fieldset"),
  ).toHaveCount(0);
  const download = page.waitForEvent("download");
  await evidence
    .getByRole("link", { name: "evidence/test.log", exact: true })
    .click();
  expect((await download).suggestedFilename()).toBe("test.log");
  const screenshot = testInfo.outputPath("saved-worker-evidence.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("saved-worker-evidence", {
    path: screenshot,
    contentType: "image/png",
  });
  expect(manualCleanupRequests).toEqual([]);
});

test("continues an unfinished handoff with the exact message to its issue worker", async ({
  page,
}, testInfo) => {
  const reason =
    "The handoff reports unfinished deployment edits. The checkout and its files were preserved.";
  const fixture = await workers(page, {
    issueWorker: {
      error: reason,
      completion: {
        attemptId: "unfinished-attempt",
        deadlineAt: "2026-09-23T12:00:00.000Z",
        continuationRequired: reason,
      },
    },
  });
  const worker = page.getByRole("article", { name: "issue worker #7" });
  await expect(worker.getByRole("status")).toContainText(reason);
  await expect(worker.getByRole("status")).toContainText(
    "Use Continue with message",
  );
  await expect(
    worker.getByRole("button", { name: "Resume", exact: true }),
  ).toHaveCount(0);
  await worker
    .getByRole("button", { name: "Continue with message", exact: true })
    .click();
  const form = worker.getByRole("form", {
    name: "Continue worker with a message",
  });
  const message =
    "Finish and validate the deployment changes.\nCommit the implementation and retain the diagnostic files in the new handoff.";
  const input = form.getByRole("textbox", { name: "Message to worker" });
  await input.fill(message);
  const submit = form.getByRole("button", { name: "Send and continue" });
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeInViewport({ ratio: 1 });
  const screenshot = testInfo.outputPath("unfinished-handoff-continuation.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("unfinished-handoff-continuation", {
    path: screenshot,
    contentType: "image/png",
  });
  await submit.click();
  await expect(form).toHaveCount(0);
  expect(fixture.continuations).toEqual([
    {
      input: {
        id: "issue-worker",
        message,
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "running",
  );
});

test("keeps the selected saved intent after a cancellation write error and blocks in-flight duplicates", async ({
  page,
}) => {
  const selected = {
    id: "11111111-1111-4111-8111-111111111111",
    message: "Repair the pinned CI failure.",
  };
  const fixture = await workers(page, {
    holdFirstCancellation: true,
    issueWorker: { ...exhaustedRepair(), pendingContinuation: selected },
  });
  const worker = page.getByRole("article", { name: "issue worker #7" });
  const cancel = worker.getByRole("button", {
    name: "Cancel saved continuation",
    exact: true,
  });
  await cancel.click();
  await fixture.pending;
  await expect(cancel).toBeDisabled();
  await cancel.evaluate((button) => (button as HTMLButtonElement).click());
  expect(fixture.cancellations).toHaveLength(1);
  await fixture.fail("Cancellation history write failed.");
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Cancellation history write failed." }),
  ).toBeVisible();
  await expect(cancel).toBeEnabled();
  await expect(
    worker.getByRole("textbox", { name: "Saved message" }),
  ).toHaveValue(selected.message);
  expect(fixture.entries[0].pendingContinuation).toEqual(selected);
  expect(fixture.entries[0].cancelledContinuations).toBeUndefined();
  await cancel.click();
  await expect(cancel).toHaveCount(0);
  expect(fixture.cancellations.map((request) => request.input)).toEqual(
    Array.from({ length: 2 }, () => ({
      id: "issue-worker",
      continuationId: selected.id,
    })),
  );
  expect(fixture.entries[0].cancelledContinuations).toHaveLength(1);
  expect(fixture.continuations).toEqual([]);
  expect(fixture.resumes).toEqual([]);
});

for (const uncertain of ["delivery", "repair"] as const) {
  test(`refuses saved intent cancellation after uncertain native ${uncertain}`, async ({
    page,
  }) => {
    const issueWorker: Partial<ForgeWorker> = {
      ...exhaustedRepair(),
      pendingContinuation: {
        id: "11111111-1111-4111-8111-111111111111",
        message: "Repair the pinned CI failure.",
        ...(uncertain === "delivery"
          ? { deliveryAttemptId: "22222222-2222-4222-8222-222222222222" }
          : {}),
      },
    };
    if (uncertain === "repair")
      issueWorker.ciRepair = { ...issueWorker.ciRepair!, phase: "launching" };
    const fixture = await workers(page, { issueWorker });
    const saved = page.getByRole("region", {
      name: "Saved continuation",
      exact: true,
    });
    await expect(
      saved.getByRole("button", {
        name: "Cancel saved continuation",
        exact: true,
      }),
    ).toBeDisabled();
    await expect(saved.getByRole("status")).toContainText(
      "Reconcile its matching native identity",
    );
    expect(fixture.entries[0].pendingContinuation).toEqual(
      issueWorker.pendingContinuation,
    );
    expect(fixture.entries[0].cancelledContinuations).toBeUndefined();
    expect(fixture.cancellations).toEqual([]);
    expect(fixture.continuations).toEqual([]);
    expect(fixture.resumes).toEqual([]);
  });
}

for (const sameMessage of [false, true]) {
  test(`rejects a repeated cancellation from a stale dashboard after saving a new intent with the same text ${sameMessage}`, async ({
    page,
  }) => {
    const selected = {
      id: "11111111-1111-4111-8111-111111111111",
      message: "Repair the pinned CI failure.",
    };
    const replacement = {
      id: "22222222-2222-4222-8222-222222222222",
      message: sameMessage
        ? selected.message
        : "Address the current review findings.",
    };
    const fixture = await workers(page, {
      issueWorker: { ...exhaustedRepair(), pendingContinuation: selected },
    });
    const staleDashboard = structuredClone(fixture.entries);
    const worker = page.getByRole("article", { name: "issue worker #7" });
    const cancel = worker.getByRole("button", {
      name: "Cancel saved continuation",
      exact: true,
    });
    await cancel.click();
    await expect(
      worker.getByRole("region", { name: "Saved continuation", exact: true }),
    ).toHaveCount(0);
    const history = structuredClone(fixture.entries[0].cancelledContinuations);
    fixture.entries[0].pendingContinuation = replacement;
    await page.route("**/fixture-hooks/forge.dashboard", (route) =>
      route.fulfill({
        json: {
          configured: true,
          repository: fixture.entries[0].repository,
          workers: staleDashboard,
        },
      }),
    );
    await page.reload();
    await page
      .getByRole("button", { name: "Workers (2)", exact: true })
      .click();
    for (const retry of [1, 2]) {
      await expect(cancel).toBeEnabled();
      await cancel.click();
      await expect(
        page.getByRole("alert").filter({
          hasText:
            "The selected saved continuation is stale or already cancelled.",
        }),
      ).toBeVisible();
      expect(fixture.cancellations).toHaveLength(retry + 1);
      expect(fixture.entries[0].pendingContinuation).toEqual(replacement);
      expect(fixture.entries[0].cancelledContinuations).toEqual(history);
    }
    expect(fixture.cancellations.map((request) => request.input)).toEqual(
      Array.from({ length: 3 }, () => ({
        id: "issue-worker",
        continuationId: selected.id,
      })),
    );
    expect(fixture.continuations).toEqual([]);
    expect(fixture.resumes).toEqual([]);
    await page.unroute("**/fixture-hooks/forge.dashboard");
    await page.reload();
    await page
      .getByRole("button", { name: "Workers (2)", exact: true })
      .click();
    await expect(
      worker.getByRole("textbox", { name: "Saved message" }),
    ).toHaveValue(replacement.message);
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    expect(fixture.cancellations.at(-1)?.input).toEqual({
      id: "issue-worker",
      continuationId: replacement.id,
    });
    expect(fixture.entries[0].cancelledContinuations).toHaveLength(2);
  });
}

for (const worker of [
  { kind: "issue", number: 7, status: "failed" },
  { kind: "review", number: 12, status: "completed" },
]) {
  test(`views the ${worker.status} ${worker.kind} worker history without restarting it`, async ({
    page,
  }, testInfo) => {
    const sockets: string[] = [];
    page.on("websocket", (socket) => sockets.push(socket.url()));
    const fixture = await workers(page);
    const tab = page.getByRole("tab", {
      name: new RegExp(`${worker.kind} #${worker.number}`, "i"),
    });
    await tab.click();
    await page
      .getByRole("button", { name: "View worker", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Latest saved terminal · read only");
    const output = dialog.getByRole("region", {
      name: "Saved worker terminal output",
    });
    await expect(output.locator(".xterm-accessibility-tree")).toContainText(
      "Deployment check failed: missing dependency.",
    );
    await expect(output).toBeInViewport({ ratio: 1 });
    const bounds = (await output.boundingBox())!;
    expect(bounds.width).toBeGreaterThan(250);
    expect(bounds.height).toBeGreaterThan(200);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      page.viewportSize()!.width,
    );
    const screenshot = testInfo.outputPath("saved-worker-history.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("saved-worker-history", {
      path: screenshot,
      contentType: "image/png",
    });

    await output.hover();
    const beforeScrolling = await output
      .locator(".xterm-accessibility-tree")
      .textContent();
    await page.mouse.wheel(0, -10_000);
    await expect(output.locator(".xterm-accessibility-tree")).not.toHaveText(
      beforeScrolling!,
    );
    if (testInfo.project.name === "mobile-chromium") {
      const rail = (await output
        .locator(".terminal-mobile-scroll-rail")
        .boundingBox())!;
      await page.touchscreen.tap(rail.x + rail.width / 2, rail.y + 1);
    } else {
      await output
        .getByRole("textbox", { name: "Terminal input", exact: true })
        .focus();
      for (let index = 0; index < 4; index++)
        await page.keyboard.press("Shift+PageUp");
    }
    await expect(output.locator(".xterm-accessibility-tree")).toContainText(
      "Starting deployment check",
    );
    await dialog.getByRole("button", { name: "Close worker terminal" }).click();
    await expect(dialog).toHaveCount(0);
    await page
      .getByRole("button", { name: "View worker", exact: true })
      .click();
    await expect(output.locator(".xterm-accessibility-tree")).toContainText(
      "Deployment check failed: missing dependency.",
    );
    await output
      .getByRole("textbox", { name: "Terminal input", exact: true })
      .focus();
    await page.keyboard.type("do not run this");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(fixture.historyRequests).toEqual([
      `${worker.kind}-worker`,
      `${worker.kind}-worker`,
    ]);
    expect(fixture.continuations).toEqual([]);
    expect(sockets).toEqual([]);
    await expect(tab).toContainText(worker.status);
  });

  test(`continues the selected ${worker.status} ${worker.kind} worker with a multiline message`, async ({
    page,
  }, testInfo) => {
    const fixture = await workers(page);
    const tab = page.getByRole("tab", {
      name: new RegExp(`${worker.kind} #${worker.number}`, "i"),
    });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await page.getByRole("button", { name: "Continue with message" }).click();

    const form = page.getByRole("form", {
      name: "Continue worker with a message",
    });
    const input = form.getByRole("textbox", { name: "Message to worker" });
    const submit = form.getByRole("button", { name: "Send and continue" });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("maxlength", "20000");
    await expect(submit).toBeDisabled();
    await input.fill(" \n\t");
    await expect(submit).toBeDisabled();
    const message =
      "The dependency is installed.\nRun the deployment check again.";
    await input.fill(message);
    await expect(submit).toBeEnabled();
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect(submit).toBeInViewport({ ratio: 1 });
    const bounds = (await input.boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(220);
    expect(bounds.height).toBeGreaterThanOrEqual(60);
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(
      page.viewportSize()!.width,
    );
    const screenshot = testInfo.outputPath("continuation-form.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("continuation-form", {
      path: screenshot,
      contentType: "image/png",
    });

    await submit.click();
    await expect(form).toHaveCount(0);
    expect(fixture.continuations).toEqual([
      {
        input: {
          id: `${worker.kind}-worker`,
          message,
          windowId: "window-1",
          paneId: "pane-2",
        },
        tabId: "forge-tab",
      },
    ]);
    await expect(tab).toContainText("running");
  });
}

async function scrollWorkerHistoryTo(
  page: Page,
  edge: "first" | "last",
  touch: boolean,
) {
  const output = page.getByRole("region", {
    name: "Saved worker terminal output",
  });
  const rail = output.locator(".terminal-mobile-scroll-rail");
  if (touch && (await rail.isVisible())) {
    const browserInput = await page.context().newCDPSession(page);
    const track = (await rail.boundingBox())!;
    const x = track.x + track.width / 2;
    await browserInput.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y: track.y + track.height / 2 }],
    });
    await browserInput.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { x, y: edge === "first" ? track.y - 1 : track.y + track.height + 1 },
      ],
    });
    await browserInput.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await browserInput.detach();
  } else {
    await output.hover();
    const scrollbar = output.locator(".xterm .scrollbar.vertical");
    // xterm retains old thumb bounds after the viewport stops overflowing.
    if (
      await scrollbar.evaluate(
        (element) => getComputedStyle(element).pointerEvents === "none",
      )
    )
      return;
    await scrollbar.locator(".slider").hover();
    const track = (await scrollbar.boundingBox())!;
    const thumb = await scrollbar.locator(".slider").boundingBox();
    if (!thumb) return;
    await page.mouse.move(
      thumb.x + thumb.width / 2,
      thumb.y + thumb.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      track.x + track.width / 2,
      edge === "first" ? track.y : track.y + track.height,
    );
    await page.mouse.up();
  }
}

for (const scenario of [
  { name: "after shortening", height: 960, cursor: "\x1b[H" },
  { name: "on initial short display", height: 540, cursor: "\x1b[H" },
  {
    name: "with saved origin mode and scroll margins",
    height: 540,
    cursor: "\x1b[2;10r\x1b[?6h\x1b[H",
  },
]) {
  test(`preserves worker history below the saved cursor ${scenario.name}`, async ({
    page,
  }, testInfo) => {
    const diagnostics = Array.from(
      { length: 30 },
      (_, index) => `line-${String(index).padStart(4, "0")}: diagnostic`,
    );
    const screen = new TerminalScreen(100, 30);
    let historyScreen: ForgeWorkerHistory["screen"];
    try {
      screen.write(diagnostics.join("\r\n") + scenario.cursor);
      historyScreen = await screen.snapshot();
    } finally {
      await screen.dispose();
    }
    await page.setViewportSize({
      width: scenario.height === 960 ? 1440 : 390,
      height: scenario.height,
    });
    const sockets: string[] = [];
    page.on("websocket", (socket) => sockets.push(socket.url()));
    const fixture = await workers(page, { historyScreen });
    await page
      .getByRole("button", { name: "View worker", exact: true })
      .click();
    const output = page.getByRole("region", {
      name: "Saved worker terminal output",
    });
    const visibleLines = output.locator(".xterm-accessibility-tree");
    await expect(visibleLines).toContainText(diagnostics.at(-1)!);

    for (const viewport of [
      { width: 390, height: 540 },
      { width: 1440, height: 960 },
      { width: 320, height: 540 },
      { width: 1440, height: 960 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(output).toBeInViewport({ ratio: 1 });
      if (viewport.height === 540) {
        await expect
          .poll(() => visibleLines.locator("[role='listitem']").count())
          .toBeLessThan(30);
      }
      for (const edge of ["first", "last"] as const) {
        await scrollWorkerHistoryTo(
          page,
          edge,
          testInfo.project.name === "mobile-chromium",
        );
        await expect(visibleLines).toContainText(
          edge === "first" ? diagnostics[0] : diagnostics.at(-1)!,
        );
        await expect(output.getByLabel("Selected terminal text")).toBeHidden();
      }
      if (viewport.width === 390) {
        const screenshot = testInfo.outputPath("short-worker-diagnostics.png");
        await page.screenshot({ path: screenshot });
        await testInfo.attach("short-worker-diagnostics", {
          path: screenshot,
          contentType: "image/png",
        });
      }
    }
    await expect(visibleLines).toContainText(diagnostics.join(""));
    const screenshot = testInfo.outputPath("restored-worker-diagnostics.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("restored-worker-diagnostics", {
      path: screenshot,
      contentType: "image/png",
    });
    expect(fixture.historyRequests).toEqual(["issue-worker"]);
    expect(fixture.continuations).toEqual([]);
    expect(sockets).toEqual([]);
  });
}

test("preserves near-limit worker history through mobile fitting and repeated resizing", async ({
  page,
}, testInfo) => {
  const firstDiagnostic = "line-0000: earliest failure diagnostic";
  const lastDiagnostic = "line-0999: final failure diagnostic";
  const lastDiagnosticEnd = "END-0999";
  const lines = Array.from(
    { length: 1000 },
    (_, index) => `line-${String(index).padStart(4, "0")}: dependency check`,
  );
  lines[0] = firstDiagnostic;
  lines[lines.length - 1] =
    lastDiagnostic.padEnd(100 - lastDiagnosticEnd.length, ".") +
    lastDiagnosticEnd;
  const fixture = await workers(page, {
    historyScreen: {
      cols: 100,
      rows: 30,
      data: lines.map((line) => line.padEnd(100, ".")).join("\r\n"),
    },
  });
  await page.getByRole("button", { name: "View worker", exact: true }).click();
  const output = page.getByRole("region", {
    name: "Saved worker terminal output",
  });
  const visibleLines = output.locator(".xterm-accessibility-tree");
  await expect(visibleLines).toContainText(lastDiagnostic);

  for (const [stage, viewport] of [
    page.viewportSize()!,
    { width: 390, height: 844 },
    { width: 1440, height: 960 },
    { width: 320, height: 700 },
    { width: 1440, height: 960 },
  ].entries()) {
    await page.setViewportSize(viewport);
    await expect(output).toBeInViewport({ ratio: 1 });
    for (const edge of ["first", "last"] as const) {
      await scrollWorkerHistoryTo(
        page,
        edge,
        testInfo.project.name === "mobile-chromium",
      );
      await expect(visibleLines).toContainText(
        edge === "first" ? firstDiagnostic : lastDiagnostic,
      );
      if (edge === "last")
        await expect(visibleLines).toContainText(lastDiagnosticEnd);
      if (edge === "first" && (stage === 1 || stage === 4)) {
        const name = `earliest-worker-history-${viewport.width}px`;
        const screenshot = testInfo.outputPath(`${name}.png`);
        await page.screenshot({ path: screenshot });
        await testInfo.attach(name, {
          path: screenshot,
          contentType: "image/png",
        });
      }
    }
  }
  expect(fixture.historyRequests).toEqual(["issue-worker"]);
  expect(fixture.continuations).toEqual([]);
});

test("keeps a CI-paused worker responsive while another worker waits for terminal context", async ({
  page,
}, testInfo) => {
  const fixture = await workers(page, {
    holdFirstContinuation: true,
    issueWorker: { status: "paused", title: "Finish noisy terminal" },
    secondWorker: {
      kind: "issue",
      number: 9,
      status: "paused",
      title: "Repair failed CI",
      error: "Required CI failed.",
    },
  });
  const noisy = page.getByRole("article", { name: "issue worker #7" });
  await noisy.getByRole("button", { name: "Continue with message" }).click();
  await noisy
    .getByRole("textbox", { name: "Message to worker" })
    .fill("Continue the noisy worker.");
  await noisy.getByRole("button", { name: "Send and continue" }).click();
  await fixture.pending;
  await expect(
    noisy.getByRole("button", { name: "Resume", exact: true }),
  ).toBeDisabled();
  await expect(
    noisy.getByRole("button", { name: "Continuing…" }),
  ).toBeDisabled();
  fixture.entries[0].activity = {
    phase: "Closing terminal and saving context",
    since: "2026-09-28T02:00:00.000Z",
    elapsedMs: 566_000,
    queueDelayMs: 2400,
  };
  await page
    .getByRole("button", { name: "Refresh Forge", exact: true })
    .click();
  await expect(noisy).toContainText(
    "Closing terminal and saving context · 9m 26s elapsed · Queue delay 3s",
  );
  await page.getByRole("tab", { name: /Issue #9/i }).click();
  const recovery = page.getByRole("article", { name: "issue worker #9" });
  await expect(recovery).toContainText("Required CI failed.");
  await expect(
    recovery.getByRole("button", { name: "Resume", exact: true }),
  ).toBeEnabled();
  await recovery.getByRole("button", { name: "Resume", exact: true }).click();
  await expect.poll(() => fixture.resumes.length).toBe(1);
  expect(fixture.resumes[0].input.id).toBe("review-worker");
  await recovery.getByRole("button", { name: "Continue with message" }).click();
  await expect(recovery).toContainText(
    "This starts implementation work; Resume rechecks the existing loop.",
  );
  await recovery
    .getByRole("textbox", { name: "Message to worker" })
    .fill("Repair the failing CI check.");
  const submit = recovery.getByRole("button", { name: "Send and continue" });
  await expect(submit).toBeEnabled();
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport({ ratio: 1 });
  const screenshot = testInfo.outputPath("independent-worker-controls.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("independent-worker-controls", {
    path: screenshot,
    contentType: "image/png",
  });
  await submit.click();
  await expect(recovery.getByRole("form")).toHaveCount(0);
  expect(fixture.continuations.map((request) => request.input.id)).toEqual([
    "issue-worker",
    "review-worker",
  ]);
  expect(fixture.continuations[1].input.message).toBe(
    "Repair the failing CI check.",
  );
  await page.getByRole("tab", { name: /Issue #7/i }).click();
  await expect(
    noisy.getByRole("button", { name: "Resume", exact: true }),
  ).toBeDisabled();
  await expect(
    noisy.getByRole("textbox", { name: "Message to worker" }),
  ).toHaveValue("Continue the noisy worker.");
  await fixture.fail();
});

test("retains a failed message and allows an explicit retry", async ({
  page,
}) => {
  const fixture = await workers(page, { holdFirstContinuation: true });
  await page.getByRole("button", { name: "Continue with message" }).click();
  const form = page.getByRole("form", {
    name: "Continue worker with a message",
  });
  const input = form.getByRole("textbox", { name: "Message to worker" });
  const message = "The dependency is installed.\nContinue the existing work.";
  await input.fill(message);
  await form.getByRole("button", { name: "Send and continue" }).click();
  await fixture.pending;
  await expect(input).toBeDisabled();
  await expect(
    form.getByRole("button", { name: "Continuing…" }),
  ).toBeDisabled();
  await expect(form.getByRole("button", { name: "Cancel" })).toBeDisabled();
  expect(fixture.continuations).toHaveLength(1);

  await fixture.fail();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "The checkout needs attention." }),
  ).toBeVisible();
  await expect(input).toHaveValue(message);
  await expect(input).toBeEnabled();
  await form.getByRole("button", { name: "Send and continue" }).click();
  await expect(form).toHaveCount(0);
  expect(fixture.continuations).toHaveLength(2);
  expect(fixture.continuations[1]).toEqual(fixture.continuations[0]);
});

test("cancels without sending and clears the abandoned message", async ({
  page,
}) => {
  const fixture = await workers(page);
  const open = page.getByRole("button", { name: "Continue with message" });
  await open.click();
  const form = page.getByRole("form", {
    name: "Continue worker with a message",
  });
  await form
    .getByRole("textbox", { name: "Message to worker" })
    .fill("Discard this draft.");
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toHaveCount(0);
  expect(fixture.continuations).toEqual([]);
  await open.click();
  await expect(
    form.getByRole("textbox", { name: "Message to worker" }),
  ).toHaveValue("");
  await expect(
    form.getByRole("button", { name: "Send and continue" }),
  ).toBeDisabled();
});

test("checks publication before explicitly creating once and retains the original transport failure", async ({
  page,
}, testInfo) => {
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const headSha = "a".repeat(40);
  const worker: ForgeWorker = {
    id: "issue-worker",
    kind: "issue",
    number: 7,
    title: "Repair deployment",
    status: "failed",
    repository,
    repositoryPath: "/fixture/repository",
    baseBranch: "main",
    branch: "cloudx/forge/issue-worker",
    templateId: "worker-template",
    autoPost: false,
    startedAt: "2026-11-04",
    updatedAt: "2026-11-04",
    publicationState: "uncertain",
    error: "The previous create-request result is uncertain.",
    publicationFailure: {
      repository,
      occurredAt: "2026-11-04T20:43:55.846Z",
      operation: "request",
      method: "POST",
      path: "/repos/cloudx/example/pulls",
      phase: "fetch",
      failure: "connection",
      causeCodes: ["EAI_AGAIN"],
      dispatch: "unknown",
      elapsedMs: 10065,
    },
    pendingPublication: {
      headSha,
      repliedDiscussionIds: [],
      report: {
        kind: "issue",
        title: "Repair deployment",
        body: "The reproduction passes.",
        discussionReplies: [],
        resolvedDiscussionIds: [],
      },
    },
  };
  const actions: Array<{
    hook: string;
    input: Record<string, unknown>;
    tabId: string;
  }> = [];
  let heldCreation: Route | undefined;
  await page.route("**/api/forge/checkout-evidence", (route) =>
    route.fulfill({ json: { archives: [] } }),
  );
  await page.route("**/api/forge/git-history", (route) =>
    route.fulfill({ json: { archives: [] } }),
  );
  await page.route("**/fixture-hooks/**", async (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop()!;
    const body = route.request().postDataJSON();
    switch (hook) {
      case "forge.dashboard":
        return route.fulfill({
          json: { configured: true, repository, workers: [worker] },
        });
      case "forge.issues.list":
        return route.fulfill({ json: { items: [] } });
      case "forge.worker.ownershipAvailability":
        return route.fulfill({
          json: { availability: { status: "not_needed" } },
        });
      case "forge.worker.history":
        return route.fulfill({ json: {} });
      case "forge.worker.recoverPublication":
        actions.push({ hook, ...body });
        if (body.input.action === "create") {
          heldCreation = route;
          return;
        }
        worker.publicationRecovery = {
          id: "recorded-check",
          repository,
          headBranch: worker.branch!,
          baseBranch: worker.baseBranch,
          headSha,
          handoffDigest: "c".repeat(64),
          checkedAt: "2026-11-04T21:00:00.000Z",
          phase: "absent",
        };
        return route.fulfill({ json: { worker } });
      default:
        throw new Error(`Unexpected hook ${hook}`);
    }
  });
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Workers (1)", exact: true }).click();
  const failure = page.getByRole("region", {
    name: "Original publication failure",
  });
  await expect(failure).toContainText("EAI_AGAIN");
  await expect(failure).toContainText(
    "Write outcome unknown · no provider HTTP response was recorded.",
  );
  await expect(failure).not.toContainText("Provider rejected");
  const recovery = page.getByRole("region", { name: "Publication recovery" });
  const check = recovery.getByRole("button", {
    name: "Check publication",
    exact: true,
  });
  await expect(
    recovery.getByRole("button", { name: "Create request after check" }),
  ).toHaveCount(0);
  await check.click();
  await expect(recovery).toContainText(
    "An empty result does not prove that the previous create request never reached the provider",
  );
  await expect(recovery).toContainText(headSha);
  const create = recovery.getByRole("button", {
    name: "Create request after check",
    exact: true,
  });
  await expect(create).toBeEnabled();
  await create.evaluate((element) =>
    element.scrollIntoView({ block: "center" }),
  );
  await expect(create).toBeInViewport({ ratio: 1 });
  const screenshot = testInfo.outputPath("publication-recovery.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("publication-recovery", {
    path: screenshot,
    contentType: "image/png",
  });
  await create.click();
  await expect.poll(() => !!heldCreation).toBe(true);
  await expect(check).toBeDisabled();
  await expect(create).toBeDisabled();
  expect(actions).toEqual([
    {
      hook: "forge.worker.recoverPublication",
      input: {
        id: worker.id,
        action: "reconcile",
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
    {
      hook: "forge.worker.recoverPublication",
      input: {
        id: worker.id,
        action: "create",
        recoveryId: "recorded-check",
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
  worker.changeNumber = 12;
  worker.headSha = headSha;
  worker.publicationState = "created";
  worker.publicationRecovery!.phase = "adopted";
  worker.status = "awaiting_review";
  delete worker.pendingPublication;
  delete worker.error;
  await heldCreation!.fulfill({ json: { worker } });
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "awaiting review",
  );
  await expect(failure).toContainText("EAI_AGAIN");
  await expect(create).toHaveCount(0);
  await expect(check).toHaveCount(0);
  expect(actions).toHaveLength(2);
});

test("omits the displayed uncertain reply before explicitly retrying publication", async ({
  page,
}, testInfo) => {
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const reply = {
    discussionId: "PRRT_uncertain_reply",
    body: "Fixed the timeout.\nThe reproduction passes.",
  };
  const headSha = "a".repeat(40);
  const worker: ForgeWorker = {
    id: "issue-worker",
    kind: "issue",
    number: 7,
    title: "Repair deployment",
    status: "failed",
    repository,
    repositoryPath: "/fixture/repository",
    baseBranch: "main",
    templateId: "worker-template",
    autoPost: false,
    startedAt: "2026-09-15",
    updatedAt: "2026-09-15",
    changeNumber: 12,
    headSha,
    changeUrl: "https://github.com/cloudx/example/pull/12",
    error: "The discussion reply outcome is uncertain.",
    pendingPublication: {
      headSha,
      confirmed: true,
      repliedDiscussionIds: [],
      replyingToDiscussionId: reply.discussionId,
      report: {
        kind: "issue",
        title: "Repair deployment",
        body: "The reproduction passes.",
        discussionReplies: [reply],
        resolvedDiscussionIds: [reply.discussionId],
      },
    },
  };
  const actions: Array<{
    hook: string;
    input: Record<string, unknown>;
    tabId: string;
  }> = [];
  await page.route("**/fixture-hooks/**", async (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop()!;
    const body = route.request().postDataJSON();
    switch (hook) {
      case "forge.worker.ownershipAvailability":
        return route.fulfill({
          json: { availability: { status: "not_needed" } },
        });
      case "forge.dashboard":
        return route.fulfill({
          json: { configured: true, repository, workers: [worker] },
        });
      case "forge.issues.list":
        return route.fulfill({ json: { items: [] } });
      case "forge.worker.omitDiscussionReply":
        actions.push({ hook, ...body });
        worker.pendingPublication!.report.discussionReplies = [];
        worker.pendingPublication!.report.resolvedDiscussionIds = [];
        delete worker.pendingPublication!.replyingToDiscussionId;
        return route.fulfill({ json: { worker } });
      case "forge.worker.resume":
        actions.push({ hook, ...body });
        delete worker.pendingPublication;
        delete worker.error;
        worker.status = "awaiting_review";
        return route.fulfill({ json: { worker } });
      default:
        throw new Error(`Unexpected hook ${hook}`);
    }
  });
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Workers (1)", exact: true }).click();
  const recovery = page.getByRole("region", {
    name: "Uncertain discussion reply",
  });
  await expect(recovery).toContainText(reply.discussionId);
  await expect(recovery).toContainText(
    "without posting it again or resolving this thread",
  );
  const preview = recovery.getByRole("textbox", {
    name: "Uncertain reply body",
  });
  await expect(preview).toHaveValue(reply.body);
  await expect(preview).toHaveAttribute("readonly", "");
  const omit = recovery.getByRole("button", {
    name: "Omit reply",
    exact: true,
  });
  await expect(omit).toBeInViewport({ ratio: 1 });
  const bounds = (await preview.boundingBox())!;
  expect(bounds.width).toBeGreaterThanOrEqual(220);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  const screenshot = testInfo.outputPath("uncertain-reply-recovery.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("uncertain-reply-recovery", {
    path: screenshot,
    contentType: "image/png",
  });

  await omit.click();
  await expect(recovery).toHaveCount(0);
  expect(actions).toEqual([
    {
      hook: "forge.worker.omitDiscussionReply",
      input: { id: worker.id, ...reply, headSha },
      tabId: "forge-tab",
    },
  ]);
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "failed",
  );
  await page
    .getByRole("button", { name: "Retry publication", exact: true })
    .click();
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "awaiting review",
  );
  expect(actions).toEqual([
    {
      hook: "forge.worker.omitDiscussionReply",
      input: { id: worker.id, ...reply, headSha },
      tabId: "forge-tab",
    },
    {
      hook: "forge.worker.resume",
      input: { id: worker.id, windowId: "window-1", paneId: "pane-2" },
      tabId: "forge-tab",
    },
  ]);
});

test("saves a batch across reload, edits members and associates every issue with one worker", async ({
  page,
}, testInfo) => {
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const issues = [7, 9, 11].map((number) => ({
    number,
    title: `Repair CI ${number}`,
    body: `Reproduce CI failure ${number}.`,
    url: `https://github.com/cloudx/example/issues/${number}`,
    state: "open" as const,
    author: "ari",
    labels: [],
    updatedAt: "2026-09-27",
    comments: [],
  }));
  let worker: ForgeWorker | undefined;
  const starts: Record<string, unknown>[] = [];
  await page.route("**/fixture-hooks/**", async (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop();
    const { input } = route.request().postDataJSON();
    switch (hook) {
      case "forge.worker.ownershipAvailability":
        return route.fulfill({
          json: { availability: { status: "not_needed" } },
        });
      case "forge.dashboard":
        return route.fulfill({
          json: {
            configured: true,
            repository,
            workers: worker ? [worker] : [],
          },
        });
      case "forge.issues.list":
        return route.fulfill({
          json:
            input.page === 2
              ? { items: issues.slice(1) }
              : { items: [issues[0]], nextPage: 2 },
        });
      case "forge.issue.get":
        return route.fulfill({
          json: {
            issue: issues.find((issue) => issue.number === input.number),
          },
        });
      case "forge.batch.save": {
        worker = {
          id: "ci-batch",
          kind: "issue",
          number: input.numbers[0],
          title: input.name,
          repository,
          repositoryPath: "/fixture/repository",
          baseBranch: "main",
          templateId: "worker-template",
          status: "draft",
          autoPost: false,
          startedAt: "2026-09-27",
          updatedAt: "2026-09-27",
          batch: {
            issues: issues.filter((issue) =>
              input.numbers.includes(issue.number),
            ),
          },
        };
        return route.fulfill({ json: { worker } });
      }
      case "forge.batch.start": {
        starts.push(input);
        worker = {
          ...worker!,
          status: "running",
          changeNumber: 42,
          changeUrl: "https://github.com/cloudx/example/pull/42",
          batch: {
            ...worker!.batch!,
            results: [
              {
                number: 7,
                status: "completed",
                changes: "CI repaired",
                validation: "CI reproduction passes",
              },
              {
                number: 9,
                status: "blocked",
                changes: "CI analyzed",
                validation: "CI still fails",
                blocker: "Runner unavailable",
              },
              {
                number: 11,
                status: "unfinished",
                changes: "Waiting for the runner repair",
                validation: "Dependent CI check has not run",
                blocker: "Depends on issue #9",
              },
            ],
          },
        };
        return route.fulfill({ json: { worker } });
      }
      default:
        throw new Error(`Unexpected hook ${hook}`);
    }
  });
  await page.goto(baseUrl);
  await page
    .getByRole("checkbox", { name: "Select issue #7 for batch" })
    .check();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "Select issue #9 for batch" })
    .check();
  const create = page.getByRole("form", { name: "Create issue batch" });
  await expect(create.getByRole("link")).toHaveText([
    "#7 Repair CI 7",
    "#9 Repair CI 9",
  ]);
  await create.getByRole("textbox", { name: "Batch name" }).fill("Reliable CI");
  await create.getByRole("button", { name: "Save batch", exact: true }).click();
  await expect(page.getByRole("tab", { name: /Batch · #7, #9/ })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Workers (1)", exact: true }).click();
  const edit = page.getByRole("form", { name: "Edit issue batch" });
  await expect(edit.getByRole("textbox", { name: "Batch name" })).toHaveValue(
    "Reliable CI",
  );
  await edit
    .getByRole("textbox", { name: "Batch name" })
    .fill("Reliable builds");
  await edit.getByRole("textbox", { name: "Issue numbers" }).fill("7, 9, 11");
  await expect(
    page.getByRole("button", { name: "Start batch" }),
  ).toBeDisabled();
  await edit.getByRole("button", { name: "Save batch changes" }).click();
  await expect(
    page.getByRole("region", { name: "Batch issues" }).getByRole("link"),
  ).toHaveText(["#7 Repair CI 7", "#9 Repair CI 9", "#11 Repair CI 11"]);
  await page
    .getByRole("checkbox", { name: "Auto review", exact: true })
    .check();
  const start = page.getByRole("button", { name: "Start batch", exact: true });
  await start.scrollIntoViewIfNeeded();
  await expect(start).toBeInViewport({ ratio: 1 });
  const screenshot = testInfo.outputPath("batch-draft.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("batch-draft", {
    path: screenshot,
    contentType: "image/png",
  });
  await start.click();
  await expect(
    page.getByRole("article", { name: "Batch worker Reliable builds" }),
  ).toBeVisible();
  await expect(edit).toHaveCount(0);
  expect(starts).toEqual([
    {
      id: "ci-batch",
      autoReview: true,
      windowId: "window-1",
      paneId: "pane-2",
    },
  ]);
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  for (const number of [9, 11]) {
    await page
      .getByRole("button", {
        name: new RegExp(`^#${number} Repair CI ${number}`),
      })
      .click();
    const card = page.getByRole("article", {
      name: "Batch worker Reliable builds",
    });
    await expect(
      card.getByRole("link", { name: "Open PR/MR" }),
    ).toHaveAttribute("href", "https://github.com/cloudx/example/pull/42");
    await expect(card).toContainText("Issue open · Last report: completed");
    await expect(card).toContainText("CI reproduction passes");
    await expect(card).toContainText("Runner unavailable");
    await expect(
      page.getByRole("button", { name: "Start work", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole("checkbox", { name: `Select issue #${number} for batch` }),
    ).toHaveCount(0);
  }
});

test("groups overlapping persisted batches through start, edit and reconnect with keyboard selection", async ({
  page,
}, testInfo) => {
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const issues = [7, 9, 11, 13].map((number) => ({
    number,
    title: `Repair ${number}: keep retained workspace diagnostics and source changes through recovery`,
    url: `https://github.com/cloudx/example/issues/${number}`,
    body: "Reproduction and validation",
    state: "open" as const,
    author: "ari",
    labels: [],
    updatedAt: "2026-09-28",
    comments: [],
  }));
  const common = {
    repository,
    repositoryPath: "/fixture/repository",
    baseBranch: "main",
    templateId: "worker-template",
    autoPost: false,
    startedAt: "2026-09-28",
    updatedAt: "2026-09-28",
    kind: "issue" as const,
    status: "draft" as const,
  };
  let entries: ForgeWorker[] = [
    {
      ...common,
      id: "batch-a",
      number: 7,
      title: "Reliable builds with preserved investigation files",
      batch: { issues: issues.slice(0, 2) },
    },
    {
      ...common,
      id: "batch-b",
      number: 11,
      title: "Workspace cleanup",
      batch: { issues: issues.slice(1, 3) },
    },
  ];
  entries.push({ ...entries[0], id: "same-members", title: "Same members" });
  await page.route("**/fixture-hooks/**", async (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop();
    const { input } = route.request().postDataJSON();
    if (hook === "forge.dashboard")
      return route.fulfill({
        json: { configured: true, repository, workers: entries },
      });
    if (hook === "forge.issues.list")
      return route.fulfill({ json: { items: issues.slice(1) } });
    if (hook === "forge.issue.get")
      return route.fulfill({
        json: { issue: issues.find((issue) => issue.number === input.number) },
      });
    throw new Error(`Unexpected hook ${hook}`);
  });
  await page.goto(baseUrl);
  const first = page.getByRole("group", { name: entries[0].title });
  await expect(first).toContainText("1 of 2 issues shown");
  await expect(
    page.getByRole("group", { name: "Workspace cleanup", exact: true }),
  ).toContainText("2 of 2 issues shown");
  const duplicate = page.getByRole("group", {
    name: "Same members",
    exact: true,
  });
  await expect(duplicate).toContainText("1 of 2 issues shown");
  entries[0].status = "running";
  await page.getByRole("button", { name: "Refresh Forge" }).click();
  await expect(first).toContainText(`#9 ${issues[1].title}`);
  await expect(duplicate).toContainText(`#9 ${issues[1].title}`);
  await page.reload();
  await expect(first).toContainText("1 of 2 issues shown");
  await expect(duplicate).toContainText("1 of 2 issues shown");
  for (const number of [9, 11])
    await expect(
      page.getByRole("checkbox", { name: `Select issue #${number} for batch` }),
    ).toHaveCount(0);
  const details = first.getByRole("button");
  await details.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: `#9 ${issues[1].title}`, exact: true }),
  ).toBeVisible();
  const selection = page.getByRole("checkbox", {
    name: "Select issue #13 for batch",
  });
  await selection.focus();
  await page.keyboard.press("Space");
  await expect(selection).toBeChecked();
  await expect(
    page.getByRole("form", { name: "Create issue batch" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Remove issue #13 from selection" })
    .click();
  await page.locator(".forge-list").evaluate((element) => {
    element.scrollTop = 0;
  });
  const screenshot = testInfo.outputPath("grouped-batches.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("grouped-batches", {
    path: screenshot,
    contentType: "image/png",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  entries = [{ ...entries[1], batch: { issues: [issues[2]] } }];
  await page.getByRole("button", { name: "Refresh Forge" }).click();
  await expect(first).toHaveCount(0);
  await expect(
    page.getByRole("checkbox", { name: "Select issue #9 for batch" }),
  ).toBeEnabled();
});

test("ownership inspection is contextual and disappears after an empty stale preview", async ({
  page,
}, testInfo) => {
  await workers(page);
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Workers (2)", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Inspect directory ownership" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Continue with message" }),
  ).toBeEnabled();
  let needed = true;
  await page.route(
    "**/fixture-hooks/forge.worker.ownershipAvailability",
    (route) =>
      route.fulfill({
        json: {
          availability: needed
            ? {
                status: "available",
                reason: "A saved directory device changed.",
              }
            : { status: "not_needed" },
        },
      }),
  );
  await page.route(
    "**/fixture-hooks/forge.worker.previewOwnership",
    (route) => {
      needed = false;
      return route.fulfill({
        json: { preview: { fingerprint: "a".repeat(64), directories: [] } },
      });
    },
  );
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page
    .getByRole("button", { name: "Inspect directory ownership" })
    .click();
  await expect(
    page.getByText(
      "No directory ownership repair is needed. Resume when ready.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Directory ownership recovery" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toBeEnabled();
  const screenshot = testInfo.outputPath("contextual-ownership.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("contextual-ownership", {
    path: screenshot,
    contentType: "image/png",
  });
});

test("shows queue order and the active candidate while recovery controls stay usable", async ({
  page,
}, testInfo) => {
  await workers(page, {
    issueWorker: {
      status: "awaiting_merge",
      error: undefined,
      changeNumber: 42,
      changeUrl: "https://github.com/cloudx/example/pull/42",
      mergeQueue: {
        sequence: 2,
        enteredAt: "2026-09-28",
        phase: "queued",
        active: false,
        position: 2,
        activeWorkerId: "review-worker",
        reason: "Waiting for the current merge turn.",
      },
    },
    secondWorker: {
      kind: "issue",
      title: "Prepare deployment dependencies",
      status: "awaiting_merge",
      changeNumber: 43,
      changeUrl: "https://github.com/cloudx/example/pull/43",
      mergeQueue: {
        sequence: 1,
        enteredAt: "2026-09-28",
        phase: "waiting_ci",
        active: true,
        position: 1,
        activeWorkerId: "review-worker",
      },
    },
  });
  await page.goto(baseUrl);
  await page.getByRole("button", { name: "Workers (2)", exact: true }).click();
  const queue = page.getByRole("region", { name: "Merge queue", exact: true });
  await expect(queue).toContainText("Queued · Position 2 · main");
  await expect(queue).toContainText("Active: Prepare deployment dependencies");
  await expect(
    page.getByRole("region", { name: "Merge queues", exact: true }),
  ).toContainText("Waiting for CI");
  await expect(queue.getByRole("link", { name: "PR #42" })).toHaveAttribute(
    "href",
    "https://github.com/cloudx/example/pull/42",
  );
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Pause", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Continue with message" }).click();
  await expect(
    page.getByRole("textbox", { name: "Message to worker" }),
  ).toBeEnabled();
  const screenshot = testInfo.outputPath("merge-queue.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("merge-queue", {
    path: screenshot,
    contentType: "image/png",
  });
});

test("Codex recovery keeps conversation controls and offers ownership repair only when applicable", async ({
  page,
}, testInfo) => {
  let needed = false;
  let repairs = 0;
  const resumes: unknown[] = [];
  await page.route("**/api/tabs/codex-recovery/ownership", (route) =>
    route.fulfill({
      json: needed
        ? { status: "available", reason: "A saved directory device changed." }
        : { status: "not_needed" },
    }),
  );
  await page.route("**/api/tabs/codex-recovery/ownership/preview", (route) =>
    route.fulfill({
      json: {
        fingerprint: "a".repeat(64),
        directories: [
          {
            path: "/home/user/.codex",
            device: "1",
            currentDevice: "2",
            filesystemId: "aaaa",
            filesystemType: "ef53",
          },
        ],
      },
    }),
  );
  await page.route(
    "**/api/tabs/codex-recovery/ownership/reconcile",
    (route) => {
      repairs++;
      needed = false;
      return route.fulfill({ json: {} });
    },
  );
  await page.route("**/fixture-recover", (route) => {
    resumes.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto(`${baseUrl}?codex-recovery`);
  await expect(
    page.getByRole("button", { name: "Inspect directory ownership" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Resume conversation", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("textbox", { name: "Conversation session ID" }),
  ).toBeEnabled();
  needed = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page
    .getByRole("button", { name: "Inspect directory ownership" })
    .click();
  await expect(
    page.getByRole("button", { name: "Reconcile verified ownership" }),
  ).toBeDisabled();
  await page
    .getByRole("region", { name: "Directory ownership recovery" })
    .getByRole("checkbox", { name: /^I verified that original device 1 / })
    .check();
  await page
    .getByRole("button", { name: "Reconcile verified ownership" })
    .click();
  await expect(
    page.getByRole("region", { name: "Directory ownership recovery" }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Directory ownership reconciled. Resume when ready."),
  ).toBeVisible();
  expect(repairs).toBe(1);
  expect(resumes).toEqual([]);
  await page
    .getByRole("textbox", { name: "Conversation session ID" })
    .fill("selected-conversation");
  const resumeResponse = page.waitForResponse("**/fixture-recover");
  await page
    .getByRole("button", { name: "Resume selected conversation" })
    .click();
  await resumeResponse;
  expect(resumes).toEqual([
    { action: "resume-conversation", sessionId: "selected-conversation" },
  ]);
  const screenshot = testInfo.outputPath("codex-recovery.png");
  await page.screenshot({ path: screenshot });
  await testInfo.attach("codex-recovery", {
    path: screenshot,
    contentType: "image/png",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("Codex recovery keeps workspace scope independent from exec inclusion", async ({
  page,
}) => {
  const resumes: unknown[] = [];
  await page.route("**/api/tabs/codex-recovery/ownership", (route) =>
    route.fulfill({ json: { status: "not_needed" } }),
  );
  await page.route("**/fixture-recover", (route) => {
    resumes.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto(`${baseUrl}?codex-recovery`);
  const allDirectories = page.getByRole("checkbox", {
    name: "All directories",
  });
  const includeExec = page.getByRole("checkbox", {
    name: "Include exec sessions",
  });
  await expect(allDirectories).not.toBeChecked();
  await expect(includeExec).not.toBeChecked();

  for (const scope of [
    { all: false, includeNonInteractive: false },
    { all: false, includeNonInteractive: true },
    { all: true, includeNonInteractive: false },
    { all: true, includeNonInteractive: true },
  ]) {
    await allDirectories.setChecked(scope.all);
    await includeExec.setChecked(scope.includeNonInteractive);
    const response = page.waitForResponse("**/fixture-recover");
    await page
      .getByRole("button", { name: "Select a saved conversation" })
      .click();
    await response;
    expect(resumes.at(-1)).toEqual({ action: "select-conversation", ...scope });
  }

  await page
    .getByRole("textbox", { name: "Conversation session ID" })
    .fill("selected-conversation");
  const response = page.waitForResponse("**/fixture-recover");
  await page
    .getByRole("button", { name: "Resume selected conversation" })
    .click();
  await response;
  expect(resumes.at(-1)).toEqual({
    action: "resume-conversation",
    sessionId: "selected-conversation",
  });
});

async function durableRequest(page: Page, hardware = false) {
  let request: HumanRequest = {
    id: "decision-304",
    revision: 4,
    owner: {
      kind: hardware ? "hardware" : "forge",
      id: "improvements",
      label: hardware ? "Recovery for Node A" : "Improvements",
    },
    kind: hardware ? "setup" : "approval",
    title: hardware
      ? "Node recovery needs setup"
      : "Approve the #304 architecture cutover",
    question: hardware
      ? "Which recovery action should continue?"
      : "Approve the specified architecture cutover or revise the ADR?",
    reason: "The next action needs an explicit scoped decision.",
    questions: hardware
      ? [
          {
            id: "recovery",
            header: "Recovery",
            question: "Select the action for the managed node.",
            options: [
              {
                label: "Inspect without reboot",
                description: "Read the managed-node recovery notes first.",
              },
              { label: "Keep waiting" },
            ],
            allowFreeform: true,
          },
        ]
      : [],
    scope: {
      key: "scope-for-proposed-adr",
      issueNumbers: hardware ? [] : [303, 304],
      action: hardware
        ? "Inspect the reserved node without reboot"
        : "Replace the persistence architecture described in ADR 304",
      headSha: "a".repeat(40),
      artifact: hardware
        ? undefined
        : { path: "docs/adr/304.md", revision: "a".repeat(40) },
      attemptId: "original-attempt",
      executionId: "owning-execution",
    },
    status: "waiting",
    delivery: { state: "pending" },
    createdAt: "2026-11-27T21:00:00Z",
    updatedAt: "2026-11-27T21:00:00Z",
    transitions: [{ at: "2026-11-27T21:00:00Z", action: "created" }],
  };
  const submissions: HumanRequestAnswerInput[] = [];
  const continuations: Pick<
    HumanRequestAnswerInput,
    "revision" | "scopeKey"
  >[] = [];
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  await page.route("**/api/requests", (route) =>
    route.fulfill({ json: { requests: [request] } }),
  );
  await page.route("**/api/requests/decision-304/artifact", (route) =>
    route.fulfill({
      json: {
        content:
          "# ADR 304\nReplace the persisted architecture after explicit approval.\nThe updater fix for #303 is already committed.",
      },
    }),
  );
  await page.route("**/api/requests/decision-304/answer", async (route) => {
    const answer = route.request().postDataJSON() as HumanRequestAnswerInput;
    submissions.push(answer);
    if (
      answer.scopeKey !== request.scope.key ||
      answer.revision !== request.revision ||
      request.answer
    )
      return route.fulfill({
        status: 409,
        json: { message: "The scoped decision is no longer current." },
      });
    request = {
      ...request,
      status: "answered",
      answer: {
        ...answer,
        answeredAt: "2026-11-27T22:00:00Z",
        provenance: "cloudx",
      },
      delivery: {
        state: "pending",
        reason: "The answer is saved. Waiting for its owning execution.",
      },
      transitions: [
        ...request.transitions,
        { at: "2026-11-27T22:00:00Z", action: "answered" },
      ],
    };
    return route.fulfill({ json: { request } });
  });
  await page.route("**/api/requests/decision-304/continue", async (route) => {
    const scope = route.request().postDataJSON() as Pick<
      HumanRequestAnswerInput,
      "revision" | "scopeKey"
    >;
    continuations.push(scope);
    if (
      scope.revision !== request.revision ||
      scope.scopeKey !== request.scope.key ||
      request.status !== "answered" ||
      request.delivery.state !== "unavailable"
    )
      return route.fulfill({
        status: 409,
        json: {
          message: "The request is not ready for explicit continuation.",
        },
      });
    request = {
      ...request,
      delivery: {
        state: "delivered",
        continuationId: "recovered-continuation",
      },
      transitions: [
        ...request.transitions,
        {
          at: "2026-11-27T22:02:00Z",
          action: "delivered",
          reason: "Continuation recovered with the original recorded decision.",
        },
      ],
    };
    return route.fulfill({ json: { request } });
  });
  await page.route("**/fixture-hooks/**", (route) => {
    const hook = new URL(route.request().url()).pathname.split("/").pop();
    if (hook === "forge.dashboard")
      return route.fulfill({
        json: {
          configured: true,
          repository,
          workers: [
            {
              id: "improvements",
              repository,
              repositoryPath: "/fixture/repository",
              baseBranch: "main",
              templateId: "worker",
              kind: "issue",
              number: 303,
              title: "Improvements",
              status:
                request.delivery.state === "delivered"
                  ? "running"
                  : "waiting_for_answer",
              headSha: request.scope.headSha,
              autoPost: false,
              startedAt: request.createdAt,
              updatedAt: request.updatedAt,
              batch: {
                issues: [303, 304].map((number) => ({
                  number,
                  title:
                    number === 303 ? "Updater fix" : "Architecture cutover",
                  state: "open",
                  url: `https://example.test/issues/${number}`,
                  labels: [],
                  author: "developer",
                  updatedAt: request.updatedAt,
                })),
                results: [
                  {
                    number: 303,
                    status: "completed",
                    changes: "Updater fix committed.",
                    validation: "Updater regression passes.",
                  },
                  {
                    number: 304,
                    status: "unfinished",
                    changes: "ADR proposed.",
                    validation: "Implementation pending.",
                    blocker: "The ADR requires a decision.",
                  },
                ],
              },
            },
          ],
        },
      });
    if (hook === "forge.issues.list")
      return route.fulfill({ json: { items: [] } });
    return route.fulfill({
      status: 400,
      json: { message: `Unexpected hook: ${hook}` },
    });
  });
  return {
    submissions,
    continuations,
    unavailable() {
      request = {
        ...request,
        revision: request.revision + 1,
        delivery: {
          state: "unavailable",
          reason:
            "Correct the missing setup before retrying this continuation.",
        },
      };
    },
    deliver() {
      request = {
        ...request,
        delivery: {
          state: "delivered",
          continuationId: "matching-continuation",
        },
        transitions: [
          ...request.transitions,
          {
            at: "2026-11-27T22:01:00Z",
            action: "delivered",
            reason: "The matching native receipt acknowledges the answer.",
          },
        ],
      };
    },
  };
}

test("durable Forge approval shows the ADR and saved answer across refresh without a terminal", async ({
  page,
}, testInfo) => {
  const state = await durableRequest(page);
  await page.goto(baseUrl);
  await expect(
    page.getByRole("status").filter({ hasText: "Waiting for your answer" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Workers (1)", exact: true }).click();
  await expect(
    page.getByText("Last report: completed", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText("Last report: unfinished", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Continue with message", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "View requests", exact: true })
    .click();
  const requests = page.getByRole("region", {
    name: "Human requests",
    exact: true,
  });
  await expect(requests).toContainText("#303, #304");
  await expect(requests).toContainText(
    "Replace the persistence architecture described in ADR 304",
  );
  await page
    .getByRole("button", { name: "Read artifact", exact: true })
    .click();
  await expect(
    page.getByLabel("Requested artifact", { exact: true }),
  ).toContainText("The updater fix for #303 is already committed.");
  await expect(page.locator(".forge-worker-overlay")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Answer and continue", exact: true }),
  ).toBeDisabled();
  await page
    .getByLabel("Decision", { exact: true })
    .selectOption("request_changes");
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-305/screenshots",
      `${testInfo.project.name}-scoped-approval.png`,
    ),
  });
  await page
    .getByRole("button", { name: "Answer and continue", exact: true })
    .click();
  await expect(requests).toContainText("Answer saved · Pending delivery");
  expect(state.submissions).toEqual([
    expect.objectContaining({
      decision: "request_changes",
      revision: 4,
      scopeKey: "scope-for-proposed-adr",
      answers: {},
    }),
  ]);
  await page.reload();
  await page
    .getByRole("button", { name: "View requests", exact: true })
    .click();
  await expect(requests).toContainText("Recorded answer");
  await expect(requests).toContainText("Request changes");
  await expect(
    requests.getByRole("button", { name: "Answer and continue", exact: true }),
  ).toHaveCount(0);
  state.deliver();
  await page
    .getByRole("button", { name: "Refresh requests", exact: true })
    .click();
  await expect(requests).toContainText("Answer delivered");
  await requests.getByText("Request history", { exact: true }).click();
  await expect(requests).toContainText(
    "The matching native receipt acknowledges the answer.",
  );
  expect(state.submissions).toHaveLength(1);
});

test("durable unavailable continuation retries the saved decision after setup is corrected", async ({
  page,
}, testInfo) => {
  const state = await durableRequest(page);
  await page.goto(baseUrl);
  await page
    .getByRole("button", { name: "View requests", exact: true })
    .click();
  await page.getByLabel("Decision", { exact: true }).selectOption("decline");
  await page
    .getByRole("button", { name: "Answer and continue", exact: true })
    .click();
  const requests = page.getByRole("region", {
    name: "Human requests",
    exact: true,
  });
  await expect(requests).toContainText("Answer saved · Pending delivery");
  state.unavailable();
  await page
    .getByRole("button", { name: "Refresh requests", exact: true })
    .click();
  await expect(requests).toContainText(
    "Answer saved · Continuation unavailable",
  );
  await expect(requests).toContainText(
    "Correct the missing setup before retrying this continuation.",
  );
  await expect(requests).toContainText("Decline");
  await expect(
    requests.getByRole("button", { name: "Answer and continue", exact: true }),
  ).toHaveCount(0);
  expect(state.continuations).toHaveLength(0);
  await page
    .getByRole("button", { name: "Retry continuation", exact: true })
    .click();
  await expect(requests).toContainText("Answer delivered");
  expect(state.continuations).toEqual([
    { revision: 5, scopeKey: "scope-for-proposed-adr" },
  ]);
  expect(state.submissions).toHaveLength(1);
  await page.reload();
  await page.getByRole("button", { name: "Requests", exact: true }).click();
  await expect(requests).toContainText("Recorded answer");
  await expect(
    requests.getByRole("button", { name: "Retry continuation", exact: true }),
  ).toHaveCount(0);
  await requests.getByText("Request history", { exact: true }).click();
  await expect(requests).toContainText(
    "Continuation recovered with the original recorded decision.",
  );
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-305/screenshots",
      `${testInfo.project.name}-continuation-recovery.png`,
    ),
  });
});

test("durable attention stays visible outside Forge and dismissal does not answer", async ({
  page,
}, testInfo) => {
  const state = await durableRequest(page, true);
  await page.goto(`${baseUrl}?requests-attention`);
  await page
    .getByRole("button", { name: "Requests (1 need attention)", exact: true })
    .click();
  for (const name of [
    "Requests (1 need attention)",
    "Close requests",
    "Refresh requests",
  ]) {
    const bounds = await page
      .getByRole("button", { name, exact: true })
      .boundingBox();
    expect(bounds!.height).toBeGreaterThanOrEqual(44);
  }
  await expect(
    page.getByRole("dialog", { name: "Your attention", exact: true }),
  ).toContainText("Hardware · Recovery for Node A");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "Requests (1 need attention)",
      exact: true,
    }),
  ).toBeVisible();
  expect(state.submissions).toHaveLength(0);
  await page.reload();
  await page
    .getByRole("button", { name: "Requests (1 need attention)", exact: true })
    .click();
  await page
    .getByLabel("Choice for Recovery", { exact: true })
    .selectOption("Inspect without reboot");
  await expect(page.getByRole("dialog")).toContainText(
    "Read the managed-node recovery notes first.",
  );
  await expect(page.getByRole("dialog")).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-305/screenshots",
      `${testInfo.project.name}-persistent-attention.png`,
    ),
  });
  await page
    .getByRole("button", { name: "Answer and continue", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText(
    "Answer saved · Pending delivery",
  );
  expect(state.submissions[0].answers).toEqual({
    recovery: "Inspect without reboot",
  });
  await expect(
    page.locator(".forge-worker-overlay, .terminal-panel"),
  ).toHaveCount(0);
});

test("durable cleared secure prompt recovery reissues native input without storing an answer", async ({
  page,
}, testInfo) => {
  let request: HumanRequest = {
    id: "secure-cleared",
    revision: 5,
    owner: { kind: "forge", id: "improvements", label: "Improvements" },
    kind: "question",
    title: "Repository credential setup",
    question: "Enter the scoped repository token in native secure input.",
    reason: "The owning execution needs repository access before continuing.",
    questions: [
      {
        id: "token",
        header: "Credential",
        question: "Enter the access token in native secure input.",
      },
    ],
    scope: {
      key: "secure-scope-at-head",
      issueNumbers: [303, 304],
      headSha: "a".repeat(40),
      action: "Configure repository access for this batch",
      attemptId: "original-attempt",
      executionId: "original-execution",
    },
    status: "waiting",
    delivery: { state: "pending" },
    native: {
      providerId: "codex",
      requestId: 2,
      method: "item/tool/requestUserInput",
      resolution: "cleared",
      requiresSecureInput: true,
    },
    createdAt: "2026-11-30T05:00:00Z",
    updatedAt: "2026-11-30T05:00:00Z",
    transitions: [
      {
        at: "2026-11-30T05:00:00Z",
        action: "native_cleared",
        reason: "The previous secure callback closed without an answer.",
      },
    ],
  };
  const history: HumanRequest[] = [];
  const recoveries: HumanRequestRecoveryInput[] = [];
  await page.route("**/api/requests", (route) =>
    route.fulfill({ json: { requests: [request, ...history] } }),
  );
  await page.route("**/api/requests/secure-cleared/recover", (route) => {
    const recovery = route
      .request()
      .postDataJSON() as HumanRequestRecoveryInput;
    recoveries.push(recovery);
    if (
      recovery.revision !== request.revision ||
      recovery.scopeKey !== request.scope.key ||
      request.recovery
    )
      return route.fulfill({
        status: 409,
        json: { message: "The secure recovery scope changed." },
      });
    request = {
      ...request,
      revision: 6,
      recovery: {
        kind: "reissue_secure_input",
        submissionId: recovery.submissionId,
        requestedAt: "2026-11-30T05:01:00Z",
      },
      transitions: [
        ...request.transitions,
        { at: "2026-11-30T05:01:00Z", action: "recovery_requested" },
      ],
    };
    return route.fulfill({ json: { request } });
  });
  await page.goto(`${baseUrl}?requests-attention`);
  await page.reload();
  await page
    .getByRole("button", { name: "Requests (1 need attention)", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Your attention",
    exact: true,
  });
  await expect(dialog).toContainText("The previous secure prompt closed.");
  await expect(dialog).toContainText(
    "Configure repository access for this batch",
  );
  await expect(dialog).toContainText("#303, #304");
  await expect(dialog.locator("form, textarea, input, select")).toHaveCount(0);
  const recoveryButton = dialog.getByRole("button", {
    name: "Recover secure prompt",
    exact: true,
  });
  expect((await recoveryButton.boundingBox())!.height).toBeGreaterThanOrEqual(
    44,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-305/review-secure-prompt",
      `${testInfo.project.name}-cleared.png`,
    ),
  });
  await recoveryButton.click();
  await expect(dialog).toContainText(
    "Secure prompt recovery saved · Pending continuation",
  );
  expect(recoveries).toEqual([
    {
      revision: 5,
      scopeKey: "secure-scope-at-head",
      submissionId: expect.any(String),
    },
  ]);
  await expect(
    dialog.getByRole("button", { name: "Recover secure prompt", exact: true }),
  ).toHaveCount(0);
  await expect(dialog).not.toContainText("Recorded answer");
  await page.reload();
  await page
    .getByRole("button", { name: "Requests (1 need attention)", exact: true })
    .click();
  await expect(dialog).toContainText(
    "Secure prompt recovery saved · Pending continuation",
  );
  await expect(
    dialog.getByRole("button", { name: "Recover secure prompt", exact: true }),
  ).toHaveCount(0);
  history.push({
    ...request,
    revision: 7,
    status: "superseded",
    delivery: { state: "delivered", continuationId: "secure-successor" },
    transitions: [
      ...request.transitions,
      {
        at: "2026-11-30T05:02:00Z",
        action: "recovery_delivered",
        reason:
          "The owning successor reissues secure input without a recorded answer.",
      },
    ],
  });
  request = {
    ...request,
    id: "secure-successor",
    revision: 1,
    title: "Reissued repository credential setup",
    recovery: undefined,
    scope: {
      ...request.scope,
      attemptId: "successor-attempt",
      executionId: "successor-execution",
    },
    native: { ...request.native!, requestId: 3, resolution: "pending" },
    updatedAt: "2026-11-30T05:02:00Z",
    transitions: [{ at: "2026-11-30T05:02:00Z", action: "requested" }],
  };
  await dialog
    .getByRole("button", { name: "Refresh requests", exact: true })
    .click();
  await expect(dialog).toContainText("Reissued repository credential setup");
  await expect(dialog).toContainText(
    "Complete this request in the native secure input. CloudX records only that it was answered.",
  );
  await expect(dialog.locator("form, textarea, input, select")).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "Recover secure prompt", exact: true }),
  ).toHaveCount(0);
  const previous = dialog.locator(".human-request").filter({
    has: page.getByRole("heading", {
      name: "Repository credential setup",
      exact: true,
    }),
  });
  await previous.getByText("Request history", { exact: true }).click();
  await expect(previous).toContainText(
    "The owning successor reissues secure input without a recorded answer.",
  );
  await expect(previous).toContainText("Superseded");
  expect(recoveries).toHaveLength(1);
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-305/review-secure-prompt",
      `${testInfo.project.name}-reissued.png`,
    ),
  });
});

test("missing PR CI recovery needs explicit approval and pins reconciliation to one recorded operation", async ({
  page,
}, testInfo) => {
  const source = "a".repeat(40);
  const target = "b".repeat(40);
  const f = await workers(page, {
    issueWorker: {
      status: "paused",
      changeNumber: 12,
      headSha: source,
      branch: "cloudx/forge/issue-worker",
      worktreePath: "/fixture/repository/worker",
      ciAdmission: {
        state: "validation_only",
        sourceHeadSha: source,
        targetHeadSha: target,
        reason:
          "Required PR-eligible CI is missing for CI aggregate. Manual validation passed.",
        action: "Pause the loop and request owned PR CI recovery.",
        gates: [{ context: "CI aggregate", appId: 15368, state: "missing" }],
        runs: [
          {
            runId: "100",
            runAttempt: 1,
            event: "workflow_dispatch",
            headSha: source,
            status: "completed",
            conclusion: "success",
            url: "https://github.com/cloudx/example/actions/runs/100",
            checkSuiteId: "101",
            createdAt: "2026-12-02T00:00:00Z",
            eligible: false,
          },
        ],
      },
      pendingContinuation: {
        id: "22222222-2222-4222-8222-222222222222",
        message: "Keep this saved continuation.",
      },
    },
  });
  const section = page.getByRole("region", { name: "PR CI admission" });
  await expect(section).toContainText("CI aggregate");
  await expect(section).toContainText("workflow_dispatch");
  await expect(section).toContainText(
    "Validation-only runs cannot satisfy the required PR gate.",
  );
  const recover = section.getByRole("button", {
    name: "Close and reopen PR for CI",
    exact: true,
  });
  await expect(recover).toBeDisabled();
  await section.getByRole("checkbox").check();
  await recover.click();
  await expect(section).toContainText("Recorded recovery · waiting");
  await expect(recover).toHaveCount(0);
  expect(f.admissions).toEqual([
    {
      input: {
        id: "issue-worker",
        action: "recover",
        headSha: source,
        targetHeadSha: target,
      },
      tabId: "forge-tab",
    },
  ]);
  await section
    .getByRole("button", { name: "Reconcile CI admission", exact: true })
    .click();
  await expect.poll(() => f.admissions.length).toBe(2);
  expect(f.admissions[1].input).toEqual({
    id: "issue-worker",
    action: "reconcile",
    headSha: source,
    targetHeadSha: target,
  });
  expect(f.continuations).toEqual([]);
  expect(f.resumes).toEqual([]);
  await expect(
    page.getByText("Keep this saved continuation.", { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-352",
      `${testInfo.project.name}-ci-admission.png`,
    ),
    fullPage: true,
  });
});

for (const phase of ["waiting", "observed"] as const) {
  test(`${phase} CI recovery preserves its receipt through normal workflow controls`, async ({
    page,
  }, testInfo) => {
    const source = "a".repeat(40);
    const target = "b".repeat(40);
    const repository = {
      provider: "github" as const,
      apiUrl: "https://api.github.com",
      projectPath: "cloudx/example",
    };
    const recovery: NonNullable<ForgeWorker["ciAdmissionRecovery"]> = {
      id: "11111111-1111-4111-8111-111111111111",
      requestedAt: "2026-12-02T00:00:00Z",
      quiescentAt: "2026-12-02T00:00:00Z",
      lease: {
        repository,
        changeNumber: 12,
        headSha: source,
        targetHeadSha: target,
        headBranch: "cloudx/forge/issue-worker",
        baseBranch: "main",
      },
      bindingsDigest: "c".repeat(64),
      reviewsDigest: "d".repeat(64),
      baselineRunIds: [],
      phase,
      close: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" },
      reopen: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" },
      runs:
        phase === "observed"
          ? [
              {
                runId: "200",
                runAttempt: 1,
                event: "pull_request",
                headSha: source,
                targetHeadSha: target,
                pullRequestNumber: 12,
                status: "queued",
                url: "https://github.com/cloudx/example/actions/runs/200",
                checkSuiteId: "201",
                createdAt: "2026-12-02T00:00:01Z",
                eligible: true,
              },
            ]
          : [],
    };
    const f = await workers(page, {
      issueWorker: {
        status: "paused",
        changeNumber: 12,
        headSha: source,
        branch: recovery.lease.headBranch,
        ciAdmissionRecovery: recovery,
        autoReview: {
          enabled: true,
          phase: "merging",
          placement: { windowId: "window-1", paneId: "pane-2" },
        },
        pendingContinuation: {
          id: "22222222-2222-4222-8222-222222222222",
          message: "Keep this saved continuation until explicitly cancelled.",
        },
      },
    });
    const worker = page.getByRole("article", { name: "issue worker #7" });
    const receipt = worker.getByRole("region", { name: "PR CI admission" });
    const autoReview = worker.getByRole("checkbox", {
      name: "Auto review",
      exact: true,
    });
    const cancel = worker.getByRole("button", {
      name: "Cancel saved continuation",
      exact: true,
    });
    await expect(receipt).toContainText(`Recorded recovery · ${phase}`);
    await expect(autoReview).toBeChecked();
    if (phase === "waiting") {
      await expect(autoReview).toBeDisabled();
      await expect(cancel).toBeDisabled();
      await expect(
        receipt.getByRole("button", { name: "Reconcile CI admission" }),
      ).toBeEnabled();
      await expect(worker).toContainText(
        "Reconcile CI admission before changing auto review.",
      );
    } else {
      await expect(autoReview).toBeEnabled();
      await expect(receipt).toContainText("historical evidence");
      await expect(
        receipt.getByRole("button", { name: "Reconcile CI admission" }),
      ).toHaveCount(0);
      await cancel.click();
      await expect(cancel).toHaveCount(0);
      await expect(
        receipt.getByRole("link", { name: "Run #200" }),
      ).toBeVisible();
      await expect(receipt).toContainText("pull_request");
      await worker.getByRole("button", { name: "Resume", exact: true }).click();
      await expect.poll(() => f.resumes.length).toBe(1);
      expect(f.cancellations).toHaveLength(1);
      expect(f.entries[0].cancelledContinuations).toHaveLength(1);
    }
    expect(f.entries[0].ciAdmissionRecovery).toEqual(recovery);
    expect(f.admissions).toEqual([]);
    expect(f.continuations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`${phase}-ci-recovery.png`),
      fullPage: true,
    });
  });
}

test("stopped CI recovery reconciles before one explicit saved-answer delivery", async ({
  page,
}, testInfo) => {
  const source = "a".repeat(40),
    target = "b".repeat(40);
  const repository = {
    provider: "github" as const,
    apiUrl: "https://api.github.com",
    projectPath: "cloudx/example",
  };
  const saved = {
    requestId: "integration-answer",
    submissionId: "accepted-integration",
    scopeKey: "integration-scope",
  };
  let request: HumanRequest = {
    id: saved.requestId,
    revision: 3,
    owner: { kind: "forge", id: "issue-worker", label: "Repair deployment" },
    kind: "approval",
    title: "Approve the integration",
    question: "Proceed with this integration?",
    reason: "The worker needs the integration decision.",
    questions: [],
    scope: {
      key: saved.scopeKey,
      issueNumbers: [7],
      headSha: source,
      attemptId: "original-attempt",
      action: "Continue the published integration at this source commit.",
    },
    status: "answered",
    answer: {
      revision: 1,
      scopeKey: saved.scopeKey,
      submissionId: saved.submissionId,
      answers: {},
      decision: "approve",
      answeredAt: "2026-12-02T00:00:00Z",
      provenance: "cloudx",
    },
    delivery: {
      state: "unavailable",
      reason: "Reconcile CI admission before delivering the saved answer.",
    },
    createdAt: "2026-12-02T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    transitions: [],
  };
  await page.route("**/api/requests", (route) =>
    route.fulfill({ json: { requests: [request] } }),
  );
  const recovery: NonNullable<ForgeWorker["ciAdmissionRecovery"]> = {
    id: "11111111-1111-4111-8111-111111111111",
    requestedAt: "2026-12-02T00:00:00Z",
    quiescentAt: "2026-12-02T00:00:00Z",
    lease: {
      repository,
      changeNumber: 12,
      headSha: source,
      targetHeadSha: target,
      headBranch: "cloudx/forge/issue-worker",
      baseBranch: "main",
    },
    bindingsDigest: "c".repeat(64),
    reviewsDigest: "d".repeat(64),
    baselineRunIds: [],
    phase: "waiting",
    close: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" },
    reopen: { outcome: "confirmed", completedAt: "2026-12-02T00:00:00Z" },
    runs: [],
  };
  const f = await workers(page, {
    issueWorker: {
      status: "paused",
      changeNumber: 12,
      headSha: source,
      branch: recovery.lease.headBranch,
      ciAdmissionRecovery: recovery,
      pendingContinuation: {
        id: "22222222-2222-4222-8222-222222222222",
        message: "Deliver only the saved integration answer.",
        humanRequests: [saved],
      },
      humanContinuation: {
        requestId: saved.requestId,
        submissionId: saved.submissionId,
        originAttemptId: "original-attempt",
        state: "preparing",
        answers: [
          { requestId: saved.requestId, submissionId: saved.submissionId },
        ],
      },
      ciRepair: { phase: "blocked", attempts: 1, attemptedHeads: [source] },
    },
  });
  const original = structuredClone(f.entries[0]);
  const answer = structuredClone(request.answer);
  const actions: string[] = [];
  const deliveries: unknown[] = [];
  await page.route("**/fixture-hooks/forge.worker.stop", async (route) => {
    actions.push("stop");
    expect(route.request().postDataJSON().input).toEqual({
      id: "issue-worker",
    });
    f.entries[0].status = "stopped";
    await route.fulfill({ json: { worker: f.entries[0] } });
  });
  await page.route(
    "**/fixture-hooks/forge.worker.recoverCiAdmission",
    async (route) => {
      actions.push("reconcile");
      const body = route.request().postDataJSON();
      f.admissions.push(body);
      expect(body.input).toEqual({
        id: "issue-worker",
        action: "reconcile",
        headSha: source,
        targetHeadSha: target,
      });
      expect(f.entries[0].status).toBe("stopped");
      f.entries[0].status = "paused";
      f.entries[0].ciAdmissionRecovery = {
        ...recovery,
        phase: "observed",
        runs: f.entries[0].ciAdmission!.runs,
      };
      await route.fulfill({ json: { worker: f.entries[0] } });
    },
  );
  await page.route(
    `**/api/requests/${saved.requestId}/continue`,
    async (route) => {
      const body = route.request().postDataJSON();
      deliveries.push(body);
      expect(body).toEqual({
        revision: request.revision,
        scopeKey: saved.scopeKey,
      });
      expect(f.entries[0]).toMatchObject({
        status: "paused",
        ciAdmissionRecovery: { phase: "observed" },
      });
      request = {
        ...request,
        delivery: { state: "delivered", continuationId: "successor-attempt" },
      };
      f.entries[0].status = "running";
      await route.fulfill({ json: { request } });
    },
  );
  const worker = page.getByRole("article", { name: "issue worker #7" });
  const receipt = worker.getByRole("region", { name: "PR CI admission" });
  await worker.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "stopped",
  );
  const reconcile = receipt.getByRole("button", {
    name: "Reconcile CI admission",
    exact: true,
  });
  await expect(reconcile).toBeEnabled();
  await expect(receipt).toContainText("leaves the loop paused");
  expect(f.entries[0].pendingContinuation).toEqual(
    original.pendingContinuation,
  );
  expect(f.entries[0].humanContinuation).toEqual(original.humanContinuation);
  expect(deliveries).toHaveLength(0);
  await page.screenshot({
    path: testInfo.outputPath("stopped-ci-recovery.png"),
    fullPage: true,
  });
  const admittedRun: ForgeCiAdmissionRun = {
    runId: "200",
    runAttempt: 1,
    event: "pull_request",
    headSha: source,
    targetHeadSha: target,
    pullRequestNumber: 12,
    status: "queued",
    url: "https://github.com/cloudx/example/actions/runs/200",
    checkSuiteId: "201",
    createdAt: "2026-12-02T00:00:01Z",
    eligible: true,
  };
  f.entries[0].ciAdmission = {
    state: "eligible",
    sourceHeadSha: source,
    targetHeadSha: target,
    reason: "PR CI is queued.",
    action: "Wait for current CI.",
    gates: [{ context: "CI", state: "eligible" }],
    runs: [admittedRun],
  };
  await reconcile.click();
  await expect(receipt).toContainText("Recorded recovery · observed");
  await expect(reconcile).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Issue #7/ })).toContainText(
    "paused",
  );
  expect(deliveries).toHaveLength(0);
  expect(f.entries[0].pendingContinuation).toEqual(
    original.pendingContinuation,
  );
  expect(f.entries[0].humanContinuation).toEqual(original.humanContinuation);
  expect(f.entries[0].ciRepair).toEqual(original.ciRepair);
  await page
    .getByRole("button", { name: "View requests", exact: true })
    .click();
  const requests = page.getByRole("region", {
    name: "Human requests",
    exact: true,
  });
  await expect(requests).toContainText("Recorded answer");
  await expect(requests).toContainText("Approve");
  await requests
    .getByRole("button", { name: "Retry continuation", exact: true })
    .click();
  await expect(requests).toContainText("Answer delivered");
  await expect(
    requests.getByRole("button", { name: "Retry continuation", exact: true }),
  ).toHaveCount(0);
  expect(request.answer).toEqual(answer);
  expect(deliveries).toHaveLength(1);
  expect(actions).toEqual(["stop", "reconcile"]);
  expect(f.resumes).toEqual([]);
  expect(f.continuations).toEqual([]);
  expect(f.cancellations).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("ci-recovery-answer-delivered.png"),
    fullPage: true,
  });
});

function partialBatch(title: string, numbers: number[]): Partial<ForgeWorker> {
  const firstCommit = "a".repeat(40);
  const sourceCommit = "b".repeat(40);
  const last = numbers.at(-1)!;
  const results = numbers.map((number) => ({
    number,
    status: number === last ? ("unfinished" as const) : ("completed" as const),
    changes:
      number === last
        ? "The remaining implementation is preserved."
        : "The independent fix is committed.",
    validation:
      number === last
        ? "Full acceptance remains unfinished."
        : "The targeted regression passes.",
    ...(number === last
      ? {
          blocker:
            title === "Improvements"
              ? "The ADR needs explicit architecture approval and implementation."
              : "Oversized direct native image rejection still needs editable-goal-draft preservation.",
          blockerKind:
            title === "Improvements"
              ? ("decision" as const)
              : ("implementation" as const),
        }
      : {}),
    implementation: {
      commits: [number === last ? sourceCommit : firstCommit],
      dependsOn: [],
    },
  }));
  return {
    title,
    status: "failed",
    number: numbers[0],
    attemptId: "partial-attempt",
    headSha: sourceCommit,
    worktreePath: "/fixture/repository/partial",
    branch: "forge/partial",
    error:
      "The batch includes unfinished members. Publication remains blocked.",
    batch: {
      issues: numbers.map((number) => ({
        number,
        title: `Member ${number}`,
        url: `https://github.com/cloudx/example/issues/${number}`,
        state: "open",
      })),
      results,
    },
    completion: {
      attemptId: "partial-attempt",
      deadlineAt: "2026-12-03",
      turn: {
        workerId: "issue-worker",
        attemptId: "partial-attempt",
        threadId: "partial-thread",
        turnId: "partial-turn",
        status: "completed",
      },
      continuationRequired: "The batch includes unfinished members.",
      report: {
        kind: "issue",
        title,
        body: "The completed fixes and remaining work are retained.",
        issueResults: results,
        discussionReplies: [],
        resolvedDiscussionIds: [],
        handoff: {
          headSha: sourceCommit,
          status: "needs_work",
          retainedPaths: ["notes/acceptance.txt"],
          retainedEvidencePaths: ["test-results/partial/reproduction.log"],
          details: "Keep the original checkout and reproduction evidence.",
        },
      },
    },
  };
}

for (const example of [
  { title: "Improvements", numbers: [303, 304] },
  { title: "Many fixes", numbers: [305, 306, 307, 308, 309] },
]) {
  test(`mixed-status ${example.title} batch previews an independent subset and retains deferred ownership`, async ({
    page,
  }, testInfo) => {
    const f = await workers(page, {
      issueWorker: partialBatch(example.title, example.numbers),
    });
    const original = structuredClone(f.entries[0]);
    const selected = example.numbers.slice(0, -1);
    const deferred = example.numbers.slice(-1);
    const selectedCommit = "a".repeat(40);
    const source = "b".repeat(40);
    const preview: ForgeBatchRecoveryPreview = {
      token: "pinned-batch-selection",
      attemptId: "partial-attempt",
      headSha: source,
      baseSha: "c".repeat(40),
      selectedHeadSha: selectedCommit,
      selectedNumbers: selected,
      deferredNumbers: deferred,
      selectedPaths: ["apps/server/src/updater.ts"],
      deferredPaths: ["docs/remaining-work.md"],
      commits: [
        {
          sha: selectedCommit,
          parents: ["c".repeat(40)],
          paths: ["apps/server/src/updater.ts"],
        },
        {
          sha: source,
          parents: [selectedCommit],
          paths: ["docs/remaining-work.md"],
        },
      ],
      results: original.batch!.results!,
      retainedPaths: ["notes/acceptance.txt"],
      retainedEvidencePaths: ["test-results/partial/reproduction.log"],
      blockers: [],
    };
    const previews: unknown[] = [],
      splits: unknown[] = [];
    await page.route(
      "**/fixture-hooks/forge.batch.previewRecovery",
      async (route) => {
        previews.push(route.request().postDataJSON());
        await route.fulfill({ json: { preview } });
      },
    );
    await page.route("**/fixture-hooks/forge.batch.split", async (route) => {
      splits.push(route.request().postDataJSON());
      const ledger = {
        id: "split-1",
        role: "retained" as const,
        peerWorkerId: "subset-worker",
        sourceAttemptId: "partial-attempt",
        sourceHeadSha: source,
        selectedHeadSha: selectedCommit,
        originalIssues: original.batch!.issues,
        originalResults: original.batch!.results!,
      };
      f.entries[0].batch = {
        issues: original.batch!.issues.filter((issue) =>
          deferred.includes(issue.number),
        ),
        results: original.batch!.results!.filter((result) =>
          deferred.includes(result.number),
        ),
        recovery: ledger,
      };
      const subsetWorker: ForgeWorker = {
        ...original,
        id: "subset-worker",
        title: `${example.title}: completed subset`,
        status: "paused",
        attemptId: undefined,
        completion: undefined,
        worktreePath: "/fixture/repository/subset",
        headSha: selectedCommit,
        error: "Independent validation and a fresh handoff are required.",
        batch: {
          issues: original.batch!.issues.filter((issue) =>
            selected.includes(issue.number),
          ),
          results: original.batch!.results!.filter((result) =>
            selected.includes(result.number),
          ),
          recovery: { ...ledger, role: "subset", peerWorkerId: "issue-worker" },
        },
      };
      f.entries.push(subsetWorker);
      await route.fulfill({ json: { worker: f.entries[0], subsetWorker } });
    });
    const card = page.getByRole("article", {
      name: `Batch worker ${example.title}`,
      exact: true,
    });
    const recovery = card.getByRole("region", {
      name: "Batch recovery",
      exact: true,
    });
    await expect(recovery).toContainText(
      original.batch!.results!.at(-1)!.blocker!,
    );
    await expect(recovery).toContainText(
      example.title === "Improvements"
        ? "Waiting for a decision"
        : "Remaining implementation",
    );
    await expect(recovery).toContainText("notes/acceptance.txt");
    await expect(recovery).toContainText(
      "test-results/partial/reproduction.log",
    );
    await page.screenshot({
      path: path.join(
        repoRoot,
        "test-results/issue-310/recovery",
        `${testInfo.project.name}-${example.title.replaceAll(" ", "-")}-members.png`,
      ),
      fullPage: true,
    });
    const checkboxes = recovery.getByRole("checkbox");
    await expect(checkboxes).toHaveCount(selected.length);
    for (const number of selected)
      await recovery
        .getByRole("checkbox", {
          name: `Select issue #${number} for independent validation`,
          exact: true,
        })
        .check();
    const previewButton = recovery.getByRole("button", {
      name: "Preview defer/split",
      exact: true,
    });
    expect((await previewButton.boundingBox())!.height).toBeGreaterThanOrEqual(
      44,
    );
    await previewButton.click();
    const inspection = recovery.getByRole("region", {
      name: "Batch split preview",
      exact: true,
    });
    await expect(inspection).toContainText(
      `Independent subset: ${selected.map((number) => `#${number}`).join(", ")}`,
    );
    await expect(inspection).toContainText(
      `Deferred in original batch: #${deferred[0]}`,
    );
    await expect(inspection).toContainText("paused subset checkout");
    await expect(inspection).toContainText("apps/server/src/updater.ts");
    await expect(inspection).toContainText("docs/remaining-work.md");
    await inspection
      .getByText("Commit and dependency evidence", { exact: true })
      .click();
    await expect(inspection).toContainText(`Deferred issue #${deferred[0]}`);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: path.join(
        repoRoot,
        "test-results/issue-310/recovery",
        `${testInfo.project.name}-${example.title.replaceAll(" ", "-")}-preview.png`,
      ),
      fullPage: true,
    });
    await inspection
      .getByRole("button", { name: "Split completed subset", exact: true })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: path.join(
        repoRoot,
        "test-results/issue-310/recovery",
        `${testInfo.project.name}-${example.title.replaceAll(" ", "-")}-split-controls.png`,
      ),
      fullPage: true,
    });
    await inspection
      .getByRole("button", { name: "Split completed subset", exact: true })
      .click();
    await expect(
      card.getByRole("region", { name: "Batch recovery history", exact: true }),
    ).toContainText("Retained deferred batch");
    await expect(card).toContainText("subset-worker");
    await expect(card).toContainText("Stop preserves issue ownership");
    expect(f.entries[0].batch!.issues.map((issue) => issue.number)).toEqual(
      deferred,
    );
    expect(f.entries[0].batch!.recovery!.originalResults).toEqual(
      original.batch!.results,
    );
    expect(f.entries[2].status).toBe("paused");
    expect(
      f.entries[2].batch!.issues.every((issue) => issue.state === "open"),
    ).toBe(true);
    expect(f.continuations).toEqual([]);
    expect(f.resumes).toEqual([]);
    expect(previews).toEqual([
      { input: { id: "issue-worker", numbers: selected }, tabId: "forge-tab" },
    ]);
    expect(splits).toEqual([
      {
        input: { id: "issue-worker", token: preview.token, numbers: selected },
        tabId: "forge-tab",
      },
    ]);
    await page.reload();
    await page
      .getByRole("button", { name: "Workers (3)", exact: true })
      .click();
    await expect(
      page
        .getByRole("region", { name: "Batch recovery history", exact: true })
        .first(),
    ).toBeVisible();
    await page.screenshot({
      path: path.join(
        repoRoot,
        "test-results/issue-310/recovery",
        `${testInfo.project.name}-${example.title.replaceAll(" ", "-")}-retained.png`,
      ),
      fullPage: true,
    });
  });
}

test("inseparable batch exposes its concrete dependency and targets one separation continuation", async ({
  page,
}, testInfo) => {
  const f = await workers(page, {
    issueWorker: partialBatch("Improvements", [303, 304]),
  });
  const reason =
    "Commit aaaaaaaa also implements deferred issue #304; split the shared implementation before partitioning.";
  const targeted: unknown[] = [];
  await page.route("**/fixture-hooks/forge.batch.previewRecovery", (route) =>
    route.fulfill({
      json: {
        preview: {
          token: "blocked-selection",
          attemptId: "partial-attempt",
          headSha: "b".repeat(40),
          baseSha: "c".repeat(40),
          selectedNumbers: [303],
          deferredNumbers: [304],
          selectedPaths: ["shared.ts"],
          deferredPaths: ["shared.ts"],
          commits: [{ sha: "a".repeat(40), parents: [], paths: ["shared.ts"] }],
          results: f.entries[0].batch!.results,
          retainedPaths: [],
          retainedEvidencePaths: [],
          blockers: [reason],
        },
      },
    }),
  );
  await page.route(
    "**/fixture-hooks/forge.batch.continueRecovery",
    async (route) => {
      targeted.push(route.request().postDataJSON());
      f.entries[0].status = "running";
      await route.fulfill({ json: { worker: f.entries[0] } });
    },
  );
  const recovery = page.getByRole("region", {
    name: "Batch recovery",
    exact: true,
  });
  await recovery
    .getByRole("checkbox", {
      name: "Select issue #303 for independent validation",
      exact: true,
    })
    .check();
  await recovery
    .getByRole("button", { name: "Preview defer/split", exact: true })
    .click();
  await expect(recovery).toContainText(reason);
  await expect(
    recovery.getByRole("button", {
      name: "Split completed subset",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(recovery).toContainText(
    "A split or continuation does not approve a pending decision",
  );
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-310/recovery",
      `${testInfo.project.name}-shared-dependency.png`,
    ),
    fullPage: true,
  });
  await recovery
    .getByRole("button", {
      name: "Continue to separate implementation",
      exact: true,
    })
    .click();
  await expect.poll(() => targeted.length).toBe(1);
  expect(targeted).toEqual([
    {
      input: {
        id: "issue-worker",
        purpose: "separate",
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
  expect(f.continuations).toEqual([]);
});

test("schema correction shows the exact field path and preserves a stale running receipt", async ({
  page,
}, testInfo) => {
  const partial = partialBatch("Schema recovery", [324]);
  partial.completion = {
    ...partial.completion!,
    report: undefined,
    reportError:
      "issueResults[0].blocker: Incomplete batch issues must explain their blocker or remaining work",
    turn: { ...partial.completion!.turn!, status: "running" },
  };
  const f = await workers(page, { issueWorker: partial });
  const targeted: unknown[] = [];
  await page.route(
    "**/fixture-hooks/forge.batch.continueRecovery",
    async (route) => {
      targeted.push(route.request().postDataJSON());
      await route.fulfill({
        status: 409,
        json: {
          error:
            "The owned execution still has an active native turn. Pause and reconcile it before correcting the report.",
        },
      });
    },
  );
  const correction = page.getByRole("region", {
    name: "Report correction",
    exact: true,
  });
  await expect(correction).toContainText("issueResults[0].blocker");
  await expect(correction).toContainText(
    "Incomplete batch issues must explain their blocker or remaining work",
  );
  await correction
    .getByRole("button", { name: "Correct report and continue", exact: true })
    .click();
  await expect(
    page.getByRole("alert").filter({
      hasText: "The owned execution still has an active native turn",
    }),
  ).toBeVisible();
  expect(f.entries[0].completion!.turn!.status).toBe("running");
  expect(targeted).toEqual([
    {
      input: {
        id: "issue-worker",
        purpose: "correct_report",
        windowId: "window-1",
        paneId: "pane-2",
      },
      tabId: "forge-tab",
    },
  ]);
  expect(f.continuations).toEqual([]);
  await page.screenshot({
    path: path.join(
      repoRoot,
      "test-results/issue-310/recovery",
      `${testInfo.project.name}-schema-correction.png`,
    ),
    fullPage: true,
  });
});
