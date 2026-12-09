import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { InstallationUpdateAcceptance, InstallationUpdateStatus } from "@cloudx/shared";
import { loadConfig } from "../config.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { buildServer, type AppServices } from "../server.js";
import { CloudxUpdateService } from "./CloudxUpdateService.js";
import { RuntimeBuild } from "./RuntimeBuild.js";
import { registerCloudxUpdateRoutes, type CloudxUpdateApi } from "./CloudxUpdateRoutes.js";

const headers = { origin: "http://localhost" };
const jsonHeaders = { ...headers, "content-type": "application/json" };
const selection = { operationId: "settings-update-1", expectedGeneration: 3, selection: { channel: "stable" } };
const installed: InstallationUpdateStatus = { protocolVersion: 2, available: true, active: null, pendingOperationId: null, operations: [] };
const accepted: InstallationUpdateAcceptance = { protocolVersion: 2, operationId: selection.operationId, stage: "preparing" };

afterEach(() => vi.unstubAllEnvs());

function boundary() {
  const app = Fastify();
  const status = vi.fn<CloudxUpdateApi["status"]>().mockResolvedValue(installed);
  const start = vi.fn<CloudxUpdateApi["start"]>().mockResolvedValue(accepted);
  registerCloudxUpdateRoutes(app, { status, start }, [headers.origin]);
  onTestFinished(() => app.close());
  return { app, status, start };
}

