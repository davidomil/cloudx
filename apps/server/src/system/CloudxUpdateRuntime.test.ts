import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeBuild, runtimeBuild } from "./RuntimeBuild.js";
import { loadConfig } from "../config.js";
import { buildServer, type AppServices } from "../server.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { PathPolicy } from "../pathPolicy.js";
import { LifecycleRuntime } from "../lifecycle/LifecycleRuntime.js";

const olderCommit = "a".repeat(40);
const currentCommit = "b".repeat(40);
const builtAt = "2026-09-15T00:00:00.000Z";

describe("Runtime evidence stays independent of update selection", () => {
  let root: string;
  let directory: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cloudx-update-runtime-"));
    directory = path.join(root, "apps/server/dist");
    fs.mkdirSync(directory, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function recordBuild(commit: string, sourceDirty = false) {
    const artifact = `export const commit = ${JSON.stringify(commit)};`;
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const artifacts = { "index.js": digest(artifact) };
    fs.writeFileSync(path.join(directory, "index.js"), artifact);
    fs.writeFileSync(path.join(directory, "runtime-build.json"), JSON.stringify({
      version: 1, commit, builtAt, sourceDirty, nodeVersion: process.version,
      lockSha256: digest("lockfile"), artifactSha256: digest(JSON.stringify(artifacts)), artifacts,
    }));
  }

  function updates() {
    return { status: vi.fn(), start: vi.fn() };
  }

  function serverFixture() {
    const service = updates();
    const config = loadConfig({ CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent", CLOUDX_TRUSTED_ORIGINS: "http://localhost", CLOUDX_AUTOMATION_START_DISABLED: "true" });
    const services = {
      plugins: new PluginRegistry(), sessions: { listTabs: () => [], getActiveTabId: () => undefined, setLifecycleAdmission: vi.fn() },
      pathPolicy: new PathPolicy([root]), voice: {}, asr: {}, updates: service,
    } as unknown as AppServices;
    return { config, services, service };
  }

  it("preserves the actual already-registered runtime identity when newer artifacts are installed", async () => {
    recordBuild(olderCommit);
    const runtime = new RuntimeBuild(directory);
    const { config, services, service } = serverFixture();
    const app = await buildServer(config, services, undefined, () => runtime.identity);
    try {
      recordBuild(currentCommit);
      expect(new RuntimeBuild(directory).identity).toMatchObject({ verification: "verified", build: { commit: currentCommit } });
      const observed = await app.inject({ url: "/api/runtime" });
      expect(observed.statusCode).toBe(200);
      expect(observed.json()).toMatchObject({ verification: "verified", build: { commit: olderCommit }, pid: process.pid });
      expect(service.status).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("reports captured process evidence without invoking an updater or rediscovering a checkout", async () => {
    vi.stubEnv("CLOUDX_RELEASE_CONTROL_SOCKET", undefined);
    const { config, services, service } = serverFixture();
    const app = await buildServer(config, services, undefined, () => runtimeBuild.identity);
    try {
      const read = vi.spyOn(fs, "readFileSync");
      const observed = await app.inject({ url: "/api/runtime" });
      expect(observed.json()).toEqual(runtimeBuild.identity);
      expect(observed.headers["cache-control"]).toBe("no-store");
      expect(service.status).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("reports the original lifecycle identity and current admission without checkout evidence", async () => {
    recordBuild(currentCommit);
    const { config, services, service } = serverFixture();
    const lifecycle = { generation: "lifecycle-1", manifestDigest: "c".repeat(64) };
    const web = { generation: "web-1", manifestDigest: "d".repeat(64) };
    const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ lifecycle, web }), settle: async () => {} });
    const original = runtime.identity();
    const app = await buildServer(config, services, runtime);
    const headers = { "x-cloudx-web-generation": web.generation, "x-cloudx-web-manifest": web.manifestDigest };
    try {
      expect((await app.inject({ url: "/api/runtime", headers })).statusCode).toBe(503);
      await runtime.openAdmission();
      const first = await app.inject({ url: "/api/runtime", headers });
      expect(first.statusCode).toBe(200);
      expect(first.headers["cache-control"]).toBe("no-store");
      expect(first.json()).toEqual({ ...original, admission: "active" });
      expect(first.json()).not.toHaveProperty("build");
      expect(first.json()).not.toHaveProperty("verification");
      recordBuild(olderCommit);
      expect((await app.inject({ url: "/api/runtime", headers })).json()).toEqual(runtime.identity());
      expect((await app.inject({ url: "/api/runtime" })).statusCode).toBe(503);
      await expect(runtime.fence()).rejects.toThrow("Lifecycle writer settlement authority is unavailable.");
      expect((await app.inject({ url: "/api/runtime", headers })).statusCode).toBe(503);
      expect((await app.inject({ url: "/internal/lifecycle" })).json()).toEqual({ ...original, admission: "draining" });
      expect(service.status).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("refuses missing metadata composition instead of discovering legacy build evidence", async () => {
    const { config, services, service } = serverFixture();
    const app = await buildServer(config, services);
    try {
      const observed = await app.inject({ url: "/api/runtime" });
      expect(observed.statusCode).toBe(503);
      expect(observed.headers["cache-control"]).toBe("no-store");
      expect(observed.json()).toMatchObject({ message: "Runtime metadata is not configured." });
      expect(service.status).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("propagates a metadata reader failure without retry or legacy discovery", async () => {
    const { config, services, service } = serverFixture();
    const failure = Object.assign(new Error("Original runtime metadata is unavailable."), { statusCode: 503 });
    const readRuntimeMetadata = vi.fn(() => { throw failure; });
    const app = await buildServer(config, services, undefined, readRuntimeMetadata);
    try {
      expect(readRuntimeMetadata).not.toHaveBeenCalled();
      const observed = await app.inject({ url: "/api/runtime" });
      expect(observed.statusCode).toBe(503);
      expect(observed.headers["cache-control"]).toBe("no-store");
      expect(observed.json()).toMatchObject({ message: failure.message });
      expect(readRuntimeMetadata).toHaveBeenCalledTimes(1);
      expect(service.status).not.toHaveBeenCalled();
      expect(service.start).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each(["missing", "invalid", "changed artifacts"])("keeps %s startup evidence unverified after on-disk repair", evidence => {
    recordBuild(currentCommit);
    if (evidence === "missing") fs.unlinkSync(path.join(directory, "runtime-build.json"));
    if (evidence === "invalid") fs.writeFileSync(path.join(directory, "runtime-build.json"), "{}");
    if (evidence === "changed artifacts") fs.writeFileSync(path.join(directory, "index.js"), "replacement build");
    const runtime = new RuntimeBuild(directory);
    expect(runtime.identity).toMatchObject({ verification: "unverified", reason: expect.any(String) });
    const before = runtime.identity;
    recordBuild(currentCommit);
    expect(new RuntimeBuild(directory).identity.verification).toBe("verified");
    expect(runtime.identity).toBe(before);
  });

  it.each([false, true])("retains the original verified build and source-dirty status: %s", sourceDirty => {
    recordBuild(currentCommit, sourceDirty);
    expect(new RuntimeBuild(directory).identity).toMatchObject({ verification: "verified", build: { commit: currentCommit, builtAt, sourceDirty } });
  });
});
