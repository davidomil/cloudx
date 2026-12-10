import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({ context: null }));
vi.mock("./installation-lock.mjs", () => ({ OriginalInstallationLock: class {
  get root() { return control.context.root; }
  get identity() { return control.context.parent; }
  async assertCurrent() { control.context.step("custody"); }
  async offerManagedHost() { control.context.step("offer managed lock"); return control.context.lockReceipt; }
  async closeDelegatedCopy() { control.context.step("retire old lock copy"); }
} }));
vi.mock("./release-owner.mjs", () => ({ InstallationOwner: class {
  get journal() { return control.context.journal; }
  async delegateBootstrapMutator(reference, input) {
    const context = control.context;
    context.step("delegate original mutator");
    expect(input.lockReceipt).toBe(context.lockReceipt);
    context.state.handoffs["original-bootstrap"].mutator = input.nextMutator;
    context.state.handoffs["original-bootstrap"].stage = "helper-custody";
  }
} }));
vi.mock("./artifact-store.mjs", () => ({ ArtifactStore: class {
  get root() { return control.context.root + "/artifacts"; }
  componentPath() { return this.root + "/component"; }
  async verify() { control.context.step("verify approved bytes"); return control.context.validBytes; }
} }));
vi.mock("./managed-host-runtime.mjs", () => ({ managedBootstrapComponents: manifest => manifest.components }));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: class {
  get file() { return "/source/managed-startup.json"; }
  get bootTargetDigest() { return `sha256:${"d".repeat(64)}`; }
  async assertCurrent() { control.context.step("descriptor"); }
} }));
vi.mock("./systemd-managed-host-placement.mjs", () => ({ SystemdManagedHostPlacement: class {
  async assertCoordinator(invocation) { expect(invocation).toBe(control.context.coordinator); control.context.step("coordinator"); }
  async retainHost(coordinator, input) {
    const context = control.context;
    expect(coordinator).toBe(context.coordinator);
    expect(input.child).toBe(context.child);
    context.step("retain original child");
    return context.invocation;
  }
  async assertHost() { control.context.step("observe retained child"); return control.context.childFacts; }
  async assertHostService() { control.context.step("observe original service"); return control.context.service; }
  async assertMainAccepted(invocation) { expect(invocation).toBe(control.context.invocation); control.context.step("independent MainPID acceptance"); }
} }));
vi.mock("./original-child.mjs", () => ({ spawnOriginalChild(command, args, options) {
  const context = control.context;
  context.step("spawn fixed child");
  context.spawn = { command, args, options };
  queueMicrotask(() => context.child.emit("spawn"));
  return context.child;
} }));
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
import { ManagedBootstrapTransfer } from "./managed-bootstrap-transfer.mjs";

