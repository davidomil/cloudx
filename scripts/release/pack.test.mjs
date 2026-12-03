import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { packComponent, approveRelease } from "./pack.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";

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
it("signs an exact manifest for the approval catalog without retaining signing material", async () => {
  const f = await fixture(),
    keys = generateKeyPairSync("ed25519");
  const component = await packComponent({
    id: "helper",
    version: "1",
    directory: f.source,
    outputDirectory: f.output,
    sourceBaseUrl: pathToFileURL(f.output + "/").href,
    provenance: "CI test build",
  });
  const manifest = {
    schema: 1,
    release: "test",
    platform: `linux-${process.arch}`,
    components: [component],
    entrypoints: { web: { componentId: "helper", path: "bin/hello" } },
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
  const approval = await approveRelease({
    manifest,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: f.output,
  });
  const catalog = new ApprovedReleaseCatalog({
    directory: f.output,
    trustedKeys: { ci: keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
  expect((await catalog.resolve({ digest: approval.digest })).manifest).toEqual(
    manifest,
  );
  expect(await fs.readdir(f.output)).toHaveLength(2);
  expect(JSON.stringify(approval)).not.toContain("PRIVATE");
  await expect(
    approveRelease({
      manifest,
      keyId: "ci",
      privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey,
      outputDirectory: f.output,
    }),
  ).rejects.toThrow(/Ed25519/);
});
