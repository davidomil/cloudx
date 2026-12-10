import process from "node:process";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { constants } from "node:fs";
import * as crypto from "node:crypto";
import * as url from "node:url";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { assert, canonicalJson } from "../manifest.mjs";

const entry = url.fileURLToPath(new URL("../managed-install-entry.mjs", import.meta.url));
const [directory, mode] = process.argv.slice(2);
const trace = [];
const digest = "sha256:" + "a".repeat(64);
const nodeDigest = "sha256:" + "b".repeat(64);
const entryDigest = "sha256:" + "c".repeat(64);
const configuration = { seedDirectory: path.join(directory, "modeled-seed"),
  host: { root: path.join(directory, "modeled-installation"), approvalDirectory: path.join(directory, "modeled-installation/approvals") },
  firstInstall: { operationId: "inert-first-install", domains: ["sessions"], selection: { digest } } };
const configurationFile = path.join(directory, "modeled-startup.json");
process.argv = [process.execPath, entry, configurationFile];
process.env.NOTIFY_SOCKET = "@inert-no-native-call";
const manifest = { entrypoints: { node: { componentId: "node", path: path.basename(process.execPath) },
  installer: { componentId: "installer", path: path.basename(entry) } },
  components: [{ id: "node", digest: nodeDigest, files: [{ path: path.basename(process.execPath), mode: 0o555 }] },
    { id: "installer", digest: entryDigest, files: [{ path: path.basename(entry), mode: 0o555 }] }] };
const selected = { approvedDigest: digest, manifest };
const seedCatalog = { directory: path.join(configuration.seedDirectory, "approvals"), resolve: async () => selected };
const startup = { file: configurationFile, configuration, assertCurrent: async () => {} };
class ManagedHostRuntime { bridge() { return Object.freeze({}); } }
const seed = { directory: configuration.seedDirectory, approvedDigest: digest, catalog: seedCatalog,
  store: { componentPath: componentDigest => componentDigest === nodeDigest ? path.dirname(process.execPath) : path.dirname(entry) },
  runtime: Object.freeze(new ManagedHostRuntime()), assertCurrent: async () => {}, executionProfile: async () => Object.freeze({}) };
const allocation = { grant: Object.freeze({}), custody: { root: configuration.host.root } };
const reference = Object.freeze({ operationId: "inert-first-install", attempt: "inert-attempt", transferId: "inert-transfer" });
let listener;
const report = value => new Promise((resolve, reject) => process.send(value, error => error ? reject(error) : resolve()));
class ManagedBootstrapTransfer {
  async start() { trace.push("dispatch-original-child-model"); }
  async delegate() {
    trace.push("delegate-awaiting-prepared-model");
    let release;
    const released = new Promise(resolve => { release = resolve; });
    const onMessage = message => {
      if (message?.type === "fixture-release") release();
      if (message?.type === "fixture-check-pending")
        void report({ type: "fixture-still-pending", pid: process.pid, listening: listener.listening, trace: [...trace] });
    };
    process.on("message", onMessage);
    await report({ type: "fixture-awaiting-prepared", pid: process.pid, listening: listener.listening, trace: [...trace] });
    await released;
    process.off("message", onMessage);
    if (mode === "delegation-failure") throw Error("Inert original delegation failed after the listener became live.");
    return { transfer: mode === "foreign-reference" ? { ...reference, attempt: "foreign" } : reference,
      phase: mode === "false-prepared" ? "complete" : "prepared" };
  }
}
const imports = {
  "node:process": { default: process },
  "node:fs/promises": { default: { copyFile: async () => {}, chmod: async () => {},
    open: async () => ({ sync: async () => {}, close: async () => {} }) } },
  "node:fs": { constants }, "node:path": { default: path }, "node:crypto": crypto, "node:url": url,
  "./manifest.mjs": { assert, canonicalJson },
  "./artifact-file.mjs": { hashFile: async () => ({ digest, size: 1 }) },
  "./journal.mjs": { ReleaseJournal: class { bindOriginalMutator() {} }, trustedDirectory: async () => {}, syncDirectory: async () => {} },
  "./artifact-store.mjs": { ArtifactStore: class { constructor({ root }) { this.root = root; } } },
  "./managed-startup-config.mjs": { ManagedStartupConfig: { read: async () => startup } },
  "./managed-distribution-trust.mjs": { ManagedDistributionTrust: { read: async () => ({ assertCurrent: async () => {},
    catalogAt: directory => directory === seedCatalog.directory ? seedCatalog : { resolve: async () => selected } }) } },
  "./managed-startup-seed.mjs": { ManagedStartupSeed: { open: async () => seed } },
  "./managed-host-runtime.mjs": { ManagedHostRuntime, managedBootstrapComponents: selectedManifest => selectedManifest.components },
  "./systemd-managed-host-placement.mjs": { SystemdManagedHostPlacement: class { async captureCoordinator() { return Object.freeze({}); } } },
  "./managed-host-installer.mjs": { ManagedHostInstaller: { allocate: async () => {
    listener = net.createServer();
    await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(path.join(directory, "inert.sock"), resolve); });
    trace.push("inert-listener-live");
    return allocation;
  } }, assertManagedInstallerCustody: async () => {} },
  "./systemd-candidate-manager.mjs": { SystemdCandidateManager: class {} },
  "./candidate-supervisor.mjs": { CandidateSupervisor: class {} },
  "./validation.mjs": { ContainedCandidateValidator: class {} },
  "./release-owner.mjs": { InstallationOwner: class {
    bindBootstrapCustody() {}
    async initializeManagedBootstrapInstaller() {}
    async prepareManagedFirstInstall() { return { id: "inert-first-install", stage: "ready", manifestDigest: digest }; }
    async reserveFirstManagedBootstrap() { return reference; }
  } },
  "./managed-bootstrap-transfer.mjs": { ManagedBootstrapTransfer },
};
const entryModule = new SourceTextModule(await fs.readFile(entry, "utf8"), {
  identifier: url.pathToFileURL(entry).href,
  initializeImportMeta(meta) { meta.url = url.pathToFileURL(entry).href; },
});
await entryModule.link(specifier => {
  const values = imports[specifier];
  assert(values, "Unexpected original recipe import: " + specifier);
  return new SyntheticModule(Object.keys(values), function () {
    for (const [name, value] of Object.entries(values)) this.setExport(name, value);
  });
});
await entryModule.evaluate();
throw Error("The direct original CLI returned instead of retiring A.");
