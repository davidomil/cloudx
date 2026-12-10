import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID, generateKeyPairSync, sign } from "node:crypto";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.mjs";
import { packComponent } from "./pack.mjs";
import { canonicalJson, manifestDigest } from "./manifest.mjs";
import { OriginalCredentialProgram } from "./original-credential-program.mjs";
import { inertElf, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";

const modeled = vi.hoisted(() => ({ actor: null, state: null, facts: new Map(), processRead: null, nativeSpawn: vi.fn(), ready: vi.fn(), terminate: vi.fn(), supervisor: vi.fn(), entry: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: modeled.nativeSpawn }));
vi.mock("./process-identity.mjs", () => ({ processIdentity: async pid => {
  const facts = modeled.facts.get(pid);
  return facts ? `${facts.bootId}:${facts.startTime}` : null;
}, isProcessIdentity: value => typeof value === "string" }));
vi.mock("./role-imports.mjs", () => ({ installRoleImportBoundary: () => {} }));
vi.mock("./fixtures/source-role-entry.mjs", () => ({ startReleaseRole: (allocation, services) => {
  modeled.entry(allocation, services);
  return { identity: () => ({ component: allocation.role, generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7),
    pid: modeled.actor.pid, pidNamespace: "pid:[41]", bootId: "11111111-1111-1111-1111-111111111111", processStarted: "11", instanceId: "fixture-broker-instance" }) };
} }));
vi.mock("../../apps/server/src/terminal/TerminalSupervisor.js", () => ({ TerminalSupervisor: class {
  completion = new Promise(() => {});
  constructor(...args) { modeled.supervisor(...args); }
  ready = modeled.ready;
  terminate = modeled.terminate;
} }));
vi.mock("node:process", async () => {
  const { EventEmitter } = await import("node:events");
  modeled.actor = Object.assign(new EventEmitter(), { pid: 701, ppid: 700, platform: "linux", connected: true,
    channel: Object.freeze({ kind: "modeled-original-channel" }), send: () => {}, getuid: () => process.getuid(), geteuid: () => process.getuid() });
  return { default: modeled.actor };
});
vi.mock("./journal.mjs", async importOriginal => ({
  ...await importOriginal(),
  ReleaseJournal: class { readExisting(read) { return read(structuredClone(modeled.state)); } },
  findOperationByDigest: (state, digest) => Object.values(state.operations).find(operation => operation.manifestDigest === digest),
}));
vi.mock("./managed-host-kernel-io.mjs", async importOriginal => ({ ...await importOriginal(), observeManagedProcess: async pid => {
  await modeled.processRead?.(pid);
  if (!modeled.facts.has(pid)) throw Error("Unknown modeled process");
  return structuredClone(modeled.facts.get(pid));
}, managedHostKernelIO: { commandLine: async pid => modeled.commands.get(pid) } }));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: { read: async () => modeled.startupDescriptor } }));
vi.mock("./managed-distribution-trust.mjs", async importOriginal => ({ ...await importOriginal(), ManagedDistributionTrust: { read: async () => ({
  catalogAt: () => modeled.catalog, assertCurrent: async () => { if (modeled.trustFailure) throw modeled.trustFailure; },
}) } }));
vi.mock("./managed-host-runtime.mjs", async importOriginal => ({ ...await importOriginal(), ManagedHostRuntime: {
  fromCatalog: async () => ({ bridge: () => ({ observeService: async () => ({ ...structuredClone(modeled.service), self: structuredClone(modeled.facts.get(701)) }) }),
    assertCurrent: async () => { if (modeled.runtimeFailure) throw modeled.runtimeFailure; } }),
} }));
vi.mock("./native-self-scope.mjs", () => ({ NativeSelfScope: class {
  async enter() { modeled.facts.get(701).controlGroup = modeled.scope.controlGroup; return Object.freeze({ id: "modeled-native-source" }); }
  async assertCurrent() { return { self: structuredClone(modeled.facts.get(701)), manager: structuredClone(modeled.service.manager), scope: structuredClone(modeled.scope),
    origin: { unit: modeled.service.unit.id, invocationId: modeled.service.unit.invocationId, controlGroup: modeled.service.unit.controlGroup, parentPID: 700, parentStartTime: "10" } }; }
} }));
import { PendingBrokerCredentialPrograms, OriginalBrokerCredentialPrograms } from "./original-broker-credential-programs.mjs";
import { credentialEnvironmentDigest } from "./credential-mutations.mjs";
import { runRoleBootstrap } from "./role-bootstrap.mjs";
import { ManagedRoleStartup } from "./managed-role-startup.mjs";

