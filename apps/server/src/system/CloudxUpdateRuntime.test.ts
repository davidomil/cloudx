import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCloudxUpdateRoutes } from "./CloudxUpdateRoutes.js";
import { RuntimeBuild, runtimeBuild } from "./RuntimeBuild.js";
import { loadConfig } from "../config.js";
import { buildServer, type AppServices } from "../server.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { PathPolicy } from "../pathPolicy.js";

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

  it("preserves the actual already-registered runtime identity when newer artifacts are installed", async () => {
    recordBuild(olderCommit);
    const runtime = new RuntimeBuild(directory);
    const app = Fastify();
    const service = updates();
    app.get("/api/runtime", () => runtime.identity);
    registerCloudxUpdateRoutes(app, service, ["http://localhost"]);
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
    const service = updates();
    const config = loadConfig({ CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root,
      CLOUDX_LOG_LEVEL: "silent", CLOUDX_TRUSTED_ORIGINS: "http://localhost", CLOUDX_AUTOMATION_START_DISABLED: "true" });
    const services = {
      plugins: new PluginRegistry(), sessions: { listTabs: () => [], getActiveTabId: () => undefined },
      pathPolicy: new PathPolicy([root]), voice: {}, asr: {}, updates: service,
    } as unknown as AppServices;
    const app = await buildServer(config, services);
    try {
      const observed = await app.inject({ url: "/api/runtime" });
      expect(observed.json()).toEqual(runtimeBuild.identity);
      expect(observed.headers["cache-control"]).toBe("no-store");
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
