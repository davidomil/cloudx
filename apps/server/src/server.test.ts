import fs from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket, { type RawData, WebSocketServer } from "ws";

import { descriptorFromPlugin, pluginActionHookId, type CreatePluginSessionInput, type WorkspacePlugin } from "@cloudx/plugin-api";
import { RULES_SKILLS_PLUGIN_ID, type TabLayoutState } from "@cloudx/shared";

import { DEFAULT_ASR_TIMEOUT_MS } from "./asrClient.js";
import {
  DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
  DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
  loadConfig,
  type AppConfig,
} from "./config.js";
import { DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES } from "./documentation/DocumentationClient.js";
import {
  DOCUMENTATION_AI_ENRICHMENT_ENABLED_KEY,
  DOCUMENTATION_AI_ENRICHMENT_SKILLS_KEY,
  DocumentationEnrichmentService,
} from "./documentation/DocumentationEnrichmentService.js";
import { DocumentationIngestQueue } from "./documentation/DocumentationIngestQueue.js";
import { TabContextService } from "./context/TabContextService.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { LocalWebPlugin } from "./plugins/LocalWebPlugin.js";
import { CodexTerminalSession } from "./plugins/CodexTerminalPlugin.js";
import { CodexStateSources } from "./plugins/CodexStateSources.js";
import {
  InstalledPluginService,
  type PluginGitClient,
} from "./plugins/InstalledPluginService.js";
import { PathPolicy } from "./pathPolicy.js";
import {
  buildServer,
  buildServices,
  parseTerminalControlMessage,
  parseVoiceAudioControlMessage,
  TerminalWebSocketSender,
  serializeRequestForLog,
  terminalReplaySerializedByteLimit,
  TERMINAL_WS_MAX_BUFFERED_BYTES,
  type AppServices,
} from "./server.js";
import { SessionStore } from "./sessionStore.js";
import { NodePtyTerminalProcessFactory } from "./terminal/NodePtyTerminalProcess.js";
import { DurableTerminalProcessFactory, terminalSocketPath } from "./terminal/DurableTerminalProcess.js";
import { TerminalBroker } from "./terminal/TerminalBroker.js";
import { TerminalScreen } from "./terminal/TerminalScreen.js";
import type { TerminalSpawnOptions } from "./terminal/TerminalProcess.js";
import { VoiceController } from "./voice/VoiceController.js";
import type { VoicePlanner } from "./voice/VoicePlanner.js";
import { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import { TerminalMemoryService } from "./system/TerminalMemoryService.js";

describe("buildServer", () => {
  it("composes terminal memory routes with the host service and protects changes by browser origin", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-memory-routes-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const memory = services.terminalMemory = new TerminalMemoryService({ platform: "darwin" });
    const status = await memory.status();
    const apply = vi.spyOn(memory, "apply").mockResolvedValue(status);
    const app = await buildServer(config, services);
    try {
      const read = await app.inject({ method: "GET", url: "/api/terminal-memory" });
      expect(read.statusCode).toBe(200);
      expect(read.headers["cache-control"]).toBe("no-store");
      expect(read.json()).toEqual(status);
      expect((await app.inject({ method: "PUT", url: "/api/terminal-memory", payload: { memoryHigh: "1GiB", memoryMax: "2GiB" } })).statusCode).toBe(403);
      expect(apply).not.toHaveBeenCalled();
      const body = { memoryHigh: "1GiB", memoryMax: "2GiB" };
      const applied = await app.inject({ method: "PUT", url: "/api/terminal-memory", headers: { origin: config.trustedOrigins[0]! }, payload: body });
      expect(applied.statusCode).toBe(200);
      expect(applied.json()).toEqual(status);
      expect(apply).toHaveBeenCalledWith(body);
    } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it("serves source citations from agent tabs as bounded inert text through the production route", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-agent-citation-route-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const now = new Date().toISOString();
    const tab = { id: "citation-agent", pluginId: "codex-terminal", title: "Agent", cwd: root, status: "running" as const,
      contextPath: path.join(root, "context.md"), indicator: { color: "green" as const, label: "OK", updatedAt: now }, createdAt: now, updatedAt: now };
    vi.spyOn(services.sessions, "getTab").mockReturnValue(tab);
    const app = await buildServer(config, services);
    try {
      await fs.writeFile(path.join(root, "café.ts"), 'const café = "<script>inert</script>";\n');
      const response = await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/files/text?relativePath=caf%C3%A9.ts` });
      expect(response.statusCode).toBe(200);
      expect(response.headers).toMatchObject({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      expect(response.body).toBe('const café = "<script>inert</script>";\n');
      expect((await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/files/raw?relativePath=caf%C3%A9.ts` })).statusCode).not.toBe(200);
      const escape = await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/files/text?relativePath=..%2Foutside.ts` });
      expect(escape.statusCode).not.toBe(200);
      expect(escape.body).toContain("outside");
      await fs.writeFile(path.join(root, "large.md"), "x".repeat(512_001));
      const large = await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/files/text?relativePath=large.md` });
      expect(large.statusCode).not.toBe(200);
      expect(large.body).toContain("512 KB");
    } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it("reads current terminal capture support without requesting command details", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-capabilities-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const handleAction = vi.fn();
    let capabilities = { tabId: "agent-capability", providerId: "claude", executionId: "claude-execution", commandCapture: false };
    const snapshot = vi.fn(() => ({ state: { terminalCapabilities: capabilities } }));
    vi.spyOn(services.sessions, "getSession").mockReturnValue({ tab: { id: "agent-capability", pluginId: "codex-terminal" }, snapshot, handleAction } as unknown as ReturnType<SessionStore["getSession"]>);
    const app = await buildServer(config, services);
    try {
      const read = () => app.inject({ method: "GET", url: "/api/tabs/agent-capability/terminal-capabilities" });
      const claude = await read();
      expect(claude.statusCode).toBe(200);
      expect(claude.headers["cache-control"]).toBe("no-store");
      expect(claude.json()).toEqual(capabilities);
      capabilities = { ...capabilities, providerId: "codex", executionId: "codex-execution", commandCapture: true };
      expect((await read()).json()).toEqual(capabilities);
      expect(handleAction).not.toHaveBeenCalled();
      capabilities = { ...capabilities, tabId: "different-tab" };
      expect((await read()).statusCode).toBe(500);
    } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it("reads command details without recording an action or changing terminal input", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-command-details-route-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const snapshot = {
      version: 1, tabId: "codex-details", executionId: "execution", status: "available", commands: [{
        threadId: "thread", turnId: "turn", id: "command", command: "printf 'one\\ntwo'\n", cwd: root,
        status: "completed", output: "one\ntwo", commandTruncated: false, outputTruncated: false, exitCode: 0
      }]
    };
    const handleAction = vi.fn().mockResolvedValue(snapshot);
    const session = {
      tab: { id: snapshot.tabId, pluginId: "codex-terminal" },
      handleAction
    };
    vi.spyOn(services.sessions, "getSession").mockReturnValue(session as unknown as ReturnType<SessionStore["getSession"]>);
    const execute = vi.spyOn(services.sessions, "executePluginAction");
    const record = vi.spyOn(TabContextService.prototype, "record");
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: `/api/tabs/${snapshot.tabId}/command-details` });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual(snapshot);
      expect(handleAction).toHaveBeenCalledExactlyOnceWith("command_details", {});
      expect(execute).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();

      handleAction.mockResolvedValueOnce({ ...snapshot, tabId: "different-tab" });
      expect((await app.inject({ method: "GET", url: `/api/tabs/${snapshot.tabId}/command-details` })).statusCode).toBe(500);
      handleAction.mockResolvedValueOnce({ ...snapshot, commands: [{ ...snapshot.commands[0], output: 42 }] });
      expect((await app.inject({ method: "GET", url: `/api/tabs/${snapshot.tabId}/command-details` })).statusCode).toBe(500);
      session.tab.pluginId = "standard-terminal";
      const callsBefore = handleAction.mock.calls.length;
      expect((await app.inject({ method: "GET", url: `/api/tabs/${snapshot.tabId}/command-details` })).statusCode).toBe(400);
      expect(handleAction).toHaveBeenCalledTimes(callsBefore);
    } finally {
      await app.close();
      record.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("exposes process startup identity without treating an unstamped development server as a verified target", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-runtime-identity-"));
    const app = await buildServer(testConfig(root));
    try {
      const response = await app.inject({ method: "GET", url: "/api/runtime" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({ verification: "unverified", build: null, pid: process.pid });
      expect(response.json()).not.toHaveProperty("artifacts");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("admits startup only after mandatory plugin setup succeeds (setup fails: %s)", async (fails) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-setup-shutdown-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const writeStarted = deferred<void>();
    const releaseWrite = deferred<void>();
    const setupFailure = new Error("Plugin setup write failed.");
    const saveContributions = services.rulesSkills!.saveSystemContributions.bind(services.rulesSkills);
    const save = vi.spyOn(services.rulesSkills!, "saveSystemContributions").mockImplementationOnce(async (...args) => {
      writeStarted.resolve(undefined);
      await releaseWrite.promise;
      if (fails) throw setupFailure;
      return saveContributions(...args);
    });
    const restoreSessions = vi.spyOn(services.sessions, "restore");
    const disposeSessions = vi.spyOn(services.sessions, "dispose");
    const disposeAutomation = vi.spyOn(services.automation!, "dispose");
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    let startupFailure: unknown;
    let settled = false;
    const starting = buildServer(config, services).then(value => { app = value; settled = true; }, error => { startupFailure = error; settled = true; });
    try {
      await writeStarted.promise;
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(restoreSessions).not.toHaveBeenCalled();

      releaseWrite.resolve(undefined);
      await starting;
      if (fails) {
        expect(startupFailure).toBe(setupFailure);
        expect(app).toBeUndefined();
        expect(restoreSessions).not.toHaveBeenCalled();
        expect(disposeSessions).toHaveResolved();
        expect(disposeAutomation).toHaveResolved();
      } else {
        expect(startupFailure).toBeUndefined();
        expect(restoreSessions).toHaveBeenCalledOnce();
        expect((await app!.inject({ url: "/api/health" })).statusCode).toBe(200);
        expect(await fs.readFile(path.join(config.dataDir, "rules-skills", "system-skills", "documentation-search", "SKILL.md"), "utf8")).toContain("Documentation Search");
        await app!.close();
      }
      await fs.rm(root, { recursive: true, force: true });
      await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      releaseWrite.resolve(undefined);
      await starting;
      await app?.close().catch(() => undefined);
      save.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("drains a catalog refresh started after startup before closing (refresh fails: %s)", async (fails) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-catalog-refresh-shutdown-"));
    const config = testConfig(root);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const services = buildServices(config, logger);
    const catalog = services.rulesSkills!;
    const listCatalog = catalog.list.bind(catalog);
    const finalSkill = services.plugins.values().flatMap((plugin) => plugin.skillContributions ?? []).at(-1)!;
    const refreshStarted = deferred<void>();
    const releaseRefresh = deferred<void>();
    const refreshFailure = new Error("Catalog refresh failed.");
    const createSession = vi.spyOn(services.plugins.get("codex-terminal"), "createSession").mockImplementation(({ tab }) => ({
      tab,
      snapshot: () => ({ tabId: tab.id, pluginId: tab.pluginId, title: tab.title, cwd: tab.cwd, status: tab.status }),
      voiceContext: () => ({ kind: "codex-terminal", cwd: tab.cwd, summary: "Fake Codex session." }),
      handleAction: async () => ({}),
      stop: vi.fn(),
    }));
    const refresh = vi.spyOn(services.sessions, "refreshRuntimeIndicators");
    const disposeSessions = vi.spyOn(services.sessions, "dispose");
    const disposeAutomation = vi.spyOn(services.automation!, "dispose");
    const app = await buildServer(config, services);
    const list = vi.spyOn(catalog, "list");
    let closing: Promise<void> | undefined;
    let closed = false;
    try {
      await services.sessions.createTab({ pluginId: "codex-terminal", cwd: root });
      list.mockImplementationOnce(async () => {
        refreshStarted.resolve(undefined);
        await releaseRefresh.promise;
        if (fails) throw refreshFailure;
        return listCatalog();
      });
      await catalog.saveSystemSkill(finalSkill);
      await refreshStarted.promise;
      closing = app.close().then(() => { closed = true; });
      await vi.waitFor(() => expect(disposeSessions).toHaveResolved());
      expect(services.sessions.listTabs()).toEqual([]);
      await vi.waitFor(() => expect(disposeAutomation).toHaveResolved());
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);

      releaseRefresh.resolve(undefined);
      await closing;
      if (fails) {
        expect(logger.error).toHaveBeenCalledWith({ err: refreshFailure }, "Failed to refresh rules/skills indicators.");
      } else {
        expect(logger.error).not.toHaveBeenCalled();
      }
      const refreshCount = refresh.mock.calls.length;
      await catalog.saveSystemSkill(finalSkill);
      expect(refresh).toHaveBeenCalledTimes(refreshCount);
      await fs.rm(root, { recursive: true, force: true });
      await Promise.allSettled(refresh.mock.results.map((result) => result.value));
      await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      releaseRefresh.resolve(undefined);
      await closing;
      await app.close();
      await Promise.allSettled(refresh.mock.results.map((result) => result.value));
      list.mockRestore();
      createSession.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("defers restored feedback and early owner readiness until the helper HTTP endpoint is listening", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-cooperation-listen-"));
    const config = testConfig(root);
    const services = buildServices(config);
    await Promise.all([services.pluginContributionsReady, services.cooperationReady]);
    vi.spyOn(services.documentation!, "pendingEnrichments").mockResolvedValue([]);
    vi.spyOn(services.plugins.get("codex-terminal"), "createSession").mockImplementation(({ tab, initialInput }) => ({
      tab, restoreInput: () => initialInput,
      snapshot: () => ({ tabId: tab.id, pluginId: tab.pluginId, title: tab.title, cwd: tab.cwd, status: tab.status }),
      voiceContext: () => ({ kind: "codex-terminal", cwd: tab.cwd, summary: "Fixture native session." }),
      handleAction: async () => ({}), terminate: async () => undefined
    }));
    const tab = await services.sessions.createTab({ pluginId: "codex-terminal", cwd: root, initialInput: { codexExecutionId: "execution", agent: { providerId: "codex" } } });
    const boards = services.cooperation!;
    const contexts = services.cooperationContexts!;
    const board = await boards.createBoard({ title: "Restored feedback", tab: { tabId: tab.id, providerId: "codex", label: tab.title } });
    await boards.apply({ schemaVersion: 1, operationId: "waiting-question", boardId: board.boardId, expectedBoardRevision: board.revision,
      preconditions: [], respondsToEventIds: [], operations: [
        { kind: "createItem", item: { id: "note", kind: "note", geometry: { x: 0, y: 0, width: 200, height: 100, rotation: 0 }, content: { title: "Pending question", blocks: [{ id: "body", revision: 1, text: "Explain the startup boundary." }] } } },
        { kind: "addReaction", reaction: { id: "question", kind: "question", glyph: "?", description: "Please explain", target: { kind: "item", id: "note" }, threadId: "discussion" } }
      ] }, { kind: "user", userId: "local" });
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    const reached: unknown[] = [];
    const deliver = vi.spyOn(services.cooperationNative!, "deliver").mockImplementation(async () => {
      expect(app?.server.listening).toBe(true);
      const locator = await contexts.prepare(tab.id);
      const port = (app!.server.address() as { port: number }).port;
      reached.push(await new Promise<unknown>((resolve, reject) => {
        const request = http.request({ hostname: "127.0.0.1", port, path: "/api/cooperation/agent", method: "POST",
          headers: { host: "localhost", "content-type": "application/json", authorization: `Bearer ${locator.capability}` } }, response => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", chunk => { body += chunk; });
          response.on("error", reject);
          response.on("end", () => {
            try { expect(response.statusCode).toBe(200); resolve(JSON.parse(body)); } catch (error) { reject(error); }
          });
        });
        request.on("error", reject);
        request.end(JSON.stringify({ action: "context", tabId: tab.id, boardId: locator.boardId, assignmentGeneration: locator.assignmentGeneration }));
      }));
      return { state: "nativeAccepted", providerTurnId: "feedback-turn" };
    });
    const prepare = vi.spyOn(contexts, "prepare");
    try {
      services.cooperationFeedback!.boundary(tab.id);
      await Promise.resolve();
      expect(prepare).not.toHaveBeenCalled();
      app = await buildServer(config, services);
      await app.ready();
      expect(deliver).not.toHaveBeenCalled();
      await app.listen({ host: "127.0.0.1", port: 0 });
      await vi.waitFor(() => expect(boards.inbox(board.boardId)[0].state).toBe("nativeAccepted"));
      expect(deliver).toHaveBeenCalledOnce();
      expect(reached).toEqual([expect.objectContaining({ boardId: board.boardId, tabId: tab.id })]);
    } finally {
      await app?.close();
      prepare.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("restores Forge consumers before cache reconciliation and drains cleanup before releasing native sources", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-cache-lifecycle-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const restoringForge = deferred<void>();
    const releaseForge = deferred<void>();
    const events: string[] = [];
    const dashboard = services.forge!.dashboard.bind(services.forge);
    vi.spyOn(services.forge!, "dashboard").mockImplementationOnce(async () => {
      restoringForge.resolve(undefined);
      await releaseForge.promise;
      return dashboard();
    });
    const reconcile = vi.spyOn(services.codexLaunchCaches!, "start");
    const drainSessions = services.sessions.dispose.bind(services.sessions);
    vi.spyOn(services.sessions, "dispose").mockImplementation(async () => { await drainSessions(); events.push("sessions drained"); });
    const drainCaches = services.codexLaunchCaches!.dispose.bind(services.codexLaunchCaches);
    vi.spyOn(services.codexLaunchCaches!, "dispose").mockImplementation(async () => { await drainCaches(); events.push("caches drained"); });
    const releaseSources = services.codexStateSources!.dispose.bind(services.codexStateSources);
    vi.spyOn(services.codexStateSources!, "dispose").mockImplementation(async () => { events.push("sources released"); await releaseSources(); });
    const starting = buildServer(config, services);
    let app: Awaited<typeof starting> | undefined;
    try {
      await restoringForge.promise;
      expect(reconcile).not.toHaveBeenCalled();
      releaseForge.resolve(undefined);
      app = await starting;
      expect(reconcile).toHaveResolved();
      await app.close();
      expect(events).toEqual(["sessions drained", "caches drained", "sources released"]);
    } finally {
      releaseForge.resolve(undefined);
      app ??= await starting;
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not expose a Codex source-selection inventory", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-source-route-"));
    const config = testConfig(root);
    await fs.mkdir(path.join(config.dataDir, "codex-homes", "retired"), { recursive: true });
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/codex/state-sources" });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain(root);
    } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it("cancels automation before held source cleanup and aggregates its bounded failure once", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-source-shutdown-"));
    const config = testConfig(root);
    const home = path.join(root, "home");
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, "config.toml"), "");
    let opened!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { opened = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let closes = 0;
    const sources = new CodexStateSources(config.dataDir, { CODEX_HOME: home }, { fs: { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
      const directory = await fs.open(...args);
      const originalRead = directory.stat.bind(directory);
      const originalClose = directory.close.bind(directory);
      directory.stat = (async () => { opened(); await gate; return originalRead(); }) as typeof directory.stat;
      directory.close = (async () => { closes += 1; return originalClose(); }) as typeof directory.close;
      return directory;
    } } });
    const services = buildServices(config);
    services.codexStateSources = sources;
    await services.pluginContributionsReady;
    const begin = vi.spyOn(services.automation!, "beginShutdown");
    const disposeAutomation = vi.spyOn(services.automation!, "dispose");
    const disposeSources = vi.spyOn(sources, "dispose");
    const notifications = vi.fn();
    vi.spyOn(services.workspace!, "onPersistenceStatusChange").mockReturnValue(notifications);
    const app = await buildServer(config, services);
    const response = sources.readConfig(await sources.resolve()).catch((error: Error) => error.message);
    let closeResult: unknown;
    let closing: Promise<void> | undefined;
    try {
      await entered;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      closing = app.close().catch((error: unknown) => { closeResult = error; });
      const repeated = app.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(await response).toMatch(/cancelled/);
      await vi.waitFor(() => expect(disposeAutomation).toHaveBeenCalledTimes(1));
      // Composition begins once; the real dispose also calls its idempotent begin.
      expect(begin.mock.invocationCallOrder.filter((order) => order < disposeAutomation.mock.invocationCallOrder[0]!)).toHaveLength(1);
      expect(begin).toHaveBeenCalledTimes(2);
      expect(disposeSources).toHaveBeenCalledTimes(1);
      expect(closes).toBe(0);
      expect(closeResult).toBeUndefined();
      expect(notifications).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      await closing;
      await repeated;
      expect(closeResult).toBeInstanceOf(AggregateError);
      expect((closeResult as AggregateError).errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/source cleanup incomplete/i) })]);
      expect(closes).toBe(0);
      release();
      await vi.waitFor(() => expect(closes).toBe(1));
      await expect(sources.resolve()).rejects.toThrow(/cancelled/);
    } finally {
      release();
      vi.useRealTimers();
      await closing;
      await app.close().catch(() => undefined);
      await sources.dispose().catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("wires the worktree manager to the configured allowed roots", async () => {
    const allowedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-worktree-composition-"));
    const allowedProject = path.join(allowedRoot, "project");
    const outsideProject = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-worktree-composition-outside-"));
    await fs.mkdir(allowedProject);
    const services = buildServices(testConfig(allowedRoot));
    const app = await buildServer(testConfig(allowedRoot), services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(allowedRoot, { recursive: true, force: true });
      await fs.rm(outsideProject, { recursive: true, force: true });
    });
    const worktrees = services.plugins.get("worktree-manager");
    const sessionFor = (cwd: string) => Promise.resolve(worktrees.createSession({
      tab: {
        id: `worktrees:${cwd}`,
        pluginId: "worktree-manager",
        title: "Worktrees",
        cwd,
        status: "running",
        indicator: { color: "green", label: "OK", updatedAt: new Date(0).toISOString() },
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      },
      cwd,
      controls: { setTabIndicator: () => undefined, closeTab: () => undefined },
    }));
    await expect(sessionFor(outsideProject).then((session) => session.handleAction("get_worktree_project", {}))).rejects.toThrow(/outside configured Cloudx roots/);
    await expect(sessionFor(allowedProject).then((session) => session.handleAction("get_worktree_project", {}))).resolves.toMatchObject({ status: "empty", cwd: allowedProject });
  });

  it("reports ready only after persistence and service startup owners settle", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-ready-"));
    const config = testConfig(root);
    const services = buildServices(config);
    vi.spyOn(services.asr, "ready").mockResolvedValue();
    vi.spyOn(services.documentation!, "health").mockResolvedValue({
      status: "ok",
      ready: true,
    });
    vi.spyOn(services.automation!, "ready").mockResolvedValue();
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/ready" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ready" });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails readiness without exposing dependency errors", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-not-ready-"));
    const config = testConfig(root);
    const services = buildServices(config);
    vi.spyOn(services.asr, "ready").mockRejectedValue(
      new Error("private ASR path"),
    );
    vi.spyOn(services.documentation!, "health").mockResolvedValue({
      status: "ok",
      ready: true,
    });
    vi.spyOn(services.automation!, "ready").mockResolvedValue();
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/ready" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ status: "not-ready" });
      expect(response.body).not.toContain("private ASR path");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("verifies new broker and direct supervised terminals through HTTP without retaining sessions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ready-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const socketPath = terminalSocketPath(config.dataDir);
    const broker = new TerminalBroker(socketPath, new NodePtyTerminalProcessFactory());
    await broker.start();
    const calls: TerminalSpawnOptions[] = [];
    const receipts: Array<{ ready: Record<string, unknown>; complete: Record<string, unknown> }> = [];
    const originalSpawn = NodePtyTerminalProcessFactory.prototype.spawn;
    const spawn = vi.spyOn(NodePtyTerminalProcessFactory.prototype, "spawn").mockImplementation(async function(this: NodePtyTerminalProcessFactory, command, args, options) {
      calls.push(options);
      const terminal = await originalSpawn.call(this, command, args, options);
      const terminate = terminal.terminate.bind(terminal);
      vi.spyOn(terminal, "terminate").mockImplementation(async () => {
        await terminate();
        receipts.push({
          ready: JSON.parse(await fs.readFile(path.join(options.execution!.directory, "ready.json"), "utf8")),
          complete: JSON.parse(await fs.readFile(path.join(options.execution!.directory, "complete.json"), "utf8"))
        });
      });
      return terminal;
    });
    const app = await buildServer(config, services);
    try {
      const [response, concurrent] = await Promise.all([
        app.inject({ method: "GET", url: "/api/ready/terminals" }),
        app.inject({ method: "GET", url: "/api/ready/terminals" })
      ]);

      expect(response.statusCode).toBe(200);
      expect(concurrent.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ready", broker: "ready", direct: "ready" });
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(calls).toHaveLength(2);
      expect(calls[0]!.sessionId).toMatch(/^terminal-readiness-/u);
      expect(calls[1]!.sessionId).toBeUndefined();
      for (const [index, options] of calls.entries()) {
        expect(receipts[index]!.ready).toMatchObject({ executionId: options.execution!.executionId, bootId: options.execution!.bootId,
          pidNamespace: options.execution!.pidNamespace, pid: expect.any(Number), started: expect.any(String) });
        expect(receipts[index]!.complete).toEqual({ ...receipts[index]!.ready, exitCode: 0 });
        await expect(fs.access(options.execution!.directory)).rejects.toMatchObject({ code: "ENOENT" });
      }
      const client = new DurableTerminalProcessFactory(socketPath, new NodePtyTerminalProcessFactory());
      await expect(client.attach(calls[0]!.sessionId!)).rejects.toThrow("unavailable in the terminal broker");
      expect(services.sessions.listTabs()).toEqual([]);
    } finally {
      spawn.mockRestore();
      await app.close();
      await broker.stop();
      await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux").each(["broker", "direct"] as const)("rejects terminal readiness when the %s launch owner is stale", async (owner) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-not-ready-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const socketPath = terminalSocketPath(config.dataDir);
    const broker = new TerminalBroker(socketPath, new NodePtyTerminalProcessFactory());
    await broker.start();
    const cause = "Terminal supervisor execution JSON is invalid. A stale CloudX broker/server may be using incompatible supervisor arguments.";
    const calls: TerminalSpawnOptions[] = [];
    const originalSpawn = NodePtyTerminalProcessFactory.prototype.spawn;
    const spawn = vi.spyOn(NodePtyTerminalProcessFactory.prototype, "spawn").mockImplementation(async function(this: NodePtyTerminalProcessFactory, command, args, options) {
      calls.push(options);
      if (Boolean(options.sessionId) === (owner === "broker")) throw new Error(cause);
      return originalSpawn.call(this, command, args, options);
    });
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/ready/terminals" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: "not-ready", code: "terminal_supervision_failed", detail: expect.stringContaining(cause) });
      expect(response.json().detail).toContain(owner === "broker" ? "Broker" : "Direct worker");
      const client = new DurableTerminalProcessFactory(socketPath, new NodePtyTerminalProcessFactory());
      await expect(client.attach(calls[0]!.sessionId!)).rejects.toThrow("unavailable in the terminal broker");
      expect(services.sessions.listTabs()).toEqual([]);
      expect(await fs.readdir(calls.at(-1)!.execution!.directory)).toEqual([]);
    } finally {
      spawn.mockRestore();
      await app.close();
      await broker.stop();
      await fs.rm(path.dirname(socketPath), { recursive: true, force: true });
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["failed", 503, "documentation_startup_failed"],
    ["initializing", 503, "documentation_startup_initializing"],
    ["ready", 200, undefined],
    ["unknown", 503, undefined],
  ])("reports documentation readiness through HTTP while the archive is %s", async (status, statusCode, code) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-documentation-ready-"));
    const requests: string[] = [];
    const indexer = http.createServer((request, response) => {
      requests.push(request.url!);
      response.writeHead(statusCode, { "content-type": "application/json" });
      response.end(JSON.stringify({
        status,
        ready: status === "ready",
        code: `documentation_startup_${status}`,
        detail: "private archive path",
      }));
    });
    await new Promise<void>((resolve) => indexer.listen(0, "127.0.0.1", resolve));
    const address = indexer.address();
    if (!address || typeof address === "string") throw new Error("Indexer did not listen on TCP.");
    const config = { ...testConfig(root), documentationUrl: `http://127.0.0.1:${address.port}` };
    const services = buildServices(config);
    vi.spyOn(services.asr, "ready").mockResolvedValue();
    vi.spyOn(services.automation!, "ready").mockResolvedValue();
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({ method: "GET", url: "/api/ready" });

      expect(requests).toContain("/health");
      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toEqual(code
        ? { status: "not-ready", code, detail: expect.any(String) }
        : { status: status === "ready" ? "ready" : "not-ready" });
      if (status === "failed") expect(response.json().detail).toContain("cloudx-documentation.service");
      expect(response.body).not.toContain("private archive path");
    } finally {
      await app.close();
      await new Promise<void>((resolve) => indexer.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses the configured runtime log level", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-log-level-"));
    const app = await buildServer({ ...testConfig(root), logLevel: "debug" });
    try {
      expect(app.log.level).toBe("debug");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("redacts query strings and fragments from request log URLs", () => {
    const serialized = serializeRequestForLog({
      method: "GET",
      url: "/api/local-web/tab-id/proxy/redirect-external?token=abc&secret=value#frag",
      hostname: "localhost",
      ip: "127.0.0.1",
      socket: { remotePort: 12345 },
    } as never);
    const absolute = serializeRequestForLog({
      method: "GET",
      url: "https://example.com/dashboard?access_token=abc#frag",
      hostname: "example.com",
      ip: "127.0.0.1",
      socket: {},
    } as never);

    expect(serialized).toEqual({
      method: "GET",
      url: "/api/local-web/tab-id/proxy/redirect-external",
      host: "localhost",
      remoteAddress: "127.0.0.1",
      remotePort: 12345,
    });
    expect(JSON.stringify(serialized)).not.toContain("token=abc");
    expect(JSON.stringify(serialized)).not.toContain("secret=value");
    expect(JSON.stringify(serialized)).not.toContain("#frag");
    expect(absolute.url).toBe("https://example.com/dashboard");
    expect(JSON.stringify(absolute)).not.toContain("access_token=abc");
  });

  it("admits HTTP and WebSocket requests only through the configured Host and Origin set", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-origin-admission-"));
    const config = {
      ...testConfig(root),
      trustedOrigins: [
        "http://127.0.0.1:3001",
        "https://cloudx.example.com",
        "http://localhost:5173",
      ],
    };
    const app = await buildServer(config);
    let allowedClient: WebSocket | undefined;
    let blockedClient: WebSocket | undefined;
    try {
      const blockedHttp = await app.inject({
        method: "DELETE",
        url: "/api/notifications",
        headers: {
          host: "attacker.example:3001",
          origin: "http://attacker.example:3001",
          forwarded: "host=cloudx.example.com;proto=https",
          "x-forwarded-host": "cloudx.example.com",
          "x-forwarded-proto": "https",
        },
      });
      expect(blockedHttp.statusCode).toBe(403);
      expect(blockedHttp.json()).toEqual({ error: "Forbidden" });

      const passwordReference = "ssh-registration-11111111-2222-4333-8444-555555555555";
      const blockedPassword = await app.inject({
        method: "PUT",
        url: `/api/hardware/ssh-passwords/${passwordReference}`,
        headers: { host: "127.0.0.1:3001", origin: "http://attacker.example:3001" },
        payload: { password: "origin-admission-fixture" },
      });
      expect(blockedPassword.statusCode).toBe(403);
      expect(blockedPassword.json()).toEqual({ error: "Forbidden" });
      const stagedPassword = await app.inject({
        method: "PUT",
        url: `/api/hardware/ssh-passwords/${passwordReference}`,
        headers: { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001" },
        payload: { password: "origin-admission-fixture" },
      });
      expect(stagedPassword.statusCode).toBe(200);
      expect(stagedPassword.json()).toEqual({ credentialRefId: passwordReference });
      const secrets = await fs.readFile(path.join(root, "secrets/config-secrets.json"), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
      expect(secrets).not.toContain("origin-admission-fixture");

      for (const headers of [
        { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001" },
        { host: "cloudx.example.com", origin: "https://cloudx.example.com" },
        { host: "127.0.0.1:3001", origin: "http://localhost:5173" },
      ]) {
        const response = await app.inject({ method: "DELETE", url: "/api/notifications", headers });
        expect(response.statusCode).toBe(200);
      }

      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP server address.");
      const url = `ws://127.0.0.1:${address.port}/ws/workspace`;

      const blockedError = new Promise<Error>((resolve) => {
        blockedClient = new WebSocket(url, {
          headers: {
            host: "attacker.example:3001",
            origin: "http://attacker.example:3001",
            forwarded: "host=cloudx.example.com;proto=https",
            "x-forwarded-host": "cloudx.example.com",
            "x-forwarded-proto": "https",
          },
        });
        blockedClient.once("error", resolve);
      });
      await expect(blockedError).resolves.toMatchObject({
        message: expect.stringContaining("403"),
      });
      blockedClient = undefined;

      await new Promise<void>((resolve, reject) => {
        allowedClient = new WebSocket(url, {
          headers: { host: "cloudx.example.com", origin: "https://cloudx.example.com" },
        });
        allowedClient.once("open", resolve);
        allowedClient.once("error", reject);
      });
    } finally {
      blockedClient?.terminate();
      allowedClient?.terminate();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("admits an explicit all-IPv4 listener only through its configured LAN origin", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-lan-origin-admission-"));
    const config = {
      ...testConfig(root),
      ...loadConfig({
        HOME: root,
        CLOUDX_ALLOWED_ROOTS: root,
        CLOUDX_DATA_DIR: path.join(root, ".cloudx"),
        CLOUDX_HOST: "0.0.0.0",
        CLOUDX_TRUSTED_ORIGINS: "http://192.0.2.10:3001",
        CLOUDX_APP_SERVER_ENABLED: "false",
      } as NodeJS.ProcessEnv),
      webDistDir: path.join(root, "missing-web-dist"),
    };
    const app = await buildServer(config);
    try {
      await app.listen({ host: config.host, port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP server address.");
      const requestStatus = (host: string, origin?: string) => new Promise<number>((resolve, reject) => {
        const request = http.request({
          host: "127.0.0.1",
          port: address.port,
          method: "DELETE",
          path: "/api/notifications",
          headers: origin ? { host, origin } : { host },
        }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        });
        request.on("error", reject);
        request.end();
      });

      await expect(requestStatus("127.0.0.1:3001")).resolves.toBe(200);
      await expect(requestStatus("192.0.2.10:3001", "http://192.0.2.10:3001")).resolves.toBe(200);
      await expect(requestStatus("192.0.2.11:3001", "http://192.0.2.11:3001")).resolves.toBe(403);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("treats explicit default-port Host authorities as equivalent without double-bracketing IPv6", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-default-port-origin-"));
    const config = {
      ...testConfig(root),
      trustedOrigins: ["http://127.0.0.1", "https://cloudx.example.com", "http://[::1]"],
    };
    const app = await buildServer(config);
    const clients: WebSocket[] = [];
    try {
      for (const { host, origin } of [
        { host: "127.0.0.1", origin: "http://127.0.0.1" },
        { host: "127.0.0.1:80", origin: "http://127.0.0.1" },
        { host: "cloudx.example.com", origin: "https://cloudx.example.com" },
        { host: "cloudx.example.com:443", origin: "https://cloudx.example.com" },
        { host: "[::1]", origin: "http://[::1]" },
        { host: "[::1]:80", origin: "http://[::1]" },
      ]) {
        const response = await app.inject({ method: "DELETE", url: "/api/notifications", headers: { host, origin } });
        expect(response.statusCode, host).toBe(200);
      }
      for (const host of ["[::1]:81", "other.example.com", "127.0.0.2:80"]) {
        const response = await app.inject({ method: "DELETE", url: "/api/notifications", headers: { host } });
        expect(response.statusCode, host).toBe(403);
      }

      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      const url = `ws://127.0.0.1:${address.port}/ws/workspace`;
      for (const { host, origin } of [
        { host: "127.0.0.1:80", origin: "http://127.0.0.1" },
        { host: "cloudx.example.com:443", origin: "https://cloudx.example.com" },
        { host: "[::1]:80", origin: "http://[::1]" },
      ]) {
        const client = new WebSocket(url, { headers: { host, origin } });
        clients.push(client);
        await expect(readWebSocketJson(client)).resolves.toMatchObject({ type: "workspace" });
      }
      for (const host of ["[::1]:81", "other.example.com"]) {
        const client = new WebSocket(url, { headers: { host } });
        clients.push(client);
        await expect(new Promise<Error>((resolve) => client.once("error", resolve))).resolves.toMatchObject({
          message: expect.stringContaining("403"),
        });
      }
    } finally {
      for (const client of clients) client.terminate();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("parses terminal websocket control messages from all ws text RawData shapes", () => {
    const input = JSON.stringify({ type: "input", data: "echo ok\n" });
    const resize = JSON.stringify({ type: "resize", cols: 120, rows: 32 });

    expect(parseTerminalControlMessage(Buffer.from(input), false)).toEqual({
      type: "input",
      data: "echo ok\n",
    });
    expect(
      parseTerminalControlMessage(
        [Buffer.from(input.slice(0, 12)), Buffer.from(input.slice(12))],
        false,
      ),
    ).toEqual({ type: "input", data: "echo ok\n" });
    expect(
      parseTerminalControlMessage(
        new TextEncoder().encode(resize).buffer,
        false,
      ),
    ).toEqual({ type: "resize", cols: 120, rows: 32 });
    expect(
      parseTerminalControlMessage(Buffer.from(input), true),
    ).toBeUndefined();
  });

  it("refuses terminal output once the websocket queued-byte budget is exhausted", () => {
    const send = vi.fn();
    const onError = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: TERMINAL_WS_MAX_BUFFERED_BYTES,
      send,
    } as unknown as WebSocket;

    expect(
      new TerminalWebSocketSender(socket, 0, onError).sendLive("more output"),
    ).toBe(false);

    expect(send).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("buffered output exceeded"),
      }),
    );
  });

  it("serializes replay output exactly within the raw-byte-derived ceiling", () => {
    const cases = [
      'quote " and backslash \\',
      "ansi \u001b[31mred\u001b[0m",
      "line one\nline two\r\t",
      "\u0000\u0001\u001f",
      "🙂漢字",
      'mixed \u0000\u001b\\"🙂\n',
    ];

    for (const data of cases) {
      const serializedFrames: string[] = [];
      const onError = vi.fn();
      const socket = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: (serialized: string, callback: (error?: Error) => void) => {
          serializedFrames.push(serialized);
          callback();
        },
      } as unknown as WebSocket;
      const rawByteLimit = Buffer.byteLength(data, "utf8");

      expect(
        new TerminalWebSocketSender(socket, rawByteLimit, onError).sendReplay(data),
      ).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      expect(JSON.parse(serializedFrames[0]!)).toEqual({ type: "data", data });
      expect(Buffer.byteLength(serializedFrames[0]!, "utf8")).toBeLessThanOrEqual(
        terminalReplaySerializedByteLimit(rawByteLimit),
      );
    }
  });

  it("sends an independently bounded screen snapshot with its dimensions even when empty", () => {
    for (const data of ["", "\x1b[?1049h\x1b[?1h\x1b[?2004hretained application"]) {
      const send = vi.fn((_message: string, complete: () => void) => complete());
      const onError = vi.fn();
      const socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send } as unknown as WebSocket;
      const sender = new TerminalWebSocketSender(socket, 0, onError);

      expect(sender.sendReplay(data, { cols: 100, rows: 30 })).toBe(true);
      expect(JSON.parse(send.mock.calls[0]![0])).toEqual({ type: "screen", data, cols: 100, rows: 30 });
      expect(onError).not.toHaveBeenCalled();
      expect(sender.sendLive("continuation")).toBe(true);
    }
  });

  it.each(["pending", "settled", "invalidated"] as const)("never reuses a %s replay token", (state) => {
    const callbacks: Array<(error?: Error) => void> = [];
    const send = vi.fn((_serialized: string, callback: (error?: Error) => void) => callbacks.push(callback));
    const error = vi.fn();
    const socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send } as unknown as WebSocket;
    const sender = new TerminalWebSocketSender(socket, 100, error);
    expect(sender.sendReplay("retained")).toBe(true);
    if (state === "settled") callbacks[0]!();
    if (state === "invalidated") sender.invalidate();
    expect(sender.sendReplay("retained")).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    callbacks[0]!();
    callbacks[0]!(new Error("duplicate completion"));
    expect(sender.sendReplay("retained")).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("derives the exact worst-case replay ceiling and rejects unsafe arithmetic", () => {
    expect(terminalReplaySerializedByteLimit(TERMINAL_WS_MAX_BUFFERED_BYTES)).toBe(6_291_481);
    expect(() => terminalReplaySerializedByteLimit(-1)).toThrow(/non-negative safe integer/);
    expect(() => terminalReplaySerializedByteLimit(Number.MAX_SAFE_INTEGER)).toThrow(/safe integer capacity/);
    for (const limit of [0.5, NaN, Infinity, -Infinity]) {
      expect(() => terminalReplaySerializedByteLimit(limit)).toThrow(/non-negative safe integer/);
    }
    const largestSerializedRawLimit = Math.floor((Number.MAX_SAFE_INTEGER - 25) / 6);
    expect(() => terminalReplaySerializedByteLimit(largestSerializedRawLimit)).toThrow(/frame exceeds safe integer capacity/);
    expect(terminalReplaySerializedByteLimit(largestSerializedRawLimit - 2)).toBeLessThan(Number.MAX_SAFE_INTEGER - 10);
  });

  it("rejects replay data above its raw UTF-8 limit before websocket send", () => {
    const send = vi.fn();
    const onError = vi.fn();
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send,
    } as unknown as WebSocket;

    expect(
      new TerminalWebSocketSender(socket, 3, onError).sendReplay("🙂"),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("raw output exceeded") }),
    );
  });

  it("parses voice audio websocket control messages from all ws text RawData shapes", () => {
    const start = JSON.stringify({
      type: "start",
      clientContext: { activePaneId: "pane-1" },
    });
    const end = JSON.stringify({ type: "end" });

    expect(parseVoiceAudioControlMessage(Buffer.from(start))).toEqual({
      type: "start",
      clientContext: { activePaneId: "pane-1" },
    });
    expect(
      parseVoiceAudioControlMessage([
        Buffer.from(start.slice(0, 13)),
        Buffer.from(start.slice(13)),
      ]),
    ).toEqual({
      type: "start",
      clientContext: { activePaneId: "pane-1" },
    });
    expect(
      parseVoiceAudioControlMessage(new TextEncoder().encode(end).buffer),
    ).toEqual({ type: "end", clientContext: undefined });
  });

  it("exposes server-backed workspace windows", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const initial = await app.inject({
        method: "GET",
        url: "/api/workspace",
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().windows).toHaveLength(1);

      const created = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { name: "Feature", defaultCwd: root },
      });
      expect(created.statusCode).toBe(201);
      const windowId = created.json().activeWindowId as string;
      expect(
        created
          .json()
          .windows.find((window: { id: string }) => window.id === windowId),
      ).toMatchObject({ name: "Feature", defaultCwd: root });

      const generatedProject = path.join(root, "generated-project");
      const generated = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: {
          name: "Generated",
          defaultCwd: generatedProject,
          createDirectory: true,
        },
      });
      expect(generated.statusCode).toBe(201);
      await expect(
        fs.stat(generatedProject).then((stat) => stat.isDirectory()),
      ).resolves.toBe(true);
      expect(
        generated
          .json()
          .windows.find(
            (window: { name: string }) => window.name === "Generated",
          ),
      ).toMatchObject({ defaultCwd: generatedProject });

      const renamed = await app.inject({
        method: "PATCH",
        url: `/api/windows/${windowId}`,
        payload: { name: "Feature A" },
      });
      expect(renamed.statusCode).toBe(200);
      expect(
        renamed
          .json()
          .windows.find((window: { id: string }) => window.id === windowId),
      ).toMatchObject({ name: "Feature A" });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed workspace window requests before store updates", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-route-validation-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const createSpy = vi.spyOn(services.workspace!, "createWindow");
    const updateSpy = vi.spyOn(services.workspace!, "updateWindow");
    const app = await buildServer(config, services);
    try {
      const nullCreate = await app.inject({
        method: "POST",
        url: "/api/windows",
        headers: { "content-type": "application/json" },
        payload: "null",
      });
      expect(nullCreate.statusCode).toBe(400);
      expect(nullCreate.json().message).toBe("Request body must be an object.");

      const malformedName = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { name: 42 },
      });
      expect(malformedName.statusCode).toBe(400);
      expect(malformedName.json().message).toBe("name must be a string.");

      const malformedCwd = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { defaultCwd: false },
      });
      expect(malformedCwd.statusCode).toBe(400);
      expect(malformedCwd.json().message).toBe("defaultCwd must be a string.");

      const malformedCreateDirectory = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { createDirectory: "yes" },
      });
      expect(malformedCreateDirectory.statusCode).toBe(400);
      expect(malformedCreateDirectory.json().message).toBe(
        "createDirectory must be a boolean.",
      );

      const malformedMetadata = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { pluginMetadata: [] },
      });
      expect(malformedMetadata.statusCode).toBe(400);
      expect(malformedMetadata.json().message).toBe(
        "pluginMetadata must be an object.",
      );

      const malformedUpdateName = await app.inject({
        method: "PATCH",
        url: "/api/windows/window-missing",
        payload: { name: null },
      });
      expect(malformedUpdateName.statusCode).toBe(400);
      expect(malformedUpdateName.json().message).toBe("name must be a string.");

      const emptyUpdateName = await app.inject({
        method: "PATCH",
        url: "/api/windows/window-missing",
        payload: { name: "   " },
      });
      expect(emptyUpdateName.statusCode).toBe(400);
      expect(emptyUpdateName.json().message).toBe(
        "name must be a non-empty string.",
      );

      const malformedLayout = await app.inject({
        method: "PATCH",
        url: "/api/windows/window-missing",
        payload: { layout: { root: { type: "pane" }, activePaneId: "pane-1" } },
      });
      expect(malformedLayout.statusCode).toBe(400);
      expect(malformedLayout.json().message).toBe(
        "layout must be a usable tab layout.",
      );

      const malformedPatchMetadata = await app.inject({
        method: "PATCH",
        url: "/api/windows/window-missing",
        payload: {
          pluginMetadata: { [RULES_SKILLS_PLUGIN_ID]: "default-codex" },
        },
      });
      expect(malformedPatchMetadata.statusCode).toBe(400);
      expect(malformedPatchMetadata.json().message).toBe(
        `pluginMetadata.${RULES_SKILLS_PLUGIN_ID} must be an object or null.`,
      );

      expect(createSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("maps stale tab placement targets to stable workspace precondition responses", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-tab-placement-preconditions-"),
    );
    const app = await buildServer(testConfig(root));
    try {
      const workspace = (
        await app.inject({ method: "GET", url: "/api/workspace" })
      ).json();
      const window = workspace.windows[0] as {
        id: string;
        layout: { activePaneId: string };
      };
      const missingWindow = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: {
          pluginId: "standard-terminal",
          cwd: root,
          windowId: "missing-window",
          paneId: window.layout.activePaneId,
        },
      });
      const stalePane = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: {
          pluginId: "standard-terminal",
          cwd: root,
          windowId: window.id,
          paneId: "removed-pane",
        },
      });
      const hookMissingWindow = await app.inject({
        method: "POST",
        url: "/api/hooks/workspace.tabs.create",
        payload: {
          input: {
            pluginId: "standard-terminal",
            cwd: root,
            windowId: "missing-window",
            paneId: window.layout.activePaneId,
          },
        },
      });
      const hookStalePane = await app.inject({
        method: "POST",
        url: "/api/hooks/workspace.tabs.create",
        payload: {
          input: {
            pluginId: "standard-terminal",
            cwd: root,
            windowId: window.id,
            paneId: "removed-pane",
          },
        },
      });

      expect(missingWindow.statusCode).toBe(404);
      expect(missingWindow.json()).toMatchObject({
        code: "WORKSPACE_WINDOW_NOT_FOUND",
        message: "Unknown workspace window: missing-window",
      });
      expect(stalePane.statusCode).toBe(409);
      expect(stalePane.json()).toMatchObject({
        code: "WORKSPACE_PANE_CONFLICT",
        message: `Workspace pane removed-pane is not available in window ${window.id}.`,
      });
      expect(hookMissingWindow.statusCode).toBe(404);
      expect(hookMissingWindow.json()).toMatchObject({
        code: "WORKSPACE_WINDOW_NOT_FOUND",
      });
      expect(hookStalePane.statusCode).toBe(409);
      expect(hookStalePane.json()).toMatchObject({
        code: "WORKSPACE_PANE_CONFLICT",
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed layout template requests before workspace changes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-template-route-validation-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const createSpy = vi.spyOn(services.workspace!, "createTemplate");
    const applySpy = vi.spyOn(
      services.workspaceCommands!,
      "applyLayoutTemplate",
    );
    const updateSpy = vi.spyOn(services.workspace!, "updateTemplate");
    const app = await buildServer(config, services);
    try {
      const emptyCreate = await app.inject({
        method: "POST",
        url: "/api/layout-templates",
      });
      expect(emptyCreate.statusCode).toBe(400);
      expect(emptyCreate.json().message).toBe(
        "name must be a non-empty string.",
      );

      const malformedName = await app.inject({
        method: "POST",
        url: "/api/layout-templates",
        payload: { name: 42, basePath: root },
      });
      expect(malformedName.statusCode).toBe(400);
      expect(malformedName.json().message).toBe(
        "name must be a non-empty string.",
      );

      const malformedBasePath = await app.inject({
        method: "POST",
        url: "/api/layout-templates",
        payload: { name: "Template", basePath: false },
      });
      expect(malformedBasePath.statusCode).toBe(400);
      expect(malformedBasePath.json().message).toBe(
        "basePath must be a non-empty string.",
      );

      const malformedApply = await app.inject({
        method: "POST",
        url: "/api/layout-templates/template-missing/apply",
        payload: { projectPath: null },
      });
      expect(malformedApply.statusCode).toBe(400);
      expect(malformedApply.json().message).toBe(
        "projectPath must be a non-empty string.",
      );

      const malformedApplyWindow = await app.inject({
        method: "POST",
        url: "/api/layout-templates/template-missing/apply",
        payload: { projectPath: root, windowId: false },
      });
      expect(malformedApplyWindow.statusCode).toBe(400);
      expect(malformedApplyWindow.json().message).toBe(
        "windowId must be a string.",
      );

      const malformedUpdate = await app.inject({
        method: "PATCH",
        url: "/api/layout-templates/template-missing",
        payload: { name: null },
      });
      expect(malformedUpdate.statusCode).toBe(400);
      expect(malformedUpdate.json().message).toBe("name must be a string.");

      const emptyUpdate = await app.inject({
        method: "PATCH",
        url: "/api/layout-templates/template-missing",
        payload: { name: "   " },
      });
      expect(emptyUpdate.statusCode).toBe(400);
      expect(emptyUpdate.json().message).toBe(
        "name must be a non-empty string.",
      );

      expect(createSpy).not.toHaveBeenCalled();
      expect(applySpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("routes direct and hook layout-template applications through the same workspace command owner", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-template-command-owner-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const window = services.workspace!.getActiveWindow();
    const apply = vi
      .spyOn(services.workspaceCommands!, "applyLayoutTemplate")
      .mockResolvedValue({ window });
    const app = await buildServer(config, services);
    try {
      const direct = await app.inject({
        method: "POST",
        url: "/api/layout-templates/template-direct/apply",
        payload: { projectPath: root, name: "Direct" },
      });
      const hook = await app.inject({
        method: "POST",
        url: "/api/hooks/workspace.layoutTemplates.apply",
        payload: {
          input: {
            templateId: "template-hook",
            projectPath: root,
            windowId: window.id,
            name: "Hook",
          },
        },
      });

      expect(direct.statusCode).toBe(201);
      expect(hook.statusCode).toBe(200);
      expect(apply).toHaveBeenNthCalledWith(1, "template-direct", {
        projectPath: root,
        windowId: undefined,
        name: "Direct",
      });
      expect(apply).toHaveBeenNthCalledWith(2, "template-hook", {
        projectPath: root,
        windowId: window.id,
        name: "Hook",
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("searches workspace windows by local context", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-search-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { name: "Server Routes", defaultCwd: root },
      });
      const result = await app.inject({
        method: "POST",
        url: "/api/windows/search-context",
        payload: { query: "routes" },
      });

      expect(result.statusCode).toBe(200);
      expect(result.json().matches[0].window.name).toBe("Server Routes");

      const defaultSearch = await app.inject({
        method: "POST",
        url: "/api/windows/search-context",
      });
      expect(defaultSearch.statusCode).toBe(200);
      expect(defaultSearch.json().matches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            window: expect.objectContaining({ name: "Server Routes" }),
          }),
        ]),
      );

      const malformedSearch = await app.inject({
        method: "POST",
        url: "/api/windows/search-context",
        payload: { query: null },
      });
      expect(malformedSearch.statusCode).toBe(400);
      expect(malformedSearch.json().message).toBe("query must be a string.");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("sends the authoritative workspace snapshot first on workspace websocket reconnect", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-ws-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/workspace`, { headers: { host: "localhost" } });

      await expect(readWebSocketJson(client)).resolves.toMatchObject({
        type: "workspace",
        tabs: expect.any(Array),
        activeWindowId: expect.any(String),
        windows: expect.any(Array),
        templates: expect.any(Array),
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects browser websocket handshakes from mismatched origins", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-websocket-origin-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    let allowedClient: WebSocket | undefined;
    let blockedClient: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      const url = `ws://127.0.0.1:${address.port}/ws/workspace`;

      allowedClient = new WebSocket(url, {
        headers: { host: "localhost", Origin: "http://localhost" },
      });
      await expect(readWebSocketJson(allowedClient)).resolves.toMatchObject({
        type: "workspace",
      });

      blockedClient = new WebSocket(url, {
        headers: { host: "localhost", Origin: "https://evil.example" },
      });
      const blockedError = new Promise<Error>((resolve) => {
        blockedClient!.once("error", resolve);
      });

      await expect(blockedError).resolves.toMatchObject({
        message: expect.stringContaining("403"),
      });
      blockedClient = undefined;
    } finally {
      allowedClient?.close();
      blockedClient?.terminate();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("contains workspace websocket state failures and delivers later snapshots", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-ws-state-error-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const originalState = services.workspace!.state.bind(services.workspace!);
    vi.spyOn(services.workspace!, "state")
      .mockRejectedValueOnce(new Error("workspace state failed"))
      .mockImplementation(originalState);
    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/workspace`, { headers: { host: "localhost" } });
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });

      const nextMessage = readWebSocketJson(client);
      const created = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { name: "Recovered", defaultCwd: root },
      });

      expect(created.statusCode).toBe(201);
      await expect(nextMessage).resolves.toMatchObject({
        type: "workspace",
        windows: expect.arrayContaining([
          expect.objectContaining({ name: "Recovered" }),
        ]),
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps workspace snapshots reachable and notifies when persistence is degraded", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-workspace-degraded-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const workspaceFile = (
      services.workspace! as unknown as {
        workspaceFile: { write(value: unknown): Promise<void> };
      }
    ).workspaceFile;
    const originalWrite = workspaceFile.write.bind(workspaceFile);
    workspaceFile.write = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
      )
      .mockImplementation(originalWrite);
    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/workspace`, { headers: { host: "localhost" } });
      await readWebSocketJson(client);

      const notificationMessage = readWebSocketJsonMatching(
        client,
        (message) => message.type === "notification",
      );
      const workspaceMessage = readWebSocketJsonMatching(
        client,
        (message) => message.type === "workspace",
      );
      const created = await app.inject({
        method: "POST",
        url: "/api/windows",
        payload: { name: "Still Live", defaultCwd: root },
      });

      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        windows: expect.arrayContaining([
          expect.objectContaining({ name: "Still Live" }),
        ]),
        persistence: expect.arrayContaining([
          expect.objectContaining({
            name: "Workspace layout",
            state: "degraded",
            code: "ENOSPC",
          }),
        ]),
      });
      await expect(notificationMessage).resolves.toMatchObject({
        type: "notification",
        notification: {
          level: "warning",
          title: "Workspace layout is not being saved",
        },
      });
      await expect(workspaceMessage).resolves.toMatchObject({
        type: "workspace",
        windows: expect.arrayContaining([
          expect.objectContaining({ name: "Still Live" }),
        ]),
        persistence: expect.arrayContaining([
          expect.objectContaining({ state: "degraded", code: "ENOSPC" }),
        ]),
      });
    } finally {
      workspaceFile.write = originalWrite;
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["ENOSPC", "EDQUOT"])("requires durable workspace persistence after an earlier %s layout PATCH", async (code) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-workspace-durable-route-"));
    const config = { ...testConfig(root), logLevel: "silent" as const, automationStartDisabled: true };
    const services = buildServices(config);
    const store = services.workspace!;
    const window = await store.createWindow({ name: "Saved", defaultCwd: root });
    const layout: TabLayoutState = {
      root: {
        type: "split", id: "split-1", direction: "row", sizes: [50, 50],
        children: [window.layout.root, { type: "pane", pane: { id: "pane-2", tabIds: [] } }]
      },
      activePaneId: window.layout.activePaneId
    };
    const workspaceFile = (store as unknown as { workspaceFile: { write(value: unknown): Promise<void> } }).workspaceFile;
    const originalWrite = workspaceFile.write.bind(workspaceFile);
    const app = await buildServer(config, services);
    workspaceFile.write = vi.fn().mockRejectedValue(Object.assign(new Error("Workspace storage is full."), { code }));
    try {
      const autosave = await app.inject({ method: "PATCH", url: `/api/windows/${window.id}`, payload: { layout } });
      expect(autosave.statusCode).toBe(200);
      expect(autosave.json().persistence).toContainEqual(expect.objectContaining({ name: "Workspace layout", state: "degraded", code }));

      const failedSave = await app.inject({ method: "POST", url: "/api/workspace/persist" });
      expect(failedSave.statusCode).toBe(500);
      expect(failedSave.json().message).toBe("Workspace storage is full.");
      expect(store.getWindow(window.id).layout).toEqual(layout);
      expect(new WorkspaceLayoutStore(config.dataDir, services.pathPolicy).getWindow(window.id).layout).toEqual(window.layout);

      workspaceFile.write = originalWrite;
      const saved = await app.inject({ method: "POST", url: "/api/workspace/persist" });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ ok: true });
      expect(store.persistenceStatus()).toMatchObject({ state: "available" });
      expect(new WorkspaceLayoutStore(config.dataDir, services.pathPolicy).getWindow(window.id).layout).toEqual(layout);
    } finally {
      workspaceFile.write = originalWrite;
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("broadcasts notifications created by the notification hook", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-notifications-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/workspace`, { headers: { host: "localhost" } });
      await readWebSocketJson(client);

      const notificationMessage = readWebSocketJson(client);
      const sent = await app.inject({
        method: "POST",
        url: "/api/hooks/notifications.send",
        payload: {
          input: {
            title: "Build finished",
            body: "Tests passed",
            level: "success",
          },
        },
      });
      expect(sent.statusCode).toBe(200);
      expect(sent.json().result.notification).toMatchObject({
        title: "Build finished",
        body: "Tests passed",
        level: "success",
      });
      await expect(notificationMessage).resolves.toMatchObject({
        type: "notification",
        notification: {
          title: "Build finished",
          body: "Tests passed",
          level: "success",
        },
      });

      const notifications = await app.inject({
        method: "GET",
        url: "/api/notifications",
      });
      expect(notifications.statusCode).toBe(200);
      expect(notifications.json().notifications[0]).toMatchObject({
        title: "Build finished",
        body: "Tests passed",
        level: "success",
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("dismisses notifications from the server history", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-notifications-dismiss-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const first = await app.inject({
        method: "POST",
        url: "/api/hooks/notifications.send",
        payload: { input: { title: "First" } },
      });
      const second = await app.inject({
        method: "POST",
        url: "/api/hooks/notifications.send",
        payload: { input: { title: "Second" } },
      });
      const firstNotification = first.json().result.notification as {
        id: string;
      };
      const secondNotification = second.json().result.notification as {
        id: string;
      };

      const dismissed = await app.inject({
        method: "DELETE",
        url: `/api/notifications/${encodeURIComponent(secondNotification.id)}`,
      });
      expect(dismissed.statusCode).toBe(200);
      expect(dismissed.json().notifications).toEqual([
        expect.objectContaining({ id: firstNotification.id, title: "First" }),
      ]);

      const afterSingleDismiss = await app.inject({
        method: "GET",
        url: "/api/notifications",
      });
      expect(
        afterSingleDismiss
          .json()
          .notifications.map(
            (notification: { title: string }) => notification.title,
          ),
      ).toEqual(["First"]);

      const missing = await app.inject({
        method: "DELETE",
        url: "/api/notifications/missing",
      });
      expect(missing.statusCode).toBe(404);

      const dismissedAll = await app.inject({
        method: "DELETE",
        url: "/api/notifications",
      });
      expect(dismissedAll.statusCode).toBe(200);
      expect(dismissedAll.json().notifications).toEqual([]);

      const afterDismissAll = await app.inject({
        method: "GET",
        url: "/api/notifications",
      });
      expect(afterDismissAll.json().notifications).toEqual([]);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails notification routes clearly when the notification service is not wired", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-notifications-missing-service-"),
    );
    const config = testConfig(root);
    const registry = new PluginRegistry();
    const pathPolicy = new PathPolicy([root]);
    const workspace = new WorkspaceLayoutStore(config.dataDir, pathPolicy);
    const app = await buildServer(config, {
      plugins: registry,
      sessions: new SessionStore(
        registry,
        pathPolicy,
        new TabContextService(config.dataDir),
        { getPluginConfig: () => ({}) },
        workspace,
      ),
      pathPolicy,
      voice: {},
      asr: {},
      workspace,
      hooks: new HookRegistry(),
    } as AppServices);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/notifications",
      });

      expect(response.statusCode).toBe(500);
      expect(response.json().message).toBe(
        "Notifications service is not available.",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("broadcasts automation run updates on the workspace websocket", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-automation-ws-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/workspace`, { headers: { host: "localhost" } });
      await readWebSocketJson(client);
      const groups = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      const group = groups.json().groups[0];

      const nextMessage = readWebSocketJson(client);
      const run = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/test-run`,
        payload: {
          payload: {
            eventId: "event-1",
            folderName: "feature-a",
            branchName: "feature/a",
            mode: "new_branch",
            path: root,
            projectDir: root,
          },
        },
      });

      expect(run.statusCode).toBe(200);
      await expect(nextMessage).resolves.toMatchObject({
        type: "automation-runs",
        runs: [expect.objectContaining({ groupId: group.id })],
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("disposes long-lived services on server close", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-server-dispose-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const disposeVoice = vi.spyOn(services.voice, "dispose");
    const disposeAutomation = vi.spyOn(services.automation!, "dispose");
    const app = await buildServer(config, services);

    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(disposeAutomation).toHaveBeenCalledTimes(1);
    expect(disposeVoice).toHaveBeenCalledTimes(1);
  });

  it("runs one ordered two-phase shutdown across preClose and onClose", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-server-dispose-order-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const services = buildServices(testConfig(root));
    const disposeJiraOwner = services.jiraPolling!.dispose.bind(services.jiraPolling);
    // Restoration is a startup barrier. Gate the final owner write below so
    // shutdown must drain it before disposing sessions.
    await services.forge!.dashboard();
    const disposeForgeOwner = vi.fn(services.forge!.dispose.bind(services.forge));
    const disposeAutomationOwner = services.automation!.dispose.bind(services.automation);
    const forgeWriteStarted = deferred<void>();
    const releaseForgeWrite = deferred<void>();
    const events: string[] = [];
    const writePluginData = services.pluginData!.write.bind(services.pluginData);
    const writes = vi.spyOn(services.pluginData!, "write").mockImplementation(async (pluginId, value) => {
      if (pluginId === "forge") {
        forgeWriteStarted.resolve(undefined);
        await releaseForgeWrite.promise;
      }
      await writePluginData(pluginId, value);
      if (pluginId === "forge") events.push("forge:persisted");
    });
    const jiraRelease = deferred<void>();
    const forgeRelease = deferred<void>();
    const sessionRelease = deferred<void>();
    const automationRelease = deferred<void>();
    const documentationRelease = deferred<void>();
    const voiceRelease = deferred<void>();
    services.jiraPolling = {
      dispose: vi.fn(async () => {
        events.push("jira:start");
        await jiraRelease.promise;
        events.push("jira:final-event");
        events.push("jira:end");
      })
    } as unknown as NonNullable<AppServices["jiraPolling"]>;
    const disposeForge = vi.spyOn(services.forge!, "dispose").mockImplementation(async () => {
      events.push("forge:start");
      await forgeRelease.promise;
      await disposeForgeOwner();
      events.push("forge:end");
    });
    vi.spyOn(services.automation!, "beginShutdown").mockImplementation(() => {
      events.push("automation:begin");
    });
    vi.spyOn(services.automation!, "dispose").mockImplementation(async () => {
      events.push("automation:dispose:start");
      await automationRelease.promise;
      events.push("automation:dispose:end");
    });
    vi.spyOn(services.voice, "beginShutdown").mockImplementation(() => {
      events.push("voice:begin");
    });
    vi.spyOn(services.voice, "dispose").mockImplementation(async () => {
      events.push("voice:start");
      await voiceRelease.promise;
      events.push("voice:end");
    });
    vi.spyOn(services.sessions, "dispose").mockImplementation(async () => {
      events.push("sessions:start");
      await sessionRelease.promise;
      events.push("sessions:end");
    });
    (services.documentationIngestQueue as unknown as { dispose(): Promise<void> }).dispose = vi.fn(async () => {
      events.push("documentation:start");
      await documentationRelease.promise;
      events.push("documentation:end");
    });
    vi.spyOn(services.workspace!, "onPersistenceStatusChange").mockReturnValue(() => {
      events.push("notifications:workspace");
    });
    vi.spyOn(services.automation!, "onPersistenceStatusChange").mockReturnValue(() => {
      events.push("notifications:automation");
    });
    const app = await buildServer(testConfig(root), services);
    let cleanup: Promise<void> | undefined;
    const cleanUpFixture = async () => {
      await app.close();
      await disposeJiraOwner();
      await disposeAutomationOwner();
      await fs.rm(root, { recursive: true, force: true });
    };
    onTestFinished(async () => {
      jiraRelease.resolve(undefined);
      forgeRelease.resolve(undefined);
      sessionRelease.resolve(undefined);
      automationRelease.resolve(undefined);
      documentationRelease.resolve(undefined);
      voiceRelease.resolve(undefined);
      releaseForgeWrite.resolve(undefined);
      try {
        await (cleanup ??= cleanUpFixture());
      } finally {
        writes.mockRestore();
        vi.useRealTimers();
      }
    });

    await vi.advanceTimersByTimeAsync(2_000);

    let closed = false;
    const close = app.close().then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(["jira:start", "forge:start", "documentation:start", "voice:start"])));
    expect(events).not.toContain("sessions:start");
    expect(events).not.toContain("automation:begin");
    expect(events).not.toContain("automation:dispose:start");
    expect(closed).toBe(false);

    forgeRelease.resolve(undefined);
    await vi.waitFor(() => expect(disposeForgeOwner).toHaveBeenCalledTimes(1));
    await forgeWriteStarted.promise;
    expect(writes).toHaveBeenCalledWith("forge", []);
    expect(await services.pluginData!.read("forge")).toEqual([]);
    expect(events).not.toContain("forge:end");
    expect(events).not.toContain("sessions:start");
    expect(closed).toBe(false);
    expect((await fs.stat(root)).isDirectory()).toBe(true);

    releaseForgeWrite.resolve(undefined);
    await vi.waitFor(() => expect(events).toContain("sessions:start"));
    expect(events.indexOf("forge:persisted")).toBeGreaterThan(events.indexOf("forge:start"));
    expect(events.lastIndexOf("forge:persisted")).toBeLessThan(events.indexOf("forge:end"));
    expect(await services.pluginData!.read("forge")).toEqual([]);
    expect(events.indexOf("sessions:start")).toBeGreaterThan(events.indexOf("forge:end"));
    jiraRelease.resolve(undefined);
    sessionRelease.resolve(undefined);
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(["jira:end", "sessions:end"])));
    expect(events).not.toContain("automation:dispose:start");
    documentationRelease.resolve(undefined);
    voiceRelease.resolve(undefined);
    await vi.waitFor(() => expect(events).toContain("automation:begin"));
    await vi.waitFor(() => expect(events).toContain("automation:dispose:start"));
    expect(events.indexOf("automation:begin")).toBeGreaterThan(events.indexOf("jira:final-event"));
    expect(events.indexOf("automation:begin")).toBeGreaterThan(events.indexOf("sessions:end"));
    expect(events.indexOf("automation:begin")).toBeGreaterThan(events.indexOf("documentation:end"));
    expect(events.indexOf("automation:begin")).toBeGreaterThan(events.indexOf("voice:end"));
    expect(events.indexOf("automation:dispose:start")).toBeGreaterThan(events.indexOf("sessions:end"));
    expect(closed).toBe(false);

    automationRelease.resolve(undefined);
    await vi.waitFor(() => expect(events).toContain("automation:dispose:end"));

    await close;
    expect(closed).toBe(true);
    expect(disposeForge).toHaveBeenCalledTimes(1);
    expect(disposeForgeOwner).toHaveBeenCalledTimes(1);

    expect(events.indexOf("notifications:workspace")).toBeGreaterThan(events.indexOf("automation:dispose:end"));
    expect(events.indexOf("notifications:automation")).toBeGreaterThan(events.indexOf("automation:dispose:end"));

    await (cleanup = cleanUpFixture());
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(vi.getTimerCount()).toBe(0);
    const writesAfterCleanup = writes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(writes).toHaveBeenCalledTimes(writesAfterCleanup);
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("drains an admitted plugin hook through terminal automation delivery before unsubscribe", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-server-admitted-hook-close-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const actionStarted = deferred<void>();
    const releaseAction = deferred<void>();
    const events: string[] = [];
    const pluginId = "shutdown-test";
    const triggerId = `${pluginId}.completed`;
    const plugin: WorkspacePlugin = {
      id: pluginId,
      acronym: "SHUT",
      displayName: "Shutdown test",
      description: "Exercises admitted shutdown delivery.",
      panelKind: "terminal",
      creatable: true,
      requiresDirectory: true,
      actions: [{
        name: "finish",
        description: "Finish after shutdown begins.",
        voiceExposed: false,
        automationExposed: true,
        inputSchema: {
          type: "object",
          properties: { eventId: { type: "string" } },
          required: ["eventId"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { emitted: { type: "boolean" } },
          required: ["emitted"],
          additionalProperties: false,
        },
      }],
      createSession(input: CreatePluginSessionInput) {
        return {
          tab: input.tab,
          snapshot: () => ({
            tabId: input.tab.id,
            pluginId: input.tab.pluginId,
            title: input.tab.title,
            cwd: input.tab.cwd,
            status: input.tab.status,
          }),
          voiceContext: () => ({ kind: pluginId, cwd: input.tab.cwd, summary: "Shutdown test session." }),
          handleAction: async (_action, actionInput) => {
            actionStarted.resolve();
            await releaseAction.promise;
            events.push("action:emit");
            await input.app!.emitTrigger(triggerId, { eventId: actionInput.eventId });
            events.push("action:done");
            return { emitted: true };
          },
          stop: () => {
            events.push("session:stop");
          },
        };
      },
      descriptor: () => descriptorFromPlugin(plugin),
    };
    services.plugins.register(plugin);
    const hookId = pluginActionHookId(pluginId, "finish");
    const action = plugin.actions[0]!;
    services.hooks!.register({
      id: hookId,
      owner: { kind: "plugin", pluginId },
      title: "Finish",
      description: action.description,
      exposures: ["automation"],
      inputSchema: action.inputSchema,
      outputSchema: action.outputSchema,
      execute: (input, context) => services.sessions.executePluginHook(pluginId, hookId, action.name, context.targetTabId, input, context.caller, context.signal),
    });
    services.triggers!.register({
      id: triggerId,
      owner: { kind: "plugin", pluginId },
      title: "Shutdown completed",
      description: "Emitted after shutdown admission closes.",
      exposures: ["plugin"],
      payloadSchema: {
        type: "object",
        properties: { eventId: { type: "string" } },
        required: ["eventId"],
        additionalProperties: false,
      },
    });
    await services.automation!.saveGroup({
      id: "shutdown-delivery",
      name: "Shutdown delivery",
      enabled: true,
      graph: {
        schemaVersion: 2,
        nodes: [
          { id: "trigger", typeId: `trigger:${triggerId}`, position: { x: 0, y: 0 } },
          { id: "log", typeId: "primitive:log", position: { x: 200, y: 0 }, config: { message: "done" } },
        ],
        edges: [{
          id: "exec",
          kind: "exec",
          sourceNodeId: "trigger",
          sourcePortId: "exec",
          targetNodeId: "log",
          targetPortId: "exec",
        }],
        variables: [],
      },
    });
    const tab = await services.sessions.createTab({ pluginId, cwd: root });
    const originalAutomationDispose = services.automation!.dispose.bind(services.automation);
    vi.spyOn(services.automation!, "dispose").mockImplementation(async () => {
      await originalAutomationDispose();
      events.push("automation:dispose");
    });
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      releaseAction.resolve();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    const hook = services.hooks!.call(hookId, { eventId: "event-1" }, {
      caller: { kind: "automation" },
      targetTabId: tab.id,
      targetTab: tab,
      activeTabId: tab.id,
    });
    await actionStarted.promise;

    const close = app.close();
    expect(events).not.toContain("session:stop");
    releaseAction.resolve();
    await Promise.all([hook, close]);

    expect(events).toEqual(["action:emit", "action:done", "session:stop", "automation:dispose"]);
    const store = JSON.parse(await fs.readFile(path.join(config.dataDir, "automation.json"), "utf8")) as {
      runs: Array<{ status: string; error?: string }>;
    };
    expect(store.runs).toEqual([expect.objectContaining({ status: "cancelled", error: "Automation service was stopped." })]);
    const history = await fs.readdir(path.join(config.dataDir, "automation-claims", "history"), { recursive: true });
    expect(history.filter((entry) => entry.endsWith(".json"))).toHaveLength(1);
  });

  it("settles every long-lived service disposer when one shutdown path fails", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-server-dispose-failures-"),
    );
    const services = buildServices(testConfig(root));
    const disposeJiraOwner = services.jiraPolling!.dispose.bind(services.jiraPolling);
    const disposeAutomationOwner = services.automation!.dispose.bind(services.automation);
    const disposeAutomation = vi
      .spyOn(services.automation!, "dispose")
      .mockImplementation(() => {
        throw new Error("automation shutdown failed");
      });
    const disposeJira = vi.fn(async () => {
      throw new Error("jira shutdown failed");
    });
    services.jiraPolling = { dispose: disposeJira } as unknown as NonNullable<
      AppServices["jiraPolling"]
    >;
    const disposeVoice = vi
      .spyOn(services.voice, "dispose")
      .mockImplementation(() => {
        throw new Error("voice shutdown failed");
      });
    const disposeSessions = vi
      .spyOn(services.sessions, "dispose")
      .mockImplementation(() => {
        throw new Error("session shutdown failed");
      });
    const disposeDocumentationQueue = vi.fn(async () => {
      throw new Error("documentation shutdown failed");
    });
    (
      services.documentationIngestQueue as unknown as {
        dispose(): Promise<void>;
      }
    ).dispose = disposeDocumentationQueue;
    const unsubscribeWorkspace = vi.fn(() => {
      throw new Error("notification unsubscribe failed");
    });
    const unsubscribeAutomation = vi.fn();
    vi.spyOn(services.workspace!, "onPersistenceStatusChange").mockReturnValue(unsubscribeWorkspace);
    vi.spyOn(services.automation!, "onPersistenceStatusChange").mockReturnValue(unsubscribeAutomation);
    const app = await buildServer(testConfig(root), services);
    onTestFinished(async () => {
      await app.close().catch(() => undefined);
      await disposeJiraOwner();
      await disposeAutomationOwner();
      await fs.rm(root, { recursive: true, force: true });
    });

    let failure: unknown;
    try {
      await app.close();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map((error) => (error as Error).message)).toEqual([
      "documentation shutdown failed",
      "voice shutdown failed",
      "jira shutdown failed",
      "session shutdown failed",
      "automation shutdown failed",
      "notification unsubscribe failed"
    ]);

    expect(disposeAutomation).toHaveBeenCalledTimes(1);
    expect(disposeJira).toHaveBeenCalledTimes(1);
    expect(disposeVoice).toHaveBeenCalledTimes(1);
    expect(disposeSessions).toHaveBeenCalledTimes(1);
    expect(disposeDocumentationQueue).toHaveBeenCalledTimes(1);
    expect(unsubscribeWorkspace).toHaveBeenCalledTimes(1);
    expect(unsubscribeAutomation).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "manual transcript",
      request: { method: "POST" as const, url: "/api/voice/transcript", payload: { transcript: "run" } }
    },
    {
      name: "audio upload",
      request: { method: "POST" as const, url: "/api/voice/audio", headers: { "content-type": "audio/webm" }, payload: Buffer.from("audio") }
    }
  ])("cancels direct $name voice work without a caller signal during close", async ({ request }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-server-voice-close-"));
    const config = testConfig(root);
    const services = buildServices(config);
    let plannerSignal: AbortSignal | undefined;
    const planner: VoicePlanner = {
      async plan(input) {
        plannerSignal = input.signal;
        await new Promise<void>((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true }));
        throw new Error("planner continued after shutdown");
      }
    };
    services.voice = new VoiceController(services.sessions, planner);
    vi.spyOn(services.asr, "transcribe").mockResolvedValue({ text: "run", language: "en", language_probability: 1 });
    const executeVoiceAction = vi.spyOn(services.sessions, "executeVoiceAction");
    const app = await buildServer(config, services);
    const response = app.inject(request);
    await vi.waitFor(() => expect(plannerSignal).toBeDefined());

    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    await expect(response).resolves.toMatchObject({ statusCode: 500 });
    expect(plannerSignal?.aborted).toBe(true);
    expect(executeVoiceAction).not.toHaveBeenCalled();
  });

  it("refreshes runtime indicators when window plugin metadata changes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-window-template-route-"),
    );
    const config = testConfig(root);
    const registry = new PluginRegistry();
    const pathPolicy = new PathPolicy([root]);
    const workspace = new WorkspaceLayoutStore(config.dataDir, pathPolicy);
    const sessions = new SessionStore(
      registry,
      pathPolicy,
      new TabContextService(config.dataDir),
      { getPluginConfig: () => ({}) },
      workspace,
    );
    const refreshRuntimeIndicators = vi
      .spyOn(sessions, "refreshRuntimeIndicators")
      .mockResolvedValue();
    const applyRuntimeContexts = vi
      .spyOn(sessions, "applyRuntimeContexts")
      .mockResolvedValue([]);
    const app = await buildServer(config, {
      plugins: registry,
      sessions,
      pathPolicy,
      voice: {},
      asr: {},
      workspace,
      hooks: new HookRegistry(),
    } as AppServices);
    try {
      const window = await workspace.createWindow({
        name: "Templated",
        defaultCwd: root,
      });
      const response = await app.inject({
        method: "PATCH",
        url: `/api/windows/${window.id}`,
        payload: {
          pluginMetadata: {
            [RULES_SKILLS_PLUGIN_ID]: { selectedTemplateId: "focused" },
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(refreshRuntimeIndicators).toHaveBeenCalledWith(window.id);
      expect(applyRuntimeContexts).toHaveBeenCalledWith(
        expect.any(Function),
        "Applying window rules/skills template changes.",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refreshes runtime indicators without injecting when rules/skills catalog changes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-rules-live-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    await services.pluginContributionsReady;
    const restartTabs = vi
      .spyOn(services.sessions, "restartTabs")
      .mockResolvedValue([]);
    const refreshRuntimeIndicators = vi
      .spyOn(services.sessions, "refreshRuntimeIndicators")
      .mockResolvedValue();
    const applyRuntimeContexts = vi
      .spyOn(services.sessions, "applyRuntimeContexts")
      .mockResolvedValue([]);

    await services.rulesSkills!.saveTemplate({
      id: "focused",
      name: "Focused",
      color: "yellow",
      ruleIds: [],
      skillIds: [],
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(restartTabs).not.toHaveBeenCalled();
    expect(refreshRuntimeIndicators).toHaveBeenCalled();
    expect(applyRuntimeContexts).not.toHaveBeenCalled();
  });

  it("serves the built-in source-grounded writing skill with its resources after startup", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-built-in-writing-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    await services.pluginContributionsReady;

    const response = await app.inject({
      method: "POST",
      url: "/api/hooks/rules-skills.catalog.list",
      payload: { input: {} },
    });

    expect(response.statusCode).toBe(200);
    const store = response.json().result.store;
    expect(store.systemSkills).toContainEqual(expect.objectContaining({
      id: "source-grounded-writing",
      scope: "system",
      instructions: expect.stringContaining("references/evidence-policy.md"),
    }));
    expect(store.skills).not.toContainEqual(expect.objectContaining({ id: "source-grounded-writing" }));
    const skillDir = path.join(config.dataDir, "rules-skills", "system-skills", "source-grounded-writing");
    const schema = JSON.parse(await fs.readFile(path.join(skillDir, "references", "intermediate-schema.json"), "utf8"));
    expect(schema.properties.schema_version).toEqual({ const: 2 });
    for (const resource of [
      "scripts/compile_doc.py",
      "scripts/validate_evidence.py",
      "assets/quarto/source-grounded.css",
      "assets/fixtures/minimal-ir.json",
      "requirements.txt",
      "package-lock.json",
    ]) {
      expect((await fs.stat(path.join(skillDir, resource))).isFile()).toBe(true);
    }
  });

  it("syncs plugin contributions into system rules and skills at startup", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-plugin-skills-"),
    );
    const config = testConfig(root);
    const staleAnswerSkillDir = path.join(
      config.dataDir,
      "rules-skills",
      "system-skills",
      "documentation-answer",
    );
    await fs.mkdir(staleAnswerSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(staleAnswerSkillDir, "SKILL.md"),
      [
        "---",
        'name: "documentation-answer"',
        'description: "Stale answer skill."',
        "---",
        "",
        "# Stale Documentation Answer",
        "",
        "Use documentation.answer instead of documentation.search.",
      ].join("\n"),
      "utf8",
    );
    const services = buildServices(config);
    const applyRuntimeContexts = vi
      .spyOn(services.sessions, "applyRuntimeContexts")
      .mockResolvedValue([]);
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });

    const store = await services.pluginContributionsReady!;

    expect(store.systemRules.map((rule) => rule.id)).toContain(
      "documentation-ingest-evidence",
    );
    expect(store.systemSkills.map((skill) => skill.id)).toContain(
      "documentation-search",
    );
    expect(store.systemSkills.map((skill) => skill.id)).toContain(
      "jira-create-ticket",
    );
    expect(store.systemSkills.map((skill) => skill.id)).not.toContain(
      "documentation-answer",
    );
    const ruleFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-rules",
        "documentation-ingest-evidence.md",
      ),
      "utf8",
    );
    const searchSkillFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-skills",
        "documentation-search",
        "SKILL.md",
      ),
      "utf8",
    );
    const ingestHelperFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-skills",
        "documentation-ingest",
        "scripts",
        "cloudx-doc.mjs",
      ),
      "utf8",
    );
    const archiveHelperFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-skills",
        "documentation-archive-control",
        "scripts",
        "cloudx-doc.mjs",
      ),
      "utf8",
    );
    const jiraSkillFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-skills",
        "jira-create-ticket",
        "SKILL.md",
      ),
      "utf8",
    );
    const jiraHelperFile = await fs.readFile(
      path.join(
        services.rulesSkills!.catalogRoot(),
        "system-skills",
        "jira-create-ticket",
        "scripts",
        "cloudx-jira.mjs",
      ),
      "utf8",
    );
    expect(ruleFile).toContain("Before answering source-grounded questions");
    expect(ruleFile).toContain(
      "ingest the original source through the documentation ingest hooks",
    );
    expect(ruleFile).toContain(
      "use text ingest only when no original source is available",
    );
    expect(searchSkillFile).toContain("CLOUDX_DOCUMENTATION_URL");
    expect(searchSkillFile).toContain(
      "Before answering any factual, research, recipe, recommendation, troubleshooting, summary, or source-grounded question",
    );
    expect(searchSkillFile).toContain(
      "ingest the original file, PDF, spreadsheet, image, URL, YouTube video, or playlist",
    );
    expect(ingestHelperFile).toContain("ingest-url");
    expect(archiveHelperFile).toContain("manifest");
    expect(jiraSkillFile).toContain("cloudx-jira.mjs");
    expect(jiraSkillFile).toContain('node "$JIRA" create');
    expect(jiraHelperFile).toContain("jira.connection.status");
    expect(jiraHelperFile).toContain("jira.issue.create");
    await expect(fs.stat(staleAnswerSkillDir)).rejects.toThrow();
    expect(applyRuntimeContexts).toHaveBeenCalledWith(
      expect.any(Function),
      "Injecting plugin-contributed system rules and skills.",
    );
  });

  it("forwards browser documentation uploads to the documentation indexer", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-upload-"));
    const config = testConfig(root);
    const services = buildServices(config);
    let uploadPath = "";
    const ingestUpload = vi
      .spyOn(services.documentation!, "ingestUploadFile")
      .mockImplementation(async (input) => {
        uploadPath = input.path;
        await expect(fs.readFile(input.path, "utf8")).resolves.toBe(
          "Uploaded note says CLOUDX-UPLOAD-17 is searchable.",
        );
        return {
          document: { documentId: "uploaded-doc", sourceType: "readme" },
        };
      });
    vi.spyOn(
      services.documentationEnrichment!,
      "enrichIngestResponse",
    ).mockImplementation(async (result) => result);
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=uploaded-note.md&sourceType=readme&collection=validation",
        headers: {
          "content-type": "application/octet-stream",
          "x-cloudx-file-content-type": "text/markdown",
        },
        payload: Buffer.from(
          "Uploaded note says CLOUDX-UPLOAD-17 is searchable.",
        ),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        document: { documentId: "uploaded-doc", sourceType: "readme" },
      });
      expect(ingestUpload).toHaveBeenCalledWith(
        {
          filename: "uploaded-note.md",
          path: expect.any(String),
          contentType: "text/markdown",
          title: undefined,
          sourceType: "readme",
          collection: "validation",
        },
        { signal: expect.any(AbortSignal) },
      );
      await expect(fs.stat(uploadPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("forwards generated code documentation upload flags to the documentation indexer", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-code-upload-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const ingestUpload = vi
      .spyOn(services.documentation!, "ingestUploadFile")
      .mockResolvedValue({
        document: { documentId: "uploaded-code-doc", sourceType: "repo_code" },
      });
    vi.spyOn(
      services.documentationEnrichment!,
      "enrichIngestResponse",
    ).mockImplementation(async (result) => result);
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=driver.ts&acceptGeneratedCodeDocumentation=true&retainRawCodeArtifacts=true",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(
          "export function configureDriver() { return DRIVER_MODE; }",
        ),
      });

      expect(response.statusCode).toBe(200);
      expect(ingestUpload).toHaveBeenCalledWith(
        {
          filename: "driver.ts",
          path: expect.any(String),
          contentType: undefined,
          title: undefined,
          sourceType: undefined,
          collection: undefined,
          acceptGeneratedCodeDocumentation: true,
          retainRawCodeArtifacts: true,
        },
        { signal: expect.any(AbortSignal) },
      );

      const invalid = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=driver.ts&acceptGeneratedCodeDocumentation=yes",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(
          "export function configureDriver() { return DRIVER_MODE; }",
        ),
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().message).toContain(
        "acceptGeneratedCodeDocumentation must be true or false",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("proxies documentation artifact files from the indexer", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-artifact-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const upstream = new Response(new Uint8Array([9, 8, 7]), {
      status: 206,
      headers: {
        "content-type": "image/png",
        "content-length": "3",
        "content-range": "bytes 0-2/12",
        "accept-ranges": "bytes",
      },
    });
    const streamArtifact = vi
      .spyOn(services.documentation!, "streamArtifact")
      .mockResolvedValue({
        statusCode: upstream.status,
        headers: upstream.headers,
        body: upstream.body,
      });
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/documentation/documents/doc-1/artifact?path=figures%2Ffigure-030.png",
        headers: {
          range: "bytes=0-2",
        },
      });

      expect(response.statusCode).toBe(206);
      expect(response.headers["content-type"]).toBe("image/png");
      expect(response.headers["content-range"]).toBe("bytes 0-2/12");
      expect(response.headers["accept-ranges"]).toBe("bytes");
      expect(Array.from(response.rawPayload)).toEqual([9, 8, 7]);
      expect(streamArtifact).toHaveBeenCalledWith(
        {
          documentId: "doc-1",
          path: "figures/figure-030.png",
        },
        {
          range: "bytes=0-2",
          "if-range": undefined,
        },
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("proxies documentation archive exports from the indexer", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-archive-export-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const upstream = new Response(new Uint8Array([4, 3, 2, 1]), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-length": "4",
        "content-disposition":
          'attachment; filename="cloudx-documentation-test.zip"',
      },
    });
    const streamArchiveExport = vi
      .spyOn(services.documentation!, "streamArchiveExport")
      .mockResolvedValue({
        statusCode: upstream.status,
        headers: upstream.headers,
        body: upstream.body,
      });
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "GET",
        url: "/api/documentation/archive/export",
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("application/zip");
      expect(response.headers["content-disposition"]).toBe(
        'attachment; filename="cloudx-documentation-test.zip"',
      );
      expect(Array.from(response.rawPayload)).toEqual([4, 3, 2, 1]);
      expect(streamArchiveExport).toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("proxies archive preparation status, expiry, and range downloads", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-export-jobs-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const job = { id: "export-1", status: "running" as const, stage: "packaging", progress: 45 };
    const start = vi.spyOn(services.documentation!, "startArchiveExport").mockResolvedValue(job);
    const get = vi.spyOn(services.documentation!, "getArchiveExport").mockImplementation(async (jobId) => {
      if (jobId === "expired") throw Object.assign(new Error("Archive export has expired."), { statusCode: 404 });
      return job;
    });
    const upstream = new Response(new Uint8Array([80, 75]), { status: 206, headers: {
      "content-type": "application/zip", "content-length": "2", "content-range": "bytes 0-1/4",
      "content-disposition": 'attachment; filename="archive.zip"'
    } });
    const download = vi.spyOn(services.documentation!, "streamArchiveExportDownload").mockResolvedValue({
      statusCode: upstream.status, headers: upstream.headers, body: upstream.body
    });
    const app = await buildServer(config, services);
    try {
      const started = await app.inject({ method: "POST", url: "/api/documentation/archive/exports" });
      expect(started.statusCode).toBe(202);
      expect(started.json()).toEqual(job);
      expect(start).toHaveBeenCalledOnce();
      const polled = await app.inject({ method: "GET", url: "/api/documentation/archive/exports/export-1" });
      expect(polled.json()).toEqual(job);
      expect(polled.headers["cache-control"]).toBe("no-store");
      expect(get).toHaveBeenCalledWith("export-1");
      const expired = await app.inject({ method: "GET", url: "/api/documentation/archive/exports/expired" });
      expect(expired.statusCode).toBe(404);
      const received = await app.inject({ method: "GET", url: "/api/documentation/archive/exports/export-1/download", headers: { range: "bytes=0-1" } });
      expect(received.statusCode).toBe(206);
      expect(received.headers["content-range"]).toBe("bytes 0-1/4");
      expect(received.headers["content-disposition"]).toBe('attachment; filename="archive.zip"');
      expect(Array.from(received.rawPayload)).toEqual([80, 75]);
      expect(download).toHaveBeenCalledWith("export-1", { range: "bytes=0-1", "if-range": undefined });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("forwards browser documentation archive imports to the indexer", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-archive-import-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const importedPaths: string[] = [];
    const progressSnapshots: unknown[] = [];
    const replaceImport = vi
      .spyOn(services.documentation!, "importArchiveReplaceFile")
      .mockImplementation(async (input, options) => {
        importedPaths.push(input.path);
        options?.onProgress?.({ stage: "replacing", progress: 80 });
        progressSnapshots.push(services.documentationIngestQueue!.list().jobs.find((job) => job.status === "running"));
        await expect(fs.readFile(input.path)).resolves.toEqual(
          Buffer.from([1, 2, 3]),
        );
        return { import: { mode: "replace" } };
      });
    const mergeImport = vi
      .spyOn(services.documentation!, "importArchiveMergeFile")
      .mockImplementation(async (input, options) => {
        importedPaths.push(input.path);
        options?.onProgress?.({ stage: "merging", progress: 65 });
        progressSnapshots.push(services.documentationIngestQueue!.list().jobs.find((job) => job.status === "running"));
        await expect(fs.readFile(input.path)).resolves.toEqual(
          Buffer.from([4, 5, 6]),
        );
        return { import: { mode: "merge" } };
      });
    const app = await buildServer(config, services);
    try {
      const replace = await app.inject({
        method: "POST",
        url: "/api/documentation/archive/import/replace?filename=archive.zip&confirmation=REPLACE_DOCUMENTATION_ARCHIVE",
        headers: {
          "content-type": "application/octet-stream",
          "x-cloudx-file-content-type": "application/zip",
        },
        payload: Buffer.from([1, 2, 3]),
      });
      const merge = await app.inject({
        method: "POST",
        url: "/api/documentation/archive/import/merge?filename=archive.zip",
        headers: {
          "content-type": "application/octet-stream",
          "x-cloudx-file-content-type": "application/zip",
        },
        payload: Buffer.from([4, 5, 6]),
      });

      expect(replace.statusCode).toBe(200);
      expect(merge.statusCode).toBe(200);
      expect(progressSnapshots).toEqual([
        expect.objectContaining({ stage: "replacing", progress: 80 }),
        expect.objectContaining({ stage: "merging", progress: 65 })
      ]);
      expect(replaceImport).toHaveBeenCalledWith(
        {
          filename: "archive.zip",
          path: expect.any(String),
          contentType: "application/zip",
          confirmation: "REPLACE_DOCUMENTATION_ARCHIVE",
        },
        { signal: expect.any(AbortSignal), onProgress: expect.any(Function) },
      );
      expect(mergeImport).toHaveBeenCalledWith(
        {
          filename: "archive.zip",
          path: expect.any(String),
          contentType: "application/zip",
        },
        { signal: expect.any(AbortSignal), onProgress: expect.any(Function) },
      );
      await Promise.all(
        importedPaths.map((filePath) =>
          expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" }),
        ),
      );

      const invalidMode = await app.inject({
        method: "POST",
        url: "/api/documentation/archive/import/unknown",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from([7]),
      });
      expect(invalidMode.statusCode).toBe(400);
      expect(invalidMode.json().message).toContain("replace or merge");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns uploaded source evidence and removes the spool before background enrichment", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-upload-enrich-"));
    const services = buildServices(testConfig(root));
    let uploadPath = "";
    vi.spyOn(services.documentation!, "ingestUploadFile").mockImplementation(async (input) => {
      uploadPath = input.path;
      await expect(fs.readFile(uploadPath)).resolves.toEqual(Buffer.from("fake video bytes"));
      return { document: { documentId: "uploaded-media", sourceType: "media" } };
    });
    const enrich = vi.spyOn(services.documentationEnrichment!, "enrichIngestResponse").mockImplementation(() => new Promise(() => {}));
    const app = await buildServer(testConfig(root), services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=lecture.mp4&sourceType=media",
        headers: { "content-type": "application/octet-stream", "x-cloudx-file-content-type": "video/mp4" },
        payload: Buffer.from("fake video bytes"),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ document: { documentId: "uploaded-media", sourceType: "media" } });
      expect(enrich).not.toHaveBeenCalled();
      expect(services.documentationIngestQueue!.list().capacity.admittedJobs).toBe(0);
      await expect(fs.stat(uploadPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("cancels and awaits documentation enrichment when the server closes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-enrichment-close-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    vi.spyOn(services.documentation!, "ingestUploadFile").mockResolvedValue({
      document: { documentId: "closing-document", sourceType: "text" },
    });
    vi.spyOn(services.documentation!, "getDocument").mockResolvedValue({
      document: {
        documentId: "closing-document",
        document_id: "closing-document",
        title: "Pending guide",
        extraction_revision: "e".repeat(32),
        state: "active",
        chunks: [{ chunk_id: 1, locator: "text", text: "Retained source evidence.", chunk_origin: "source", state: "active" }],
        artifacts: [],
        chunkWindow: { hasMore: false },
        artifactWindow: { hasMore: false },
      },
    });
    vi.spyOn(services.documentation!, "health").mockResolvedValue({});
    vi.spyOn(services.documentation!, "beginEnrichmentRun").mockResolvedValue({
      runId: "closing-run", leaseToken: "closing-lease", extractionRevision: "e".repeat(32), status: "running",
    });
    vi.spyOn(services.documentation!, "getEnrichmentMedia").mockResolvedValue({
      complete: false, chunks: [], artifacts: [], metadata: {},
      window: { offset: 0, limit: 100, total: 0, hasMore: false },
    });
    vi.spyOn(services.documentation!, "lookupEnrichmentBatch").mockResolvedValue({ status: "pending" });
    const runOutcome = vi.spyOn(services.documentation!, "recordEnrichmentRunOutcome").mockResolvedValue({});
    const enrichmentStarted = deferred<AbortSignal>();
    const abortObserved = deferred<void>();
    const releaseCleanup = deferred<void>();
    let activeEnrichments = 0;
    const runner = {
      model: "test-model",
      run: vi.fn(async (_prompt: string, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        if (!signal) {
          throw new Error("documentation enrichment signal was not provided");
        }
        activeEnrichments += 1;
        enrichmentStarted.resolve(signal);
        try {
          return await new Promise<Record<string, unknown>>((_resolve, reject) => {
            const abort = () => {
              abortObserved.resolve();
              void releaseCleanup.promise.then(() => reject(signal.reason));
            };
            if (signal.aborted) {
              abort();
            } else {
              signal.addEventListener("abort", abort, { once: true });
            }
          });
        } finally {
          activeEnrichments -= 1;
        }
      }),
    };
    services.documentationEnrichment = new DocumentationEnrichmentService({
      client: services.documentation!,
      config: {
        isAiControlEnabled: () => true,
        getPluginConfig: () => ({
          [DOCUMENTATION_AI_ENRICHMENT_ENABLED_KEY]: true,
          [DOCUMENTATION_AI_ENRICHMENT_SKILLS_KEY]: "test-enrichment",
        }),
      } as never,
      rulesSkills: services.rulesSkills!,
      runner,
      pluginContributionsReady: () => Promise.resolve({
        rules: [],
        systemRules: [],
        skills: [],
        systemSkills: [{
          id: "test-enrichment",
          name: "Test enrichment",
          description: "Exercises the production enrichment runner boundary.",
          instructions: "Use source evidence only.",
        }],
        templates: [],
      } as never),
    });
    const pending = vi.spyOn(services.documentation!, "pendingEnrichments").mockResolvedValue([{ documentId: "closing-document", title: "Pending guide", extractionRevision: "e".repeat(32) }]);
    const outcome = vi.spyOn(services.documentation!, "recordEnrichmentOutcome");
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      releaseCleanup.resolve();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const signal = await enrichmentStarted.promise;
    const response = await app.inject({
      method: "POST",
      url: "/api/documentation/upload?filename=closing.txt&sourceType=text",
      headers: {
        "content-type": "application/octet-stream",
        "x-cloudx-file-content-type": "text/plain",
      },
      payload: Buffer.from("closing documentation bytes"),
    });
    expect(response.statusCode).toBe(200);
    expect(activeEnrichments).toBe(1);
    expect(pending).toHaveBeenCalledOnce();

    let closeSettled = false;
    const close = app.close().then(() => {
      closeSettled = true;
    });
    await abortObserved.promise;
    await flushPromises();

    expect(signal.aborted).toBe(true);
    expect(closeSettled).toBe(false);
    expect(activeEnrichments).toBe(1);

    releaseCleanup.resolve();
    await close;

    expect(outcome).not.toHaveBeenCalled();
    expect(runOutcome).toHaveBeenCalledWith("closing-run", expect.objectContaining({ status: "cancelled" }));
    expect(activeEnrichments).toBe(0);
    expect(runner.run).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal }),
    );
    expect(services.documentationIngestQueue!.list().capacity).toMatchObject({
      admittedJobs: 0,
      admittedBytes: 0,
      reservedJobs: 0,
    });
  });

  it("reports unavailable documentation through the document list hook without exposing URL secrets", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-unavailable-"));
    const indexer = http.createServer();
    await new Promise<void>((resolve) => indexer.listen(0, "127.0.0.1", resolve));
    const address = indexer.address();
    if (!address || typeof address === "string") throw new Error("Indexer fixture did not bind a TCP port.");
    await new Promise<void>((resolve) => indexer.close(() => resolve()));
    const endpoint = `http://127.0.0.1:${address.port}/docs`;
    const config = { ...testConfig(root), documentationUrl: `${endpoint}?token=private-token` };
    const app = await buildServer(config, buildServices(config));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/hooks/documentation.documents.list",
        payload: { input: { query: "private-query" } },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        code: "documentation_unavailable",
        message: expect.stringContaining(`Documentation service unavailable at ${endpoint}/documents`),
      });
      expect(response.json().message).toContain("cloudx-documentation.service");
      expect(response.json().message).toContain("CLOUDX_DOCUMENTATION_URL");
      expect(response.body).not.toContain("private-");
      expect(response.json()).not.toHaveProperty("cause");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["reanalyze", "reenrich"])("validates and streams the documentation %s hook over HTTP", async (operation) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-reprocessing-"));
    const config = testConfig(root);
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const readDocument = vi.spyOn(services.documentation!, "getDocument").mockResolvedValue({
      document: { document_id: "doc", title: "Archived guide", state: "active" },
    });
    const reanalyze = vi.spyOn(services.documentation!, "reanalyzeDocument").mockResolvedValue({
      documents: [{ documentId: "doc", title: "Archived guide" }],
    });
    vi.spyOn(services.documentationEnrichment!, "isEnabled").mockReturnValue(true);
    const enrich = vi.spyOn(services.documentationEnrichment!, "enrichIngestResponse").mockImplementation(async (result) => ({
      ...result, enrichment: { enabled: true, results: [{ documentId: "doc", status: "written" }] },
    }));
    const app = await buildServer(config, services);
    try {
      const invalid = await app.inject({
        method: "POST",
        url: `/api/hooks/documentation.documents.${operation}`,
        payload: { input: { documentId: 42 } },
      });
      expect(invalid.statusCode).toBe(500);
      expect(invalid.json().message).toContain("/documentId must be string");
      expect(readDocument).not.toHaveBeenCalled();

      const response = await app.inject({
        method: "POST",
        url: `/api/hooks/documentation.documents.${operation}?stream=1`,
        headers: { accept: "application/x-ndjson" },
        payload: { input: { documentId: "doc" } },
      });

      expect(response.statusCode).toBe(200);
      const events = ndjsonEvents(response.body);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "progress", status: "queued" }),
        expect.objectContaining({ type: "progress", status: "running" }),
        expect.objectContaining({ type: "progress", status: "complete", progress: 100 }),
        expect.objectContaining({ type: "result", result: expect.objectContaining({
          kind: operation, firstDocumentId: "doc", enrichment: { enabled: true, results: [{ documentId: "doc", status: "written" }] },
        }) }),
      ]));
      expect(reanalyze).toHaveBeenCalledTimes(operation === "reanalyze" ? 1 : 0);
      expect(enrich).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("streams documentation ingest hook progress before the final blocking result", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-ingest-stream-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    vi.spyOn(services.documentation!, "ingestText").mockResolvedValue({
      document: { documentId: "streamed-doc", sourceType: "text" },
    });
    vi.spyOn(
      services.documentationEnrichment!,
      "enrichIngestResponse",
    ).mockImplementation(async (result) => result);
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/hooks/documentation.ingest.text?stream=1",
        headers: {
          accept: "application/x-ndjson",
          "content-type": "application/json",
        },
        payload: {
          input: {
            title: "Streaming text source",
            text: "Streaming ingest says DOC-STREAM-44.",
          },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain(
        "application/x-ndjson",
      );
      const events = ndjsonEvents(response.body);
      expect(events[0]).toMatchObject({
        type: "progress",
        status: "queued",
        message: expect.stringContaining("Streaming text source"),
      });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "progress",
            status: "running",
            stage: expect.stringContaining("writing text"),
          }),
          expect.objectContaining({
            type: "progress",
            status: "complete",
            progress: 100,
          }),
          expect.objectContaining({
            type: "result",
            result: expect.objectContaining({
              document: { documentId: "streamed-doc", sourceType: "text" },
              documents: [{ documentId: "streamed-doc", sourceType: "text" }],
              documentCount: 1,
              firstDocumentId: "streamed-doc",
              kind: "text",
            }),
          }),
        ]),
      );
      expect(
        events.findIndex(
          (event) => event.type === "progress" && event.status === "running",
        ),
      ).toBeLessThan(events.findIndex((event) => event.type === "result"));
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("passes request abort signals to normal and streaming hook calls", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-hook-signal-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    services.hooks!.register({
      id: "test.signal",
      owner: { kind: "app" },
      title: "Signal",
      description: "Report whether an HTTP hook call received an abort signal.",
      exposures: ["http"],
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: (_input, context) => ({
        hasSignal: Boolean(context.signal),
        aborted: context.signal?.aborted ?? true,
      }),
    });
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/hooks/test.signal",
        payload: { input: {} },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().result).toEqual({
        hasSignal: true,
        aborted: false,
      });

      const streamed = await app.inject({
        method: "POST",
        url: "/api/hooks/test.signal?stream=1",
        headers: { accept: "application/x-ndjson" },
        payload: { input: {} },
      });
      expect(streamed.statusCode).toBe(200);
      expect(ndjsonEvents(streamed.body)).toEqual([
        expect.objectContaining({
          type: "result",
          result: { hasSignal: true, aborted: false },
        }),
      ]);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("records browser documentation uploads in the shared ingest queue", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-upload-queue-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    vi.spyOn(services.documentation!, "ingestUploadFile").mockResolvedValue({
      document: { documentId: "queued-upload", sourceType: "readme" },
    });
    vi.spyOn(
      services.documentationEnrichment!,
      "enrichIngestResponse",
    ).mockImplementation(async (result) => result);
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=queued-note.md&title=Queued%20Note",
        headers: {
          "content-type": "application/octet-stream",
          "x-cloudx-file-content-type": "text/markdown",
        },
        payload: Buffer.from("Queued upload says DOC-UPLOAD-QUEUE-9."),
      });

      expect(response.statusCode).toBe(200);
      expect(services.documentationIngestQueue!.list().jobs).toEqual([
        expect.objectContaining({
          label: "Queued Note",
          detail: "queued-note.md",
          status: "complete",
          progress: 100,
        }),
      ]);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("forwards two browser uploads concurrently and starts the next when either finishes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-doc-parallel-upload-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const uploads = new Map(["first.md", "second.md", "third.md"].map((filename) => [filename, deferred<Record<string, unknown>>() ]));
    const ingest = vi.spyOn(services.documentation!, "ingestUploadFile").mockImplementation((input) => uploads.get(input.filename)!.promise);
    const app = await buildServer(config, services);
    const requests: Array<Promise<unknown>> = [];
    try {
      for (const filename of uploads.keys()) {
        requests.push(app.inject({
          method: "POST",
          url: `/api/documentation/upload?filename=${filename}`,
          headers: { "content-type": "application/octet-stream" },
          payload: Buffer.from(`Source for ${filename}.`)
        }).then((response) => expect(response.statusCode).toBe(200)));
        await vi.waitFor(() => expect(services.documentationIngestQueue!.list().jobs).toHaveLength(requests.length));
      }
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(2));
      expect(services.documentationIngestQueue!.list().jobs.map((job) => job.status)).toEqual(["running", "running", "queued"]);
      expect(ingest.mock.calls.map(([input]) => input.filename)).toEqual(["first.md", "second.md"]);

      uploads.get("second.md")!.resolve({ document: { documentId: "second" } });
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3));
      expect(services.documentationIngestQueue!.list().jobs.map((job) => job.status)).toEqual(["running", "complete", "running"]);
      uploads.get("third.md")!.resolve({ document: { documentId: "third" } });
      uploads.get("first.md")!.resolve({ document: { documentId: "first" } });
      await Promise.all(requests);
      expect(services.documentationIngestQueue!.list().capacity).toMatchObject({ admittedJobs: 0, admittedBytes: 0 });
    } finally {
      for (const upload of uploads.values()) upload.resolve({});
      await Promise.allSettled(requests);
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns 429 for job saturation and 503 for ingest byte saturation", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-upload-admission-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const queue = new DocumentationIngestQueue({ maxJobs: 1, maxBytes: 10 });
    services.documentationIngestQueue = queue;
    const occupying = deferred<Record<string, unknown>>();
    const admitted = queue.enqueue({
      kind: "text",
      label: "Running import",
      admissionBytes: 1,
      operation: () => occupying.promise,
    });
    await flushPromises();
    const ingestUpload = vi.spyOn(services.documentation!, "ingestUploadFile");
    const app = await buildServer(config, services);
    try {
      const jobSaturated = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=queued.md",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("x"),
      });

      expect(jobSaturated.statusCode).toBe(429);
      expect(jobSaturated.json()).toMatchObject({
        code: "DOCUMENTATION_INGEST_JOB_CAPACITY",
      });
      expect(ingestUpload).not.toHaveBeenCalled();

      occupying.resolve({ complete: true });
      await admitted;
      const byteSaturated = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=large.md",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("eleven-bytes"),
      });

      expect(byteSaturated.statusCode).toBe(503);
      expect(byteSaturated.json()).toMatchObject({
        code: "DOCUMENTATION_INGEST_BYTE_CAPACITY",
      });
      expect(ingestUpload).not.toHaveBeenCalled();
    } finally {
      occupying.resolve({ complete: true });
      await admitted.catch(() => undefined);
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects browser documentation uploads larger than the configured documentation cap", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-upload-limit-"),
    );
    const config = { ...testConfig(root), documentationUploadMaxBytes: 8 };
    const services = buildServices(config);
    const ingestUpload = vi.spyOn(services.documentation!, "ingestUploadFile");
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/documentation/upload?filename=too-large.md",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "9",
        },
      });

      expect(response.statusCode).toBe(413);
      expect(response.json().message).toContain("8 bytes");
      expect(ingestUpload).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("requires declared upload length before reserving or spooling documentation bytes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-doc-upload-length-required-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const ingestUpload = vi.spyOn(services.documentation!, "ingestUploadFile");
    const app = await buildServer(config, services);
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      const response = await new Promise<{ statusCode: number; body: string }>(
        (resolve, reject) => {
          const request = http.request(
            {
              host: "127.0.0.1",
              port: address.port,
              method: "POST",
              path: "/api/documentation/upload?filename=chunked.md",
              headers: {
                host: "localhost",
                "content-type": "application/octet-stream",
                "transfer-encoding": "chunked",
              },
            },
            (result) => {
              let body = "";
              result.setEncoding("utf8");
              result.on("data", (chunk) => {
                body += chunk;
              });
              result.on("end", () =>
                resolve({ statusCode: result.statusCode ?? 0, body }),
              );
            },
          );
          request.on("error", reject);
          request.end("chunked body");
        },
      );

      expect(response.statusCode).toBe(411);
      expect(JSON.parse(response.body).message).toContain("Content-Length");
      expect(ingestUpload).not.toHaveBeenCalled();
      await expect(
        fs.stat(path.join(config.dataDir, "upload-spool")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["documentation upload", "/api/documentation/upload?filename=partial.md"],
    ["documentation archive import", "/api/documentation/archive/import/merge?filename=partial.zip"],
  ])("aborts and cleans a reserved partial %s before server close settles", async (_name, requestPath) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-documentation-partial-close-"));
    const config = testConfig(root);
    const services = buildServices(config);
    await services.pluginContributionsReady;
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    let request: http.ClientRequest | undefined;
    let close: Promise<void> | undefined;
    let outcome = "not-started";
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      request = http.request({
        host: "127.0.0.1",
        port: address.port,
        method: "POST",
        path: requestPath,
        headers: {
          host: "localhost",
          "content-type": "application/octet-stream",
          "content-length": "12",
        },
      });
      request.on("error", () => undefined);
      request.write("partial");
      await vi.waitFor(() => {
        expect(services.documentationIngestQueue!.list().capacity).toMatchObject({
          admittedJobs: 1,
          admittedBytes: 12,
          reservedJobs: 1,
        });
      });

      close = app.close();
      outcome = await Promise.race([
        close.then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 300)),
      ]);
    } finally {
      request?.destroy();
      await close?.catch(() => undefined);
    }

    expect(outcome).toBe("closed");
    expect(services.documentationIngestQueue!.list().capacity).toMatchObject({
      admittedJobs: 0,
      admittedBytes: 0,
      reservedJobs: 0,
    });
    await expect(fs.readdir(path.join(config.dataDir, "upload-spool"))).resolves.toEqual([]);
  });

  it("reaps interrupted documentation upload spools before accepting requests", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-documentation-spool-startup-"),
    );
    const config = testConfig(root);
    const interrupted = path.join(
      config.dataDir,
      "upload-spool",
      "upload-interrupted",
    );
    await fs.mkdir(interrupted, { recursive: true });
    await fs.writeFile(path.join(interrupted, "payload"), "partial", "utf8");

    const app = await buildServer(config);
    try {
      await expect(fs.stat(interrupted)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("injects saved rules/skills runtime through an explicit hook", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-rules-inject-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    await services.pluginContributionsReady;
    const tab = { id: "tab-1", pluginId: "codex-terminal" };
    const refreshRuntimeIndicators = vi
      .spyOn(services.sessions, "refreshRuntimeIndicators")
      .mockResolvedValue();
    const applyRuntimeContexts = vi
      .spyOn(services.sessions, "applyRuntimeContexts")
      .mockResolvedValue([tab as never]);

    const result = await services.hooks!.call(
      "rules-skills.runtime.inject",
      {},
      { caller: { kind: "http" } },
    );

    expect(result.tabs).toEqual([tab]);
    expect(refreshRuntimeIndicators).toHaveBeenCalled();
    expect(applyRuntimeContexts).toHaveBeenCalledWith(
      expect.any(Function),
      "Injecting saved rules/skills template changes.",
    );
    const [predicate] = applyRuntimeContexts.mock.calls[0]!;
    expect(predicate({ pluginId: "codex-terminal" } as never)).toBe(true);
    expect(predicate({ pluginId: "standard-terminal" } as never)).toBe(false);
  });

  it("rejects audio AI transcript hooks when voice commands are disabled", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-audio-ai-hook-disabled-"),
    );
    const config = testConfig(root);
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.writeFile(
      path.join(config.dataDir, "config.json"),
      JSON.stringify({ global: { voiceCommandsEnabled: false } }),
      "utf8",
    );
    const services = buildServices(config);
    const app = await buildServer(config, services);
    onTestFinished(async () => {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    });

    await expect(
      services.hooks!.call(
        "audio-ai.submitTranscript",
        { transcript: "open terminal" },
        { caller: { kind: "plugin", pluginId: "audio-ai" } },
      ),
    ).rejects.toThrow("Voice commands are disabled in Cloudx settings.");
  });

  it("exposes app and plugin hooks through the hook API", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-hooks-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const hooks = await app.inject({ method: "GET", url: "/api/hooks" });
      expect(hooks.statusCode).toBe(200);
      expect(hooks.json().hooks.map((hook: { id: string }) => hook.id)).toEqual(
        expect.arrayContaining([
          "workspace.tabs.create",
          "local-web.openUrl",
          "audio-ai.submitTranscript",
          "jira.dashboard.list",
          "jira.issue.create",
        ]),
      );

      const plugins = await app.inject({ method: "GET", url: "/api/plugins" });
      expect(
        plugins
          .json()
          .plugins.find((plugin: { id: string }) => plugin.id === "jira"),
      ).toEqual(
        expect.objectContaining({
          uiContributions: expect.arrayContaining([
            expect.objectContaining({
              id: "jira.panel",
              slot: "plugin.panel",
              renderer: "jira.panel",
            }),
          ]),
        }),
      );
      expect(
        plugins
          .json()
          .plugins.find((plugin: { id: string }) => plugin.id === "audio-ai")
          .uiContributions,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            slot: "app.footer.actions",
            renderer: "audio-ai.voice-console",
          }),
        ]),
      );
      expect(
        plugins
          .json()
          .plugins.find((plugin: { id: string }) => plugin.id === "local-web")
          .uiContributions,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "local-web.tabIndicator",
            slot: "tab.indicator",
            renderer: "status-dot",
            targetPluginId: "local-web",
          }),
        ]),
      );

      const created = await app.inject({
        method: "POST",
        url: "/api/hooks/workspace.tabs.create",
        payload: {
          input: await withActiveTabPlacement(app, {
            pluginId: "local-web",
            initialInput: { url: "http://127.0.0.1:5173/?token=abc" },
          }),
        },
      });
      expect(created.statusCode).toBe(200);
      const tabId = created.json().result.tab.id as string;

      const opened = await app.inject({
        method: "POST",
        url: "/api/hooks/local-web.openUrl",
        payload: {
          targetTabId: tabId,
          input: { url: "http://127.0.0.1:5174/dashboard" },
        },
      });
      expect(opened.statusCode).toBe(200);
      expect(opened.json().result.url).toBe("http://127.0.0.1:5174/dashboard");

      const emptyInputHook = await app.inject({
        method: "POST",
        url: "/api/hooks/automation.groups.list",
      });
      expect(emptyInputHook.statusCode).toBe(200);
      expect(emptyInputHook.json().result.groups).toEqual(expect.any(Array));

      const malformedInputHook = await app.inject({
        method: "POST",
        url: "/api/hooks/automation.groups.list",
        payload: { input: null },
      });
      expect(malformedInputHook.statusCode).toBe(400);
      expect(malformedInputHook.json().message).toBe(
        "input must be an object.",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("installs a GitHub plugin manifest and exposes the plugin descriptor", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-plugin-install-route-"),
    );
    const config = testConfig(root);
    const fixture = await installedPluginFixture("github-installed", "GHI");
    const services = buildServices(config);
    services.installedPlugins = new InstalledPluginService(config.dataDir, {
      git: fakePluginGit(fixture, "cafebabe"),
    });
    const app = await buildServer(config, services);
    try {
      const installed = await app.inject({
        method: "POST",
        url: "/api/plugins/install",
        payload: { url: "https://github.com/cloudx/github-installed" },
      });

      expect(installed.statusCode).toBe(201);
      expect(installed.json().plugin).toMatchObject({
        id: "github-installed",
        displayName: "GitHub Installed",
        panelKind: "placeholder",
        creatable: false,
      });
      expect(installed.json().installedPlugin).toMatchObject({
        id: "github-installed",
        commit: "cafebabe",
        source: { cloneUrl: "https://github.com/cloudx/github-installed.git" },
      });

      const plugins = await app.inject({ method: "GET", url: "/api/plugins" });
      expect(
        plugins.json().plugins.map((plugin: { id: string }) => plugin.id),
      ).toContain("github-installed");
      const listed = await app.inject({
        method: "GET",
        url: "/api/plugins/installed",
      });
      expect(listed.json().plugins).toHaveLength(1);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid GitHub plugin install requests", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-plugin-install-invalid-route-"),
    );
    const app = await buildServer(testConfig(root));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/plugins/install",
        payload: { url: "https://gitlab.com/cloudx/plugin" },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().message).toBe(
        "GitHub plugin URL must use https://github.com.",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("exposes automation catalog, groups, validation, and test runs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-automation-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const triggers = await app.inject({
        method: "GET",
        url: "/api/triggers",
      });
      expect(triggers.statusCode).toBe(200);
      expect(triggers.json().triggers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "worktree.created" }),
          expect.objectContaining({ id: "jira.issueUpdated" }),
        ]),
      );

      const malformedTrigger = await app.inject({
        method: "POST",
        url: "/api/triggers/worktree.created",
        payload: { payload: null },
      });
      expect(malformedTrigger.statusCode).toBe(400);
      expect(malformedTrigger.json().message).toBe(
        "payload must be an object.",
      );

      const spoofedJiraPollTrigger = await app.inject({
        method: "POST",
        url: "/api/triggers/jira.issueUpdated",
        payload: { payload: jiraTriggerPayload() },
      });
      expect(spoofedJiraPollTrigger.statusCode).toBe(403);
      expect(spoofedJiraPollTrigger.json().message).toBe(
        "Trigger jira.issueUpdated is not exposed to http callers.",
      );

      const catalog = await app.inject({
        method: "GET",
        url: "/api/automation/catalog",
      });
      expect(catalog.statusCode).toBe(200);
      const catalogNodes = catalog.json().nodes;
      const portsMissingDescriptions = catalogNodes.flatMap(
        (node: {
          typeId: string;
          inputs: Array<{ id: string; description?: string }>;
          outputs: Array<{ id: string; description?: string }>;
        }) =>
          [...node.inputs, ...node.outputs]
            .filter((port) => !port.description?.trim())
            .map((port) => `${node.typeId}:${port.id}`),
      );
      const weakPortDescriptions = catalogNodes.flatMap(
        (node: {
          typeId: string;
          inputs: Array<{ id: string; description?: string }>;
          outputs: Array<{ id: string; description?: string }>;
        }) =>
          [...node.inputs, ...node.outputs]
            .filter((port) =>
              /^(Input value for|Output value from|Value returned by this hook\.?$)/i.test(
                port.description?.trim() ?? "",
              ),
            )
            .map((port) => `${node.typeId}:${port.id}:${port.description}`),
      );
      const execOnlyFunctionNodes = catalogNodes
        .filter(
          (node: {
            kind: string;
            outputs: Array<{ kind: string; id: string }>;
          }) =>
            node.kind === "function" &&
            node.outputs.every(
              (port) => port.kind === "control" || port.id === "exec",
            ),
        )
        .map((node: { typeId: string }) => node.typeId)
        .sort();
      expect(catalogNodes).toHaveLength(135);
      expect(portsMissingDescriptions).toEqual([]);
      expect(weakPortDescriptions).toEqual([]);
      expect(execOnlyFunctionNodes).toEqual([
        "hook:workspace.panes.select",
        "hook:workspace.panes.split",
        "hook:workspace.settings.openTabConfig",
      ]);
      expect(catalog.json().nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ typeId: "trigger:worktree.created" }),
          expect.objectContaining({ typeId: "trigger:jira.issueUpdated" }),
          expect.objectContaining({ typeId: "hook:jira.issue.create" }),
          expect.objectContaining({ typeId: "hook:jira.filters.save" }),
          expect.objectContaining({ typeId: "hook:jira.filters.delete" }),
          expect.objectContaining({ typeId: "hook:jira.filters.select" }),
          expect.objectContaining({ typeId: "hook:documentation.documents.reanalyze" }),
          expect.objectContaining({ typeId: "hook:documentation.documents.reenrich" }),
          expect.objectContaining({ typeId: "hook:documentation.documents.checkRevision" }),
          expect.objectContaining({ typeId: "hook:documentation.documents.refresh" }),
          expect.objectContaining({ typeId: "hook:documentation.documents.purge" }),
          expect.objectContaining({
            typeId: "hook:workspace.layoutTemplates.apply",
          }),
          expect.objectContaining({
            typeId: "hook:workspace.shell.runCommand",
          }),
          expect.objectContaining({ typeId: "hook:notifications.send" }),
          expect.objectContaining({ typeId: "primitive:string.regex.extract" }),
          expect.objectContaining({ typeId: "primitive:string.split" }),
          expect.objectContaining({ typeId: "primitive:math.add" }),
          expect.objectContaining({ typeId: "primitive:math.divide" }),
          expect.objectContaining({ typeId: "primitive:bash.exec" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "trigger:jira.issueUpdated",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "issueKey", kind: "data" }),
          expect.objectContaining({ id: "issueUrl", kind: "data" }),
          expect.objectContaining({ id: "summary", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "trigger:jira.issueUpdated",
        ).outputs,
      ).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "issue" }),
          expect.objectContaining({ id: "assigneeEmailAddress" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:documentation.search",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "results", kind: "data" }),
          expect.objectContaining({ id: "resultCount", kind: "data" }),
          expect.objectContaining({ id: "firstDocumentId", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:documentation.ingest.text",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "documents", kind: "data" }),
          expect.objectContaining({ id: "documentCount", kind: "data" }),
          expect.objectContaining({ id: "kind", kind: "data" }),
          expect.objectContaining({ id: "source", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:documentation.archive.export",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "path", kind: "data" }),
          expect.objectContaining({ id: "bytes", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:jira.currentUser.get",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "user.accountId", kind: "data" }),
          expect.objectContaining({ id: "user.displayName", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) => node.typeId === "hook:jira.issue.get",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "issueKey", kind: "data" }),
          expect.objectContaining({ id: "issueUrl", kind: "data" }),
          expect.objectContaining({ id: "status", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:jira.issue.create",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "issueKey", kind: "data" }),
          expect.objectContaining({ id: "issueUrl", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:jira.priorities.list",
        ).outputs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "priorityCount", kind: "data" }),
          expect.objectContaining({ id: "firstPriorityName", kind: "data" }),
        ]),
      );
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:codex-terminal.enterText",
        ),
      ).toMatchObject({ title: "Enter Text" });
      expect(
        catalogNodes.find(
          (node: { typeId: string }) =>
            node.typeId === "hook:worktree-manager.createWorktree",
        ),
      ).toMatchObject({ title: "Create Worktree" });
      expect(
        catalogNodes
          .find(
            (node: { typeId: string }) =>
              node.typeId === "hook:workspace.windows.create",
          )
          .inputs.find((port: { id: string }) => port.id === "templateId"),
      ).toMatchObject({
        description: expect.stringContaining("Rules/skills template"),
        defaultValue: "default-codex",
        options: {
          source: "rulesSkills.templates",
          values: expect.arrayContaining([
            expect.objectContaining({
              value: "default-codex",
              label: "Default Codex",
            }),
          ]),
        },
      });
      expect(
        catalogNodes
          .find(
            (node: { typeId: string }) =>
              node.typeId === "hook:workspace.layoutTemplates.apply",
          )
          .inputs.find((port: { id: string }) => port.id === "windowId"),
      ).toMatchObject({
        description: expect.stringContaining("Existing workspace window"),
        options: { source: "workspace.windows", values: expect.any(Array) },
      });
      expect(
        catalogNodes
          .find(
            (node: { typeId: string }) =>
              node.typeId === "hook:workspace.tabs.create",
          )
          .inputs.find((port: { id: string }) => port.id === "pluginId"),
      ).toMatchObject({
        options: {
          source: "plugins.creatable",
          values: expect.arrayContaining([
            expect.objectContaining({
              value: "codex-terminal",
              label: "Codex Terminal",
            }),
          ]),
        },
      });

      const groups = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      expect(groups.statusCode).toBe(200);
      const group = groups.json().groups[0];
      expect(group).toMatchObject({ id: "worktree-bootstrap", enabled: false });

      const enabled = await app.inject({
        method: "PATCH",
        url: `/api/automation/groups/${group.id}/enabled`,
        payload: { enabled: true },
      });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json().group).toMatchObject({
        id: group.id,
        enabled: true,
      });

      const malformedEnabled = await app.inject({
        method: "PATCH",
        url: `/api/automation/groups/${group.id}/enabled`,
        payload: {},
      });
      expect(malformedEnabled.statusCode).toBe(400);
      expect(malformedEnabled.json().message).toContain(
        "enabled must be a boolean",
      );
      const groupsAfterMalformedEnabled = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      expect(groupsAfterMalformedEnabled.json().groups[0]).toMatchObject({
        id: group.id,
        enabled: true,
      });

      const validation = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/validate`,
        payload: { graph: group.graph },
      });
      expect(validation.statusCode).toBe(200);
      expect(validation.json()).toMatchObject({ valid: true, diagnostics: [] });

      const storedGraphValidation = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/validate`,
      });
      expect(storedGraphValidation.statusCode).toBe(200);
      expect(storedGraphValidation.json()).toMatchObject({
        valid: true,
        diagnostics: [],
      });

      const malformedGraphValidation = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/validate`,
        payload: { graph: null },
      });
      expect(malformedGraphValidation.statusCode).toBe(400);
      expect(malformedGraphValidation.json().message).toBe(
        "graph must be an automation graph document.",
      );

      const malformedGraphShapeValidation = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/validate`,
        payload: { graph: {} },
      });
      expect(malformedGraphShapeValidation.statusCode).toBe(400);
      expect(malformedGraphShapeValidation.json().message).toBe(
        "graph must be an automation graph document.",
      );

      const unknownValidation = await app.inject({
        method: "POST",
        url: "/api/automation/groups/missing-group/validate",
      });
      expect(unknownValidation.statusCode).toBe(404);
      expect(unknownValidation.json().message).toBe(
        "Unknown automation group: missing-group",
      );

      const run = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/test-run`,
        payload: {
          payload: {
            eventId: "event-1",
            folderName: "feature-a",
            branchName: "feature/a",
            mode: "new_branch",
            path: root,
            projectDir: root,
          },
        },
      });
      expect(run.statusCode).toBe(200);
      expect(run.json().runs[0]).toMatchObject({
        groupId: group.id,
        status: "succeeded",
      });
      expect(run.json().sample).toMatchObject({
        triggerId: "worktree.created",
        payload: expect.objectContaining({ folderName: "feature-a" }),
        status: "succeeded",
        trace: expect.arrayContaining([
          expect.objectContaining({ message: "New worktree created" }),
        ]),
      });

      const malformedPayloadRun = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/test-run`,
        payload: { payload: null },
      });
      expect(malformedPayloadRun.statusCode).toBe(400);
      expect(malformedPayloadRun.json().message).toBe(
        "payload must be an object.",
      );

      const malformedGraphRun = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/test-run`,
        payload: { graph: { schemaVersion: 2, nodes: "not nodes", edges: [] } },
      });
      expect(malformedGraphRun.statusCode).toBe(400);
      expect(malformedGraphRun.json().message).toBe(
        "graph must be an automation graph document.",
      );

      const unsavedGraph = {
        ...group.graph,
        nodes: group.graph.nodes.map(
          (node: { id: string; config?: Record<string, unknown> }) =>
            node.id === "log-created-worktree"
              ? { ...node, config: { message: "unsaved graph executed" } }
              : node,
        ),
      };
      const unsavedRun = await app.inject({
        method: "POST",
        url: `/api/automation/groups/${group.id}/test-run`,
        payload: { graph: unsavedGraph },
      });
      expect(unsavedRun.statusCode).toBe(200);
      expect(unsavedRun.json().sample.trace).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: "unsaved graph executed" }),
        ]),
      );
      const groupsAfterUnsavedRun = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      expect(
        groupsAfterUnsavedRun
          .json()
          .groups[0].graph.nodes.find(
            (node: { id: string }) => node.id === "log-created-worktree",
          ).config,
      ).toMatchObject({ message: "New worktree created" });

      const deleted = await app.inject({
        method: "DELETE",
        url: `/api/automation/groups/${group.id}`,
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().groups).toEqual([]);
      const groupsAfterDelete = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      expect(groupsAfterDelete.json().groups).toEqual([]);

      const missingDelete = await app.inject({
        method: "DELETE",
        url: "/api/automation/groups/missing-group",
      });
      expect(missingDelete.statusCode).toBe(404);
      expect(missingDelete.json().message).toBe(
        "Unknown automation group: missing-group",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("runs a saved automation graph from a manual Jira trigger event", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-jira-trigger-automation-"),
    );
    const app = await buildServer(testConfig(root));
    try {
      const graph = {
        schemaVersion: 2,
        nodes: [
          {
            id: "trigger",
            typeId: "trigger:jira.issueManualRun",
            position: { x: 0, y: 0 },
          },
          {
            id: "notify",
            typeId: "hook:notifications.send",
            position: { x: 280, y: 0 },
            config: { level: "info" },
          },
        ],
        edges: [
          {
            id: "exec",
            kind: "exec",
            sourceNodeId: "trigger",
            sourcePortId: "exec",
            targetNodeId: "notify",
            targetPortId: "exec",
          },
          {
            id: "title",
            kind: "data",
            sourceNodeId: "trigger",
            sourcePortId: "issueKey",
            targetNodeId: "notify",
            targetPortId: "title",
          },
          {
            id: "body",
            kind: "data",
            sourceNodeId: "trigger",
            sourcePortId: "summary",
            targetNodeId: "notify",
            targetPortId: "body",
          },
        ],
        variables: [],
        allowedSafety: ["read", "write", "external"],
      };
      const saved = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/jira-notify",
        payload: { name: "Jira notify", enabled: true, graph },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().group.lastValidation).toEqual({
        valid: true,
        diagnostics: [],
      });

      const emitted = await app.inject({
        method: "POST",
        url: "/api/triggers/jira.issueManualRun",
        payload: {
          payload: {
            ...jiraTriggerPayload(),
            eventType: "jira.issueManualRun",
            transport: "ui",
          },
        },
      });
      expect(emitted.statusCode).toBe(200);

      const run = await waitForServerRun(app, "jira-notify");
      expect(run).toMatchObject({
        groupId: "jira-notify",
        status: "succeeded",
      });
      const notifications = await app.inject({
        method: "GET",
        url: "/api/notifications",
      });
      expect(notifications.json().notifications[0]).toMatchObject({
        title: "ENG-7",
        body: "Fix deploy pipeline",
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("starts with stored automation groups disabled when the startup safety switch is enabled", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-automation-disabled-"),
    );
    const config = { ...testConfig(root), automationStartDisabled: true };
    await fs.mkdir(config.dataDir, { recursive: true });
    const now = new Date(0).toISOString();
    await fs.writeFile(
      path.join(config.dataDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 2,
        groups: [
          {
            id: "dangerous",
            name: "Dangerous",
            enabled: true,
            createdAt: now,
            updatedAt: now,
            graph: {
              schemaVersion: 2,
              nodes: [
                {
                  id: "trigger",
                  typeId: "trigger:worktree.created",
                  position: { x: 0, y: 0 },
                },
                {
                  id: "log",
                  typeId: "primitive:log",
                  position: { x: 200, y: 0 },
                  config: { message: "should not run" },
                },
              ],
              edges: [
                {
                  id: "exec",
                  kind: "exec",
                  sourceNodeId: "trigger",
                  sourcePortId: "exec",
                  targetNodeId: "log",
                  targetPortId: "exec",
                },
              ],
              variables: [],
            },
          },
        ],
        runs: [],
        triggerEvents: [],
      }),
      "utf8",
    );

    const app = await buildServer(config);
    try {
      const groups = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      expect(groups.json().groups[0]).toMatchObject({
        id: "dangerous",
        enabled: false,
      });

      await app.inject({
        method: "POST",
        url: "/api/triggers/worktree.created",
        payload: {
          payload: {
            eventId: "event-1",
            folderName: "x",
            branchName: "x",
            mode: "new_branch",
            path: root,
            projectDir: root,
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const runs = await app.inject({
        method: "GET",
        url: "/api/automation/runs",
      });
      expect(runs.json().runs).toEqual([]);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed automation group save requests before persistence", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-automation-save-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const saveSpy = vi.spyOn(services.automation!, "saveGroup");
    const app = await buildServer(config, services);
    try {
      const emptyBody = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/new-group",
      });
      expect(emptyBody.statusCode).toBe(400);
      expect(emptyBody.json().message).toBe("name must be a non-empty string.");

      const nonStringName = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/new-group",
        payload: { name: 42, enabled: false, graph: {} },
      });
      expect(nonStringName.statusCode).toBe(400);
      expect(nonStringName.json().message).toBe(
        "name must be a non-empty string.",
      );

      const malformedEnabled = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/new-group",
        payload: { name: "New group", enabled: "yes", graph: {} },
      });
      expect(malformedEnabled.statusCode).toBe(400);
      expect(malformedEnabled.json().message).toBe(
        "enabled must be a boolean.",
      );

      const malformedGraph = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/new-group",
        payload: { name: "New group", enabled: false, graph: null },
      });
      expect(malformedGraph.statusCode).toBe(400);
      expect(malformedGraph.json().message).toBe(
        "graph must be an automation graph document.",
      );

      const malformedSafety = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/new-group",
        payload: {
          name: "New group",
          enabled: false,
          graph: {
            schemaVersion: 2,
            nodes: [],
            edges: [],
            allowedSafety: ["read", "network"],
          },
        },
      });
      expect(malformedSafety.statusCode).toBe(400);
      expect(malformedSafety.json().message).toBe(
        "graph must be an automation graph document.",
      );

      expect(saveSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("saves automation groups from client-controlled fields and owns persistence metadata", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-automation-save-owned-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const groups = await app.inject({
        method: "GET",
        url: "/api/automation/groups",
      });
      const graph = groups.json().groups[0].graph;
      const saved = await app.inject({
        method: "PUT",
        url: "/api/automation/groups/server-owned",
        payload: {
          id: "client-owned",
          name: "  Server owned  ",
          enabled: false,
          createdAt: "1900-01-01T00:00:00.000Z",
          updatedAt: "1900-01-01T00:00:00.000Z",
          lastValidation: {
            valid: false,
            diagnostics: [
              { severity: "error", code: "client", message: "client supplied" },
            ],
          },
          graph,
        },
      });

      expect(saved.statusCode).toBe(200);
      expect(saved.json().group).toMatchObject({
        id: "server-owned",
        name: "Server owned",
        enabled: false,
        lastValidation: { valid: true, diagnostics: [] },
      });
      expect(saved.json().group.createdAt).not.toBe("1900-01-01T00:00:00.000Z");
      expect(saved.json().group.updatedAt).not.toBe("1900-01-01T00:00:00.000Z");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("exposes and persists dynamic configuration", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-config-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const initial = await app.inject({ method: "GET", url: "/api/config" });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().values.global).toMatchObject({
        aiControlEnabled: true,
        voiceCommandsEnabled: true,
        microphoneEnabled: true,
        voiceModel: config.voiceModel,
        themeId: "cloudx-neon",
        uiScale: 100,
      });
      expect(initial.json().values.plugins["file-browser"]).toMatchObject({
        showGitDiff: true,
        gitAutoRefresh: true,
        gitAutoRefreshSeconds: 15,
      });

      const updated = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: {
          global: {
            aiControlEnabled: false,
            voiceCommandsEnabled: false,
            voiceModel: "gpt-5.6-luna",
            themeId: "minimalist-dark",
            uiScale: 115,
          },
          plugins: {
            "file-browser": {
              showGitDiff: false,
              gitAutoRefresh: false,
              gitAutoRefreshSeconds: 30,
            },
          },
        },
      });

      expect(updated.statusCode).toBe(200);
      expect(updated.json().values.global.aiControlEnabled).toBe(false);
      expect(updated.json().values.global.voiceCommandsEnabled).toBe(false);
      expect(updated.json().values.global.voiceModel).toBe("gpt-5.6-luna");
      expect(updated.json().values.global.themeId).toBe("minimalist-dark");
      expect(updated.json().values.global.uiScale).toBe(115);
      expect(updated.json().values.plugins["file-browser"].showGitDiff).toBe(
        false,
      );
      expect(updated.json().values.plugins["file-browser"].gitAutoRefresh).toBe(
        false,
      );
      expect(
        updated.json().values.plugins["file-browser"].gitAutoRefreshSeconds,
      ).toBe(30);
      await expect(
        fs.readFile(path.join(config.dataDir, "config.json"), "utf8"),
      ).resolves.toContain("gitAutoRefreshSeconds");

      const emptyPatch = await app.inject({
        method: "PATCH",
        url: "/api/config",
      });
      expect(emptyPatch.statusCode).toBe(200);
      expect(emptyPatch.json().values.global.aiControlEnabled).toBe(false);

      const jiraSecret = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: {
          plugins: {
            jira: {
              siteUrl: "https://example.atlassian.net",
              accountEmail: "david@example.com",
              apiToken: "jira-secret-token",
            },
          },
        },
      });
      expect(jiraSecret.statusCode).toBe(200);
      expect(jiraSecret.json().values.plugins.jira.apiToken).toBe("");
      expect(
        jiraSecret
          .json()
          .plugins.find(
            (plugin: { pluginId: string }) => plugin.pluginId === "jira",
          )
          .fields.find((field: { key: string }) => field.key === "apiToken"),
      ).toMatchObject({ secretConfigured: true });
      await expect(
        fs.readFile(path.join(config.dataDir, "config.json"), "utf8"),
      ).resolves.not.toContain("jira-secret-token");

      const clearedJiraSecret = await app.inject({
        method: "DELETE",
        url: "/api/config/plugins/jira/secrets/apiToken",
      });
      expect(clearedJiraSecret.statusCode).toBe(200);
      expect(
        clearedJiraSecret
          .json()
          .plugins.find(
            (plugin: { pluginId: string }) => plugin.pluginId === "jira",
          )
          .fields.find((field: { key: string }) => field.key === "apiToken"),
      ).toMatchObject({ secretConfigured: false });

      const malformedGlobalPatch = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: { global: null },
      });
      expect(malformedGlobalPatch.statusCode).toBe(400);
      expect(malformedGlobalPatch.json().message).toBe(
        "global must be an object.",
      );

      const malformedValuePatch = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: { global: { uiScale: "large" } },
      });
      expect(malformedValuePatch.statusCode).toBe(400);
      expect(malformedValuePatch.json().message).toBe(
        "global.uiScale must be a finite number.",
      );

      const malformedVoiceModelPatch = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: { global: { voiceModel: "gpt 5.4" } },
      });
      expect(malformedVoiceModelPatch.statusCode).toBe(400);
      expect(malformedVoiceModelPatch.json().message).toBe(
        "global.voiceModel must be one of the configured options.",
      );

      const unknownPluginPatch = await app.inject({
        method: "PATCH",
        url: "/api/config",
        payload: { plugins: { missing: {} } },
      });
      expect(unknownPluginPatch.statusCode).toBe(400);
      expect(unknownPluginPatch.json().message).toBe(
        "Unknown plugin config section: missing",
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uploads and downloads file browser files through tab-scoped routes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-file-transfer-route-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "file-browser",
          cwd: root,
        }),
      });
      const tabId = created.json().tab.id as string;

      const upload = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/upload?relativePath=notes.bin`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from([1, 2, 3]),
      });
      expect(upload.statusCode).toBe(200);
      expect(upload.json()).toMatchObject({
        relativePath: "notes.bin",
        bytes: 3,
        uploaded: true,
      });

      const download = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
        payload: { relativePaths: ["notes.bin"] },
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["content-type"]).toContain(
        "application/octet-stream",
      );
      expect(download.headers["content-disposition"]).toContain("notes.bin");
      expect(
        (download as unknown as { rawPayload: Buffer }).rawPayload,
      ).toEqual(Buffer.from([1, 2, 3]));

      await fs.mkdir(path.join(root, "docs", "screenshots"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(root, "docs", "screenshots", "panel.png"),
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );
      const raw = await app.inject({
        method: "GET",
        url: `/api/tabs/${tabId}/files/raw?relativePath=${encodeURIComponent("docs/screenshots/panel.png")}`,
      });
      expect(raw.statusCode).toBe(200);
      expect(raw.headers["content-type"]).toContain("image/png");
      expect(raw.headers["cache-control"]).toBe("no-store");
      expect(raw.headers["x-content-type-options"]).toBe("nosniff");
      expect((raw as unknown as { rawPayload: Buffer }).rawPayload).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );

      await fs.writeFile(
        path.join(root, "docs", "screenshots", "active.svg"),
        '<svg><script>alert("x")</script></svg>',
      );
      const svgRaw = await app.inject({
        method: "GET",
        url: `/api/tabs/${tabId}/files/raw?relativePath=${encodeURIComponent("docs/screenshots/active.svg")}`,
      });
      expect(svgRaw.statusCode).toBe(200);
      expect(svgRaw.headers["content-type"]).toContain(
        "text/plain; charset=utf-8",
      );
      expect(svgRaw.headers["x-content-type-options"]).toBe("nosniff");
      expect(
        (svgRaw as unknown as { rawPayload: Buffer }).rawPayload.toString(
          "utf8",
        ),
      ).toBe('<svg><script>alert("x")</script></svg>');
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uploads pasted image files through Codex terminal tab-scoped routes", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-codex-image-upload-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const window = services.workspace!.getActiveWindow();
    const now = new Date(0).toISOString();
    const tab = {
      id: "codex-upload-tab",
      pluginId: "codex-terminal",
      title: "Codex",
      cwd: root,
      status: "running" as const,
      contextPath: path.join(root, ".cloudx", "tabs", "codex-upload-tab.md"),
      indicator: { color: "green" as const, label: "OK", updatedAt: now },
      createdAt: now,
      updatedAt: now,
    };
    vi.spyOn(services.workspaceCommands!, "createTab").mockResolvedValue({
      tab,
      window,
    });
    vi.spyOn(services.sessions, "getTab").mockReturnValue(tab);
    const app = await buildServer(config, services);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "codex-terminal",
          cwd: root,
        }),
      });
      expect(created.statusCode).toBe(201);
      const tabId = created.json().tab.id as string;

      const upload = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/upload?relativePath=${encodeURIComponent(".cloudx/pasted-images/screenshot.png")}`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      });

      expect(upload.statusCode).toBe(200);
      expect(upload.json()).toMatchObject({
        relativePath: ".cloudx/pasted-images/screenshot.png",
        bytes: 4,
        uploaded: true,
      });
      await expect(
        fs.readFile(
          path.join(root, ".cloudx", "pasted-images", "screenshot.png"),
        ),
      ).resolves.toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed file download requests before file transfer work", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-file-download-route-validation-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const app = await buildServer(config, services);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "file-browser",
          cwd: root,
        }),
      });
      const tabId = created.json().tab.id as string;
      const downloadSpy = vi.spyOn(services.fileTransfer!, "createDownload");

      const missingBody = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
      });
      expect(missingBody.statusCode).toBe(400);
      expect(missingBody.json().message).toBe(
        "relativePaths must be a non-empty array.",
      );

      const nullBody = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
        headers: { "content-type": "application/json" },
        payload: "null",
      });
      expect(nullBody.statusCode).toBe(400);
      expect(nullBody.json().message).toBe("Request body must be an object.");

      const scalarPaths = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
        payload: { relativePaths: "notes.bin" },
      });
      expect(scalarPaths.statusCode).toBe(400);
      expect(scalarPaths.json().message).toBe(
        "relativePaths must be a non-empty array.",
      );

      const emptyPaths = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
        payload: { relativePaths: [] },
      });
      expect(emptyPaths.statusCode).toBe(400);
      expect(emptyPaths.json().message).toBe(
        "relativePaths must be a non-empty array.",
      );

      const malformedPath = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/download`,
        payload: { relativePaths: [42] },
      });
      expect(malformedPath.statusCode).toBe(400);
      expect(malformedPath.json().message).toBe(
        "relativePaths[0] must be a string.",
      );

      expect(downloadSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed tab action requests before plugin execution", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-tab-action-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const executeSpy = vi
      .spyOn(services.sessions, "executePluginAction")
      .mockResolvedValue({});
    const app = await buildServer(config, services);
    try {
      const emptyBody = await app.inject({
        method: "POST",
        url: "/api/tabs/missing/actions",
      });
      expect(emptyBody.statusCode).toBe(400);
      expect(emptyBody.json().message).toBe(
        "action must be a non-empty string.",
      );

      const nonStringAction = await app.inject({
        method: "POST",
        url: "/api/tabs/missing/actions",
        payload: { action: 42, input: {} },
      });
      expect(nonStringAction.statusCode).toBe(400);
      expect(nonStringAction.json().message).toBe(
        "action must be a non-empty string.",
      );

      const emptyAction = await app.inject({
        method: "POST",
        url: "/api/tabs/missing/actions",
        payload: { action: "   ", input: {} },
      });
      expect(emptyAction.statusCode).toBe(400);
      expect(emptyAction.json().message).toBe(
        "action must be a non-empty string.",
      );

      const nonObjectInput = await app.inject({
        method: "POST",
        url: "/api/tabs/missing/actions",
        payload: { action: "open", input: null },
      });
      expect(nonObjectInput.statusCode).toBe(400);
      expect(nonObjectInput.json().message).toBe("input must be an object.");

      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("trims tab action route identifiers before plugin execution", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-tab-action-trim-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const executeSpy = vi
      .spyOn(services.sessions, "executePluginAction")
      .mockResolvedValue({});
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/tabs/tab-1/actions",
        payload: { action: "  open_file  ", input: {} },
      });

      expect(response.statusCode).toBe(200);
      expect(executeSpy).toHaveBeenCalledWith("tab-1", "open_file", {});
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed tab creation requests before session creation", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-tab-create-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const createSpy = vi.spyOn(services.workspaceCommands!, "createTab");
    const app = await buildServer(config, services);
    try {
      const emptyBody = await app.inject({ method: "POST", url: "/api/tabs" });
      expect(emptyBody.statusCode).toBe(400);
      expect(emptyBody.json().message).toBe(
        "pluginId must be a non-empty string.",
      );

      const nonStringPluginId = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: { pluginId: 42 },
      });
      expect(nonStringPluginId.statusCode).toBe(400);
      expect(nonStringPluginId.json().message).toBe(
        "pluginId must be a non-empty string.",
      );

      const malformedCwd = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: { pluginId: "file-browser", cwd: 42 },
      });
      expect(malformedCwd.statusCode).toBe(400);
      expect(malformedCwd.json().message).toBe("cwd must be a string.");

      const malformedInitialInput = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: { pluginId: "file-browser", initialInput: [] },
      });
      expect(malformedInitialInput.statusCode).toBe(400);
      expect(malformedInitialInput.json().message).toBe(
        "initialInput must be an object.",
      );

      const malformedCreateDirectory = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: { pluginId: "file-browser", createDirectory: "yes" },
      });
      expect(malformedCreateDirectory.statusCode).toBe(400);
      expect(malformedCreateDirectory.json().message).toBe(
        "createDirectory must be a boolean.",
      );

      const missingPlacement = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: { pluginId: "file-browser", cwd: root },
      });
      expect(missingPlacement.statusCode).toBe(400);
      expect(missingPlacement.json().message).toBe(
        "windowId must be a non-empty string.",
      );

      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("trims tab creation identifiers at the route boundary", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-tab-create-trim-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const window = services.workspace!.getActiveWindow();
    const createSpy = vi
      .spyOn(services.workspaceCommands!, "createTab")
      .mockResolvedValue({
        tab: {
          id: "tab-1",
          pluginId: "file-browser",
          title: "Files",
          cwd: root,
          status: "running",
          contextPath: path.join(root, ".cloudx", "tabs", "tab-1.md"),
          indicator: {
            color: "green",
            label: "OK",
            updatedAt: new Date(0).toISOString(),
          },
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
        window,
      });
    const app = await buildServer(config, services);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: {
          pluginId: "  file-browser  ",
          cwd: `  ${root}  `,
          windowId: `  ${window.id}  `,
          paneId: `  ${window.layout.activePaneId}  `,
        },
      });

      expect(response.statusCode).toBe(201);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: "file-browser",
          cwd: root,
          windowId: window.id,
          paneId: window.layout.activePaneId,
        }),
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("passes file browser upload bodies to the transfer service as streams", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-file-transfer-stream-route-"),
    );
    const config = testConfig(root);
    const services = buildServices(config);
    const uploadSpy = vi
      .spyOn(services.fileTransfer!, "upload")
      .mockImplementation(async (_tab, relativePath, body) => {
        expect(Buffer.isBuffer(body)).toBe(false);
        expect(
          typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator],
        ).toBe("function");
        const chunks: Buffer[] = [];
        for await (const chunk of body as AsyncIterable<
          Buffer | Uint8Array | string
        >) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return {
          path: path.join(root, String(relativePath)),
          relativePath: String(relativePath),
          bytes: Buffer.concat(chunks).byteLength,
          uploaded: true,
        };
      });
    const app = await buildServer(config, services);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "file-browser",
          cwd: root,
        }),
      });
      const tabId = created.json().tab.id as string;

      const upload = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/upload?relativePath=stream.bin`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from([1, 2, 3]),
      });

      expect(upload.statusCode).toBe(200);
      expect(upload.json()).toMatchObject({
        relativePath: "stream.bin",
        bytes: 3,
        uploaded: true,
      });
      expect(uploadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: tabId }),
        "stream.bin",
        expect.anything(),
        { maxBytes: 25 * 1024 * 1024 * 1024 },
      );
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects file browser uploads larger than 25 GiB before streaming the body", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-file-transfer-route-limit-"),
    );
    const config = testConfig(root);
    const app = await buildServer(config);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "file-browser",
          cwd: root,
        }),
      });
      const tabId = created.json().tab.id as string;

      const upload = await app.inject({
        method: "POST",
        url: `/api/tabs/${tabId}/files/upload?relativePath=too-large.bin`,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(25 * 1024 * 1024 * 1024 + 1),
        },
      });

      expect(upload.statusCode).toBe(413);
      expect(upload.json().message).toContain("25 GiB");
      await expect(fs.readdir(root)).resolves.not.toContain("too-large.bin");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects voice control routes when AI control is disabled", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-config-voice-"),
    );
    const config = testConfig(root);
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.writeFile(
      path.join(config.dataDir, "config.json"),
      JSON.stringify({ global: { aiControlEnabled: false } }),
      "utf8",
    );
    const app = await buildServer(config);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "open terminal" },
      });

      expect(response.statusCode).toBe(403);
      expect(response.body).toContain("AI control is disabled");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects voice command routes when voice commands are disabled", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-config-voice-commands-"),
    );
    const config = testConfig(root);
    await fs.mkdir(config.dataDir, { recursive: true });
    await fs.writeFile(
      path.join(config.dataDir, "config.json"),
      JSON.stringify({ global: { voiceCommandsEnabled: false } }),
      "utf8",
    );
    const app = await buildServer(config);
    try {
      const transcript = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "open terminal" },
      });
      expect(transcript.statusCode).toBe(403);
      expect(transcript.body).toContain("Voice commands are disabled");

      const audio = await app.inject({
        method: "POST",
        url: "/api/voice/audio?filename=voice.webm",
        headers: { "content-type": "audio/webm" },
        payload: Buffer.from("audio"),
      });
      expect(audio.statusCode).toBe(403);
      expect(audio.body).toContain("Voice commands are disabled");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("proxies local web tabs through the Cloudx server and rewrites root asset URLs", async () => {
    let receivedProxyPost:
      | {
          method?: string;
          url?: string;
          headers: http.IncomingHttpHeaders;
          body: string;
        }
      | undefined;
    let receivedMainHeaders: http.IncomingHttpHeaders | undefined;
    const localServer = http.createServer((request, response) => {
      if (request.url === "/%20") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("encoded space path");
        return;
      }
      if (request.url?.startsWith("/api/submit")) {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          receivedProxyPost = {
            method: request.method,
            url: request.url,
            headers: request.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          };
          response.writeHead(201, {
            "content-type": "application/json",
            "set-cookie": "target_session=abc; Path=/",
          });
          response.end(
            JSON.stringify({
              ok: true,
              method: request.method,
              body: receivedProxyPost.body,
            }),
          );
        });
        return;
      }
      if (request.url?.startsWith("/@vite/client")) {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(
          'const socketHost = `${null || importMetaUrl.hostname}:${hmrPort || importMetaUrl.port}${"/"}`; const base = "/" || "/"; const base$1 = "/" || "/"; import "/@fs/tmp/cloudx-project/node_modules/vite/dist/client/env.mjs"; import "/@id/react";',
        );
        return;
      }
      if (request.url?.startsWith("/src/main.tsx")) {
        receivedMainHeaders = request.headers;
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(
          'import "/@fs/tmp/cloudx-project/packages/core/dist/schema.js"; const path = `/${fileName}`; fetch("/knowledge-graph.json?token=abc"); fetch(`/file-content.json?${params.toString()}`);',
        );
        return;
      }
      if (request.url?.startsWith("/assets/app.js")) {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end("fetch('/knowledge-graph.json?token=abc');");
        return;
      }
      if (request.url?.startsWith("/styles/site.css")) {
        response.writeHead(200, { "content-type": "text/css" });
        response.end(
          "body { background-image: url( \"/assets/bg.png\" ); } .icon { mask-image: url('/icons/mask.svg#shape'); }",
        );
        return;
      }
      if (request.url?.startsWith("/redirect-local")) {
        response.writeHead(302, {
          location: "/redirected/index.html?from=local",
        });
        response.end();
        return;
      }
      if (request.url?.startsWith("/redirect-external")) {
        response.writeHead(302, {
          location: "https://example.com/steal?redirect_token=abc#frag",
        });
        response.end();
        return;
      }
      if (request.url?.startsWith("/redirected/index.html")) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          "<!doctype html><html><head></head><body>Redirected Dashboard</body></html>",
        );
        return;
      }
      if (request.url?.startsWith("/huge")) {
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-length": String(25 * 1024 * 1024 + 1),
        });
        response.end("too large\n");
        return;
      }
      if (request.url?.startsWith("/header-only")) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(
          '<!doctype html><html><body><header><a href="/styles/site.css">Dashboard</a></header></body></html>',
        );
        return;
      }
      response.writeHead(200, {
        "content-type": "text/html",
        connection: "x-local-hop-by-hop",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'",
        "clear-site-data": '"cookies", "storage"',
        "set-cookie": [
          "local_web_session=abc; Path=/",
          "local_web_theme=dark; Path=/api/local-web",
        ],
        "x-local-hop-by-hop": "must-not-forward",
      });
      response.end(`<!doctype html><html><head>
        <link rel="stylesheet" href="/styles/site.css">
        <link rel="preload" as="image" imagesrcset="/hero-small.avif 1x, /hero-large.avif 2x">
        <script type="module">import { injectIntoGlobalHook } from "/@react-refresh"; injectIntoGlobalHook(window);</script>
        <script type="module" src="/@vite/client"></script>
        <script type="module" src="/assets/app.js"></script>
        <script type="module" src="/src/main.tsx"></script>
        </head><body><img src="/hero-fallback.png" srcset="/hero-small.png 400w, /hero-large.png 800w" alt="Dashboard">Dashboard</body></html>`);
    });
    await new Promise<void>((resolve) =>
      localServer.listen(0, "127.0.0.1", resolve),
    );
    const localPort = (localServer.address() as { port: number }).port;
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-local-web-proxy-"),
    );
    const registry = new PluginRegistry();
    registry.register(new LocalWebPlugin());
    const services = {
      plugins: registry,
      sessions: new SessionStore(
        registry,
        new PathPolicy([root]),
        new TabContextService(path.join(root, ".cloudx")),
      ),
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };

    const app = await buildServer(config, services);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "local-web",
          cwd: root,
          initialInput: { url: `http://127.0.0.1:${localPort}/?token=abc` },
        }),
      });
      const tabId = created.json().tab.id as string;
      const html = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/?token=abc`,
      });
      const viteClient = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/@vite/client`,
      });
      const main = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/src/main.tsx`,
      });
      const rangedMain = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/src/main.tsx`,
        headers: { range: "bytes=0-20", "if-range": '"etag"' },
      });
      const script = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/assets/app.js`,
      });
      const stylesheet = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/styles/site.css`,
      });
      const localRedirect = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/redirect-local`,
      });
      const externalRedirect = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/redirect-external`,
      });
      const externalRedirectWithToken = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/redirect-external?token=abc&secret=value`,
      });
      const hugeResponse = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/huge`,
      });
      const headerOnly = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/header-only`,
      });
      const postResponse = await app.inject({
        method: "POST",
        url: `/api/local-web/${tabId}/proxy/api/submit?token=abc`,
        headers: {
          accept: "application/json",
          authorization: "Bearer cloudx-secret",
          cookie: "cloudx_session=secret",
          "content-type": "application/json",
        },
        payload: JSON.stringify({ ok: true }),
      });
      const encodedSpacePath = await app.inject({
        method: "GET",
        url: `/api/local-web/${tabId}/proxy/%20`,
      });

      expect(html.statusCode).toBe(200);
      expect(html.headers["x-frame-options"]).toBeUndefined();
      expect(html.headers["content-security-policy"]).toBe("sandbox allow-downloads allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-pointer-lock allow-scripts");
      expect(html.headers["clear-site-data"]).toBeUndefined();
      expect(html.headers["set-cookie"]).toBeUndefined();
      expect(html.headers["x-local-hop-by-hop"]).toBeUndefined();
      expect(html.body).toContain(
        `<base href="/api/local-web/${tabId}/proxy/">`,
      );
      expect(html.body).toContain(
        `from "/api/local-web/${tabId}/proxy/@react-refresh"`,
      );
      expect(html.body).toContain(
        `href="/api/local-web/${tabId}/proxy/styles/site.css"`,
      );
      expect(html.body).toContain(
        `imagesrcset="/api/local-web/${tabId}/proxy/hero-small.avif 1x, /api/local-web/${tabId}/proxy/hero-large.avif 2x"`,
      );
      expect(html.body).toContain(
        `src="/api/local-web/${tabId}/proxy/@vite/client"`,
      );
      expect(html.body).toContain(
        `src="/api/local-web/${tabId}/proxy/assets/app.js"`,
      );
      expect(html.body).toContain(
        `src="/api/local-web/${tabId}/proxy/src/main.tsx"`,
      );
      expect(html.body).toContain(
        `src="/api/local-web/${tabId}/proxy/hero-fallback.png"`,
      );
      expect(html.body).toContain(
        `srcset="/api/local-web/${tabId}/proxy/hero-small.png 400w, /api/local-web/${tabId}/proxy/hero-large.png 800w"`,
      );
      expect(viteClient.statusCode).toBe(200);
      expect(viteClient.body).toContain(
        `/api/local-web/${tabId}/proxy/@fs/tmp/cloudx-project/node_modules/vite/dist/client/env.mjs`,
      );
      expect(viteClient.body).toContain(
        `/api/local-web/${tabId}/proxy/@id/react`,
      );
      expect(viteClient.body).toContain(`"/api/local-web/${tabId}/proxy-ws/"`);
      expect(viteClient.body).toContain(
        `"/api/local-web/${tabId}/proxy/" || "/"`,
      );
      expect(main.statusCode).toBe(200);
      expect(main.body).toContain(
        `/api/local-web/${tabId}/proxy/@fs/tmp/cloudx-project/packages/core/dist/schema.js`,
      );
      expect(main.body).toContain(
        `/api/local-web/${tabId}/proxy/knowledge-graph.json?token=abc`,
      );
      expect(main.body).toContain("const path = `/api/local-web/");
      expect(main.body).toContain(`${tabId}/proxy/\${fileName}\`;`);
      expect(main.body).toContain(
        `/api/local-web/${tabId}/proxy/file-content.json?`,
      );
      expect(rangedMain.statusCode).toBe(200);
      expect(receivedMainHeaders?.range).toBeUndefined();
      expect(receivedMainHeaders?.["if-range"]).toBeUndefined();
      expect(script.statusCode).toBe(200);
      expect(script.body).toContain(
        `/api/local-web/${tabId}/proxy/knowledge-graph.json?token=abc`,
      );
      expect(stylesheet.statusCode).toBe(200);
      expect(stylesheet.body).toContain(
        `url("/api/local-web/${tabId}/proxy/assets/bg.png")`,
      );
      expect(stylesheet.body).toContain(
        `url('/api/local-web/${tabId}/proxy/icons/mask.svg#shape')`,
      );
      expect(localRedirect.statusCode).toBe(200);
      expect(localRedirect.body).toContain("Redirected Dashboard");
      expect(localRedirect.body).toContain(
        `<base href="/api/local-web/${tabId}/proxy/redirected/">`,
      );
      expect(externalRedirect.statusCode).toBe(502);
      expect(externalRedirect.headers["content-security-policy"]).toBe(html.headers["content-security-policy"]);
      expect(externalRedirect.body).toContain(
        "redirected outside its configured origin",
      );
      expect(externalRedirect.body).toContain("https://example.com/steal");
      expect(externalRedirect.body).not.toContain("redirect_token=abc");
      expect(externalRedirect.body).not.toContain("#frag");
      expect(externalRedirectWithToken.statusCode).toBe(502);
      expect(externalRedirectWithToken.body).toContain(
        "/redirect-external</code>",
      );
      expect(externalRedirectWithToken.body).not.toContain("token=abc");
      expect(externalRedirectWithToken.body).not.toContain("secret=value");
      expect(hugeResponse.statusCode).toBe(502);
      expect(hugeResponse.body).toContain("proxy response limit");
      expect(headerOnly.statusCode).toBe(200);
      expect(headerOnly.body).toContain(
        `<html><head><base href="/api/local-web/${tabId}/proxy/"></head><body><header><a href="/api/local-web/${tabId}/proxy/styles/site.css">Dashboard</a></header>`,
      );
      expect(headerOnly.body).not.toContain("<header><base");
      expect(postResponse.statusCode).toBe(201);
      expect(postResponse.headers["set-cookie"]).toBeUndefined();
      expect(JSON.parse(postResponse.body)).toEqual({
        ok: true,
        method: "POST",
        body: JSON.stringify({ ok: true }),
      });
      expect(receivedProxyPost).toMatchObject({
        method: "POST",
        url: "/api/submit?token=abc",
        body: JSON.stringify({ ok: true }),
      });
      expect(receivedProxyPost?.headers.accept).toBe("application/json");
      expect(receivedProxyPost?.headers["content-type"]).toBe(
        "application/json",
      );
      expect(receivedProxyPost?.headers.authorization).toBeUndefined();
      expect(receivedProxyPost?.headers.cookie).toBeUndefined();
      expect(encodedSpacePath.statusCode).toBe(200);
      expect(encodedSpacePath.body).toBe("encoded space path");
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });

  it("proxies local web websocket connections through the Cloudx server", async () => {
    const localServer = http.createServer();
    const wsServer = new WebSocketServer({ server: localServer });
    let upstreamUrl = "";
    wsServer.on("connection", (socket, request) => {
      upstreamUrl = request.url ?? "";
      socket.on("message", (message, isBinary) => {
        socket.send(message, { binary: isBinary });
      });
    });
    await new Promise<void>((resolve) =>
      localServer.listen(0, "127.0.0.1", resolve),
    );
    const localPort = (localServer.address() as { port: number }).port;
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-local-web-ws-"),
    );
    const registry = new PluginRegistry();
    registry.register(new LocalWebPlugin());
    const services = {
      plugins: registry,
      sessions: new SessionStore(
        registry,
        new PathPolicy([root]),
        new TabContextService(path.join(root, ".cloudx")),
      ),
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      trustedOrigins: ["http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "local-web",
          cwd: root,
          initialInput: { url: `http://127.0.0.1:${localPort}/?token=abc` },
        }),
      });
      const tabId = created.json().tab.id as string;
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/api/local-web/${tabId}/proxy-ws/socket.io/?transport=websocket`,
        "vite-hmr",
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client?.once("open", resolve);
        client?.once("error", reject);
      });
      const received = new Promise<string>((resolve) => {
        client?.once("message", (message) => resolve(message.toString()));
      });
      client.send("ping");

      await expect(received).resolves.toBe("ping");
      expect(upstreamUrl).toBe("/socket.io/?transport=websocket");
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
      wsServer.close();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });

  it("caps local web websocket messages queued while the upstream socket connects", async () => {
    const localServer = http.createServer();
    const heldUpgradeSockets: Array<{ destroy(): void }> = [];
    localServer.on("upgrade", (_request, socket) => {
      heldUpgradeSockets.push(socket);
    });
    await new Promise<void>((resolve) =>
      localServer.listen(0, "127.0.0.1", resolve),
    );
    const localPort = (localServer.address() as { port: number }).port;
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-local-web-ws-pending-"),
    );
    const registry = new PluginRegistry();
    registry.register(new LocalWebPlugin());
    const services = {
      plugins: registry,
      sessions: new SessionStore(
        registry,
        new PathPolicy([root]),
        new TabContextService(path.join(root, ".cloudx")),
      ),
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      trustedOrigins: ["http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "local-web",
          cwd: root,
          initialInput: { url: `http://127.0.0.1:${localPort}/` },
        }),
      });
      const tabId = created.json().tab.id as string;
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/api/local-web/${tabId}/proxy-ws/`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client?.once("open", resolve);
        client?.once("error", reject);
      });
      const closed = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          client?.once("close", (code, reason) =>
            resolve({ code, reason: reason.toString() }),
          );
        },
      );

      for (let index = 0; index < 17; index += 1) {
        client.send("queued");
      }

      await expect(closed).resolves.toMatchObject({
        code: 1011,
        reason: expect.stringContaining("pending queue"),
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
      for (const socket of heldUpgradeSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });

  it("maps abnormal local web websocket upstream closes to valid client close codes", async () => {
    const localServer = http.createServer();
    const wsServer = new WebSocketServer({ server: localServer });
    wsServer.on("connection", (socket) => {
      setTimeout(() => socket.terminate(), 0);
    });
    await new Promise<void>((resolve) =>
      localServer.listen(0, "127.0.0.1", resolve),
    );
    const localPort = (localServer.address() as { port: number }).port;
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-local-web-ws-abnormal-"),
    );
    const registry = new PluginRegistry();
    registry.register(new LocalWebPlugin());
    const services = {
      plugins: registry,
      sessions: new SessionStore(
        registry,
        new PathPolicy([root]),
        new TabContextService(path.join(root, ".cloudx")),
      ),
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      trustedOrigins: ["http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tabs",
        payload: await withActiveTabPlacement(app, {
          pluginId: "local-web",
          cwd: root,
          initialInput: { url: `http://127.0.0.1:${localPort}/` },
        }),
      });
      const tabId = created.json().tab.id as string;
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/api/local-web/${tabId}/proxy-ws/`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client?.once("open", resolve);
        client?.once("error", reject);
      });
      const closed = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          client?.once("close", (code, reason) =>
            resolve({ code, reason: reason.toString() }),
          );
        },
      );

      await expect(closed).resolves.toEqual({ code: 1011, reason: "" });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
      for (const socket of wsServer.clients) {
        socket.terminate();
      }
      wsServer.close();
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });

  it.skipIf(process.platform !== "linux")("rebuilds a stalled broker-backed web mirror through the production WebSocket while native work and another tab continue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-mirror-recovery-"));
    const socketPath = path.join(root, "broker.sock");
    const nativeFactory = new NodePtyTerminalProcessFactory();
    const broker = new TerminalBroker(socketPath, nativeFactory);
    await broker.start();
    const factory = new DurableTerminalProcessFactory(socketPath, nativeFactory);
    const command = path.join(root, "continuous-output.mjs");
    const unexpectedInput = path.join(root, "unexpected-input");
    await fs.writeFile(command, `
      import fs from 'node:fs';
      console.log('NATIVE_PID=' + process.pid);
      process.stdin.on('data', () => fs.writeFileSync(${JSON.stringify(unexpectedInput)}, 'unexpected input'));
      let tick = 0;
      setInterval(() => console.log('LIVE_' + (++tick) + '=' + process.pid + '_界🙂'), 10);
    `);
    const launch = (id: string) => factory.spawn(process.execPath, [command], { cwd: root, env: process.env, cols: 100, rows: 30, sessionId: id });
    const terminal = await launch("active-native-work");
    const otherTerminal = await launch("parallel-native-work");
    const now = new Date().toISOString();
    const tab = { id: "tab-1", pluginId: "codex-terminal", title: "Active worker", cwd: root, status: "running" as const,
      indicator: { color: "green" as const, label: "Running", updatedAt: now }, createdAt: now, updatedAt: now };
    const nativeWork = { version: 1 as const, tabId: tab.id, executionId: "native-execution", threadId: "exact-thread", turnId: "active-turn",
      turnStatus: "running" as const, goalStatus: "active" as const, updatedAt: now };
    const stopObserving = vi.fn();
    const session = new CodexTerminalSession(tab, terminal, undefined, { closeOnExit: false, initialNativeWork: nativeWork,
      observeConversation: () => stopObserving, restoreInput: () => ({ threadId: "exact-thread", accountId: "exact-account", cwd: root }) });
    const parallel = new CodexTerminalSession({ ...tab, id: "parallel" }, otherTerminal);
    const services = terminalRouteTestServices(root, session);
    vi.spyOn(services.sessions, "getSession").mockImplementation((id) => id === "parallel" ? parallel : session);
    const app = await buildServer(testConfig(root), services);
    const clients: WebSocket[] = [];
    const rendered = new TerminalScreen();
    const frames: Array<{ type: string; data: string; cols?: number; rows?: number }> = [];
    const parallelFrames: typeof frames = [];
    const write = vi.spyOn(terminal, "write");
    const kill = vi.spyOn(terminal, "kill");
    const terminate = vi.spyOn(terminal, "terminate");
    let pressure: ReturnType<typeof setInterval> | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      const connect = (id: string, receive: (frame: typeof frames[number]) => void) => {
        const client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/${id}`, { headers: { host: "localhost" } });
        clients.push(client);
        client.on("message", (raw) => receive(JSON.parse(raw.toString())));
        return client;
      };
      const client = connect(tab.id, (frame) => {
        frames.push(frame);
        if (frame.type === "screen") rendered.restore({ data: frame.data, cols: frame.cols!, rows: frame.rows! });
        else rendered.write(frame.data);
      });
      const otherClient = connect("parallel", (frame) => { parallelFrames.push(frame); });
      await Promise.all([waitForWebSocketOpen(client), waitForWebSocketOpen(otherClient)]);
      await vi.waitFor(() => expect(frames[0]).toMatchObject({ type: "screen" }));
      await vi.waitFor(() => expect(frames.map((frame) => frame.data).join("")).toMatch(/NATIVE_PID=(\d+)/u));
      const pid = Number(/NATIVE_PID=(\d+)/u.exec(frames.map((frame) => frame.data).join(""))![1]);
      const restoreIdentity = session.restoreInput();
      const mirror = (session as unknown as { screen: TerminalScreen }).screen;
      await mirror.flush();
      const parser = (mirror as unknown as { terminal: { write(data: string, callback: () => void): void } }).terminal;
      vi.spyOn(parser, "write").mockImplementationOnce(() => {});
      await vi.waitFor(() => expect(mirror.diagnostics().pendingBytes).toBeGreaterThan(0));
      const blankFrames: typeof frames = [];
      const blankClient = connect(tab.id, (frame) => { blankFrames.push(frame); });
      const blankClosed = readWebSocketClose(blankClient);
      await waitForWebSocketOpen(blankClient);
      pressure = setInterval(() => { const until = performance.now() + 8; while (performance.now() < until) { /* Active web CPU pressure. */ } }, 16);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const before = mirror.diagnostics();
      const diagnosticsSource = session.terminalDiagnostics.bind(session);
      const diagnosticsSpy = vi.spyOn(session, "terminalDiagnostics").mockImplementation(() => ({
        ...diagnosticsSource(), output: "private conversation body", native: { ...diagnosticsSource().native, message: "private credentials" }
      }));
      const diagnosticsBefore = await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/terminal-diagnostics` });
      expect(diagnosticsBefore.statusCode).toBe(200);
      expect(diagnosticsBefore.headers["cache-control"]).toBe("no-store");
      expect(diagnosticsBefore.json()).toMatchObject({ tabId: tab.id, recoverable: true, native: { turnStatus: "running", goalStatus: "active" } });
      expect(diagnosticsBefore.json().screen.pendingBytes).toBeGreaterThan(0);
      expect(diagnosticsBefore.body).not.toContain("exact-account");
      expect(diagnosticsBefore.body).not.toContain("exact-thread");
      expect(diagnosticsBefore.body).not.toContain("LIVE_");
      expect(diagnosticsBefore.body).not.toContain("private");
      diagnosticsSpy.mockReturnValueOnce({ ...diagnosticsSource(), tabId: "different-tab" });
      expect((await app.inject({ method: "GET", url: `/api/tabs/${tab.id}/terminal-diagnostics` })).statusCode).toBe(500);
      diagnosticsSpy.mockRestore();
      expect(blankFrames).toEqual([]);
      const oldParallelFrames = parallelFrames.length;
      const started = performance.now();
      const rebuilt = await app.inject({ method: "POST", url: `/api/tabs/${tab.id}/terminal-mirror/rebuild`, headers: { origin: "http://localhost" }, payload: {} });
      expect(rebuilt.statusCode).toBe(200);
      expect(rebuilt.json()).toEqual({ rebuilt: true, tabId: tab.id });
      await vi.waitFor(() => expect(frames.filter((frame) => frame.type === "screen")).toHaveLength(2));
      const replacementMs = performance.now() - started;
      await expect(blankClosed).resolves.toEqual({ code: 1008, reason: "Rebuild terminal mirror." });
      const replacementAt = frames.reduce((last, frame, index) => frame.type === "screen" ? index : last, -1);
      await vi.waitFor(() => expect(frames.slice(replacementAt + 1).some((frame) => frame.type === "data" && frame.data.includes(`=${pid}_界🙂`))).toBe(true));
      expect((await rendered.snapshot()).data).toContain(`=${pid}_界🙂`);
      await vi.waitFor(() => expect(parallelFrames.length).toBeGreaterThan(oldParallelFrames));
      const reconnectedAt = performance.now();
      let firstFrameMs = 0;
      const reconnected = connect(tab.id, () => { if (!firstFrameMs) firstFrameMs = performance.now() - reconnectedAt; });
      const first = readWebSocketJsonFrame(reconnected, 5_000);
      await waitForWebSocketOpen(reconnected);
      expect((await first).message).toMatchObject({ type: "screen" });
      expect(replacementMs).toBeLessThan(5_000);
      expect(firstFrameMs).toBeLessThan(5_000);
      expect(session.nativeWork()).toBe(nativeWork);
      expect(session.restoreInput()).toEqual(restoreIdentity);
      expect(session.tab).toBe(tab);
      expect(session.hasExited()).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(stopObserving).not.toHaveBeenCalled();
      expect(await fs.access(`/proc/${pid}`).then(() => true, () => false)).toBe(true);
      expect(await fs.access(unexpectedInput).then(() => true, () => false)).toBe(false);
      expect(client.readyState).toBe(WebSocket.OPEN);
      expect(otherClient.readyState).toBe(WebSocket.OPEN);
      console.info("TERMINAL_WS_MIRROR_RECOVERY " + JSON.stringify({ replacementMs, firstFrameMs, before, after: session.terminalDiagnostics().screen, nativePid: pid }));
    } finally {
      if (pressure) clearInterval(pressure);
      for (const client of clients) client.terminate();
      session.detach();
      parallel.detach();
      rendered.discard();
      await app.close();
      await broker.stop();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("protects mirror rebuild requests from untrusted origins, input injection, and unsupported sessions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-rebuild-contract-"));
    const rebuildTerminalMirror = vi.fn(async () => {});
    const session = { snapshot: () => ({ recentOutput: "" }), rebuildTerminalMirror };
    const services = terminalRouteTestServices(root, session);
    const app = await buildServer(testConfig(root), services);
    const url = "/api/tabs/tab-1/terminal-mirror/rebuild";
    try {
      for (const origin of [undefined, "https://untrusted.example"]) {
        const response = await app.inject({ method: "POST", url, headers: origin ? { origin } : {}, payload: {} });
        expect(response.statusCode).toBe(403);
      }
      for (const payload of [{ input: "restart native turn" }, { threadId: "another-thread" }, []]) {
        expect((await app.inject({ method: "POST", url, headers: { origin: "http://localhost" }, payload })).statusCode).toBe(400);
      }
      expect((await app.inject({ method: "POST", url, headers: { origin: "http://localhost" }, payload: { data: "x".repeat(1025) } })).statusCode).toBe(413);
      expect(rebuildTerminalMirror).not.toHaveBeenCalled();
      vi.spyOn(services.sessions, "getSession").mockReturnValue({ snapshot: session.snapshot } as unknown as ReturnType<SessionStore["getSession"]>);
      expect((await app.inject({ method: "POST", url, headers: { origin: "http://localhost" }, payload: {} })).statusCode).toBe(409);
      expect((await app.inject({ method: "GET", url: "/api/tabs/tab-1/terminal-diagnostics" })).statusCode).toBe(409);
    } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it.each([
    ["ASCII", "r", 1_048_601],
    ["maximum JSON expansion", "\u0000", 6_291_481],
  ])("queues live output behind an actually buffered %s replay", async (_label, character, payloadBytes) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-corked-replay-"));
    const replay = String(character).repeat(TERMINAL_WS_MAX_BUFFERED_BYTES);
    const serializedReplay = JSON.stringify({ type: "data", data: replay });
    const dispose = vi.fn();
    const write = vi.fn();
    const stop = vi.fn();
    let onData: ((data: string) => void) | undefined;
    const session = {
      snapshot: () => ({ recentOutput: replay }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return dispose;
      },
      write,
      stop,
    };
    let serverSocket: WebSocket | undefined;
    let corkedSocket: Socket | undefined;
    const replayComplete = vi.fn();
    const originalSend = WebSocket.prototype.send;
    const sendSpy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data: unknown, ...args: unknown[]) {
      if (data === serializedReplay && !serverSocket) {
        serverSocket = this;
        corkedSocket = (this as WebSocket & { _socket: Socket })._socket;
        corkedSocket.cork();
        const complete = args.at(-1) as (error?: Error) => void;
        Reflect.apply(originalSend, this, [data, (error?: Error) => {
          replayComplete(error);
          complete(error);
        }]);
        return;
      }
      Reflect.apply(originalSend, this, [data, ...args]);
    });
    const services = terminalRouteTestServices(root, session);
    const getSession = vi.spyOn(services.sessions, "getSession");
    const app = await buildServer(
      { ...testConfig(root), terminalReplayBytes: TERMINAL_WS_MAX_BUFFERED_BYTES },
      services,
    );
    let client: WebSocket | undefined;
    const received: Array<{ type: string; data: string }> = [];
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      client.on("message", (raw) => received.push(JSON.parse(raw.toString())));
      await waitForWebSocketOpen(client);
      expect(Buffer.byteLength(serializedReplay)).toBe(payloadBytes);
      expect(serverSocket!.bufferedAmount).toBe(Number(payloadBytes) + 10);
      expect(replayComplete).not.toHaveBeenCalled();
      expect(received).toEqual([]);
      expect(onData).toBeTypeOf("function");
      const close = vi.spyOn(serverSocket!, "close");

      onData!("tick");

      expect({ state: serverSocket!.readyState, closes: close.mock.calls, disposals: dispose.mock.calls.length })
        .toEqual({ state: WebSocket.OPEN, closes: [], disposals: 0 });
      expect(serverSocket!.bufferedAmount).toBe(Number(payloadBytes) + 10 + 31);
      expect(replayComplete).not.toHaveBeenCalled();
      expect(received).toEqual([]);
      corkedSocket!.uncork();
      await vi.waitFor(() => expect(received).toEqual([
        { type: "data", data: replay },
        { type: "data", data: "tick" },
      ]), { timeout: 5_000 });
      expect(replayComplete).toHaveBeenCalledTimes(1);
      client.send(JSON.stringify({ type: "input", data: "same-session-input" }));
      await vi.waitFor(() => expect(write).toHaveBeenCalledWith("same-session-input"));
      expect(getSession).toHaveBeenCalledExactlyOnceWith("tab-1");
      expect(getSession.mock.results[0]?.value).toBe(session);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      corkedSocket?.uncork();
      sendSpy.mockRestore();
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("replays a raw-limit maximum-expansion terminal snapshot before live output", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-replay-max-"));
    const replayLimit = TERMINAL_WS_MAX_BUFFERED_BYTES;
    const recentOutput = "\u0000".repeat(replayLimit);
    let onData: ((data: string) => void) | undefined;
    const dispose = vi.fn();
    const session = {
      snapshot: () => ({ recentOutput }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return dispose;
      },
    };
    const app = await buildServer(
      { ...testConfig(root), terminalReplayBytes: replayLimit },
      terminalRouteTestServices(root, session),
    );
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      const replayFrame = readWebSocketJsonFrame(client, 5_000);
      await waitForWebSocketOpen(client);

      await expect(replayFrame).resolves.toEqual({
        bytes: 6_291_481,
        message: { type: "data", data: recentOutput },
      });
      const liveFrame = readWebSocketJsonFrame(client);
      onData!("live-after-replay");
      await expect(liveFrame).resolves.toEqual({
        bytes: Buffer.byteLength(JSON.stringify({ type: "data", data: "live-after-replay" }), "utf8"),
        message: { type: "data", data: "live-after-replay" },
      });
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("rejects a terminal replay above the configured raw UTF-8 limit before subscription", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-replay-raw-limit-"));
    const onData = vi.fn();
    const session = {
      snapshot: () => ({ recentOutput: "x".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES + 1) }),
      onData,
    };
    const app = await buildServer(
      { ...testConfig(root), terminalReplayBytes: TERMINAL_WS_MAX_BUFFERED_BYTES },
      terminalRouteTestServices(root, session),
    );
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      const received = vi.fn();
      client.on("message", received);
      const closed = readWebSocketClose(client);

      await expect(closed).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      expect(received).not.toHaveBeenCalled();
      expect(onData).not.toHaveBeenCalled();
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("emits no synthetic replay frame when the retained terminal output is empty", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-empty-replay-"));
    let onData: ((data: string) => void) | undefined;
    const session = {
      snapshot: () => ({ recentOutput: "" }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return () => undefined;
      },
    };
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      const firstFrame = readWebSocketJsonFrame(client);
      await waitForWebSocketOpen(client);
      onData!("first-live-frame");

      await expect(firstFrame).resolves.toEqual({
        bytes: Buffer.byteLength(JSON.stringify({ type: "data", data: "first-live-frame" }), "utf8"),
        message: { type: "data", data: "first-live-frame" },
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("bounds automatic pongs for a stalled terminal peer and keeps the session available on reconnect", async () => {
    const fixture = await terminalSocketFixture("empty");
    const { connection } = fixture;
    const pongs: string[] = [];
    connection.client.on("pong", (data) => pongs.push(data.toString()));
    try {
      fixture.uncork(connection.server);
      connection.client.ping("healthy");
      await vi.waitFor(() => expect(pongs).toEqual(["healthy"]));

      fixture.cork(connection.server);
      const queuedPongBytes: number[] = [];
      connection.server.on("ping", () => queuedPongBytes.push(connection.server.bufferedAmount));
      // ws defaults to 60 pending automatic pongs. Each unmasked one-byte pong is three wire bytes.
      const pendingPongLimit = 60;
      for (let ping = 0; ping < pendingPongLimit; ping++) connection.client.ping("x");
      await vi.waitFor(() => expect(queuedPongBytes).toHaveLength(pendingPongLimit));
      expect(connection.server.readyState).toBe(WebSocket.OPEN);
      expect(connection.server.bufferedAmount).toBe(pendingPongLimit * 3);
      expect(pongs).toEqual(["healthy"]);

      connection.client.ping("x");
      await vi.waitFor(() => expect(connection.client.readyState).toBe(WebSocket.CLOSED));
      await expect(connection.closed).resolves.toEqual({ code: 1006, reason: "" });
      expect(Math.max(...queuedPongBytes)).toBe(pendingPongLimit * 3);
      expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
      expect(fixture.stop).not.toHaveBeenCalled();
      fixture.uncork(connection.server);

      const replacement = await fixture.connect();
      const replacementPongs: string[] = [];
      replacement.client.on("pong", (data) => replacementPongs.push(data.toString()));
      replacement.client.ping("reconnected");
      await vi.waitFor(() => expect(replacementPongs).toEqual(["reconnected"]));
      replacement.client.send(JSON.stringify({ type: "input", data: "same-session-input" }));
      await vi.waitFor(() => expect(replacement.frames.map((frame) => frame.message.data)).toEqual(["echo:same-session-input"]));
      fixture.emit("live-after-reconnect");
      await vi.waitFor(() => expect(replacement.frames.at(-1)?.message.data).toBe("live-after-reconnect"));
      expect(fixture.getSession).toHaveBeenCalledTimes(2);
      expect(fixture.getSession.mock.results.every((result) => result.value === fixture.session)).toBe(true);
      expect(fixture.disposers[1]).not.toHaveBeenCalled();
      expect(fixture.stop).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  describe.each(["pending", "drained", "settled", "empty"] as const)("terminal live reservations with %s replay", (phase) => {
    it.each([
      [125, 2], [126, 4], [65_535, 4], [65_536, 10],
    ])("counts the real %i-byte payload header at the exact admission boundary", async (payloadBytes, headerBytes) => {
      for (const excess of [0, 1]) {
        const fixture = await terminalSocketFixture(phase);
        try {
          const connection = fixture.connection;
          const start = fixture.sends.length;
          const pendingBefore = connection.server.bufferedAmount;
          fixture.emit("a".repeat(payloadBytes - 25));
          expect(connection.server.bufferedAmount - pendingBefore).toBe(payloadBytes + headerBytes);
          const nextPayload = TERMINAL_WS_MAX_BUFFERED_BYTES - payloadBytes - headerBytes + excess;
          const next = "b".repeat(nextPayload - 25);
          fixture.emit(next);
          expect(fixture.sends.length - start).toBe(excess ? 1 : 2);
          if (excess) {
            expect(connection.server.readyState).toBe(WebSocket.CLOSING);
            fixture.uncork(connection.server);
            await expect(connection.closed).resolves.toMatchObject({ code: 1011 });
            expect(connection.frames.some((frame) => frame.message.data === next)).toBe(false);
            expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
          } else {
            expect(connection.server.readyState).toBe(WebSocket.OPEN);
            expect(connection.server.bufferedAmount - pendingBefore).toBe(TERMINAL_WS_MAX_BUFFERED_BYTES + 10);
            fixture.uncork(connection.server);
            await vi.waitFor(() => expect(fixture.sends.every((send) => send.completed)).toBe(true));
            fixture.sends.forEach((send) => send.callback());
            const beforeFresh = fixture.sends.length;
            fixture.emit("after-release");
            await vi.waitFor(() => expect(connection.frames.at(-1)?.message.data).toBe("after-release"));
            expect(fixture.sends).toHaveLength(beforeFresh + 1);
          }
          expect(fixture.stop).not.toHaveBeenCalled();
        } finally {
          await fixture.dispose();
        }
      }
    }, 10_000);

    it("rejects accumulated individually permitted live output before the next send", async () => {
      const fixture = await terminalSocketFixture(phase);
      try {
        const start = fixture.sends.length;
        const pendingBefore = fixture.connection.server.bufferedAmount;
        fixture.emit("tick");
        fixture.emit("a".repeat(400_000 - 25));
        fixture.emit("b".repeat(400_000 - 25));
        expect(fixture.connection.server.bufferedAmount - pendingBefore).toBe(800_051);
        fixture.emit("rejected:" + "c".repeat(400_000));
        expect(fixture.sends.length - start).toBe(3);
        fixture.uncork(fixture.connection.server);
        await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
        expect(fixture.connection.frames.some((frame) => frame.message.data.startsWith("rejected:"))).toBe(false);
        expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
        expect(fixture.stop).not.toHaveBeenCalled();
      } finally {
        await fixture.dispose();
      }
    });

    it("rejects a single oversized live frame even when it equals the replay", async () => {
      const fixture = await terminalSocketFixture(phase);
      try {
        fixture.emit("tick");
        const before = fixture.sends.length;
        fixture.emit("r".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES));
        expect(fixture.sends).toHaveLength(before);
        fixture.uncork(fixture.connection.server);
        await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
        expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
        expect(fixture.stop).not.toHaveBeenCalled();
      } finally {
        await fixture.dispose();
      }
    });
  });

  it("does not lend replay credit when the original replay drains immediately", async () => {
    const fixture = await terminalSocketFixture("empty", { replay: "short replay" });
    try {
      const replay = fixture.sends[0]!;
      expect(replay.bufferedAfter).toBe(0);
      expect(replay.completed).toBe(true);
      fixture.emit("a".repeat(600_000 - 25));
      fixture.emit("b".repeat(600_000 - 25));
      expect(fixture.sends).toHaveLength(2);
      fixture.uncork(fixture.connection.server);
      await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
    } finally {
      await fixture.dispose();
    }
  });

  it("settles each live reservation once while a different live frame remains queued", async () => {
    const fixture = await terminalSocketFixture("empty");
    try {
      fixture.emit("a".repeat(100_000 - 25));
      fixture.uncork(fixture.connection.server);
      await vi.waitFor(() => expect(fixture.sends[0]?.completed).toBe(true));
      const first = fixture.sends[0]!;
      first.callback();
      fixture.emit("b".repeat(600_000 - 25));
      await vi.waitFor(() => expect(fixture.sends[1]?.completed).toBe(true));
      fixture.cork(fixture.connection.server);
      fixture.emit("c".repeat(100_000 - 25));
      expect(fixture.connection.server.bufferedAmount).toBe(100_010);
      first.callback();
      first.callback(new Error("error after successful completion"));
      expect(fixture.connection.server.readyState).toBe(WebSocket.OPEN);
      expect(fixture.disposers[0]).not.toHaveBeenCalled();
      fixture.emit("d".repeat(400_000 - 25));
      expect(fixture.sends).toHaveLength(3);
      fixture.uncork(fixture.connection.server);
      await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
      first.callback(new Error("late error"));
      fixture.sends[2]!.callback();
      expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
      expect(fixture.stop).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it("replay settlement preserves outstanding live reservations and cannot rearm replay", async () => {
    const fixture = await terminalSocketFixture("pending");
    try {
      fixture.emit("a".repeat(600_000 - 25));
      fixture.uncork(fixture.connection.server);
      await vi.waitFor(() => expect(fixture.sends.every((send) => send.completed)).toBe(true));
      fixture.sends[0]!.callback();
      fixture.sends[0]!.callback(new Error("duplicate replay error"));
      fixture.cork(fixture.connection.server);
      fixture.emit("tick");
      expect(fixture.connection.server.readyState).toBe(WebSocket.OPEN);
      fixture.emit("b".repeat(500_000 - 25));
      expect(fixture.sends).toHaveLength(3);
      fixture.uncork(fixture.connection.server);
      await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
      expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.dispose();
    }
  });

  it.each(["success", "error"] as const)("handles synchronous live callback %s during registration", async (completion) => {
    const fixture = await terminalSocketFixture("empty", {
      registrationOutput: "registration-output",
      synchronousCompletion: completion,
    });
    try {
      if (completion === "error") {
        await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
        expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
      } else {
        expect(fixture.disposers[0]).not.toHaveBeenCalled();
        fixture.emit("a".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES - 25));
        expect(fixture.sends).toHaveLength(2);
        expect(fixture.connection.server.readyState).toBe(WebSocket.OPEN);
        fixture.sends[0]!.callback(new Error("duplicate synchronous callback"));
        expect(fixture.disposers[0]).not.toHaveBeenCalled();
      }
      expect(fixture.stop).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it.each(["success", "error"] as const)("handles synchronous replay callback %s before send returns", async (completion) => {
    const fixture = await terminalSocketFixture("pending", { synchronousCompletion: completion });
    try {
      if (completion === "error") {
        fixture.uncork(fixture.connection.server);
        await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
        expect(fixture.disposers).toHaveLength(0);
      } else {
        // Although the callback says success, the deliberately corked wire is
        // still full. Synchronous completion must not install replay credit.
        fixture.emit("tick");
        expect(fixture.sends).toHaveLength(1);
        fixture.uncork(fixture.connection.server);
        await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
        expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
      }
      fixture.sends[0]!.callback(new Error("late replay callback"));
      expect(fixture.stop).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it("invalidates an asynchronous live send error once", async () => {
    const fixture = await terminalSocketFixture("empty");
    try {
      fixture.emit("pending-live");
      const callback = fixture.sends[0]!.callback;
      callback(new Error("asynchronous live write failure"));
      fixture.emit("after-error");
      callback();
      callback(new Error("duplicate error"));
      fixture.connection.server.emit("error", new Error("socket error after failure"));
      fixture.uncork(fixture.connection.server);
      await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
      expect(fixture.sends).toHaveLength(1);
      expect(fixture.disposers[0]).toHaveBeenCalledTimes(1);
      expect(fixture.stop).not.toHaveBeenCalled();
    } finally {
      await fixture.dispose();
    }
  });

  it.each(["close", "error"] as const)("ignores late callbacks after socket %s and reattaches the same terminal", async (event) => {
    const fixture = await terminalSocketFixture("pending");
    try {
      const first = fixture.connection;
      fixture.emit("old-live");
      const oldCallbacks = fixture.sends.map((send) => send.callback);
      fixture.uncork(first.server);
      await vi.waitFor(() => expect(fixture.sends.every((send) => send.completed)).toBe(true));
      if (event === "error") {
        first.server.emit("error", new Error("connection failed"));
        first.server.close();
      } else {
        first.client.close();
      }
      await first.closed;
      await vi.waitFor(() => expect(fixture.disposers[0]).toHaveBeenCalledTimes(1));
      const replacement = await fixture.connect();
      fixture.emit("a".repeat(600_000 - 25));
      const count = fixture.sends.length;
      oldCallbacks.forEach((callback) => {
        callback();
        callback(new Error("old connection callback"));
      });
      expect(replacement.server.readyState).toBe(WebSocket.OPEN);
      expect(fixture.disposers[1]).not.toHaveBeenCalled();
      expect(fixture.sends).toHaveLength(count);
      fixture.uncork(replacement.server);
      await vi.waitFor(() => expect(fixture.sends.every((send) => send.completed)).toBe(true));
      fixture.sends.filter((send) => send.socket === replacement.server).forEach((send) => send.callback());
      replacement.client.send(JSON.stringify({ type: "input", data: "reattached" }));
      replacement.client.send(JSON.stringify({ type: "resize", cols: 120, rows: 32 }));
      await vi.waitFor(() => {
        expect(replacement.frames.some((frame) => frame.message.data === "echo:reattached")).toBe(true);
        expect(replacement.frames.some((frame) => frame.message.data === "resize:120x32")).toBe(true);
      });
      expect(fixture.getSession).toHaveBeenCalledTimes(2);
      expect(fixture.getSession.mock.calls).toEqual([["tab-1"], ["tab-1"]]);
      expect(fixture.getSession.mock.results.every((result) => result.value === fixture.session)).toBe(true);
      expect(fixture.stop).not.toHaveBeenCalled();
      fixture.sends.filter((send) => send.socket === replacement.server).forEach((send) => send.callback());
      fixture.cork(replacement.server);
      fixture.emit("b".repeat(600_000 - 25));
      const beforeRejected = fixture.sends.length;
      oldCallbacks.forEach((callback) => callback());
      fixture.emit("c".repeat(500_000 - 25));
      expect(fixture.sends).toHaveLength(beforeRejected);
      fixture.uncork(replacement.server);
      await expect(replacement.closed).resolves.toMatchObject({ code: 1011 });
      expect(fixture.disposers[1]).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.dispose();
    }
    expect(fixture.disposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });

  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])("rejects unsafe raw replay limit %s before subscription", async (rawByteLimit) => {
    const fixture = await terminalSocketFixture("empty", { replay: "x", rawByteLimit });
    try {
      await expect(fixture.connection.closed).resolves.toMatchObject({ code: 1011 });
      expect(fixture.sends).toHaveLength(0);
      expect(fixture.disposers).toHaveLength(0);
    } finally {
      await fixture.dispose();
    }
  });

  it("keeps the live output budget independent while the replay callback is pending", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-replay-pending-"));
    const replay = "r".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES);
    const replaySerialized = JSON.stringify({ type: "data", data: replay });
    const marker = "live-while-replay-pending";
    const oversizedLive = "L".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES);
    const dispose = vi.fn();
    let onData: ((data: string) => void) | undefined;
    const session = {
      snapshot: () => ({ recentOutput: replay }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return dispose;
      },
    };
    const heldSend = holdWebSocketSendCallback(replaySerialized);
    const app = await buildServer(
      { ...testConfig(root), terminalReplayBytes: TERMINAL_WS_MAX_BUFFERED_BYTES },
      terminalRouteTestServices(root, session),
    );
    let client: WebSocket | undefined;
    let closeCount = 0;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      client.on("close", () => {
        closeCount += 1;
      });
      const replayFrame = readWebSocketJsonFrame(client, 5_000);
      const closed = readWebSocketClose(client);
      await waitForWebSocketOpen(client);
      await expect(replayFrame).resolves.toEqual({
        bytes: 1_048_601,
        message: { type: "data", data: replay },
      });
      expect(heldSend.callback()).toBeTypeOf("function");

      const markerFrame = readWebSocketJsonFrame(client);
      onData!(marker);
      onData!(oversizedLive);

      await expect(markerFrame).resolves.toEqual({
        bytes: Buffer.byteLength(JSON.stringify({ type: "data", data: marker }), "utf8"),
        message: { type: "data", data: marker },
      });
      await expect(closed).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(heldSend.sentFrames()).not.toContain(JSON.stringify({ type: "data", data: oversizedLive }));

      heldSend.callback()!();
      heldSend.callback()!();
      onData!("late-output");
      await flushPromises();
      expect(closeCount).toBe(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(heldSend.sentFrames()).not.toContain(JSON.stringify({ type: "data", data: "late-output" }));
    } finally {
      heldSend.restore();
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 10_000);

  it("keeps the live output budget after the replay callback settles successfully", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-replay-settled-"));
    const replay = "settled replay";
    const oversizedLive = "L".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES);
    const dispose = vi.fn();
    let onData: ((data: string) => void) | undefined;
    const session = {
      snapshot: () => ({ recentOutput: replay }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return dispose;
      },
    };
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      const replayFrame = readWebSocketJsonFrame(client);
      const closed = readWebSocketClose(client);
      await waitForWebSocketOpen(client);
      await expect(replayFrame).resolves.toMatchObject({
        message: { type: "data", data: replay },
      });
      await flushPromises();

      onData!(oversizedLive);
      await expect(closed).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("invalidates forwarding once a pending replay callback reports an error", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-replay-callback-error-"));
    const replay = "pending replay";
    const dispose = vi.fn();
    let onData: ((data: string) => void) | undefined;
    const session = {
      snapshot: () => ({ recentOutput: replay }),
      onData: (listener: (data: string) => void) => {
        onData = listener;
        return dispose;
      },
    };
    const heldSend = holdWebSocketSendCallback(JSON.stringify({ type: "data", data: replay }));
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      const replayFrame = readWebSocketJsonFrame(client);
      const closed = readWebSocketClose(client);
      await waitForWebSocketOpen(client);
      await replayFrame;
      expect(onData).toBeTypeOf("function");

      heldSend.callback()!(new Error("write callback failed"));
      await expect(closed).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      onData!("after-callback-error");
      heldSend.callback()!(new Error("repeated callback"));
      await flushPromises();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(heldSend.sentFrames()).not.toContain(JSON.stringify({ type: "data", data: "after-callback-error" }));
    } finally {
      heldSend.restore();
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("disposes a synchronously registered terminal listener when its first send throws", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-sync-registration-"));
    const dispose = vi.fn();
    const session = {
      snapshot: () => ({ recentOutput: "" }),
      onData: (listener: (data: string) => void) => {
        listener("synchronous-output");
        return dispose;
      },
    };
    const originalSend = WebSocket.prototype.send;
    const serialized = JSON.stringify({ type: "data", data: "synchronous-output" });
    const sendSpy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data: unknown, ...args: unknown[]) {
      if (data === serialized) {
        throw new Error("synchronous ws.send failure");
      }
      Reflect.apply(originalSend, this, [data, ...args]);
    });
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      await expect(readWebSocketClose(client)).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      sendSpy.mockRestore();
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not subscribe when the initial replay send throws synchronously", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-sync-replay-"));
    const replay = "replay-that-throws";
    const onData = vi.fn();
    const session = {
      snapshot: () => ({ recentOutput: replay }),
      onData,
    };
    const originalSend = WebSocket.prototype.send;
    const serialized = JSON.stringify({ type: "data", data: replay });
    const sendSpy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data: unknown, ...args: unknown[]) {
      if (data === serialized) {
        throw new Error("synchronous replay send failure");
      }
      Reflect.apply(originalSend, this, [data, ...args]);
    });
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, {
        headers: { host: "localhost" },
      });
      await expect(readWebSocketClose(client)).resolves.toEqual({
        code: 1011,
        reason: "Terminal websocket send failed.",
      });
      expect(onData).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("closes terminal websocket connections for missing sessions without throwing from the route", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-terminal-ws-missing-"),
    );
    const config = testConfig(root);
    const services = {
      plugins: { list: () => [] },
      sessions: {
        getSession: () => {
          throw new Error("No active session for tab: missing");
        },
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/terminal/missing`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });

      const closeEvent = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          client!.once("close", (code, reason) =>
            resolve({ code, reason: reason.toString() }),
          );
        },
      );

      await expect(closeEvent).resolves.toEqual({
        code: 1008,
        reason: "Unknown terminal tab.",
      });
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["input", "resize", "resize with failed listener cleanup"])("contains unexpected terminal command errors for %s and keeps the session available", async (operation) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-command-"));
    const command = vi.fn().mockImplementationOnce(() => { throw new Error("Unexpected terminal command failure"); });
    const dispose = vi.fn(() => {
      if (operation.includes("failed listener cleanup")) throw new Error("Listener cleanup failed");
    });
    const session = {
      snapshot: () => ({ recentOutput: "Retained terminal output" }),
      write: command,
      resize: command,
      stop: vi.fn(),
      onData: () => dispose
    };
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      const url = `ws://127.0.0.1:${address.port}/ws/terminal/tab-1`;
      client = new WebSocket(url, { headers: { host: "localhost" } });
      await waitForWebSocketOpen(client);
      const closed = readWebSocketClose(client);
      client.send(JSON.stringify(operation === "input" ? { type: "input", data: "test" } : { type: "resize", cols: 120, rows: 40 }));

      await expect(closed).resolves.toEqual({ code: 1011, reason: "Terminal command failed." });
      expect(command).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(session.stop).not.toHaveBeenCalled();
      expect((await app.inject({ method: "GET", url: "/api/tabs" })).statusCode).toBe(200);

      client = new WebSocket(url, { headers: { host: "localhost" } });
      const replay = readWebSocketJsonFrame(client);
      await waitForWebSocketOpen(client);
      expect((await replay).message.data).toBe("Retained terminal output");
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["exit", "stop"])("reopens and resizes a real PTY view after %s without losing replay or stopping the server", async (end) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-ws-ended-"));
    const terminal = await new NodePtyTerminalProcessFactory().spawn(process.execPath, ["-e", "process.stdin.on('data',()=>process.exit(0));process.stdin.resume();process.stdout.write('Retained terminal output\\n')"], {
      cwd: root, env: process.env, cols: 80, rows: 24
    });
    const session = new CodexTerminalSession({ id: "tab-1", pluginId: "codex-terminal", title: "Finished worker", cwd: root, status: "running", indicator: { color: "green", label: "Running", updatedAt: new Date(0).toISOString() }, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }, terminal);
    const resize = vi.spyOn(session, "resize");
    const app = await buildServer(testConfig(root), terminalRouteTestServices(root, session));
    let client: WebSocket | undefined;
    try {
      await vi.waitFor(() => expect(session.snapshot().recentOutput).toContain("Retained terminal output"));
      if (end === "stop") await session.handleAction("stop", {});
      else {
        terminal.write("\r");
        await vi.waitFor(() => expect(session.snapshot().status).toBe("completed"));
      }
      expect(() => terminal.resize(100, 30)).not.toThrow();
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      for (let view = 0; view < 2; view += 1) {
        client = new WebSocket(`ws://127.0.0.1:${address.port}/ws/terminal/tab-1`, { headers: { host: "localhost" } });
        const replay = readWebSocketJsonFrame(client);
        await waitForWebSocketOpen(client);
        expect((await replay).message.data).toContain("Retained terminal output");
        client.send(JSON.stringify({ type: "resize", cols: 120 + view, rows: 40 }));
        const pong = new Promise<void>((resolve) => client!.once("pong", () => resolve()));
        client.ping();
        await pong;
        expect(client.readyState).toBe(WebSocket.OPEN);
        expect(resize).toHaveBeenCalledTimes(view + 1);
        const closed = readWebSocketClose(client);
        client.close();
        await closed;
      }
      expect(session.snapshot().status).toBe(end === "stop" ? "stopped" : "completed");
      expect((await app.inject({ method: "GET", url: "/api/tabs" })).statusCode).toBe(200);
    } finally {
      client?.close();
      await terminal.terminate();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("closes terminal websocket connections with invalid control messages without reaching the session", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-terminal-ws-invalid-"),
    );
    const config = testConfig(root);
    const writes: string[] = [];
    const resizes: Array<[number, number]> = [];
    const dispose = vi.fn();
    const session = {
      snapshot: () => ({ recentOutput: "" }),
      write: (data: string) => writes.push(data),
      resize: (cols: number, rows: number) => resizes.push([cols, rows]),
      onData: () => dispose,
    };
    const services = {
      plugins: { list: () => [] },
      sessions: {
        getSession: () => session,
        acceptsInput: () => true,
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/terminal/tab-1`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });

      const closeEvent = new Promise<{ code: number; reason: string }>(
        (resolve) => {
          client!.once("close", (code, reason) =>
            resolve({ code, reason: reason.toString() }),
          );
        },
      );
      client.send("{not-json");

      await expect(closeEvent).resolves.toEqual({
        code: 1003,
        reason: "Invalid terminal message.",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(writes).toEqual([]);
      expect(resizes).toEqual([]);
      expect(dispose).toHaveBeenCalled();
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed terminal websocket control semantics before reaching the session", async () => {
    const scenarios: Array<{ name: string; send(client: WebSocket): void }> = [
      {
        name: "binary control frame",
        send: (client) =>
          client.send(
            Buffer.from(
              JSON.stringify({ type: "input", data: "echo should-not-run\n" }),
            ),
          ),
      },
      {
        name: "unknown control type",
        send: (client) => client.send(JSON.stringify({ type: "noop" })),
      },
      {
        name: "implausible resize dimensions",
        send: (client) =>
          client.send(
            JSON.stringify({ type: "resize", cols: 1_000_000, rows: 24 }),
          ),
      },
      {
        name: "oversized control payload",
        send: (client) =>
          client.send(
            JSON.stringify({ type: "input", data: "x".repeat(300 * 1024) }),
          ),
      },
    ];

    for (const scenario of scenarios) {
      const root = await fs.mkdtemp(
        path.join(
          os.tmpdir(),
          `cloudx-terminal-ws-${scenario.name.replace(/\W+/g, "-")}-`,
        ),
      );
      const config = testConfig(root);
      const writes: string[] = [];
      const resizes: Array<[number, number]> = [];
      const dispose = vi.fn();
      const session = {
        snapshot: () => ({ recentOutput: "" }),
        write: (data: string) => writes.push(data),
        resize: (cols: number, rows: number) => resizes.push([cols, rows]),
        onData: () => dispose,
      };
      const services = {
        plugins: { list: () => [] },
        sessions: {
          getSession: () => session,
          acceptsInput: () => true,
          listTabs: () => [],
          getActiveTabId: () => undefined,
        },
        pathPolicy: new PathPolicy([root]),
        voice: {},
        asr: {},
      } as unknown as AppServices;

      const app = await buildServer(config, services);
      let client: WebSocket | undefined;
      try {
        await app.listen({ host: "127.0.0.1", port: 0 });
        const address = app.server.address() as { port: number };
        client = new WebSocket(
          `ws://127.0.0.1:${address.port}/ws/terminal/tab-1`,
          { headers: { host: "localhost" } },
        );
        await new Promise<void>((resolve, reject) => {
          client!.once("open", resolve);
          client!.once("error", reject);
        });

        const closeEvent = new Promise<{ code: number; reason: string }>(
          (resolve) => {
            client!.once("close", (code, reason) =>
              resolve({ code, reason: reason.toString() }),
            );
          },
        );
        scenario.send(client);

        await expect(closeEvent).resolves.toEqual({
          code: 1003,
          reason: "Invalid terminal message.",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writes).toEqual([]);
        expect(resizes).toEqual([]);
        expect(dispose).toHaveBeenCalled();
      } finally {
        client?.close();
        await app.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  });

  it("serves built frontend index.html when configured", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-web-"));
    const webDistDir = path.join(root, "web");
    await fs.mkdir(webDistDir);
    await fs.writeFile(
      path.join(webDistDir, "index.html"),
      "<!doctype html><title>Cloudx Test</title>",
    );
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [os.tmpdir()],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir,
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([os.tmpdir()]),
      voice: {},
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({ method: "GET", url: "/" });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Cloudx Test");
  });

  it("returns path options from the configured path policy", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-path-options-"),
    );
    await fs.mkdir(path.join(root, "workspace"));
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {},
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "GET",
      url: `/api/paths/options?query=${encodeURIComponent(`${root}/wor`)}`,
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      options: [
        {
          value: `${root}/workspace`,
          label: `${root}/workspace`,
          detail: path.join(root, "workspace"),
          kind: "directory",
        },
      ],
    });
  });

  it("passes manual transcript client context to the voice controller", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-voice-route-"),
    );
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    const calls: unknown[] = [];
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript(
          transcript: string,
          activeTabId?: string,
          clientContext?: Record<string, unknown>,
        ) {
          calls.push({ transcript, activeTabId, clientContext });
          return {
            accepted: true,
            plan: { transcript, summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/transcript",
      payload: {
        transcript: "open files",
        activeTabId: "tab-1",
        clientContext: { activePaneId: "pane-2" },
      },
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(calls).toEqual([
      {
        transcript: "open files",
        activeTabId: "tab-1",
        clientContext: { activePaneId: "pane-2" },
      },
    ]);
  });

  it("rejects malformed manual transcript requests before voice handling", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-voice-route-validation-"),
    );
    const config = testConfig(root);
    let voiceCalled = false;
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          voiceCalled = true;
          return {
            accepted: true,
            plan: { transcript: "should not run", summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {},
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    try {
      const emptyBody = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
      });
      expect(emptyBody.statusCode).toBe(400);
      expect(emptyBody.json().message).toBe(
        "transcript must be a non-empty string.",
      );

      const nonStringTranscript = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: 42 },
      });
      expect(nonStringTranscript.statusCode).toBe(400);
      expect(nonStringTranscript.json().message).toBe(
        "transcript must be a non-empty string.",
      );

      const emptyTranscript = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "   " },
      });
      expect(emptyTranscript.statusCode).toBe(400);
      expect(emptyTranscript.json().message).toBe(
        "transcript must be a non-empty string.",
      );

      const malformedClientContext = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "open files", clientContext: [] },
      });
      expect(malformedClientContext.statusCode).toBe(400);
      expect(malformedClientContext.json().message).toBe(
        "clientContext must be an object.",
      );

      const malformedActiveTab = await app.inject({
        method: "POST",
        url: "/api/voice/transcript",
        payload: { transcript: "open files", activeTabId: 42 },
      });
      expect(malformedActiveTab.statusCode).toBe(400);
      expect(malformedActiveTab.json().message).toBe(
        "activeTabId must be a string.",
      );
      expect(voiceCalled).toBe(false);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports empty ASR output as no detected speech without passing ASR context", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-empty-asr-"));
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    const asrCalls: unknown[][] = [];
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          throw new Error("voice should not run without speech");
        },
      },
      asr: {
        async transcribe(...args: unknown[]) {
          asrCalls.push(args);
          return { text: "" };
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/audio?filename=voice.webm",
      headers: { "content-type": "audio/webm" },
      payload: Buffer.from("audio"),
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(500);
    expect(response.json().message).toContain("No speech was detected");
    expect(asrCalls).toHaveLength(1);
    expect(asrCalls[0]).toHaveLength(2);
  });

  it("passes raw ASR transcript to the voice controller", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-raw-asr-"));
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    let handledTranscript = "";
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
        buildVoiceContext: async () => ({ tabs: [] }),
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript(transcript: string) {
          handledTranscript = transcript;
          return {
            accepted: true,
            plan: { transcript, summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {
        async transcribe() {
          return { text: "open a terminal pane and run pink" };
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/audio?filename=voice.webm",
      headers: { "content-type": "audio/webm" },
      payload: Buffer.from("audio"),
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(handledTranscript).toBe("open a terminal pane and run pink");
  });

  it("accepts voice audio uploads above Fastify's default body limit when configured", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-large-asr-"));
    const config = {
      ...testConfig(root),
      voiceAudioUploadMaxBytes: 2 * 1024 * 1024,
    };
    const audio = Buffer.alloc(1_048_577, 1);
    let transcribedBytes = 0;
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          return {
            accepted: true,
            plan: { transcript: "ok", summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {
        async transcribe(body: Buffer) {
          transcribedBytes = body.byteLength;
          return { text: "ok" };
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/audio?filename=voice.webm",
      headers: { "content-type": "audio/webm" },
      payload: audio,
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(transcribedBytes).toBe(audio.byteLength);
  });

  it("rejects voice audio uploads above the configured body limit before ASR runs", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-large-asr-reject-"),
    );
    const config = { ...testConfig(root), voiceAudioUploadMaxBytes: 512 };
    let asrCalled = false;
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          throw new Error("voice should not run for oversized audio uploads");
        },
      },
      asr: {
        async transcribe() {
          asrCalled = true;
          return { text: "should not happen" };
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/audio?filename=voice.webm",
      headers: { "content-type": "audio/webm" },
      payload: Buffer.alloc(513, 1),
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(413);
    expect(asrCalled).toBe(false);
  });

  it("rejects streamed voice audio above the configured limit before voice planning", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-voice-ws-large-reject-"),
    );
    const config = { ...testConfig(root), voiceAudioUploadMaxBytes: 512 };
    let voiceCalled = false;
    let streamError: Error | undefined;
    let resolveStreamDone: () => void = () => undefined;
    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve;
    });
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          voiceCalled = true;
          return {
            accepted: true,
            plan: { transcript: "should not run", summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {
        async transcribeStream(chunks: AsyncIterable<Buffer>) {
          try {
            for await (const chunk of chunks) {
              void chunk;
            }
            return { text: "should not happen" };
          } catch (error) {
            streamError =
              error instanceof Error ? error : new Error(String(error));
            throw error;
          } finally {
            resolveStreamDone();
          }
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/voice/audio?filename=voice.webm`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });

      client.send(JSON.stringify({ type: "start" }));
      await readWebSocketJsonMatching(
        client,
        (message) =>
          message.type === "status" && message.status === "receiving",
      );
      const errorMessage = readWebSocketJsonMatching(
        client,
        (message) => message.type === "error",
      );
      client.send(Buffer.alloc(400, 1));
      client.send(Buffer.alloc(200, 1));

      await expect(errorMessage).resolves.toMatchObject({
        type: "error",
        message:
          "Voice audio websocket exceeded the configured 512 byte audio limit.",
      });
      await withTimeout(
        streamDone,
        "Timed out waiting for oversized stream cleanup.",
      );

      expect(streamError?.message).toBe(
        "Voice audio websocket exceeded the configured 512 byte audio limit.",
      );
      expect(voiceCalled).toBe(false);
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("reports invalid voice websocket control messages without crashing the server", async () => {
    async function expectInvalidControlPayload(payload: string) {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "cloudx-voice-ws-malformed-"),
      );
      const config: AppConfig = {
        host: "127.0.0.1",
        port: 0,
        trustedOrigins: ["http://localhost"],
        logLevel: "info",
        allowedRoots: [root],
        asrUrl: "http://127.0.0.1:7810",
        asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
        voiceModel: "gpt-5.3-codex-spark",
        dataDir: path.join(root, ".cloudx"),
        webDistDir: path.join(root, "missing-web-dist"),
        appServerEnabled: false,
        automationStartDisabled: false,
        terminalReplayBytes: 1024,
        voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
        documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
        documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
      };
      const services = {
        plugins: { list: () => [] },
        sessions: {
          listTabs: () => [],
          getActiveTabId: () => undefined,
        },
        pathPolicy: new PathPolicy([root]),
        voice: {
          async handleTranscript() {
            throw new Error(
              "voice should not run after an invalid control message",
            );
          },
        },
        asr: {
          async transcribeStream(chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              void chunk;
              // Drain until the server reports the control-message failure.
            }
            return { text: "should not happen" };
          },
        },
      } as unknown as AppServices;

      const app = await buildServer(config, services);
      let client: WebSocket | undefined;
      try {
        await app.listen({ host: "127.0.0.1", port: 0 });
        const address = app.server.address() as { port: number };
        client = new WebSocket(
          `ws://127.0.0.1:${address.port}/ws/voice/audio?filename=voice.webm`,
          { headers: { host: "localhost" } },
        );
        await new Promise<void>((resolve, reject) => {
          client!.once("open", resolve);
          client!.once("error", reject);
        });

        const errorMessage = readWebSocketJsonMatching(
          client,
          (message) => message.type === "error",
        );
        client.send(payload);

        await expect(errorMessage).resolves.toMatchObject({
          type: "error",
          message: "Invalid voice audio websocket control message.",
        });
      } finally {
        client?.close();
        await app.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    }

    await expectInvalidControlPayload("{not-json");
    await expectInvalidControlPayload('"not-an-object"');
  });

  it("does not execute streamed voice actions when the client disconnects before finalizing recording", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-voice-ws-disconnect-"),
    );
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      trustedOrigins: ["http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    let voiceCalled = false;
    let streamError: Error | undefined;
    let resolveChunkReceived: () => void = () => undefined;
    let resolveStreamDone: () => void = () => undefined;
    const chunkReceived = new Promise<void>((resolve) => {
      resolveChunkReceived = resolve;
    });
    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve;
    });
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          voiceCalled = true;
          return {
            accepted: true,
            plan: { transcript: "should not run", summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {
        async transcribeStream(chunks: AsyncIterable<Buffer>) {
          try {
            for await (const chunk of chunks) {
              void chunk;
              resolveChunkReceived();
            }
            return { text: "open a terminal" };
          } catch (error) {
            streamError =
              error instanceof Error ? error : new Error(String(error));
            throw error;
          } finally {
            resolveStreamDone();
          }
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    let client: WebSocket | undefined;
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as { port: number };
      client = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/voice/audio?filename=voice.webm`,
        { headers: { host: "localhost" } },
      );
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });

      client.send(JSON.stringify({ type: "start" }));
      await readWebSocketJsonMatching(
        client,
        (message) =>
          message.type === "status" && message.status === "receiving",
      );
      client.send(Buffer.alloc(256, 1));
      await withTimeout(
        chunkReceived,
        "Timed out waiting for streamed audio chunk.",
      );
      client.close();
      await withTimeout(
        streamDone,
        "Timed out waiting for disconnected stream cleanup.",
      );

      expect(streamError?.message).toBe(
        "Voice audio websocket closed before the recording was finalized.",
      );
      expect(voiceCalled).toBe(false);
    } finally {
      client?.close();
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not build or pass workspace hints to ASR", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cloudx-no-asr-context-"),
    );
    const config: AppConfig = {
      host: "0.0.0.0",
      port: 3001,
      trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
      logLevel: "info",
      allowedRoots: [root],
      asrUrl: "http://127.0.0.1:7810",
      asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
      voiceModel: "gpt-5.3-codex-spark",
      dataDir: path.join(root, ".cloudx"),
      webDistDir: path.join(root, "missing-web-dist"),
      appServerEnabled: false,
      automationStartDisabled: false,
      terminalReplayBytes: 1024,
      voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
      documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
      documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
    };
    let buildVoiceContextCalled = false;
    const asrCalls: unknown[][] = [];
    const services = {
      plugins: { list: () => [] },
      sessions: {
        listTabs: () => [],
        getActiveTabId: () => undefined,
        buildVoiceContext: async () => {
          buildVoiceContextCalled = true;
          return { tabs: [{ title: "Should Not Reach ASR" }] };
        },
      },
      pathPolicy: new PathPolicy([root]),
      voice: {
        async handleTranscript() {
          return {
            accepted: true,
            plan: { transcript: "ok", summary: "", actions: [] },
            results: [],
          };
        },
      },
      asr: {
        async transcribe(...args: unknown[]) {
          asrCalls.push(args);
          return { text: "ok" };
        },
      },
    } as unknown as AppServices;

    const app = await buildServer(config, services);
    const response = await app.inject({
      method: "POST",
      url: "/api/voice/audio?filename=voice.webm",
      headers: { "content-type": "audio/webm" },
      payload: Buffer.from("audio"),
    });
    await app.close();
    await fs.rm(root, { recursive: true, force: true });

    expect(response.statusCode).toBe(200);
    expect(buildVoiceContextCalled).toBe(false);
    expect(asrCalls[0]).toHaveLength(2);
  });
});

function testConfig(root: string): AppConfig {
  return {
    host: "0.0.0.0",
    port: 3001,
    trustedOrigins: ["http://127.0.0.1:3001", "http://localhost"],
    logLevel: "info",
    allowedRoots: [root],
    asrUrl: "http://127.0.0.1:7810",
    asrTimeoutMs: DEFAULT_ASR_TIMEOUT_MS,
    voiceModel: "gpt-5.3-codex-spark",
    documentationUrl: "http://127.0.0.1:1",
    dataDir: path.join(root, ".cloudx"),
    webDistDir: path.join(root, "missing-web-dist"),
    appServerEnabled: false,
    automationStartDisabled: false,
    terminalReplayBytes: 1024,
    voiceAudioUploadMaxBytes: DEFAULT_VOICE_AUDIO_UPLOAD_MAX_BYTES,
    documentationResponseMaxBytes: DEFAULT_DOCUMENTATION_RESPONSE_MAX_BYTES,
    documentationUploadMaxBytes: DEFAULT_DOCUMENTATION_UPLOAD_MAX_BYTES,
  };
}

function terminalRouteTestServices(
  root: string,
  session: {
    snapshot(): { recentOutput?: string };
    onData?(listener: (data: string) => void): () => void;
  },
): AppServices {
  return {
    plugins: { list: () => [] },
    sessions: {
      getSession: () => session,
      acceptsInput: () => true,
      listTabs: () => [],
      getActiveTabId: () => undefined,
    },
    pathPolicy: new PathPolicy([root]),
    voice: {},
    asr: {},
  } as unknown as AppServices;
}

function waitForWebSocketOpen(client: WebSocket): Promise<void> {
  if (client.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
}

function readWebSocketJsonFrame(
  client: WebSocket,
  timeoutMs = 1_000,
): Promise<{ bytes: number; message: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      client.off("message", onMessage);
      client.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onMessage = (raw: RawData) => {
      cleanup();
      const serialized = raw.toString();
      try {
        resolve({
          bytes: Buffer.byteLength(serialized, "utf8"),
          message: JSON.parse(serialized) as Record<string, unknown>,
        });
      } catch (error) {
        reject(error);
      }
    };
    client.once("message", onMessage);
    client.once("error", onError);
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for websocket JSON frame."));
    }, timeoutMs);
  });
}

function readWebSocketClose(client: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    client.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

function holdWebSocketSendCallback(serializedToHold: string): {
  callback(): ((error?: Error) => void) | undefined;
  sentFrames(): string[];
  restore(): void;
} {
  const originalSend = WebSocket.prototype.send;
  const sentFrames: string[] = [];
  let heldCallback: ((error?: Error) => void) | undefined;
  const spy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data: unknown, ...args: unknown[]) {
    if (typeof data === "string") {
      sentFrames.push(data);
    }
    const callback = args.at(-1);
    if (data === serializedToHold && !heldCallback && typeof callback === "function") {
      heldCallback = callback as (error?: Error) => void;
      Reflect.apply(originalSend, this, [data]);
      return;
    }
    Reflect.apply(originalSend, this, [data, ...args]);
  });
  return {
    callback: () => heldCallback,
    sentFrames: () => [...sentFrames],
    restore: () => spy.mockRestore(),
  };
}

type TerminalSendRecord = {
  socket: WebSocket;
  data: string;
  callback: (error?: Error) => void;
  completed: boolean;
  bufferedAfter: number;
};

async function terminalSocketFixture(
  phase: "pending" | "drained" | "settled" | "empty",
  options: {
    replay?: string;
    rawByteLimit?: number;
    registrationOutput?: string;
    synchronousCompletion?: "success" | "error";
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-terminal-reservations-"));
  const replay = options.replay ?? (phase === "empty" ? "" : "r".repeat(TERMINAL_WS_MAX_BUFFERED_BYTES));
  const listeners = new Set<(data: string) => void>();
  const disposers: ReturnType<typeof vi.fn>[] = [];
  const sends: TerminalSendRecord[] = [];
  const corked = new Map<WebSocket, Socket>();
  const serverSockets: WebSocket[] = [];
  const clients: WebSocket[] = [];
  const emit = (data: string) => listeners.forEach((listener) => listener(data));
  const stop = vi.fn();
  const session = {
    snapshot: () => ({ recentOutput: replay }),
    onData: (listener: (data: string) => void) => {
      listeners.add(listener);
      const dispose = vi.fn(() => listeners.delete(listener));
      disposers.push(dispose);
      if (options.registrationOutput) listener(options.registrationOutput);
      return dispose;
    },
    write: vi.fn((data: string) => emit("echo:" + data)),
    resize: vi.fn((cols: number, rows: number) => emit("resize:" + cols + "x" + rows)),
    stop,
  };
  const services = terminalRouteTestServices(root, session);
  const getSession = vi.spyOn(services.sessions, "getSession");
  const app = await buildServer({
    ...testConfig(root),
    terminalReplayBytes: options.rawByteLimit ?? TERMINAL_WS_MAX_BUFFERED_BYTES,
  }, services);
  app.websocketServer.on("connection", (socket) => serverSockets.push(socket));
  const cork = (socket: WebSocket) => {
    if (!corked.has(socket)) {
      // Test-only outer cork: leave ws.send, its framing, and bufferedAmount real.
      const stream = (socket as WebSocket & { _socket: Socket })._socket;
      stream.cork();
      corked.set(socket, stream);
    }
  };
  const uncork = (socket: WebSocket) => {
    corked.get(socket)?.uncork();
    corked.delete(socket);
  };
  const originalSend = WebSocket.prototype.send;
  const sendSpy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, data: unknown, ...args: unknown[]) {
    if (typeof data !== "string" || !data.startsWith('{"type":"data",')) {
      Reflect.apply(originalSend, this, [data, ...args]);
      return;
    }
    const message = JSON.parse(data) as { data: string };
    if (phase !== "empty" && !sends.some((send) => send.socket === this)) cork(this);
    const record: TerminalSendRecord = {
      socket: this,
      data: message.data,
      callback: args.at(-1) as (error?: Error) => void,
      completed: false,
      bufferedAfter: 0,
    };
    sends.push(record);
    Reflect.apply(originalSend, this, [data, (error?: Error) => {
      record.completed = true;
      if (error) record.callback(error);
    }]);
    record.bufferedAfter = this.bufferedAmount;
    if (options.synchronousCompletion) {
      record.callback(options.synchronousCompletion === "error" ? new Error("synchronous completion error") : undefined);
    }
  });
  const connect = async () => {
    const address = app.server.address() as { port: number };
    const client = new WebSocket("ws://127.0.0.1:" + address.port + "/ws/terminal/tab-1", { headers: { host: "localhost" } });
    clients.push(client);
    const frames: Array<{ bytes: number; message: { type: string; data: string } }> = [];
    const closed = readWebSocketClose(client);
    client.on("message", (raw) => frames.push({ bytes: Buffer.byteLength(raw.toString()), message: JSON.parse(raw.toString()) }));
    await waitForWebSocketOpen(client);
    return { client, server: serverSockets.at(-1)!, frames, closed };
  };
  const dispose = async () => {
    for (const socket of corked.keys()) uncork(socket);
    sendSpy.mockRestore();
    clients.forEach((client) => client.terminate());
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  };
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const connection = await connect();
    if (phase !== "pending" && connection.server.readyState === WebSocket.OPEN) {
      uncork(connection.server);
      if (replay) {
        await vi.waitFor(() => expect(sends[0]?.completed).toBe(true));
        await vi.waitFor(() => expect(connection.frames[0]?.message.data).toBe(replay));
        if (phase === "settled") sends[0]!.callback();
      }
      // Hold subsequent live frames in the original socket.
      cork(connection.server);
    }
    return { connection, connect, sends, emit, stop, session, getSession, disposers, cork, uncork, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function ndjsonEvents(body: string): Record<string, unknown>[] {
  return body
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function readWebSocketJson(
  client: WebSocket,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      client.off("message", onMessage);
      client.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onMessage = (message: RawData) => {
      cleanup();
      try {
        resolve(JSON.parse(message.toString()) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    };
    client.once("message", onMessage);
    client.once("error", onError);
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for websocket message."));
    }, 1000);
  });
}

function readWebSocketJsonMatching(
  client: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      client.off("message", onMessage);
      client.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onMessage = (message: RawData) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(message.toString()) as Record<string, unknown>;
      } catch (error) {
        cleanup();
        reject(error);
        return;
      }
      if (!predicate(parsed)) {
        return;
      }
      cleanup();
      resolve(parsed);
    };
    client.on("message", onMessage);
    client.once("error", onError);
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for matching websocket message."));
    }, 1000);
  });
}

function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), 1000);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

async function waitForServerRun(
  app: Awaited<ReturnType<typeof buildServer>>,
  groupId: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    const runs = await app.inject({
      method: "GET",
      url: "/api/automation/runs",
    });
    const run = (runs.json().runs as Record<string, unknown>[]).find(
      (candidate) => candidate.groupId === groupId,
    );
    if (run && run.status !== "running" && run.status !== "queued") {
      return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for automation run ${groupId}.`);
}

async function withActiveTabPlacement(
  app: Awaited<ReturnType<typeof buildServer>>,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await app.inject({ method: "GET", url: "/api/workspace" });
  const workspace = response.json() as {
    activeWindowId: string;
    windows: Array<{ id: string; layout: { activePaneId: string } }>;
  };
  const window = workspace.windows.find(
    (candidate) => candidate.id === workspace.activeWindowId,
  );
  if (!window) {
    throw new Error("Test workspace has no active window.");
  }
  return { ...input, windowId: window.id, paneId: window.layout.activePaneId };
}

function jiraTriggerPayload(): Record<string, unknown> {
  return {
    eventId: "jira:test:jira.issueUpdated:10001:updated",
    eventType: "jira.issueUpdated",
    transport: "poll",
    siteUrl: "https://example.atlassian.net",
    projectKey: "ENG",
    projectId: "100",
    issueId: "10001",
    issueKey: "ENG-7",
    issueUrl: "https://example.atlassian.net/browse/ENG-7",
    summary: "Fix deploy pipeline",
    issueType: "Task",
    issueTypeId: "10001",
    status: "Open",
    statusId: "3",
    priority: "High",
    priorityId: "2",
    assigneeAccountId: "abc",
    changedFieldIds: ["updated"],
    detectedAt: "2026-06-08T10:00:00.000Z",
  };
}

async function installedPluginFixture(
  id: string,
  acronym: string,
): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-plugin-install-fixture-"),
  );
  await fs.mkdir(path.join(root, ".cloudx-plugin"), { recursive: true });
  await fs.writeFile(
    path.join(root, ".cloudx-plugin/plugin.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        id,
        acronym,
        displayName: "GitHub Installed",
        description: "Installed from a GitHub repository manifest.",
      },
      null,
      2,
    ),
    "utf8",
  );
  return root;
}

function fakePluginGit(fixture: string, commit = "deadbeef"): PluginGitClient {
  return {
    async lsRemote() {
      return undefined;
    },
    async clone(_url, directory) {
      await fs.cp(fixture, directory, { recursive: true });
    },
    async revParseHead() {
      return commit;
    },
  };
}

describe("agent usage shutdown", () => {
  it("waits for usage persistence after sessions stop", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-usage-shutdown-"));
    const config = testConfig(root);
    const services = buildServices(config);
    const order: string[] = [];
    const disposeSessions = services.sessions.dispose.bind(services.sessions);
    vi.spyOn(services.sessions, "dispose").mockImplementation(async () => { await disposeSessions(); order.push("sessions"); });
    const disposeUsage = services.disposeAgentUsage!;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    services.disposeAgentUsage = async () => { order.push("usage"); await hold; await disposeUsage(); };
    const app = await buildServer(config, services);
    let finished = false;
    const closing = app.close().then(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(order).toEqual(["sessions", "usage"]));
      expect(finished).toBe(false);
    } finally {
      release();
      await closing;
    }
    expect(finished).toBe(true);
  });
});
