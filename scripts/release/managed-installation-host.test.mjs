import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ current: null }));
vi.mock("node:process", () => ({ default: {
  pid: 701, ppid: 42, execPath: "/modeled/node/node", argv: ["node", "/modeled/core/bootstrap.mjs", "/modeled/startup.json"],
  getuid: () => 1002, geteuid: () => 1002,
} }));
vi.mock("./installation-lock.mjs", () => ({
  assertReceivedInstallationJournal(custody, journal) {
    if (custody !== control.current.custody || journal !== control.current.journal) throw Error("Original received journal is required.");
  },
}));
vi.mock("./artifact-store.mjs", () => ({ ArtifactStore: class {
  root = "/modeled/installation/artifacts";
  componentPath(digest) { return control.current.directories[digest]; }
  async verify() { if (control.current.changedArtifact) throw Error("Changed artifact."); return true; }
} }));
vi.mock("./managed-host-runtime.mjs", () => ({
  ManagedHostRuntime: class {
    bridge() { return { observeService: async () => structuredClone(control.current.service) }; }
    async assertSelection(store, selection) {
      if (store !== control.current.store || selection.digest !== control.current.active.manifestDigest || control.current.changedRuntime)
        throw Error("Original runtime selection changed.");
    }
  },
  managedBootstrapComponents: manifest => manifest.components,
}));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: class {
  get configuration() { return { host: { root: "/modeled/installation", socketPath: "/modeled/installation/control.sock" } }; }
  get file() { return "/modeled/startup.json"; }
  get bootTargetDigest() { return "sha256:" + "e".repeat(64); }
  async assertCurrent() { if (control.current.changedStartup) throw Error("Retained startup changed."); }
} }));
vi.mock("./managed-host-kernel-io.mjs", () => ({ managedHostKernelIO: {
  observeProcess: async () => structuredClone(control.current.kernel),
} }));
vi.mock("./role-launches.mjs", () => ({ observeOriginalEndpoint: async () => {
  if (control.current.duringEndpoint) control.current.duringEndpoint();
  return { device: 1, inode: 2, uid: 1002, socketInode: "3" };
} }));

import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { manifestDigest as digestManifest } from "./manifest.mjs";

beforeEach(async () => {
  const digest = "sha256:" + "a".repeat(64);
  const nodeDigest = "sha256:" + "b".repeat(64);
  const manifestDigest = "sha256:" + "c".repeat(64);
  const bootId = "11111111-1111-4111-8111-111111111111";
  const self = { pid: 701, parentPID: 42, uid: 1002, bootId, startTime: "99", executable: "/modeled/node/node",
    pidNamespace: "pid:[1]", mountNamespace: "mnt:[2]", networkNamespace: "net:[3]", controlGroup: "/user.slice/cloudx.service" };
  const manager = { pid: 42, uid: 1002, uniqueName: ":1.2", version: "259", startTime: "10", executable: "/usr/lib/systemd/systemd" };
  const unit = { id: "cloudx.service", invocationId: "d".repeat(32), controlGroup: self.controlGroup,
    activeState: "active", subState: "running", mainPID: 701, notifyAccess: "main" };
  const selectedHost = { generation: 2, manifestDigest, componentDigest: digest };
  const active = { generation: 2, manifestDigest, runtimes: { host: selectedHost } };
  const identity = { hostInstanceId: "modeled-host", pid: 701, processIdentity: `${bootId}:99`, pidNamespace: self.pidNamespace };
  const manifest = { components: [
    { id: "core", digest, dependencies: ["node"], files: [{ path: "managed-installation-host.mjs" }] },
    { id: "node", digest: nodeDigest, dependencies: [], files: [{ path: "node" }] },
  ], entrypoints: { host: { componentId: "core", path: "host.mjs" }, bootstrap: { componentId: "core", path: "bootstrap.mjs" }, node: { componentId: "node", path: "node" } } };
  selectedHost.manifestDigest = active.manifestDigest = digestManifest(manifest);
  const transfer = { operationId: "update", attempt: "attempt", transferId: "transfer", stage: "ownership-committed", selected: structuredClone(active),
    mutator: { epoch: 4, identity }, helper: { identity, manager: { unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup, ...manager } },
    bootstrap: { topology: "managed-service-child", bootTargetDigest: "sha256:" + "e".repeat(64),
      service: { unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup },
      command: "/modeled/node/node", entry: "/modeled/core/bootstrap.mjs", configurationFile: "/modeled/startup.json" } };
  const state = { active, handoffs: { "original-bootstrap": transfer }, operations: { update: { manifest } } };
  const custody = { identity, root: "/modeled/installation", assertHeld: vi.fn(), assertCurrent: vi.fn(async () => {}) };
  const journal = { root: custody.root, readExisting: read => read(state) };
  control.current = { active, state, custody, journal, service: { self, manager, unit }, kernel: structuredClone(self),
    directories: { [digest]: path.dirname(fileURLToPath(import.meta.url)), [nodeDigest]: "/modeled/node" } };
  control.current.store = new ArtifactStore();
  transfer.bootstrap.entry = path.join(control.current.directories[digest], "bootstrap.mjs");
  (await import("node:process")).default.argv[1] = transfer.bootstrap.entry;
});

