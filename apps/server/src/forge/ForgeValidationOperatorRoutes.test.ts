import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentOwner, WorkspaceTab } from "@cloudx/shared";
import type { PluginSession } from "@cloudx/plugin-api";

import { AgentHardwareContext } from "../hardware/AgentHardwareContext.js";
import { loadConfig } from "../config.js";
import { buildServer, buildServices } from "../server.js";
import type { SessionStore } from "../sessionStore.js";
import { registerForgeValidationOperatorRoutes } from "./ForgeValidationOperatorRoutes.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

async function fixture(ownerFields: Partial<AgentOwner> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-operator-admission-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  let owner: AgentOwner | undefined = { kind: "agent", tabId: "parent-tab", executionId: "parent-execution", providerId: "codex", ...ownerFields };
  let tab: WorkspaceTab = { id: owner.tabId, pluginId: "codex-terminal", status: "running", cwd: root, title: "Parent", createdAt: "", updatedAt: "", indicator: { color: "green", label: "", updatedAt: "" } };
  let exited: boolean | undefined = false;
  let session: PluginSession | undefined = { hasExited: () => exited } as PluginSession;
  let acceptsInput = true;
  let providerId = owner.providerId;
  let lineage = { executionId: owner.executionId, logicalRunId: owner.logicalRunId, attemptId: owner.attemptId };
  let onBinding = () => {};
  let backend = "http://127.0.0.1:4317";
  const contexts = new AgentHardwareContext({ dataDir: root, endpoint: () => `${backend}/api/hardware/agent`, binding: () => { onBinding(); return owner; } });
  const sessions = {
    getTab: (id: string) => { if (id !== tab.id) throw new Error("Unknown tab"); return tab; },
    getSession: () => { if (!session) throw new Error("No active session"); return session; },
    acceptsInput: () => acceptsInput,
    agentProvider: () => providerId,
    agentLineage: () => lineage,
  } as Pick<SessionStore, "getTab" | "getSession" | "acceptsInput" | "agentProvider" | "agentLineage">;
  const logs: string[] = [];
  const app = Fastify({ logger: { level: "debug", stream: { write: message => { logs.push(message); } } } });
  registerForgeValidationOperatorRoutes(app, contexts, sessions);
  cleanups.push(() => app.close());
  const locator = (await contexts.prepare(tab.id))!;
  const payload = { tabId: tab.id, executionId: owner.executionId, manifestSha256: "a".repeat(64) };
  const admit = (body: unknown = payload, capability = locator.capability) => app.inject({ method: "POST", url: "/api/forge/validation/operator-admission", payload: body as object, headers: { authorization: `Bearer ${capability}` } });
  return { app, contexts, locator, payload, admit, logs, root, owner: () => owner!,
    replaceOwner: (next?: AgentOwner) => { owner = next; },
    changeTab: (next: Partial<WorkspaceTab>) => { tab = { ...tab, ...next }; },
    replaceSession: () => { session = { hasExited: () => false } as PluginSession; },
    removeSession: () => { session = undefined; },
    removeProcessProbe: () => { session = {} as PluginSession; },
    changeProvider: () => { providerId = "claude"; },
    changeLineage: (next: Partial<typeof lineage>) => { lineage = { ...lineage, ...next }; },
    setExited: (value: boolean | undefined) => { exited = value; },
    setAcceptsInput: (value: boolean) => { acceptsInput = value; },
    onBinding: (callback: () => void) => { onBinding = callback; },
    listen: async () => { backend = await app.listen({ host: "127.0.0.1", port: 0 }); return backend; },
  };
}

it("authenticates a live interactive execution without granting or changing state", async () => {
  const f = await fixture();
  const files = await fs.readdir(f.root, { recursive: true });
  const locatorBytes = await fs.readFile(f.contexts.contextPath(f.owner()));
  const response = await f.admit();
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ owner: f.owner(), manifestSha256: f.payload.manifestSha256 });
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).not.toContain(f.locator.capability);
  expect(response.body).not.toContain("admitted");
  expect(await fs.readdir(f.root, { recursive: true })).toEqual(files);
  expect(await fs.readFile(f.contexts.contextPath(f.owner()))).toEqual(locatorBytes);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
});