function fixture(failAt) {
  const root = "/source/managed-root";
  const component = { id: "core", digest: `sha256:${"a".repeat(64)}` };
  const reference = { operationId: "managed-first", attempt: "attempt", transferId: "original-transfer" };
  const parent = { hostInstanceId: "coordinator-A", pid: 701, processIdentity: "boot:12", pidNamespace: "pid:[321]" };
  const child = Object.assign(new EventEmitter(), { pid: 702, connected: true, exitCode: null, signalCode: null,
    channel: { unref: vi.fn() }, unref: vi.fn() });
  const command = root + "/artifacts/component/node";
  const entry = root + "/artifacts/component/bootstrap.mjs";
  const configurationFile = "/source/managed-startup.json";
  const service = { manager: { pid: 42, uid: 1002, uniqueName: ":1.0", version: "259.9", startTime: "1", executable: "/usr/lib/systemd/systemd" },
    unit: { id: "cloudx.service", invocationId: "b".repeat(32), controlGroup: "/user.slice/cloudx.service" } };
  const state = { active: null, operations: { [reference.operationId]: { attempt: reference.attempt, manifest: {
    components: [component], entrypoints: { node: { componentId: "core", path: "node" }, bootstrap: { componentId: "core", path: "bootstrap.mjs" } },
  } } }, handoffs: { "original-bootstrap": { schema: 1, kind: "original-bootstrap", ...reference,
    stage: "reserved", previous: null, mutator: { epoch: 0, transferId: reference.transferId, identity: parent },
    bootstrap: { topology: "managed-service-child", command, entry, configurationFile, args: [entry, configurationFile],
      bootTargetDigest: `sha256:${"d".repeat(64)}`, components: [component.digest], service: {
        unit: service.unit.id, invocationId: service.unit.invocationId, controlGroup: service.unit.controlGroup } }, deadlineMs: 1000,
  } }, leases: { [`bootstrap:${reference.transferId}`]: { components: [component.digest] } } };
  const trace = [];
  const failure = Error("Original managed transfer is unknown.");
  const context = { root, reference, parent, child, service, state, trace, failure, validBytes: true,
    childFacts: { pid: 702, bootId: "boot", startTime: "13", pidNamespace: "pid:[321]" },
    coordinator: Object.freeze({}), invocation: { child }, lockReceipt: Object.freeze({}),
    step(name) { trace.push(name); if (name === failAt) throw failure; },
  };
  context.journal = { root, read: async () => structuredClone(state),
    withTransaction: async change => { const next = structuredClone(state); const result = await change(next); Object.assign(state, next); return result; } };
  child.send = (message, done) => {
    context.step("send original commit");
    done();
    queueMicrotask(() => {
      if (context.writePrepared !== false) {
        state.handoffs["original-bootstrap"].stage = "ownership-committed";
        state.handoffs["original-bootstrap"].ownership = { ownerHostInstanceId: reference.transferId };
      }
      const replies = context.replies?.(message) ?? [
        { type: "cloudx-bootstrap-mutator-ready", transfer: reference, mutator: message.mutator },
        ...(context.receipt === false ? [] : [{ type: context.receipt ?? "cloudx-managed-host-prepared", transfer: reference, mutator: message.mutator }]),
      ];
      for (const reply of replies) child.emit("message", reply, context.replyHandle);
    });
  };
  control.context = context;
  context.transfer = new ManagedBootstrapTransfer({ journal: context.journal, owner: new InstallationOwner(),
    store: new ArtifactStore(), placement: new SystemdManagedHostPlacement(), custody: new OriginalInstallationLock(),
    startup: Object.freeze(new ManagedStartupConfig()), coordinator: context.coordinator });
  return context;
}

