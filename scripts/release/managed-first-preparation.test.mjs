import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { ManagedHostInstaller } from "./managed-host-installer.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { artifactFilename, canonicalJson } from "./manifest.mjs";
import { modeledPlacement } from "./fixtures/managed-placement-source.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const resources = [];
const validationBoundary = "Deliberate inert candidate-validation boundary; no candidate was executed.";
afterEach(async () => {
  vi.restoreAllMocks();
  for (const resource of resources.splice(0).reverse()) {
    if (resource.custody) {
      resource.custody.revokeAfterDelegation();
      await resource.custody.closeDelegatedCopy();
    }
    if (resource.directory) await removeManagedSeedFixture(resource.directory);
  }
});

async function fixture({ initialize = true, change = () => {} } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-first-"));
  resources.push({ directory });
  const source = await managedSeedFixture(directory);
  await ManagedStartupSeed.publish({ catalog: source.catalog, distributionDirectory: source.distributionDirectory,
    destinationDirectory: source.destinationDirectory, selection: source.selection });
  const seed = await ManagedStartupSeed.open({ catalog: source.catalogAt(path.join(source.destinationDirectory, "approvals")),
    seedDirectory: source.destinationDirectory, selection: source.selection });
  const root = path.join(directory, "installation");
  const observed = await modeledPlacement();
  const allocation = await ManagedHostInstaller.allocate({ root, domains: ["main"], hostInstanceId: randomUUID(),
    placement: observed.placement, invocation: observed.invocation });
  resources.push(allocation);
  const configuration = { schema: 2, seedDirectory: source.destinationDirectory,
    host: { root, socketPath: path.join(root, "control.sock"), approvalDirectory: path.join(root, "approvals"),
      roleConfigurations: { broker: { endpoint: path.join(root, "broker.sock"), env: { CLOUDX_DATA_DIR: path.join(root, "data") } },
        lifecycle: { endpoint: path.join(root, "lifecycle.sock"), env: { CLOUDX_DATA_DIR: path.join(root, "data") } },
        web: { endpoint: path.join(root, "web.sock"), env: {}, assets: { componentId: "core", path: "dist" } } },
      ingress: { host: "127.0.0.1", port: 8484, trustedOrigins: ["http://127.0.0.1:8484"] } },
    firstInstall: { operationId: "first-managed", domains: ["main"], selection: source.selection } };
  change(configuration);
  const file = path.join(directory, "startup.json");
  await fs.writeFile(file, canonicalJson(configuration), { mode: 0o600 });
  const startup = await ManagedStartupConfig.read(file);
  const journal = new ReleaseJournal(root);
  journal.bindOriginalMutator(allocation.custody, { epoch: 0 });
  const store = new ArtifactStore({ root: path.join(root, "artifacts") });
  const candidate = vi.fn(async () => { throw Error(validationBoundary); });
  const owner = new InstallationOwner({ journal, store, bootstrapConfigurationFile: file, validateCandidate: candidate });
  owner.bindBootstrapCustody(allocation.custody);
  if (initialize) await owner.initializeManagedBootstrapInstaller(allocation.grant);
  if (initialize) await journal.withTransaction(state => {
    state.leases["unknown-work"] = { id: "unknown-work", kind: "unknown-hold", components: [source.manifest.components[0].digest], consumer: { retain: true } };
    state.handoffs["unknown-evidence"] = { retain: "unrecognized work must survive" };
  });
  const before = JSON.parse(canonicalJson(await journal.read()));
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw Error("Unexpected network effect."); });
  return { ...source, ...observed, directory, root, allocation, seed, startup, journal, store, candidate, owner, before, network };
}

