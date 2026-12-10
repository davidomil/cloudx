import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { verifyReleaseArtifacts } from "./approval-artifacts.mjs";
import { approveRelease, packComponent } from "./pack.mjs";
import { credentialRuntimeFixture, writable } from "./fixtures/credential-runtime.mjs";

const roots = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true });
  }
});

async function malformedRuntime(provider = "claude", invalid = "python") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "approval-credential-runtime-"));
  roots.push(root);
  const artifactDirectory = path.join(root, "artifacts");
  const directory = path.join(root, "input");
  await fs.mkdir(artifactDirectory);
  await fs.mkdir(directory);
  for (const [name, bytes, mode] of [
    ["provider", "throw new Error('must not execute provider');\n", 0o755],
    ["supervisor.py", "raise RuntimeError('must not execute helper')\n", 0o644],
    ["python.json", invalid === "python" ? "{}" : JSON.stringify({
      schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: process.arch },
      build: { version: "3.12.3", abi: "cpython-312-fixture" }, prefix: ".", executable: "bin/python3.12",
      stdlib: "lib/python3.12", extensions: "lib/python3.12/lib-dynload", flags: ["-I", "-S", "-B"],
      importSearch: ["lib/python3.12", "lib/python3.12/lib-dynload"], absentSearch: ["lib/python312.zip"],
    }), 0o644],
    ["host-abi.json", "{}", 0o644],
  ]) await fs.writeFile(path.join(directory, name), bytes, { mode });
  const component = await packComponent({
    id: "unqualified-runtime", version: "source-fixture", directory,
    outputDirectory: artifactDirectory, sourceBaseUrl: "https://never-contact.invalid/",
    provenance: "Valid archive with deliberately invalid runtime declarations; no execution or qualification.",
  });
  const manifest = {
    schema: 3, release: "unqualified-credential-runtime", platform: `linux-${process.arch}`,
    components: [component],
    entrypoints: {
      [`credential-${provider}`]: { componentId: component.id, path: "provider", contract: "credential-provider-cli-v1" },
      "credential-supervisor": { componentId: component.id, path: "supervisor.py", contract: "execution-json-v3" },
    },
    runtime: {
      python: { componentId: component.id, path: "python.json" },
      hostAbi: { componentId: component.id, path: "host-abi.json" },
    },
    contracts: { lifecycle: 1, broker: 1, state: "source-fixture" },
    capabilities: { models: [], settings: [] },
    budgets: { fixtureBytes: 0, fixtureInodes: 0, headroomBytes: 0, headroomInodes: 0 }, checks: [],
  };
  return { manifest, artifactDirectory };
}

it.each(["claude", "codex"])("refuses matching archive bytes with unusable %s credential runtime metadata", async provider => {
  const state = await malformedRuntime(provider);
  const manifestBefore = structuredClone(state.manifest);
  const archivesBefore = await fs.readdir(state.artifactDirectory);
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow(/managed Python prefix contract/);
  expect(state.manifest).toEqual(manifestBefore);
  expect(await fs.readdir(state.artifactDirectory)).toEqual(archivesBefore);
});

it("refuses valid Python metadata with an invalid external HostABI before approval", async () => {
  const state = await malformedRuntime("claude", "hostAbi");
  await expect(verifyReleaseArtifacts(state)).rejects.toThrow(/external NoGC host ABI inventory/);
});

it("does not publish a signed approval for valid archives with unusable credential runtime metadata", async () => {
  const state = await malformedRuntime();
  const outputDirectory = path.join(path.dirname(state.artifactDirectory), "approvals");
  await fs.mkdir(outputDirectory);
  const { privateKey } = generateKeyPairSync("ed25519");
  await expect(approveRelease({ ...state, outputDirectory, keyId: "source-fixture", privateKey }))
    .rejects.toThrow(/managed Python prefix contract/);
  expect(await fs.readdir(outputDirectory)).toEqual([]);
});

it("verifies the existing complete inert dynamic credential runtime without executing its provider", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "approval-credential-complete-"));
  roots.push(root);
  const state = await credentialRuntimeFixture(root);
  await expect(verifyReleaseArtifacts({ manifest: state.manifest, artifactDirectory: path.join(root, "payloads") })).resolves.toBeUndefined();
}, 120000);
