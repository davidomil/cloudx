import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const model = vi.hoisted(() => ({ actor: null, state: null, facts: new Map(), descriptor: null, manifest: null,
  send: null, native: null, descriptorCurrent: vi.fn(), trustCurrent: vi.fn(), runtimeCurrent: vi.fn(),
  verify: vi.fn(), enter: vi.fn(), scopeCurrent: vi.fn(), reception: null }));
vi.mock("node:process", async () => {
  const { EventEmitter } = await import("node:events");
  model.actor = new EventEmitter();
  return { default: model.actor };
});
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: { read: async () => model.descriptor } }));
vi.mock("./managed-distribution-trust.mjs", () => ({ ManagedDistributionTrust: { read: async () => ({
  catalogAt: () => ({}), assertCurrent: model.trustCurrent,
}) } }));
vi.mock("./managed-host-runtime.mjs", () => ({
  ManagedReleaseSelection: { fromCatalog: async () => ({ manifest: model.manifest, assertCurrent: model.runtimeCurrent }) },
  ManagedHostRuntime: { fromCatalog: async () => ({ bridge: () => model.native, assertCurrent: model.runtimeCurrent }) },
}));
vi.mock("./artifact-store.mjs", () => ({ ArtifactStore: class {
  constructor({ root }) { this.root = root; }
  componentPath(digest) { return `/source/artifacts/${digest.slice(7)}`; }
  verify = model.verify;
} }));
vi.mock("./journal.mjs", () => ({ ReleaseJournal: class { readExisting(read) { return read(structuredClone(model.state)); } },
  findOperationByDigest: state => state.operations.operation }));
vi.mock("./managed-host-kernel-io.mjs", async importOriginal => ({
  ...await importOriginal(),
  observeManagedProcess: async pid => structuredClone(model.facts.get(pid)),
  managedHostKernelIO: { commandLine: async pid => pid === 700 ? "/source/artifacts/" + "a".repeat(64) + "/node\0/source/artifacts/" + "a".repeat(64) + "/host.mjs\0/source/startup.json\0"
    : model.actor.argv.join("\0") + "\0" },
}));
vi.mock("./native-self-scope.mjs", () => ({ NativeSelfScope: class { enter = model.enter; assertCurrent = model.scopeCurrent; } }));
vi.mock("./original-broker-credential-programs.mjs", () => ({ PendingBrokerCredentialPrograms: {
  capture: () => model.reception,
} }));
import { ManagedRoleStartup } from "./managed-role-startup.mjs";
import { manifestDigest } from "./manifest.mjs";

