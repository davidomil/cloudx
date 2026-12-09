import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { packComponent, approveRelease } from "./pack.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { canonicalJson, runtimeCompatibilityPath } from "./manifest.mjs";
import { RuntimeCompatibilityProducer } from "./runtime-compatibility-producer.mjs";

const roots = [];
async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-pack-"));
  roots.push(root);
  const source = path.join(root, "source");
  await fs.mkdir(path.join(source, "bin"), { recursive: true });
  await fs.writeFile(
    path.join(source, "bin", "hello"),
    '#!/bin/sh\nprintf "fixture\\n"\n',
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(source, "data.json"), "{}");
  const output = path.join(root, "output");
  await fs.mkdir(output);
  return { root, source, output };
}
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
it("produces reproducible verified archives without changing the build tree", async () => {
  const f = await fixture();
  const component = await packComponent({
    id: "helper",
    version: "1.0",
    directory: f.source,
    outputDirectory: f.output,
    sourceBaseUrl: pathToFileURL(f.output + "/").href,
    provenance: "CI test build",
  });
  const second = await packComponent({
    id: "helper",
    version: "1.0",
    directory: f.source,
    outputDirectory: f.output,
    sourceBaseUrl: pathToFileURL(f.output + "/").href,
    provenance: "CI test build",
  });
  expect(second).toEqual(component);
  expect(component.files.map((file) => [file.path, file.mode])).toEqual([
    ["bin/hello", 0o555],
    ["data.json", 0o444],
  ]);
  expect(
    (await fs.stat(path.join(f.source, "bin", "hello"))).mode & 0o777,
  ).toBe(0o755);
  const store = new ArtifactStore({
    root: path.join(f.root, "store"),
    allowLocalSources: true,
  });
  await store.install(component, {
    attempt: "11111111-1111-4111-8111-111111111111",
  });
  expect(await store.has(component)).toBe(true);
});
it.each(["symlink", "hardlink", "reserved"])(
  "rejects %s build inputs before publishing",
  async (kind) => {
    const f = await fixture();
    if (kind === "symlink")
      await fs.symlink("/etc/passwd", path.join(f.source, "linked"));
    if (kind === "hardlink")
      await fs.link(
        path.join(f.source, "data.json"),
        path.join(f.source, "linked"),
      );
    if (kind === "reserved")
      await fs.writeFile(path.join(f.source, ".receipt.json"), "{}");
    await expect(
      packComponent({
        id: "helper",
        version: "1",
        directory: f.source,
        outputDirectory: f.output,
        sourceBaseUrl: "https://release.example/artifacts/",
        provenance: "test",
      }),
    ).rejects.toThrow(/link|reserved/);
    expect(await fs.readdir(f.output)).toEqual([]);
  },
);
it("signs its captured exact manifest despite caller changes during verification without retaining signing material", async () => {
  const f = await fixture(),
    keys = generateKeyPairSync("ed25519");
  const entrypoints = await runtimeFixture(f.source);
  const component = await packComponent({
    id: "helper",
    version: "1",
    directory: f.source,
    outputDirectory: f.output,
    sourceBaseUrl: pathToFileURL(f.output + "/").href,
    provenance: "CI test build",
  });
  const manifest = {
    schema: 2,
    release: "test",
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
  const captured = structuredClone(manifest);
  const publishing = approveRelease({
    manifest,
    artifactDirectory: f.output,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: f.output,
  });
  manifest.release = "changed-after-publication-started";
  const approval = await publishing;
  expect(approval.manifest).toEqual(captured);
  expect(approval.schema).toBe(1);
  const catalog = new ApprovedReleaseCatalog({
    directory: f.output,
    trustedKeys: { ci: keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
  expect((await catalog.resolve({ digest: approval.digest })).manifest).toEqual(
    captured,
  );
  expect(await fs.readdir(f.output)).toHaveLength(2);
  expect(JSON.stringify(approval)).not.toContain("PRIVATE");
  await expect(
    approveRelease({
      manifest,
      artifactDirectory: f.output,
      keyId: "ci",
      privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey,
      outputDirectory: f.output,
    }),
  ).rejects.toThrow(/Ed25519/);
  await expect(
    approveRelease({
      manifest: { ...manifest, schema: 1 },
      artifactDirectory: f.output,
      keyId: "ci",
      privateKey: keys.privateKey,
      outputDirectory: f.output,
    }),
  ).rejects.toThrow(/Unsupported release manifest/);
});