const roots = [], receptions = [];
const bootId = "11111111-1111-1111-1111-111111111111";
const namespace = "pid:[41]";
const reference = allocation => ({ operationId: allocation.operationId, role: allocation.role, allocationId: allocation.allocationId });
beforeEach(() => {
  modeled.actor.removeAllListeners();
  Object.assign(modeled.actor, { pid: 701, ppid: 700, connected: true, channel: Object.freeze({ kind: "modeled-original-channel" }), send: (_message, done) => done?.() });
  modeled.processRead = null;
  modeled.onPlaced = null;
  modeled.trustFailure = null;
  modeled.runtimeFailure = null;
  modeled.nativeSpawn.mockReset().mockReturnValue({ onExit: vi.fn(), onData: vi.fn() });
  modeled.ready.mockReset().mockResolvedValue(undefined);
  modeled.terminate.mockReset().mockResolvedValue(undefined);
  modeled.supervisor.mockClear();
  modeled.entry.mockClear();
  globalThis[Symbol.for("cloudx-inert-broker-source-entry")] = modeled.entry;
});
afterEach(async () => {
  for (const reception of receptions.splice(0)) reception.close();
  modeled.actor.removeAllListeners();
  delete globalThis[Symbol.for("cloudx-inert-broker-source-entry")];
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeManagedSeedFixture(root);
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-original-broker-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "payloads"), { mode: 0o700 });
  const store = new ArtifactStore({ root: path.join(root, "artifacts"), allowLocalSources: true });
  const components = [];
  const pack = async (id, files, dependencies = []) => {
    const directory = path.join(root, id);
    await fs.mkdir(directory, { mode: 0o700 });
    for (const [name, bytes, mode = 0o444] of files) {
      await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await fs.writeFile(path.join(directory, name), bytes, { mode });
    }
    const component = await packComponent({ id, version: "1.0.0", directory, dependencies, outputDirectory: path.join(root, "payloads"),
      sourceBaseUrl: pathToFileURL(path.join(root, "payloads") + "/").href, provenance: "Inert source control. Not runtime qualification." });
    await store.install(component, { attempt: randomUUID() });
    components.push(component);
    return component;
  };
  const python = { schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: process.arch }, build: { version: "3.13.1", abi: "inert" },
    prefix: ".", executable: "bin/python", stdlib: "lib/python", extensions: "lib/extensions", importSearch: ["lib/python", "lib/extensions"],
    absentSearch: ["python.zip"], flags: ["-I", "-S", "-B"] };
  await pack("python", [["bin/python", inertElf("python"), 0o555], ["lib/python/os.py", "inert"], ["lib/extensions/empty", "inert"], ["python.json", canonicalJson(python)]]);
  await pack("provider", [["claude", inertElf("claude"), 0o555]]);
  await pack("helper", [["helper.py", "inert execution-json-v3 source fixture"]]);
  const elf = file => ({ file, interpreter: null, needed: [], rpath: null, runpath: null });
  const host = { schema: 1, kind: "external-host-abi-v1", ownership: "external-no-gc", platform: { os: "linux", arch: process.arch, kernelRelease: "modeled-kernel", cpuFeatures: [] },
    facilities: ["procfs", "subreaper", "parent-death-signal"], files: [], links: [], directories: [],
    elf: [elf({ componentId: "provider", path: "claude" }), elf({ componentId: "python", path: "bin/python" })],
    runtimeLoads: [{ consumer: { componentId: "python", path: "bin/python" }, files: [] }], resolver: { cache: null, searchDirectories: [], environment: "clean-loader-python-v1" } };
  await pack("abi", [["host.json", canonicalJson(host)]]);
  const node = await pack("node", [["node", inertElf("node-source-fixture"), 0o555]]);
  const core = await pack("core", [["role-bootstrap.mjs", "throw Error('inert bootstrap must not execute');", 0o555],
    ["host.mjs", "throw Error('inert host must not execute');", 0o555],
    ["broker.mjs", `export async function startReleaseRole(allocation, services) {
      globalThis[Symbol.for("cloudx-inert-broker-source-entry")]?.(allocation, services);
      return { identity: () => ({ component: allocation.role, generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7),
        pid: 701, pidNamespace: "pid:[41]", bootId: "11111111-1111-1111-1111-111111111111", processStarted: "11", instanceId: "fixture-broker-instance" }) };
    }`, 0o555]], components.map(component => component.id));
  const manifest = { schema: 3, release: "inert-broker-source", platform: `linux-${process.arch}`, components,
    runtime: { python: { componentId: "python", path: "python.json" }, hostAbi: { componentId: "abi", path: "host.json" } },
    entrypoints: { node: { componentId: "node", path: "node" }, host: { componentId: "core", path: "host.mjs" },
      bootstrap: { componentId: "core", path: "host.mjs" }, "role-bootstrap": { componentId: "core", path: "role-bootstrap.mjs" },
      broker: { componentId: "core", path: "broker.mjs" }, "credential-claude": { componentId: "provider", path: "claude", contract: "credential-provider-cli-v1" },
      "credential-supervisor": { componentId: "helper", path: "helper.py", contract: "execution-json-v3" } },
    contracts: { lifecycle: 1, broker: 1, state: "fixture" }, capabilities: { models: [], settings: [] }, checks: [],
    budgets: { fixtureBytes: 0, fixtureInodes: 0, headroomBytes: 0, headroomInodes: 0 } };
  vi.spyOn(os, "release").mockReturnValue("modeled-kernel");
  const read = fs.readFile.bind(fs);
  vi.spyOn(fs, "readFile").mockImplementation((file, ...args) => String(file) === "/proc/cpuinfo" ? Promise.resolve("flags :\n") : read(file, ...args));
  const digest = manifestDigest(manifest);
  const approvalDirectory = path.join(root, "approvals");
  await fs.mkdir(approvalDirectory, { mode: 0o700 });
  const keys = generateKeyPairSync("ed25519");
  const keyId = "ephemeral-source-fixture";
  await fs.writeFile(path.join(approvalDirectory, digest.slice(7) + ".json"), canonicalJson({ schema: 1, digest, manifest, keyId,
    signature: sign(null, Buffer.from(`cloudx-release:1:${digest}`), keys.privateKey).toString("base64") }), { mode: 0o444 });
  modeled.catalog = new ApprovedReleaseCatalog({ directory: approvalDirectory, trustedKeys: { [keyId]: keys.publicKey.export({ type: "spki", format: "pem" }) } });
  const program = await OriginalCredentialProgram.fromSelection(store, manifest, digest, "claude");
  const description = program.describe();
  const facts = (pid, parentPID, startTime) => ({ pid, parentPID, uid: process.getuid(), bootId, startTime, pidNamespace: namespace,
    mountNamespace: "mnt:[42]", networkNamespace: "net:[43]", executable: path.join(store.componentPath(node.digest), "node"), controlGroup: "/modeled/C.service" });
  modeled.facts = new Map([[700, facts(700, 699, "10")], [701, facts(701, 700, "11")], [702, facts(702, 700, "12")]]);
  const allocation = (role, pid) => ({ schema: 1, role, installationRoot: root, operationId: "operation", attempt: "attempt", allocationId: randomUUID(),
    allocationDigest: `sha256:${String(pid % 10).repeat(64)}`, hostInstanceId: "original-C", generation: 1, manifestDigest: digest,
    componentDigest: core.digest, components: components.map(component => component.digest), componentDirectories: components.map(component => store.componentPath(component.digest)),
    command: path.join(store.componentPath(node.digest), "node"), entry: path.join(store.componentPath(core.digest), "broker.mjs"),
    args: [path.join(store.componentPath(core.digest), "role-bootstrap.mjs"), path.join(root, "startup.json")], stage: "accepted" });
  const broker = allocation("broker", 701), lifecycle = allocation("lifecycle", 702);
  const execution = (role, pid) => ({ executionId: randomUUID(), pid, identity: `${bootId}:${pid - 690}`, bootId, pidNamespace: namespace,
    owner: { kind: "installation", hostInstanceId: "original-C", operationId: role.operationId, attemptId: role.attempt } });
  const brokerExecution = execution(broker, 701), lifecycleExecution = execution(lifecycle, 702);
  const brokerInstanceId = randomUUID(), lifecycleInstanceId = randomUUID();
  const runtime = allocation => ({ generation: 1, manifestDigest: digest, componentDigest: allocation.componentDigest, launchRef: reference(allocation) });
  const selected = { runtimes: { broker: runtime(broker), lifecycle: runtime(lifecycle) } };
  selected.runtimes.host = { generation: 1, manifestDigest: digest, componentDigest: core.digest };
  const lease = allocation => ({ kind: "role-launch", consumer: reference(allocation), hostInstanceId: "original-C", components: allocation.components });
  modeled.state = { active: structuredClone(selected), operations: { operation: { attempt: "attempt", manifestDigest: digest, manifest, roleLaunches: {
    broker: { ...broker, execution: brokerExecution, stage: "live", admission: "active", receipt: { instanceId: brokerInstanceId } },
    lifecycle: { ...lifecycle, execution: lifecycleExecution, stage: "live", admission: "active", receipt: { instanceId: lifecycleInstanceId } },
  } } }, leases: { [`role:${broker.allocationId}`]: lease(broker), [`role:${lifecycle.allocationId}`]: lease(lifecycle) },
  handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap", operationId: "operation", attempt: "attempt", ownerHostInstanceId: "original-C", stage: "complete", selected,
    mutator: { epoch: 1, transferId: "transfer", identity: { hostInstanceId: "original-C", pid: 700, processIdentity: `${bootId}:10`, pidNamespace: namespace } } } }, consumedSettlements: {} };
  const transfer = modeled.state.handoffs["original-bootstrap"];
  transfer.transferId = "transfer";
  modeled.service = { manager: { pid: 698, uid: process.getuid(), uniqueName: ":1.2", version: "259", startTime: "9", executable: "/usr/lib/systemd/systemd" },
    unit: { id: "C.service", invocationId: "d".repeat(32), controlGroup: "/modeled/C.service", mainPID: 700, notifyAccess: "main", activeState: "active", subState: "running" } };
  const service = { unit: modeled.service.unit.id, invocationId: modeled.service.unit.invocationId, controlGroup: modeled.service.unit.controlGroup };
  modeled.startupDescriptor = { file: broker.args[1], bootTargetDigest: `sha256:${"e".repeat(64)}`, configuration: { host: { root, approvalDirectory } }, assertCurrent: async () => {} };
  transfer.bootstrap = { topology: "managed-service-child", command: broker.command, entry: path.join(store.componentPath(core.digest), "host.mjs"),
    configurationFile: broker.args[1], bootTargetDigest: modeled.startupDescriptor.bootTargetDigest, service };
  transfer.helper = { identity: structuredClone(transfer.mutator.identity), manager: { ...modeled.service.manager, ...service } };
  modeled.commands = new Map([[700, [broker.command, transfer.bootstrap.entry, broker.args[1], ""].join("\0")], [701, [broker.command, ...broker.args, ""].join("\0")]]);
  Object.assign(modeled.actor, { argv: [broker.command, ...broker.args], execPath: broker.command });
  modeled.scope = { unit: `cloudx-role-broker-${broker.allocationId}.scope`, invocationId: "f".repeat(32), controlGroup: "/modeled/B.scope", activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true, device: "1", inode: "20" };
  const directory = path.join(root, "data/account-credential-executions", randomUUID());
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const binding = { executionId: path.basename(directory), directory, bootId, pidNamespace: namespace };
  const home = path.join(root, "data/pending-home");
  const environment = { HOME: home, PATH: "/not-used-to-find-python", FIXTURE_SECRET: "private-launch-memory" };
  const file = path.join(directory, "launch-environment.json");
  await fs.writeFile(file, canonicalJson({ schema: 1, environment }), { mode: 0o600 });
  const info = await fs.lstat(file, { bigint: true }), dir = await fs.lstat(directory, { bigint: true });
  const environmentFile = { kind: "owned-launch-environment-v1", basename: "launch-environment.json", identity: {
    device: String(info.dev), inode: String(info.ino), uid: Number(info.uid), mode: 0o600, size: String(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs) } };
  const mutationId = randomUUID();
  const writer = { kind: "owned-credential-mutation", mutation: { mutationId, accountId: "account", storeId: "store", lifecycleInstanceId,
    providerId: "claude", purpose: "interactive-login" }, before: digest, allocationDigest: lifecycle.allocationDigest, role: reference(lifecycle), execution: lifecycleExecution };
  const terminal = { schema: 1, sessionId: randomUUID(), broker: { reference: reference(broker), allocationDigest: broker.allocationDigest, instanceId: brokerInstanceId },
    program: description, args: ["--settings", path.join(home, ".cloudx-account-policy/settings.json"), "auth", "login"], cwd: home,
    environmentFile, environmentDigest: credentialEnvironmentDigest(environmentFile), directoryIdentity: { device: String(dir.dev), inode: String(dir.ino), uid: Number(dir.uid), mode: 0o700 } };
  const enrolled = { step: "interactive-login", binding, stage: "reserved", terminal };
  const credentialLease = { kind: "account-credential", components: description.components, consumer: writer, executions: [enrolled] };
  modeled.state.leases[`account-credential:${mutationId}`] = credentialLease;
  modeled.state.handoffs["account-authority:account"] = { credentialWriter: writer };
  const options = { cwd: home, cols: 80, rows: 24, sessionId: terminal.sessionId, execution: binding, managedCredential: { schema: 1, mutationId, program: description } };
  const frame = { type: "cloudx-role-start", allocation: broker, execution: brokerExecution };
  modeled.actor.send = startupSend;
  const captured = vi.spyOn(PendingBrokerCredentialPrograms, "capture");
  const startup = ManagedRoleStartup.capture();
  const reception = captured.mock.results.at(-1).value;
  captured.mockRestore();
  receptions.push(startup);
  function startupSend(message, done) {
    if (message.type === "cloudx-role-placed") {
      const placement = { kind: "managed-role-scope", observation: { host: { ...structuredClone(modeled.service), self: structuredClone(modeled.facts.get(700)) },
        execution: structuredClone(modeled.facts.get(701)), scope: structuredClone(modeled.scope) } };
      broker.placement = placement;
      Object.assign(modeled.state.operations.operation.roleLaunches.broker, { placement, stage: "dispatched" });
      modeled.actor.emit("message", frame);
      modeled.onPlaced?.(frame);
    }
    done?.();
  }
  const receive = async () => {
    const work = startup.receive();
    modeled.actor.emit("message", { type: "cloudx-role-place", schema: 1, reference: reference(broker), allocationDigest: broker.allocationDigest, executionId: brokerExecution.executionId });
    await work;
    modeled.state.operations.operation.roleLaunches.broker.stage = "live";
    return startup.originalBrokerPrograms();
  };
  const prepare = context => context.prepare(brokerInstanceId, description.command, terminal.args, options);
  const placeFrame = { type: "cloudx-role-place", schema: 1, reference: reference(broker), allocationDigest: broker.allocationDigest, executionId: brokerExecution.executionId };
  return { root, store, manifest, program, broker, lifecycle, frame, placeFrame, reception, startup, receive, prepare, options, terminal, credentialLease, writer, environment, file, enrolled, brokerInstanceId };
}

