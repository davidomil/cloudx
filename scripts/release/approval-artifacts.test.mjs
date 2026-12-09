import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { Header } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import { verifyReleaseArtifacts } from "./approval-artifacts.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { canonicalJson, runtimeCompatibilityPath } from "./manifest.mjs";
import { packComponent, approveRelease } from "./pack.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";

const roots = [];
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true });
  }
});

async function fixture({
  roles = [],
  changeMetadata,
  metadataBytes = (metadata) => canonicalJson(metadata) + "\n",
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-approval-fixture-"));
  roots.push(root);
  const artifactDirectory = path.join(root, "artifacts");
  await fs.mkdir(artifactDirectory);
  const components = [],
    entrypoints = {},
    directories = {};
  const write = async (directory, file, bytes, mode = 0o644) => {
    await fs.mkdir(path.dirname(path.join(directory, file)), {
      recursive: true,
    });
    await fs.writeFile(path.join(directory, file), bytes, { mode });
  };
  const pack = async (id) => {
    const component = await packComponent({
      id,
      version: "notNative-1",
      directory: directories[id],
      outputDirectory: artifactDirectory,
      sourceBaseUrl: "https://never-contact.invalid/releases/",
      provenance: "notNative: source-shape fixture, not runtime qualification",
      dependencies: id === "helper" ? [] : ["helper"],
    });
    components.push(component);
    return component;
  };
  directories.helper = path.join(root, "helper");
  await write(directories.helper, "data.json", "{}");
  await pack("helper");
  for (const role of roles) {
    const directory = (directories[role] = path.join(root, role));
    const entrypoint = `apps/server/dist/${role}-generation.js`;
    const sources = {
      "package.json": '{"type":"module"}',
      "node_modules/@cloudx/shared/package.json":
        '{"name":"@cloudx/shared","type":"module","main":"dist/index.js"}',
      "node_modules/@cloudx/shared/dist/index.js":
        'export {terminalOutputProtocol} from "./terminalOutput.js";',
      "node_modules/@cloudx/shared/dist/terminalOutput.js":
        "export const terminalOutputProtocol=2;",
      "apps/server/dist/lifecycle/RuntimeIdentity.js":
        'import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding) {return Object.freeze({terminalOutputProtocol,component});}',
      "apps/server/dist/lifecycle/WebGeneration.js":
        'import {terminalOutputProtocol} from "@cloudx/shared"; import {runtimeIdentity} from "./RuntimeIdentity.js"; function readLifecycleIdentity(value) {if(value.terminalOutputProtocol !== terminalOutputProtocol) throw new Error("incompatible"); return value;} export function buildWebGeneration(options) {const identity=runtimeIdentity("web",options); readLifecycleIdentity(options); return identity;}',
      "apps/server/dist/lifecycle/LifecycleRuntime.js":
        'import {runtimeIdentity} from "./RuntimeIdentity.js"; export class LifecycleRuntime {constructor(options) {this.processIdentity=runtimeIdentity("lifecycle",options);} identity() {return {...this.processIdentity,admission:"passive"};}}',
      [entrypoint]:
        (role === "web"
          ? 'import {buildWebGeneration} from "./lifecycle/WebGeneration.js"; export async function startReleaseRole(options) {return await buildWebGeneration(options);}'
          : 'import {LifecycleRuntime} from "./lifecycle/LifecycleRuntime.js"; export async function startReleaseRole(options) {const runtime=new LifecycleRuntime(options); return {identity:()=>runtime.identity()};}') +
        ' throw new Error("notNative: approval must never execute a role");',
    };
    for (const [file, bytes] of Object.entries(sources))
      await write(directory, file, bytes, file === entrypoint ? 0o755 : 0o644);
    const metadata = await new RuntimeCompatibilityProducer({
      directory,
    }).generate({ role, entrypoint });
    await changeMetadata?.({ role, metadata, directory, write });
    await write(
      directory,
      runtimeCompatibilityPath(role),
      metadataBytes(metadata),
    );
    const component = await pack(role);
    entrypoints[role] = {
      componentId: component.id,
      path: entrypoint,
      runtimeMetadata: runtimeCompatibilityPath(role),
    };
  }
  const manifest = {
    schema: 2,
    release: "notNative-approval",
    platform: `linux-${process.arch}`,
    components,
    entrypoints,
    contracts: { lifecycle: 1, broker: 1, state: "notNative" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 1024,
      fixtureInodes: 2,
      headroomBytes: 4096,
      headroomInodes: 4,
    },
    checks: [],
  };
  const archive = (component = components[0]) =>
    path.join(artifactDirectory, component.digest.slice(7) + ".tgz");
  return { root, artifactDirectory, manifest, archive, directories };
}

function observeVerificationRoot() {
  const mkdtemp = fs.mkdtemp.bind(fs);
  const owned = new Set();
  vi.spyOn(fs, "mkdtemp").mockImplementation(async (...args) => {
    const directory = await mkdtemp(...args);
    if (![...owned].some((root) => directory.startsWith(root + path.sep)))
      owned.add(directory);
    return directory;
  });
  return owned;
}

async function expectRemoved(owned) {
  expect(owned.size).toBe(1);
  for (const directory of owned)
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
}

it("verifies a real non-runtime archive locally without mutating the manifest or artifacts", async () => {
  const state = await fixture();
  const before = structuredClone(state.manifest);
  const bytes = await fs.readFile(state.archive());
  const owned = observeVerificationRoot();
  const fetch = vi.fn(() => {
    throw new Error("network prohibited");
  });
  vi.stubGlobal("fetch", fetch);
  const install = vi.spyOn(ArtifactStore.prototype, "install");
  await expect(verifyReleaseArtifacts(state)).resolves.toBeUndefined();
  expect(state.manifest).toEqual(before);
  expect(await fs.readFile(state.archive())).toEqual(bytes);
  expect(install).toHaveBeenCalledWith(
    {
      ...before.components[0],
      source: {
        ...before.components[0].source,
        url: pathToFileURL(state.archive()).href,
      },
    },
    { attempt: expect.any(String) },
  );
  expect(fetch).not.toHaveBeenCalled();
  await expectRemoved(owned);
});

it.each([["lifecycle"], ["web", "lifecycle"]])(
  "recomputes genuine code-derived notNative metadata for roles %j without executing them",
  async (...roles) => {
    const state = await fixture({ roles });
    const owned = observeVerificationRoot();
    const reader = vi.spyOn(ArtifactStore.prototype, "readRuntimeMetadata");
    const producer = vi.spyOn(RuntimeCompatibilityProducer.prototype, "verify");
    const admit = vi.spyOn(ArtifactStore.prototype, "admit");
    const install = vi.spyOn(ArtifactStore.prototype, "install");
    await expect(verifyReleaseArtifacts(state)).resolves.toBeUndefined();
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(
        state.manifest.components.map((component) =>
          expect.objectContaining({
            digest: component.digest,
            size: component.size,
            files: component.files,
          }),
        ),
      ),
      state.manifest.budgets,
    );
    expect(admit.mock.invocationCallOrder[0]).toBeLessThan(
      install.mock.invocationCallOrder[0],
    );
    expect(install).toHaveBeenCalledTimes(state.manifest.components.length);
    for (const role of roles) {
      expect(reader).toHaveBeenCalledWith(state.manifest, role);
      expect(producer).toHaveBeenCalledWith({
        role,
        entrypoint: state.manifest.entrypoints[role].path,
      });
    }
    expect(producer).toHaveBeenCalledTimes(roles.length);
    await expectRemoved(owned);
  },
);

