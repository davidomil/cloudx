import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { createServer as createHttpServer, type Server } from "node:http";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { TerminalOutputFixture } from "./fixtures/terminal-output.js";
import type {
  CodexNativeWork,
  WorkspaceTab,
} from "../../packages/shared/src/index.js";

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
    optimizeDeps: { entries: ["tests/browser/fixtures/native-work.html"] },
  });
  httpServer.on("request", server.middlewares);
  await new Promise<void>((resolve) =>
    httpServer.listen(0, "127.0.0.1", resolve),
  );
  const address = httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture port");
  baseUrl = `http://127.0.0.1:${address.port}/tests/browser/fixtures/native-work.html`;
});

test.afterAll(async () => {
  await server?.close();
  await new Promise<void>((resolve, reject) =>
    httpServer.close((error) => (error ? reject(error) : resolve())),
  );
});

async function openFixture(page: Page, healthy = false) {
  const sockets: Record<string, WebSocketRoute[]> = {
    affected: [],
    sibling: [],
  };
  const input: Record<string, string[]> = { affected: [], sibling: [] };
  await page.route("**/api/tabs/*/command-details", (route) => {
    const tabId = route.request().url().split("/").at(-2)!;
    return route.fulfill({
      json: {
        version: 1,
        tabId,
        executionId: "",
        status: "unavailable",
        commands: [],
        reason: "Native protocol fixture.",
      },
    });
  });
  await page.routeWebSocket("**/ws/terminal/*", (socket) => {
    const tabId = socket.url().split("/").at(-1)!;
    sockets[tabId].push(socket);
    const output = TerminalOutputFixture.attach(socket);
    output.data(`Codex ${tabId} prompt > `);
    socket.onMessage((message) => {
      const event = JSON.parse(String(message));
      if (event.type === "input") {
        input[tabId].push(event.data);
        output.data(event.data);
      }
    });
  });
  await page.goto(`${baseUrl}${healthy ? "?healthy" : ""}`);
  if (healthy) await expect(page.locator(".codex-native-work")).toHaveCount(0);
  else
    await expect(
      page.getByRole("heading", { name: "Native turn failed · Goal blocked" }),
    ).toBeVisible();
  return { sockets, input };
}

function restoredTab(): WorkspaceTab {
  const updatedAt = "2026-10-12T21:00:00Z";
  return {
    id: "affected",
    pluginId: "codex-terminal",
    title: "Affected Codex",
    cwd: "/workspace/affected",
    status: "running",
    createdAt: updatedAt,
    updatedAt,
    indicator: { color: "green", label: "Running", updatedAt },
    nativeWork: {
      version: 1,
      tabId: "affected",
      executionId: "restarted-execution",
      threadId: "exact-conversation",
      updatedAt,
      turnStatus: "failed",
      goalStatus: "blocked",
      recoveryStatus: "awaiting_goal_resume",
    },
  };
}

async function observe(page: Page, work: Partial<CodexNativeWork>) {
  await page.evaluate(
    (work) =>
      (
        window as unknown as {
          observeNativeWork(work: Partial<CodexNativeWork>): void;
        }
      ).observeNativeWork(work),
    work,
  );
}