it("verifies actual inert component/Python/helper bytes from the captured C selection, without executing them", async () => {
  const source = await fixture(), context = await source.receive();
  const program = await source.prepare(context);
  expect(program).toBeInstanceOf(OriginalCredentialProgram);
  expect(program).not.toBe(source.program);
  expect(program.describe()).toEqual(source.program.describe());
  expect(await context.launchEnvironment(program)).toEqual(source.environment);
  await context.assertCurrent(program);
  expect(() => context.assertAllocation(structuredClone(source.broker))).not.toThrow();
  await expect(context.assertCurrent(source.program)).rejects.toThrow(/original|prepared|enrolled/i);
  await expect(context.assertCurrent(Object.create(OriginalCredentialProgram.prototype))).rejects.toThrow();
  expect(() => new OriginalBrokerCredentialPrograms()).toThrow();
});

it.each(["unreceived", "copy", "late"])("does not construct authority from a %s role-start frame", async kind => {
  const source = await fixture();
  let reception = source.reception;
  if (kind === "copy") modeled.actor.emit("message", source.frame);
  if (kind === "late") {
    reception.close();
    modeled.actor.emit("message", source.frame);
    reception = PendingBrokerCredentialPrograms.capture();
    receptions.push(reception);
  }
  await expect(reception.receive(kind === "copy" ? structuredClone(source.frame) : source.frame, source.startup)).rejects.toThrow(/original|received|frame/i);
});