it.each([
  { role: "web", fault: "disconnected" },
  { role: "lifecycle", fault: "disconnected" },
  { role: "lifecycle", fault: "spread" },
  { role: "web", fault: "app rebinding" },
])(
  "refuses to sign consistent archive hashes with $role advertised identity replacement through $fault",
  async ({ role, fault }) => {
    const state = await fixture({
      roles: role === "web" ? ["web", "lifecycle"] : ["lifecycle"],
      changeMetadata: async ({ role: current, metadata, directory, write }) => {
        if (current !== role) return;
        const relative =
          role === "web"
            ? "apps/server/dist/lifecycle/WebGeneration.js"
            : "apps/server/dist/lifecycle-generation.js";
        const source = await fs.readFile(
          path.join(directory, relative),
          "utf8",
        );
        const modified =
          fault === "app rebinding"
            ? source.replace(
                "readLifecycleIdentity(options); return identity;",
                'let app={};Object.defineProperty(app,"releaseIdentity",{value:identity});readLifecycleIdentity(options);app={...app,releaseIdentity:{terminalOutputProtocol:1}};return app;',
              )
            : fault === "spread"
              ? source.replace(
                  "identity:()=>runtime.identity()",
                  "identity:()=>runtime.identity(),...{identity:()=>({terminalOutputProtocol:1})}",
                )
              : role === "web"
                ? source.replace(
                    "return identity;",
                    "return {terminalOutputProtocol:1};",
                  )
                : source.replace(
                    "identity:()=>runtime.identity()",
                    "identity:()=>({terminalOutputProtocol:1})",
                  );
        expect(modified).not.toBe(source);
        await write(
          directory,
          relative,
          modified,
          role === "lifecycle" ? 0o755 : 0o644,
        );
        metadata.implementation.find(
          (reference) => reference.path === relative,
        ).digest = digest(modified);
      },
    });
    await expect(
      approveRelease({
        manifest: state.manifest,
        artifactDirectory: state.artifactDirectory,
        keyId: "fixture",
        privateKey: generateKeyPairSync("ed25519").privateKey,
        outputDirectory: state.artifactDirectory,
      }),
    ).rejects.toThrow(/identity|result|producer/);
    expect(
      (await fs.readdir(state.artifactDirectory)).some((file) =>
        file.endsWith(".json"),
      ),
    ).toBe(false);
  },
);