test("distinguishes provider access stops from transport restart and retains the original incident until native completion", async ({
  page,
}, testInfo) => {
  const incident = {
    kind: "terminal" as const,
    classification: "policy" as const,
    code: "cyberPolicy",
    message:
      "The provider stopped this native turn for a cybersecurity safety or access check.",
    requestId: "req_policy",
    observedAt: "2026-12-05T04:00:00Z",
    model: "gpt-6.1-sol",
    executionId: "affected-execution",
    threadId: "exact-conversation",
    turnId: "policy-turn",
  };
  const requests: unknown[] = [];
  await page.route("**/api/tabs/*/recover", (route) => {
    requests.push(route.request().postDataJSON());
    const restored = restoredTab();
    return route.fulfill({
      json: {
        ...restored,
        nativeWork: { ...restored.nativeWork!, lastError: incident },
      },
    });
  });
  const { input } = await openFixture(page);
  await observe(page, { turnId: "policy-turn", lastError: incident });
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await expect(panel.getByRole("heading")).toHaveText(
    "Provider safety or access stop · Goal blocked",
  );
  await expect(panel).toContainText(
    "A client restart does not remove a provider restriction",
  );
  await expect(panel).toContainText("req_policy");
  await expect(panel).toContainText("2026-12-05T04:00:00Z");
  await expect(panel).toContainText("gpt-6.1-sol");
  await expect(
    panel.getByRole("link", {
      name: "Report a possible false positive through OpenAI Support",
    }),
  ).toHaveAttribute("href", /help\.openai\.com\/en\/articles\/20001326/);
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toHaveCount(0);
  expect(requests).toHaveLength(0);
  expect(input.affected).toHaveLength(0);
  await page.screenshot({
    path: testInfo.outputPath("provider-access-stop.png"),
  });
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await expect(panel).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await panel
    .getByRole("button", { name: "Prepare same-conversation resume" })
    .click();
  await expect(panel).toContainText("Waiting for explicit goal resume");
  await expect(panel).toContainText("affected-execution");
  await expect(panel).toContainText("policy-turn");
  await expect(panel).not.toContainText("Recovery succeeded");
  await observe(page, {
    turnId: "cancelled-resume",
    turnStatus: "interrupted",
    recoveryStatus: "failed",
  });
  await expect(panel).not.toContainText("Recovery succeeded");
  await expect(panel).toContainText("req_policy");
  await observe(page, {
    turnId: "manual-resume",
    turnStatus: "running",
    goalStatus: "active",
    recoveryStatus: "running",
  });
  await expect(panel).not.toContainText("Recovery succeeded");
  await observe(page, {
    turnStatus: "completed",
    recoveryStatus: "succeeded",
    incidentResolvedByTurnId: "manual-resume",
  });
  await expect(panel).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText(
    "Recovery succeeded: a subsequent native turn completed",
  );
  await panel.getByText("Resolved provider incident diagnostics").click();
  await expect(panel).toContainText("policy-turn");
  expect(requests).toEqual([
    {
      action: "restart-native",
      executionId: "affected-execution",
      sessionId: "exact-conversation",
    },
  ]);
  expect(input.affected).toHaveLength(0);
});

