import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ManagedHostRuntime, ManagedReleaseSelection, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { manifestDigest, validateManifest } from "./manifest.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { packComponent } from "./pack.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeManagedSeedFixture(root);
});
async function fixture(change) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-runtime-"));
  roots.push(root);
  const source = await managedSeedFixture(root, change);
  await ManagedStartupSeed.publish({ catalog: source.catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: source.selection });
  const seed = await ManagedStartupSeed.open({ catalog: source.catalogAt(path.join(source.destinationDirectory, "approvals")),
    seedDirectory: source.destinationDirectory, selection: source.selection });
  return { source, seed };
}

it.each(["missing", "arguments"])("refuses %s installer metadata in the initial managed bootstrap closure", async kind => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-installer-closure-"));
  roots.push(root);
  const source = await managedSeedFixture(root);
  if (kind === "missing") delete source.manifest.entrypoints.installer;
  else source.manifest.entrypoints.installer.args = [];
  expect(() => managedBootstrapComponents(source.manifest)).toThrow(/installer/i);
});

it("retains a separately packed installer and its complete dependency closure without executing its bytes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-installer-closure-"));
  roots.push(root);
  const source = await managedSeedFixture(root);
  const pack = async (id, file, bytes, dependencies = []) => {
    const directory = path.join(root, id);
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(path.join(directory, file), bytes, { mode: file.endsWith(".mjs") ? 0o555 : 0o444 });
    return packComponent({ id, version: "inert", directory, outputDirectory: source.distributionDirectory,
      sourceBaseUrl: "https://fixture.invalid/", provenance: "Inert closure parser only; never executed", dependencies });
  };
  const data = await pack("installer-data", "data.json", "{}");
  const installer = await pack("initial-installer", "install.mjs", "throw Error('inert installer');", [data.id]);
  source.manifest.components.push(data, installer);
  source.manifest.entrypoints.installer = { componentId: installer.id, path: "install.mjs" };
  expect(managedBootstrapComponents(source.manifest).map(component => component.digest))
    .toEqual(expect.arrayContaining([installer.digest, data.digest]));
});

it("composes the real bridge with private ABI authority without compiling, loading or executing inert bytes", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  expect(runtime.bridge()).toBeInstanceOf(ManagedHostNativeBridge);
  expect(runtime.bridge()).toBe(runtime.bridge());
  await runtime.assertCurrent();
  expect(() => new ManagedHostRuntime()).toThrow();
});

it("requires received C journal custody rather than treating an acquired A lock as a host profile grant", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  expect(runtime.executionProfileForHost).toBeTypeOf("function");
  const root = path.join(roots.at(-1), "installation");
  await fs.mkdir(root, { mode: 0o700 });
  const custody = await OriginalInstallationLock.acquire({ root, hostInstanceId: "profile-coordinator-not-C" });
  try {
    const journal = new ReleaseJournal(root);
    journal.bindOriginalMutator(custody, { epoch: 0 });
    await expect(runtime.executionProfileForHost({ custody, journal })).rejects.toThrow(/claimed|received/);
    await expect(runtime.executionProfileForHost({ custody, journal, approved: true })).rejects.toThrow(/closed|original/);
    await expect(runtime.executionProfileForHost({ custody: { ...custody }, journal })).rejects.toThrow(/claimed|received/);
    custody.assertHeld();
  } finally {
    custody.revokeAfterDelegation();
    await custody.closeDelegatedCopy();
  }
});

it("binds admission to the original store object and exact closed approved digest", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  await runtime.assertSelection(seed.store, source.selection);
  await expect(runtime.assertSelection(new ArtifactStore({ root: seed.store.root }), source.selection)).rejects.toThrow(/original|store/);
  await expect(runtime.assertSelection(seed.store, { digest: "sha256:" + "b".repeat(64) })).rejects.toThrow(/digest|selection/);
  await expect(runtime.assertSelection(seed.store, { ...source.selection, approved: true })).rejects.toThrow(/digest|selection/);
  await expect(runtime.assertSelection(seed.store, { channel: "stable" })).rejects.toThrow(/digest|selection/);
  await expect(runtime.assertSelection({ ...seed.store }, source.selection)).rejects.toThrow();
  const clone = Object.create(ManagedHostRuntime.prototype);
  await expect(clone.assertSelection(seed.store, source.selection)).rejects.toThrow();
  await runtime.assertSelection(seed.store, source.selection);
  seed.catalog.keys.clear();
  await expect(runtime.assertSelection(seed.store, source.selection)).rejects.toThrow(/keyring|trust/);
  expect(() => runtime.bridge()).toThrow();
});

