import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { webRoleAllocation } from "../fixtures/WebRoleAllocation.js";

it("starts the allocated web role with no lifecycle process or user profile", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-web-entry-"));
  await exerciseAllocatedWebRole(root, "SIGTERM");
}, 15_000);

it("removes the web-role fixture after abnormal child shutdown", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-web-entry-"));
  try {
    await expect(exerciseAllocatedWebRole(root, "SIGKILL")).rejects.toThrow(
      "SIGKILL",
    );
    await expect(fs.lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 15_000);

async function exerciseAllocatedWebRole(
  root: string,
  shutdownSignal: "SIGTERM" | "SIGKILL",
) {
  try {
    const web = path.join(root, "web");
    await fs.mkdir(web);
    await fs.writeFile(
      path.join(web, "index.html"),
      "<h1>passive candidate</h1>",
    );
    const socketPath = path.join(root, "web.sock");
    const allocation = webRoleAllocation({
      installationRoot: root,
      endpoint: socketPath,
      lifecycleEndpoint: path.join(root, "absent-owner.sock"),
      assetsDirectory: web,
    });
    const entry = new URL("../web-generation.ts", import.meta.url).href;
    const child = spawn(
      process.execPath,
      [
        "--max-old-space-size=256",
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { startReleaseRole } from ${JSON.stringify(entry)}; await startReleaseRole(${JSON.stringify(allocation)});`,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          HOME: root,
          CLOUDX_RELEASE_ROOT: root,
          CLOUDX_RELEASE_GENERATION: String(allocation.generation),
          CLOUDX_RELEASE_MANIFEST_DIGEST: allocation.manifestDigest,
          CLOUDX_WEB_SOCKET: socketPath,
          CLOUDX_LIFECYCLE_SOCKET: allocation.lifecycleEndpoint,
          CLOUDX_WEB_DIST_DIR: web,
          CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example",
        },
      },
    );
    let errors = "";
    child.stderr!.on("data", (data) => {
      errors = (errors + data).slice(-4096);
    });
    try {
      await vi.waitFor(
        async () => {
          if (child.exitCode !== null) throw new Error(errors);
          expect((await fs.lstat(socketPath)).isSocket()).toBe(true);
        },
        { timeout: 10_000 },
      );
      expect((await fs.lstat(socketPath)).mode & 0o777).toBe(0o600);
      expect((await request(socketPath, "/api/runtime")).body).toMatchObject({
        protocolVersion: 1,
        component: "web",
        generation: String(allocation.generation),
        manifestDigest: allocation.manifestDigest.slice(7),
        pid: child.pid,
      });
      expect((await request(socketPath, "/api/ready")).status).toBe(503);
      expect((await request(socketPath, "/api/tabs")).status).toBe(503);
      expect(
        (await request(socketPath, "/internal/lifecycle/fence")).status,
      ).toBe(404);
      expect(await request(socketPath, "/?panel=settings")).toMatchObject({
        status: 200,
        body: "<h1>passive candidate</h1>",
        contentType: expect.stringMatching(/^text\/html/),
      });
      expect(await request(socketPath, "/assets/missing.js")).toMatchObject({
        status: 404,
        body: { error: "Not found" },
        contentType: expect.stringMatching(/^application\/json/),
      });
      expect((await fs.readdir(root)).sort()).toEqual(["web", "web.sock"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill(shutdownSignal);
        const timeout = setTimeout(() => child.kill("SIGKILL"), 2000);
        try {
          expect(await exited).toEqual([0, null]);
        } finally {
          clearTimeout(timeout);
        }
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function request(
  socketPath: string,
  target: string,
): Promise<{ status: number; body: unknown; contentType: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        socketPath,
        path: target,
        headers: { host: "cloudx.example" },
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const body = Buffer.concat(chunks).toString();
          const contentType = response.headers["content-type"] ?? "";
          resolve({
            status: response.statusCode!,
            body: contentType.startsWith("application/json")
              ? JSON.parse(body)
              : body,
            contentType,
          });
        });
      },
    );
    request.on("error", reject);
  });
}