test("keeps failure diagnostics and input live, binds restart through tab switching, and waits for native completion", async ({
  page,
}, testInfo) => {
  const requests: Array<{ path: string; body: unknown }> = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/tabs/*/recover", async (route) => {
    requests.push({
      path: new URL(route.request().url()).pathname,
      body: route.request().postDataJSON(),
    });
    await released;
    await route.fulfill({ json: restoredTab() });
  });
  const { sockets, input } = await openFixture(page);
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await expect(panel).toContainText("request-after-http-200");
  await expect(panel).toContainText("HTTP status: 200");
  await expect(panel).toContainText("Native turn: Failed");
  await expect(panel).toContainText("Terminal process: Running");
  await expect(panel).toContainText("does not establish native completion");
  const terminal = page.locator('[data-tab="affected"] .terminal-panel');
  await expect(terminal).toBeVisible();
  const bounds = await terminal.boundingBox();
  expect(bounds!.height).toBeGreaterThan(120);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(
    page.viewportSize()!.height + 1,
  );
  await terminal.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("inspect blocked goal");
  await expect.poll(() => input.affected.join("")).toBe("inspect blocked goal");
  await expect(terminal.locator(".xterm-rows")).toContainText(
    "inspect blocked goal",
  );
  const evidenceDirectory = path.join(repoRoot, "test-results/issue209");
  await mkdir(evidenceDirectory, { recursive: true });
  const screenshot = path.join(
    evidenceDirectory,
    testInfo.project.name.startsWith("desktop")
      ? "native-recovery.png"
      : "native-recovery-mobile.png",
  );
  await page.screenshot({ path: screenshot });
  await testInfo.attach("native-work-failure", {
    path: screenshot,
    contentType: "image/png",
  });

  await sockets.affected[0].close({ code: 1001 });
  await expect.poll(() => sockets.affected.length).toBe(2);
  await expect(panel).toContainText("request-after-http-200");
  await panel
    .getByRole("button", { name: "Restart this Codex client" })
    .click();
  await expect.poll(() => requests.length).toBe(1);
  await page
    .getByRole("button", { name: "Working Codex", exact: true })
    .click();
  await page.locator('[data-tab="sibling"] .xterm-helper-textarea').focus();
  await page.keyboard.type("parallel turn remains live");
  await expect
    .poll(() => input.sibling.join(""))
    .toBe("parallel turn remains live");
  release();
  await expect.poll(() => sockets.affected.length).toBe(3);
  expect(sockets.sibling).toHaveLength(1);
  expect(requests).toEqual([
    {
      path: "/api/tabs/affected/recover",
      body: {
        action: "restart-native",
        executionId: "affected-execution",
        sessionId: "exact-conversation",
      },
    },
  ]);
  await page
    .getByRole("button", { name: "Affected Codex", exact: true })
    .click();
  await expect(panel).toContainText("Waiting for explicit goal resume");
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toHaveCount(0);
  await expect(panel).not.toContainText("Recovery succeeded");
  await terminal.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("/goal resume");
  await page.keyboard.press("Enter");
  await expect.poll(() => input.affected.join("")).toContain("/goal resume\r");
  await observe(page, {
    turnStatus: "running",
    goalStatus: "active",
    recoveryStatus: "running",
  });
  await expect(panel).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await expect(panel).toContainText("Waiting for native completion");
  await expect(panel).not.toContainText("Recovery succeeded");
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await observe(page, { turnStatus: "completed", recoveryStatus: "succeeded" });
  await expect(panel).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await expect(panel).toContainText(
    "Recovery succeeded: a subsequent native turn completed",
  );
  expect(requests).toHaveLength(1);
});

test("leaves repeated native failure blocked with diagnostics and a deliberate recovery choice", async ({
  page,
}) => {
  const requests: unknown[] = [];
  await page.route("**/api/tabs/*/recover", (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: restoredTab() });
  });
  const { input } = await openFixture(page);
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await panel
    .getByRole("button", { name: "Restart this Codex client" })
    .click();
  await expect(panel).toContainText("Waiting for explicit goal resume");
  await observe(page, {
    turnStatus: "running",
    goalStatus: "active",
    recoveryStatus: "running",
  });
  await observe(page, {
    turnStatus: "failed",
    goalStatus: "blocked",
    recoveryStatus: "failed",
    lastError: {
      kind: "terminal",
      message: "The provider failed again.",
      code: "repeated_failure",
      requestId: "second-request",
    },
  });
  await expect(panel).toContainText("Recovery failed");
  await expect(panel).toContainText("Goal blocked");
  await expect(panel).toContainText("second-request");
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toBeEnabled();
  await expect(panel).not.toContainText("Recovery succeeded");
  await page.locator('[data-tab="affected"] .xterm-helper-textarea').focus();
  await page.keyboard.type("inspect repeated failure");
  await expect
    .poll(() => input.affected.join(""))
    .toBe("inspect repeated failure");
  expect(requests).toHaveLength(1);
});

test("removes the whole dismissed block across refresh, reconnect and tabs; distinct failures surface again", async ({
  page,
}) => {
  const { sockets, input } = await openFixture(page);
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await observe(page, { turnStatus: "running" });
  await expect(panel.getByRole("heading")).toHaveText(
    "Native turn running · Goal blocked",
  );
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toBeDisabled();
  const terminal = page.locator('[data-tab="affected"] .terminal-panel');
  const visibleHeight = (await terminal.boundingBox())!.height;
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await expect(panel).toHaveCount(0);
  expect((await terminal.boundingBox())!.height).toBeGreaterThan(visibleHeight);
  await observe(page, { updatedAt: "2026-10-15T23:00:00Z" });
  await sockets.affected[0].close({ code: 1001 });
  await expect.poll(() => sockets.affected.length).toBe(2);
  await expect(panel).toHaveCount(0);
  await page
    .getByRole("button", { name: "Working Codex", exact: true })
    .click();
  await expect(page.locator(".codex-native-work")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Affected Codex", exact: true })
    .click();
  await expect(panel).toHaveCount(0);
  await terminal.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("continue ordinary work");
  await expect
    .poll(() => input.affected.join(""))
    .toBe("continue ordinary work");
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await expect(panel).toContainText("request-after-http-200");
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await observe(page, { turnStatus: "failed" });
  await expect(panel).toBeVisible();
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await page.reload();
  await expect(panel).toHaveCount(0);
  await observe(page, {
    turnId: "new-failed-turn",
    lastError: {
      kind: "terminal",
      message: "A new failure after dismissal.",
      requestId: "new-failure",
      incidentId: "new-incident",
    },
  });
  await expect(panel).toContainText("A new failure after dismissal");
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toBeEnabled();
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await observe(page, {
    executionId: "healthy-execution",
    threadId: "healthy-conversation",
    turnStatus: "running",
    goalStatus: "active",
    lastError: undefined,
  });
  await expect(panel).toHaveCount(0);
});

test("reopens rejected recovery after dismissal and distinguishes identical rejected-start incidents", async ({
  page,
}) => {
  const requests: unknown[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/tabs/*/recover", async (route) => {
    requests.push(route.request().postDataJSON());
    await released;
    await route.fulfill({
      status: 409,
      json: { message: "The exact conversation binding became stale." },
    });
  });
  const { input } = await openFixture(page);
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await panel
    .getByRole("button", { name: "Restart this Codex client" })
    .click();
  await expect.poll(() => requests.length).toBe(1);
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await expect(panel).toHaveCount(0);
  release();
  await expect(panel.getByRole("alert")).toHaveText(
    "The exact conversation binding became stale.",
  );
  await page.locator('[data-tab="affected"] .xterm-helper-textarea').focus();
  await page.keyboard.type("inspect rejected recovery");
  await expect
    .poll(() => input.affected.join(""))
    .toBe("inspect rejected recovery");
  const sameError = {
    kind: "terminal" as const,
    code: "badRequest",
    message: "The provider rejected the request.",
  };
  await observe(page, {
    lastError: { ...sameError, incidentId: "first-rejected-start" },
  });
  await expect(panel).toContainText(sameError.message);
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await observe(page, { updatedAt: "2026-10-16T00:20:00Z" });
  await expect(panel).toHaveCount(0);
  await observe(page, {
    lastError: { ...sameError, incidentId: "second-rejected-start" },
  });
  await expect(panel).toContainText(sameError.message);
  expect(requests).toHaveLength(1);
});