beforeEach(() => { vi.stubEnv("NOTIFY_SOCKET", "/run/user/1002/systemd/notify"); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("returns after original prepared acknowledgement and independent MainPID acceptance, not final readiness", async () => {
  const context = fixture();
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  const result = await context.transfer.delegate(context.reference);
  expect(result).toEqual({ transfer: context.reference, phase: "prepared" });
  expect(context.trace.slice(-2)).toEqual(["independent MainPID acceptance", "retire old lock copy"]);
  expect(context.spawn.args).toEqual([context.state.handoffs["original-bootstrap"].bootstrap.entry, "/source/managed-startup.json"]);
  expect(context.spawn.options.env).not.toHaveProperty("NODE_OPTIONS");
  expect(context.child.unref).toHaveBeenCalledOnce();
  expect(context.child.channel.unref).toHaveBeenCalledOnce();
  expect(context.state.handoffs["original-bootstrap"].stage).not.toBe("complete");
});

it.each(["verify approved bytes", "descriptor", "coordinator", "custody", "spawn fixed child", "retain original child", "observe retained child", "observe original service"])(
  "does not replay or release uncertain roots after %s fails", async failed => {
    const context = fixture(failed);
    await expect(context.transfer.start(context.reference, { signal: new AbortController().signal })).rejects.toBe(context.failure);
    await expect(context.transfer.start(context.reference, { signal: new AbortController().signal })).rejects.toThrow();
    expect(context.trace).not.toContain("retire old lock copy");
    expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeDefined();
  },
);

it.each(["offer managed lock", "delegate original mutator", "send original commit", "independent MainPID acceptance"])(
  "does not retire A or replay a failed delegation at %s", async failed => {
    const context = fixture(failed);
    await context.transfer.start(context.reference, { signal: new AbortController().signal });
    await expect(context.transfer.delegate(context.reference)).rejects.toBe(context.failure);
    await expect(context.transfer.delegate(context.reference)).rejects.toThrow();
    expect(context.trace).not.toContain("retire old lock copy");
    expect(context.state.leases[`bootstrap:${context.reference.transferId}`]).toBeDefined();
  },
);

it("refuses a false artifact verification result before dispatch", async () => {
  const context = fixture();
  context.validBytes = false;
  await expect(context.transfer.start(context.reference, { signal: new AbortController().signal })).rejects.toThrow(/artifact/);
  expect(context.trace).not.toContain("spawn fixed child");
});

it("does not treat a legacy final-ready message as managed preparation", async () => {
  const context = fixture();
  context.receipt = "cloudx-bootstrap-host-ready";
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  await expect(context.transfer.delegate(context.reference)).rejects.toThrow(/prepared|readiness/);
  expect(context.trace).not.toContain("retire old lock copy");
});

it("keeps A and all roots when prepared acknowledgement exceeds the original deadline", async () => {
  vi.useFakeTimers();
  const context = fixture();
  context.receipt = false;
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  const delegated = context.transfer.delegate(context.reference);
  const rejected = expect(delegated).rejects.toThrow(/deadline|timed out/);
  await vi.advanceTimersByTimeAsync(1001);
  await rejected;
  expect(context.trace).not.toContain("retire old lock copy");
});

it.each(["prepared first", "foreign transfer", "foreign mutator", "extra field", "duplicate mutator", "injected handle"])(
  "refuses %s on the original preparation exchange without retiring A", async condition => {
    const context = fixture();
    context.replies = command => {
      const ready = { type: "cloudx-bootstrap-mutator-ready", transfer: context.reference, mutator: command.mutator };
      const prepared = { ...ready, type: "cloudx-managed-host-prepared" };
      if (condition === "prepared first") return [prepared, ready];
      if (condition === "foreign transfer") ready.transfer = { ...context.reference, transferId: "foreign" };
      if (condition === "foreign mutator") ready.mutator = { ...command.mutator, epoch: 20 };
      if (condition === "extra field") ready.ready = true;
      if (condition === "duplicate mutator") return [ready, ready, prepared];
      return [ready, prepared];
    };
    if (condition === "injected handle") context.replyHandle = {};
    await context.transfer.start(context.reference, { signal: new AbortController().signal });
    await expect(context.transfer.delegate(context.reference)).rejects.toThrow(/acknowledgement|prepared/);
    expect(context.trace).not.toContain("retire old lock copy");
    expect(context.child.listenerCount("message")).toBe(0);
  },
);

it("does not replace the original ownership checkpoint with a prepared label", async () => {
  const context = fixture();
  context.writePrepared = false;
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  await expect(context.transfer.delegate(context.reference)).rejects.toThrow(/ownership checkpoint/);
  expect(context.trace).not.toContain("retire old lock copy");
});

it("preserves only the original notification endpoint in the otherwise closed child environment", async () => {
  const context = fixture();
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  expect(context.spawn.options.env.NOTIFY_SOCKET).toBe("/run/user/1002/systemd/notify");
});

it("refuses a changed notification endpoint before spawning the original child", async () => {
  const context = fixture();
  vi.stubEnv("NOTIFY_SOCKET", "/foreign/notify");
  await expect(context.transfer.start(context.reference, { signal: new AbortController().signal })).rejects.toThrow(/notification/);
  expect(context.trace).not.toContain("spawn fixed child");
});

it("does not retire A when prepared ownership changes during awaited independent MainPID acceptance", async () => {
  const context = fixture();
  const step = context.step;
  context.step = name => {
    step(name);
    if (name === "independent MainPID acceptance") context.state.handoffs["original-bootstrap"].mutator.epoch++;
  };
  await context.transfer.start(context.reference, { signal: new AbortController().signal });
  await expect(context.transfer.delegate(context.reference)).rejects.toThrow(/changed|checkpoint/);
  expect(context.trace).not.toContain("retire old lock copy");
});