describe("CloudX installation update HTTP boundary", () => {
  it("serves protocol 2 status without caching or a trusted browser origin", async () => {
    const { app, status, start } = boundary();
    const response = await app.inject({ url: "/api/system/update" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual(installed);
    expect(status).toHaveBeenCalledExactlyOnceWith();
    expect(start).not.toHaveBeenCalled();
  });

  it.each([{ channel: "stable" }, { digest: `sha256:${"b".repeat(64)}` }])("returns a 202 protocol 2 acceptance: %j", async target => {
    const { app, start, status } = boundary();
    const value = { ...selection, selection: target };
    const response = await app.inject({ method: "POST", url: "/api/system/update", headers, payload: value });
    expect(response.statusCode).toBe(202);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual(accepted);
    expect(start).toHaveBeenCalledExactlyOnceWith(value);
    expect(status).not.toHaveBeenCalled();
  });

  it.each([undefined, "null", "https://untrusted.example", "http://localhost.attacker", "http://localhost:99"])(
    "blocks an untrusted or absent origin before update work: %s", async origin => {
      const { app, start, status } = boundary();
      const response = await app.inject({ method: "POST", url: "/api/system/update", headers: origin ? { origin } : {}, payload: selection });
      expect(response.statusCode).toBe(403);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(start).not.toHaveBeenCalled();
      expect(status).not.toHaveBeenCalled();
    },
  );

  it.each([
    null, {}, [],
    { ...selection, operationId: "../update" },
    { ...selection, expectedGeneration: -1 },
    { ...selection, expectedGeneration: "3" },
    { ...selection, selection: { channel: "Stable" } },
    { ...selection, selection: { channel: "x".repeat(33) } },
    { ...selection, selection: { digest: "a".repeat(64) } },
    { ...selection, selection: { channel: "stable", digest: `sha256:${"a".repeat(64)}` } },
    { ...selection, selection: { channel: "stable", command: "update" } },
    { ...selection, confirmInterruption: true },
    { ...selection, resumeRunId: "old-run" },
    { ...selection, restoreSnapshotRunId: "old-snapshot" },
    { channel: "main", targetCommit: "a".repeat(40) },
  ])("rejects a malformed or obsolete closed request without service work: %j", async payload => {
    const { app, start, status } = boundary();
    const response = await app.inject({ method: "POST", url: "/api/system/update", headers: jsonHeaders, payload: JSON.stringify(payload) });
    expect(response.statusCode).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(start).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it.each([{ payload: "{", statusCode: 400 }, { payload: JSON.stringify(selection).padEnd(1025, " "), statusCode: 413 }])(
    "rejects invalid JSON or oversized bodies before service work: $statusCode", async ({ payload, statusCode }) => {
      const { app, start } = boundary();
      const response = await app.inject({ method: "POST", url: "/api/system/update", headers: jsonHeaders, payload });
      expect(response.statusCode).toBe(statusCode);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(start).not.toHaveBeenCalled();
    },
  );

  it("accepts a valid JSON request of exactly 1024 UTF-8 bytes", async () => {
    const { app, start } = boundary();
    const payload = JSON.stringify(selection).padEnd(1024, " ");
    const response = await app.inject({ method: "POST", url: "/api/system/update", headers: jsonHeaders, payload });
    expect(response.statusCode).toBe(202);
    expect(start).toHaveBeenCalledExactlyOnceWith(selection);
  });

  it("rejects an untrusted origin before parsing a malformed body", async () => {
    const { app, start } = boundary();
    const response = await app.inject({ method: "POST", url: "/api/system/update", headers: { "content-type": "application/json" }, payload: "{" });
    expect(response.statusCode).toBe(403);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(start).not.toHaveBeenCalled();
  });

  it("does not turn service failures into empty installation state or successful acceptance", async () => {
    const { app, status, start } = boundary();
    status.mockRejectedValueOnce(Object.assign(new Error("Installation status could not be verified."), { statusCode: 503 }));
    start.mockRejectedValueOnce(Object.assign(new Error(`Operation ${selection.operationId} acceptance could not be verified.`), { statusCode: 503 }));
    const read = await app.inject({ url: "/api/system/update" });
    expect(read.statusCode).toBe(503);
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(read.json()).not.toHaveProperty("active");
    const write = await app.inject({ method: "POST", url: "/api/system/update", headers, payload: selection });
    expect(write.statusCode).toBe(503);
    expect(write.headers["cache-control"]).toBe("no-store");
    expect(write.json().message).toContain(selection.operationId);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([
    { method: "GET", url: "/api/system/update/preview" },
    { method: "PUT", url: "/api/system/update/preview" },
    { method: "PUT", url: "/api/system/update" },
    { method: "GET", url: "/api/system/update/backups" },
    { method: "POST", url: "/api/system/update/backups/preview" },
    { method: "GET", url: "/api/system/update/backups/cleanup" },
    { method: "POST", url: "/api/system/update/backups/cleanup" },
    { method: "POST", url: "/api/system/update/capacity" },
  ] as const)("removes the obsolete endpoint: $method $url", async endpoint => {
    const { app, start, status } = boundary();
    expect((await app.inject({ ...endpoint, headers })).statusCode).toBe(404);
    expect(start).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });
});

describe("Settings updates through the real buildServer composition", () => {
  it("uses the environment-selected private host by default and preserves runtime attestation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-settings-"));
    const endpoint = path.join(root, "host.sock");
    const calls: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
    const response = { statusCode: 200, body: JSON.stringify(installed), disconnect: false };
    const host = http.createServer(async (request, reply) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      calls.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString("utf8") });
      if (response.disconnect) { request.socket.destroy(); return; }
      reply.writeHead(response.statusCode, { "content-type": "application/json", connection: "close" });
      reply.end(response.body);
    });
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    onTestFinished(async () => {
      await app?.close();
      host.closeAllConnections();
      await new Promise<void>((resolve, reject) => host.close(error => error ? reject(error) : resolve()));
      await fs.rm(root, { recursive: true, force: true });
    });
    await fs.chmod(root, 0o700);
    await new Promise<void>((resolve, reject) => { host.once("error", reject); host.listen(endpoint, resolve); });
    await fs.chmod(endpoint, 0o600);
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", endpoint);
    const config = loadConfig({ CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent", CLOUDX_TRUSTED_ORIGINS: headers.origin, CLOUDX_AUTOMATION_START_DISABLED: "true" });
    const services = {
      plugins: new PluginRegistry(), sessions: { listTabs: () => [], getActiveTabId: () => undefined },
      pathPolicy: new PathPolicy([root]), voice: {}, asr: {},
    } as unknown as AppServices;
    const captured = new RuntimeBuild(path.join(root, "unstamped-build"));
    app = await buildServer(config, services, undefined, () => captured.identity);
    const runtime = await app.inject({ url: "/api/runtime" });
    expect(runtime.statusCode).toBe(200);
    expect(runtime.headers["cache-control"]).toBe("no-store");
    expect(runtime.json()).toMatchObject({ pid: process.pid, verification: expect.any(String) });
    const read = await app.inject({ url: "/api/system/update" });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(installed);
    response.statusCode = 202;
    response.body = JSON.stringify({ operationId: selection.operationId, stage: "preparing" });
    const write = await app.inject({ method: "POST", url: "/api/system/update", headers, payload: selection });
    expect(write.statusCode).toBe(202);
    expect(write.headers["cache-control"]).toBe("no-store");
    expect(write.json()).toEqual(accepted);
    expect(calls).toEqual([
      { method: "GET", url: "/v1/update/status", body: "" },
      { method: "POST", url: "/v1/update", body: JSON.stringify(selection) },
    ]);
    const callsBeforeRejection = calls.length;
    expect((await app.inject({ method: "POST", url: "/api/system/update", payload: selection })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/system/update", headers, payload: { ...selection, extra: true } })).statusCode).toBe(400);
    expect(calls).toHaveLength(callsBeforeRejection);
    expect((await app.inject({ url: "/api/system/update/preview" })).statusCode).toBe(404);
    response.disconnect = true;
    const uncertain = await app.inject({ method: "POST", url: "/api/system/update", headers, payload: selection });
    expect(uncertain.statusCode).toBe(503);
    expect(uncertain.json().message).toContain(selection.operationId);
    expect(calls).toHaveLength(callsBeforeRejection + 1);
  });

  it("serves an unconfigured host as unavailable but rejects starts with 503", async () => {
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", undefined);
    const app = Fastify();
    onTestFinished(() => app.close());
    registerCloudxUpdateRoutes(app, new CloudxUpdateService(), [headers.origin]);
    const read = await app.inject({ url: "/api/system/update" });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ protocolVersion: 2, available: false, active: null, pendingOperationId: null, operations: [] });
    const write = await app.inject({ method: "POST", url: "/api/system/update", headers, payload: selection });
    expect(write.statusCode).toBe(503);
    expect(write.json().message).toContain(selection.operationId);
  });
});
