import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type { ForgeWorker, HardwareMutationResult } from "@cloudx/shared";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsrClient } from "../asrClient.js";
import { loadConfig } from "../config.js";
import { TabContextService } from "../context/TabContextService.js";
import { ForgeWorkflowService, type ForgeWorkflowDependencies } from "../forge/ForgeWorkflowService.js";
import { ForgeWorkerReports, ForgeWorkflowStore } from "../forge/ForgeWorkflowStore.js";
import { AgentHardwareContext } from "../hardware/AgentHardwareContext.js";
import { HardwareService } from "../hardware/HardwareService.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { LocalWebPlugin } from "../plugins/LocalWebPlugin.js";
import { PluginDataStore } from "../plugins/PluginDataStore.js";
import { buildServer, buildServices, type AppServices } from "../server.js";
import { SessionStore } from "../sessionStore.js";
import { SessionStateStore } from "../workspace/SessionStateStore.js";
import { VoiceController } from "../voice/VoiceController.js";
import { startLifecycleServer as startPassiveLifecycleServer, type LifecycleServerOptions } from "./LifecycleServer.js";
import { buildWebGeneration } from "./WebGeneration.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";
import type { RuntimeSelection } from "./RuntimeIdentity.js";

// Native harness explicitly admits its synthetic owner; managed startup remains passive.
async function startLifecycleServer(config: Parameters<typeof startPassiveLifecycleServer>[0],
  options: Omit<LifecycleServerOptions, "assertOwnership">) {
  const owner = await startPassiveLifecycleServer(config, { ...options, assertOwnership: async () => {} });
  await owner.runtime.openAdmission();
  return owner;
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const lifecycle = { generation: "owner-1", manifestDigest: "a".repeat(64) };
const first = { generation: "web-1", manifestDigest: "b".repeat(64) };
const second = { generation: "web-2", manifestDigest: "c".repeat(64) };
const browserHeaders = { host: "cloudx.example", origin: "https://cloudx.example" };
const operator = { kind: "user", userId: "local" } as const;

describe("retained lifecycle composition", () => {
  it("reserves startup before creating its data directory or initializing owners", async () => {
    const fixture = await domainFixture();
    const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ lifecycle, web: first }), settle: async () => {} });
    runtime.domain("workspace").close();
    const dataDir = path.join(fixture.root, "refused-startup");
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    const startup = buildServer({ ...fixture.config, dataDir }, fixture.services, runtime).then(value => { app = value; return value; });
    try {
      await expect(startup).rejects.toMatchObject({ statusCode: 503 });
      await expect(fs.stat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
      expect(fixture.restore).not.toHaveBeenCalled();
      expect(fixture.forgeStart).not.toHaveBeenCalled();
      expect(fixture.hardwareInit).not.toHaveBeenCalled();
    } finally { await app?.close(); }
  });

  it("refuses direct service construction before its first local effect", async () => {
    const fixture = await domainFixture();
    const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ lifecycle, web: first }), settle: async () => {} });
    runtime.domain("sessions").close();
    const dataDir = path.join(fixture.root, "refused-service-construction");
    expect(() => buildServices({ ...fixture.config, dataDir }, undefined, runtime)).toThrow("admission is closed");
    await expect(fs.stat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a workspace filesystem command through private HTTP while read-only tabs stay available", async () => {
    const fixture = await domainFixture();
    const owner = await startLifecycleServer(fixture.config, { ...lifecycle, socketPath: fixture.socketPath, services: fixture.services, readSelection: () => ({ lifecycle, web: first }), settle: async () => {} });
    cleanup.push(() => owner.app.close());
    const headers = { "x-cloudx-web-generation": first.generation, "x-cloudx-web-manifest": first.manifestDigest };
    const ordinary = await privateRequest(fixture.socketPath, "/api/windows", headers, { name: "Ordinary", defaultCwd: fixture.root });
    expect(ordinary.status).toBe(201);
    const before = await fs.readFile(fixture.services.workspace!.workspacePath);
    owner.runtime.domain("workspace").close();
    const refused = await privateRequest(fixture.socketPath, "/api/windows", headers, { name: "Refused", defaultCwd: path.join(fixture.root, "refused-directory"), createDirectory: true });
    expect(refused.status).toBe(503);
    await expect(fs.stat(path.join(fixture.root, "refused-directory"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(fixture.services.workspace!.workspacePath)).toEqual(before);
    expect((await privateRequest(fixture.socketPath, "/api/tabs", headers)).status).toBe(200);
    expect(owner.runtime.domain("hardware").snapshot().admission).toBe("open");
  });

  it("binds the partial-service documentation runner before native temporary files", async () => {
    const fixture = await domainFixture();
    fixture.services.documentation = {} as never;
    const owner = await startLifecycleServer(fixture.config, { ...lifecycle, socketPath: fixture.socketPath, services: fixture.services, readSelection: () => ({ lifecycle, web: first }), settle: async () => {} });
    cleanup.push(() => owner.app.close());
    const service = fixture.services.documentationEnrichment as unknown as { options: { runner: { run(prompt: string): Promise<unknown> } } };
    const mkdir = vi.spyOn(fsSync, "mkdtempSync").mockImplementation(() => { throw new Error("Synthetic native side effect refused"); });
    owner.runtime.domain("sessions").close();
    await expect(service.options.runner.run("Synthetic local prompt")).rejects.toMatchObject({ statusCode: 503 });
    expect(mkdir).not.toHaveBeenCalled();
  });

  it("keeps the real session, Forge writer and fake Hardware access with one owner across two gateways", async () => {
    const fixture = await domainFixture();
    let selection: RuntimeSelection = { lifecycle, web: first };
    const readSelection = () => selection;
    const owner = await startLifecycleServer(fixture.config, {
      ...lifecycle, socketPath: fixture.socketPath, readSelection,
      settle: async () => { throw Object.assign(new Error("Hardware access is active."), { statusCode: 409 }); },
      services: fixture.services,
    });
    cleanup.push(() => owner.app.close());
    const identity = owner.runtime.identity();
    expect((await fs.stat(fixture.socketPath)).mode & 0o777).toBe(0o600);
    expect(fixture.restore).toHaveBeenCalledTimes(1);
    expect(fixture.forgeStart).toHaveBeenCalledTimes(1);
    expect(fixture.hardwareInit).toHaveBeenCalledTimes(1);
    const claim = await fixture.openHardware();

    const gateway = async (binding: typeof first) => {
      const app = await buildWebGeneration({
        ...binding, lifecycleSocketPath: fixture.socketPath, webDistDir: fixture.config.webDistDir,
        trustedOrigins: fixture.config.trustedOrigins, readSelection,
      });
      cleanup.push(() => app.close());
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("Gateway has no TCP address.");
      return { app, url: `http://127.0.0.1:${address.port}` };
    };
    const original = await gateway(first);
    const candidate = await gateway(second);
    const window = fixture.services.workspace!.getActiveWindow();
    const placement = { windowId: window.id, paneId: window.layout.activePaneId };
    const request = (gateway: { url: string }, target: string, body?: unknown) =>
      gatewayRequest(gateway.url, target, body);
    expect((await request(candidate, "/api/tabs", { pluginId: "local-web", cwd: fixture.root, ...placement })).status).toBe(503);
    const response = await request(original, "/api/tabs", {
      pluginId: "local-web", cwd: fixture.root, initialInput: { url: "http://127.0.0.1:8080" },
      ...placement,
    });
    const created = await response.json();
    expect(response.status, JSON.stringify(created)).toBe(201);
    const { tab } = created as { tab: { id: string } };
    expect(fixture.createSession).toHaveBeenCalledTimes(1);
    const originalSession = fixture.services.sessions.getSession(tab.id);
    await fixture.saved.flush();
    const saved = await fixture.saved.read();
    const workers = (await fixture.services.forge!.dashboard()).workers;
    expect(workers).toEqual([{ ...fixture.worker, updatedAt: expect.any(String) }]);

    const socket = new WebSocket(original.url.replace("http:", "ws:") + "/ws/workspace", { headers: browserHeaders });
    cleanup.push(async () => { socket.terminate(); });
    await once(socket, "message");
    const disconnected = once(socket, "close");
    selection = { lifecycle, web: second };
    await original.app.close();
    await disconnected;
    expect((await request(candidate, "/api/ready")).status).toBe(200);
    expect(await (await request(candidate, "/api/ready")).json()).toMatchObject({ lifecycle: identity });
    expect((await request(candidate, "/api/tabs")).status).toBe(200);
    expect((await (await request(candidate, "/api/tabs")).json()).tabs.map((tab: { id: string }) => tab.id)).toEqual([tab.id]);
    expect(fixture.services.sessions.getSession(tab.id)).toBe(originalSession);
    expect(await fixture.saved.read()).toEqual(saved);
    expect((await fixture.services.forge!.dashboard()).workers).toEqual(workers);
    expect(fixture.services.hardware!.ownerClaims()[0]).toEqual(claim);
    expect(fixture.transportClose).not.toHaveBeenCalled();
    expect(fixture.disposeSessions).not.toHaveBeenCalled();
    expect(fixture.disposeForge).not.toHaveBeenCalled();
    expect(fixture.disposeHardware).not.toHaveBeenCalled();
    expect(fixture.restore).toHaveBeenCalledTimes(1);
    expect(fixture.forgeStart).toHaveBeenCalledTimes(1);
    expect(fixture.hardwareInit).toHaveBeenCalledTimes(1);
    expect(fixture.createSession).toHaveBeenCalledTimes(1);
    expect(fixture.provider).not.toHaveBeenCalled();

    await expect(owner.runtime.fence()).rejects.toThrow("Hardware access is active");
    expect(owner.runtime.identity()).toEqual({ ...identity, admission: "draining" });
    await candidate.app.close();
    expect(fixture.transportClose).not.toHaveBeenCalled();
    await owner.app.close();
    expect(fixture.disposeSessions).toHaveBeenCalledTimes(1);
    expect(fixture.disposeForge).toHaveBeenCalledTimes(1);
    expect(fixture.disposeHardware).toHaveBeenCalledTimes(1);
    expect(fixture.transportClose).toHaveBeenCalledTimes(1);
  });

  it("rejects stale gateway headers at real HTTP and WebSocket boundaries before creating a session", async () => {
    const fixture = await domainFixture();
    const owner = await startLifecycleServer(fixture.config, {
      ...lifecycle, socketPath: fixture.socketPath, services: fixture.services,
      readSelection: () => ({ lifecycle, web: second }), settle: async () => {},
    });
    cleanup.push(() => owner.app.close());
    const staleHeaders: Record<string, string>[] = [{}, {
      "x-cloudx-web-generation": first.generation, "x-cloudx-web-manifest": first.manifestDigest,
    }];
    for (const headers of staleHeaders) {
      const response = await privateRequest(fixture.socketPath, "/api/tabs", headers, {
        pluginId: "local-web", cwd: fixture.root,
      });
      expect(response.status).toBe(503);
    }
    const socket = new WebSocket(`ws+unix://${fixture.socketPath}:/ws/workspace`, {
      headers: { ...browserHeaders, "x-cloudx-web-generation": first.generation, "x-cloudx-web-manifest": first.manifestDigest },
    });
    await expect(once(socket, "open")).rejects.toThrow("503");
    expect(fixture.createSession).not.toHaveBeenCalled();
    expect((await privateRequest(fixture.socketPath, "/", {
      "x-cloudx-web-generation": second.generation, "x-cloudx-web-manifest": second.manifestDigest,
    })).status).toBe(404);
  });

  it("retains an established terminal across a web selection and rejects new input while its lifecycle drains", async () => {
    const fixture = await domainFixture();
    let selection: RuntimeSelection = { lifecycle, web: first };
    let settle!: () => void;
    const owner = await startLifecycleServer(fixture.config, {
      ...lifecycle, socketPath: fixture.socketPath, services: fixture.services,
      readSelection: () => selection,
      settle: () => new Promise<void>(resolve => { settle = resolve; }),
    });
    cleanup.push(() => owner.app.close());
    const window = fixture.services.workspace!.getActiveWindow();
    const { tab } = await fixture.services.workspaceCommands!.createTab({
      pluginId: "local-web", cwd: fixture.root, windowId: window.id, paneId: window.layout.activePaneId,
    });
    const write = vi.fn();
    const terminal = fixture.services.sessions.getSession(tab.id);
    terminal.write = write;
    terminal.onData = () => () => {};
    const socket = new WebSocket(`ws+unix://${fixture.socketPath}:/ws/terminal/${tab.id}`, {
      headers: { ...browserHeaders, "x-cloudx-web-generation": first.generation, "x-cloudx-web-manifest": first.manifestDigest },
    });
    cleanup.push(async () => { socket.terminate(); });
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "input", data: "before-switch" }));
    socket.send(JSON.stringify({ type: "input", data: "second-input" }));
    await vi.waitFor(() => expect(write.mock.calls).toEqual([["before-switch"], ["second-input"]]));
    selection = { lifecycle, web: second };
    socket.send(JSON.stringify({ type: "input", data: "after-switch" }));
    await vi.waitFor(() => expect(write.mock.calls).toEqual([["before-switch"], ["second-input"], ["after-switch"]]));

    const fencing = owner.runtime.fence();
    const closed = once(socket, "close");
    socket.send(JSON.stringify({ type: "input", data: "while-draining" }));
    expect((await closed)[0]).toBe(1013);
    expect(write.mock.calls).toEqual([["before-switch"], ["second-input"], ["after-switch"]]);
    settle();
    await expect(fencing).rejects.toThrow("writer settlement authority");
  });

  it("refuses queued input from an old socket after a session replacement", async () => {
    const fixture = await domainFixture();
    const owner = await startLifecycleServer(fixture.config, {
      ...lifecycle, socketPath: fixture.socketPath, services: fixture.services,
      readSelection: () => ({ lifecycle, web: first }), settle: async () => {},
    });
    cleanup.push(() => owner.app.close());
    const window = fixture.services.workspace!.getActiveWindow();
    const { tab } = await fixture.services.workspaceCommands!.createTab({
      pluginId: "local-web", cwd: fixture.root, windowId: window.id, paneId: window.layout.activePaneId,
    });
    const original = fixture.services.sessions.getSession(tab.id);
    const originalWrite = vi.fn();
    original.write = originalWrite;
    original.onData = () => () => {};
    const connect = () => new WebSocket(`ws+unix://${fixture.socketPath}:/ws/terminal/${tab.id}`, {
      headers: { ...browserHeaders, "x-cloudx-web-generation": first.generation, "x-cloudx-web-manifest": first.manifestDigest },
    });
    const socket = connect();
    cleanup.push(async () => { socket.terminate(); });
    await once(socket, "open");
    let entered!: () => void, resume!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const admit = owner.runtime.admit.bind(owner.runtime);
    vi.spyOn(owner.runtime, "admit").mockImplementationOnce(async () => {
      entered();
      await blocked;
      await admit();
    });
    const closed = once(socket, "close");
    socket.send(JSON.stringify({ type: "input", data: "stale input" }));
    try {
      await waiting;
      await fixture.services.sessions.restartTab(tab.id);
    } finally { resume(); }
    const successor = fixture.services.sessions.getSession(tab.id);
    const successorWrite = vi.fn();
    successor.write = successorWrite;
    successor.onData = () => () => {};
    expect(successor).not.toBe(original);
    expect((await closed)[0]).toBe(1011);
    expect(originalWrite).not.toHaveBeenCalled();
    expect(successorWrite).not.toHaveBeenCalled();
    const attached = connect();
    cleanup.push(async () => { attached.terminate(); });
    await once(attached, "open");
    attached.send(JSON.stringify({ type: "input", data: "fresh input" }));
    await vi.waitFor(() => expect(successorWrite.mock.calls).toEqual([["fresh input"]]));
  });

  it.each(["unselected", "occupied", "public directory"])("refuses an %s lifecycle listener before owner startup", async condition => {
    const fixture = await domainFixture();
    if (condition === "occupied") await fs.writeFile(fixture.socketPath, "original owner");
    if (condition === "public directory") await fs.chmod(fixture.root, 0o755);
    await expect(startLifecycleServer(fixture.config, {
      ...lifecycle, socketPath: fixture.socketPath, services: fixture.services, settle: async () => {},
      readSelection: () => ({ lifecycle: condition === "unselected" ? { ...lifecycle, generation: "other" } : lifecycle, web: first }),
    })).rejects.toThrow();
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.forgeStart).not.toHaveBeenCalled();
    expect(fixture.hardwareInit).not.toHaveBeenCalled();
    if (condition === "occupied") expect(await fs.readFile(fixture.socketPath, "utf8")).toBe("original owner");
  });
});