test("clears resolved automatic presentation while retaining inspectable diagnostics and new-failure attention", async ({
  page,
}, testInfo) => {
  const { sockets, input } = await openFixture(page);
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await observe(page, {
    recoveryStatus: "failed",
    goalStatus: "active",
    turnId: "failed-recovery",
  });
  await expect(panel).toContainText("Recovery failed:");
  await observe(page, { turnId: "later-turn", turnStatus: "running" });
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toBeDisabled();
  await observe(page, {
    turnStatus: "completed",
    incidentResolvedByTurnId: "later-turn",
  });
  await expect(panel).toHaveCount(0);
  await sockets.affected[0].close({ code: 1001 });
  await expect.poll(() => sockets.affected.length).toBe(2);
  await expect(panel).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("resolved-native-incident.png"),
  });
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  await expect(panel).toContainText("Previous recovery attempt failed.");
  await panel
    .getByText("Resolved provider incident diagnostics", { exact: true })
    .click();
  await expect(
    panel.getByText("request-after-http-200", { exact: false }),
  ).toBeVisible();
  await page.locator('[data-tab="affected"] .xterm-helper-textarea').focus();
  await page.keyboard.type("continue after successful turn");
  await expect
    .poll(() => input.affected.join(""))
    .toBe("continue after successful turn");
  await observe(page, {
    turnId: "another-success",
    turnStatus: "completed",
    incidentResolvedByTurnId: "another-success",
  });
  await expect(panel).toBeVisible();
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await expect(panel).toHaveCount(0);
  await observe(page, {
    turnId: "new-failure",
    turnStatus: "failed",
    incidentResolvedByTurnId: undefined,
  });
  await expect(panel.getByRole("heading")).toHaveText("Native turn failed");
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toBeEnabled();
});