const prepare = source => source.owner.prepareManagedFirstInstall({ startup: source.startup, seed: source.seed });
function assertHeldEvidence(source, state) {
  expect(state.leases["unknown-work"]).toEqual(source.before.leases["unknown-work"]);
  expect(state.handoffs["unknown-evidence"]).toEqual(source.before.handoffs["unknown-evidence"]);
  expect(state.active).toBeNull();
  source.allocation.custody.assertHeld();
  expect(source.network).not.toHaveBeenCalled();
}
function assertPreparedLease(source, state) {
  const operation = state.operations["first-managed"];
  expect(operation).toMatchObject({ id: "first-managed", manifestDigest: source.digest, manifest: source.manifest,
    expectedGeneration: 0, requestSelection: source.selection, intent: "prepare", previous: null });
  expect(state.leases["prepared:first-managed"]).toEqual({ id: "prepared:first-managed", kind: "prepared",
    components: source.manifest.components.map(component => component.digest), consumer: { operationId: "first-managed" } });
  assertHeldEvidence(source, state);
}

it("refuses an occupied preparation lease ID and preserves its original SQL-backed protected digest", async () => {
  const source = await fixture();
  const protectedLease = { id: "prepared:first-managed", kind: "unknown-hold",
    components: ["sha256:" + "e".repeat(64)], consumer: { retain: "unrecognized original work" } };
  await source.journal.withTransaction(state => { state.leases[protectedLease.id] = protectedLease; });
  expect(dependencyRoots(await source.journal.read()).has(protectedLease.components[0])).toBe(true);
  const install = vi.spyOn(ManagedStartupSeed.prototype, "install");
  await expect(prepare(source)).rejects.toThrow(/existing.*lease|occupied|replac/i);
  const state = await source.journal.read();
  expect(dependencyRoots(state).has(protectedLease.components[0])).toBe(true);
  expect(state.leases[protectedLease.id]).toEqual(protectedLease);
  expect(state.operations["first-managed"]).toBeUndefined();
  expect(install).not.toHaveBeenCalled();
  expect(source.candidate).not.toHaveBeenCalled();
  assertHeldEvidence(source, state);
});

it("imports actual signed missing bytes only after the original operation and complete lease, then stops without candidate success", async () => {
  const source = await fixture();
  const imported = [];
  const install = ManagedStartupSeed.prototype.install;
  vi.spyOn(ManagedStartupSeed.prototype, "install").mockImplementation(async function(component, input) {
    expect(this).toBe(source.seed);
    expect(input.target).toBe(source.store);
    expect(input.custody).toBe(source.allocation.custody);
    const state = await source.journal.read();
    assertPreparedLease(source, state);
    expect(input.attempt).toBe(state.operations["first-managed"].attempt);
    imported.push(component.digest);
    return install.call(this, component, input);
  });
  await expect(prepare(source)).rejects.toThrow(validationBoundary);
  expect(imported).toEqual(source.manifest.components.map(component => component.digest));
  expect(source.candidate).toHaveBeenCalledTimes(1);
  for (const component of source.manifest.components)
    expect(await source.store.verify(source.store.componentPath(component.digest), component)).toBe(true);
  const state = await source.journal.read();
  assertPreparedLease(source, state);
  expect(state.operations["first-managed"]).toMatchObject({ stage: "verifying", preparationProducerClosed: true, receipt: null });
});

it("uses actual store admission to skip an already verified component, not a second download", async () => {
  const source = await fixture();
  const component = source.manifest.components[0];
  const admit = source.store.admit;
  vi.spyOn(ArtifactStore.prototype, "admit").mockImplementation(async function(components, budgets) {
    assertPreparedLease(source, await source.journal.read());
    await source.seed.install(component, { target: source.store, custody: source.allocation.custody,
      attempt: (await source.journal.read()).operations["first-managed"].attempt });
    return admit.call(this, components, budgets);
  });
  const install = vi.spyOn(ManagedStartupSeed.prototype, "install");
  await expect(prepare(source)).rejects.toThrow(validationBoundary);
  expect(install.mock.calls.filter(([current]) => current.digest === component.digest)).toHaveLength(1);
  expect(install).toHaveBeenCalledTimes(source.manifest.components.length);
});

