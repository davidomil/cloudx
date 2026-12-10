import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { ClaudeVendorManifest } from "./claude-vendor-manifest.mjs";

const roots = [];
const fixtureDirectory = fileURLToPath(new URL("./fixtures/claude-vendor-2.1.331/", import.meta.url));
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-vendor-manifest-"));
  roots.push(root);
  const files = {};
  for (const [name, file] of [["manifestFile", "manifest.json"], ["signatureFile", "manifest.json.asc"], ["keyFile", "release-key.asc"]]) {
    files[name] = path.join(root, file);
    await fs.copyFile(path.join(fixtureDirectory, file), files[name]);
  }
  const scratchDirectory = path.join(root, "verification");
  await fs.mkdir(scratchDirectory, { mode: 0o700 });
  const verifier = new ClaudeVendorManifest({ gpgCommand: "/usr/bin/gpg", gpgvCommand: "/usr/bin/gpgv", scratchDirectory });
  const input = { ...files, version: "2.1.331", platform: "linux-x64" };
  return { root, files, input, verifier, scratchDirectory };
}

it("verifies an actual vendor signature and derives the exact version/platform transport pin without a payload or network", async () => {
  const state = await fixture();
  const original = await Promise.all(Object.values(state.files).map(file => fs.readFile(file)));
  const pin = await state.verifier.verify(state.input);
  expect(pin).toMatchObject({
    digest: "sha256:4c00839cf46beb2b38ec310105f2d538f7f9321fe46c636299b74bcab94626b1",
    size: 398622992,
    url: "https://downloads.claude.ai/claude-code-releases/2.1.331/linux-x64/claude",
  });
  expect(JSON.parse(pin.provenance)).toEqual({
    provider: "claude", version: "2.1.331", platform: "linux-x64",
    manifestUrl: "https://downloads.claude.ai/claude-code-releases/2.1.331/manifest.json",
    manifestDigest: "sha256:5ac2b2e6a69266050c58f56d1a47058fa899ad30f1ebd8748ffd89abd91a33c0",
    signatureDigest: "sha256:6a3a5fc58a8f4bb0088623d4769855669c481c4bc7747ec3cb19d0045e6bf23b",
    primaryFingerprint: "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE",
    qualification: "transport-provenance-only",
  });
  expect(Object.isFrozen(pin)).toBe(true);
  expect(await fs.readdir(state.scratchDirectory)).toEqual([]);
  expect(await Promise.all(Object.values(state.files).map(file => fs.readFile(file)))).toEqual(original);
});

it("selects the separately signed musl payload instead of substituting a default platform", async () => {
  const state = await fixture();
  const pin = await state.verifier.verify({ ...state.input, platform: "linux-x64-musl" });
  expect(pin).toMatchObject({ size: 383247112,
    digest: "sha256:731c86a34566a159eafcf612ecbf2263f70e46519919dd078a0b6fda0d0241a9",
    url: "https://downloads.claude.ai/claude-code-releases/2.1.331/linux-x64-musl/claude" });
});

it("does not mistake a genuine vendor pin for acquired or verified native bytes", async () => {
  const state = await fixture();
  const pin = await state.verifier.verify(state.input);
  const { NativeArtifactProducer } = await import("./native-artifact-producer.mjs");
  const producer = new NativeArtifactProducer({ artifactDirectory: state.root });
  const input = { id: "claude-native", version: "2.1.331", pin, path: "bin/claude", mode: 0o555 };
  await expect(producer.produceSingleFile(input)).rejects.toMatchObject({ code: "ENOENT" });
  await fs.writeFile(path.join(state.root, `${pin.digest.slice(7)}.bin`), "not the vendor payload\n");
  await expect(producer.produceSingleFile(input)).rejects.toThrow("size");
});

it.each(["manifest", "signature", "key", "version", "platform", "extra", "oversize", "hardlink", "symlink"])(
  "refuses %s uncertainty and leaves no successful provenance or verification scratch", async field => {
    const state = await fixture();
    if (field === "manifest") await fs.appendFile(state.files.manifestFile, "\n");
    if (field === "signature") await fs.writeFile(state.files.signatureFile, "not an OpenPGP signature");
    if (field === "key") await fs.writeFile(state.files.keyFile, "not an OpenPGP public key");
    if (field === "version") state.input.version = "2.1.325";
    if (field === "platform") state.input.platform = "unknown-platform";
    if (field === "extra") state.input.approved = true;
    if (field === "oversize") await fs.writeFile(state.files.manifestFile, Buffer.alloc(256 * 1024 + 1));
    if (field === "hardlink") await fs.link(state.files.manifestFile, path.join(state.root, "other.json"));
    if (field === "symlink") {
      await fs.rename(state.files.manifestFile, path.join(state.root, "real.json"));
      await fs.symlink("real.json", state.files.manifestFile);
    }
    await expect(state.verifier.verify(state.input)).rejects.toThrow();
    expect(await fs.readdir(state.scratchDirectory)).toEqual([]);
  },
);

it("rejects a tool that exits successfully without an authoritative signature status", async () => {
  const state = await fixture();
  const verifier = new ClaudeVendorManifest({ gpgCommand: "/usr/bin/gpg", gpgvCommand: "/usr/bin/true", scratchDirectory: state.scratchDirectory });
  await expect(verifier.verify(state.input)).rejects.toThrow("pinned Anthropic primary key");
  expect(await fs.readdir(state.scratchDirectory)).toEqual([]);
});

it("rejects a successful verifier result for a different primary key", async () => {
  const state = await fixture();
  const command = path.join(state.root, "foreign-key-verifier");
  await fs.writeFile(command, '#!/bin/sh\nprintf "[GNUPG:] VALIDSIG 0000000000000000000000000000000000000000 2026-11-23 1795455638 0 4 0 1 10 00 0000000000000000000000000000000000000000\\n"\n', { mode: 0o755 });
  const verifier = new ClaudeVendorManifest({ gpgCommand: "/usr/bin/gpg", gpgvCommand: command, scratchDirectory: state.scratchDirectory });
  await expect(verifier.verify(state.input)).rejects.toThrow("pinned Anthropic primary key");
  expect(await fs.readdir(state.scratchDirectory)).toEqual([]);
});

it("captures the requested version and platform before asynchronous source reads", async () => {
  const state = await fixture();
  const verification = state.verifier.verify(state.input);
  state.input.version = "latest";
  state.input.platform = "unknown-platform";
  expect(await verification).toMatchObject({ size: 398622992 });
});

it.each(["relative-tool", "missing-tool", "linked-scratch", "public-scratch", "moving-version"])(
  "refuses %s before invoking the verifier", async field => {
    const state = await fixture();
    const options = { gpgCommand: "/usr/bin/gpg", gpgvCommand: "/usr/bin/gpgv", scratchDirectory: state.scratchDirectory };
    if (field === "relative-tool") options.gpgCommand = "gpg";
    if (field === "missing-tool") options.gpgvCommand = path.join(state.root, "missing");
    if (field === "linked-scratch") {
      const linked = path.join(state.root, "linked");
      await fs.symlink(state.scratchDirectory, linked);
      options.scratchDirectory = linked;
    }
    if (field === "public-scratch") await fs.chmod(state.scratchDirectory, 0o755);
    if (field === "moving-version") state.input.version = "latest";
    const verifying = async () => new ClaudeVendorManifest(options).verify(state.input);
    await expect(verifying()).rejects.toThrow();
    expect(await fs.readdir(state.scratchDirectory)).toEqual([]);
  },
);