test("healthy fresh and restored tabs have no native header; button and keyboard or touch menu inspect only their exact tab", async ({
  page,
}, testInfo) => {
  const requests: unknown[] = [];
  await page.route("**/api/tabs/*/recover", (route) => {
    requests.push(route.request().postDataJSON());
    return route.abort();
  });
  const { input } = await openFixture(page, true);
  const terminal = page.locator('[data-tab="affected"] .terminal-panel');
  await expect(terminal).toBeVisible();
  await expect(
    page.locator(".codex-native-heading, .codex-native-status"),
  ).toHaveCount(0);
  expect((await terminal.boundingBox())!.height).toBeGreaterThan(500);
  await page.reload();
  await expect(page.locator(".codex-native-work")).toHaveCount(0);
  await observe(page, {
    updatedAt: "2026-10-16T00:30:00Z",
    goalStatus: "complete",
  });
  await expect(page.locator(".codex-native-work")).toHaveCount(0);
  await page
    .getByRole("button", {
      name: "Open native work details for Affected Codex",
    })
    .click();
  const affected = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await expect(affected).toContainText("Native turn: Completed");
  await page
    .getByRole("button", { name: "Working Codex", exact: true })
    .click();
  await expect(
    page.locator('[data-tab="sibling"] .xterm-helper-textarea'),
  ).toBeFocused();
  await expect(
    page.getByRole("region", { name: "Native work for Working Codex" }),
  ).toHaveCount(0);
  const affectedTab = page.getByRole("button", {
    name: "Affected Codex",
    exact: true,
  });
  if (testInfo.project.name.startsWith("mobile")) {
    await affectedTab.dispatchEvent("pointerdown", {
      pointerType: "touch",
      clientX: 50,
      clientY: 20,
    });
    await expect(
      page.getByRole("menuitem", { name: "Open native work details" }),
    ).toBeVisible();
    await affectedTab.dispatchEvent("pointerup", { pointerType: "touch" });
  } else {
    await affectedTab.focus();
    await expect(affectedTab).toBeFocused();
    await page.keyboard.press("Shift+F10");
  }
  await page
    .getByRole("menuitem", { name: "Open native work details" })
    .click();
  await expect(affected).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Native work for Working Codex" }),
  ).toHaveCount(0);
  await affected
    .getByRole("button", { name: "Close native work details" })
    .click();
  await expect(page.locator(".codex-native-work")).toHaveCount(0);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type("healthy terminal remains usable");
  await expect
    .poll(() => input.affected.join(""))
    .toBe("healthy terminal remains usable");
  await page.screenshot({
    path: testInfo.outputPath("healthy-terminal-no-native-header.png"),
  });
  if (!testInfo.project.name.startsWith("mobile")) {
    await page
      .getByRole("button", { name: "Working Codex", exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Open native work details" })
      .click();
    await expect(
      page.getByRole("region", { name: "Native work for Working Codex" }),
    ).toBeVisible();
    await expect(affected).toHaveCount(0);
  }

  expect(requests).toHaveLength(0);
});

test("attachment size errors keep the same terminal available for native draft recall", async ({
  page,
}, testInfo) => {
  const restarts: unknown[] = [];
  await page.route("**/api/tabs/*/recover", (route) => {
    restarts.push(route.request().postDataJSON());
    return route.abort();
  });
  const { input } = await openFixture(page, true);
  await observe(page, {
    turnId: undefined,
    turnStatus: undefined,
    goalStatus: undefined,
    attachmentRejection: {
      id: "attachment-1",
      encodedBytes: 33_554_433,
      maxEncodedBytes: 33_554_432,
    },
  });
  const panel = page.getByRole("region", {
    name: "Native work for Affected Codex",
  });
  await expect(
    panel
      .getByRole("alert")
      .filter({ hasText: "Attachment upload is too large" }),
  ).toBeVisible();
  await expect(panel).toContainText(
    "Press Up in the terminal to recall the editable goal draft",
  );
  await expect(panel).toContainText("resize or remove the image");
  await expect(panel).toContainText("Terminal process: Running");
  await expect(
    panel.getByRole("button", { name: "Restart this Codex client" }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("attachment-size-error.png"),
  });
  await panel
    .getByRole("button", { name: "Close native work details" })
    .click();
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => input.affected.join("")).toContain("\u001b[A");
  await observe(page, {
    attachmentRejection: undefined,
    turnStatus: "running",
    turnId: "accepted-goal",
    goalStatus: "active",
  });
  await expect(panel).toHaveCount(0);
  expect(restarts).toEqual([]);
});