it.each(["missing", "empty", "consumer", "manifest"])("refuses %s preparation protection at admission without importing", async kind => {
  const source = await fixture();
  const admit = ArtifactStore.prototype.admit;
  vi.spyOn(ArtifactStore.prototype, "admit").mockImplementation(async function(...input) {
    const result = await admit.apply(this, input);
    await source.journal.withTransaction(state => {
      const lease = state.leases["prepared:first-managed"];
      if (kind === "missing") delete state.leases[lease.id];
      if (kind === "empty") lease.components = [];
      if (kind === "consumer") lease.consumer = { operationId: "foreign" };
      if (kind === "manifest") state.operations["first-managed"].manifest.release = "foreign";
    });
    return result;
  });
  const install = vi.spyOn(ManagedStartupSeed.prototype, "install");
  await expect(prepare(source)).rejects.toThrow(/preparation|lease|manifest/i);
  expect(install).not.toHaveBeenCalled();
  expect(source.candidate).not.toHaveBeenCalled();
  assertHeldEvidence(source, await source.journal.read());
});

it.each(["json-startup", "clone-startup", "clone-seed", "extra", "hidden-extra", "getter"])("rejects %s instead of reconstructing source authority", async kind => {
  const source = await fixture();
  const input = { startup: source.startup, seed: source.seed };
  if (kind === "json-startup") input.startup = structuredClone(source.startup.configuration);
  if (kind === "clone-startup") input.startup = Object.freeze(Object.create(ManagedStartupConfig.prototype));
  if (kind === "clone-seed") input.seed = Object.freeze(Object.create(ManagedStartupSeed.prototype));
  if (kind === "extra") input.approved = true;
  if (kind === "hidden-extra") Object.defineProperty(input, "approved", { value: true });
  if (kind === "getter") Object.defineProperty(input, "seed", { get() { throw Error("Do not evaluate caller authority getters."); } });
  await expect(source.owner.prepareManagedFirstInstall(input)).rejects.toThrow();
  expect(await source.journal.read()).toEqual(source.before);
  expect(source.candidate).not.toHaveBeenCalled();
});

it.each(["domains", "selection", "root", "seed-directory"])("rejects a genuine retained descriptor with foreign %s", async kind => {
  const source = await fixture({ change(configuration) {
    if (kind === "domains") configuration.firstInstall.domains = ["foreign"];
    if (kind === "selection") {
      configuration.firstInstall.selection = { digest: "sha256:" + "e".repeat(64) };
      configuration.seedDirectory = path.join(path.dirname(configuration.seedDirectory), "e".repeat(64));
    }
    if (kind === "root") {
      const previous = configuration.host.root;
      configuration.host = JSON.parse(JSON.stringify(configuration.host).replaceAll(previous, previous + "-foreign"));
    }
    if (kind === "seed-directory") configuration.seedDirectory = path.join(path.dirname(configuration.seedDirectory), "elsewhere", configuration.firstInstall.selection.digest.slice(7));
  } });
  await expect(prepare(source)).rejects.toThrow(/managed|descriptor|seed|installation|selection/i);
  expect(await source.journal.read()).toEqual(source.before);
  expect(source.candidate).not.toHaveBeenCalled();
});

it("requires the consumed original allocator and private journal, not just an acquired lock", async () => {
  const source = await fixture({ initialize: false });
  await expect(prepare(source)).rejects.toThrow(/original|initializ|installer/i);
  expect(await source.journal.read()).toEqual(source.before);
});

it("refuses a genuine seed belonging to another signed allocation", async () => {
  const source = await fixture();
  const foreign = await fixture();
  await expect(source.owner.prepareManagedFirstInstall({ startup: source.startup, seed: foreign.seed })).rejects.toThrow(/seed|selection/i);
  expect(await source.journal.read()).toEqual(source.before);
  expect(source.candidate).not.toHaveBeenCalled();
});

