import { expect, test as browserTest, type Page } from "@playwright/test";
import react from "@vitejs/plugin-react";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import {
  parseInstallationUpdateAcceptance,
  parseInstallationUpdateRequest,
  parseInstallationUpdateStatus,
  type InstallationUpdateRequest,
  type InstallationUpdateStatus,
} from "../../packages/shared/src/installationUpdate.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const fixturePath = "/tests/browser/fixtures/installation-update.html";
const viteSocketPath = "/__installation-update_vite";
const operationKey = "cloudx.update.operation";
const reloadedOperationKey = "cloudx.update.reloadedOperation";
const manifestDigest = `sha256:${"a".repeat(64)}`;
const nextDigest = `sha256:${"b".repeat(64)}`;
const attention =
  "Modeled activation attention: no web-role activation acknowledgement was observed. The selected generation is not confirmed active.";
const declaredInstallation: InstallationUpdateStatus = {
  protocolVersion: 2,
  available: true,
  active: {
    generation: 7,
    operationId: "modeled-original-operation",
    release: "modeled-cloudx-7",
    manifestDigest,
    components: [
      {
        id: "cloudx-web",
        version: "0.1.3",
        digest: manifestDigest,
        installedBytes: 4096,
      },
      {
        id: "node",
        version: "22.23.1",
        digest: nextDigest,
        installedBytes: 1.5 * 1024 ** 2,
      },
      {
        id: "codex-cli",
        version: "0.172.0",
        digest: nextDigest,
        installedBytes: 2 * 1024 ** 3,
      },
      {
        id: "settings-schema",
        version: "2",
        digest: manifestDigest,
        installedBytes: 0,
      },
    ],
    capabilities: {
      models: ["modeled-supported-model"],
      settings: ["reasoning-effort"],
    },
  },
  pendingOperationId: null,
  operations: [],
};

let server: ViteDevServer | undefined;
let httpServer: Server | undefined;
let cacheDirectory: string | undefined;
let origin: string;

class ModeledInstallationUpdate {
  status = parseInstallationUpdateStatus(declaredInstallation);
  readonly commands: InstallationUpdateRequest[] = [];
  readonly unexpectedRequests: string[] = [];
  readonly pageErrors: string[] = [];
  reads = 0;
  navigations = 0;
  loseAcceptance = false;

  constructor(readonly page: Page) {}

  get panel() {
    return this.page.getByRole("region", { name: "CloudX updates" });
  }

  get startButton() {
    return this.panel.getByRole("button", {
      name: "Update CloudX",
      exact: true,
    });
  }

  get checkButton() {
    return this.panel.getByRole("button", {
      name: "Check update status",
      exact: true,
    });
  }

  async mount() {
    this.page.on("pageerror", (error) => this.pageErrors.push(error.message));
    this.page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        request.isNavigationRequest() &&
        request.frame() === this.page.mainFrame()
      )
        this.navigations++;
      if (
        url.origin !== origin ||
        (url.pathname.startsWith("/api/") &&
          url.pathname !== "/api/system/update")
      ) {
        this.unexpectedRequests.push(`${request.method()} ${request.url()}`);
      }
    });
    this.page.on("websocket", (socket) => {
      const url = new URL(socket.url());
      if (
        url.origin !== origin.replace("http:", "ws:") ||
        url.pathname !== viteSocketPath
      )
        this.unexpectedRequests.push(`WebSocket ${socket.url()}`);
    });
    await this.page.route(`${origin}/api/system/update`, async (route) => {
      if (route.request().method() === "GET") {
        this.reads++;
        await route.fulfill({
          json: parseInstallationUpdateStatus(this.status),
        });
      } else if (route.request().method() === "POST") {
        const command = parseInstallationUpdateRequest(
          route.request().postDataJSON(),
        );
        this.commands.push(command);
        if (this.loseAcceptance) {
          await route.abort("connectionreset");
          return;
        }
        this.observe("preparing");
        await route.fulfill({
          status: 202,
          json: parseInstallationUpdateAcceptance({
            protocolVersion: 2,
            operationId: command.operationId,
            stage: "preparing",
          }),
        });
      } else {
        this.unexpectedRequests.push(
          `${route.request().method()} /api/system/update`,
        );
        await route.abort("blockedbyclient");
      }
    });
    await this.page.clock.install({ time: new Date("2026-12-09T12:00:00Z") });
    await this.page.clock.pauseAt(new Date("2026-12-09T12:00:01Z"));
    await this.page.goto(`${origin}${fixturePath}`);
    await expect(this.startButton).toBeEnabled();
  }

  observe(
    stage: InstallationUpdateStatus["operations"][number]["stage"],
    selected = false,
  ) {
    const operationId = this.commands[0].operationId;
    this.status = parseInstallationUpdateStatus({
      ...declaredInstallation,
      active: selected
        ? {
            ...declaredInstallation.active!,
            generation: 8,
            operationId,
            release: "modeled-cloudx-8",
            manifestDigest: nextDigest,
          }
        : declaredInstallation.active,
      pendingOperationId:
        stage === "active" || stage === "failed" ? null : operationId,
      operations: [
        {
          id: operationId,
          stage,
          release: "modeled-cloudx-8",
          manifestDigest: nextDigest,
          diagnostic: stage === "committed" ? attention : null,
        },
      ],
    });
  }

  async poll() {
    const previousReads = this.reads;
    await this.page.clock.fastForward(2_000);
    await expect.poll(() => this.reads).toBeGreaterThan(previousReads);
    await expect(this.checkButton).toBeEnabled();
  }

  async storedOperation() {
    return this.page.evaluate(
      (key) => JSON.parse(sessionStorage.getItem(key)!),
      operationKey,
    );
  }
}