it("ignores placement preface frames but keeps the entry-time capture until actual role-start claim", async () => {
  const source = await fixture();
  modeled.actor.emit("message", { type: "unrelated-control" });
  expect(modeled.actor.listenerCount("message")).toBe(2);
  const context = await source.receive();
  expect(context).toBeInstanceOf(OriginalBrokerCredentialPrograms);
  expect(modeled.actor.listenerCount("message")).toBe(1);
  await expect(source.reception.receive(source.frame, source.startup)).rejects.toThrow();
});

it("refuses duplicate original role-start delivery before claim and detaches its receiver on failure", async () => {
  const source = await fixture();
  modeled.onPlaced = frame => modeled.actor.emit("message", structuredClone(frame));
  await expect(source.receive()).rejects.toThrow(/original|source|channel|duplicate/i);
});

it.each(["channel", "send", "ppid", "connected"])("refuses %s drift after capture and before actual frame delivery", async field => {
  const source = await fixture();
  modeled.actor[field] = ({ channel: {}, send: () => {}, ppid: 699, connected: false })[field];
  await expect(source.receive()).rejects.toThrow(/source|channel|parent|original/i);
});

it("keeps a compatible web switch valid without switching the C-enrolled program to B's manifest guess", async () => {
  const source = await fixture(), context = await source.receive();
  modeled.state.active.generation = 5;
  modeled.state.active.manifestDigest = "sha256:" + "f".repeat(64);
  modeled.state.active.runtimes.web = { generation: 5, manifestDigest: "sha256:" + "f".repeat(64) };
  expect((await source.prepare(context)).describe()).toEqual(source.terminal.program);
});

