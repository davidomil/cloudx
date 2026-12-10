import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const modeled = vi.hoisted(() => ({ trace: [], failure: null, state: null, allocation: null, scope: null, child: null }));
const identity = "11111111-1111-1111-1111-111111111111:10";
const checkpoint = name => {
  modeled.trace.push(name);
  if (modeled.failure === name) throw Error(`Modeled ${name} failed.`);
};

vi.mock("node:child_process", () => ({ spawn: (command, args, options) => {
  checkpoint("spawn");
  modeled.dispatch = { command, args: [...args], options: structuredClone(options) };
  const child = Object.assign(new EventEmitter(), { pid: 999, connected: true, exitCode: null, signalCode: null, channel: Object.freeze({}) });
  child.send = vi.fn((message, callback) => {
    if (!modeled.realExchange) return;
    let reply;
    if (message.type === "cloudx-role-place") {
      checkpoint("placed signal");
      reply = { ...message, type: "cloudx-role-placed" };
    } else if (message.type === "cloudx-role-start") {
      checkpoint("role start");
      modeled.allocation = message.allocation;
      expect(modeled.state.operations.update.roleLaunches.web.stage).toBe("dispatched");
      expect(modeled.state.operations.update.roleLaunches.web.placement.kind).toBe("managed-role-scope");
      reply = { type: "cloudx-role-ready", allocationDigest: message.allocation.allocationDigest,
        endpoint: message.allocation.endpoint, instanceId: "11111111-1111-1111-1111-111111111112",
        pid: child.pid, processIdentity: message.execution.identity };
    } else throw Error("Unexpected original source message.");
    queueMicrotask(() => { child.emit("message", reply); setImmediate(() => callback(null)); });
    return false;
  });
  modeled.child = child;
  queueMicrotask(() => {
    child.emit("spawn");
    if (modeled.realExchange) child.emit("message", { type: "managed-role-listening", schema: 1 });
  });
  return child;
}, execFile: vi.fn() }));
vi.mock("node:fs/promises", () => ({ default: {
  open: async () => ({ read: async bytes => Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(bytes), close: async () => {} }),
  readlink: async () => "pid:[304]",
} }));
vi.mock("./process-identity.mjs", () => ({ processIdentity: async () => identity }));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: class {
  #valid = true;
  #configuration;
  constructor(configuration) { this.#configuration = configuration; Object.freeze(this); }
  get file() { return "/private/startup.json"; }
  get bootTargetDigest() { return `sha256:${"f".repeat(64)}`; }
  get configuration() { return this.#configuration; }
  async assertCurrent() { expect(this.#valid).toBe(true); checkpoint("descriptor"); }
} }));
vi.mock("./journal.mjs", async original => ({ ...await original(), ReleaseJournal: class {
  #bound = true;
  root = "/installation";
  assertOriginalMutator() { expect(this.#bound).toBe(true); }
  readExisting(read) { return read(modeled.state); }
  async withTransaction(change) {
    const result = await change(modeled.state);
    if (Object.values(modeled.state.operations.update.roleLaunches ?? {}).some(allocation => allocation.stage === "dispatched")) checkpoint("dispatched");
    return result;
  }
} }));
vi.mock("./managed-role-placement.mjs", async original => ({ ...await original(), ManagedRolePlacement: class {
  async retainChild(input) {
    checkpoint("retain"); expect(input.child).toBe(modeled.child);
    modeled.scope.scope.unit = `cloudx-role-${input.role}-${input.allocationId}.scope`;
    modeled.scope.execution.executable = input.command;
    return Object.freeze({ candidate: true });
  }
  async assertRetained(candidate) { checkpoint("retained"); expect(candidate).toEqual({ candidate: true }); }
  async acceptScope(candidate) { checkpoint("accept"); expect(candidate).toEqual({ candidate: true }); return Object.freeze({ scope: true }); }
  async assertCurrent(scope) {
    checkpoint("scope");
    expect(scope).toEqual({ scope: true });
    const observed = structuredClone(modeled.scope);
    modeled.observeScope?.(observed, modeled.trace.filter(name => name === "scope").length);
    return observed;
  }
} }));
vi.mock("./managed-role-startup-exchange.mjs", async original => {
  const { ManagedRoleStartupExchange } = await original();
  return { ManagedRoleStartupExchange: class {
  constructor(input) {
    checkpoint("capture exchange"); expect(input.child).toBe(modeled.child);
    if (modeled.realExchange) return new ManagedRoleStartupExchange(input);
  }
  async waitListening() { checkpoint("listening"); }
  async place() { checkpoint("placed signal"); }
  async start(allocation, execution) {
    checkpoint("role start");
    expect(modeled.trace.indexOf("accept")).toBeLessThan(modeled.trace.lastIndexOf("dispatched"));
    expect(modeled.trace.lastIndexOf("dispatched")).toBeLessThan(modeled.trace.indexOf("role start"));
    expect(modeled.state.operations.update.roleLaunches[allocation.role].placement).toEqual({ kind: "managed-role-scope", observation: modeled.scope });
    modeled.allocation = allocation;
    return { type: "cloudx-role-ready", allocationDigest: allocation.allocationDigest, endpoint: allocation.endpoint,
      instanceId: "11111111-1111-1111-1111-111111111112", pid: execution.pid, processIdentity: execution.identity };
  }
  assertCurrent() { checkpoint("exchange current"); }
  close() { checkpoint("close exchange"); }
} };
});

import { OriginalRoleLaunches } from "./role-launches.mjs";
import { ManagedRolePlacement } from "./managed-role-placement.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { ReleaseJournal } from "./journal.mjs";

const hash = letter => `sha256:${letter.repeat(64)}`;
function fixture() {
  const components = ["web", "node", "bootstrap"].map((id, index) => ({ id, digest: hash("abc"[index]),
    dependencies: id === "web" ? ["node", "bootstrap"] : [], files: id === "web" ? [{ path: "public/index.html" }] : [] }));
  const manifest = { components, entrypoints: { web: { componentId: "web", path: "web.mjs" },
    node: { componentId: "node", path: "node" }, "role-bootstrap": { componentId: "bootstrap", path: "role-bootstrap.mjs" } } };
  const state = { revision: 0, active: { operationId: "update", generation: 1, manifestDigest: hash("d"),
    runtimes: { web: { generation: 1, manifestDigest: hash("d"), componentDigest: hash("a") },
      lifecycle: { launchRef: { operationId: "prior", role: "lifecycle", allocationId: "original-lifecycle" } } } },
    operations: { update: { id: "update", attempt: "attempt", stage: "committed", manifestDigest: hash("d"), manifest },
      prior: { roleLaunches: { lifecycle: { allocationId: "original-lifecycle", hostInstanceId: "host", endpoint: "/installation/lifecycle.sock" } } } },
    handoffs: { "original-bootstrap": { bootstrap: { topology: "managed-service-child", configurationFile: "/private/startup.json",
      bootTargetDigest: hash("f") }, mutator: { identity: { hostInstanceId: "host", pid: process.pid } } } }, leases: {} };
  modeled.state = state;
  modeled.scope = { host: { self: { pid: process.pid, parentPID: process.ppid, startTime: "5", uid: process.getuid(),
    bootId: identity.split(":")[0], executable: "/original/node", controlGroup: "/managed.service", pidNamespace: "pid:[304]", mountNamespace: "mnt:[305]", networkNamespace: "net:[306]" },
    manager: { pid: 42, uid: process.getuid(), uniqueName: ":1.304", version: "259", startTime: "1", executable: "/usr/lib/systemd/systemd" },
    unit: { id: "managed.service", invocationId: "a".repeat(32), controlGroup: "/managed.service", mainPID: process.pid,
      notifyAccess: "main", activeState: "activating", subState: "start" } },
    execution: { pid: 999, parentPID: process.pid, uid: process.getuid(), bootId: identity.split(":")[0], startTime: "10",
      controlGroup: "/original.scope", executable: "/original/node", pidNamespace: "pid:[304]", mountNamespace: "mnt:[305]", networkNamespace: "net:[306]" },
    scope: { unit: "original.scope", invocationId: "b".repeat(32), controlGroup: "/original.scope", device: "1", inode: "2",
      activeState: "active", subState: "running", killMode: "control-group", sendSIGKILL: true } };
  const configurations = { web: { endpoint: "/installation/web.sock", env: { CLOUDX_TRUSTED_ORIGINS: "http://localhost:7777" },
    assets: { componentId: "web", path: "public" } } };
  const startup = new ManagedStartupConfig({ host: { root: "/installation", socketPath: "/installation/control.sock", roleConfigurations: configurations } });
  const journal = new ReleaseJournal();
  const options = { journal, store: { componentPath: digest => `/installation/artifacts/${digest.slice(7)}`, has: async () => true },
    hostInstanceId: "host", parent: new EventEmitter(), configurations, placement: new ManagedRolePlacement(), startup };
  const launches = () => {
    const registry = new OriginalRoleLaunches(options);
    registry.observe = vi.fn(async () => ({ launchRef: modeled.allocation?.allocationId }));
    return registry;
  };
  return { state, startup, options, launches };
}

beforeEach(() => {
  modeled.trace = [];
  modeled.failure = null;
  modeled.allocation = null;
  modeled.scope = null;
  modeled.child = null;
  modeled.observeScope = null;
  modeled.dispatch = null;
  modeled.realExchange = false;
});

it("requires the concrete retained startup descriptor for managed placement", () => {
  const context = fixture();
  expect(() => context.launches()).not.toThrow();
  delete context.options.startup;
  expect(() => context.launches()).toThrow(/descriptor|startup/);
});

it("does not attach a managed descriptor to the old original-scope branch", () => {
  const context = fixture();
  context.options.placement = new SystemdOriginalPlacement();
  expect(() => context.launches()).toThrow(/managed|descriptor|startup/);
});

it("accepts the original scope independently before recording dispatch and sending role-start", async () => {
  const context = fixture();
  const registry = context.launches();
  await registry.launch("update", "web");
  const stored = context.state.operations.update.roleLaunches.web;
  expect(stored.stage).toBe("live");
  expect(stored.args.at(-1)).toBe(context.startup.file);
  expect(modeled.dispatch.args).toEqual(stored.args);
  expect(modeled.dispatch.options.env.XDG_RUNTIME_DIR).toBe(`/run/user/${process.getuid()}`);
  expect(modeled.dispatch.options.env.DBUS_SESSION_BUS_ADDRESS).toBe(`unix:path=/run/user/${process.getuid()}/bus`);
  expect(modeled.dispatch.options.env).not.toHaveProperty("NOTIFY_SOCKET");
  expect(stored.placement).toEqual({ kind: "managed-role-scope", observation: modeled.scope });
  expect(modeled.trace.indexOf("retain")).toBeLessThan(modeled.trace.indexOf("placed signal"));
  expect(modeled.trace.indexOf("retained")).toBeLessThan(modeled.trace.indexOf("placed signal"));
  expect(modeled.trace.indexOf("placed signal")).toBeLessThan(modeled.trace.indexOf("accept"));
  expect(modeled.trace).toContain("close exchange");
  expect(context.state.leases[`role:${stored.allocationId}`].kind).toBe("role-launch");
});

it("joins the actual phase transport before starting a role, including a response before its send callback", async () => {
  const context = fixture();
  modeled.realExchange = true;
  await context.launches().launch("update", "web");
  const stored = context.state.operations.update.roleLaunches.web;
  expect(stored.stage).toBe("live");
  expect(modeled.trace.indexOf("accept")).toBeGreaterThan(modeled.trace.indexOf("placed signal"));
  expect(modeled.trace.indexOf("role start")).toBeGreaterThan(modeled.trace.indexOf("accept"));
  expect(modeled.child.send).toHaveBeenCalledTimes(2);
  expect(modeled.child.listenerCount("message")).toBe(0);
});

it.each(["selected generation", "bootstrap descriptor", "root lease", "execution", "launch arguments"])(
  "refuses changed %s after the last pending-child check and before offering placement", async changed => {
    const context = fixture();
    modeled.realExchange = true;
    const registry = context.launches();
    const placement = context.options.placement;
    const original = placement.assertRetained.bind(placement);
    let currentChecks = 0;
    placement.assertRetained = async candidate => {
      await original(candidate);
      if (++currentChecks !== 2) return;
      const stored = context.state.operations.update.roleLaunches.web;
      if (changed === "selected generation") context.state.active.runtimes.web.generation++;
      if (changed === "bootstrap descriptor") context.state.handoffs["original-bootstrap"].bootstrap.configurationFile = "/changed/startup.json";
      if (changed === "root lease") context.state.leases[`role:${stored.allocationId}`].components = [];
      if (changed === "execution") stored.execution.executionId = "foreign";
      if (changed === "launch arguments") stored.args.push("foreign");
    };
    await expect(registry.launch("update", "web")).rejects.toThrow();
    expect(modeled.trace).not.toContain("placed signal");
    expect(modeled.trace).not.toContain("role start");
    expect(context.state.operations.update.roleLaunches.web.stage).toBe("unknown");
  },
);

it("derives the lifecycle control endpoint from its retained descriptor rather than caller environment", async () => {
  const context = fixture();
  context.options.configurations.lifecycle = { endpoint: "/installation/lifecycle.sock", env: { CLOUDX_DATA_DIR: "/installation/data" } };
  context.state.operations.update.manifest.entrypoints.lifecycle = { componentId: "web", path: "lifecycle.mjs" };
  context.state.active.runtimes.lifecycle = { generation: 1, manifestDigest: hash("d"), componentDigest: hash("a") };
  Object.assign(context.state.handoffs["original-bootstrap"], { schema: 1, kind: "original-bootstrap", operationId: "update", attempt: "attempt", stage: "selection-committed",
    ownerHostInstanceId: "host", selected: structuredClone(context.state.active) });
  await context.launches().launch("update", "lifecycle");
  expect(modeled.dispatch.options.env.CLOUDX_RELEASE_CONTROL_SOCKET).toBe("/installation/control.sock");
  expect(context.options.configurations.lifecycle.env).not.toHaveProperty("CLOUDX_RELEASE_CONTROL_SOCKET");
});

it.each(["retain", "listening", "retained", "placed signal", "accept", "scope", "role start"])(
  "keeps the original roots and refuses replay after %s fails", async failed => {
    const context = fixture();
    const registry = context.launches();
    modeled.failure = failed;
    await expect(registry.launch("update", "web")).rejects.toThrow(`Modeled ${failed} failed.`);
    const stored = context.state.operations.update.roleLaunches.web;
    expect(stored.stage).toBe("unknown");
    expect(context.state.leases[`role:${stored.allocationId}`].kind).toBe("role-launch");
    if (["retain", "listening", "retained", "placed signal", "accept", "scope"].includes(failed))
      expect(modeled.trace).not.toContain("role start");
    modeled.failure = null;
    const before = [...modeled.trace];
    await expect(registry.launch("update", "web")).rejects.toThrow(/unknown|replay/i);
    expect(modeled.trace.filter(name => name !== "descriptor")).toEqual(before.filter(name => name !== "descriptor"));
  },
);

it.each(["C parent", "service activation"])("preserves the actual role across expected %s change", async changed => {
  const context = fixture();
  modeled.observeScope = (observed, count) => {
    if (count < 2) return;
    if (changed === "C parent") observed.host.self.parentPID = observed.host.manager.pid;
    else { observed.host.unit.activeState = "active"; observed.host.unit.subState = "running"; }
  };
  await expect(context.launches().launch("update", "web")).resolves.toBeDefined();
});

it.each(["C birth", "C namespace", "manager", "service invocation", "child parent", "child birth", "scope inode"])(
  "does not treat a placed signal as authority after %s changes", async changed => {
    const context = fixture();
    modeled.observeScope = (observed, count) => {
      if (count < 2) return;
      if (changed === "C birth") observed.host.self.startTime = "99";
      if (changed === "C namespace") observed.host.self.pidNamespace = "pid:[999]";
      if (changed === "manager") observed.host.manager.uniqueName = ":1.999";
      if (changed === "service invocation") observed.host.unit.invocationId = "c".repeat(32);
      if (changed === "child parent") observed.execution.parentPID++;
      if (changed === "child birth") observed.execution.startTime = "11";
      if (changed === "scope inode") observed.scope.inode = "3";
    };
    await expect(context.launches().launch("update", "web")).rejects.toThrow(/original managed role/);
    expect(modeled.trace).not.toContain("role start");
    const stored = context.state.operations.update.roleLaunches.web;
    expect(stored.stage).toBe("unknown");
    expect(context.state.leases[`role:${stored.allocationId}`]).toBeDefined();
  },
);

it("refuses a copied descriptor's private source before allocation or spawn", async () => {
  const context = fixture();
  context.options.startup = Object.freeze(Object.create(ManagedStartupConfig.prototype));
  await expect(context.launches().launch("update", "web")).rejects.toThrow();
  expect(modeled.trace).not.toContain("spawn");
  expect(context.state.operations.update.roleLaunches).toBeUndefined();
});

it("requires the privately bound original C journal before allocation", async () => {
  const context = fixture();
  context.options.journal = { ...context.options.journal, readExisting: read => read(context.state) };
  await expect(context.launches().launch("update", "web")).rejects.toThrow();
  expect(modeled.trace).not.toContain("spawn");
});

it.each(["configuration file", "boot target", "mutator"])("refuses a foreign %s before allocation", async changed => {
  const context = fixture();
  const transfer = context.state.handoffs["original-bootstrap"];
  if (changed === "configuration file") transfer.bootstrap.configurationFile = "/other/startup.json";
  if (changed === "boot target") transfer.bootstrap.bootTargetDigest = hash("e");
  if (changed === "mutator") transfer.mutator.identity.pid++;
  await expect(context.launches().launch("update", "web")).rejects.toThrow(/original C/);
  expect(modeled.trace).not.toContain("spawn");
});

it.each(["reserveCustody", "offerCustody", "acceptCustody"])("does not use %s as managed restart/adoption", async method => {
  const context = fixture();
  await expect(context.launches()[method]({}, {})).rejects.toThrow(/managed/i);
  expect(modeled.trace).toEqual([]);
});