const sources = [];
const boot = "11111111-1111-1111-1111-111111111111";
const componentDigest = "sha256:" + "a".repeat(64);
const allocationId = "22222222-2222-4222-8222-222222222222";
const file = name => "/source/artifacts/" + "a".repeat(64) + "/" + name;
beforeEach(() => {
  vi.clearAllMocks();
  model.actor.removeAllListeners();
  Object.assign(model.actor, { platform: "linux", pid: 701, ppid: 700, connected: true, channel: {},
    getuid: () => 1000, geteuid: () => 1000, execPath: file("node"), argv: [file("node"), file("role-bootstrap.mjs"), "/source/startup.json"] });
  model.send = vi.fn((message, done) => done?.());
  model.actor.send = model.send;
  const facts = (pid, parentPID, startTime) => ({ pid, parentPID, startTime, bootId: boot, uid: 1000,
    pidNamespace: "pid:[41]", mountNamespace: "mnt:[42]", networkNamespace: "net:[43]", executable: file("node"), controlGroup: "/user.slice/cloudx.service" });
  model.facts = new Map([[700, facts(700, 699, "10")], [701, facts(701, 700, "11")]]);
  model.descriptor = { file: "/source/startup.json", bootTargetDigest: "sha256:" + "b".repeat(64),
    configuration: { host: { root: "/source", approvalDirectory: "/source/approvals" } }, assertCurrent: model.descriptorCurrent };
  model.manifest = { schema: 3, components: [{ id: "core", digest: componentDigest, dependencies: [], files: [] }],
    entrypoints: { node: { componentId: "core", path: "node" }, host: { componentId: "core", path: "host.mjs" },
      bootstrap: { componentId: "core", path: "host.mjs" }, "role-bootstrap": { componentId: "core", path: "role-bootstrap.mjs" },
      web: { componentId: "core", path: "web.mjs" }, broker: { componentId: "core", path: "broker.mjs" } } };
  const digest = manifestDigest(model.manifest);
  const selected = { generation: 1, manifestDigest: digest, componentDigest };
  const allocation = { schema: 1, allocationId, allocationDigest: "sha256:" + "c".repeat(64), installationRoot: "/source",
    operationId: "operation", attempt: "attempt", role: "web", hostInstanceId: "C", generation: 1, manifestDigest: digest,
    componentDigest, components: [componentDigest], componentDirectories: [file("").slice(0, -1)], command: file("node"),
    args: [file("role-bootstrap.mjs"), "/source/startup.json"], entry: file("web.mjs"), stage: "accepted" };
  const execution = { executionId: "execution", pid: 701, identity: `${boot}:11`, bootId: boot, pidNamespace: "pid:[41]",
    owner: { kind: "installation", hostInstanceId: "C", operationId: "operation", attemptId: "attempt" } };
  model.state = { active: { runtimes: { web: { ...selected, launchRef: { operationId: "operation", role: "web", allocationId } } } },
    operations: { operation: { attempt: "attempt", manifest: model.manifest, manifestDigest: digest, roleLaunches: { web: { ...allocation, execution } } } },
    leases: { [`role:${allocationId}`]: { kind: "role-launch", hostInstanceId: "C", components: [componentDigest], consumer: { operationId: "operation", role: "web", allocationId } } },
    handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap", stage: "selection-committed", operationId: "operation", attempt: "attempt", transferId: "transfer",
      mutator: { epoch: 1, transferId: "transfer", identity: { hostInstanceId: "C", pid: 700, processIdentity: `${boot}:10`, pidNamespace: "pid:[41]" } },
      selected: { runtimes: { web: selected, host: selected } }, bootstrap: { topology: "managed-service-child", command: file("node"), entry: file("host.mjs"),
        configurationFile: "/source/startup.json", bootTargetDigest: model.descriptor.bootTargetDigest }, helper: {} } } };
  const manager = { pid: 698, uid: 1000, uniqueName: ":1.2", version: "259", startTime: "9", executable: "/usr/lib/systemd/systemd" };
  const unit = { id: "cloudx.service", invocationId: "d".repeat(32), controlGroup: "/user.slice/cloudx.service", mainPID: 700, notifyAccess: "main", activeState: "activating", subState: "start" };
  const row = model.state.handoffs["original-bootstrap"];
  row.bootstrap.service = { unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup };
  row.helper = { identity: structuredClone(row.mutator.identity), manager: { ...manager, ...row.bootstrap.service } };
  const scope = { unit: `cloudx-role-web-${allocationId}.scope`, invocationId: "e".repeat(32), controlGroup: "/app.slice/role.scope",
    activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true, device: "1", inode: "20" };
  model.service = { manager, unit };
  model.scope = scope;
  model.native = { observeService: vi.fn(async () => ({ self: structuredClone(model.facts.get(701)), manager, unit })) };
  model.enter.mockImplementation(async () => {
    model.facts.get(701).controlGroup = scope.controlGroup;
    return Object.freeze({ id: "actual-modeled-native-scope" });
  });
  model.scopeCurrent.mockImplementation(async () => ({ self: structuredClone(model.facts.get(701)), manager, scope,
    origin: { unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup, parentPID: 700, parentStartTime: "10" } }));
  model.verify.mockResolvedValue(true);
  model.reception = { close: vi.fn(), receive: vi.fn() };
  model.descriptorCurrent.mockResolvedValue(); model.trustCurrent.mockResolvedValue(); model.runtimeCurrent.mockResolvedValue();
});
afterEach(() => { for (const source of sources.splice(0)) source.close(); vi.useRealTimers(); });
const reference = () => ({ operationId: "operation", role: "web", allocationId });
const place = () => ({ type: "cloudx-role-place", schema: 1, reference: reference(), allocationDigest: "sha256:" + "c".repeat(64), executionId: "execution" });
function start() {
  const stored = model.state.operations.operation.roleLaunches.web;
  stored.stage = "dispatched";
  stored.placement = { kind: "managed-role-scope", observation: { host: { ...structuredClone(model.service), self: structuredClone(model.facts.get(700)) },
    execution: structuredClone(model.facts.get(701)), scope: structuredClone(model.scope) } };
  return { type: "cloudx-role-start", allocation: { ...structuredClone(stored) }, execution: structuredClone(stored.execution) };
}
function capture() { const source = ManagedRoleStartup.capture(); sources.push(source); return source; }
async function enteredSource(changeFrame = () => {}) {
  model.send.mockImplementation((message, done) => {
    if (message.type === "cloudx-role-placed") {
      const frame = start();
      changeFrame(frame);
      model.actor.emit("message", frame);
    }
    done();
  });
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", place());
  await receiving;
  return source;
}

