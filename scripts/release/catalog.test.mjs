import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { approveRelease, packComponent } from "./pack.mjs";

const roots = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});
async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-release-catalog-"),
  );
  roots.push(root);
  const keys = generateKeyPairSync("ed25519");
  const source = path.join(root, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "index.html"), "hello");
  const component = await packComponent({
    id: "web",
    version: "1.0.0",
    directory: source,
    outputDirectory: root,
    sourceBaseUrl: "https://releases.example/",
    provenance: "Catalog fixture build",
  });
  const manifest = {
    schema: 3,
    release: "fixture-1",
    platform: `linux-${process.arch}`,
    components: [component],
    entrypoints: {},
    contracts: { lifecycle: 1, broker: 1, state: "state-v1" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 4096,
      headroomInodes: 1,
    },
    checks: [],
  };
  const envelope = await approveRelease({
    manifest,
    artifactDirectory: root,
    keyId: "ci",
    privateKey: keys.privateKey,
    outputDirectory: root,
  });
  const { digest } = envelope;
  await fs.writeFile(
    path.join(root, "channels.json"),
    JSON.stringify({ schema: 1, channels: { stable: digest } }),
  );
  const catalog = new ApprovedReleaseCatalog({
    directory: root,
    trustedKeys: { ci: keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
  return { root, catalog, digest, manifest, envelope };
}

it("resolves a channel once to an exact signed manifest and leaves an explicit digest stable", async () => {
  const f = await fixture();
  expect(await f.catalog.resolve({ channel: "stable" })).toEqual({
    approvedDigest: f.digest,
    manifest: f.manifest,
  });
  await fs.writeFile(
    path.join(f.root, "channels.json"),
    JSON.stringify({
      schema: 1,
      channels: { stable: "sha256:" + "c".repeat(64) },
    }),
  );
  expect(await f.catalog.resolve({ digest: f.digest })).toEqual({
    approvedDigest: f.digest,
    manifest: f.manifest,
  });
  await expect(f.catalog.resolve({ channel: "stable" })).rejects.toThrow();
});

it.each(["manifest", "signature", "keyId", "digest"])(
  "rejects changed %s before artifact installation",
  async (field) => {
    const f = await fixture();
    const changed = structuredClone(f.envelope);
    if (field === "manifest") changed.manifest.release = "unapproved";
    else if (field === "signature")
      changed.signature = Buffer.alloc(64).toString("base64");
    else if (field === "keyId") changed.keyId = "unknown";
    else changed.digest = "sha256:" + "c".repeat(64);
    await fs.chmod(path.join(f.root, f.digest.slice(7) + ".json"), 0o600);
    await fs.writeFile(
      path.join(f.root, f.digest.slice(7) + ".json"),
      JSON.stringify(changed),
    );
    await expect(f.catalog.resolve({ digest: f.digest })).rejects.toThrow(
      /approval|signature|digest/i,
    );
  },
);

it.each([
  {},
  { channel: "../outside" },
  { digest: "../outside" },
  { channel: "stable", digest: "sha256:" + "a".repeat(64) },
  { channel: "stable", extra: true },
])("rejects ambiguous or unsafe selection %j", async (selection) => {
  const f = await fixture();
  await expect(f.catalog.resolve(selection)).rejects.toThrow();
});

it("rejects a linked or oversized approval file", async () => {
  const f = await fixture();
  const file = path.join(f.root, f.digest.slice(7) + ".json");
  const outside = path.join(f.root, "outside.json");
  await fs.rename(file, outside);
  await fs.symlink(outside, file);
  await expect(f.catalog.resolve({ digest: f.digest })).rejects.toThrow();
  await fs.unlink(file);
  await fs.writeFile(file, " ".repeat(8 * 1024 * 1024 + 1));
  await expect(f.catalog.resolve({ digest: f.digest })).rejects.toThrow(
    /limit/,
  );
  assert.equal((await fs.stat(outside)).isFile(), true);
});