async function domainFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-lifecycle-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, "data");
  const webDistDir = path.join(root, "web");
  await fs.mkdir(webDistDir);
  await fs.writeFile(path.join(webDistDir, "index.html"), "<h1>gateway</h1>");
  const config = loadConfig({
    CLOUDX_DATA_DIR: dataDir, CLOUDX_ALLOWED_ROOTS: root, CLOUDX_WEB_DIST_DIR: webDistDir,
    CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example", CLOUDX_LOG_LEVEL: "silent", CLOUDX_APP_SERVER_ENABLED: "false",
  });
  const plugins = new PluginRegistry();
  const plugin = new LocalWebPlugin();
  const createSession = vi.spyOn(plugin, "createSession");
  plugins.register(plugin);
  const pathPolicy = new PathPolicy([root]);
  const saved = new SessionStateStore(dataDir);
  const sessions = new SessionStore(plugins, pathPolicy, new TabContextService(dataDir), undefined, undefined, undefined, undefined, saved);
  const pluginData = new PluginDataStore(dataDir);
  const store = new ForgeWorkflowStore(pluginData);
  const worker: ForgeWorker = {
    id: randomUUID(), kind: "issue", number: 304, title: "retained draft", status: "draft",
    batch: { issues: [{ number: 304, title: "Retained lifecycle", url: "https://github.com/fixture/project/issues/304", state: "open" }] },
    repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "fixture/project" },
    baseBranch: "main", templateId: "fixture", autoPost: false, startedAt: "2026-12-03T00:00:00.000Z", updatedAt: "2026-12-03T00:00:00.000Z",
  };
  await store.write([worker]);
  const provider = vi.fn(() => { throw new Error("No external provider is available in this fixture."); });
  const forge = new ForgeWorkflowService({
    store, reports: new ForgeWorkerReports(dataDir), provider, notify: vi.fn(), runtime: {} as ForgeWorkflowDependencies["runtime"],
    settings: () => { throw new Error("Fixture is offline."); }, refreshPublicationCredentials: async () => {},
  });
  const transportClose = vi.fn(async () => ({ state: "completed" as const, value: null }));
  const device: HardwareTypeProvider<unknown> = {
    descriptor: { id: "fixture.device", ownerPluginId: "fixture", apiVersion: 1, configVersion: 1, displayName: "Fixture device", description: "No real transport", configSchema: { type: "object" }, operations: [] },
    parseConfig: value => value,
    inspectEndpoint: async () => ({ resourceKeys: ["fixture:device"], ready: true, blockers: [] }),
    describeAccess: () => ({ summary: "In-memory transport", details: {} }),
    connect: async (_config, context) => {
      context.registerCleanup(transportClose);
      return { state: "completed", value: { close: transportClose, invoke: async () => ({ state: "completed", value: {} }) } };
    },
  };
  const hardware = new HardwareService({ dataDir, pathPolicy, registry: { values: () => [device], get: () => device }, ownerState: () => "active" });
  cleanup.push(() => hardware.dispose());
  cleanup.push(() => forge.dispose());
  const services: AppServices = {
    plugins, sessions, pathPolicy, pluginData, forge, hardware,
    hardwareContexts: new AgentHardwareContext({ dataDir, endpoint: () => "http://127.0.0.1:3001/api/hardware/agent", binding: () => undefined }),
    voice: new VoiceController(sessions, { plan: vi.fn() }), asr: new AsrClient("http://127.0.0.1:1"),
  };
  return {
    root, socketPath: path.join(root, "owner.sock"), config, services, saved, worker, provider, createSession, transportClose,
    restore: vi.spyOn(sessions, "restore"), forgeStart: vi.spyOn(forge, "start"), hardwareInit: vi.spyOn(hardware, "init"),
    disposeSessions: vi.spyOn(sessions, "dispose"), disposeForge: vi.spyOn(forge, "dispose"), disposeHardware: vi.spyOn(hardware, "dispose"),
    async openHardware() {
      const mutate = (action: string, input: Record<string, unknown>) => hardware.execute(action, { requestId: randomUUID(), ...input }, operator) as Promise<HardwareMutationResult>;
      await mutate("hardware.groups.create", { name: "Fixture lab" });
      const group = (await hardware.snapshot(operator)).groups[0]!;
      await mutate("hardware.items.create", { item: {
        name: "Synthetic device", description: "", enabled: true, physicalResourceId: group.id,
        typeId: device.descriptor.id, configVersion: 1, config: {}, tagIds: [], notes: "No physical transport", statuses: [], hooks: {},
      } });
      const item = (await hardware.snapshot(operator)).items[0]!.item;
      const claim = (await mutate("hardware.reserve", { hardwareId: item.id, expectedItemRevision: item.revision, purpose: "Continuity fixture" })).reservation!;
      await mutate("hardware.access.open", { reservationId: claim.reservationId, generation: claim.generation });
      await vi.waitFor(() => expect(hardware.ownerClaims()[0]?.accessState).toBe("open"));
      return hardware.ownerClaims()[0]!;
    },
  };
}

function privateRequest(socketPath: string, target: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: target, method: body ? "POST" : "GET",
      headers: { ...browserHeaders, ...headers, "content-type": "application/json" }, agent: false }, response => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode! }));
    });
    request.on("error", reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

function gatewayRequest(origin: string, target: string, body?: unknown): Promise<{ status: number; json(): Promise<any> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    const request = http.request({ hostname: url.hostname, port: url.port, path: target,
      method: body === undefined ? "GET" : "POST", headers: { ...browserHeaders, "content-type": "application/json" }, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, json: async () => JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