it("rejects a byte-identical descriptor at a different retained file", async () => {
  const source = await fixture();
  const copy = path.join(source.directory, "copied-startup.json");
  await fs.writeFile(copy, canonicalJson(source.startup.configuration), { mode: 0o600 });
  const startup = await ManagedStartupConfig.read(copy);
  await expect(source.owner.prepareManagedFirstInstall({ startup, seed: source.seed })).rejects.toThrow(/descriptor/i);
  expect(await source.journal.read()).toEqual(source.before);
});

it.each(["descriptor", "seed"])("rejects retained %s byte drift before any admission", async kind => {
  const source = await fixture();
  if (kind === "descriptor") await fs.appendFile(source.startup.file, " ");
  else {
    const file = path.join(source.seed.directory, "payloads", artifactFilename(source.manifest.components[0]));
    await fs.chmod(file, 0o644);
    await fs.appendFile(file, "changed");
  }
  await expect(prepare(source)).rejects.toThrow();
  expect(await source.journal.read()).toEqual(source.before);
  expect(source.candidate).not.toHaveBeenCalled();
});

it("never replays an existing operation even when its approved request matches", async () => {
  const source = await fixture();
  await source.journal.withTransaction(state => {
    state.operations["first-managed"] = { id: "first-managed", intent: "prepare", manifestDigest: source.digest,
      expectedGeneration: 0, requestSelection: source.selection, stage: "failed", manifest: source.manifest };
  });
  const before = canonicalJson(await source.journal.read());
  await expect(prepare(source)).rejects.toThrow(/replay|existing/i);
  expect(canonicalJson(await source.journal.read())).toBe(before);
});