const test = browserTest.extend<{ installation: ModeledInstallationUpdate }>({
  installation: async ({ page }, use) => {
    const installation = new ModeledInstallationUpdate(page);
    await use(installation);
    expect(installation.unexpectedRequests).toEqual([]);
    expect(installation.pageErrors).toEqual([]);
  },
});

test.beforeAll(async () => {
  cacheDirectory = await mkdtemp(
    path.join(os.tmpdir(), "cloudx-installation-update-vite-"),
  );
  httpServer = createHttpServer();
  server = await createServer({
    configFile: false,
    root: repoRoot,
    cacheDir: cacheDirectory,
    plugins: [react()],
    resolve: {
      alias: {
        "@cloudx/shared": path.join(repoRoot, "packages/shared/src/index.ts"),
      },
    },
    server: {
      middlewareMode: { server: httpServer },
      hmr: false,
      ws: { server: httpServer, path: viteSocketPath },
      watch: null,
    },
    optimizeDeps: { entries: [fixturePath.slice(1)] },
  });
  httpServer.on("request", server.middlewares);
  await new Promise<void>((resolve, reject) => {
    httpServer!.once("error", reject);
    httpServer!.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("Missing installation update fixture port.");
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  try {
    await server?.close();
  } finally {
    try {
      if (httpServer?.listening) {
        await new Promise<void>((resolve, reject) => {
          httpServer!.close((error) => (error ? reject(error) : resolve()));
          httpServer!.closeAllConnections();
        });
      }
    } finally {
      if (cacheDirectory)
        await rm(cacheDirectory, { recursive: true, force: true });
    }
  }
});

async function expectReadableLayout(page: Page) {
  expect(
    await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(
        ".cloudx-update-settings",
      )!;
      const elements = [
        document.documentElement,
        document.body,
        document.getElementById("root")!,
        panel,
        ...panel.querySelectorAll<HTMLElement>("p, li, label, button"),
      ];
      return elements
        .filter((element) => element.scrollWidth > element.clientWidth + 1)
        .map((element) => element.tagName + "." + element.className);
    }),
  ).toEqual([]);
  const panel = page.getByRole("region", { name: "CloudX updates" });
  await expect(panel).toHaveCSS("display", "grid");
  for (const button of await panel.getByRole("button").all()) {
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport();
  }
}

test("shows declared component bytes and supported capabilities without runtime or cleanup claims", async ({
  installation,
  page,
}) => {
  await installation.mount();
  await expect(installation.panel).toContainText(
    "Selected release: modeled-cloudx-7 · Generation: 7",
  );
  const components = installation.panel.getByRole("listitem");
  await expect(components).toHaveCount(4);
  for (const text of [
    "cloudx-web: 0.1.3 · Declared installed size: 4.00 KiB",
    "node: 22.23.1 · Declared installed size: 1.50 MiB",
    "codex-cli: 0.172.0 · Declared installed size: 2.00 GiB",
    "settings-schema: 2 · Declared installed size: 0 B",
  ])
    await expect(components.filter({ hasText: text })).toHaveCount(1);
  await expect(installation.panel).toContainText(
    "These are declared installed sizes, not measured peak update usage.",
  );
  await expect(installation.panel).toContainText(
    "These declarations describe the selected release, not the versions of all running processes.",
  );
  await expect(installation.panel).toContainText(
    "Models: modeled-supported-model",
  );
  await expect(installation.panel).toContainText("Settings: reasoning-effort");
  await expect(installation.panel).toContainText(
    "Release support is not account-specific model access.",
  );
  await expect(installation.panel.getByRole("button")).toHaveText([
    "Update CloudX",
    "Check update status",
  ]);
  await expect(installation.panel).not.toContainText(
    /backup|trash|delete|all native.*running/i,
  );
  await expectReadableLayout(page);
  await installation.poll();
  expect(installation.commands).toEqual([]);
  expect(installation.navigations).toBe(1);
});

