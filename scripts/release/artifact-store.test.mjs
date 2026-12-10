import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { create } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { approveRelease, packComponent } from "./pack.mjs";
import { canonicalJson, runtimeCompatibilityPath } from "./manifest.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";

const roots = [];
const attempt = "11111111-1111-4111-8111-111111111111";
const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function runtimeFixture(directory) {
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
      componentId: "helper",
      path: entrypoint,
      runtimeMetadata,
    };
  }
  return entrypoints;
}

async function fixture({ install = true, runtime = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-artifact-store-"));
  roots.push(root);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  await fs.mkdir(path.join(source, "bin"), { recursive: true });
  await fs.mkdir(output);
  await fs.writeFile(path.join(source, "bin", "hello"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755,
  });
  await fs.writeFile(path.join(source, "data.json"), "{}");
  const entrypoints = runtime ? await runtimeFixture(source) : {};
  const component = await packComponent({
    id: "helper",
    version: "1.0",
    directory: source,
    outputDirectory: output,
    sourceBaseUrl: pathToFileURL(output + "/").href,
    provenance: "private fixture fetch provenance",
  });
  component.source.url += "?download=private-fixture-token";
  const store = new ArtifactStore({
    root: path.join(root, "store"),
    allowLocalSources: true,
  });
  const directory = store.componentPath(component.digest);
  if (install) await store.install(component, { attempt });
  return { root, source, output, component, store, directory, entrypoints };
}

function manifestFor(component, entrypoints) {
  return {
    schema: 3,
    release: component.version,
    platform: `linux-${process.arch}`,
    components: [component],
    entrypoints,
    contracts: { lifecycle: 1, broker: 1, state: "v1" },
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

async function readReceipt(directory) {
  return JSON.parse(
    await fs.readFile(path.join(directory, ".receipt.json"), "utf8"),
  );
}

async function replaceReceipt(directory, receipt) {
  const file = path.join(directory, ".receipt.json");
  await fs.chmod(file, 0o600);
  await fs.writeFile(file, JSON.stringify(receipt));
  await fs.chmod(file, 0o444);
}

it("reuses real installed bytes across separately approved metadata and mirrors", async () => {
  const { store, component, output, directory, entrypoints } = await fixture({
    install: false,
    runtime: true,
  });
  const keys = generateKeyPairSync("ed25519");
  const catalog = new ApprovedReleaseCatalog({
    directory: output,
    trustedKeys: { ci: keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
  const first = await approveRelease({
    manifest: manifestFor(component, entrypoints),
    artifactDirectory: output,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: output,
  });
  const approved = await catalog.resolve({ digest: first.digest });
  await store.install(approved.manifest.components[0], { attempt });
  const replacement = structuredClone(component);
  replacement.version = "2.0";
  replacement.source = {
    format: "tar",
    url: "https://mirror.example/artifact.tgz?token=another-private-token",
    provenance: "A separately approved mirror",
  };
  const second = await approveRelease({
    manifest: manifestFor(replacement, entrypoints),
    artifactDirectory: output,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: output,
  });
  const resolved = await catalog.resolve({ digest: second.digest });
  expect(second.digest).not.toBe(first.digest);
  expect(resolved.manifest.components[0]).toEqual(replacement);
  const download = vi.spyOn(store, "download");
  await expect(store.has(resolved.manifest.components[0])).resolves.toBe(true);
  await expect(store.verify(directory, replacement)).resolves.toBe(true);
  const capacity = await store.admit([replacement], resolved.manifest.budgets);
  expect(capacity.missing).toEqual([]);
  expect(download).not.toHaveBeenCalled();
  expect(await fs.readdir(store.root)).toEqual([
    ".staging",
    component.digest.slice(7),
  ]);
});

it("canonicalizes declared file order without changing the caller's manifest", async () => {
  const { store, component, directory } = await fixture({ install: false });
  component.files.reverse();
  const approved = structuredClone(component);
  await store.install(component, { attempt });
  expect(component).toEqual(approved);
  const receipt = await readReceipt(directory);
  expect(receipt.files.map((file) => file.path)).toEqual([
    "bin/hello",
    "data.json",
  ]);
  const reordered = structuredClone(component);
  reordered.files.reverse();
  await expect(store.has(reordered)).resolves.toBe(true);
});

it("does not let cached bytes authorize unsigned release metadata", async () => {
  const { store, component, output, entrypoints } = await fixture({
    runtime: true,
  });
  const keys = generateKeyPairSync("ed25519");
  const approval = await approveRelease({
    manifest: manifestFor(component, entrypoints),
    artifactDirectory: output,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: output,
  });
  const catalog = new ApprovedReleaseCatalog({
    directory: output,
    trustedKeys: { ci: keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
  const changed = structuredClone(approval);
  changed.manifest.components[0].version = "unsigned";
  const approvalFile = path.join(output, approval.digest.slice(7) + ".json");
  await fs.chmod(approvalFile, 0o600);
  await fs.writeFile(approvalFile, JSON.stringify(changed));
  await expect(store.has(component)).resolves.toBe(true);
  await expect(catalog.resolve({ digest: approval.digest })).rejects.toThrow(
    /digest/,
  );
});

it("persists only the strict content descriptor, never private fetch or display metadata", async () => {
  const { component, directory } = await fixture();
  const receipt = await readReceipt(directory);
  expect(receipt).toEqual({
    schema: 1,
    format: "tar",
    digest: component.digest,
    size: component.size,
    files: component.files.map(({ path, digest, size, mode }) => ({
      path,
      digest,
      size,
      mode,
    })),
  });
  const text = JSON.stringify(receipt);
  expect(text).not.toContain(component.source.url);
  expect(text).not.toContain(component.source.provenance);
  expect(text).not.toContain("private-fixture-token");
  expect(Object.keys(receipt)).not.toContain("version");
  expect(Object.keys(receipt)).not.toContain("dependencies");
});

it.each([
  "digest",
  "archive-size",
  "file-digest",
  "file-size",
  "file-mode",
  "file-path",
  "missing-file",
])(
  "rejects a changed declared %s despite an unchanged installed directory",
  async (field) => {
    const { store, component, directory } = await fixture();
    const changed = structuredClone(component);
    if (field === "digest") changed.digest = `sha256:${"a".repeat(64)}`;
    if (field === "archive-size") changed.size += 1;
    if (field === "file-digest")
      changed.files[0].digest = `sha256:${"a".repeat(64)}`;
    if (field === "file-size") changed.files[0].size += 1;
    if (field === "file-mode") changed.files[0].mode = 0o444;
    if (field === "file-path") changed.files[0].path = "bin/renamed";
    if (field === "missing-file") changed.files.pop();
    await expect(store.verify(directory, changed)).rejects.toThrow(/receipt/);
  },
);

it.each([
  "schema",
  "missing-field",
  "extra-field",
  "extra-file-field",
  "file-order",
  "legacy",
])(
  "rejects a receipt with %s metadata without migrating or rewriting it",
  async (field) => {
    const { store, component, directory } = await fixture();
    let receipt = await readReceipt(directory);
    if (field === "schema") receipt.schema = 2;
    if (field === "missing-field") delete receipt.size;
    if (field === "extra-field") receipt.version = component.version;
    if (field === "extra-file-field") receipt.files[0].extra = true;
    if (field === "file-order") receipt.files.reverse();
    if (field === "legacy") receipt = component;
    await replaceReceipt(directory, receipt);
    const original = await fs.readFile(
      path.join(directory, ".receipt.json"),
      "utf8",
    );
    await expect(store.has(component)).rejects.toThrow(/receipt/);
    expect(
      await fs.readFile(path.join(directory, ".receipt.json"), "utf8"),
    ).toBe(original);
  },
);

it.each(["directory-symlink", "receipt-symlink", "receipt-hardlink"])(
  "still rejects a %s instead of trusting its descriptor",
  async (field) => {
    const { store, component, directory, root } = await fixture();
    const receipt = path.join(directory, ".receipt.json");
    const outside = path.join(root, "outside");
    let inspected = directory;
    if (field === "directory-symlink") {
      await fs.symlink(directory, outside);
      inspected = outside;
    } else if (field === "receipt-symlink") {
      await writable(directory);
      await fs.rename(receipt, outside);
      await fs.symlink(outside, receipt);
    } else await fs.link(receipt, outside);
    await expect(store.verify(inspected, component)).rejects.toThrow();
  },
);

it.each([
  "digest",
  "size",
  "mode",
  "missing",
  "symlink",
  "hardlink",
  "undeclared-file",
  "undeclared-directory",
])(
  "still rejects installed %s tampering after matching the content receipt",
  async (field) => {
    const { store, component, directory, root } = await fixture();
    const installed = path.join(directory, "data.json");
    await writable(directory);
    if (field === "digest" || field === "size") {
      await fs.chmod(installed, 0o600);
      await fs.writeFile(installed, field === "digest" ? "[]" : "extra");
      await fs.chmod(installed, 0o444);
    }
    if (field === "mode") await fs.chmod(installed, 0o555);
    if (["missing", "symlink", "hardlink"].includes(field))
      await fs.unlink(installed);
    if (field === "symlink" || field === "hardlink") {
      const outside = path.join(root, "outside.json");
      await fs.writeFile(outside, "{}", { mode: 0o444 });
      if (field === "symlink") await fs.symlink(outside, installed);
      else await fs.link(outside, installed);
    }
    if (field === "undeclared-file")
      await fs.writeFile(path.join(directory, "extra"), "extra");
    if (field === "undeclared-directory")
      await fs.mkdir(path.join(directory, "extra"));
    await expect(store.verify(directory, component)).rejects.toThrow(
      /digest|size|mode|incomplete|[Uu]ndeclared|linked/,
    );
  },
);

it.each([
  "digest",
  "size",
  "file-digest",
  "file-size",
  "file-mode",
  "file-path",
])(
  "still rejects an archive with a mismatched declared %s before publication",
  async (field) => {
    const { store, component } = await fixture({ install: false });
    if (field === "digest") component.digest = `sha256:${"a".repeat(64)}`;
    if (field === "size") component.size += 1;
    if (field === "file-digest")
      component.files[0].digest = `sha256:${"a".repeat(64)}`;
    if (field === "file-size") component.files[0].size += 1;
    if (field === "file-mode") component.files[0].mode = 0o444;
    if (field === "file-path") component.files[0].path = "bin/renamed";
    await expect(store.install(component, { attempt })).rejects.toThrow(
      /digest|size|entry/,
    );
    expect(await store.has(component)).toBe(false);
    expect(await fs.readdir(store.staging)).toEqual([expect.stringMatching(/^component-/)]);
  },
);

it.each(["same-size-corruption", "truncation", "growth"])(
  "still rejects actual archive %s before publication",
  async (field) => {
    const { store, component } = await fixture({ install: false });
    const archive = new URL(component.source.url);
    const bytes = await fs.readFile(archive);
    if (field === "same-size-corruption") bytes[0] ^= 1;
    const changed =
      field === "truncation"
        ? bytes.subarray(0, bytes.length - 1)
        : field === "growth"
          ? Buffer.concat([bytes, Buffer.from([0])])
          : bytes;
    await fs.writeFile(archive, changed);
    await expect(store.install(component, { attempt })).rejects.toThrow(
      /digest|size/,
    );
    expect(await store.has(component)).toBe(false);
    expect(await fs.readdir(store.staging)).toEqual([expect.stringMatching(/^component-/)]);
  },
);

it.each(["symlink", "hardlink", "undeclared-file", "missing-file"])(
  "still rejects an archive containing %s with its correct outer digest",
  async (field) => {
    const { store, component, source, root } = await fixture({
      install: false,
    });
    const entries = component.files.map((file) => file.path);
    for (const file of component.files)
      await fs.chmod(path.join(source, file.path), file.mode);
    if (field === "symlink") {
      await fs.symlink("data.json", path.join(source, "linked"));
      entries.push("linked");
    }
    if (field === "hardlink") {
      await fs.link(
        path.join(source, "data.json"),
        path.join(source, "linked"),
      );
      entries.push("linked");
    }
    if (field === "undeclared-file") {
      await fs.writeFile(path.join(source, "extra"), "extra");
      entries.push("extra");
    }
    if (field === "missing-file") entries.pop();
    const archive = path.join(root, "invalid.tar");
    await create(
      { file: archive, cwd: source, portable: true, noMtime: true },
      entries,
    );
    const bytes = await fs.readFile(archive);
    component.source.url = pathToFileURL(archive).href;
    component.digest = digest(bytes);
    component.size = bytes.length;
    await expect(store.install(component, { attempt })).rejects.toThrow(
      /entry|missing/,
    );
    expect(await store.has(component)).toBe(false);
    expect(await fs.readdir(store.staging)).toEqual([expect.stringMatching(/^component-/)]);
  },
);