it.each([
  ["empty body", {}],
  ["missing manifest", { tabId: "parent-tab", executionId: "parent-execution" }],
  ["mutable manifest", { tabId: "parent-tab", executionId: "parent-execution", manifestSha256: "HEAD" }],
  ["extra field", { tabId: "parent-tab", executionId: "parent-execution", manifestSha256: "a".repeat(64), operator: true }],
  ["empty tab", { tabId: "", executionId: "parent-execution", manifestSha256: "a".repeat(64) }],
  ["oversized identity", { tabId: "parent-tab", executionId: "x".repeat(513), manifestSha256: "a".repeat(64) }],
  ["newline in tab", { tabId: "parent\n-tab", executionId: "parent-execution", manifestSha256: "a".repeat(64) }],
  ["NUL in execution", { tabId: "parent-tab", executionId: "parent\0execution", manifestSha256: "a".repeat(64) }],
  ["non-text execution", { tabId: "parent-tab", executionId: 42, manifestSha256: "a".repeat(64) }],
  ["uppercase digest", { tabId: "parent-tab", executionId: "parent-execution", manifestSha256: "A".repeat(64) }],
  ["array", []], ["null", null],
])("rejects malformed identity input: %s", async (_fault, payload) => {
  const f = await fixture();
  const response = await f.admit(payload);
  expect(response.statusCode).toBe(400);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).not.toContain(f.locator.capability);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
});

it.each(["forged capability", "stale execution", "missing owner", "missing session", "missing tab"])("rejects %s", async fault => {
  const f = await fixture();
  if (fault === "stale execution") f.replaceOwner({ ...f.owner(), executionId: "replacement" });
  if (fault === "missing owner") f.replaceOwner();
  if (fault === "missing session") f.removeSession();
  if (fault === "missing tab") f.changeTab({ id: "different-tab" });
  const response = await f.admit(f.payload, fault === "forged capability" ? "0".repeat(64) : f.locator.capability);
  expect(response.statusCode).toBe(403);
  expect(response.body).not.toContain(f.locator.capability);
});

it.each([undefined, "", "Basic invalid", "Bearer invalid"])("rejects missing or malformed authorization %j", async authorization => {
  const f = await fixture();
  const response = await f.app.inject({ method: "POST", url: "/api/forge/validation/operator-admission", payload: f.payload,
    headers: authorization === undefined ? {} : { authorization } });
  expect(response.statusCode).toBe(403);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).not.toContain(f.locator.capability);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
});

it.each([
  { ownerPluginId: "forge", logicalRunId: "worker", workerId: "worker", attemptId: "attempt" },
  { ownerPluginId: "another-workflow", logicalRunId: "run", attemptId: "attempt" },
  { workerId: "worker" },
])("rejects authoritative workflow ownership %j without trusting worker environment", async owner => {
  const f = await fixture(owner);
  const response = await f.admit();
  expect(response.statusCode, response.body).toBe(403);
});

it.each(["stopped tab", "workflow tab", "non-agent tab", "switching", "exited", "unknown process", "missing process probe", "provider", "execution lineage", "run lineage", "attempt lineage"])("holds admission for %s", async fault => {
  const f = await fixture();
  if (fault === "stopped tab") f.changeTab({ status: "completed" });
  if (fault === "workflow tab") f.changeTab({ ownerPluginId: "forge" });
  if (fault === "non-agent tab") f.changeTab({ pluginId: "standard-terminal" });
  if (fault === "switching") f.setAcceptsInput(false);
  if (fault === "exited") f.setExited(true);
  if (fault === "unknown process") f.setExited(undefined);
  if (fault === "missing process probe") f.removeProcessProbe();
  if (fault === "provider") f.changeProvider();
  if (fault === "execution lineage") f.changeLineage({ executionId: "replacement" });
  if (fault === "run lineage") f.changeLineage({ logicalRunId: "workflow" });
  if (fault === "attempt lineage") f.changeLineage({ attemptId: "attempt" });
  expect((await f.admit()).statusCode).toBe(403);
});