async function fixture() {
  const { ManagedInstallationHost } = await import("./managed-installation-host.mjs");
  const value = control.current;
  const startup = Object.freeze(new ManagedStartupConfig());
  const runtime = Object.freeze(new ManagedHostRuntime());
  const host = new ManagedInstallationHost({ custody: value.custody, journal: value.journal, store: value.store, runtime, startup });
  return { ...value, host, startup, runtime };
}

it("observes a modeled delegated managed host at a successor epoch without claiming manager qualification", async () => {
  const value = await fixture();
  value.state.handoffs["original-bootstrap"].bootstrap.entry = path.join(value.directories[value.active.runtimes.host.componentDigest], "bootstrap.mjs");
  const process = (await import("node:process")).default;
  const previous = process.argv[1];
  process.argv[1] = value.state.handoffs["original-bootstrap"].bootstrap.entry;
  try {
    value.host.assertOwner(value.custody, value.journal);
    const observation = await value.host.observe(value.active);
    expect(observation.owner.identity).toBe(value.custody.identity.processIdentity);
    expect(observation.generation).toBe(2);
    expect(observation.components).toEqual(Object.keys(value.directories));
    value.host.assertObservation(value.state, observation);
    expect(() => value.host.assertObservation(value.state, structuredClone(observation))).toThrow();
    value.state.handoffs["original-bootstrap"].mutator.epoch++;
    expect(() => value.host.assertObservation(value.state, observation)).toThrow();
  } finally { process.argv[1] = previous; }
});

it.each([
  ["old topology", value => { value.state.handoffs["original-bootstrap"].bootstrap.topology = "original-host-child"; }],
  ["wrong boot target", value => { value.state.handoffs["original-bootstrap"].bootstrap.bootTargetDigest = "sha256:" + "f".repeat(64); }],
  ["foreign manager", value => { value.service.manager.startTime = "11"; }],
  ["premature readiness", value => { value.service.unit.activeState = "activating"; }],
  ["unretired coordinator", value => { value.service.self.parentPID = 700; value.kernel.parentPID = 700; }],
  ["foreign mutator", value => { value.state.handoffs["original-bootstrap"].mutator.identity = { ...value.custody.identity, hostInstanceId: "foreign" }; }],
  ["kernel mismatch", value => { value.kernel.mountNamespace = "mnt:[9]"; }],
  ["foreign descriptor", value => { value.state.handoffs["original-bootstrap"].bootstrap.configurationFile = "/foreign.json"; }],
  ["changed runtime", value => { value.changedRuntime = true; }],
  ["changed startup", value => { value.changedStartup = true; }],
  ["changed artifact", value => { value.changedArtifact = true; }],
])("refuses modeled %s and keeps the failed host unusable", async (_name, change) => {
  const value = await fixture();
  change(control.current);
  await expect(value.host.observe(value.active)).rejects.toThrow();
  await expect(value.host.observe(value.active)).rejects.toThrow();
});

it("refuses detached or cross-owner construction", async () => {
  const value = await fixture();
  expect(() => value.host.assertOwner({}, value.journal)).toThrow();
  const { ManagedInstallationHost } = await import("./managed-installation-host.mjs");
  expect(() => new ManagedInstallationHost({ custody: {}, journal: value.journal, store: value.store, runtime: value.runtime, startup: value.startup })).toThrow();
  const forged = Object.freeze(Object.assign(Object.create(ManagedHostRuntime.prototype), {
    bridge: () => ({ observeService: async () => control.current.service }), assertSelection: async () => {},
  }));
  expect(() => new ManagedInstallationHost({ custody: value.custody, journal: value.journal, store: value.store, runtime: forged, startup: value.startup })).toThrow();
});

it("refuses an operation manifest body that differs from the runtime-bound selected digest", async () => {
  const value = await fixture();
  value.state.operations.update.manifest.release = "unselected-body";
  await expect(value.host.observe(value.active)).rejects.toThrow(/manifest|digest/);
});

it("refuses a changed operation manifest when selection and transfer have not changed", async () => {
  const value = await fixture();
  const observation = await value.host.observe(value.active);
  value.state.operations.update.manifest.release = "changed-after-observation";
  expect(() => value.host.assertObservation(value.state, observation)).toThrow();
});

it.each([
  ["changed active generation", value => { value.state.active.generation++; }],
  ["changed manager after endpoint observation", value => { value.service.manager.startTime = "11"; }],
  ["changed retained startup after endpoint observation", value => { value.changedStartup = true; }],
])("refuses %s during the actual observation call", async (_name, change) => {
  const value = await fixture();
  control.current.duringEndpoint = () => change(control.current);
  await expect(value.host.observe(value.active)).rejects.toThrow();
  await expect(value.host.observe(value.active)).rejects.toThrow();
});