it("captures the original inbox before its one listening signal and refuses caller constructors", () => {
  model.send.mockImplementation((message, done) => { expect(model.actor.listenerCount("message")).toBeGreaterThan(0); done(); });
  const source = capture();
  expect(model.send).toHaveBeenCalledWith({ type: "managed-role-listening", schema: 1 }, expect.any(Function));
  expect(() => new ManagedRoleStartup()).toThrow();
  expect(() => ManagedRoleStartup.capture({ process: model.actor })).toThrow();
  expect(Object.isFrozen(source)).toBe(true);
});

it("refuses role-start before placed-send invocation without entering a scope", async () => {
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", { type: "cloudx-role-start", allocation: {}, execution: {} });
  await expect(receiving).rejects.toThrow(/phase|placed|start/i);
  expect(model.enter).not.toHaveBeenCalled();
});

it("does not use missing or false artifact verification as a scope grant", async () => {
  model.verify.mockResolvedValue(false);
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", place());
  await expect(receiving).rejects.toThrow(/component|artifact|verify/i);
  expect(model.enter).not.toHaveBeenCalled();
});

it("keeps a send callback failure sticky even if a correlated start already arrived", async () => {
  let placedCallback;
  model.send.mockImplementation((message, done) => { if (message.type === "cloudx-role-placed") placedCallback = done; else done(); });
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", place());
  await vi.waitFor(() => expect(placedCallback).toBeTypeOf("function"));
  const observed = await model.scopeCurrent();
  const stored = model.state.operations.operation.roleLaunches.web;
  stored.placement = { kind: "managed-role-scope", observation: { host: { self: model.facts.get(700), manager: observed.manager,
    unit: { ...model.service.unit } }, execution: observed.self, scope: observed.scope } };
  const frame = start();
  model.actor.emit("message", frame);
  placedCallback(Error("Controlled placed transport failure"));
  await expect(receiving).rejects.toThrow(/transport failure/);
  await expect(source.assertCurrent()).rejects.toThrow(/transport failure/);
});

it("joins one legitimate early role-start with delayed placed-send transport completion before claiming", async () => {
  let placedCallback, capturedFrame;
  model.send.mockImplementation((message, done) => {
    if (message.type !== "cloudx-role-placed") { done(); return; }
    placedCallback = done;
    capturedFrame = start();
    model.actor.emit("message", capturedFrame);
  });
  const source = capture();
  let claimed = false;
  const receiving = source.receive().then(value => { claimed = true; return value; });
  model.actor.emit("message", place());
  await vi.waitFor(() => expect(placedCallback).toBeTypeOf("function"));
  expect(claimed).toBe(false);
  placedCallback();
  const description = await receiving;
  expect(description.execution).toEqual(capturedFrame.execution);
  expect(model.enter).toHaveBeenCalledOnce();
  await source.assertCurrent();
  model.facts.get(700).parentPID = 698;
  model.service.unit.activeState = "active";
  model.service.unit.subState = "running";
  await source.assertCurrent();
});

it("settles its original deadline even when the listening-send callback never runs", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  model.send.mockImplementation(() => {});
  const source = capture();
  let failure;
  source.receive().catch(reason => { failure = reason; });
  await vi.advanceTimersByTimeAsync(10_001);
  expect(failure?.message).toMatch(/deadline/);
  expect(model.enter).not.toHaveBeenCalled();
});

it("settles its original deadline while runtime verification is still pending, without a late placement", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let release;
  model.runtimeCurrent.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const source = capture();
  let failure;
  source.receive().catch(reason => { failure = reason; });
  model.actor.emit("message", place());
  await vi.advanceTimersByTimeAsync(10_001);
  expect(failure?.message).toMatch(/deadline/);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(model.enter).not.toHaveBeenCalled();
});

it("rejects hidden nested role-start data before cloning can discard it", async () => {
  await expect(enteredSource(frame => Object.defineProperty(frame.allocation, "ignoredAuthority", { value: true })))
    .rejects.toThrow(/data|plain|closed|hidden/);
});