it("keeps the original C/B source after C reparents from A to its manager, without adopting a new C", async () => {
  const source = await fixture();
  modeled.facts.get(700).parentPID = 699;
  const context = await source.receive();
  modeled.facts.get(700).parentPID = 698;
  expect((await source.prepare(context)).describe()).toEqual(source.program.describe());
  expect(modeled.facts.get(701).parentPID).toBe(700);
  expect(modeled.nativeSpawn).not.toHaveBeenCalled();
});

it("uses the C-enrolled manifest even when the pinned live B came from another release", async () => {
  const source = await fixture(), context = await source.receive();
  const manifest = { ...source.manifest, release: "new-C-enrolled-program-selection" };
  const digest = manifestDigest(manifest);
  modeled.state.operations["enrolled-program"] = { manifest, manifestDigest: digest };
  const program = await OriginalCredentialProgram.fromSelection(source.store, manifest, digest, "claude");
  source.options.managedCredential.program = program.describe();
  source.terminal.program = program.describe();
  expect(digest).not.toBe(source.broker.manifestDigest);
  expect((await source.prepare(context)).describe().manifestDigest).toBe(digest);
});

it.each([
  ["C epoch", source => { modeled.state.handoffs["original-bootstrap"].mutator.epoch++; }],
  ["C birth", source => { modeled.facts.get(700).startTime = "99"; }],
  ["B parent", source => { modeled.facts.get(701).parentPID = 699; }],
  ["B namespace", source => { modeled.facts.get(701).mountNamespace = "mnt:[99]"; }],
  ["B UID", source => { modeled.facts.get(701).uid++; }],
  ["B birth", source => { modeled.facts.get(701).startTime = "99"; }],
  ["B executable", source => { modeled.facts.get(701).executable = "/foreign/node"; }],
  ["L writer", source => { source.writer.mutation.lifecycleInstanceId = randomUUID(); }],
  ["L source lease", source => { delete modeled.state.leases[`role:${source.lifecycle.allocationId}`]; }],
  ["B instance", source => { source.terminal.broker.instanceId = randomUUID(); }],
  ["C manifest bytes", source => { modeled.state.operations.operation.manifest.release = "tampered"; }],
  ["pending child", source => { source.enrolled.stage = "completed"; }],
  ["program roots", source => { source.credentialLease.components = []; }],
  ["fixed policy path", source => { source.terminal.args[1] = "/foreign/policy.json"; }],
])("refuses %s drift before PTY admission", async (_name, change) => {
  const source = await fixture(), context = await source.receive();
  change(source);
  await expect(source.prepare(context)).rejects.toThrow();
});