it.each([1, 2, 3])("rechecks identity at owner lookup %i across asynchronous capability authentication", async lookup => {
  const f = await fixture();
  let reads = 0;
  f.onBinding(() => {
    if (++reads === lookup) f.replaceOwner({ ...f.owner(), executionId: "replacement" });
  });
  expect((await f.admit()).statusCode).toBe(403);
});

it.each(["session", "exit", "admission", "provider", "lineage"])("rechecks %s after the final asynchronous owner lookup", async fault => {
  const f = await fixture();
  let reads = 0;
  f.onBinding(() => {
    if (++reads !== 3) return;
    if (fault === "session") f.replaceSession();
    if (fault === "exit") f.setExited(true);
    if (fault === "admission") f.setAcceptsInput(false);
    if (fault === "provider") f.changeProvider();
    if (fault === "lineage") f.changeLineage({ attemptId: "workflow-attempt" });
  });
  expect((await f.admit()).statusCode).toBe(403);
});

it.each(["revoked", "leaked locator"])("rejects a %s capability without disclosing it", async fault => {
  const f = await fixture();
  if (fault === "revoked") await f.contexts.revoke(f.payload.tabId);
  else await fs.chmod(f.contexts.contextPath(f.owner()), 0o644);
  const response = await f.admit();
  expect(response.statusCode).toBe(403);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).not.toContain(f.locator.capability);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
});

it.each([
  ["malformed JSON", 400], ["oversized body", 413], ["unsupported media type", 415],
] as const)("rejects %s before authentication without caching or disclosing parser input", async (fault, status) => {
  const f = await fixture();
  const authenticate = vi.spyOn(f.contexts, "authenticate");
  const payload = fault === "malformed JSON" ? f.locator.capability : "x".repeat(4097);
  const response = await f.app.inject({ method: "POST", url: "/api/forge/validation/operator-admission", payload,
    headers: { "content-type": fault === "unsupported media type" ? `application/${f.locator.capability}` : "application/json", authorization: `Bearer ${f.locator.capability}` } });
  expect(response.statusCode).toBe(status);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body).not.toContain(f.locator.capability);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
  expect(authenticate).not.toHaveBeenCalled();
});

it("authenticates through real HTTP and denies the old capability after execution replacement", async () => {
  const f = await fixture();
  const backend = await f.listen();
  const admit = () => fetch(`${backend}/api/forge/validation/operator-admission`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${f.locator.capability}` }, body: JSON.stringify(f.payload) });
  const response = await admit();
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ owner: f.owner(), manifestSha256: f.payload.manifestSha256 });
  f.replaceOwner({ ...f.owner(), executionId: "replacement" });
  const denied = await admit();
  expect(denied.status).toBe(403);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  expect(await denied.text()).not.toContain(f.locator.capability);
});

it.each([
  "workflow owner", "invalid capability", "missing owner", "exited process", "replaced session",
  "changed provider", "malformed JSON", "extra input", "oversized input", "changed owner during authentication",
])("rejects %s through real HTTP without disclosing the capability", async fault => {
  const f = await fixture(fault === "workflow owner"
    ? { ownerPluginId: "forge", logicalRunId: "worker", workerId: "worker", attemptId: "attempt" } : {});
  const backend = await f.listen();
  let body = JSON.stringify(f.payload);
  if (fault === "missing owner") f.replaceOwner();
  if (fault === "exited process") f.setExited(true);
  if (fault === "changed provider") f.changeProvider();
  if (fault === "replaced session") f.onBinding(() => f.replaceSession());
  if (fault === "changed owner during authentication") f.onBinding(() => f.replaceOwner({ ...f.owner(), executionId: "replacement" }));
  if (fault === "malformed JSON") body = "{";
  if (fault === "extra input") body = JSON.stringify({ ...f.payload, operator: true });
  if (fault === "oversized input") body = "x".repeat(4097);
  const capability = fault === "invalid capability" ? "0".repeat(64) : f.locator.capability;
  const response = await fetch(`${backend}/api/forge/validation/operator-admission`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${capability}` }, body });
  const status = fault === "oversized input" ? 413 : ["malformed JSON", "extra input"].includes(fault) ? 400 : 403;
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toContain(f.locator.capability);
  expect(f.logs.join("")).not.toContain(f.locator.capability);
});