it.each([
  ["C birth", () => { model.facts.get(700).startTime = "99"; }],
  ["C UID", () => { model.facts.get(700).uid = 999; }],
  ["C namespace", () => { model.facts.get(700).mountNamespace = "mnt:[99]"; }],
  ["R parent", () => { model.facts.get(701).parentPID = 699; }],
  ["R birth", () => { model.facts.get(701).startTime = "99"; }],
  ["R cgroup", () => { model.facts.get(701).controlGroup = "/foreign"; }],
  ["manager birth", () => { model.service.manager.startTime = "99"; }],
  ["scope inode", () => { model.scope.inode = "99"; }],
  ["scope invocation", () => { model.scope.invocationId = "f".repeat(32); }],
  ["C epoch", () => { model.state.handoffs["original-bootstrap"].mutator.epoch++; }],
  ["original channel", () => { model.actor.channel = {}; }],
])("keeps %s source loss sticky after claim rather than adopting restored labels", async (_name, change) => {
  const source = await enteredSource();
  const facts = structuredClone([...model.facts]);
  const service = structuredClone(model.service), scope = structuredClone(model.scope), state = structuredClone(model.state), channel = model.actor.channel;
  change();
  await expect(source.assertCurrent()).rejects.toThrow();
  model.facts = new Map(facts); model.service = service; model.scope = scope; model.state = state; model.actor.channel = channel;
  await expect(source.assertCurrent()).rejects.toThrow();
  expect(model.enter).toHaveBeenCalledOnce();
});

it("does not accept an old original manager scope as the tagged managed placement", async () => {
  await expect(enteredSource(frame => {
    const placement = { unit: "old.scope", invocationId: "e".repeat(32), controlGroup: "/old", execution: { pid: 701, processIdentity: `${boot}:11`, pidNamespace: "pid:[41]", controlGroup: "/old" } };
    model.state.operations.operation.roleLaunches.web.placement = placement;
    frame.allocation.placement = placement;
  })).rejects.toThrow(/tagged|placement|scope/);
});

it("requires this allocation's derived scope unit above the shared format-only reader", async () => {
  model.scope.unit = "cloudx-role-web-33333333-3333-4333-8333-333333333333.scope";
  await expect(enteredSource(frame => {
    model.state.operations.operation.roleLaunches.web.placement = structuredClone(frame.allocation.placement);
  })).rejects.toThrow(/scope|tagged|placement/);
});

it("rejects duplicate original starts while placed-send completion remains pending", async () => {
  model.send.mockImplementation((message, done) => {
    if (message.type !== "cloudx-role-placed") { done(); return; }
    const frame = start();
    model.actor.emit("message", frame);
    model.actor.emit("message", structuredClone(frame));
    done();
  });
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", place());
  await expect(receiving).rejects.toThrow(/duplicate|start/);
  expect(model.enter).toHaveBeenCalledOnce();
});

it("refuses a placed callback failure even when it follows a previously buffered valid start", async () => {
  model.send.mockImplementation((message, done) => {
    if (message.type !== "cloudx-role-placed") { done(); return; }
    model.actor.emit("message", start());
    done(Error("Controlled joined send failure"));
  });
  const source = capture(), receiving = source.receive();
  model.actor.emit("message", place());
  await expect(receiving).rejects.toThrow("Controlled joined send failure");
  await expect(source.assertCurrent()).rejects.toThrow("Controlled joined send failure");
});

it("keeps original IPC error observation sticky and does not replay placement", async () => {
  const source = await enteredSource();
  model.actor.emit("error", Error("Controlled original process IPC error"));
  await expect(source.assertCurrent()).rejects.toThrow("Controlled original process IPC error");
  expect(model.enter).toHaveBeenCalledOnce();
});

it.each([
  ["channel", () => { model.actor.channel = {}; }],
  ["send", () => { model.actor.send = () => {}; }],
  ["PPID", () => { model.actor.ppid = 699; }],
  ["argv", () => { model.actor.argv[2] = "/other/descriptor.json"; }],
  ["executable", () => { model.actor.execPath = "/other/node"; }],
  ["connected", () => { model.actor.connected = false; }],
])("refuses original %s drift before the first placement await", async (_name, change) => {
  const source = capture();
  change();
  await expect(source.receive()).rejects.toThrow(/original|channel|invocation/);
  expect(model.enter).not.toHaveBeenCalled();
});

it("ends only the startup deadline after claim and retains the live original source", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const source = await enteredSource();
  await vi.advanceTimersByTimeAsync(10_001);
  await source.assertCurrent();
  expect(model.enter).toHaveBeenCalledOnce();
});

it("detaches only its own inbox listeners when listening transport fails before role construction", async () => {
  const unrelated = () => {};
  model.actor.on("message", unrelated);
  model.actor.on("disconnect", unrelated);
  model.actor.on("error", unrelated);
  model.send.mockImplementation(() => { throw Error("Controlled initial IPC send failure"); });
  const source = capture();
  await expect(source.receive()).rejects.toThrow("Controlled initial IPC send failure");
  expect(model.actor.listeners("message")).toEqual([unrelated]);
  expect(model.actor.listeners("disconnect")).toEqual([unrelated]);
  expect(model.actor.listeners("error")).toEqual([unrelated]);
  expect(model.reception.close).toHaveBeenCalled();
});