test("keeps one command and operation ID through unknown acceptance, GET polling, checking and remount", async ({
  installation,
  page,
}) => {
  installation.loseAcceptance = true;
  await installation.mount();
  await installation.panel
    .getByRole("textbox", { name: "Update channel" })
    .fill("stable");
  await installation.startButton.click();
  await expect(installation.panel.getByRole("alert")).toContainText(
    "Update outcome is unknown for operation",
  );
  expect(installation.commands).toEqual([
    {
      operationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      expectedGeneration: 7,
      selection: { channel: "stable" },
    },
  ]);
  const command = installation.commands[0];
  expect(await installation.storedOperation()).toEqual({
    request: command,
    accepted: false,
  });
  await expect(installation.startButton).toBeDisabled();
  await expect(
    installation.panel.getByRole("textbox", { name: "Update channel" }),
  ).toBeDisabled();
  await installation.poll();
  await installation.poll();
  await installation.checkButton.click();
  await expect(installation.panel.getByRole("alert")).toContainText(
    command.operationId,
  );
  expect(installation.navigations).toBe(1);
  await page.reload();
  await expect(installation.panel.getByRole("alert")).toContainText(
    command.operationId,
  );
  await expect(installation.startButton).toBeDisabled();
  await installation.poll();
  expect(await installation.storedOperation()).toEqual({
    request: command,
    accepted: false,
  });
  expect(installation.commands).toEqual([command]);
  expect(installation.navigations).toBe(2);
});

test("keeps a matching selected but committed operation visible as attention without reload", async ({
  installation,
  page,
}, testInfo) => {
  await installation.mount();
  await installation.startButton.click();
  await expect
    .poll(async () => (await installation.storedOperation())?.accepted)
    .toBe(true);
  installation.observe("committed", true);
  await installation.poll();
  await expect(installation.panel).toContainText(
    "Selected release: modeled-cloudx-8 · Generation: 8",
  );
  await expect(installation.panel.getByRole("alert")).toHaveText(attention);
  await expect(installation.panel).toContainText(
    "Activation needs attention. The selected release is not confirmed active.",
  );
  await expect(installation.startButton).toBeDisabled();
  await expect(installation.panel).not.toContainText(/backup|trash|delete/i);
  await installation.poll();
  await installation.poll();
  expect(installation.commands).toHaveLength(1);
  expect(installation.status.active?.operationId).toBe(
    installation.commands[0].operationId,
  );
  expect(installation.navigations).toBe(1);
  expect(
    await page.evaluate(
      (key) => sessionStorage.getItem(key),
      reloadedOperationKey,
    ),
  ).toBeNull();
  await expectReadableLayout(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  const screenshot = testInfo.outputPath(
    "installation-update-committed-attention.png",
  );
  await page.screenshot({ path: screenshot, fullPage: true });
  await testInfo.attach("Modeled committed activation attention", {
    path: screenshot,
    contentType: "image/png",
  });
});

test("reloads once only after both the selected ID and observed active operation match", async ({
  installation,
  page,
}) => {
  await installation.mount();
  await installation.startButton.click();
  await expect
    .poll(async () => (await installation.storedOperation())?.accepted)
    .toBe(true);
  const command = installation.commands[0];
  installation.observe("active");
  await installation.poll();
  expect(installation.navigations).toBe(1);
  installation.observe("active", true);
  installation.status.operations = [];
  await installation.poll();
  expect(installation.navigations).toBe(1);
  installation.observe("active", true);
  await installation.poll();
  await expect.poll(() => installation.navigations).toBe(2);
  await expect(installation.panel).toContainText(
    "Selected release: modeled-cloudx-8 · Generation: 8",
  );
  expect(
    await page.evaluate(
      (key) => sessionStorage.getItem(key),
      reloadedOperationKey,
    ),
  ).toBe(command.operationId);
  await installation.poll();
  await installation.poll();
  await installation.checkButton.click();
  await expect(installation.checkButton).toBeEnabled();
  expect(installation.commands).toEqual([command]);
  expect(installation.navigations).toBe(2);
});
