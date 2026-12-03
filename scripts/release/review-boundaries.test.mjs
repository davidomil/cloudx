import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";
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
  const root = await directory();
  let releaseResolution, releasePreparation;
  const resolution = new Promise((resolve) => {
    releaseResolution = resolve;
  });
  const preparation = new Promise((resolve) => {
    releasePreparation = resolve;
  });
  const state = { operations: {}, active: null };
  const journal = { read: async () => structuredClone(state) };
  let resolutions = 0;
  const catalog = {
    resolve: vi.fn(async () => {
      const digest = `sha256:${(++resolutions === 1 ? "a" : "b").repeat(64)}`;
      await resolution;
      return { approvedDigest: digest, manifest: { release: digest } };
    }),
  };
  const owner = {
    prepare: vi.fn(async (input) => {
      state.operations[input.operationId] = {
        stage: "preparing",
        expectedGeneration: input.expectedGeneration,
        requestSelection: input.requestSelection,
        manifestDigest: input.approvedDigest,
        manifest: input.manifest,
      };
      input.onAdmitted();
      await preparation;
      state.operations[input.operationId].stage = "ready";
    }),
  };
  const host = new ReleaseHost({
    root: path.join(root, "store"),
    socketPath: path.join(root, "host.sock"),
    journal,
    owner,
    catalog,
  });
  await host.listen();
  cleanups.push(() => host.close());
  const request = {
    operationId: "one-request",
    selection: { channel: "stable" },
    expectedGeneration: 0,
  };
  const first = requestReleaseHost(
    host.socketPath,
    "POST",
    "/v1/prepare",
    request,
  );
  await vi.waitFor(() => expect(catalog.resolve).toHaveBeenCalledTimes(1));
  const duplicateEntered = new Promise((resolve) =>
    host.server.once("request", resolve),
  );
  const second = requestReleaseHost(
    host.socketPath,
    "POST",
    "/v1/prepare",
    request,
  );
  let responses;
  try {
    await duplicateEntered;
    await Promise.resolve();
  } finally {
    releaseResolution();
    try {
      responses = await Promise.all([first, second]);
    } finally {
      releasePreparation();
    }
  }
  expect(catalog.resolve).toHaveBeenCalledTimes(1);
  expect(responses.map((response) => response.statusCode)).toEqual([202, 202]);
  expect(owner.prepare).toHaveBeenCalledTimes(1);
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
