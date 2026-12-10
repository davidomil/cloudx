import fs from "node:fs/promises";
import path from "node:path";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { hashFile, sameFileIdentity } from "./artifact-file.mjs";
import { assert, canonicalJson, digestPattern, resolveComponentClosure, runtimeInventoryLimits } from "./manifest.mjs";
import { readHostAbi, readManagedRuntime, readPythonRuntime, verifyRuntimeInventory } from "./runtime-inventory.mjs";
import { ManagedHostNativeBridge } from "./managed-host-bridge.mjs";
import { sourceForCatalog } from "./managed-distribution-trust.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { OriginalInstallationLock, assertReceivedInstallationJournal, readOriginalManagedParent, assertOriginalManagedParent } from "./installation-lock.mjs";
import { readManagedCandidateProfile } from "./managed-candidate-profile.mjs";
import { observeManagedCandidateStorage } from "./managed-candidate-storage.mjs";
import { validateExecutionIdentity } from "./completion-proof.mjs";

const construction = Symbol("managed release source");
const nativeDependencies = ["libsystemd.so.0", "libc.so.6"];
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;

function originalObject(value, prototype, fields) {
  assert(value && Object.getPrototypeOf(value) === prototype &&
    Reflect.ownKeys(value).every(name => fields.includes(name) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, name), "value")),
  "An original concrete catalog or artifact store without callback overrides is required.");
}

function catalogTrust(catalog) {
  originalObject(catalog, ApprovedReleaseCatalog.prototype, ["directory", "platform", "keys"]);
  assert(catalog.keys instanceof Map && catalog.keys.size > 0, "An independent approved distribution keyring is required.");
  return Object.fromEntries([...catalog.keys].sort(([left], [right]) => left.localeCompare(right)).map(([name, key]) => {
    assert(typeof name === "string" && key?.asymmetricKeyType === "ed25519", "Only explicit Ed25519 distribution keys are accepted.");
    return [name, key.export({ format: "pem", type: "spki" })];
  }));
}

export function managedBootstrapComponents(manifest) {
  const entries = ["node", "host", "bootstrap", "installer", "managed-host-bridge"].map(name => {
    const entry = manifest.entrypoints?.[name];
    assert(entry && entry.args === undefined, "Managed startup requires exact Node, host, bootstrap, installer and bridge entries.");
    return entry.componentId;
  });
  assert(manifest.runtime && manifest.entrypoints["managed-host-bridge"].contract === "cloudx-managed-host-bridge-v2" &&
    manifest.components.some(component => component.id === "managed-startup-policy"),
  "Managed startup requires its bridge v2, shared runtime and signed candidate policy.");
  const digests = resolveComponentClosure(manifest, [...entries, "managed-startup-policy"]);
  return manifest.components.filter(component => digests.includes(component.digest));
}

export class ManagedReleaseSelection {
  #original;
  #catalog;
  #trust;
  #rootTrust;
  #selection;
  #approval;
  #identity;
  #manifest;

  constructor(token) {
    assert(token === construction, "Use the original signed catalog selection factory.");
  }

