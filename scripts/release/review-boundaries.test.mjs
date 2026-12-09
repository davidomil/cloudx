import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";
import { withStartupChild } from "./fixtures/host-startup-process.mjs";
import { approveRelease } from "./pack.mjs";
import { manifestDigest } from "./manifest.mjs";

const cleanups = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function directory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-review-boundary-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function manifest() {
  return {
    schema: 1,
    release: "review-fixture",
    platform: `linux-${process.arch}`,
    components: [
      {
        id: "web",
        version: "1.0.0",
        digest: `sha256:${"a".repeat(64)}`,
        size: 1024,
        installedBytes: 3,
        inodes: 3,
        source: {
          url: "https://release.example/web.tgz",
          provenance: "Isolated boundary fixture",
        },
        dependencies: [],
        files: [
          {
            path: "runtime",
            digest: `sha256:${"b".repeat(64)}`,
            size: 3,
            mode: 0o555,
          },
        ],
      },
    ],
    entrypoints: { web: { componentId: "web", path: "runtime" } },
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 4096,
      headroomInodes: 1,
    },
    checks: [],
  };
}

it("resolves one immutable channel target for concurrent requests with the same operation ID", async () => {
  await withStartupChild("protocol", async ({ request, command }) => {
    await command("hold-channel");
    const preparation = {
      operationId: "one-request",
      selection: { channel: "stable" },
      expectedGeneration: 0,
    };
    const first = request("POST", "/v1/prepare", preparation);
    const second = request("POST", "/v1/prepare", preparation);
    const responses = Promise.all([first, second]);
    try {
      await command("wait-concurrent");
    } finally {
      await command("release-channel");
    }
    expect(await responses).toEqual([
      {
        statusCode: 202,
        body: { operationId: "one-request", stage: "preparing" },
      },
      {
        statusCode: 202,
        body: { operationId: "one-request", stage: "preparing" },
      },
    ]);
    const { traces } = await command("finish");
    expect(traces.resolve).toEqual([{ channel: "stable" }]);
    expect(traces.prepare).toHaveLength(1);
  });
});

it("rejects a traversable control socket parent before binding a listening endpoint", async () => {
  const root = await directory();
  const shared = path.join(root, "traversable");
  await fs.mkdir(shared, { mode: 0o755 });
  await fs.chmod(shared, 0o755);
  const host = new ReleaseHost({
    root: path.join(root, "store"),
    socketPath: path.join(shared, "host.sock"),
    journal: {},
    owner: {},
    catalog: {},
  });
  cleanups.push(() => host.close());
  await expect(host.listen()).rejects.toThrow(/private|0700|permission/i);
  expect((await fs.stat(shared)).mode & 0o777).toBe(0o755);
  await expect(fs.lstat(host.socketPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("rejects a permissive control endpoint before sending any installation request", async () => {
  const root = await directory();
  const socketPath = path.join(root, "spoof.sock");
  let received = 0;
  const server = http.createServer((_request, response) => {
    received++;
    response.end("{}");
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  cleanups.push(
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  await fs.chmod(socketPath, 0o666);
  await expect(
    requestReleaseHost(socketPath, "POST", "/v1/collect", {}),
  ).rejects.toThrow(/private|mode|owned|permission/i);
  expect(received).toBe(0);
});

it("does not publish a partial approval under its immutable digest filename", async () => {
  const root = await directory();
  const release = manifest(),
    keys = generateKeyPairSync("ed25519");
  const final = path.join(root, `${manifestDigest(release).slice(7)}.json`);
  const open = fs.open.bind(fs);
  let injected = false;
  const spy = vi
    .spyOn(fs, "open")
    .mockImplementation(async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (
        path.dirname(String(file)) === root &&
        typeof flags === "number" &&
        flags & constants.O_WRONLY &&
        !injected
      ) {
        const writeFile = handle.writeFile.bind(handle);
        handle.writeFile = async (data) => {
          injected = true;
          await writeFile(String(data).slice(0, 32));
          throw Object.assign(new Error("Injected partial approval write."), {
            code: "ENOSPC",
          });
        };
      }
      return handle;
    });
  await expect(
    approveRelease({
      manifest: release,
      keyId: "fixture",
      privateKey: keys.privateKey,
      outputDirectory: root,
    }),
  ).rejects.toThrow("Injected partial approval write");
  spy.mockRestore();
  await expect(fs.lstat(final)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    approveRelease({
      manifest: release,
      keyId: "fixture",
      privateKey: keys.privateKey,
      outputDirectory: root,
    }),
  ).resolves.toMatchObject({ digest: manifestDigest(release) });
});
