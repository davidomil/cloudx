import process from "node:process";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { assert, canonicalJson } from "./manifest.mjs";
import { hashFile } from "./artifact-file.mjs";
import { ReleaseJournal, trustedDirectory, syncDirectory } from "./journal.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ManagedDistributionTrust } from "./managed-distribution-trust.mjs";
import { ManagedStartupSeed } from "./managed-startup-seed.mjs";
import { ManagedHostRuntime, managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { ManagedHostInstaller, assertManagedInstallerCustody } from "./managed-host-installer.mjs";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";
import { CandidateSupervisor } from "./candidate-supervisor.mjs";
import { ContainedCandidateValidator } from "./validation.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { ManagedBootstrapTransfer } from "./managed-bootstrap-transfer.mjs";

let started = false;

function assertFixedSeedInvocation(manifest, store, configurationFile) {
  const closure = managedBootstrapComponents(manifest);
  const file = name => {
    const entry = manifest.entrypoints[name];
    const component = closure.find(component => component.id === entry?.componentId);
    assert(component && entry.args === undefined && component.files.some(file => file.path === entry.path && file.mode === 0o555),
      "The original managed installer and interpreter must belong to the exact signed immutable bootstrap closure.");
    return path.join(store.componentPath(component.digest), entry.path);
  };
  const command = file("node");
  const entry = file("installer");
  assert(process.execPath === command && import.meta.url === pathToFileURL(entry).href &&
    canonicalJson(process.argv) === canonicalJson([command, entry, configurationFile]),
  "Only the exact signed seed interpreter and original installer entry can allocate the managed installation.");
}

async function publishInstalledApproval({ startup, seed, trust, custody, current }) {
  const directory = startup.configuration.host.approvalDirectory;
  const source = path.join(seed.catalog.directory, seed.approvedDigest.slice(7) + ".json");
  const destination = path.join(directory, seed.approvedDigest.slice(7) + ".json");
  await current();
  const approval = await hashFile(source, undefined, { maxBytes: 8 * 1024 * 1024 });
  await current();
  await trustedDirectory(directory);
  await current();
  await fs.copyFile(source, destination, constants.COPYFILE_EXCL);
  await fs.chmod(destination, 0o444);
  await hashFile(destination, { ...approval, mode: 0o444 }, { immutable: true });
  const handle = await fs.open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const errors = [];
  try { await handle.sync(); } catch (error) { errors.push(error); }
  try { await handle.close(); } catch (error) { errors.push(error); }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Managed approval synchronization and descriptor close failed.", { cause: errors[0] });
  for (let retained = directory; ; retained = path.dirname(retained)) {
    await syncDirectory(retained);
    if (retained === custody.root) break;
    assert(retained.startsWith(custody.root + path.sep), "The installed catalog must stay within original installation custody.");
  }
  await syncDirectory(path.dirname(custody.root));
  await current();
  const selected = await trust.catalogAt(directory).resolve({ digest: seed.approvedDigest });
  assert(selected.approvedDigest === seed.approvedDigest, "The installed catalog must retain the exact original signed approval.");
  await current();
}

export async function runManagedFirstInstall() {
  const notifySocket = process.env.NOTIFY_SOCKET;
  assert(arguments.length === 0 && !started && process.argv.length === 3 &&
    typeof process.argv[2] === "string" && path.isAbsolute(process.argv[2]) && path.normalize(process.argv[2]) === process.argv[2] &&
    !process.argv[2].includes("\0") && typeof notifySocket === "string" && /^[\/@]/.test(notifySocket) &&
    !notifySocket.includes("\0") && Buffer.byteLength(notifySocket) > 1 && Buffer.byteLength(notifySocket) <= 107,
  "The fixed original managed installer requires its private startup path and original notification endpoint, without caller arguments or replay.");
  started = true;
  const source = { pid: process.pid, parentPID: process.ppid, uid: process.getuid(), euid: process.geteuid(),
    executable: process.execPath, args: [...process.argv] };
  const currentProcess = () => assert(process.pid === source.pid && process.ppid === source.parentPID &&
    process.getuid() === source.uid && process.geteuid() === source.euid && source.uid === source.euid &&
    process.execPath === source.executable && canonicalJson(process.argv) === canonicalJson(source.args) &&
    process.env.NOTIFY_SOCKET === notifySocket,
  "The original managed installer process, invocation or notification endpoint changed; retain its roots.");
  currentProcess();
  const startup = await ManagedStartupConfig.read(source.args[2]);
  currentProcess();
  const configuration = startup.configuration;
  const selection = configuration.firstInstall.selection;
  const trust = await ManagedDistributionTrust.read();
  currentProcess();
  const seed = await ManagedStartupSeed.open({ catalog: trust.catalogAt(path.join(configuration.seedDirectory, "approvals")),
    seedDirectory: configuration.seedDirectory, selection });
  currentProcess();
  const selected = await seed.catalog.resolve(selection);
  currentProcess();
  assert(seed.directory === configuration.seedDirectory && seed.approvedDigest === selection.digest && selected.approvedDigest === selection.digest,
    "The original managed seed must match the retained descriptor's exact approved selection.");
  const runtime = seed.runtime;
  assert(runtime instanceof ManagedHostRuntime && Object.getPrototypeOf(runtime) === ManagedHostRuntime.prototype &&
    Reflect.ownKeys(runtime).length === 0 && Object.isFrozen(runtime),
  "The original managed installer requires its seed's retained concrete runtime.");
  assertFixedSeedInvocation(selected.manifest, seed.store, startup.file);
  const currentSeed = async () => {
    currentProcess();
    await startup.assertCurrent();
    currentProcess();
    await trust.assertCurrent();
    currentProcess();
    await seed.assertCurrent();
    currentProcess();
  };
  await currentSeed();
  const placement = new SystemdManagedHostPlacement({ bridge: runtime.bridge() });
  const invocation = await placement.captureCoordinator();
  await currentSeed();
  const hostInstanceId = randomUUID();
  const allocation = await ManagedHostInstaller.allocate({ root: configuration.host.root, domains: [...configuration.firstInstall.domains],
    hostInstanceId, placement, invocation });
  const { custody } = allocation;
  const current = async () => {
    await currentSeed();
    await assertManagedInstallerCustody(allocation.grant, { root: configuration.host.root, custody });
    currentProcess();
  };
  await current();
  const profile = await seed.executionProfile(allocation);
  await current();
  const store = new ArtifactStore({ root: path.join(configuration.host.root, "artifacts") });
  const journal = new ReleaseJournal(configuration.host.root);
  journal.bindOriginalMutator(custody, { epoch: 0 });
  const manager = new SystemdCandidateManager();
  const supervisor = new CandidateSupervisor({ root: path.join(configuration.host.root, "preparations"), hostInstanceId, manager });
  const validator = new ContainedCandidateValidator({ supervisor, profile });
  const owner = new InstallationOwner({ journal, store, bootstrapConfigurationFile: startup.file,
    preparationAuthority: supervisor, settlementAuthority: supervisor,
    validateCandidate: (manifest, context) => validator.validate(manifest, context) });
  owner.bindBootstrapCustody(custody);
  await owner.initializeManagedBootstrapInstaller(allocation.grant);
  await current();
  await publishInstalledApproval({ startup, seed, trust, custody, current });
  const operation = await owner.prepareManagedFirstInstall({ startup, seed });
  await current();
  assert(operation.id === configuration.firstInstall.operationId && operation.stage === "ready" && operation.manifestDigest === selection.digest,
    "The actual original managed preparation must reach its exact ready operation before child dispatch.");
  const reference = await owner.reserveFirstManagedBootstrap({ operationId: operation.id, expectedGeneration: 0 }, { startup, placement, invocation });
  await current();
  const transfer = new ManagedBootstrapTransfer({ journal, owner, store, placement, custody, startup, coordinator: invocation });
  await transfer.start(reference, { signal: new AbortController().signal });
  currentProcess();
  const prepared = await transfer.delegate(reference);
  currentProcess();
  assert(prepared?.phase === "prepared" && canonicalJson(prepared.transfer) === canonicalJson(reference),
    "The original managed child must acknowledge exact prepared ownership before its parent retires.");
  return prepared;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runManagedFirstInstall();
    process.exit(0);
  } catch (error) {
    throw new Error("Original managed installation stopped; retain its attempt and all possibly-live roots.", { cause: error });
  }
}
