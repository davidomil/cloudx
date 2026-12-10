import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ArtifactStore } from "./artifact-store.mjs";
import { hashFile, sameFileIdentity } from "./artifact-file.mjs";
import { artifactFilename, assert, canonicalJson } from "./manifest.mjs";
import { syncDirectory } from "./journal.mjs";
import { ManagedHostRuntime, ManagedReleaseSelection, assertOriginalArtifactStore, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { assertManagedInstallerCustody } from "./managed-host-installer.mjs";
import { validateExecutionProfile } from "./validation.mjs";
import { readManagedMountInfo } from "./managed-storage-observation.mjs";

const construction = Symbol("managed startup seed");
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const closed = (value, fields) => plain(value) && Object.keys(value).sort().join() === [...fields].sort().join();
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
const absolute = value => typeof value === "string" && !value.includes("\0") && path.isAbsolute(value) && path.resolve(value) === value;
const profileLimits = {
  memoryBytes: [16 * 1024 * 1024, 4 * 1024 ** 3], maxProcesses: [2, 1024], cpuQuotaPercent: [1, 100],
  cpuTimeMs: [1, 300000], wallTimeMs: [1, 300000], stopTimeoutMs: [1, 30000], fixtureBytes: [4096, 1024 ** 3],
  fixtureInodes: [8, 65536], maxOutputBytes: [1, 1024 ** 2], ioReadBytes: [1, 1024 ** 3], ioWriteBytes: [1, 1024 ** 3],
  ioBytesPerSecond: [1, 1024 ** 3], ioOperationsPerSecond: [1, 100000], pollIntervalMs: [1, 1000],
};

async function ownedDirectory(directory, immutable = false) {
  assert(absolute(directory) && await fs.realpath(directory) === directory, "Seed directories must be exact canonical paths without links.");
  const info = await fs.lstat(directory, { bigint: true });
  assert(info.isDirectory() && info.uid === BigInt(process.getuid()) && !(info.mode & 0o022n) &&
    (!immutable || (info.mode & 0o7777n) === 0o555n), "Seed directories must be owned and trusted; published seeds must be immutable.");
  return info;
}

async function durableFile(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function copyPayload(source, destination, expected) {
  const before = await fs.lstat(source, { bigint: true });
  await hashFile(source, expected);
  await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
  await fs.chmod(destination, 0o444);
  await hashFile(destination, { ...expected, mode: 0o444 }, { immutable: true });
  await durableFile(destination);
  assert(sameFileIdentity(before, await fs.lstat(source, { bigint: true })), "The original distribution payload identity changed during copying.");
}

async function seal(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await seal(file);
    else {
      assert(entry.isFile(), "Seed publication refuses links and special files.");
      const info = await fs.lstat(file);
      assert([0o444, 0o555].includes(info.mode & 0o7777), "Seed files must already have their immutable declared mode.");
      await durableFile(file);
    }
  }
  await fs.chmod(directory, 0o555);
  await syncDirectory(directory);
}

function deviceId(value) {
  const major = ((value & 0xfff00n) >> 8n) | ((value & 0xfffff00000000000n) >> 32n);
  const minor = (value & 0xffn) | ((value & 0xffffff00000n) >> 12n);
  return `${major}:${minor}`;
}

export class ManagedStartupSeed {
  #directory;
  #selected;
  #catalog;
  #store;
  #runtime;
  #identities = new Map();
  #failure;

  constructor(token) { assert(token === construction, "Reopen an independently authenticated immutable startup seed."); }

  static async publish(input) {
    assert(closed(input, ["catalog", "distributionDirectory", "destinationDirectory", "selection"]), "Seed publication requires its explicit catalog, local distribution, absent destination and digest.");
    const { catalog, distributionDirectory, destinationDirectory, selection } = input;
    await ownedDirectory(distributionDirectory);
    assert(absolute(destinationDirectory) && !inside(destinationDirectory, distributionDirectory) && !inside(distributionDirectory, destinationDirectory),
      "Publish the seed at an exact separate immutable digest directory.");
    const parent = path.dirname(destinationDirectory);
    const parentIdentity = await ownedDirectory(parent);
    const selected = await ManagedReleaseSelection.fromCatalog(catalog, selection);
    assert(path.basename(destinationDirectory) === selected.approvedDigest.slice(7), "The seed directory must name the exact approved digest.");
    const manifest = selected.manifest;
    const components = managedBootstrapComponents(manifest);
    const sources = [];
    for (const component of manifest.components) {
      const file = path.join(distributionDirectory, artifactFilename(component));
      const identity = await fs.lstat(file, { bigint: true });
      await hashFile(file, component);
      sources.push({ file, component, identity });
    }
    const approval = await hashFile(selected.approvalFile, undefined, { maxBytes: 8 * 1024 * 1024 });
    const capacity = await fs.statfs(parent, { bigint: true });
    const payloadBytes = manifest.components.reduce((sum, component) => sum + BigInt(component.size), BigInt(approval.size));
    const expandedBytes = components.reduce((sum, component) => sum + BigInt(component.installedBytes) + 4096n * BigInt(component.inodes), 0n);
    const requiredBytes = payloadBytes + 2n * expandedBytes + components.reduce((sum, component) => sum + BigInt(component.size), 0n) + 65536n;
    const requiredInodes = BigInt(manifest.components.length + 8) + 2n * components.reduce((sum, component) => sum + BigInt(component.inodes), 0n);
    assert(capacity.bavail * capacity.bsize >= requiredBytes && capacity.ffree >= requiredInodes, "Insufficient separately accounted seed payload, expansion and staging capacity.");
    await selected.assertCurrent();
    await fs.mkdir(destinationDirectory, { mode: 0o700 });
    const original = await ownedDirectory(destinationDirectory);
    await syncDirectory(parent);
    for (const name of ["approvals", "payloads", "artifacts"]) await fs.mkdir(path.join(destinationDirectory, name), { mode: 0o700 });
    await copyPayload(selected.approvalFile, path.join(destinationDirectory, "approvals", path.basename(selected.approvalFile)), approval);
    for (const source of sources) await copyPayload(source.file, path.join(destinationDirectory, "payloads", artifactFilename(source.component)), source.component);
    const store = new ArtifactStore({ root: path.join(destinationDirectory, "artifacts"), allowLocalSources: true });
    const transports = components.map(component => ({ ...component, source: { ...component.source,
      url: pathToFileURL(path.join(destinationDirectory, "payloads", artifactFilename(component))).href } }));
    await store.admit(transports, manifest.budgets);
    const attempt = randomUUID();
    for (const component of transports) await store.install(component, { attempt });
    for (const component of components)
      assert(await store.verify(store.componentPath(component.digest), component) === true, "The expanded seed component did not pass artifact verification.");
    const seedCatalog = selected.catalogAt(path.join(destinationDirectory, "approvals"));
    const runtime = await ManagedHostRuntime.fromCatalog(seedCatalog, store, selection);
    await runtime.assertCurrent();
    const staged = new ManagedStartupSeed(construction);
    staged.#directory = destinationDirectory;
    staged.#selected = selected;
    staged.#store = store;
    await staged.profileTemplate();
    for (const source of sources)
      assert(sameFileIdentity(source.identity, await fs.lstat(source.file, { bigint: true })), "Distribution payload identity changed during seed publication.");
    await selected.assertCurrent();
    const current = await ownedDirectory(destinationDirectory);
    const currentParent = await ownedDirectory(parent);
    assert(original.ino === current.ino && original.dev === current.dev && parentIdentity.ino === currentParent.ino && parentIdentity.dev === currentParent.dev,
      "The original exclusive publication directory or its parent changed.");
    await seal(destinationDirectory);
    await syncDirectory(parent);
    const seed = await ManagedStartupSeed.open({ catalog: seedCatalog, seedDirectory: destinationDirectory, selection });
    await seed.assertCurrent();
    return Object.freeze({ seedDirectory: destinationDirectory, approvedDigest: selected.approvedDigest });
  }

  static async open(input) {
    assert(closed(input, ["catalog", "seedDirectory", "selection"]), "Seed reopening requires its independent catalog and exact immutable directory/digest.");
    const { catalog, seedDirectory, selection } = input;
    await ownedDirectory(seedDirectory, true);
    assert(catalog?.directory === path.join(seedDirectory, "approvals"), "Seed trust must resolve the original approval at the seed's exact catalog directory.");
    const seed = new ManagedStartupSeed(construction);
    seed.#directory = seedDirectory;
    seed.#catalog = catalog;
    seed.#selected = await ManagedReleaseSelection.fromCatalog(catalog, selection);
    assert(path.basename(seedDirectory) === seed.approvedDigest.slice(7), "Seed directory differs from its approved digest.");
    seed.#store = new ArtifactStore({ root: path.join(seedDirectory, "artifacts") });
    await seed.#verify();
    const retain = async directory => {
      await ownedDirectory(directory, true);
      seed.#identities.set(directory, await fs.lstat(directory, { bigint: true }));
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) await retain(file);
        else {
          const info = await fs.lstat(file, { bigint: true });
          assert(entry.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()) && [0o444n, 0o555n].includes(info.mode & 0o7777n),
            "Published seed inventory must contain only immutable owned regular singly-linked files.");
          seed.#identities.set(file, info);
        }
      }
    };
    await retain(seedDirectory);
    seed.#runtime = await ManagedHostRuntime.fromCatalog(catalog, seed.#store, selection);
    await seed.profileTemplate();
    await seed.assertCurrent();
    return Object.freeze(seed);
  }

  get directory() { return this.#directory; }
  get approvedDigest() { return this.#selected.approvedDigest; }
  get catalog() { return this.#catalog; }
  get store() { return this.#store; }

  async #verify() {
    await this.#selected.assertCurrent();
    const manifest = this.#selected.manifest;
    const exact = async (directory, names) => assert(canonicalJson((await fs.readdir(directory)).sort()) === canonicalJson([...names].sort()),
      "The immutable seed contains missing or undeclared entries.");
    await exact(this.#directory, ["approvals", "payloads", "artifacts"]);
    await exact(path.join(this.#directory, "approvals"), [this.approvedDigest.slice(7) + ".json"]);
    await exact(path.join(this.#directory, "payloads"), manifest.components.map(artifactFilename));
    const components = managedBootstrapComponents(manifest);
    await exact(this.#store.root, [".staging", ...components.map(component => component.digest.slice(7))]);
    await exact(path.join(this.#store.root, ".staging"), []);
    for (const component of manifest.components)
      await hashFile(path.join(this.#directory, "payloads", artifactFilename(component)), { ...component, mode: 0o444 }, { immutable: true });
    for (const component of components)
      assert(await this.#store.verify(this.#store.componentPath(component.digest), component) === true, "The retained seed component did not pass artifact verification.");
  }

  async assertCurrent() {
    if (this.#failure) throw this.#failure.reason;
    try {
      assertOriginalArtifactStore(this.#store);
      assert(this.#store.root === path.join(this.#directory, "artifacts"), "The original seed store root changed.");
      for (const [file, identity] of this.#identities)
        assert(sameFileIdentity(identity, await fs.lstat(file, { bigint: true })), "The retained original seed identity changed.");
      await this.#verify();
      await this.#runtime.assertCurrent();
      for (const [file, identity] of this.#identities)
        assert(sameFileIdentity(identity, await fs.lstat(file, { bigint: true })), "The original seed changed during verification.");
    } catch (reason) {
      this.#failure = { reason };
      throw reason;
    }
  }

  async profileTemplate() {
    const component = this.#selected.manifest.components.find(component => component.id === "managed-startup-policy");
    const declaration = component.files.find(file => file.path === "candidate-profile.json");
    assert(declaration?.mode === 0o444 && declaration.size <= 65536, "A bounded immutable signed candidate profile template is required.");
    const { bytes } = await hashFile(path.join(this.#store.componentPath(component.digest), declaration.path), declaration, { capture: true, immutable: true });
    let template;
    try { template = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new Error("Signed candidate profile template is not valid bounded JSON."); }
    assert(closed(template, ["schema", "kind", "profile"]) && template.schema === 1 && template.kind === "managed-candidate-profile" &&
      closed(template.profile, [...Object.keys(profileLimits), "id", "rootfsComponentId", "rootfsDigest", "pythonPath", "runnerPath"]),
    "The signed candidate template must be closed and cannot supply caller I/O device authority.");
    for (const [name, [minimum, maximum]] of Object.entries(profileLimits))
      assert(Number.isSafeInteger(template.profile[name]) && template.profile[name] >= minimum && template.profile[name] <= maximum,
        "The signed candidate profile exceeds a finite execution budget.");
    assert([template.profile.id, template.profile.rootfsComponentId].every(value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) &&
      [template.profile.pythonPath, template.profile.runnerPath].every(value => typeof value === "string" && /^\/[A-Za-z0-9/_.-]+$/.test(value) && path.resolve(value) === value) &&
      template.profile.pythonPath !== template.profile.runnerPath, "The signed candidate profile must name exact managed interpreter and supervisor paths.");
    const rootfs = this.#selected.manifest.components.find(component => component.id === template.profile.rootfsComponentId);
    assert(rootfs?.digest === template.profile.rootfsDigest && rootfs.dependencies.length === 0,
      "The signed finite profile must name the exact dependency-free selected rootfs.");
    assert(rootfs.files.some(file => file.path === template.profile.pythonPath.slice(1) && file.mode === 0o555) &&
      rootfs.files.some(file => file.path === template.profile.runnerPath.slice(1)), "The signed candidate profile lacks its managed interpreter or supervisor.");
    return template;
  }

  async executionProfile(allocation) {
    assert(allocation?.grant && allocation?.custody, "An original managed allocation is required before storage admission.");
    const { grant, custody } = allocation;
    await assertManagedInstallerCustody(grant, { root: grant.root, custody });
    await this.assertCurrent();
    const root = grant.root;
    assert(!inside(root, this.#directory) && !inside(this.#directory, root), "The immutable seed must stay outside the original installation root.");
    const before = await fs.lstat(root, { bigint: true });
    const mountBytes = await readManagedMountInfo();
    const mount = mountBytes.toString("utf8").trim().split("\n").map(line => {
      const [source, filesystem] = line.split(" - ");
      const fields = source.split(" ");
      return { id: fields[2], directory: fields[4], type: filesystem?.split(" ")[0] };
    }).filter(entry => inside(root, entry.directory)).sort((left, right) => right.directory.length - left.directory.length)[0];
    assert(mount && ["ext4", "xfs"].includes(mount.type) && mount.id === deviceId(before.dev),
      "Managed candidate storage requires a directly accounted ext4/xfs block filesystem.");
    const device = await fs.realpath(`/dev/block/${mount.id}`);
    const info = await fs.lstat(device, { bigint: true });
    assert(device.startsWith("/dev/") && info.isBlockDevice() && info.uid === 0n && deviceId(info.rdev) === mount.id,
      "The observed candidate block device is not an exact root-owned device.");
    const template = await this.profileTemplate();
    const profile = validateExecutionProfile({ ...template.profile, ioDevices: [{ path: device, id: mount.id }] });
    assert(sameFileIdentity(before, await fs.lstat(root, { bigint: true })), "Original storage changed during candidate profile admission.");
    await assertManagedInstallerCustody(grant, { root, custody });
    await this.assertCurrent();
    return profile;
  }

  async install(component, input) {
    assert(closed(input, ["target", "custody", "attempt"]) && input.custody instanceof OriginalInstallationLock &&
      Object.getPrototypeOf(input.custody) === OriginalInstallationLock.prototype &&
      ["root", "identity", "assertCurrent", "assertHeld"].every(name => !Object.hasOwn(input.custody, name)) &&
      typeof input.attempt === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.attempt),
    "Offline seed import requires original installation custody and an exact owned staging attempt.");
    const { target, custody, attempt } = input;
    assertOriginalArtifactStore(target);
    assert(target.root === path.join(custody.root, "artifacts") && !inside(target.root, this.#directory) && !inside(this.#directory, custody.root),
      "Offline payload import is restricted to the original lock's installation artifact store.");
    await OriginalInstallationLock.prototype.assertCurrent.call(custody);
    const original = this.#selected.manifest.components.find(entry => canonicalJson(entry) === canonicalJson(component));
    assert(original, "Offline import requires the exact original signed component descriptor.");
    await this.assertCurrent();
    const transport = { ...original, source: { ...original.source,
      url: pathToFileURL(path.join(this.#directory, "payloads", artifactFilename(original))).href } };
    const store = new ArtifactStore({ root: target.root, allowLocalSources: true });
    const directory = await store.install(transport, { attempt });
    assert(await store.verify(directory, original) === true, "The offline imported component did not pass artifact verification.");
    await OriginalInstallationLock.prototype.assertCurrent.call(custody);
    await this.assertCurrent();
    return directory;
  }
}
