import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

it("starts the standalone candidate with no lifecycle process or user profile", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-web-entry-"));
  const web = path.join(root, "web");
  await fs.mkdir(web);
  await fs.writeFile(
    path.join(web, "index.html"),
    "<h1>passive candidate</h1>",
  );
  const socketPath = path.join(root, "web.sock");
  const child = fork(new URL("../web-generation.ts", import.meta.url), [], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      ...process.env,
      HOME: root,
      CLOUDX_RELEASE_ROOT: root,
      CLOUDX_RELEASE_GENERATION: "1",
      CLOUDX_RELEASE_MANIFEST_DIGEST: `sha256:${"b".repeat(64)}`,
      CLOUDX_WEB_SOCKET: socketPath,
      CLOUDX_LIFECYCLE_SOCKET: path.join(root, "absent-owner.sock"),
      CLOUDX_WEB_DIST_DIR: web,
      CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example",
    },
  });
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
      generation: "1",
      manifestDigest: "b".repeat(64),
      pid: child.pid,
    });
    expect((await request(socketPath, "/api/ready")).status).toBe(503);
    expect((await request(socketPath, "/api/tabs")).status).toBe(503);
    expect(
      (await request(socketPath, "/internal/lifecycle/fence")).status,
    ).toBe(404);
    expect((await fs.readdir(root)).sort()).toEqual(["web", "web.sock"]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 2000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}, 15_000);

function request(
  socketPath: string,
  target: string,
): Promise<{ status: number; body: unknown }> {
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
        response.on("end", () =>
          resolve({
            status: response.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }),
        );
      },
    );
    request.on("error", reject);
  });
}
