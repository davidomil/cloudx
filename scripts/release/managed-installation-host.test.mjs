import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ current: null, parents: new WeakMap() }));
vi.mock("node:process", () => ({ default: {
  pid: 701, ppid: 42, execPath: "/modeled/node/node", argv: ["node", "/modeled/core/bootstrap.mjs", "/modeled/startup.json"],
  getuid: () => 1002, geteuid: () => 1002,
} }));
vi.mock("./installation-lock.mjs", () => ({
  assertReceivedInstallationJournal(custody, journal) {
    if (custody !== control.current.custody || journal !== control.current.journal) throw Error("Original received journal is required.");
  },
  async readOriginalManagedParent(custody, journal) {
    const value = control.current;
    value.parentReads++;
    if (custody !== value.custody || journal !== value.journal || value.parentFailure)
      throw value.parentFailure ?? Error("Original received parent is required.");
    if (!value.process.connected || value.process.ppid !== value.originalParent.pid)
      throw Error("Original parent IPC or parent changed.");
    const parent = Object.freeze({ ...value.originalParent });
    control.parents.set(parent, { custody, journal, state: JSON.stringify(value.state),
      channel: value.process.channel, send: value.process.send });
    return parent;
  },
  assertOriginalManagedParent(custody, journal, parent) {
    const value = control.current;
    const original = control.parents.get(parent);
    if (!original || original.custody !== custody || original.journal !== journal ||
      custody !== value.custody || journal !== value.journal || value.parentFailure ||
      !value.process.connected || value.process.ppid !== parent.pid ||
      !original.channel || typeof original.send !== "function" ||
      value.process.channel !== original.channel || value.process.send !== original.send ||
      JSON.stringify(value.state) !== original.state)
      throw value.parentFailure ?? Error("Original parent observation changed.");
  },
}));
vi.mock("./artifact-store.mjs", () => ({ ArtifactStore: class {
  root = "/modeled/installation/artifacts";
  componentPath(digest) { return control.current.directories[digest]; }
  async verify() {
    if (control.current.changedArtifact) throw Error("Changed artifact.");
    return control.current.falseArtifact !== true;
  }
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
vi.mock("./managed-host-kernel-io.mjs", async importOriginal => ({ ...await importOriginal(), managedHostKernelIO: {
  machineId: async () => {
    const value = control.current;
    value.machineReads = (value.machineReads ?? 0) + 1;
    await value.duringMachine?.(value.machineReads);
    return value.machineId ?? "1".repeat(32);
  },
  assertLocalRoot: async root => {
    if (root !== control.current.custody.root || control.current.remoteRoot) throw Error("Local original root required.");
    await control.current.duringLocalRoot?.();
  },
  observeProcess: async pid => {
    const value = control.current;
    value.kernelReads++;
    value.duringKernel?.(pid, value.kernelReads);
    if (pid === 701) return structuredClone(value.kernel);
    if (pid === 700 && value.parentKernel) return structuredClone(value.parentKernel);
    throw Error("Unknown modeled process; no native observation is permitted.");
  },
} }));
vi.mock("./role-launches.mjs", () => ({
  OriginalRoleLaunches: class {
    #proofs = new WeakMap();
    constructor() {
      this.journal = control.current.journal;
      this.store = control.current.store;
      this.hostInstanceId = control.current.custody.identity.hostInstanceId;
    }
    async observeManagedLocalTrees(active) {
      if (JSON.stringify(active) !== JSON.stringify(control.current.active)) throw Error("Selected roles required.");
      const proof = Object.freeze({});
      this.#proofs.set(proof, JSON.stringify(control.current.state));
      await control.current.duringTrees?.();
      return proof;
    }
    assertManagedLocalTrees(state, proof) {
      if (this.#proofs.get(proof) !== JSON.stringify(state) || control.current.changedTrees)
        throw Error("Original live tree proof changed.");
      return structuredClone(control.current.localTrees);
    }
  },
  observeOriginalEndpoint: async () => {
    if (control.current.duringEndpoint) control.current.duringEndpoint();
    return { device: 1, inode: 2, uid: 1002, socketInode: "3" };
  },
}));

import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { manifestDigest as digestManifest } from "./manifest.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";

beforeEach(async () => {
  control.parents = new WeakMap();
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
  const journal = { root: custody.root, file: path.join(custody.root, "registry.sqlite"), readExisting: read => read(state) };
  control.current = { active, state, custody, journal, service: { self, manager, unit }, kernel: structuredClone(self),
    directories: { [digest]: path.dirname(fileURLToPath(import.meta.url)), [nodeDigest]: "/modeled/node" }, parentReads: 0, kernelReads: 0 };
  control.current.store = new ArtifactStore();
  transfer.bootstrap.entry = path.join(control.current.directories[digest], "bootstrap.mjs");
  const process = (await import("node:process")).default;
  process.argv = ["node", transfer.bootstrap.entry, "/modeled/startup.json"];
  process.ppid = 42;
  process.connected = false;
  process.channel = undefined;
  process.send = undefined;
  control.current.process = process;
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

async function preparedFixture() {
  const value = await fixture();
  value.process.ppid = 700;
  value.process.connected = true;
  value.process.channel = {};
  value.process.send = () => {};
  value.service.self.parentPID = value.kernel.parentPID = 700;
  value.service.unit.activeState = "activating";
  value.service.unit.subState = "start";
  control.current.originalParent = Object.freeze({ hostInstanceId: "modeled-coordinator", pid: 700,
    processIdentity: `${value.kernel.bootId}:90`, pidNamespace: value.kernel.pidNamespace });
  control.current.parentKernel = { ...value.kernel, pid: 700, parentPID: 42, startTime: "90" };
  return value;
}

it("prepares a modeled original live-parent host without minting active admission", async () => {
  const value = await preparedFixture();
  const verify = vi.spyOn(value.store, "verify");
  const proof = await value.host.observePrepared(value.active);
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Reflect.ownKeys(proof)).toEqual([]);
  expect(proof.admission).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(2);
  const readsBeforeAssertion = control.current.parentReads;
  expect(value.host.assertPreparedObservation(value.state, proof)).toBeUndefined();
  expect(control.current.parentReads).toBe(readsBeforeAssertion);
  expect(() => value.host.assertObservation(value.state, proof)).toThrow();
});

it("keeps final observation strict while the exact original coordinator is still alive", async () => {
  const value = await preparedFixture();
  await value.host.observePrepared(value.active);
  await expect(value.host.observe(value.active)).rejects.toThrow(/adopted active/);
});

it("requires a separate final observation after modeled retirement and never upgrades a prepared proof", async () => {
  const value = await preparedFixture();
  const proof = await value.host.observePrepared(value.active);
  value.process.ppid = value.service.self.parentPID = value.kernel.parentPID = 42;
  value.process.connected = false;
  value.service.unit.activeState = "active";
  value.service.unit.subState = "running";
  const observation = await value.host.observe(value.active);
  value.host.assertObservation(value.state, observation);
  expect(observation.admission).toBe("active");
  expect(proof.admission).toBeUndefined();
  expect(() => value.host.assertPreparedObservation(value.state, proof)).toThrow();
});

it.each([
  ["already active service", value => { value.service.unit.activeState = "active"; value.service.unit.subState = "running"; }],
  ["wrong startup substate", value => { value.service.unit.subState = "start-post"; }],
  ["wrong main PID", value => { value.service.unit.mainPID = 700; }],
  ["unrestricted notifications", value => { value.service.unit.notifyAccess = "all"; }],
  ["completed transfer", value => { value.state.handoffs["original-bootstrap"].stage = "complete"; }],
  ["wrong topology", value => { value.state.handoffs["original-bootstrap"].bootstrap.topology = "original-host-child"; }],
  ["wrong boot target", value => { value.state.handoffs["original-bootstrap"].bootstrap.bootTargetDigest = "sha256:" + "f".repeat(64); }],
  ["foreign delegated epoch", value => { value.state.handoffs["original-bootstrap"].mutator.identity = { ...value.custody.identity, hostInstanceId: "foreign" }; }],
  ["wrong operation manifest", value => { value.state.operations.update.manifest.release = "unselected"; }],
  ["changed retained runtime", value => { value.changedRuntime = true; }],
  ["changed retained descriptor", value => { value.changedStartup = true; }],
  ["false artifact verification", value => { value.falseArtifact = true; }],
  ["changed artifact bytes", value => { value.changedArtifact = true; }],
  ["changed helper manager birth", value => { value.service.manager.startTime = "11"; }],
  ["changed helper manager PID", value => { value.service.manager.pid = 43; }],
  ["changed helper manager UID", value => { value.service.manager.uid = 1003; }],
  ["changed helper manager executable", value => { value.service.manager.executable = "/foreign/systemd"; }],
  ["changed helper manager bus name", value => { value.service.manager.uniqueName = ":1.9"; }],
  ["changed helper manager version", value => { value.service.manager.version = "260"; }],
  ["changed service unit", value => { value.service.unit.id = "foreign.service"; }],
  ["changed service invocation", value => { value.service.unit.invocationId = "f".repeat(32); }],
  ["changed child birth", value => { value.kernel.startTime = value.service.self.startTime = "100"; }],
  ["changed original parent birth", value => { value.parentKernel.startTime = "91"; }],
  ["unavailable original parent", value => { value.parentKernel = null; }],
  ["changed original parent PID namespace", value => { value.parentKernel.pidNamespace = "pid:[9]"; }],
  ["foreign parent mount namespace", value => { value.parentKernel.mountNamespace = "mnt:[9]"; }],
  ["foreign parent network namespace", value => { value.parentKernel.networkNamespace = "net:[9]"; }],
  ["foreign parent UID", value => { value.parentKernel.uid = 1003; }],
  ["foreign parent boot", value => { value.parentKernel.bootId = "22222222-2222-4222-8222-222222222222"; }],
  ["foreign parent cgroup", value => { value.parentKernel.controlGroup = "/foreign.service"; }],
  ["parent outside original manager", value => { value.parentKernel.parentPID = 43; }],
  ["child outside original parent", value => { value.kernel.parentPID = value.service.self.parentPID = 699; }],
  ["original IPC disconnected", value => { value.process.connected = false; }],
  ["original IPC handle unavailable", value => { value.process.channel = undefined; }],
  ["original IPC send unavailable", value => { value.process.send = undefined; }],
  ["expired original reservation", value => { value.parentFailure = Error("Original managed deadline exceeded."); }],
])("refuses prepared %s and retains sticky failure", async (_name, change) => {
  const value = await preparedFixture();
  change(control.current);
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
  await expect(value.host.observe(value.active)).rejects.toThrow();
});

it.each([
  ["copied proof", proof => structuredClone(proof)],
  ["fabricated proof", () => Object.freeze({})],
])("refuses a %s rather than trusting prepared JSON", async (_name, copy) => {
  const value = await preparedFixture();
  const proof = await value.host.observePrepared(value.active);
  expect(() => value.host.assertPreparedObservation(value.state, copy(proof))).toThrow();
});

it("refuses another original host's prepared proof", async () => {
  const value = await preparedFixture();
  const other = await fixture();
  const proof = await value.host.observePrepared(value.active);
  expect(() => other.host.assertPreparedObservation(value.state, proof)).toThrow();
});

it("does not accept a genuine final active observation as a prepared proof", async () => {
  const value = await fixture();
  const observation = await value.host.observe(value.active);
  expect(() => value.host.assertPreparedObservation(value.state, observation)).toThrow();
});

it.each([
  ["parent executable", value => { value.parentKernel.executable = "/changed/node"; }],
  ["parent birth", value => { value.parentKernel.startTime = "91"; }],
  ["child namespace", value => { value.kernel.mountNamespace = value.service.self.mountNamespace = "mnt:[9]"; }],
])("refuses %s drift between actual before/after kernel samples", async (_name, change) => {
  const value = await preparedFixture();
  control.current.duringKernel = (_pid, count) => { if (count === 3) change(control.current); };
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
});

it.each([
  ["manifest change", value => { value.state.operations.update.manifest.release = "late-change"; }],
  ["epoch change", value => { value.state.handoffs["original-bootstrap"].mutator.epoch++; }],
  ["source birth change", value => { value.parentKernel.startTime = "91"; }],
  ["manager change", value => { value.service.manager.uniqueName = ":1.9"; }],
  ["original channel replacement", value => { value.process.channel = {}; }],
  ["original send replacement", value => { value.process.send = () => {}; }],
  ["original IPC loss", value => { value.process.connected = false; }],
])("refuses %s across preparation awaits", async (_name, change) => {
  const value = await preparedFixture();
  control.current.duringEndpoint = () => change(control.current);
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
});

it.each([
  ["manifest change", value => { value.state.operations.update.manifest.release = "late-change"; }],
  ["epoch change", value => { value.state.handoffs["original-bootstrap"].mutator.epoch++; }],
  ["parent exit", value => { value.process.connected = false; }],
  ["deadline expiry", value => { value.parentFailure = Error("Original managed deadline exceeded."); }],
  ["parent replaced after death", value => { value.parentKernel.startTime = "91"; value.process.connected = false; }],
  ["service became active after retirement", value => {
    value.service.unit.activeState = "active"; value.service.unit.subState = "running"; value.process.ppid = 42;
  }],
  ["original channel replacement", value => { value.process.channel = {}; }],
  ["original send replacement", value => { value.process.send = () => {}; }],
])("refuses a stale prepared proof after %s before ownership commit", async (_name, change) => {
  const value = await preparedFixture();
  const proof = await value.host.observePrepared(value.active);
  change(control.current);
  expect(() => value.host.assertPreparedObservation(value.state, proof)).toThrow();
  await expect(value.host.observePrepared(value.active)).rejects.toThrow();
});

it("rechecks the actual journal rather than consuming a matching stale state copy", async () => {
  const value = await preparedFixture();
  const proof = await value.host.observePrepared(value.active);
  const staleState = structuredClone(value.state);
  value.state.operations.update.manifest.release = "changed-only-in-journal";
  expect(() => value.host.assertPreparedObservation(staleState, proof)).toThrow();
});

async function checkpointFixture() {
  const value = await fixture();
  const transfer = value.state.handoffs["original-bootstrap"];
  transfer.schema = 1;
  transfer.previous = null;
  transfer.transferId = "22222222-2222-4222-8222-222222222222";
  control.current.localTrees = ["broker", "lifecycle", "web"].map((role, index) => ({
    controlGroup: `/user.slice/cloudx-${role}.scope`, device: "9", inode: String(index + 10),
  }));
  const launches = new OriginalRoleLaunches();
  const observation = await value.host.observe(value.active);
  return { ...value, launches, observation };
}

it("retains a modeled live unsealed checkpoint from the final original C and three original scopes", async () => {
  const value = await checkpointFixture();
  const proof = await value.host.observeCheckpoint(value.observation, value.launches);
  expect(Object.isFrozen(proof)).toBe(true);
  expect(Reflect.ownKeys(proof)).toEqual([]);
  const checkpoint = value.host.assertCheckpoint(value.state, value.observation, proof);
  expect(checkpoint).toEqual({ schema: 1, installationId: value.state.handoffs["original-bootstrap"].transferId,
    machineId: "1".repeat(32), bootId: value.service.self.bootId, bootTargetDigest: value.startup.bootTargetDigest,
    epoch: 4, host: value.custody.identity,
    unit: { id: value.service.unit.id, invocationId: value.service.unit.invocationId, controlGroup: value.service.unit.controlGroup },
    localTrees: control.current.localTrees, seal: null });
  checkpoint.localTrees[0].inode = "999";
  checkpoint.seal = { arbitrary: "not a settlement" };
  expect(value.host.assertCheckpoint(value.state, value.observation, proof).seal).toBeNull();
  expect(value.host.assertCheckpoint(value.state, value.observation, proof).localTrees[0].inode).toBe("10");
  expect(control.current.machineReads).toBe(2);
});

it.each(["copied observation", "copied proof", "mutated observation", "foreign observer", "changed epoch", "changed role proof"])(
  "refuses %s as an original checkpoint source", async condition => {
    const value = await checkpointFixture();
    const proof = await value.host.observeCheckpoint(value.observation, value.launches);
    let host = value.host, observation = value.observation, checkpointProof = proof;
    if (condition === "copied observation") observation = structuredClone(observation);
    if (condition === "copied proof") checkpointProof = structuredClone(proof);
    if (condition === "mutated observation") observation.endpointIdentity.inode++;
    if (condition === "foreign observer") host = (await fixture()).host;
    if (condition === "changed epoch") value.state.handoffs["original-bootstrap"].mutator.epoch++;
    if (condition === "changed role proof") control.current.changedTrees = true;
    expect(() => host.assertCheckpoint(value.state, observation, checkpointProof)).toThrow();
  },
);

it.each([
  ["remote installation", value => { value.remoteRoot = true; }],
  ["empty machine ID", value => { value.machineId = "0".repeat(32); }],
  ["malformed machine ID", value => { value.machineId = "not-a-machine-id"; }],
  ["non-first transfer", value => { value.state.handoffs["original-bootstrap"].previous = {}; }],
  ["completed transfer", value => { value.state.handoffs["original-bootstrap"].stage = "complete"; }],
  ["non-UUID original transfer", value => { value.state.handoffs["original-bootstrap"].transferId = "not-a-uuid"; }],
  ["foreign launch registry", value => { value.launches.journal = { ...value.journal }; }],
  ["foreign artifact store", value => { value.launches.store = {}; }],
  ["foreign role owner", value => { value.launches.hostInstanceId = "other-host"; }],
  ["missing independent scopes", value => { value.localTrees = []; }],
  ["duplicate scope", value => { value.localTrees[1] = value.localTrees[0]; }],
  ["host service scope", value => { value.localTrees[0].controlGroup = value.service.unit.controlGroup; }],
  ["host service ancestor", value => { value.localTrees[0].controlGroup = "/user.slice"; }],
])("refuses %s before recording a live checkpoint", async (_name, change) => {
  const value = await checkpointFixture();
  control.current.launches = value.launches;
  change(control.current);
  await expect(value.host.observeCheckpoint(value.observation, value.launches)).rejects.toThrow();
});

it.each([
  ["machine replacement", value => { value.duringMachine = reads => { if (reads === 2) value.machineId = "2".repeat(32); }; }],
  ["service replacement", value => { value.duringTrees = () => { value.service.unit.invocationId = "f".repeat(32); }; }],
  ["epoch drift", value => { value.duringTrees = () => { value.state.handoffs["original-bootstrap"].mutator.epoch++; }; }],
  ["store substitution", value => { value.duringTrees = () => { value.launches.store = {}; }; }],
  ["descriptor change", value => { value.duringLocalRoot = () => { value.changedStartup = true; }; }],
])("refuses %s during checkpoint observation", async (_name, configure) => {
  const value = await checkpointFixture();
  control.current.launches = value.launches;
  configure(control.current);
  await expect(value.host.observeCheckpoint(value.observation, value.launches)).rejects.toThrow();
  await expect(value.host.observeCheckpoint(value.observation, value.launches)).rejects.toThrow();
});

it("refuses a stale caller state when the actual checkpoint source has changed", async () => {
  const value = await checkpointFixture();
  const proof = await value.host.observeCheckpoint(value.observation, value.launches);
  const stale = structuredClone(value.state);
  value.state.handoffs["original-bootstrap"].mutator.epoch++;
  expect(() => value.host.assertCheckpoint(stale, value.observation, proof)).toThrow();
});

it.each(["root", "file"])("does not read an alternate journal after its %s changes during a checkpoint await", async property => {
  const value = await checkpointFixture();
  const read = vi.spyOn(value.journal, "readExisting");
  let beforeChange;
  control.current.duringMachine = reads => {
    if (reads !== 1) return;
    beforeChange = read.mock.calls.length;
    value.journal[property] = "/foreign/registry.sqlite";
  };
  await expect(value.host.observeCheckpoint(value.observation, value.launches)).rejects.toThrow(/registry|root/);
  expect(read).toHaveBeenCalledTimes(beforeChange);
});

it.each(["root", "file", "store root"])("refuses a foreign %s at original host construction before reading", async changed => {
  const value = await fixture();
  const read = vi.spyOn(value.journal, "readExisting");
  if (changed === "root") value.journal.root = "/foreign";
  if (changed === "file") value.journal.file = "/foreign/registry.sqlite";
  if (changed === "store root") value.store.root = "/foreign/artifacts";
  const { ManagedInstallationHost } = await import("./managed-installation-host.mjs");
  expect(() => new ManagedInstallationHost({ custody: value.custody, journal: value.journal,
    store: value.store, runtime: value.runtime, startup: value.startup })).toThrow();
  expect(read).not.toHaveBeenCalled();
});

it.each(["observe", "observePrepared"])("refuses a foreign registry before %s reads the original host state", async method => {
  const value = await fixture();
  const read = vi.spyOn(value.journal, "readExisting");
  value.journal.file = "/foreign/registry.sqlite";
  await expect(value.host[method](value.active)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});
