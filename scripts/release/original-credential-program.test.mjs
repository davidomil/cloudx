import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { OriginalCredentialProgram } from "./original-credential-program.mjs";
import { credentialRuntimeFixture, writable } from "./fixtures/credential-runtime.mjs";
import { hashFile } from "./artifact-file.mjs";
import { manifestDigest } from "./manifest.mjs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

let root, fixture;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-program-"));
  fixture = await credentialRuntimeFixture(root);
}, 120000);
afterAll(async () => { vi.restoreAllMocks(); if (root) { await writable(root); await fs.rm(root, { recursive: true, force: true }); } });

it("accepts the dynamic inert provider and complete relocated Python with the existing helper", async () => {
  const program = await OriginalCredentialProgram.fromSelection(fixture.store, fixture.manifest, fixture.digest, "claude");
  expect(program.describe().supervisor).toMatchObject({ command: fixture.pythonCommand, args: ["-I", "-S", "-B"], contract: "execution-json-v3" });
  expect(program.describe().components).toHaveLength(4);
  await program.assertCurrent();
});

it("requires actual component verification to return true rather than accepting a false observation", async () => {
  const verify = vi.spyOn(fixture.store, "verify").mockResolvedValue(false);
  try { await expect(OriginalCredentialProgram.fromSelection(fixture.store, fixture.manifest, fixture.digest, "claude")).rejects.toThrow(/verif/i); }
  finally { verify.mockRestore(); }
});

it("rejects arbitrary provider lookup before reading or launching a command", async () => {
  await expect(OriginalCredentialProgram.fromSelection(fixture.store, fixture.manifest, fixture.digest, "shell")).rejects.toThrow(/provider/i);
});

it("streams a verified dynamic inert payload larger than the rejected 64MiB assumption", async () => {
  const source = path.join(root, "large-source");
  const declaration = fixture.manifest.components.find(component => component.id === "fixture-provider");
  await fs.copyFile(path.join(fixture.store.componentPath(declaration.digest), "claude"), source);
  await fs.chmod(source, 0o755);
  const size = 70 * 1024 * 1024;
  await fs.truncate(source, size);
  const observed = await hashFile(source, undefined, { maxBytes: size });
  const component = { id: "fixture-provider", version: "large-inert-source", digest: observed.digest, size, installedBytes: size, inodes: 3,
    source: { format: "single-file", url: pathToFileURL(source).href, provenance: "Inert padded ELF source fixture, not vendor bytes" },
    dependencies: [], files: [{ path: "claude", digest: observed.digest, size, mode: 0o555 }] };
  await fixture.store.install(component, { attempt: randomUUID() });
  const manifest = structuredClone(fixture.manifest);
  manifest.components = manifest.components.map(previous => previous.id === component.id ? component : previous);
  const program = await OriginalCredentialProgram.fromSelection(fixture.store, manifest, manifestDigest(manifest), "claude");
  expect(program.describe().commandDigest).toBe(observed.digest);
}, 30000);

it("refuses changed host ABI links before admitting a new native effect", async () => {
  const program = await OriginalCredentialProgram.fromSelection(fixture.store, fixture.manifest, fixture.digest, "claude");
  const selected = fixture.host.links[0];
  const readlink = fs.readlink.bind(fs);
  const changed = vi.spyOn(fs, "readlink").mockImplementation((file, ...args) =>
    file === selected.path ? Promise.resolve(selected.target + "-changed") : readlink(file, ...args));
  try { await expect(program.assertCurrent()).rejects.toThrow(/link changed/); }
  finally { changed.mockRestore(); }
});

it("verifies the entire retained Python prefix rather than only its executable", async () => {
  const program = await OriginalCredentialProgram.fromSelection(fixture.store, fixture.manifest, fixture.digest, "claude");
  const component = fixture.manifest.components.find(component => component.id === "fixture-python");
  const file = path.join(fixture.store.componentPath(component.digest), "lib/python3.12/encodings/__init__.py");
  const original = await fs.readFile(file);
  await fs.chmod(file, 0o644);
  await fs.appendFile(file, "\nchanged");
  await fs.chmod(file, 0o444);
  try { await expect(program.assertCurrent()).rejects.toThrow(/digest|size/); }
  finally { await fs.chmod(file, 0o644); await fs.writeFile(file, original); await fs.chmod(file, 0o444); }
});

it("refuses missing selected manifest credential entries without artifact or native effects", async () => {
  const manifest = { components: [], entrypoints: {} };
  await expect(OriginalCredentialProgram.fromSelection({}, manifest, "sha256:" + "a".repeat(64)))
    .rejects.toThrow(/selected|manifest|credential/i);
});

it("cannot construct or revive a credential program from approved flags or a prototype", () => {
  expect(() => new OriginalCredentialProgram({ approved: true })).toThrow();
  expect(() => Object.create(OriginalCredentialProgram.prototype).describe()).toThrow();
});