it("registers the production boundary against the live SessionStore and retains origin and workflow guards", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-operator-server-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const config = loadConfig({ CLOUDX_DATA_DIR: root, CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "debug",
    CLOUDX_DOCUMENTATION_URL: "http://127.0.0.1:1", CLOUDX_APP_SERVER_ENABLED: "false",
    CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "missing-web-dist") });
  const services = buildServices(config);
  await Promise.all([services.pluginContributionsReady, services.cooperationReady]);
  vi.spyOn(services.documentation!, "pendingEnrichments").mockResolvedValue([]);
  vi.spyOn(services.plugins.get("codex-terminal"), "createSession").mockImplementation(({ tab, initialInput }) => ({
    tab, restoreInput: () => initialInput, hasExited: () => false,
    snapshot: () => ({ tabId: tab.id, pluginId: tab.pluginId, title: tab.title, cwd: tab.cwd, status: tab.status }),
    voiceContext: () => ({ kind: "codex-terminal", cwd: tab.cwd, summary: "Operator route fixture." }),
    handleAction: async () => ({}), terminate: async () => undefined,
  }));
  const app = await buildServer(config, services);
  cleanups.push(() => app.close());
  const tab = await services.sessions.createTab({ pluginId: "codex-terminal", cwd: root,
    initialInput: { codexExecutionId: "operator-execution", agent: { providerId: "codex" } } });
  const contexts = services.hardwareContexts!;
  const locator = (await contexts.prepare(tab.id))!;
  const payload = { tabId: tab.id, executionId: locator.owner.executionId, manifestSha256: "b".repeat(64) };
  const admit = (body = JSON.stringify(payload), origin?: string, capability = locator.capability) => app.inject({
    method: "POST", url: "/api/forge/validation/operator-admission",
    headers: { host: new URL(config.trustedOrigins[0]!).host, "content-type": "application/json",
      authorization: `Bearer ${capability}`, ...(origin ? { origin } : {}) }, payload: body,
  });
  const response = await admit();
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual({ owner: locator.owner, manifestSha256: payload.manifestSha256 });
  for (const [body, origin, capability, status] of [
    [JSON.stringify(payload), "https://untrusted.example", locator.capability, 403],
    [JSON.stringify(payload), undefined, "0".repeat(64), 403],
    ["{", undefined, locator.capability, 400],
    ["x".repeat(4097), undefined, locator.capability, 413],
  ] as const) {
    const denied = await admit(body, origin, capability);
    expect(denied.statusCode).toBe(status);
    expect(denied.headers["cache-control"]).toBe("no-store");
    expect(denied.body).not.toContain(locator.capability);
  }
  tab.ownerPluginId = "forge";
  const workflow = await admit();
  expect(workflow.statusCode).toBe(403);
  expect(workflow.headers["cache-control"]).toBe("no-store");
  expect(workflow.body).not.toContain(locator.capability);
  const logs = await services.logs!.read("current", new AbortController().signal);
  expect(logs.content).toContain("incoming request");
  expect(logs.content).not.toContain(locator.capability);
});
