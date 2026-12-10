import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const modeled = vi.hoisted(() => ({ context: null }));

vi.mock("node:child_process", () => ({
  spawn: (...args) => modeled.context.spawn(...args),
  execFile: () => { throw Error("Executable and provider dispatch is forbidden in this source fixture."); },
}));
vi.mock("node:fs/promises", () => ({ default: {
  open: async (...args) => modeled.context.openExecutable(...args),
  readlink: async (...args) => modeled.context.readlink(...args),
  realpath: async file => file,
  lstat: async (...args) => modeled.context.endpointStat(...args),
  readFile: async (...args) => modeled.context.socketTable(...args),
  readdir: async () => ["0"],
} }));
vi.mock("node:http", () => ({ default: {
  request: (...args) => modeled.context.request(...args),
} }));
vi.mock("./managed-host-bridge.mjs", () => ({ ManagedHostNativeBridge: class {
  constructor() { throw Error("Native addon construction and loading are forbidden in this source fixture."); }
} }));
vi.mock("./process-identity.mjs", () => ({
  processIdentity: async pid => modeled.context.identity(pid),
  isProcessIdentity: value => typeof value === "string" && value.includes(":"),
}));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: class {
  #configuration;
  constructor(configuration) { this.#configuration = structuredClone(configuration); Object.freeze(this); }
  get configuration() { return structuredClone(this.#configuration); }
  get file() { return "/private/startup.json"; }
  get bootTargetDigest() { return `sha256:${"f".repeat(64)}`; }
  async assertCurrent() { await modeled.context.effect("descriptor"); }
} }));
vi.mock("./journal.mjs", async original => ({ ...await original(), ReleaseJournal: class {
  #state;
  root = "/installation";
  file = "/installation/registry.sqlite";
  constructor(state) { this.#state = state; }
  assertOriginalMutator() { expect(this.#state).toBe(modeled.context.state); }
  readExisting(read) { modeled.context.reads.push(this.file); return read(this.#state); }
  async withTransaction(change) { return change(this.#state); }
} }));

import { OriginalRoleLaunches } from "./role-launches.mjs";
import { ManagedRolePlacement } from "./managed-role-placement.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { ReleaseJournal } from "./journal.mjs";

const hash = letter => `sha256:${letter.repeat(64)}`;
const bootId = "11111111-1111-1111-1111-111111111111";
const runtimeRoles = ["broker", "lifecycle", "web"];

function sourceFixture() {
  const components = ["broker", "lifecycle", "web", "node", "role-bootstrap"].map((id, index) => ({
    id, digest: hash("abcde"[index]), dependencies: runtimeRoles.includes(id) ? ["node", "role-bootstrap"] : [],
    files: id === "web" ? [{ path: "public/index.html" }] : [],
  }));
  const manifest = { components, entrypoints: Object.fromEntries(components.map(component => [component.id,
    { componentId: component.id, path: component.id === "node" ? "node" : `${component.id}.mjs` }])) };
  const state = { revision: 0, active: { operationId: "install", generation: 1, manifestDigest: hash("a"),
    components: components.map(component => component.digest), runtimes: {
      host: { generation: 1, manifestDigest: hash("a"), componentDigest: hash("c") },
      ...Object.fromEntries(runtimeRoles.map(role => [role, { generation: 1, manifestDigest: hash("a"),
        componentDigest: components.find(component => component.id === role).digest }])),
    } }, operations: { install: { id: "install", attempt: "attempt", stage: "committed", manifestDigest: hash("a"), manifest } },
    handoffs: {}, leases: {} };
  state.handoffs["original-bootstrap"] = { schema: 1, kind: "original-bootstrap", operationId: "install", attempt: "attempt",
    transferId: "11111111-1111-1111-1111-111111111112", stage: "selection-committed", previous: null,
    selected: structuredClone(state.active), ownerHostInstanceId: "host", bootstrap: {
      topology: "managed-service-child", configurationFile: "/private/startup.json", bootTargetDigest: hash("f"),
      service: { unit: "managed.service", invocationId: "a".repeat(32), controlGroup: "/managed.service" },
    }, mutator: { epoch: 1, transferId: "11111111-1111-1111-1111-111111111112", identity: {
      hostInstanceId: "host", pid: process.pid, processIdentity: `${bootId}:5`, pidNamespace: "pid:[304]",
    } } };
  state.handoffs["original-bootstrap"].helper = { identity: structuredClone(state.handoffs["original-bootstrap"].mutator.identity) };
  const configurations = Object.fromEntries(runtimeRoles.map(role => [role, { endpoint: `/installation/${role}.sock`,
    env: role === "web" ? { CLOUDX_TRUSTED_ORIGINS: "http://localhost:7777" } : { CLOUDX_DATA_DIR: "/installation/data" },
    ...(role === "web" ? { assets: { componentId: "web", path: "public" } } : {}),
  }]));
  const host = { self: { pid: process.pid, parentPID: 42, uid: process.getuid(), bootId, startTime: "5", executable: "/original/node",
    controlGroup: "/managed.service", pidNamespace: "pid:[304]", mountNamespace: "mnt:[305]", networkNamespace: "net:[306]" },
    manager: { pid: 42, uid: process.getuid(), uniqueName: ":1.304", version: "259.9-modeled", startTime: "1", executable: "/usr/lib/systemd/systemd" },
    unit: { id: "managed.service", invocationId: "a".repeat(32), controlGroup: "/managed.service", mainPID: process.pid,
      notifyAccess: "main", activeState: "activating", subState: "start" } };
  const children = new Map();
  const scopes = new Map();
  const trace = [];
  const context = { state, host, children, scopes, trace, reads: [], hook: null,
    async effect(name) { trace.push(name); await context.hook?.(name); },
    identity(pid) { const execution = children.get(pid)?.execution; return execution ? `${execution.bootId}:${execution.startTime}` : null; },
    async openExecutable(file) {
      expect(file).toMatch(/^\/installation\/artifacts\/[a-f0-9]{64}\/node$/);
      return { read: async bytes => Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(bytes), close: async () => {} };
    },
    endpointStat(file) {
      if (file === "/installation") return { isDirectory: () => true, uid: process.getuid(), mode: 0o700 };
      const child = [...children.values()].find(value => value.endpoint === file);
      if (!child) throw Error(`Unexpected endpoint metadata read: ${file}`);
      return { isSocket: () => true, uid: process.getuid(), mode: 0o600, dev: 19, ino: child.endpointInode };
    },
    readlink(file) {
      const pid = Number(/^\/proc\/(\d+)\//.exec(file)?.[1]);
      if (file.endsWith("/ns/pid")) return children.get(pid).execution.pidNamespace;
      if (file.endsWith("/fd/0")) return `socket:[${children.get(pid).socketInode}]`;
      throw Error(`Unexpected process metadata read: ${file}`);
    },
    socketTable(file) {
      const child = children.get(Number(/^\/proc\/(\d+)\//.exec(file)?.[1]));
      if (!file.endsWith("/net/unix") || !child) throw Error(`Unexpected socket read: ${file}`);
      return `Num RefCount Protocol Flags Type St Inode Path\n0: 0 0 00010000 0001 01 ${child.socketInode} ${child.endpoint}\n`;
    },
    endpointIdentity(child) {
      const allocation = child.allocation;
      return { component: child.role, generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7),
        instanceId: child.instanceId, pid: child.pid, bootId, processStarted: child.execution.startTime };
    },
    request(options, receive) {
      const request = new EventEmitter();
      request.destroy = error => { request.emit("error", error); request.emit("close"); };
      request.end = () => queueMicrotask(async () => {
        try {
          const child = [...children.values()].find(value => value.endpoint === options.socketPath);
          await context.effect(`endpoint:${child.role}`);
          const response = Object.assign(new EventEmitter(), { statusCode: 200, complete: true });
          receive(response);
          response.emit("data", Buffer.from(JSON.stringify(context.endpointIdentity(child))));
          response.emit("end");
          request.emit("close");
        } catch (error) { request.destroy(error); }
      });
      return request;
    },
    spawn(command, args, options) {
      const role = runtimeRoles.find(value => state.operations.install.roleLaunches?.[value]?.allocationId === options.env.CLOUDX_ROLE_ALLOCATION_ID);
      expect(role).toBeDefined();
      const pid = 1000 + children.size;
      const child = Object.assign(new EventEmitter(), { pid, connected: true, exitCode: null, signalCode: null,
        channel: Object.freeze({}), role, command, args: [...args], endpoint: `/installation/${role}.sock`, endpointInode: pid + 100,
        socketInode: String(pid + 200), instanceId: `11111111-1111-1111-1111-${String(pid).padStart(12, "0")}` });
      child.execution = { ...structuredClone(host.self), pid, parentPID: process.pid, startTime: String(pid), executable: command };
      children.set(pid, child);
      child.send = (message, callback) => {
        let reply;
        if (message.type === "cloudx-role-place") {
          const unit = `cloudx-role-${role}-${message.reference.allocationId}.scope`;
          child.execution.controlGroup = `/roles/${unit}`;
          const scope = { unit, invocationId: String(children.size).repeat(32), controlGroup: child.execution.controlGroup,
            activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true, device: "304", inode: String(pid) };
          scopes.set(message.reference.allocationId, { child, scope });
          reply = { ...message, type: "cloudx-role-placed" };
        } else if (message.type === "cloudx-role-start") {
          child.allocation = message.allocation;
          reply = { type: "cloudx-role-ready", allocationDigest: message.allocation.allocationDigest,
            endpoint: child.endpoint, instanceId: child.instanceId, pid, processIdentity: context.identity(pid) };
        } else if (message.type === "cloudx-role-admit") {
          reply = { type: "cloudx-role-admitted", allocationDigest: message.allocationDigest, instanceId: child.instanceId };
        } else if (message.type === "cloudx-role-observe") {
          reply = { type: "cloudx-role-observation", challenge: message.challenge, identity: context.endpointIdentity(child) };
        } else throw Error(`Unexpected original IPC message: ${message.type}`);
        queueMicrotask(() => { child.emit("message", reply); callback?.(null); });
        return false;
      };
      queueMicrotask(() => { child.emit("spawn"); child.emit("message", { type: "managed-role-listening", schema: 1 }); });
      return child;
    },
  };
  const directoryHandles = new Map();
  const directoryEntry = file => [...scopes.values()].find(value => `/sys/fs/cgroup${value.scope.controlGroup}` === file);
  const stat = entry => ({ isDirectory: () => true, dev: BigInt(entry.scope.device), ino: BigInt(entry.scope.inode) });
  const filesystem = {
    realpath: async file => file,
    lstat: async file => stat(directoryEntry(file)),
    statfs: async () => ({ type: 0x63677270 }),
    open: async file => {
      const entry = directoryEntry(file);
      if (entry) {
        const fd = directoryHandles.size + 30;
        const original = { device: entry.scope.device, inode: entry.scope.inode };
        directoryHandles.set(fd, entry);
        return { fd, stat: async () => ({ isDirectory: () => true, dev: BigInt(original.device), ino: BigInt(original.inode) }) };
      }
      const match = /^\/proc\/self\/fd\/(\d+)\/(cgroup.procs|cgroup.stat)$/.exec(file);
      if (!match) throw Error(`Unexpected retained directory read: ${file}`);
      const retained = directoryHandles.get(Number(match[1]));
      const data = Buffer.from(match[2] === "cgroup.procs" ? `${retained.child.pid}\n` : "nr_descendants 0\nnr_dying_descendants 0\n");
      let offset = 0;
      return { stat: async () => ({ isFile: () => true }), close: async () => {}, read: async (target, start, length) => {
        const bytesRead = data.copy(target, start, offset, offset + length);
        offset += bytesRead;
        return { bytesRead };
      } };
    },
  };
  const bridge = {
    observeService: async () => { await context.effect("native:service"); return structuredClone(host); },
    observeRoleScope: async ({ allocationId, role }) => {
      await context.effect(`native:scope:${role}`);
      const entry = scopes.get(allocationId);
      return structuredClone({ host, scope: entry.scope, execution: entry.child.execution });
    },
  };
  const io = {
    observeProcess: async pid => structuredClone(pid === process.pid ? host.self : children.get(pid).execution),
    commandLine: async pid => { const child = children.get(pid); return [child.command, ...child.args, ""].join("\0"); },
  };
  const journal = new ReleaseJournal(state);
  const store = { root: "/installation/artifacts", componentPath: digest => `/installation/artifacts/${digest.slice(7)}`, has: async () => true };
  const startup = new ManagedStartupConfig({ host: { root: journal.root, socketPath: "/installation/control.sock", roleConfigurations: configurations } });
  const options = { journal, store, hostInstanceId: "host", configurations, startup, parent: new EventEmitter(),
    placement: new ManagedRolePlacement({ bridge, io, filesystem }) };
  context.registry = new OriginalRoleLaunches(options);
  context.options = options;
  context.allocation = role => state.operations.install.roleLaunches[role];
  context.trees = () => runtimeRoles.map(role => {
    const { controlGroup, device, inode } = scopes.get(context.allocation(role).allocationId).scope;
    return { controlGroup, device, inode };
  });
  context.prepare = async () => {
    for (const role of runtimeRoles) await context.registry.launch("install", role);
    state.handoffs["original-bootstrap"].stage = "ownership-committed";
    for (const role of ["broker", "lifecycle"]) await context.registry.admit(state.active.runtimes[role].launchRef);
    state.operations.install.stage = "active";
    host.unit.activeState = "active";
    host.unit.subState = "running";
    trace.length = 0;
    return context;
  };
  modeled.context = context;
  return context;
}

beforeEach(() => { modeled.context = null; });

it("offers only an opaque managed local-tree producer and synchronous proof assertion", () => {
  expect(OriginalRoleLaunches.prototype.observeManagedLocalTrees).toBeTypeOf("function");
  expect(OriginalRoleLaunches.prototype.assertManagedLocalTrees).toBeTypeOf("function");
});

it("proves the inert fixture reaches three real source-owned placements and admitted original IPC roles", async () => {
  const context = await sourceFixture().prepare();
  expect(context.scopes.size).toBe(3);
  for (const role of runtimeRoles) {
    expect(context.allocation(role).stage).toBe("live");
    expect(context.allocation(role).admission).toBe("active");
    expect(context.allocation(role).placement.kind).toBe("managed-role-scope");
  }
});

it("observes live populated role roots without creating a seal, changing state or dispatching another child", async () => {
  const context = await sourceFixture().prepare();
  const original = structuredClone(context.state);
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  expect(Reflect.ownKeys(proof)).toEqual([]);
  expect(Object.isFrozen(proof)).toBe(true);
  expect(context.registry.assertManagedLocalTrees(context.state, proof)).toEqual(context.trees());
  expect(context.trace).toContain("endpoint:web");
  expect(context.trace).toContain("endpoint:lifecycle");
  for (const role of runtimeRoles) expect(context.trace).toContain(`native:scope:${role}`);
  expect(context.state).toEqual(original);
  expect(context.children.size).toBe(3);
});

it("returns detached tree identities without exposing or consuming its private proof", async () => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  const trees = context.registry.assertManagedLocalTrees(context.state, proof);
  trees[0].inode = "999";
  trees.push({ controlGroup: "/foreign", device: "0", inode: "1" });
  expect(context.registry.assertManagedLocalTrees(context.state, proof)).toEqual(context.trees());
  expect(() => Object.defineProperty(proof, "localTrees", { value: trees })).toThrow();
});

it("rejects copied, invented, foreign-instance and prototype-only proofs", async () => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  const foreign = new OriginalRoleLaunches(context.options);
  for (const copied of [structuredClone(proof), { ...proof }, null, { localTrees: context.trees() }])
    expect(() => context.registry.assertManagedLocalTrees(context.state, copied)).toThrow();
  expect(() => foreign.assertManagedLocalTrees(context.state, proof)).toThrow();
  expect(() => OriginalRoleLaunches.prototype.assertManagedLocalTrees.call({}, context.state, proof)).toThrow();
  expect(context.registry.assertManagedLocalTrees(context.state, proof)).toEqual(context.trees());
});

it("snapshots the active argument before its first descriptor await", async () => {
  const context = await sourceFixture().prepare();
  const active = structuredClone(context.state.active);
  context.hook = name => { if (name === "descriptor") active.generation++; };
  const proof = await context.registry.observeManagedLocalTrees(active);
  expect(context.registry.assertManagedLocalTrees(context.state, proof)).toEqual(context.trees());
});

const sourceChanges = {
  journal: context => { context.registry.journal = new ReleaseJournal(context.state); },
  store: context => { context.registry.store = { ...context.options.store }; },
  host: context => { context.registry.hostInstanceId = "foreign"; },
  "journal root": context => { context.options.journal.root = "/foreign"; },
  "registry file": context => { context.options.journal.file = "/foreign/registry.sqlite"; },
  "store root": context => { context.options.store.root = "/foreign"; },
};

it.each(Object.entries(sourceChanges))("pins the original constructor %s before observation", async (_name, change) => {
  const context = await sourceFixture().prepare();
  change(context);
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
  expect(context.trace).toEqual([]);
});

it.each(Object.entries(sourceChanges))("rejects %s replacement across a native await", async (_name, change) => {
  const context = await sourceFixture().prepare();
  context.hook = name => { if (name === "native:scope:broker") { context.hook = null; change(context); } };
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
});

const stateChanges = {
  generation: context => { context.state.active.generation++; },
  "role reference": context => { context.state.active.runtimes.web.launchRef.allocationId = "foreign"; },
  "complete bootstrap": context => { context.state.handoffs["original-bootstrap"].extra = "changed"; },
  mutator: context => { context.state.handoffs["original-bootstrap"].mutator.epoch++; },
  "operation manifest": context => { context.state.operations.install.manifest.extra = "changed"; },
  execution: context => { context.allocation("lifecycle").execution.executionId = "foreign"; },
  arguments: context => { context.allocation("web").args.push("foreign"); },
  "held lease": context => { context.state.leases[`role:${context.allocation("broker").allocationId}`].components = []; },
  "lease owner": context => { context.state.leases[`role:${context.allocation("web").allocationId}`].hostInstanceId = "foreign"; },
};

it.each(Object.entries(stateChanges))("rejects %s drift at the final role native observation", async (_name, change) => {
  const context = await sourceFixture().prepare();
  context.hook = name => { if (name === "native:scope:web") { context.hook = null; change(context); } };
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
});

it.each(Object.entries(stateChanges))("permanently rejects a stale proof after %s changes and is restored", async (_name, change) => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  const original = structuredClone(context.state);
  change(context);
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
  for (const key of Object.keys(context.state)) delete context.state[key];
  Object.assign(context.state, original);
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
});

it.each(["custody", "passive", "unknown", "missing lease"])("refuses %s instead of treating labels as original live roles", async changed => {
  const context = await sourceFixture().prepare();
  const allocation = context.allocation("broker");
  if (changed === "custody") allocation.custody = { hostInstanceId: "host" };
  if (changed === "passive") allocation.admission = "passive";
  if (changed === "unknown") allocation.stage = "unknown";
  if (changed === "missing lease") delete context.state.leases[`role:${allocation.allocationId}`];
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
});

it.each(["child birth", "child parent", "scope inode", "manager", "service invocation", "endpoint inode"])(
  "refuses changed %s through actual retained placement and endpoint source checks", async changed => {
    const context = await sourceFixture().prepare();
    const child = [...context.children.values()].find(value => value.role === "broker");
    if (changed === "child birth") child.execution.startTime = "999";
    if (changed === "child parent") child.execution.parentPID++;
    if (changed === "scope inode") context.scopes.get(context.allocation("broker").allocationId).scope.inode = "999";
    if (changed === "manager") context.host.manager.uniqueName = ":1.999";
    if (changed === "service invocation") context.host.unit.invocationId = "b".repeat(32);
    if (changed === "endpoint inode") child.endpointInode++;
    await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
  },
);

it("refuses a stopped original child and keeps a failed proof invalid after its fields are restored", async () => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  const child = [...context.children.values()][0];
  child.connected = false;
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
  child.connected = true;
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
});

it("refuses the old unmanaged placement branch before any managed observation", async () => {
  const context = sourceFixture();
  const { startup: _startup, ...options } = context.options;
  const registry = new OriginalRoleLaunches({ ...options, placement: new SystemdOriginalPlacement() });
  await expect(registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
  expect(context.trace).toEqual([]);
});

it("rejects a replaced registry path before the next internal original-role read", async () => {
  const context = await sourceFixture().prepare();
  context.reads.length = 0;
  context.hook = name => {
    if (name !== "native:scope:broker") return;
    context.hook = null;
    context.options.journal.file = "/foreign/registry.sqlite";
  };
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
  expect(context.reads).not.toContain("/foreign/registry.sqlite");
});

it("rejects an old supplied state when the original journal changed after observation", async () => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  const stale = structuredClone(context.state);
  context.state.handoffs["original-bootstrap"].bootstrap.extra = "changed";
  expect(() => context.registry.assertManagedLocalTrees(stale, proof)).toThrow();
});

it.each(Object.entries(sourceChanges))("keeps the original proof invalid after %s replacement and restoration", async (_name, change) => {
  const context = await sourceFixture().prepare();
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  change(context);
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
  context.registry.journal = context.options.journal;
  context.registry.store = context.options.store;
  context.registry.hostInstanceId = context.options.hostInstanceId;
  context.options.journal.root = "/installation";
  context.options.journal.file = "/installation/registry.sqlite";
  context.options.store.root = "/installation/artifacts";
  expect(() => context.registry.assertManagedLocalTrees(context.state, proof)).toThrow();
});

it("uses the original private observer rather than a replaced public endpoint observation", async () => {
  const context = await sourceFixture().prepare();
  context.registry.observe = () => { throw Error("Public observer replacement must not run."); };
  const proof = await context.registry.observeManagedLocalTrees(context.state.active);
  expect(context.registry.assertManagedLocalTrees(context.state, proof)).toEqual(context.trees());
});

it("refuses serialized live allocations in a second registry without original private children", async () => {
  const context = await sourceFixture().prepare();
  const foreign = new OriginalRoleLaunches(context.options);
  await expect(foreign.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
  expect(context.trace).toEqual([]);
});

it("does not issue a final live proof while the actual C service is still activating", async () => {
  const context = await sourceFixture().prepare();
  context.host.unit.activeState = "activating";
  context.host.unit.subState = "start";
  await expect(context.registry.observeManagedLocalTrees(context.state.active)).rejects.toThrow();
});