it.each([
  "schema",
  "missing metadata",
  "unknown dependency",
  "negative budget",
])(
  "validates manifest %s before any temporary or archive IO",
  async (fault) => {
    const state = await fixture({ roles: ["lifecycle"] });
    if (fault === "schema") state.manifest.schema = 1;
    if (fault === "missing metadata")
      delete state.manifest.entrypoints.lifecycle.runtimeMetadata;
    if (fault === "unknown dependency")
      state.manifest.components[1].dependencies = ["absent"];
    if (fault === "negative budget") state.manifest.budgets.fixtureBytes = -1;
    const mkdtemp = vi.spyOn(fs, "mkdtemp");
    const lstat = vi.spyOn(fs, "lstat");
    await expect(verifyReleaseArtifacts(state)).rejects.toThrow();
    expect(mkdtemp).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  },
);

it.each(["relative", "noncanonical", "symlink", "file", "absent"])(
  "refuses a %s artifact directory",
  async (fault) => {
    const state = await fixture();
    if (fault === "relative")
      state.artifactDirectory = path.relative(
        process.cwd(),
        state.artifactDirectory,
      );
    if (fault === "noncanonical") state.artifactDirectory += "/../artifacts";
    if (fault === "symlink") {
      await fs.symlink(state.artifactDirectory, path.join(state.root, "alias"));
      state.artifactDirectory = path.join(state.root, "alias");
    }
    if (fault === "file") state.artifactDirectory = state.archive();
    if (fault === "absent")
      state.artifactDirectory = path.join(state.root, "absent");
    await expect(verifyReleaseArtifacts(state)).rejects.toThrow();
  },
);

