import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseInstallationUpdateStatus, type InstallationUpdateStatus } from "@cloudx/shared";
import { requestReleaseHost } from "../../../../scripts/release/host.mjs";
import { CloudxUpdateService } from "./CloudxUpdateService.js";

const socketPath = "/private/installation/control.sock";
const digest = `sha256:${"a".repeat(64)}`;
const selection = { operationId: "settings-update-1", expectedGeneration: 3, selection: { channel: "stable" } };
const acknowledgement = { operationId: selection.operationId, stage: "preparing" };
const installed: InstallationUpdateStatus = {
  protocolVersion: 2, available: true,
  active: {
    generation: 3, operationId: "installed-3", release: "2026.12", manifestDigest: digest,
    components: [{ id: "server", version: "2026.12", digest, installedBytes: 4096 }],
    capabilities: { models: ["local"], settings: ["updates"] },
  },
  pendingOperationId: selection.operationId,
  operations: [{ id: selection.operationId, stage: "preparing", release: "2026.13", manifestDigest: digest, diagnostic: null }],
};

afterEach(() => vi.unstubAllEnvs());

describe("CloudxUpdateService installation host client", () => {
  it("preserves an exact original-host pre-admission refusal instead of inventing an unknown operation", async () => {
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 409,
      body: { protocolVersion: 2, operationId: selection.operationId, outcome: "not-admitted", error: "Active generation changed before update admission." } });
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({
      statusCode: 409, operationId: selection.operationId, message: "Active generation changed before update admission.",
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "POST", "/v1/update", selection);
  });

  it.each([
    { protocolVersion: 1 }, { operationId: "different-operation" }, { outcome: "failed" },
    { error: "" }, { accepted: false },
  ])("does not trust a malformed pre-admission refusal: %j", async changed => {
    const body = { protocolVersion: 2, operationId: selection.operationId, outcome: "not-admitted", error: "Generation changed.", ...changed };
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 409, body });
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({ statusCode: 503 });
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not accept inherited refusal fields in place of the closed host receipt", async () => {
    const body = Object.assign(Object.create({ outcome: "not-admitted" }), {
      protocolVersion: 2, operationId: selection.operationId, error: "Generation changed.", unrelated: true,
    });
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 409, body });
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("keeps the owner's exact refusal visible without claiming that its operation was not submitted", async () => {
    const reason = "Replacing an original writer requires its settled one-use handoff before selection.";
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 409, body: { error: reason } });
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({
      statusCode: 503, operationId: selection.operationId, message: expect.stringContaining(reason),
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("exposes only status and start", () => {
    expect(Object.getOwnPropertyNames(CloudxUpdateService.prototype).sort()).toEqual(["constructor", "start", "status"]);
  });

  it("reports protocol 2 unavailable and rejects starts before transport when configuration is unset", async () => {
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", undefined);
    const request = vi.fn<typeof requestReleaseHost>();
    const service = new CloudxUpdateService(undefined, request);
    const status = await service.status();
    expect(parseInstallationUpdateStatus(status)).toEqual(status);
    expect(status).toEqual({
      protocolVersion: 2, available: false, unavailableReason: expect.stringContaining("CLOUDX_RELEASE_CONTROL_SOCKET"),
      active: null, pendingOperationId: null, operations: [],
    });
    await expect(service.start(selection)).rejects.toMatchObject({ statusCode: 503, operationId: selection.operationId });
    expect(request).not.toHaveBeenCalled();
  });

  it("captures the lifecycle socket environment once and makes one status request", async () => {
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", socketPath);
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 200, body: installed });
    const service = new CloudxUpdateService(undefined, request);
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", "/private/other/control.sock");
    expect(await service.status()).toEqual(installed);
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "GET", "/v1/update/status");
  });

  it("uses an explicit socket instead of an environment-selected host", async () => {
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", "/private/other/control.sock");
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 200, body: installed });
    await new CloudxUpdateService(socketPath, request).status();
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "GET", "/v1/update/status");
  });

  it.each(["", "relative/control.sock", `/tmp/${"x".repeat(96)}`, `/tmp/${"é".repeat(48)}`])(
    "rejects an invalid configured socket before transport: %j", configured => {
      const request = vi.fn<typeof requestReleaseHost>();
      expect(() => new CloudxUpdateService(configured, request)).toThrow(/absolute.*100.*UTF-8/);
      expect(request).not.toHaveBeenCalled();
      vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", configured);
      expect(() => new CloudxUpdateService()).toThrow(/absolute.*100.*UTF-8/);
    },
  );

  it("rejects an explicit socket containing NUL before transport", () => {
    const request = vi.fn<typeof requestReleaseHost>();
    expect(() => new CloudxUpdateService("/private/\0control.sock", request)).toThrow(/without NUL/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([`/${"x".repeat(99)}`, `/tmp/${"é".repeat(47)}x`])("accepts an absolute socket of exactly 100 UTF-8 bytes: %j", configured => {
    expect(Buffer.byteLength(configured)).toBe(100);
    expect(() => new CloudxUpdateService(configured)).not.toThrow();
  });

  it.each([
    { statusCode: 200, body: { available: true } },
    { statusCode: 200, body: { ...installed, protocolVersion: 1 } },
    { statusCode: 200, body: { ...installed, active: { ...installed.active, generation: 0 } } },
    { statusCode: 200, body: { ...installed, active: { ...installed.active, checkout: "/source" } } },
    { statusCode: 200, body: { ...installed, pendingOperationId: "unobserved" } },
    { statusCode: 200, body: { ...installed, operations: [{ ...installed.operations[0], stage: "running" }] } },
    { statusCode: 200, body: { ...installed, active: undefined } },
    { statusCode: 404, body: { error: "Not found" } },
    { statusCode: 503, body: { ...installed, active: null } },
    { statusCode: 202, body: installed },
  ])("fails closed instead of inventing installation status: %j", async response => {
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue(response);
    await expect(new CloudxUpdateService(socketPath, request).status()).rejects.toMatchObject({ statusCode: 503 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps a valid empty installation distinct from transport failure", async () => {
    const empty = { protocolVersion: 2, available: true, active: null, pendingOperationId: null, operations: [] };
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 200, body: empty });
    expect(await new CloudxUpdateService(socketPath, request).status()).toEqual(empty);
    request.mockRejectedValueOnce(new Error("Connection lost"));
    await expect(new CloudxUpdateService(socketPath, request).status()).rejects.toMatchObject({ statusCode: 503 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("preserves a selected pointer whose operation is committed but not yet observed active", async () => {
    const selected = {
      ...installed,
      active: { ...installed.active, operationId: selection.operationId },
      operations: [{ ...installed.operations[0], stage: "committed" }],
    };
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 200, body: selected });
    const status = await new CloudxUpdateService(socketPath, request).status();
    expect(status).toEqual(selected);
    expect(status.operations[0]?.stage).toBe("committed");
    expect(status.active).not.toHaveProperty("runtimeReady");
    expect(status.active).not.toHaveProperty("attachmentsReady");
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "GET", "/v1/update/status");
  });

  it.each([{ channel: "stable" }, { digest }])("forwards one validated update without a status preflight: %j", async target => {
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 202, body: acknowledgement });
    const value = { ...selection, selection: target };
    expect(await new CloudxUpdateService(socketPath, request).start(value)).toEqual({ protocolVersion: 2, ...acknowledgement });
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "POST", "/v1/update", value);
  });

  it.each(["preparing", "verifying", "ready", "committed", "active", "failed"])("accepts the host's observed %s stage", async stage => {
    const body = { ...acknowledgement, stage };
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue({ statusCode: 202, body });
    expect(await new CloudxUpdateService(socketPath, request).start(selection)).toEqual({ protocolVersion: 2, ...body });
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "POST", "/v1/update", selection);
  });

  it.each([
    null, {}, [],
    { ...selection, operationId: "../update" },
    { ...selection, operationId: "constructor" },
    { ...selection, expectedGeneration: -1 },
    { ...selection, expectedGeneration: 1.5 },
    { ...selection, selection: { channel: "Stable" } },
    { ...selection, selection: { channel: "x".repeat(33) } },
    { ...selection, selection: { channel: "stable", digest } },
    { ...selection, selection: { digest: "a".repeat(64) } },
    { ...selection, selection: { digest: `${digest}\n` } },
    { ...selection, command: "update" },
    { channel: "main", targetCommit: "a".repeat(40) },
  ])("rejects invalid or obsolete requests before transport: %j", async value => {
    const request = vi.fn<typeof requestReleaseHost>();
    await expect(new CloudxUpdateService(socketPath, request).start(value)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { statusCode: 200, body: acknowledgement },
    { statusCode: 409, body: { error: "Conflict" } },
    { statusCode: 503, body: { error: "Unavailable" } },
    { statusCode: 202, body: null },
    { statusCode: 202, body: [] },
    { statusCode: 202, body: {} },
    { statusCode: 202, body: { ...acknowledgement, operationId: "other-update" } },
    { statusCode: 202, body: { ...acknowledgement, stage: "running" } },
    { statusCode: 202, body: { operationId: selection.operationId } },
    { statusCode: 202, body: { ...acknowledgement, protocolVersion: 2 } },
    { statusCode: 202, body: { ...acknowledgement, checkout: "/source" } },
  ])("rejects an unverified acceptance without retry and retains its operation ID: %j", async response => {
    const request = vi.fn<typeof requestReleaseHost>().mockResolvedValue(response);
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({
      statusCode: 503, operationId: selection.operationId, message: expect.stringContaining(selection.operationId),
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reports an uncertain start by operation ID without retrying or reading status", async () => {
    const request = vi.fn<typeof requestReleaseHost>().mockRejectedValue(new Error("Response lost after admission"));
    await expect(new CloudxUpdateService(socketPath, request).start(selection)).rejects.toMatchObject({
      statusCode: 503, operationId: selection.operationId, message: expect.stringContaining(selection.operationId),
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(socketPath, "POST", "/v1/update", selection);
  });
});

describe("CloudxUpdateService actual private Unix socket transport", () => {
  async function privateHost() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-update-"));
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
    onTestFinished(async () => {
      host.closeAllConnections();
      await new Promise<void>((resolve, reject) => host.close(error => error ? reject(error) : resolve()));
      await fs.rm(root, { recursive: true, force: true });
    });
    await fs.chmod(root, 0o700);
    await new Promise<void>((resolve, reject) => { host.once("error", reject); host.listen(endpoint, resolve); });
    await fs.chmod(endpoint, 0o600);
    return { root, endpoint, calls, response, service: new CloudxUpdateService(endpoint) };
  }

  it("uses the production client for GET status and a single POST acceptance", async () => {
    const host = await privateHost();
    expect(await host.service.status()).toEqual(installed);
    host.response.statusCode = 202;
    host.response.body = JSON.stringify(acknowledgement);
    expect(await host.service.start(selection)).toEqual({ protocolVersion: 2, ...acknowledgement });
    expect(host.calls).toEqual([
      { method: "GET", url: "/v1/update/status", body: "" },
      { method: "POST", url: "/v1/update", body: JSON.stringify(selection) },
    ]);
  });

  it.each(["invalid JSON", "wrong protocol", "non-200", "disconnect", "missing socket", "public directory", "public socket"])(
    "returns 503 for a configured status failure: %s", async failure => {
      const host = await privateHost();
      if (failure === "invalid JSON") host.response.body = "{";
      if (failure === "wrong protocol") host.response.body = JSON.stringify({ available: true });
      if (failure === "non-200") host.response.statusCode = 500;
      if (failure === "disconnect") host.response.disconnect = true;
      if (failure === "public directory") await fs.chmod(host.root, 0o755);
      if (failure === "public socket") await fs.chmod(host.endpoint, 0o666);
      const service = failure === "missing socket" ? new CloudxUpdateService(path.join(host.root, "missing.sock")) : host.service;
      await expect(service.status()).rejects.toMatchObject({ statusCode: 503 });
      expect(host.calls).toHaveLength(["missing socket", "public directory", "public socket"].includes(failure) ? 0 : 1);
    },
  );

  it.each(["invalid JSON", "wrong ID", "non-202", "disconnect"])("retains the ID after a real uncertain start: %s", async failure => {
    const host = await privateHost();
    host.response.statusCode = failure === "non-202" ? 409 : 202;
    host.response.body = failure === "invalid JSON" ? "{" : JSON.stringify({ ...acknowledgement, operationId: "other-update" });
    if (failure === "disconnect") host.response.disconnect = true;
    await expect(host.service.start(selection)).rejects.toMatchObject({
      statusCode: 503, operationId: selection.operationId, message: expect.stringContaining(selection.operationId),
    });
    expect(host.calls).toEqual([{ method: "POST", url: "/v1/update", body: JSON.stringify(selection) }]);
  });
});
