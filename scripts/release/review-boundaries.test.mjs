import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";
import { withStartupChild } from "./fixtures/host-startup-process.mjs";
import { approveRelease, packComponent } from "./pack.mjs";
import {
  canonicalJson,
  manifestDigest,
  runtimeCompatibilityPath,
} from "./manifest.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";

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

async function manifest(root) {
  const directory = path.join(root, "source");
  const sources = {
    "package.json": '{"type":"module"}',
    "node_modules/@cloudx/shared/package.json": JSON.stringify({
      name: "@cloudx/shared",
      version: "1.0.0",
      type: "module",
      main: "dist/index.js",
    }),
    "node_modules/@cloudx/shared/dist/index.js":
      'export {terminalOutputProtocol} from "./terminalOutput.js";',
    "node_modules/@cloudx/shared/dist/terminalOutput.js":
      "export const terminalOutputProtocol = 2;",
    "apps/server/dist/lifecycle/RuntimeIdentity.js":
      'import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding) { return Object.freeze({terminalOutputProtocol,component,generation:binding.generation}); }',
    "apps/server/dist/lifecycle/WebGeneration.js":
      'import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value) { if (value.terminalOutputProtocol !== terminalOutputProtocol) throw new Error("incompatible"); return value; } export async function buildWebGeneration(options) { const identity=runtimeIdentity("web",options); readLifecycleIdentity(options); return identity; }',
    "apps/server/dist/lifecycle/LifecycleRuntime.js":
      'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime { constructor(options) { this.processIdentity=runtimeIdentity("lifecycle",options); } identity() { return {...this.processIdentity,admission:"passive"}; } }',
    "apps/server/dist/web-generation.js":
      'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(allocation) { return await buildWebGeneration(allocation); }',
    "apps/server/dist/lifecycle-generation.js":
      'import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js"; export async function startReleaseRole(allocation) { const runtime=new LifecycleRuntime(allocation); return {identity:()=>runtime.identity()}; }',
  };
  for (const [file, source] of Object.entries(sources)) {
    await fs.mkdir(path.dirname(path.join(directory, file)), {
      recursive: true,
    });
    await fs.writeFile(path.join(directory, file), source);
  }
  const producer = new RuntimeCompatibilityProducer({ directory });
  const entrypoints = {};
  for (const role of ["web", "lifecycle"]) {
    const entrypoint = `apps/server/dist/${role}-generation.js`;
    await fs.chmod(path.join(directory, entrypoint), 0o755);
    const metadata = await producer.generate({ role, entrypoint });
    const runtimeMetadata = runtimeCompatibilityPath(role);
    await fs.mkdir(path.dirname(path.join(directory, runtimeMetadata)), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(directory, runtimeMetadata),
      canonicalJson(metadata) + "\n",
    );
    entrypoints[role] = {
      componentId: "web",
      path: entrypoint,
      runtimeMetadata,
    };
  }
  const component = await packComponent({
    id: "web",
    version: "1.0.0",
    directory,
    outputDirectory: root,
    sourceBaseUrl: "https://release.example/",
    provenance: "Isolated boundary fixture build",
  });
  return {
    schema: 3,
    release: "review-fixture",
    platform: `linux-${process.arch}`,
    components: [component],
    entrypoints,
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
  const release = await manifest(root),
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
        /^\.approval-.*\.tmp$/.test(path.basename(String(file))) &&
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
      artifactDirectory: root,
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
      artifactDirectory: root,
      keyId: "fixture",
      privateKey: keys.privateKey,
      outputDirectory: root,
    }),
  ).resolves.toMatchObject({ digest: manifestDigest(release) });
});