it("rejects a foreign installation store before admission", async () => {
  const source = await fixture();
  source.owner.store = new ArtifactStore({ root: path.join(source.directory, "foreign-artifacts") });
  await expect(prepare(source)).rejects.toThrow(/installation|selection/i);
  expect(await source.journal.read()).toEqual(source.before);
  await expect(fs.lstat(source.owner.store.root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses another journal with identical durable data but no private mutator binding", async () => {
  const source = await fixture();
  source.owner.journal = new ReleaseJournal(source.root);
  await expect(prepare(source)).rejects.toThrow(/mutator|journal/i);
  expect(await source.journal.read()).toEqual(source.before);
});

it.each(["descriptor", "seed", "manager"])("refuses %s drift after actual imports while retaining lease and unknown work", async kind => {
  const source = await fixture();
  const install = ManagedStartupSeed.prototype.install;
  let changed = false;
  vi.spyOn(ManagedStartupSeed.prototype, "install").mockImplementation(async function(...input) {
    const result = await install.apply(this, input);
    if (!changed) {
      changed = true;
      if (kind === "descriptor") await fs.appendFile(source.startup.file, " ");
      if (kind === "seed") {
        const file = path.join(source.seed.directory, "payloads", artifactFilename(source.manifest.components.at(-1)));
        await fs.chmod(file, 0o644);
        await fs.appendFile(file, "changed");
      }
      if (kind === "manager") source.state.unit.invocationId = "b".repeat(32);
    }
    return result;
  });
  await expect(prepare(source)).rejects.toThrow();
  expect(source.candidate).not.toHaveBeenCalled();
  const state = await source.journal.read();
  assertPreparedLease(source, state);
  expect(state.operations["first-managed"].stage).toBe("preparing");
  expect(state.operations["first-managed"].preparationProducerClosed).toBe(true);
});

it("retains the complete lease and partial bytes on an offline import failure without network fallback", async () => {
  const source = await fixture();
  const install = ManagedStartupSeed.prototype.install;
  let imported = 0;
  vi.spyOn(ManagedStartupSeed.prototype, "install").mockImplementation(async function(...input) {
    if (imported++) throw Error("Offline import deliberately refused.");
    return install.apply(this, input);
  });
  await expect(prepare(source)).rejects.toThrow("Offline import deliberately refused.");
  assertPreparedLease(source, await source.journal.read());
  const component = source.manifest.components[0];
  expect(await source.store.verify(source.store.componentPath(component.digest), component)).toBe(true);
  expect(source.candidate).not.toHaveBeenCalled();
});

it("rechecks the original descriptor after candidate validation without accepting a fabricated receipt", async () => {
  const source = await fixture();
  source.candidate.mockImplementation(async () => { await fs.appendFile(source.startup.file, " "); });
  await expect(prepare(source)).rejects.toThrow(/startup|file|identity/i);
  const state = await source.journal.read();
  assertPreparedLease(source, state);
  expect(state.operations["first-managed"]).toMatchObject({ stage: "verifying", receipt: null });
});

it("does not let candidate input mutation replace the private signed-manifest checkpoint", async () => {
  const source = await fixture();
  source.candidate.mockImplementation(async (_manifest, input) => {
    input.operation.manifest.release = "candidate-must-not-rebind-approval";
    await source.journal.withTransaction(state => {
      state.operations["first-managed"].manifest.release = input.operation.manifest.release;
    });
  });
  await expect(prepare(source)).rejects.toThrow(/preparation manifest|complete lease/i);
  const state = await source.journal.read();
  expect(state.operations["first-managed"].stage).toBe("verifying");
  expect(state.leases["prepared:first-managed"].components).toEqual(source.manifest.components.map(component => component.digest));
  assertHeldEvidence(source, state);
});

it("refuses journal filename mutation before redirecting failure diagnostics or finalization", async () => {
  const source = await fixture();
  const original = source.journal.file;
  const foreign = original + ".foreign";
  const admit = ArtifactStore.prototype.admit;
  vi.spyOn(ArtifactStore.prototype, "admit").mockImplementation(async function(...input) {
    const budget = await admit.apply(this, input);
    source.journal.file = foreign;
    return budget;
  });
  await expect(prepare(source)).rejects.toThrow(TypeError);
  expect(source.journal.file).toBe(original);
  await expect(fs.lstat(foreign)).rejects.toMatchObject({ code: "ENOENT" });
  assertPreparedLease(source, await source.journal.read());
  expect(source.candidate).not.toHaveBeenCalled();
});

it.each(["startup", "seed"])("refuses journal filename mutation at the first %s await before opening any foreign registry", async kind => {
  const source = await fixture();
  const original = source.journal.file;
  const foreign = original + ".early-foreign";
  const prototype = kind === "startup" ? ManagedStartupConfig.prototype : ManagedStartupSeed.prototype;
  const assertCurrent = prototype.assertCurrent;
  let checked = false;
  vi.spyOn(prototype, "assertCurrent").mockImplementation(async function(...input) {
    const result = await assertCurrent.apply(this, input);
    if (!checked) {
      checked = true;
      source.journal.file = foreign;
    }
    return result;
  });
  await expect(prepare(source)).rejects.toThrow(TypeError);
  expect(checked).toBe(true);
  expect(source.journal.file).toBe(original);
  await expect(fs.lstat(foreign)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await source.journal.read()).toEqual(source.before);
  expect(source.candidate).not.toHaveBeenCalled();
});

it("refuses concurrent and repeated managed preparation on the original owner", async () => {
  const source = await fixture();
  const first = prepare(source);
  const second = prepare(source);
  await expect(second).rejects.toThrow(/once|replay|original/i);
  await expect(first).rejects.toThrow(validationBoundary);
  await expect(prepare(source)).rejects.toThrow(/once|replay|original/i);
  expect(source.candidate).toHaveBeenCalledTimes(1);
  assertPreparedLease(source, await source.journal.read());
});