it("checks source again after asynchronous component verification", async () => {
  const source = await fixture(), context = await source.receive();
  const original = ArtifactStore.prototype.verify;
  vi.spyOn(ArtifactStore.prototype, "verify").mockImplementation(async function (...args) {
    const result = await original.apply(this, args);
    modeled.actor.connected = false;
    return result;
  });
  await expect(source.prepare(context)).rejects.toThrow(/source|original|channel/i);
});

it.each(["channel", "kernel namespace", "C epoch"])("does not revive the captured source after observed %s loss is restored", async kind => {
  const source = await fixture(), context = await source.receive();
  const channel = modeled.actor.channel;
  const namespace = modeled.facts.get(700).mountNamespace;
  const epoch = modeled.state.handoffs["original-bootstrap"].mutator.epoch;
  if (kind === "channel") modeled.actor.channel = {};
  if (kind === "kernel namespace") modeled.facts.get(700).mountNamespace = "mnt:[99]";
  if (kind === "C epoch") modeled.state.handoffs["original-bootstrap"].mutator.epoch++;
  await expect(source.prepare(context)).rejects.toThrow();
  modeled.actor.channel = channel;
  modeled.facts.get(700).mountNamespace = namespace;
  modeled.state.handoffs["original-bootstrap"].mutator.epoch = epoch;
  await expect(source.prepare(context)).rejects.toThrow(/source|channel|namespace|epoch|original/i);
});

it("checks actual store.verify boolean, not merely fulfillment", async () => {
  const source = await fixture(), context = await source.receive();
  vi.spyOn(ArtifactStore.prototype, "verify").mockResolvedValue(false);
  await expect(source.prepare(context)).rejects.toThrow(/verify|component|program/i);
});

it.each([["provider", "claude"], ["helper", "helper.py"], ["python", "lib/python/os.py"], ["abi", "host.json"]])(
  "rechecks the actual %s component bytes, not just the retained description", async (componentId, file) => {
    const source = await fixture(), context = await source.receive(), program = await source.prepare(context);
    const component = source.manifest.components.find(component => component.id === componentId);
    const target = path.join(source.store.componentPath(component.digest), file);
    await fs.chmod(target, 0o644);
    await fs.appendFile(target, "tampered-inert-bytes");
    await expect(context.assertCurrent(program)).rejects.toThrow();
    expect(modeled.nativeSpawn).not.toHaveBeenCalled();
  });

it("refuses a stripped managed descriptor for its enrolled execution or private home", async () => {
  const source = await fixture(), context = await source.receive();
  expect(() => context.assertUnmanaged(source.options)).toThrow(/credential|managed|enrolled/i);
  expect(() => context.assertUnmanaged({ cwd: source.options.cwd })).toThrow();
  expect(() => context.assertUnmanaged({ cwd: "/other" })).not.toThrow();
  delete source.enrolled.terminal;
  expect(() => context.assertUnmanaged(source.options)).toThrow(/credential|managed|enrolled/i);
});

