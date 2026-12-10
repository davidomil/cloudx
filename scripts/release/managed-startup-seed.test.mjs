import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { artifactFilename } from "./manifest.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeManagedSeedFixture(root);
});
async function fixture(change, changes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-seed-"));
  roots.push(root);
  return { root, ...await managedSeedFixture(root, change, changes) };
}
const publish = fixture => ManagedStartupSeed.publish({ catalog: fixture.catalog, distributionDirectory: fixture.distributionDirectory,
  destinationDirectory: fixture.destinationDirectory, selection: fixture.selection });
const open = fixture => ManagedStartupSeed.open({ catalog: fixture.catalogAt(path.join(fixture.destinationDirectory, "approvals")),
  seedDirectory: fixture.destinationDirectory, selection: fixture.selection });

it("retains one verified runtime and lazy bridge for the original installer instead of constructing a second runtime", async () => {
  const source = await fixture();
  await publish(source);
  const seed = await open(source);
  expect(seed.runtime).toBeInstanceOf(ManagedHostRuntime);
  expect(seed.runtime).toBe(seed.runtime);
  expect(seed.runtime.bridge()).toBe(seed.runtime.bridge());
  expect(Object.getOwnPropertyDescriptor(ManagedStartupSeed.prototype, "runtime").set).toBeUndefined();
  await seed.runtime.assertSelection(seed.store, source.selection);
  await seed.assertCurrent();
});

it("publishes the original signed offline payloads and reopens without writable initialization", async () => {
  const source = await fixture();
  expect(await publish(source)).toEqual({ seedDirectory: source.destinationDirectory, approvedDigest: source.digest });
  const seed = await open(source);
  expect(seed.approvedDigest).toBe(source.digest);
  expect(await seed.profileTemplate()).toEqual({ schema: 1, kind: "managed-candidate-profile", profile: source.profile });
  await seed.assertCurrent();
  expect((await fs.stat(source.destinationDirectory)).mode & 0o777).toBe(0o555);
  expect((await fs.stat(path.join(source.destinationDirectory, "artifacts", ".staging"))).mode & 0o777).toBe(0o555);
  expect(await fs.readdir(source.root)).not.toContain("installation");
  for (const component of source.manifest.components)
    expect(await fs.readFile(path.join(source.destinationDirectory, "payloads", artifactFilename(component))))
      .toEqual(await fs.readFile(path.join(source.distributionDirectory, artifactFilename(component))));
});