it.each([undefined, "cloudx-managed-host-bridge-v1", "execution-json-v3"])("rejects a foreign bridge contract %s", async contract => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-contract-"));
  roots.push(root);
  const source = await managedSeedFixture(root);
  const manifest = structuredClone(source.manifest);
  if (contract === undefined) delete manifest.entrypoints["managed-host-bridge"].contract;
  else manifest.entrypoints["managed-host-bridge"].contract = contract;
  expect(() => validateManifest(manifest, { approvedDigest: manifestDigest(manifest) })).toThrow(/bridge/i);
});

it("rejects bridge args and missing shared managed runtime references", async () => {
  const { source } = await fixture();
  const manifest = structuredClone(source.manifest);
  manifest.entrypoints["managed-host-bridge"].args = [];
  expect(() => validateManifest(manifest, { approvedDigest: manifestDigest(manifest) })).toThrow(/bridge/i);
  delete manifest.entrypoints["managed-host-bridge"].args;
  delete manifest.runtime;
  expect(() => validateManifest(manifest, { approvedDigest: manifestDigest(manifest) })).toThrow(/bridge/i);
});

it("rechecks original signed approval and rejects caller runtime verification callbacks", async () => {
  const { source, seed } = await fixture();
  await expect(ManagedHostRuntime.fromCatalog({ resolve: () => ({ approvedDigest: source.digest, manifest: source.manifest }) }, seed.store, source.selection)).rejects.toThrow();
  seed.store.verify = async () => true;
  await expect(ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection)).rejects.toThrow();
});

it("retains exact runtime inode identity and revokes the original authority on replacement", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  const component = source.manifest.components.find(component => component.id === "node");
  const file = path.join(seed.store.componentPath(component.digest), "bin/node");
  const bytes = await fs.readFile(file);
  await fs.chmod(path.dirname(file), 0o700);
  await fs.unlink(file);
  await fs.writeFile(file, bytes, { mode: 0o555 });
  await fs.chmod(path.dirname(file), 0o555);
  await expect(runtime.assertCurrent()).rejects.toThrow();
});

it("retains the independently supplied keyring instead of treating byte identity as trust", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  seed.catalog.keys.clear();
  await expect(runtime.assertCurrent()).rejects.toThrow(/keyring|trust/i);
  expect(() => runtime.bridge()).toThrow();
});

it("uses original catalog signature resolution even after a public callback substitution", async () => {
  const { source, seed } = await fixture();
  const selected = await ManagedReleaseSelection.fromCatalog(seed.catalog, source.selection);
  seed.catalog.read = async () => ({ approved: true });
  await expect(selected.assertCurrent()).rejects.toThrow(/callback|original/i);
});

it("requires complete host ELF inventory and refuses actual platform drift before sealing", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-runtime-drift-"));
  roots.push(root);
  const source = await managedSeedFixture(root, undefined, { host: { elf: [] } });
  await expect(ManagedStartupSeed.publish({ catalog: source.catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: source.selection })).rejects.toThrow(/ELF/);
  expect((await fs.lstat(source.destinationDirectory)).mode & 0o777).toBe(0o700);
});

it.each(["component", "nested-directory", "receipt"])("refuses a writable retained %s before composing bridge authority", async kind => {
  const { source, seed } = await fixture();
  const node = source.manifest.components.find(component => component.id === "node");
  const directory = seed.store.componentPath(node.digest);
  const file = kind === "component" ? directory : path.join(directory, kind === "receipt" ? ".receipt.json" : "bin");
  await fs.chmod(file, kind === "receipt" ? 0o644 : 0o755);
  await expect(ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection)).rejects.toThrow(/immutable|mode/i);
});

it("keeps runtime revocation sticky after store mode drift is restored", async () => {
  const { source, seed } = await fixture();
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  await fs.chmod(seed.store.root, 0o755);
  await expect(runtime.assertCurrent()).rejects.toThrow();
  await fs.chmod(seed.store.root, 0o555);
  await expect(runtime.assertCurrent()).rejects.toThrow();
});

it("allows unrelated sibling store entries without changing retained runtime custody", async () => {
  const { source, seed } = await fixture();
  await fs.chmod(seed.store.root, 0o700);
  const runtime = await ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection);
  await fs.mkdir(path.join(seed.store.root, "b".repeat(64)), { mode: 0o700 });
  await runtime.assertCurrent();
});

it.each([false, undefined])("requires actual true artifact verification instead of admitting %s", async result => {
  const { source, seed } = await fixture();
  const verification = vi.spyOn(ArtifactStore.prototype, "verify").mockResolvedValueOnce(result);
  await expect(ManagedHostRuntime.fromCatalog(seed.catalog, seed.store, source.selection)).rejects.toThrow(/artifact verification/);
  expect(verification).toHaveBeenCalledTimes(1);
});