it("allows unrelated ordinary use of the same vendor without weakening the enrolled credential execution/home fence", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  const originalLease = canonicalJson(source.credentialLease);
  expect(() => context.assertUnmanaged({ cwd: "/other-account", execution: {
    executionId: "other-execution", directory: "/other-account/execution", bootId, pidNamespace: namespace,
  } })).not.toThrow();
  expect(() => context.assertUnmanaged(source.options)).toThrow(/credential|managed|enrolled/i);
  const directory = path.join(source.root, "ordinary-receipts");
  await fs.mkdir(directory, { mode: 0o700 });
  const factory = NodePtyTerminalProcessFactory.managed(context);
  await factory.spawn(source.program.describe().command, ["--version"], { cwd: source.root, env: {}, cols: 80, rows: 24,
    execution: { executionId: randomUUID(), directory, bootId, pidNamespace: namespace } });
  expect(modeled.nativeSpawn).toHaveBeenCalledOnce();
  expect(modeled.nativeSpawn.mock.calls[0][1]).toContain(source.program.describe().command);
  expect(canonicalJson(source.credentialLease)).toBe(originalLease);
  expect((await source.prepare(context)).describe()).toEqual(source.program.describe());
});

it.each(["mode", "link", "bytes", "inode", "oversize"])("refuses %s changes to the original private launch environment", async change => {
  const source = await fixture(), context = await source.receive();
  const program = await source.prepare(context);
  if (change === "mode") await fs.chmod(source.file, 0o644);
  if (change === "link") { await fs.rename(source.file, source.file + ".old"); await fs.symlink(source.file + ".old", source.file); }
  if (change === "bytes") await fs.writeFile(source.file, canonicalJson({ schema: 1, environment: { HOME: "another" } }));
  if (change === "inode") { await fs.rename(source.file, source.file + ".old"); await fs.copyFile(source.file + ".old", source.file); }
  if (change === "oversize") await fs.appendFile(source.file, "x".repeat(128 * 1024));
  await expect(context.launchEnvironment(program)).rejects.toThrow();
});

it("launches the one existing supervisor with the actual verified Python/helper and sealed environment", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  const factory = NodePtyTerminalProcessFactory.managed(context);
  await factory.spawn(source.terminal.program.command, source.terminal.args, source.options, source.brokerInstanceId);
  const description = source.terminal.program;
  expect(modeled.nativeSpawn).toHaveBeenCalledExactlyOnceWith(description.supervisor.command,
    ["-I", "-S", "-B", description.supervisor.helper, source.options.execution.directory, String(process.pid), JSON.stringify(source.options.execution), description.command, ...source.terminal.args],
    { name: "xterm-256color", cwd: source.options.cwd, env: source.environment, cols: 80, rows: 24 });
  expect(modeled.supervisor).toHaveBeenCalledExactlyOnceWith(modeled.nativeSpawn.mock.results[0].value, source.options.execution.directory, source.options.execution);
  expect(modeled.ready).toHaveBeenCalledOnce();
  expect(modeled.terminate).not.toHaveBeenCalled();
});

it("never loads/spawns a native PTY when a managed request has no genuine broker source", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture();
  const factory = new NodePtyTerminalProcessFactory();
  await expect(factory.spawn(source.terminal.program.command, source.terminal.args, source.options)).rejects.toThrow(/original|managed/i);
  expect(modeled.nativeSpawn).not.toHaveBeenCalled();
  expect(() => NodePtyTerminalProcessFactory.managed(Object.create(OriginalBrokerCredentialPrograms.prototype))).toThrow();
});

it("refuses old helper receipts instead of treating them as a new managed launch", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  await fs.writeFile(path.join(source.options.execution.directory, "ready.json"), '{"ready":true}', { mode: 0o600 });
  const factory = NodePtyTerminalProcessFactory.managed(context);
  await expect(factory.spawn(source.terminal.program.command, source.terminal.args, source.options, source.brokerInstanceId)).rejects.toThrow(/receipt|launch inputs/i);
  expect(modeled.nativeSpawn).not.toHaveBeenCalled();
});

it.each(["loader override", "malformed JSON"])("refuses %s in the private file without disclosing its values", async kind => {
  const source = await fixture(), context = await source.receive();
  await fs.writeFile(source.file, kind === "loader override"
    ? canonicalJson({ schema: 1, environment: { HOME: source.options.cwd, LD_PRELOAD: "never-disclose-fixture-value" } })
    : '{"schema":1,"environment":{"SECRET":"never-disclose-fixture-value",}');
  const current = await fs.lstat(source.file, { bigint: true });
  Object.assign(source.terminal.environmentFile.identity, { size: String(current.size), mtimeNs: String(current.mtimeNs), ctimeNs: String(current.ctimeNs) });
  source.terminal.environmentDigest = credentialEnvironmentDigest(source.terminal.environmentFile);
  const failure = await source.prepare(context).catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).not.toContain("never-disclose-fixture-value");
  expect(modeled.nativeSpawn).not.toHaveBeenCalled();
});