it.each([
  "absent",
  "wrong filename",
  "symlink",
  "hardlink",
  "directory",
  "tampered",
  "truncated",
  "oversized",
  "declared hash",
  "declared size",
])(
  "refuses an archive with %s and never fetches its remote source",
  async (fault) => {
    const state = await fixture();
    const archive = state.archive();
    const owned = observeVerificationRoot();
    const fetch = vi.fn(() => {
      throw new Error("network prohibited");
    });
    vi.stubGlobal("fetch", fetch);
    if (fault === "absent") await fs.unlink(archive);
    if (["wrong filename", "symlink", "hardlink"].includes(fault)) {
      const other = path.join(state.artifactDirectory, "other.tgz");
      await fs.rename(archive, other);
      if (fault === "symlink") await fs.symlink(other, archive);
      if (fault === "hardlink") await fs.link(other, archive);
    }
    if (fault === "directory") {
      await fs.unlink(archive);
      await fs.mkdir(archive);
    }
    if (["tampered", "truncated", "oversized"].includes(fault)) {
      const bytes = await fs.readFile(archive);
      if (fault === "tampered") bytes[0] ^= 1;
      await fs.writeFile(
        archive,
        fault === "truncated"
          ? bytes.subarray(1)
          : fault === "oversized"
            ? Buffer.concat([bytes, Buffer.from([0])])
            : bytes,
      );
    }
    if (fault === "declared hash") {
      state.manifest.components[0].digest = "sha256:" + "a".repeat(64);
      await fs.rename(archive, state.archive());
    }
    if (fault === "declared size") state.manifest.components[0].size++;
    await expect(verifyReleaseArtifacts(state)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expectRemoved(owned);
  },
);

it.each([
  "SymbolicLink",
  "Link",
  "FIFO",
  "CharacterDevice",
  "BlockDevice",
  "missing",
  "wrong file hash",
])(
  "rejects %s inside an archive even with its exact outer identity",
  async (fault) => {
    const state = await fixture();
    const component = state.manifest.components[0];
    let bytes = Buffer.alloc(1024);
    if (fault !== "missing") {
      const body =
        fault === "wrong file hash" ? Buffer.from("[]") : Buffer.alloc(0);
      const header = new Header({
        path: "data.json",
        type: fault === "wrong file hash" ? "File" : fault,
        mode: 0o444,
        size: body.length,
        linkpath: "data.json",
      });
      header.encode();
      bytes = Buffer.concat([
        header.block,
        body,
        Buffer.alloc((512 - (body.length % 512)) % 512),
        bytes,
      ]);
    }
    const archive = gzipSync(bytes);
    component.digest = digest(archive);
    component.size = archive.length;
    await fs.writeFile(state.archive(), archive);
    const owned = observeVerificationRoot();
    await expect(verifyReleaseArtifacts(state)).rejects.toThrow(
      /archive|entry|missing|digest/,
    );
    await expectRemoved(owned);
  },
);

it.each([
  "role",
  "entrypoint",
  "protocol",
  "implementation",
  "code-derived value",
  "disconnected binding",
])("refuses notNative runtime metadata with wrong %s", async (fault) => {
  const state = await fixture({
    roles: ["lifecycle"],
    changeMetadata: async ({ metadata, directory, write }) => {
      if (fault === "role") metadata.role = "web";
      if (fault === "entrypoint") metadata.entrypoint = "wrong.js";
      if (fault === "protocol") metadata.terminalOutputProtocol = 99;
      if (fault === "implementation")
        metadata.implementation[0].digest = "sha256:" + "b".repeat(64);
      if (["code-derived value", "disconnected binding"].includes(fault)) {
        const file =
          fault === "code-derived value"
            ? "node_modules/@cloudx/shared/dist/terminalOutput.js"
            : "apps/server/dist/lifecycle/RuntimeIdentity.js";
        const bytes =
          fault === "code-derived value"
            ? "export const terminalOutputProtocol=3;"
            : 'import {terminalOutputProtocol} from "@cloudx/shared"; export function runtimeIdentity(component,binding) {return Object.freeze({terminalOutputProtocol:2,component});}';
        await write(directory, file, bytes);
        metadata.implementation.find((entry) => entry.path === file).digest =
          digest(bytes);
      }
    },
  });
  const owned = observeVerificationRoot();
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow(
    /metadata|implementation|compatibility|identity|producer/,
  );
  await expectRemoved(owned);
});

it("verifies missing dependency archives even when the selected runtime component is valid", async () => {
  const state = await fixture({ roles: ["lifecycle"] });
  await fs.unlink(state.archive(state.manifest.components[0]));
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow();
});

it("refuses metadata bytes that are not the canonical code-derived producer output", async () => {
  const state = await fixture({
    roles: ["lifecycle"],
    metadataBytes: (metadata) => JSON.stringify(metadata, null, 2),
  });
  const reader = vi.spyOn(ArtifactStore.prototype, "readRuntimeMetadata");
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow(
    /metadata.*match/,
  );
  expect(reader).toHaveResolved();
});

it("rejects an archive replaced after installation even when its bytes remain identical", async () => {
  const state = await fixture();
  const owned = observeVerificationRoot();
  const install = ArtifactStore.prototype.install;
  vi.spyOn(ArtifactStore.prototype, "install").mockImplementation(
    async function (...args) {
      const directory = await install.apply(this, args);
      const archive = state.archive();
      const bytes = await fs.readFile(archive);
      await fs.rename(
        archive,
        path.join(state.artifactDirectory, "retired.tgz"),
      );
      await fs.writeFile(archive, bytes);
      return directory;
    },
  );
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow(
    /identity changed/,
  );
  await expectRemoved(owned);
});

it("cleans its private tree if Store initialization fails", async () => {
  const state = await fixture();
  const owned = observeVerificationRoot();
  const failure = new Error("initialization failed");
  vi.spyOn(ArtifactStore.prototype, "initialize").mockRejectedValue(failure);
  await expect(verifyReleaseArtifacts(state)).rejects.toBe(failure);
  await expectRemoved(owned);
});

it.each([undefined, null, false, 0, ""])(
  "preserves a primitive verification failure: %j",
  async (failure) => {
    const state = await fixture();
    const owned = observeVerificationRoot();
    vi.spyOn(ArtifactStore.prototype, "admit").mockRejectedValue(failure);
    await expect(verifyReleaseArtifacts(state)).rejects.toBe(failure);
    await expectRemoved(owned);
  },
);

it.each(["bytes", "inodes"])(
  "refuses insufficient %s capacity before any install",
  async (resource) => {
    const state = await fixture();
    const owned = observeVerificationRoot();
    vi.spyOn(ArtifactStore.prototype, "capacity").mockResolvedValue({
      device: "fixture",
      availableBytes: resource === "bytes" ? 0 : 1e9,
      availableInodes: resource === "inodes" ? 0 : 1e9,
    });
    const install = vi.spyOn(ArtifactStore.prototype, "install");
    await expect(verifyReleaseArtifacts(state)).rejects.toThrow(/capacity/);
    expect(install).not.toHaveBeenCalled();
    await expectRemoved(owned);
  },
);

it("cleans immutable components after verification fails and does not follow cleanup symlinks", async () => {
  const state = await fixture();
  const outside = path.join(state.root, "outside");
  await fs.mkdir(outside, { mode: 0o500 });
  const owned = observeVerificationRoot();
  const failure = new Error("independent verification failure");
  const install = ArtifactStore.prototype.install;
  vi.spyOn(ArtifactStore.prototype, "install").mockImplementation(
    async function (...args) {
      await install.apply(this, args);
      await fs.symlink(outside, path.join(this.root, "outside-link"));
      throw failure;
    },
  );
  await expect(verifyReleaseArtifacts(state)).rejects.toBe(failure);
  expect((await fs.lstat(outside)).mode & 0o777).toBe(0o500);
  await expectRemoved(owned);
});

it.each([false, true])(
  "preserves cleanup failure independently when verification failure is %s",
  async (verificationFails) => {
    const state = await fixture();
    const owned = observeVerificationRoot();
    const primary = new Error("verification failed"),
      cleanup = new Error("cleanup failed");
    if (verificationFails)
      vi.spyOn(ArtifactStore.prototype, "admit").mockImplementation(
        async function () {
          await this.initialize();
          throw primary;
        },
      );
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (directory, options) => {
      if (owned.has(directory)) {
        await rm(directory, options);
        throw cleanup;
      }
      return rm(directory, options);
    });
    const result = await verifyReleaseArtifacts(state).then(
      () => null,
      (error) => error,
    );
    if (verificationFails) {
      expect(result).toBeInstanceOf(AggregateError);
      expect(result.errors).toEqual([primary, cleanup]);
    } else expect(result).toBe(cleanup);
    await expectRemoved(owned);
  },
);

it("reports an immutable-directory cleanup failure without hiding a primitive verification failure", async () => {
  const state = await fixture();
  const owned = observeVerificationRoot();
  const cleanup = new Error("owned directory chmod failed");
  const chmod = fs.chmod.bind(fs);
  vi.spyOn(ArtifactStore.prototype, "admit").mockRejectedValue(undefined);
  vi.spyOn(fs, "chmod").mockImplementation(async (directory, mode) => {
    if (owned.has(directory)) throw cleanup;
    return chmod(directory, mode);
  });
  const result = await verifyReleaseArtifacts(state).then(
    () => null,
    (error) => error,
  );
  expect(result).toBeInstanceOf(AggregateError);
  expect(result.errors).toEqual([undefined, cleanup]);
  vi.restoreAllMocks();
  for (const directory of owned) {
    await writable(directory);
    await fs.rm(directory, { recursive: true });
  }
  await expectRemoved(owned);
});