it("refuses a changed payload before creating the seed", async () => {
  const source = await fixture();
  await fs.appendFile(path.join(source.distributionDirectory, artifactFilename(source.manifest.components[0])), "changed");
  await expect(publish(source)).rejects.toThrow();
  await expect(fs.lstat(source.destinationDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("never replaces or adopts an existing destination, including an empty partial seed", async () => {
  const source = await fixture();
  await fs.mkdir(source.destinationDirectory);
  await expect(publish(source)).rejects.toThrow();
  await expect(open(source)).rejects.toThrow();
  expect(await fs.readdir(source.destinationDirectory)).toEqual([]);
});

it("requires independent fixture trust and refuses structural catalog callbacks", async () => {
  const source = await fixture();
  await expect(ManagedStartupSeed.publish({ ...source, catalog: { resolve: () => ({ approvedDigest: source.digest, manifest: source.manifest }) } })).rejects.toThrow();
  source.catalog.resolve = async () => ({ approvedDigest: source.digest, manifest: source.manifest });
  await expect(publish(source)).rejects.toThrow();
});

it("revokes an open seed after byte-identical inode replacement", async () => {
  const source = await fixture();
  await publish(source);
  const seed = await open(source);
  const payloadDirectory = path.join(source.destinationDirectory, "payloads");
  const file = path.join(payloadDirectory, artifactFilename(source.manifest.components[0]));
  const bytes = await fs.readFile(file);
  await fs.chmod(payloadDirectory, 0o700);
  await fs.unlink(file);
  await fs.writeFile(file, bytes, { mode: 0o444 });
  await fs.chmod(payloadDirectory, 0o555);
  await expect(seed.assertCurrent()).rejects.toThrow();
});

it("does not turn a fake allocation, lock, attempt or component into installation permission", async () => {
  const source = await fixture();
  await publish(source);
  const seed = await open(source);
  await expect(seed.executionProfile({ grant: {}, custody: {} })).rejects.toThrow();
  await expect(seed.install(source.manifest.components[0], { target: {}, custody: { assertCurrent() {} }, attempt: "invented" })).rejects.toThrow();
});

it.each([{ cpuQuotaPercent: 101 }, { wallTimeMs: 0 }, { memoryBytes: 1 }, { pollIntervalMs: "10" },
  { ioDevices: [{ path: "/dev/invented", id: "1:1" }] }, { approved: true }])("refuses an invalid signed finite template %j", async profile => {
  const source = await fixture(undefined, { profile });
  await expect(publish(source)).rejects.toThrow(/profile|template|budget|device/i);
});

it("does not import a seed's self-supplied signing key", async () => {
  const source = await fixture();
  const stranger = await fixture();
  await publish(source);
  const catalog = stranger.catalogAt(path.join(source.destinationDirectory, "approvals"));
  await expect(ManagedStartupSeed.open({ catalog, seedDirectory: source.destinationDirectory, selection: source.selection })).rejects.toThrow(/signature/);
});

it("refuses mutable selection and a linked source payload without creating an installation", async () => {
  const source = await fixture();
  await expect(ManagedStartupSeed.publish({ catalog: source.catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: { channel: "stable" } })).rejects.toThrow(/digest/);
  const file = path.join(source.distributionDirectory, artifactFilename(source.manifest.components[0]));
  await fs.rename(file, file + ".original");
  await fs.symlink(file + ".original", file);
  await expect(publish(source)).rejects.toThrow();
  await expect(fs.lstat(source.destinationDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses undeclared seed data on reopening and never cleans or adopts it", async () => {
  const source = await fixture();
  await publish(source);
  await fs.chmod(source.destinationDirectory, 0o700);
  await fs.writeFile(path.join(source.destinationDirectory, "unknown-hold"), "retain", { mode: 0o444 });
  await fs.chmod(source.destinationDirectory, 0o555);
  await expect(open(source)).rejects.toThrow(/undeclared/);
  expect(await fs.readFile(path.join(source.destinationDirectory, "unknown-hold"), "utf8")).toBe("retain");
});

it("transports only original payload bytes under the actual fixture lock, not a caller verifier", async () => {
  const source = await fixture();
  await publish(source);
  const seed = await open(source);
  const root = path.join(source.root, "installation");
  await fs.mkdir(root, { mode: 0o700 });
  const custody = await OriginalInstallationLock.acquire({ root, hostInstanceId: "seed-byte-transport-fixture" });
  try {
    const target = new ArtifactStore({ root: path.join(root, "artifacts") });
    const component = source.manifest.components[0];
    const directory = await seed.install(component, { target, custody, attempt: randomUUID() });
    expect(await target.verify(directory, component)).toBe(true);
    expect(await fs.readdir(root)).toEqual(["artifacts"]);
    await expect(seed.install({ ...component, version: "not-signed" }, { target, custody, attempt: randomUUID() })).rejects.toThrow(/original signed/);
    const outside = new ArtifactStore({ root: path.join(source.root, "unowned-artifacts") });
    await expect(seed.install(component, { target: outside, custody, attempt: randomUUID() })).rejects.toThrow(/original lock/);
    await expect(fs.lstat(outside.root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(() => { custody.assertCurrent = async () => {}; }).toThrow();
    const counterfeit = Object.create(OriginalInstallationLock.prototype);
    Object.defineProperties(counterfeit, { root: { value: root }, assertCurrent: { value: async () => {} } });
    await expect(seed.install(component, { target, custody: counterfeit, attempt: randomUUID() })).rejects.toThrow(/custody/);
  } finally {
    custody.revokeAfterDelegation();
    await custody.closeDelegatedCopy();
  }
});

it("publishes and imports the explicit raw format alongside original tar payloads without sniffing", async () => {
  const source = await fixture(undefined, { singleFile: "node" });
  const component = source.manifest.components.find(component => component.id === "node");
  expect(component.source.format).toBe("single-file");
  await publish(source);
  const seed = await open(source);
  const payload = path.join(source.destinationDirectory, "payloads", artifactFilename(component));
  expect(path.extname(payload)).toBe(".bin");
  expect(await fs.readFile(payload)).toEqual(await fs.readFile(path.join(seed.store.componentPath(component.digest), "bin/node")));
  expect(source.manifest.components.filter(entry => entry.source.format === "tar").length).toBe(5);
  const root = path.join(source.root, "installation");
  await fs.mkdir(root, { mode: 0o700 });
  const custody = await OriginalInstallationLock.acquire({ root, hostInstanceId: "mixed-format-byte-fixture" });
  try {
    const target = new ArtifactStore({ root: path.join(root, "artifacts") });
    const directory = await seed.install(component, { target, custody, attempt: randomUUID() });
    expect(await target.verify(directory, component)).toBe(true);
  } finally {
    custody.revokeAfterDelegation();
    await custody.closeDelegatedCopy();
  }
});

it.each(["missing", "linked", "tampered", "format-substitution"])("refuses %s sealed payload evidence without rewriting it", async kind => {
  const source = await fixture(undefined, { singleFile: "node" });
  await publish(source);
  const component = source.manifest.components.find(component => component.id === "node");
  const directory = path.join(source.destinationDirectory, "payloads");
  const file = path.join(directory, artifactFilename(component));
  const original = await fs.readFile(file);
  await fs.chmod(directory, 0o700);
  await fs.unlink(file);
  if (kind === "linked") await fs.symlink(path.join(source.distributionDirectory, artifactFilename(component)), file);
  if (kind === "tampered") await fs.writeFile(file, Buffer.alloc(original.length), { mode: 0o444 });
  if (kind === "format-substitution") await fs.writeFile(file.replace(/\.bin$/, ".tgz"), original, { mode: 0o444 });
  await fs.chmod(directory, 0o555);
  const before = await fs.readdir(directory);
  await expect(open(source)).rejects.toThrow();
  expect(await fs.readdir(directory)).toEqual(before);
});

it.each([
  { python: { flags: ["-I", "-S"] } },
  { python: { importSearch: ["lib/python", "/usr/lib/python"] } },
  { python: { absentSearch: ["lib/python/os.py"] } },
  { host: { platform: { os: "linux", arch: process.arch, kernelRelease: "not-the-qualified-kernel", cpuFeatures: [] } } },
])("refuses incomplete Python or drifted HostABI before immutable publication: %j", async changes => {
  const source = await fixture(undefined, changes);
  await expect(publish(source)).rejects.toThrow();
  expect((await fs.lstat(source.destinationDirectory)).mode & 0o777).toBe(0o700);
  await expect(open(source)).rejects.toThrow();
});

it.each([false, undefined])("refuses %s artifact verification during readonly seed reopening", async result => {
  const source = await fixture();
  await publish(source);
  const verification = vi.spyOn(ArtifactStore.prototype, "verify").mockResolvedValueOnce(result);
  await expect(open(source)).rejects.toThrow(/artifact verification/);
  expect(verification).toHaveBeenCalledTimes(1);
});

it("reopens immutable seeds without any writable artifact initialization", async () => {
  const source = await fixture();
  await publish(source);
  const initialization = vi.spyOn(ArtifactStore.prototype, "initialize").mockRejectedValue(new Error("Writable initialization is forbidden."));
  const seed = await open(source);
  await seed.assertCurrent();
  expect(initialization).not.toHaveBeenCalled();
});