it("joins the same supervisor if original source is lost after its ready receipt", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  modeled.ready.mockImplementation(async () => { modeled.actor.connected = false; });
  const factory = NodePtyTerminalProcessFactory.managed(context);
  await expect(factory.spawn(source.terminal.program.command, source.terminal.args, source.options, source.brokerInstanceId)).rejects.toThrow(/channel|source|original/i);
  expect(modeled.nativeSpawn).toHaveBeenCalledOnce();
  expect(modeled.terminate).toHaveBeenCalledOnce();
});

it("preserves both admission and same-supervisor cleanup errors without a replacement launch", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  const readiness = Error("modeled ready failed"), cleanup = Error("modeled cleanup unknown");
  modeled.ready.mockRejectedValue(readiness);
  modeled.terminate.mockRejectedValue(cleanup);
  const factory = NodePtyTerminalProcessFactory.managed(context);
  const failure = await factory.spawn(source.terminal.program.command, source.terminal.args, source.options, source.brokerInstanceId).catch(error => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([readiness, cleanup]);
  expect(modeled.nativeSpawn).toHaveBeenCalledOnce();
});

function originalBootstrapFrame(source) {
  return source.frame;
}

it("injects the genuine captured B context through actual role-bootstrap delivery before entry startup", async () => {
  const source = await fixture(), frame = originalBootstrapFrame(source);
  const startup = runRoleBootstrap(source.startup);
  modeled.actor.emit("message", source.placeFrame);
  await startup;
  expect(modeled.entry).toHaveBeenCalledOnce();
  const [allocation, services] = modeled.entry.mock.calls[0];
  expect(services.brokerCredentialPrograms).toBeInstanceOf(OriginalBrokerCredentialPrograms);
  services.brokerCredentialPrograms.assertAllocation(allocation);
  modeled.state.operations.operation.roleLaunches.broker.stage = "live";
  expect((await source.prepare(services.brokerCredentialPrograms)).describe()).toEqual(source.program.describe());
});

it("captures the imported channel at bootstrap entry, not after delivery or initial awaits", async () => {
  const source = await fixture(), frame = originalBootstrapFrame(source);
  const startup = runRoleBootstrap(source.startup);
  modeled.actor.channel = Object.freeze({ kind: "late-replacement" });
  modeled.actor.emit("message", source.placeFrame);
  await expect(startup).rejects.toThrow(/source|channel|original/i);
  expect(modeled.entry).not.toHaveBeenCalled();
});

it("does not treat a supplied process-shaped parent as original B authority", async () => {
  const source = await fixture(), frame = originalBootstrapFrame(source);
  const fakeParent = Object.assign(new EventEmitter(), { pid: 701, ppid: 700, connected: true, channel: modeled.actor.channel, send: modeled.actor.send });
  const startup = runRoleBootstrap(fakeParent);
  fakeParent.emit("message", frame);
  await expect(startup).rejects.toThrow(/captured|original|parent/i);
  expect(modeled.entry).not.toHaveBeenCalled();
});

it("retains the launch intent before asynchronous verification so caller mutations cannot redirect the native invocation", async () => {
  const { NodePtyTerminalProcessFactory } = await import("../../apps/server/src/terminal/NodePtyTerminalProcess.js");
  const source = await fixture(), context = await source.receive();
  const factory = NodePtyTerminalProcessFactory.managed(context);
  const options = structuredClone(source.options), args = [...source.terminal.args];
  const startup = factory.spawn(source.terminal.program.command, args, options, source.brokerInstanceId);
  options.cwd = "/caller-replacement";
  options.execution.directory = "/caller-replacement";
  args[1] = "/caller-replacement";
  await startup;
  expect(modeled.nativeSpawn.mock.calls[0][2].cwd).toBe(source.terminal.cwd);
  expect(modeled.nativeSpawn.mock.calls[0][1]).toContain(source.terminal.args[1]);
  expect(modeled.nativeSpawn.mock.calls[0][1]).not.toContain("/caller-replacement");
});

it.each(["trustFailure", "runtimeFailure"])("rechecks its retained managed %s before credential launch and never revives a restored source", async field => {
  const source = await fixture(), context = await source.receive();
  const failure = Error(`Controlled original ${field} drift`);
  modeled[field] = failure;
  await expect(source.prepare(context)).rejects.toBe(failure);
  modeled[field] = null;
  await expect(source.prepare(context)).rejects.toBe(failure);
  expect(modeled.nativeSpawn).not.toHaveBeenCalled();
});
