import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { buildServer, buildServices } from "../server.js";
import {
  connectionKey,
  ForgeConnectionStore,
} from "./connections/ForgeConnectionStore.js";
import type { ForgeRepository, ForgeWorker } from "@cloudx/shared";
import { ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { ForgeRuntime } from "./ForgeRuntime.js";

describe("Forge in the composed CloudX server", () => {
  it("returns actionable HTTP conflicts for a busy review and a changed draft", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-review-conflict-http-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const worker: ForgeWorker = {
      id: "33333333-3333-4333-8333-333333333333", kind: "review", number: 7, changeNumber: 7, title: "Review fix", status: "completed",
      repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" },
      repositoryPath: root, baseBranch: "main", templateId: "review", autoPost: false,
      draft: { id: "11111111-1111-4111-8111-111111111111", startedAt: "2026-09-15T12:00:00.000Z", headSha: "a".repeat(40), event: "request_changes", body: "Fix null input", comments: [], status: "draft" },
      startedAt: "2026-09-15T12:00:00.000Z", updatedAt: "2026-09-15T12:00:00.000Z",
    };
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const store = new ForgeWorkflowStore(services.pluginData!);
    await store.write([worker]);
    const app = await buildServer(config, services);
    const workflow = services.forge!;
    await workflow.dashboard();
    const admission = workflow as unknown as {
      workers: ForgeWorker[];
      exclusive<T>(operation: () => Promise<T>): Promise<T>;
      waitForWorkerIO<T>(worker: ForgeWorker, phase: string, operation: () => Promise<T>): Promise<T>;
    };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const background = admission.exclusive(() => admission.waitForWorkerIO(admission.workers[0]!, "Collecting CI failure diagnostics", async () => { entered(); await held; }));
    try {
      await started;
      const request = { method: "POST" as const, url: "/api/hooks/forge.review.submit", headers: { host: "127.0.0.1:3001" },
        payload: { input: { id: worker.id, draftId: worker.draft!.id } } };
      const busy = await app.inject(request);
      expect(busy.statusCode).toBe(409);
      expect(busy.json().message).toContain("Collecting CI failure diagnostics");
      release(); await background;
      const changed = await app.inject({ ...request, payload: { input: { id: worker.id, draftId: "22222222-2222-4222-8222-222222222222" } } });
      expect(changed.statusCode).toBe(409);
      expect(changed.json().message).toContain("current review changed");
      expect((await store.read())[0]!.draft).toEqual(worker.draft);
    } finally {
      release(); await background;
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("rejects stale HTTP cancellation after a new intent is saved with the same text %s", async sameMessage => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-cancel-selection-http-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const selected = { id: "11111111-1111-4111-8111-111111111111", message: "Repair the pinned CI failure." };
    const replacement = { id: "22222222-2222-4222-8222-222222222222", message: sameMessage ? selected.message : "Address the current review findings." };
    const worker: ForgeWorker = {
      id: "33333333-3333-4333-8333-333333333333", kind: "issue", number: 7, title: "Repair deployment", status: "paused",
      repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" },
      repositoryPath: root, baseBranch: "main", templateId: "worker", autoPost: false,
      pendingContinuation: selected, error: "CI admission was blocked.",
      startedAt: "2026-09-15T12:00:00.000Z", updatedAt: "2026-09-15T12:00:00.000Z",
    };
    const launch = vi.spyOn(ForgeRuntime.prototype, "launch");
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected provider access."));
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    try {
      const services = buildServices(config);
      await services.pluginContributionsReady;
      const store = new ForgeWorkflowStore(services.pluginData!);
      await store.write([worker]);
      app = await buildServer(config, services);
      const request = { method: "POST" as const, url: "/api/hooks/forge.worker.cancelContinuation", headers: { host: "127.0.0.1:3001" } };
      const input = { id: worker.id, continuationId: selected.id };
      const cancelled = await app.inject({ ...request, payload: { input } });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json().result.worker.cancelledContinuations[0].continuation).toEqual(selected);
      await app.close();
      app = undefined;
      const saved = (await store.read())[0];
      await store.write([{ ...saved, pendingContinuation: replacement }]);
      const restarted = buildServices(config);
      await restarted.pluginContributionsReady;
      app = await buildServer(config, restarted);
      const before = await store.read();
      const write = vi.spyOn(ForgeWorkflowStore.prototype, "write");
      try {
        for (const stale of [input, input, { id: worker.id }, { id: worker.id, continuationId: "invalid" }]) {
          const rejected = await app.inject({ ...request, payload: { input: stale } });
          expect(rejected.statusCode).toBeGreaterThanOrEqual(400);
          expect(rejected.json().message).toMatch(/stale|invalid input/);
          expect(await store.read()).toEqual(before);
        }
        expect(write).not.toHaveBeenCalled();
      } finally { write.mockRestore(); }
      const current = await app.inject({ ...request, payload: { input: { id: worker.id, continuationId: replacement.id } } });
      expect(current.statusCode).toBe(200);
      expect(current.json().result.worker.cancelledContinuations.map((entry: { continuation: { id: string } }) => entry.continuation.id))
        .toEqual([selected.id, replacement.id]);
      expect(launch).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await app?.close();
      launch.mockRestore();
      fetcher.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns the blocked worker and ownership recovery action for repeated Resume requests", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-resume-ownership-http-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const services = buildServices(config);
    await services.pluginContributionsReady;
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    const worker: ForgeWorker = {
      id: "33333333-3333-4333-8333-333333333333", attemptId: "44444444-4444-4444-8444-444444444444",
      tabId: "missing-worker-tab", kind: "issue", number: 7, title: "Repair deployment", status: "running",
      repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" },
      repositoryPath: root, worktreePath: root, branch: "cloudx/forge/repair", baseBranch: "main", templateId: "worker", autoPost: false,
      startedAt: "2026-09-15T12:00:00.000Z", updatedAt: "2026-09-15T12:00:00.000Z",
    };
    const reason = "Worker execution is still live. Stop its supervisor, then use Resume. Local resources were preserved.";
    const recover = vi.spyOn(ForgeRuntime.prototype, "recover").mockResolvedValue({ tabIds: [worker.tabId!] });
    const close = vi.spyOn(ForgeRuntime.prototype, "close").mockRejectedValue(new Error(reason));
    const launch = vi.spyOn(ForgeRuntime.prototype, "launch");
    const fetcher = vi.spyOn(globalThis, "fetch");
    try {
      const store = new ForgeWorkflowStore(services.pluginData!);
      await store.write([worker]);
      app = await buildServer(config, services);
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await app.inject({
          method: "POST", url: "/api/hooks/forge.worker.resume", headers: { host: "127.0.0.1:3001" },
          payload: { input: { id: worker.id, windowId: "window-1", paneId: "pane-1" } },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ result: { worker: { id: worker.id, status: "cleanup_failed", error: reason, worktreePath: root, attemptId: worker.attemptId } } });
      }
      expect((await store.read())[0]).toMatchObject({ status: "cleanup_failed", error: reason });
      expect(launch).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      recover.mockRestore();
      close.mockRestore();
      launch.mockRestore();
      fetcher.mockRestore();
      await app?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("dispatches the displayed uncertain reply through the browser HTTP hook after boundary validation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-reply-recovery-http-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    const worker: ForgeWorker = {
      id: "issue-worker", kind: "issue", number: 7, title: "Repair deployment", status: "failed",
      repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" },
      repositoryPath: root, baseBranch: "main", templateId: "worker", autoPost: false, startedAt: "2026-09-15", updatedAt: "2026-09-15",
    };
    const omit = vi.spyOn(services.forge!, "omitDiscussionReply").mockResolvedValue(worker);
    const input = { id: worker.id, discussionId: "discussion-1", headSha: "a".repeat(40), body: "Fixed the timeout.\nThe reproduction passes." };
    const request = { method: "POST" as const, url: "/api/hooks/forge.worker.omitDiscussionReply", headers: { host: "127.0.0.1:3001" }, payload: { input } };
    try {
      for (const headers of [
        { host: "127.0.0.1:3001", origin: "https://untrusted.example" },
        { host: "untrusted.example", origin: "http://127.0.0.1:3001" },
      ]) expect((await app.inject({ ...request, headers })).statusCode).toBe(403);
      const invalid = await app.inject({ ...request, payload: { input: { ...input, headSha: "outdated" } } });
      expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
      expect(invalid.json().message).toMatch(/invalid input.*headSha/);
      expect(omit).not.toHaveBeenCalled();

      const response = await app.inject(request);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ result: { worker } });
      expect(omit).toHaveBeenCalledExactlyOnceWith(input.id, input.discussionId, input.headSha, input.body);
    } finally {
      omit.mockRestore();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["request", "authentication"] as const)("records a safe %s diagnostic through the real Forge read hook", async operation => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-provider-diagnostic-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"),
      CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false",
      CLOUDX_AUTOMATION_START_DISABLED: "true",
      CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const services = buildServices(config, logger);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" };
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const credential = vi.spyOn(services.forgeConnections!, "credential").mockReturnValue(operation === "authentication"
      ? { kind: "github-app", appId: "101", installationId: "123", privateKey }
      : { kind: "token", token: "private-credential" });
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("private-credential https://private.example?secret=hidden", {
      cause: Object.assign(new Error("private-provider-detail"), { code: "ECONNRESET" }),
    }));
    try {
      await services.config!.update({ plugins: { forge: { projectPath: repository.projectPath } } });
      const response = await app.inject({
        method: "POST",
        url: "/api/hooks/forge.issues.list",
        headers: { host: "127.0.0.1:3001" },
        payload: { input: { repository, filter: "is:open label:private-query" } },
      });
      expect(response.statusCode).toBe(502);
      expect(logger.warn).toHaveBeenCalledWith({ event: "provider_request_failed", forgeRequest: expect.objectContaining({
        provider: "github", role: "worker", operation,
        method: operation === "authentication" ? "POST" : "GET",
        path: operation === "authentication" ? expect.stringContaining("access_tokens") : "/search/issues",
        causeCodes: ["ECONNRESET"], retryable: true, elapsedMs: expect.any(Number), timeoutMs: 30_000,
      }) }, "Forge provider_request_failed");
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "hook_failed", hookId: "forge.issues.list", failure: "connection" }), expect.any(String));
      expect(fetcher).toHaveBeenCalledOnce();
      const visible = response.body + JSON.stringify(logger.warn.mock.calls);
      for (const secret of ["private-credential", "private.example", "private-provider-detail", "private-query", "hidden", privateKey])
        expect(visible).not.toContain(secret);
    } finally {
      fetcher.mockRestore();
      credential.mockRestore();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["request", "authentication"] as const)("correlates rate-limited %s checks with the persisted worker and attempt", async operation => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-worker-diagnostic-"));
    const config = loadConfig({ CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent", CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true" });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const services = buildServices(config, logger);
    await services.pluginContributionsReady;
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    const repository: ForgeRepository = { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" };
    const workerId = "33333333-3333-4333-8333-333333333333";
    const attemptId = "44444444-4444-4444-8444-444444444444";
    const credential = vi.spyOn(services.forgeConnections!, "credential").mockReturnValue(operation === "request"
      ? { kind: "token", token: "private-credential" }
      : { kind: "github-app", appId: "101", installationId: "123", privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString() });
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("private-response", { status: 429, headers: {
      "retry-after": "120", "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-github-request-id": "ABCD:1234:ABCD:1234:ABCD",
    } }));
    try {
      await services.config!.update({ plugins: { forge: { projectPath: repository.projectPath } } });
      await new ForgeWorkflowStore(services.pluginData!).write([{
        id: workerId, attemptId, kind: "review", number: 7, changeNumber: 7, title: "private-title", repository,
        status: "completed", baseBranch: "main", templateId: "review", autoPost: false,
        startedAt: "2026-09-15T12:00:00.000Z", updatedAt: "2026-09-15T12:00:00.000Z",
      }]);
      app = await buildServer(config, services);
      await services.forge!.poll();
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "provider_request_failed", workerId, attemptId,
        forgeRequest: expect.objectContaining({ operation, failure: "rate_limited", httpStatus: 429, retryAfterMs: 120_000, rateLimitLimit: 5000, rateLimitRemaining: 0, providerRequestId: "ABCD:1234:ABCD:1234:ABCD" }),
      }), expect.any(String));
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: "completion_check_failed", workerId, attemptId, failure: "rate_limited", statusCode: 502 }), expect.any(String));
      expect(fetcher).toHaveBeenCalledOnce();
      for (const secret of ["private-credential", "private-response", "private-title", "fixture/project"])
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
    } finally {
      fetcher.mockRestore();
      credential.mockRestore();
      await app?.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps trust and embedded placement grants outside public tab and layout requests", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-http-tab-ownership-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"),
      CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false",
      CLOUDX_AUTOMATION_START_DISABLED: "true",
      CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    const createTab = vi.spyOn(services.workspaceCommands!, "createTab");
    const createSession = vi.spyOn(services.plugins.get("forge"), "createSession");
    const headers = { host: "127.0.0.1:3001" };
    const window = services.workspace!.getActiveWindow();
    const placement = { pluginId: "forge", cwd: root, windowId: window.id, paneId: window.layout.activePaneId };
    try {
      const forgedOptions = { ownerPluginId: "forge", authorizeProjectTrust: root };
      const created = await app.inject({
        method: "POST", url: "/api/tabs", headers,
        payload: {
          ...placement,
          ...forgedOptions,
          launchOptions: forgedOptions,
          initialInput: forgedOptions,
          pluginMetadata: { "forge-workers": { workerId: "spoofed", ...forgedOptions } },
        },
      });
      expect(created.statusCode).toBe(201);
      expect(createTab).toHaveBeenCalledTimes(1);
      expect(createTab.mock.calls[0]).toHaveLength(1);
      expect(createTab.mock.calls[0]![0]).not.toHaveProperty("ownerPluginId");
      expect(createTab.mock.calls[0]![0]).not.toHaveProperty("authorizeProjectTrust");
      expect(createTab.mock.calls[0]![0]).not.toHaveProperty("launchOptions");
      expect(createSession.mock.calls[0]![0].authorizeProjectTrust).toBeUndefined();
      const publicTab = created.json().tab;
      expect(publicTab.ownerPluginId).toBeUndefined();
      expect(services.workspace!.tabIdsForWindow(window.id)).toEqual([publicTab.id]);
      expect(services.sessions.getActiveTabId()).toBe(publicTab.id);

      const embedded = await services.workspaceCommands!.createTab(placement, { ownerPluginId: "forge" });
      expect(embedded.tab.ownerPluginId).toBe("forge");
      const selected = await app.inject({ method: "POST", url: `/api/tabs/${publicTab.id}/active`, headers });
      expect(selected.statusCode).toBe(200);
      const activated = await app.inject({ method: "POST", url: `/api/tabs/${embedded.tab.id}/active`, headers });
      expect(activated.statusCode).toBeGreaterThanOrEqual(400);
      expect(activated.json().message).toMatch(/embedded/);
      const moved = await app.inject({
        method: "PATCH", url: `/api/windows/${window.id}`, headers,
        payload: {
          layout: {
            root: { type: "pane", pane: { id: placement.paneId, tabIds: [publicTab.id, embedded.tab.id], activeTabId: embedded.tab.id } },
            activePaneId: placement.paneId,
          },
        },
      });
      expect(moved.statusCode).toBeGreaterThanOrEqual(400);
      expect(moved.json().message).toMatch(/embedded/);
      const workspace = await app.inject({ method: "GET", url: "/api/workspace", headers });
      expect(workspace.statusCode).toBe(200);
      expect(workspace.json().activeTabId).toBe(publicTab.id);
      expect(workspace.json().tabs).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: publicTab.id }),
        expect.objectContaining({ id: embedded.tab.id, ownerPluginId: "forge" }),
      ]));
      expect(services.workspace!.tabIdsForWindow(window.id)).toEqual([publicTab.id]);
      await expect(fs.stat(path.join(config.dataDir, "codex-launches"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      createTab.mockRestore();
      createSession.mockRestore();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("registers the panel and connected application settings, and stops workers before sessions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-server-"));
    const userRoot = path.join(root, "user-work");
    await fs.mkdir(userRoot);
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"),
      CLOUDX_ALLOWED_ROOTS: userRoot,
      CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false",
      CLOUDX_AUTOMATION_START_DISABLED: "true",
      CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    try {
      expect(services.plugins.list()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "forge", creatable: true }),
        ]),
      );
      const dashboard = await app.inject({
        headers: { host: "127.0.0.1:3001" },
        method: "POST",
        url: "/api/hooks/forge.dashboard",
        payload: { input: {} },
      });
      expect(dashboard.statusCode).toBe(200);
      expect(dashboard.json().result).toMatchObject({
        configured: false,
        workers: [],
      });
      const invalid = await app.inject({
        headers: { host: "127.0.0.1:3001" },
        method: "POST",
        url: "/api/hooks/forge.issue.start",
        payload: { input: { number: -1, windowId: "w", paneId: "p" } },
      });
      expect(invalid.statusCode).toBeGreaterThanOrEqual(400);
      expect(
        services.pathPolicy.resolve(
          path.join(config.dataDir, "forge-workers", "checkouts", "worker"),
        ),
      ).toBe(path.join(config.dataDir, "forge-workers", "checkouts", "worker"));
      expect(() =>
        services.pathPolicy.resolve(path.join(config.dataDir, "secrets")),
      ).toThrow("outside configured Cloudx roots");
      const settings = await app.inject({
        headers: { host: "127.0.0.1:3001" },
        method: "GET",
        url: "/api/config",
      });
      expect(settings.statusCode).toBe(200);
      expect(settings.json().plugins).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pluginId: "forge",
            fields: expect.arrayContaining([
              expect.objectContaining({
                key: "reviewTemplateId",
                type: "string",
                optionSource: "rulesSkills.templates",
              }),
            ]),
          }),
        ]),
      );
      const fields = settings
        .json()
        .plugins.find(
          (plugin: { pluginId: string }) => plugin.pluginId === "forge",
        ).fields;
      expect(
        fields.some((field: { type: string }) => field.type === "secret"),
      ).toBe(false);
      expect(fields.map((field: { key: string }) => field.key)).not.toContain(
        "repositoryPath",
      );

      const repository: ForgeRepository = {
        provider: "github",
        apiUrl: "https://api.github.com",
        projectPath: "fixture/project",
      };
      await services.config!.update({
        plugins: {
          forge: {
            projectPath: repository.projectPath,
            workerTemplateId: "worker",
            reviewTemplateId: "review",
          },
        },
      });
      const request = {
        method: "GET" as const,
        url: "/api/forge/connections",
        headers: { host: "127.0.0.1:3001" },
      };
      const disconnected = await app.inject(request);
      expect(disconnected.statusCode).toBe(200);
      expect(disconnected.json()).toEqual({
        repository,
        roles: [
          { role: "worker", state: "disconnected" },
          { role: "reviewer", state: "disconnected" },
        ],
      });
      for (const headers of [
        { host: "127.0.0.1:3001" },
        { host: "127.0.0.1:3001", origin: "https://untrusted.example" },
        { host: "untrusted.example", origin: "http://127.0.0.1:3001" },
      ]) {
        const rejected = await app.inject({
          method: "POST",
          url: "/api/forge/connections/github/start",
          headers,
          payload: { repository, role: "worker" },
        });
        expect(rejected.statusCode).toBe(403);
      }
      expect(new ForgeConnectionStore(config.dataDir).read()).toEqual({});
      await new ForgeConnectionStore(config.dataDir).write(
        Object.fromEntries(
          (["worker", "reviewer"] as const).map((role) => [
            connectionKey(repository, role),
            {
              repository,
              role,
              phase: "connected" as const,
              name: `Fixture ${role}`,
              installationId: "123",
              app: {
                appId: role === "worker" ? "101" : "102",
                slug: `fixture-${role}`,
                name: `Fixture ${role}`,
                privateKey: `private-${role}-key`,
              },
            },
          ]),
        ),
      );
      const connected = await app.inject(request);
      expect(connected.json()).toMatchObject({
        repository,
        roles: [
          { role: "worker", state: "connected", name: "Fixture worker" },
          { role: "reviewer", state: "connected", name: "Fixture reviewer" },
        ],
      });
      expect(connected.body).not.toContain("private-");
      const configured = await app.inject({
        method: "POST",
        url: "/api/hooks/forge.dashboard",
        headers: request.headers,
        payload: { input: {} },
      });
      expect(configured.json().result).toMatchObject({
        configured: true,
        repository,
        workers: [],
      });
      const publicSettings = await app.inject({
        ...request,
        url: "/api/config",
      });
      expect(publicSettings.body).not.toContain("private-");
      expect(publicSettings.body).not.toContain("installationId");
      const order: string[] = [];
      const disposeConnections = vi.spyOn(
        services.forgeConnections!,
        "dispose",
      );
      const original = services.forge!.dispose.bind(services.forge);
      vi.spyOn(services.forge!, "dispose").mockImplementation(async () => {
        order.push("forge");
        await original();
      });
      const sessionsDispose = services.sessions.dispose.bind(services.sessions);
      vi.spyOn(services.sessions, "dispose").mockImplementation(async () => {
        order.push("sessions");
        await sessionsDispose();
      });
      await app.close();
      expect(order).toEqual(["forge", "sessions"]);
      expect(disposeConnections).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