  static async fromCatalog(catalog, selection) {
    assert(plain(selection) && Object.keys(selection).join() === "digest" && digestPattern.test(selection.digest),
      "Managed startup requires one immutable approved digest.");
    const selected = new ManagedReleaseSelection(construction);
    selected.#original = catalog;
    selected.#trust = canonicalJson(catalogTrust(catalog));
    selected.#rootTrust = sourceForCatalog(catalog);
    selected.#catalog = selected.#rootTrust ? selected.#rootTrust.catalogAt(catalog.directory) :
      new ApprovedReleaseCatalog({ directory: catalog.directory, platform: catalog.platform, trustedKeys: JSON.parse(selected.#trust) });
    selected.#selection = Object.freeze({ digest: selection.digest });
    selected.#approval = path.join(selected.#catalog.directory, selected.#selection.digest.slice(7) + ".json");
    await selected.#assertTrust();
    selected.#identity = await fs.lstat(selected.#approval, { bigint: true });
    await selected.#assertTrust();
    await hashFile(selected.#approval, undefined, { maxBytes: 8 * 1024 * 1024 });
    await selected.#assertTrust();
    const resolved = await selected.#catalog.resolve(selected.#selection);
    await selected.#assertTrust();
    selected.#manifest = resolved.manifest;
    await selected.assertCurrent();
    return Object.freeze(selected);
  }

  get manifest() { return structuredClone(this.#manifest); }
  get approvedDigest() { return this.#selection.digest; }
  get approvalFile() { return this.#approval; }

  catalogAt(directory) {
    this.#assertCatalog();
    if (this.#rootTrust) return this.#rootTrust.catalogAt(directory);
    return new ApprovedReleaseCatalog({ directory, platform: this.#catalog.platform, trustedKeys: JSON.parse(this.#trust) });
  }

  #assertCatalog() {
    assert(this.#original.directory === this.#catalog.directory && this.#original.platform === this.#catalog.platform &&
      canonicalJson(catalogTrust(this.#original)) === this.#trust &&
      canonicalJson(catalogTrust(this.#catalog)) === this.#trust && sourceForCatalog(this.#original) === this.#rootTrust,
    "The original catalog or distribution trust changed.");
  }

  async #assertTrust() {
    this.#assertCatalog();
    if (this.#rootTrust) {
      await this.#rootTrust.assertCurrent();
      this.#assertCatalog();
    }
  }

  async assertCurrent() {
    await this.#assertTrust();
    const before = await fs.lstat(this.#approval, { bigint: true });
    await this.#assertTrust();
    assert(sameFileIdentity(this.#identity, before), "The original approval file identity changed.");
    await hashFile(this.#approval, undefined, { maxBytes: 8 * 1024 * 1024 });
    await this.#assertTrust();
    const current = await this.#catalog.resolve(this.#selection);
    await this.#assertTrust();
    const after = await fs.lstat(this.#approval, { bigint: true });
    await this.#assertTrust();
    assert(current.approvedDigest === this.approvedDigest && canonicalJson(current.manifest) === canonicalJson(this.#manifest) &&
      sameFileIdentity(this.#identity, after),
    "The retained signed release selection changed.");
  }
}

export function assertOriginalArtifactStore(store) {
  originalObject(store, ArtifactStore.prototype, ["root", "staging", "allowLocalSources", "downloadTimeoutMs"]);
  assert(typeof store.root === "string" && path.isAbsolute(store.root) && path.resolve(store.root) === store.root &&
    store.staging === path.join(store.root, ".staging"), "An exact original artifact store root is required.");
}

export class ManagedHostRuntime {
  #selection;
  #source;
  #root;
  #store;
  #manifest;
  #components;
  #python;
  #host;
  #required;
  #identities = new Map();
  #bridge;
  #failure;

  constructor(token) {
    assert(token === construction, "Managed runtime authority requires original signed catalog composition.");
  }

  static async fromCatalog(catalog, store, selection) {
    assertOriginalArtifactStore(store);
    const runtime = new ManagedHostRuntime(construction);
    runtime.#source = store;
    runtime.#root = store.root;
    runtime.#store = new ArtifactStore({ root: store.root });
    runtime.#selection = await ManagedReleaseSelection.fromCatalog(catalog, selection);
    const manifest = runtime.#manifest = runtime.#selection.manifest;
    runtime.#components = managedBootstrapComponents(manifest);
    for (const component of runtime.#components)
      assert(await runtime.#store.verify(runtime.#store.componentPath(component.digest), component) === true,
        "The retained runtime component did not pass artifact verification.");
    runtime.#python = readPythonRuntime((await readManagedRuntime(runtime.#store, manifest, manifest.runtime.python, runtimeInventoryLimits.python)).value);
    runtime.#host = readHostAbi((await readManagedRuntime(runtime.#store, manifest, manifest.runtime.hostAbi, runtimeInventoryLimits.hostAbi)).value);
    runtime.#required = [manifest.entrypoints.node, manifest.entrypoints["managed-host-bridge"],
      { componentId: manifest.runtime.python.componentId, path: runtime.#python.executable }]
      .map(({ componentId, path: file }) => ({ componentId, path: file }));
    await runtime.#verifyInventory();
    const addon = manifest.entrypoints["managed-host-bridge"];
    const dependencies = runtime.#host.elf.find(entry => canonicalJson(entry.file) === canonicalJson(runtime.#required[1]))?.needed;
    assert(dependencies && canonicalJson(dependencies.map(entry => entry.name).sort()) === canonicalJson([...nativeDependencies].sort()),
      "The managed bridge requires exactly its qualified systemd and libc dependency identities.");
    for (const component of runtime.#components) {
      const directory = runtime.#store.componentPath(component.digest);
      await runtime.#retain(directory);
      await runtime.#retain(path.join(directory, ".receipt.json"), { mode: 0o444n });
      for (const file of component.files) {
        let cursor = path.join(directory, file.path);
        while (cursor !== directory) {
          await runtime.#retain(cursor);
          cursor = path.dirname(cursor);
        }
      }
    }
    await runtime.#retain(runtime.#root);
    for (const entry of [...runtime.#host.files, ...runtime.#host.links, ...runtime.#host.directories])
      await runtime.#retain(entry.path, { external: true });
    const file = runtime.#resolve(addon);
    const component = manifest.components.find(component => component.id === addon.componentId);
    const digest = component.files.find(entry => entry.path === addon.path).digest;
    runtime.#bridge = new ManagedHostNativeBridge({ file, digest, verifyHostABI: async request => {
      assert(canonicalJson(request) === canonicalJson({ file, digest, platform: process.platform, architecture: process.arch,
        nodeApi: 8, dependencies: nativeDependencies }), "Native loading differs from the original managed runtime selection.");
      await runtime.assertCurrent();
      return Object.freeze({
        assertCurrent: () => runtime.assertCurrent(),
        verifyLoaded: async loaded => {
          try {
            assert(plain(loaded) && canonicalJson(Object.keys(loaded).sort()) === canonicalJson([...nativeDependencies].sort()),
              "Loaded native dependencies differ from the qualified bridge ABI.");
            for (const dependency of dependencies)
              assert(typeof loaded[dependency.name] === "string" && path.isAbsolute(loaded[dependency.name]) &&
                await fs.realpath(loaded[dependency.name]) === runtime.#resolve(dependency.file),
              "The actual dladdr library path differs from the qualified runtime dependency.");
            await runtime.assertCurrent();
          } catch (reason) {
            runtime.#failure = { reason };
            throw reason;
          }
        },
      });
    } });
    await runtime.assertCurrent();
    return Object.freeze(runtime);
  }

  #resolve(reference) {
    if (reference.hostPath) return reference.hostPath;
    const component = this.#manifest.components.find(component => component.id === reference.componentId);
    assert(component && this.#components.includes(component), "Native dependencies must stay inside the retained runtime closure.");
    return path.join(this.#store.componentPath(component.digest), reference.path);
  }

  async #retain(file, { mode, external = false } = {}) {
    if (this.#identities.has(file)) return;
    const identity = await fs.lstat(file, { bigint: true });
    if (file === this.#root)
      assert(identity.isDirectory() && identity.uid === BigInt(process.getuid()) && !(identity.mode & 0o022n) && await fs.realpath(file) === file,
        "The managed runtime store must remain a canonical owned private directory.");
    else if (!external)
      assert(identity.uid === BigInt(process.getuid()) && await fs.realpath(file) === file &&
        (identity.isDirectory() ? (identity.mode & 0o7777n) === 0o555n : identity.isFile() && identity.nlink === 1n &&
          [0o444n, 0o555n].includes(identity.mode & 0o7777n)) &&
        (mode === undefined || (identity.mode & 0o7777n) === mode),
      "Retained managed runtime directories, receipts and files require their immutable modes.");
    this.#identities.set(file, identity);
  }

  async #verifyInventory() {
    await verifyRuntimeInventory(this.#store, this.#manifest, this.#components.map(component => component.digest),
      this.#manifest.runtime.python, this.#python, this.#host, this.#required);
  }

  bridge() {
    if (this.#failure) throw this.#failure.reason;
    return this.#bridge;
  }

  async assertSelection(store, selection) {
    assertOriginalArtifactStore(store);
    assert(store === this.#source, "Managed runtime admission requires the original source store object.");
    assert(plain(selection) && Object.keys(selection).join() === "digest" && digestPattern.test(selection.digest) &&
      selection.digest === this.#selection.approvedDigest, "Managed runtime admission requires its exact closed approved digest selection.");
    await this.assertCurrent();
  }

  async assertCurrent() {
    if (this.#failure) throw this.#failure.reason;
    try {
      assertOriginalArtifactStore(this.#source);
      assert(this.#source.root === this.#root, "The original runtime store root changed.");
      await this.#selection.assertCurrent();
      for (const [file, identity] of this.#identities)
        assert(this.#sameIdentity(file, identity, await fs.lstat(file, { bigint: true })), "The retained managed runtime identity changed.");
      for (const component of this.#components)
        assert(await this.#store.verify(this.#store.componentPath(component.digest), component) === true,
          "The retained runtime component did not pass artifact verification.");
      await this.#verifyInventory();
      for (const [file, identity] of this.#identities)
        assert(this.#sameIdentity(file, identity, await fs.lstat(file, { bigint: true })), "The retained runtime changed during verification.");
      await this.#selection.assertCurrent();
    } catch (reason) {
      this.#failure = { reason };
      throw reason;
    }
  }

  #sameIdentity(file, before, after) {
    return file === this.#root ? after.isDirectory() && ["dev", "ino", "uid", "gid", "mode"].every(name => before[name] === after[name]) : sameFileIdentity(before, after);
  }

  #receivedProfileCheckpoint(custody, journal) {
    assertReceivedInstallationJournal(custody, journal);
    return journal.readExisting(state => {
      ReleaseJournal.prototype.assertOriginalMutator.call(journal, state);
      const transfer = state.handoffs["original-bootstrap"];
      const operation = state.operations[transfer?.operationId];
      assert(journal.root === custody.root && this.#root === path.join(custody.root, "artifacts") &&
        transfer?.schema === 1 && transfer.kind === "original-bootstrap" &&
        ["helper-custody", "selection-committed", "ownership-committed"].includes(transfer.stage) &&
        transfer.bootstrap?.topology === "managed-service-child" && transfer.bootstrap.manifestDigest === this.#selection.approvedDigest &&
        operation?.attempt === transfer.attempt && operation.manifestDigest === this.#selection.approvedDigest &&
        canonicalJson(operation.manifest) === canonicalJson(this.#manifest) &&
        canonicalJson(transfer.helper?.identity) === canonicalJson(custody.identity) &&
        canonicalJson(transfer.mutator?.identity) === canonicalJson(custody.identity),
      "Received host storage requires its original delegated startup and complete installed signed manifest.");
      const leaseId = `bootstrap:${transfer.transferId}`;
      const lease = state.leases[leaseId];
      const closure = managedBootstrapComponents(this.#manifest).map(component => component.digest);
      assert(Array.isArray(transfer.selected?.components) && Array.isArray(transfer.bootstrap.components) &&
        transfer.selected.components.every(component => digestPattern.test(component)) &&
        (transfer.previous === null || Array.isArray(transfer.previous?.components)),
      "Received host storage requires its complete reserved component roots.");
      const required = [...new Set([...(transfer.previous?.components ?? []), ...transfer.selected.components, ...closure])].sort();
      validateExecutionIdentity(transfer.bootstrap.execution);
      const execution = transfer.bootstrap.execution;
      assert(lease?.id === leaseId && lease.kind === "pending" && Array.isArray(lease.components) &&
        canonicalJson([...lease.components].sort()) === canonicalJson(required) &&
        canonicalJson([...transfer.bootstrap.components].sort()) === canonicalJson([...closure].sort()) &&
        canonicalJson(lease.consumer) === canonicalJson({ type: "bootstrap-transfer", operationId: transfer.operationId,
          attempt: transfer.attempt, transferId: transfer.transferId }) &&
        canonicalJson(lease.execution) === canonicalJson(execution) && execution.owner.kind === "installation" &&
        execution.owner.hostInstanceId === transfer.ownerHostInstanceId && execution.owner.operationId === transfer.operationId &&
        execution.owner.attemptId === transfer.attempt && execution.bootId === custody.identity.processIdentity.split(":")[0] &&
        execution.pidNamespace === custody.identity.pidNamespace,
      "Received host storage requires its exact complete pending bootstrap dependency lease.");
      return canonicalJson({ transfer, manifest: operation.manifest, lease });
    });
  }

  async executionProfileForHost(input) {
    assert(arguments.length === 1 && input && Object.getPrototypeOf(input) === Object.prototype &&
      Reflect.ownKeys(input).length === 2 && ["custody", "journal"].every(name =>
        Object.hasOwn(input, name) && Object.hasOwn(Object.getOwnPropertyDescriptor(input, name), "value")),
    "Received host profile requires only the closed original custody and journal source.");
    const { custody, journal } = input;
    const checkpoint = this.#receivedProfileCheckpoint(custody, journal);
    const parent = await readOriginalManagedParent(custody, journal);
    const current = () => {
      assertOriginalManagedParent(custody, journal, parent);
      assert(this.#receivedProfileCheckpoint(custody, journal) === checkpoint,
        "The original received host profile checkpoint changed during storage observation.");
    };
    current();
    await OriginalInstallationLock.prototype.assertCurrent.call(custody);
    current();
    await this.assertCurrent();
    current();
    const component = this.#manifest.components.find(entry => entry.id === "managed-startup-policy");
    const declaration = component.files.find(file => file.path === "candidate-profile.json");
    assert(declaration?.mode === 0o444 && declaration.size <= 65536, "A bounded immutable installed signed candidate policy is required.");
    const { bytes } = await hashFile(this.#resolve({ componentId: component.id, path: declaration.path }), declaration,
      { capture: true, immutable: true });
    current();
    const template = readManagedCandidateProfile(bytes, this.#manifest);
    const profile = await observeManagedCandidateStorage(custody.root, template);
    current();
    await OriginalInstallationLock.prototype.assertCurrent.call(custody);
    current();
    await this.assertCurrent();
    current();
    return profile;
  }
}
