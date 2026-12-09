import { EventEmitter, getEventListeners } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  spawn: vi.fn(),
  servers: [],
  readlink: vi.fn(),
  realpath: vi.fn(),
}));
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  class ChildProcess extends EventEmitter {}
  return { ChildProcess, spawn: fake.spawn, execFile: vi.fn() };
});
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  class Server extends EventEmitter {
    listening = false;
    address() {
      return this.bound;
    }
    listen(address) {
      this.bound = address;
      this.listening = true;
      queueMicrotask(() => this.emit("listening"));
    }
    close(done) {
      this.listening = false;
      this.emit("close");
      done?.();
    }
  }
  return {
    default: {
      Server,
      createServer: () => {
        const s = new Server();
        fake.servers.push(s);
        return s;
      },
    },
    Server,
  };
});
vi.mock("node:fs/promises", () => ({
  default: {
    realpath: fake.realpath,
    readlink: fake.readlink,
    open: vi.fn(async () => ({
      read: async (buffer) =>
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(buffer),
      close: async () => {},
    })),
  },
}));
vi.mock("./process-identity.mjs", () => ({
  processIdentity: async (pid) => `11111111-1111-1111-1111-111111111111:${pid}`,
  isProcessIdentity: (value) =>
    typeof value === "string" && value.includes(":"),
}));
import { ChildProcess } from "node:child_process";
import net from "node:net";
import {
  OriginalInstallationLock,
  assertOriginalLockReceipt,
  originalMutatorBinding,
  assertReceivedInstallationLock,
} from "./installation-lock.mjs";
import { BootstrapTransfer } from "./bootstrap-transfer.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { spawnOriginalChild } from "./original-child.mjs";

const hash = (letter) => `sha256:${letter.repeat(64)}`;
const transferId = "11111111-2222-4333-8444-555555555555";
const ref = { operationId: "update", attempt: "attempt", transferId };
function actor(pid) {
  return Object.assign(new ChildProcess(), {
    pid,
    connected: true,
    exitCode: null,
    channel: { unref: vi.fn() },
    unref: vi.fn(),
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  fake.servers.length = 0;
  fake.realpath.mockImplementation(async (file) => file);
  fake.readlink.mockResolvedValue("pid:[owned]");
});
async function fixture({ uid = 0 } = {}) {
  const custody = await OriginalInstallationLock.acquire({
    root: "/installation",
    hostInstanceId: "old-host",
  });
  const components = [
    { id: "bootstrap", digest: hash("a"), dependencies: ["node"] },
    { id: "node", digest: hash("b"), dependencies: [] },
  ];
  const manifest = {
    components,
    entrypoints: {
      bootstrap: { componentId: "bootstrap", path: "bootstrap-entry.mjs" },
      node: { componentId: "node", path: "node" },
    },
  };
  const state = {
    operations: { update: { manifest } },
    leases: {
      [`bootstrap:${transferId}`]: {
        components: [hash("a"), hash("b"), hash("c")],
      },
    },
    handoffs: {
      "original-bootstrap": {
        kind: "original-bootstrap",
        schema: 1,
        ...ref,
        stage: "reserved",
        bootstrap: { topology: "original-host-child", configurationFile: "/source/private-host.json", components: [hash("a"), hash("b")] },
        mutator: { epoch: 0, identity: custody.identity, transferId },
        deadlineMs: 1000,
      },
    },
  };
  const journal = {
    root: "/installation",
    read: async () => structuredClone(state),
    withTransaction: async (change) => change(state),
  };
  const child = actor(999);
  state.handoffs["original-bootstrap"].selected = {
    runtimes: {
      host: {
        generation: 2,
        manifestDigest: hash("d"),
        componentDigest: hash("c"),
      },
    },
  };
  fake.spawn.mockReset();
  const groups = new Map([
    [process.pid, "/system.slice/old.service"],
    [999, "/system.slice/old.service"],
  ]);
  const faults = {
    helperInsideOld: false,
    invocationChanged: false,
    noAck: false,
    startError: null,
  };
  const io = {
    uid: () => uid,
    readlink: async (file) =>
      file.endsWith("/mnt") ? "mnt:[system]" : "pid:[owned]",
    readFile: async (file) => {
      if (file.endsWith("/boot_id"))
        return "11111111-1111-1111-1111-111111111111";
      const pid = Number(file.split("/")[2]);
      if (file.endsWith("/stat")) {
        const values = Array(20).fill("0");
        values[0] = "S";
        values[1] = String(process.pid);
        values[19] = String(pid);
        return `${pid} (source fake) ${values.join(" ")}`;
      }
      if (file.endsWith("/cgroup")) return `0::${groups.get(pid)}\n`;
      if (file.endsWith("/cgroup.procs")) return "999\n";
      throw new Error(`Unexpected source fixture read: ${file}`);
    },
    exec: vi.fn(async (file, args) => {
      if (file === "/usr/bin/busctl") {
        if (args.includes("GetNameOwner")) return 's ":1.1000"\n';
        if (args.includes("GetConnectionUnixProcessID")) return "u 1100\n";
        if (args.includes("GetConnectionUnixUser")) return `u ${uid}\n`;
        if (faults.startError) throw faults.startError;
        groups.set(
          999,
          faults.helperInsideOld
            ? "/system.slice/old.service"
            : `/system.slice/${args[8]}`,
        );
        return 'o "/org/freedesktop/systemd1/job/1"';
      }
      if (args.includes("--property=Version")) return "Version=257\n";
      const unit = args[2];
      const group = unit.startsWith("cloudx-bootstrap")
        ? groups.get(999)
        : `/system.slice/${unit}`;
      return `LoadState=loaded\nActiveState=active\nInvocationID=${faults.invocationChanged && unit.startsWith("cloudx-bootstrap") ? "b" : "a".repeat(1)}${"a".repeat(31)}\nControlGroup=${group}\n`;
    }),
  };
  const placement = new SystemdOriginalPlacement({ io });
  const stopScopes = [
    await placement.captureOriginalScope(process),
  ];
  fake.spawn.mockImplementation(() => {
    expect(state.handoffs["original-bootstrap"].helper.stage).toBe(
      "dispatching",
    );
    expect(state.leases[`bootstrap:${transferId}`].components).toContain(
      hash("c"),
    );
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  child.send = vi.fn((message, handle, callback) => {
    if (typeof handle === "function") {
      callback = handle;
      handle = undefined;
    }
    callback?.();
    if (message.type === "cloudx-bootstrap-lock-offer" && !faults.noAck) {
      expect(handle).toBe(fake.servers[0]);
      expect(handle.listening).toBe(true);
      queueMicrotask(() =>
        child.emit("message", {
          type: "cloudx-bootstrap-lock-ack",
          transfer: message.transfer,
          nonce: message.nonce,
          identity: message.target,
        }),
      );
    }
    if (message.type === "cloudx-bootstrap-mutator-commit")
      queueMicrotask(() => {
        child.emit("message", {
          type: "cloudx-bootstrap-mutator-ready",
          transfer: message.transfer,
          mutator: message.mutator,
        });
        child.emit("message", {
          type: "cloudx-bootstrap-host-ready", transfer: message.transfer, mutator: message.mutator,
        });
      });
  });
  let receipt;
  const owner = {
    reserveBootstrapTransfer: vi.fn(),
    delegateBootstrapMutator: vi.fn(async (_ref, input) => {
      receipt = input.lockReceipt;
      await assertOriginalLockReceipt(receipt, {
        custody,
        transfer: ref,
        target: input.nextMutator.identity,
      });
      state.handoffs["original-bootstrap"].mutator = input.nextMutator;
      state.handoffs["original-bootstrap"].stage = "helper-custody";
      return structuredClone(state.handoffs["original-bootstrap"]);
    }),
  };
  const store = {
    componentPath: (digest) => `/installation/artifacts/${digest}`,
    has: vi.fn(async () => true),
  };
  const launches = new OriginalRoleLaunches({
    journal, store, hostInstanceId: custody.identity.hostInstanceId,
    placement,
    parent: Object.assign(new EventEmitter(), { connected: true }),
  });
  const transfer = new BootstrapTransfer({
    journal,
    owner,
    store,
    placement,
    custody,
    launches,
  });
  const controller = new AbortController();
  return {
    transfer,
    launches,
    custody,
    state,
    journal,
    store,
    placement,
    child,
    stopScopes,
    controller,
    faults,
    io,
    owner,
    get receipt() {
      return receipt;
    },
  };
}

function mutatorCommitSend(fixture, send) {
  const originalSend = fixture.child.send.getMockImplementation();
  fixture.child.send.mockImplementation((message, ...args) =>
    message.type === "cloudx-bootstrap-mutator-commit"
      ? send(message, ...args)
      : originalSend(message, ...args),
  );
}

function expectJoinedMutatorExchange(fixture, { aborted = false } = {}) {
  expect(fixture.child.listenerCount("message")).toBe(0);
  expect(getEventListeners(fixture.controller.signal, "abort")).toHaveLength(0);
  expect(fixture.controller.signal.aborted).toBe(aborted);
  expect(fake.servers[0].listening).toBe(true);
  expect(fixture.state.leases[`bootstrap:${transferId}`]).toBeDefined();
}

it.each([
  ["candidate manager", () => new SystemdCandidateManager()],
  ["placement lookalike", () => ({ assertOriginalScope() {}, launchBootstrap() {} })],
])("rejects a %s as bootstrap placement authority", async (_name, authority) => {
  const f = await fixture();
  const before = structuredClone(f.state);
  expect(() => new BootstrapTransfer({
    journal: f.journal, owner: f.owner, store: f.store,
    custody: f.custody, launches: f.launches, placement: authority(),
  })).toThrow(/original installation custody/i);
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.state).toEqual(before);
});

it("binds scope and bootstrap observations to their exact concrete placement instance", async () => {
  const f = await fixture();
  const foreign = new SystemdOriginalPlacement({ io: f.io });
  await expect(foreign.assertOriginalScope(f.stopScopes[0])).rejects.toThrow(/reconstructed/i);
  const launch = vi.spyOn(f.placement, "launchBootstrap");
  await f.transfer.start(ref, { stopScopes: f.stopScopes, signal: f.controller.signal });
  const invocation = await launch.mock.results[0].value;
  expect(invocation.child).toBe(f.child);
  await expect(f.placement.assertBootstrapInvocation(invocation)).resolves.toBeUndefined();
  await expect(foreign.assertBootstrapInvocation(invocation)).rejects.toThrow(/original manager-launched/i);
  await expect(f.placement.assertBootstrapInvocation({ ...invocation })).rejects.toThrow(/original manager-launched/i);
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it("places a non-root original bootstrap through its own user manager", async () => {
  const context = await fixture({ uid: 1000 });
  const readlink = context.io.readlink;
  context.io.readlink = vi.fn(async (file) => {
    if (file === "/proc/1/ns/mnt")
      throw Object.assign(new Error("Root PID1 namespace is not readable."), { code: "EACCES" });
    return readlink(file);
  });
  await context.transfer.start(ref, {
    stopScopes: context.stopScopes,
    signal: context.controller.signal,
  });
  const commands = context.io.exec.mock.calls;
  expect(commands.length).toBeGreaterThan(0);
  for (const [, args] of commands) {
    expect(args).toContain("--user");
    expect(args).not.toContain("--system");
  }
  const dispatch = commands.find(([file, args]) => file === "/usr/bin/busctl" && args.includes("StartTransientUnit"));
  expect(dispatch).toBeDefined();
  expect(dispatch[1]).toContain("app.slice");
  expect(dispatch[1]).not.toContain("system.slice");
  expect(context.child.send).not.toHaveBeenCalled();
  expect(context.state.leases[`bootstrap:${transferId}`]).toBeDefined();
  expect(context.io.readlink).toHaveBeenCalledWith("/proc/1100/ns/mnt");
  expect(context.io.readlink).not.toHaveBeenCalledWith("/proc/1/ns/mnt");
});

it.each([
  "foreign user", "missing process", "invalid connection", "changed bus owner",
  "changed process start", "different mount namespace", "namespace denied",
])("retains an unprivileged bootstrap before dispatch for %s", async (fault) => {
  const context = await fixture({ uid: 1000 });
  const roots = structuredClone(context.state.leases);
  const exec = context.io.exec.getMockImplementation();
  let ownerReads = 0;
  context.io.exec.mockImplementation((file, args) => {
    if (fault === "foreign user" && args.includes("GetConnectionUnixUser")) return "u 1001\n";
    if (fault === "missing process" && args.includes("GetConnectionUnixProcessID")) return "u 0\n";
    if (fault === "invalid connection" && args.includes("GetNameOwner")) return 's "org.foreign.manager"\n';
    if (fault === "changed bus owner" && args.includes("GetNameOwner")) return `s ":1.${++ownerReads}"\n`;
    return exec(file, args);
  });
  const readFile = context.io.readFile;
  let startReads = 0;
  context.io.readFile = async (file) => {
    const value = await readFile(file);
    return fault === "changed process start" && file === "/proc/1100/stat" && ++startReads > 1
      ? value.replace(/1100$/, "1101") : value;
  };
  const readlink = context.io.readlink;
  context.io.readlink = async (file) => {
    if (file === "/proc/1100/ns/mnt") {
      if (fault === "different mount namespace") return "mnt:[foreign]";
      if (fault === "namespace denied") throw Object.assign(new Error("Manager namespace denied."), { code: "EACCES" });
    }
    return readlink(file);
  };
  await expect(context.transfer.start(ref, {
    stopScopes: context.stopScopes, signal: context.controller.signal,
  })).rejects.toThrow(/user.manager|manager mount namespace|namespace denied/i);
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(context.child.send).not.toHaveBeenCalled();
  expect(context.state.handoffs["original-bootstrap"].stage).toBe("unknown");
  expect(context.state.leases).toEqual(roots);
  expect(context.io.exec.mock.calls.some(([, args]) => args.includes("StartTransientUnit"))).toBe(false);
});

async function originalRoleFixture() {
  const context = await fixture();
  fake.spawn.mockReturnValueOnce(context.child);
  const child = spawnOriginalChild("/source-fake/role", [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  fake.spawn.mockClear();
  return { ...context, child, allocation: { role: "lifecycle", allocationId: "11111111-2222-4333-8444-555555555556" } };
}

it("places the original passive role outside its parent scope before any role input", async () => {
  const context = await originalRoleFixture();
  const invocation = await context.placement.placeRole(context.child, context.allocation);
  expect(invocation.child).toBe(context.child);
  expect(invocation.scope.unit).toBe(`cloudx-role-${context.allocation.allocationId}.scope`);
  expect(invocation.scope.execution.pid).toBe(context.child.pid);
  expect(invocation.scope.controlGroup).not.toBe(context.stopScopes[0].controlGroup);
  expect(context.child.send).not.toHaveBeenCalled();
  await expect(context.placement.assertRoleInvocation(invocation)).resolves.toBeUndefined();
  const observed = await context.placement.observeRoleScope(structuredClone(invocation.scope));
  expect(observed).toEqual(invocation.scope);
  await expect(context.placement.assertOriginalScope(observed)).rejects.toThrow(/reconstructed manager scope/);
  await expect(context.placement.assertRoleInvocation({ ...invocation })).rejects.toThrow(/exact original placed role/);
  await expect(new SystemdOriginalPlacement({ io: context.io }).assertRoleInvocation(invocation)).rejects.toThrow(/exact original placed role/);
  await expect(context.placement.placeRole(context.child, context.allocation)).rejects.toThrow(/cannot be replayed/);
});

it.each(["web", "broker"])("qualifies a fixed %s role with the same original-placement boundary", async (role) => {
  const context = await originalRoleFixture();
  const invocation = await context.placement.placeRole(context.child, { ...context.allocation, role });
  await expect(context.placement.assertRoleInvocation(invocation)).resolves.toBeUndefined();
  expect(context.child.send).not.toHaveBeenCalled();
});

it("captures placement allocation values before awaiting manager qualification", async () => {
  const context = await originalRoleFixture();
  const allocation = { ...context.allocation };
  const exec = context.io.exec.getMockImplementation();
  context.io.exec.mockImplementation((file, args) => {
    if (args.includes("--property=Version")) {
      context.allocation.allocationId = "not-a-uuid";
      context.allocation.role = "unapproved-role";
    }
    return exec(file, args);
  });
  const invocation = await context.placement.placeRole(context.child, context.allocation);
  expect(invocation.scope.unit).toBe(`cloudx-role-${allocation.allocationId}.scope`);
  const dispatch = context.io.exec.mock.calls.find(([, args]) => args.includes("StartTransientUnit"));
  expect(dispatch[1]).toContain(`CloudX original ${allocation.role} role`);
  expect(context.child.send).not.toHaveBeenCalled();
});

it("snapshots observation input before a final manager read can mutate the caller's metadata", async () => {
  const context = await originalRoleFixture();
  const invocation = await context.placement.placeRole(context.child, context.allocation);
  const scope = structuredClone(invocation.scope);
  const exec = context.io.exec.getMockImplementation();
  let reads = 0;
  context.io.exec.mockImplementation((file, args) => {
    if (args[2]?.startsWith("cloudx-role-") && ++reads === 2) {
      scope.invocationId = "b".repeat(32);
      scope.controlGroup = "/foreign/scope";
    }
    return exec(file, args);
  });
  const observed = await context.placement.observeRoleScope(scope);
  expect(observed).toEqual(invocation.scope);
  expect(observed.controlGroup).toBe(observed.execution.controlGroup);
  expect(observed.invocationId).not.toBe(scope.invocationId);
  await expect(context.placement.assertOriginalScope(observed)).rejects.toThrow(/reconstructed manager scope/);
});

it("does not accept reconstructed child fields or unknown role placement", async () => {
  const context = await originalRoleFixture();
  await expect(context.placement.placeRole({ ...context.child }, context.allocation)).rejects.toThrow(/exact original spawn-returned/);
  await expect(context.placement.placeRole(context.child, { ...context.allocation, role: "host" })).rejects.toThrow(/fixed original role/);
  expect(context.io.exec.mock.calls.some(([, args]) => args.includes("StartTransientUnit"))).toBe(false);
});

it.each(["dispatch unknown", "inside parent", "lost process", "reused unit", "changed child", "missing membership"])(
  "never treats %s as an admitted original role placement", async (fault) => {
    const context = await originalRoleFixture();
    if (fault === "dispatch unknown") context.faults.startError = new Error("Unknown role dispatch.");
    if (fault === "inside parent") context.faults.helperInsideOld = true;
    if (fault === "dispatch unknown" || fault === "inside parent") {
      await expect(context.placement.placeRole(context.child, context.allocation)).rejects.toThrow(/unknown role dispatch|not placed/i);
    } else {
      const invocation = await context.placement.placeRole(context.child, context.allocation);
      if (fault === "lost process") { context.child.emit("exit", 0); invocation.failure = null; }
      if (fault === "reused unit") {
        const exec = context.io.exec.getMockImplementation();
        context.io.exec.mockImplementation(async (file, args) => {
          const value = String(await exec(file, args));
          return args[2]?.startsWith("cloudx-role-") ? value.replace(/InvocationID=a{32}/, `InvocationID=${"b".repeat(32)}`) : value;
        });
      }
      if (fault === "changed child") invocation.child = { ...context.child };
      if (fault === "missing membership") {
        const readFile = context.io.readFile;
        context.io.readFile = (file) => file.endsWith("/cgroup.procs") ? "123\n" : readFile(file);
      }
      await expect(context.placement.assertRoleInvocation(invocation)).rejects.toThrow(/original|placed role/i);
    }
    expect(context.child.send).not.toHaveBeenCalled();
    expect(context.state.leases[`bootstrap:${transferId}`]).toBeDefined();
  },
);

it("rejects a manager role scope nested under the original parent's termination scope", async () => {
  const context = await originalRoleFixture();
  const exec = context.io.exec.getMockImplementation();
  const nested = (value) => value.replaceAll("/system.slice/cloudx-role-", "/system.slice/old.service/cloudx-role-");
  context.io.exec.mockImplementation(async (file, args) => nested(String(await exec(file, args))));
  const readFile = context.io.readFile;
  context.io.readFile = async (file) => nested(await readFile(file));
  await expect(context.placement.placeRole(context.child, context.allocation)).rejects.toThrow(/outside its parent's termination scope/);
  expect(context.child.send).not.toHaveBeenCalled();
  expect(context.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it.each(["process", "manager"])("refuses %s changes within an observation-only role scope read", async (fault) => {
  const context = await originalRoleFixture();
  const invocation = await context.placement.placeRole(context.child, context.allocation);
  let reads = 0;
  if (fault === "process") {
    const readFile = context.io.readFile;
    context.io.readFile = async (file) => {
      const value = await readFile(file);
      return file === "/proc/999/stat" && ++reads > 1 ? value.replace(/999$/, "1000") : value;
    };
  } else {
    const exec = context.io.exec.getMockImplementation();
    context.io.exec.mockImplementation(async (file, args) => {
      const value = String(await exec(file, args));
      return args[2]?.startsWith("cloudx-role-") && ++reads > 1
        ? value.replace(/InvocationID=a{32}/, `InvocationID=${"b".repeat(32)}`) : value;
    });
  }
  await expect(context.placement.observeRoleScope(invocation.scope)).rejects.toThrow(/changed during placement observation/);
  expect(context.child.send).not.toHaveBeenCalled();
});

it.each([
  ["candidate manager", () => new SystemdCandidateManager()],
  ["placement lookalike", () => ({ assertBootstrapInvocation() {} })],
])("rejects a %s before original lock custody delivery", async (_name, authority) => {
  const f = await fixture();
  const launch = vi.spyOn(f.placement, "launchBootstrap");
  const target = await f.transfer.start(ref, { stopScopes: f.stopScopes, signal: f.controller.signal });
  const invocation = await launch.mock.results[0].value;
  const roots = structuredClone(f.state.leases);
  await expect(f.custody.offer({
    placement: authority(), invocation, transfer: ref, target, signal: f.controller.signal,
  })).rejects.toThrow(/original manager placement producer/i);
  expect(f.child.send).not.toHaveBeenCalled();
  expect(fake.servers[0].listening).toBe(true);
  expect(f.state.leases).toEqual(roots);
});

it("reserves full roots before spawning the actual replacement host outside the old stop scope", async () => {
  const f = await fixture();
  const identity = await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  expect(identity).toMatchObject({ pid: 999, hostInstanceId: transferId });
  expect(fake.spawn.mock.calls[0][1]).toEqual([
    `/installation/artifacts/${hash("a")}/bootstrap-entry.mjs`,
    "/source/private-host.json",
  ]);
  expect(fake.spawn.mock.calls[0][2]).toMatchObject({
    detached: false,
    shell: false,
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
  });
  expect(
    f.io.exec.mock.calls.find(([file]) => file === "/usr/bin/busctl")[1],
  ).toContain("PIDs");
  expect(f.state.handoffs["original-bootstrap"].helper.stage).toBe("placed");
});

it("rejects a reconstructed ChildProcess instance even when its PID fields copy an actual direct child", async () => {
  const f = await fixture();
  const forged = actor(888);
  await expect(f.placement.captureOriginalScope(forged)).rejects.toThrow(
    "exact original spawn-returned",
  );
  expect(fake.spawn).not.toHaveBeenCalled();
});

it.each([
  ["changed effective user", /unchanged effective user identity/i],
  ["old system manager", /systemd 257\+/i],
  ["different mount namespace", /original manager mount namespace/i],
])(
  "preserves original system placement requirements for %s before dispatch",
  async (fault, expected) => {
    const f = await fixture();
    const roots = structuredClone(f.state.leases);
    if (fault === "changed effective user") f.io.uid = () => 1000;
    if (fault === "old system manager") {
      const exec = f.io.exec.getMockImplementation();
      f.io.exec.mockImplementation((file, args) =>
        args.includes("--property=Version") ? "Version=256\n" : exec(file, args),
      );
    }
    if (fault === "different mount namespace") {
      const readlink = f.io.readlink;
      f.io.readlink = (file) => file === "/proc/1/ns/mnt" ? "mnt:[foreign]" : readlink(file);
    }
    await expect(f.transfer.start(ref, {
      stopScopes: f.stopScopes, signal: f.controller.signal,
    })).rejects.toThrow(expected);
    expect(fake.spawn).not.toHaveBeenCalled();
    expect(f.child.send).not.toHaveBeenCalled();
    expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
    expect(f.state.leases).toEqual(roots);
  },
);

it("keeps an original bootstrap transport failure private when its public diagnostic is cleared", async () => {
  const subject = await fixture();
  const launching = vi.spyOn(subject.placement, "launchBootstrap");
  await subject.transfer.start(ref, { stopScopes: subject.stopScopes, signal: subject.controller.signal });
  const invocation = await launching.mock.results[0].value;
  const failure = new Error("Original bootstrap transport failed.");
  subject.child.emit("error", failure);
  invocation.failure = null;
  await expect(subject.placement.assertBootstrapInvocation(invocation)).rejects.toBe(failure);
  expect(subject.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it("refuses the old two-stop-scope protocol instead of guessing a successor", async () => {
  const f = await fixture();
  await expect(
    f.transfer.start(ref, {
      stopScopes: [f.stopScopes[0], f.stopScopes[0]],
      signal: f.controller.signal,
    }),
  ).rejects.toThrow("One exact original old host stop scope");
  expect(fake.spawn).not.toHaveBeenCalled();
});

it("places the actual replacement host without requiring a prelaunched selected sibling", async () => {
  const f = await fixture();
  delete f.state.operations.update.roleLaunches;
  delete f.state.handoffs["original-bootstrap"].selected.runtimes.host.launchRef;
  const target = await f.transfer.start(ref, {
    stopScopes: [f.stopScopes[0]], signal: f.controller.signal,
  });
  expect(target.pid).toBe(f.child.pid);
  expect(target.hostInstanceId).toBe(ref.transferId);
  expect(fake.spawn).toHaveBeenCalledOnce();
  expect(f.state.handoffs["original-bootstrap"].helper.identity).toEqual(target);
  expect(f.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it("refuses a caller-selected Server, message and parent instead of treating null address as custody", async () => {
  const f = await fixture();
  const received = new net.Server();
  received.listening = true;
  received.address = () => null;
  const parent = Object.assign(new EventEmitter(), {
    pid: process.pid,
    ppid: process.pid,
    connected: true,
    send: vi.fn(),
  });
  await expect(
    OriginalInstallationLock.receive({
      parent,
      handle: received,
      message: {
        type: "cloudx-bootstrap-lock-offer",
        root: "/installation",
        transfer: ref,
        nonce: "source-nonce",
        source: f.custody.identity,
        target: { ...f.custody.identity, hostInstanceId: "helper" },
      },
    }),
  ).rejects.toThrow("caller process, message or handle");
  expect(parent.send).not.toHaveBeenCalled();
  f.custody.assertHeld();
});

it("does not delegate when lock ACK arrives before an independently failing send callback", async () => {
  const f = await fixture();
  const failure = new Error("original handle send outcome failed");
  const send = f.child.send.getMockImplementation();
  f.child.send.mockImplementation((message, handle, done) => {
    if (message.type !== "cloudx-bootstrap-lock-offer")
      return send(message, handle, done);
    expect(handle).toBe(fake.servers[0]);
    f.child.emit("message", {
      type: "cloudx-bootstrap-lock-ack",
      transfer: message.transfer,
      nonce: message.nonce,
      identity: message.target,
    });
    setTimeout(() => done(failure), 0);
  });
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  await expect(f.transfer.delegate(ref)).rejects.toBe(failure);
  expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
  expectJoinedMutatorExchange(f);
});

it("captures sender scalars before manager awaits and sends only its private original Server", async () => {
  const f = await fixture();
  const check = f.placement.assertBootstrapInvocation.bind(f.placement);
  let invocation;
  const inspect = vi
    .spyOn(f.placement, "assertBootstrapInvocation")
    .mockImplementation(async (value) => {
      invocation = value;
      await check(value);
    });
  const originalTarget = await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  const transfer = { ...ref },
    target = { ...originalTarget };
  inspect.mockImplementation(async (value) => {
    transfer.transferId = "mutated";
    target.hostInstanceId = "mutated";
    await check(value);
  });
  const secondServer = new net.Server();
  const receipt = await f.custody.offer({
    placement: f.placement,
    invocation,
    transfer,
    target,
    server: secondServer,
    signal: f.controller.signal,
  });
  expect(receipt.transfer).toEqual(ref);
  expect(receipt.identity).toEqual(originalTarget);
  expect(f.child.send.mock.calls[0][1]).toBe(fake.servers[0]);
  expect(secondServer.listening).toBe(false);
  expect(Object.isFrozen(receipt.identity)).toBe(true);
  await expect(
    f.custody.offer({
      placement: f.placement,
      invocation,
      transfer: ref,
      target: originalTarget,
      signal: f.controller.signal,
    }),
  ).rejects.toThrow(/only once/);
});

it("refuses a receipt if the held Server fails during the final manager await", async () => {
  const f = await fixture();
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  const check = f.placement.assertBootstrapInvocation.bind(f.placement);
  let calls = 0;
  vi.spyOn(f.placement, "assertBootstrapInvocation").mockImplementation(
    async (invocation) => {
      await check(invocation);
      if (++calls === 3) fake.servers[0].emit("error", 0);
    },
  );
  const observed = await f.transfer.delegate(ref).then(
    () => ({ accepted: true }),
    (reason) => ({ reason }),
  );
  expect(observed).toEqual({ reason: 0 });
  expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
  expectJoinedMutatorExchange(f);
});

it("retains sender failure and primitive cleanup errors and removes every other observer", async () => {
  const f = await fixture();
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  const primary = new Error("original send failed");
  f.child.send.mockImplementation((_message, _handle, done) => done(primary));
  const remove = f.child.removeListener.bind(f.child);
  vi.spyOn(f.child, "removeListener").mockImplementation((name, listener) => {
    remove(name, listener);
    if (name === "message") throw false;
    return f.child;
  });
  const failure = await f.transfer.delegate(ref).catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([primary, false]);
  expectJoinedMutatorExchange(f);
});

it("requires custody and fully started host ACKs before the caller can retire its original Server copy", async () => {
  const f = await fixture();
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  await f.transfer.delegate(ref);
  expect(f.owner.delegateBootstrapMutator).toHaveBeenCalledOnce();
  expect(fake.servers).toHaveLength(1);
  expect(fake.servers[0].listening).toBe(true);
  await expect(
    assertOriginalLockReceipt(structuredClone(f.receipt), {
      custody: f.custody,
      transfer: ref,
      target: f.receipt.identity,
    }),
  ).rejects.toThrow("exact original IPC");
  expectJoinedMutatorExchange(f);
});

it.each([null, undefined])(
  "accepts send callback success %s only with the durable ACK",
  async (success) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    mutatorCommitSend(f, (message, done) => {
      done(success);
      queueMicrotask(() => {
        f.child.emit("message", {
          type: "cloudx-bootstrap-mutator-ready",
          transfer: message.transfer,
          mutator: message.mutator,
        });
        f.child.emit("message", {
          type: "cloudx-bootstrap-host-ready", transfer: message.transfer, mutator: message.mutator,
        });
      });
      return false;
    });
    await f.transfer.delegate(ref);
    expectJoinedMutatorExchange(f);
  },
);

it("keeps the original sender and roots until the actual host reports completed startup", async () => {
  const fixture = await fixtureForReadiness();
  let commit;
  mutatorCommitSend(fixture, (message, done) => {
    commit = message;
    done(null);
    fixture.child.emit("message", {
      type: "cloudx-bootstrap-mutator-ready", transfer: message.transfer, mutator: message.mutator,
    });
  });
  let completed = false;
  const running = fixture.transfer.delegate(ref).then(() => { completed = true; });
  await vi.waitFor(() => expect(commit).toBeDefined());
  expect(completed).toBe(false);
  expect(fixture.child.unref).not.toHaveBeenCalled();
  expect(fixture.child.channel.unref).not.toHaveBeenCalled();
  expect(fake.servers[0].listening).toBe(true);
  expect(fixture.state.leases[`bootstrap:${transferId}`]).toBeDefined();
  fixture.child.emit("message", {
    type: "cloudx-bootstrap-host-ready", transfer: commit.transfer, mutator: commit.mutator,
  });
  await running;
  expect(completed).toBe(true);
  expect(fixture.child.unref).toHaveBeenCalledOnce();
  expect(fixture.child.channel.unref).toHaveBeenCalledOnce();
  expectJoinedMutatorExchange(fixture);
});

async function fixtureForReadiness() {
  const context = await fixture();
  await context.transfer.start(ref, { stopScopes: context.stopScopes, signal: context.controller.signal });
  return context;
}

it.each(["missing transfer", "missing mutator", "extra field", "unexpected handle"])(
  "joins malformed readiness with %s instead of throwing from the original IPC callback", async (problem) => {
    const context = await fixtureForReadiness();
    let commit;
    mutatorCommitSend(context, (message, done) => { commit = message; done(null); });
    const running = context.transfer.delegate(ref).then(() => ({ accepted: true }), (reason) => ({ reason }));
    await vi.waitFor(() => expect(commit).toBeDefined());
    const message = { type: "cloudx-bootstrap-mutator-ready", transfer: commit.transfer, mutator: commit.mutator };
    if (problem === "missing transfer") delete message.transfer;
    if (problem === "missing mutator") delete message.mutator;
    if (problem === "extra field") message.extra = "not part of the protocol";
    expect(() => context.child.emit("message", message, problem === "unexpected handle" ? {} : undefined)).not.toThrow();
    const result = await running;
    expect(result.accepted).toBeUndefined();
    expect(result.reason).toBeInstanceOf(Error);
    expect(result.reason.message).toMatch(/Malformed/);
    expect(fake.servers[0].listening).toBe(true);
    expect(context.state.leases[`bootstrap:${transferId}`]).toBeDefined();
    expectJoinedMutatorExchange(context);
  },
);

it.each(["host before mutator", "duplicate mutator", "foreign host epoch"])(
  "refuses %s without retiring original sender custody or roots", async (problem) => {
    const context = await fixtureForReadiness();
    mutatorCommitSend(context, (message, done) => {
      done(null);
      const ready = { type: "cloudx-bootstrap-mutator-ready", transfer: message.transfer, mutator: message.mutator };
      if (problem !== "host before mutator") context.child.emit("message", ready);
      context.child.emit("message", problem === "duplicate mutator" ? ready : {
        ...ready, type: "cloudx-bootstrap-host-ready",
        mutator: problem === "foreign host epoch" ? { ...message.mutator, epoch: message.mutator.epoch + 1 } : message.mutator,
      });
    });
    await expect(context.transfer.delegate(ref)).rejects.toThrow(/readiness|Foreign/);
    expect(fake.servers[0].listening).toBe(true);
    expect(context.state.leases[`bootstrap:${transferId}`]).toBeDefined();
    expectJoinedMutatorExchange(context);
  },
);

it.each([new Error("original commit send failed"), false, 0, ""])(
  "joins the durable ACK reader after send callback failure %s",
  async (reason) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    mutatorCommitSend(f, (_message, done) => done(reason));
    await expect(f.transfer.delegate(ref)).rejects.toBe(reason);
    expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
    expectJoinedMutatorExchange(f);
    await expect(f.transfer.delegate(ref)).rejects.toThrow(
      /[Oo]riginal helper/,
    );
    expect(f.owner.delegateBootstrapMutator).toHaveBeenCalledOnce();
  },
);

it.each([undefined, null, false, 0, "", new Error("commit dispatch threw")])(
  "joins the durable ACK reader after synchronous send failure %s",
  async (reason) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    mutatorCommitSend(f, () => {
      throw reason;
    });
    await expect(f.transfer.delegate(ref)).rejects.toBe(reason);
    expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
    expectJoinedMutatorExchange(f);
  },
);

it("does not restore the ACK reader when a send callback arrives again after rejection", async () => {
  const f = await fixture();
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  let completeSend;
  mutatorCommitSend(f, (_message, done) => {
    completeSend = done;
  });
  const pending = f.transfer.delegate(ref);
  await vi.waitFor(() => expect(completeSend).toBeTypeOf("function"));
  expect(f.child.listenerCount("message")).toBe(1);
  const failure = new Error("late original send failure");
  completeSend(failure);
  await expect(pending).rejects.toBe(failure);
  completeSend(null);
  f.child.emit("message", { type: "cloudx-bootstrap-mutator-ready" });
  expectJoinedMutatorExchange(f);
  expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
});

it.each([undefined, null, false, 0, "", new Error("independent ACK failure")])(
  "retains independent ACK and checkpoint rejection %s after send failure",
  async (reason) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    const sendFailure = new Error("original commit send failed");
    mutatorCommitSend(f, (_message, done) => {
      f.child.emit("error", reason);
      queueMicrotask(() => done(sendFailure));
    });
    f.journal.withTransaction = async () => {
      throw reason;
    };
    const failure = await f.transfer.delegate(ref).catch((error) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0]).toBeInstanceOf(AggregateError);
    expect(failure.errors[0].errors).toEqual([sendFailure, reason]);
    expect(failure.errors[1]).toBe(reason);
    expect(failure.cause).toBe(failure.errors[0]);
    expectJoinedMutatorExchange(f);
  },
);

it.each([undefined, null, false, 0, "", new Error("ACK cleanup failed")])(
  "preserves ACK cleanup rejection %s and still removes the remaining readers",
  async (reason) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    const sendFailure = new Error("original commit send failed");
    const removeListener = f.child.removeListener;
    mutatorCommitSend(f, (_message, done) => {
      vi.spyOn(f.child, "removeListener").mockImplementation(
        function (event, listener) {
          const result = removeListener.call(this, event, listener);
          if (event === "message") throw reason;
          return result;
        },
      );
      done(sendFailure);
    });
    const failure = await f.transfer.delegate(ref).catch((error) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([sendFailure, reason]);
    expect(failure.cause).toBe(sendFailure);
    expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
    expectJoinedMutatorExchange(f);
  },
);

it.each([null, false, 0, ""])(
  "preserves caller cancellation reason %s while joining the durable ACK reader",
  async (reason) => {
    const f = await fixture();
    await f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    });
    mutatorCommitSend(f, (_message, done) => {
      done(null);
      f.controller.abort(reason);
    });
    await expect(f.transfer.delegate(ref)).rejects.toBe(reason);
    expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
    expectJoinedMutatorExchange(f, { aborted: true });
  },
);

it("retains send, multiple cleanup and checkpoint failures in their original order", async () => {
  const f = await fixture();
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  const sendFailure = new Error("original commit send failed");
  const removeListener = f.child.removeListener;
  mutatorCommitSend(f, (_message, done) => {
    vi.spyOn(f.child, "removeListener").mockImplementation(
      function (event, listener) {
        const result = removeListener.call(this, event, listener);
        if (event === "message") throw undefined;
        if (event === "disconnect") throw false;
        return result;
      },
    );
    done(sendFailure);
  });
  f.journal.withTransaction = async () => {
    throw null;
  };
  const failure = await f.transfer.delegate(ref).catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  const exchangeFailure = failure.errors[0];
  expect(exchangeFailure.errors[0]).toBe(sendFailure);
  expect(exchangeFailure.errors[1].errors).toEqual([undefined, false]);
  expect(failure.errors[1]).toBe(null);
  expectJoinedMutatorExchange(f);
});

it("refuses reconstructed scope labels before helper dispatch", async () => {
  const f = await fixture();
  await expect(
    f.transfer.start(ref, {
      stopScopes: structuredClone(f.stopScopes),
      signal: f.controller.signal,
    }),
  ).rejects.toThrow("reconstructed");
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
});

it("refuses a helper inside either old or new termination scope while preserving its original invocation and all roots", async () => {
  const f = await fixture();
  f.faults.helperInsideOld = true;
  await expect(
    f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    }),
  ).rejects.toThrow("termination scope");
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.state.leases[`bootstrap:${transferId}`]).toBeDefined();
  expect(f.state.handoffs["original-bootstrap"].stage).toBe("unknown");
});

it("retains a manager commit-unknown error and never retries the original fixed child", async () => {
  const f = await fixture();
  const failure = new Error("manager commit unknown");
  f.faults.startError = failure;
  await expect(
    f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    }),
  ).rejects.toBe(failure);
  expect(failure.bootstrapInvocation.child).toBe(f.child);
  await expect(f.placement.assertBootstrapInvocation(failure.bootstrapInvocation)).rejects.toBe(failure);
  await expect(
    f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    }),
  ).rejects.toThrow("replayed");
  expect(fake.spawn).toHaveBeenCalledOnce();
  expect(f.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it("does not treat send completion as custody acceptance after a lost ACK", async () => {
  const f = await fixture();
  f.faults.noAck = true;
  await f.transfer.start(ref, {
    stopScopes: f.stopScopes,
    signal: f.controller.signal,
  });
  const pending = f.transfer.delegate(ref);
  await vi.waitFor(() => expect(f.child.send).toHaveBeenCalledOnce());
  const failure = new Error("original cancellation");
  f.controller.abort(failure);
  await expect(pending).rejects.toBe(failure);
  expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
  await expect(f.transfer.delegate(ref)).rejects.toThrow(
    "Original helper dispatch",
  );
  expect(fake.servers[0].listening).toBe(true);
});

it("rejects dependency loss and retains the same reservation before any spawn", async () => {
  const f = await fixture();
  f.store.has.mockResolvedValue(false);
  await expect(
    f.transfer.start(ref, {
      stopScopes: f.stopScopes,
      signal: f.controller.signal,
    }),
  ).rejects.toThrow("closure is missing");
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.state.leases[`bootstrap:${transferId}`]).toBeDefined();
});

it("does not turn an acquired lock or copied identity into received host custody", async () => {
  const f = await fixture();
  expect(() => assertReceivedInstallationLock(f.custody)).toThrow(
    "received installation custody",
  );
  expect(() => originalMutatorBinding({ ...f.custody })).toThrow(
    "original live",
  );
  await expect(f.custody.closeDelegatedCopy()).rejects.toThrow(
    "before durable",
  );
});

it("retains primary transfer and journal-persistence failures together", async () => {
  const f = await fixture();
  f.store.has.mockRejectedValue(new Error("primary artifact read"));
  f.journal.withTransaction = async () => {
    throw new Error("journal unavailable");
  };
  const failure = await f.transfer
    .start(ref, { stopScopes: f.stopScopes, signal: f.controller.signal })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors.map((error) => error.message)).toEqual([
    "primary artifact read",
    "journal unavailable",
  ]);
});

it("reserves retained-role channels against the original placed helper before delegating its writer", async () => {
  const f = await fixture();
  const binding = {
    generation: 1, manifestDigest: hash("d"), componentDigest: hash("c"),
    launchRef: { operationId: "prior", role: "web", allocationId: "retained-web" },
  };
  const row = f.state.handoffs["original-bootstrap"];
  row.previous = { runtimes: { web: binding } };
  row.selected.runtimes.web = structuredClone(binding);
  const reserve = vi.spyOn(f.launches, "reserveCustody").mockImplementation(async (reference, context) => {
    expect(reference).toEqual(binding.launchRef);
    expect(context.placement).toBe(f.placement);
    expect(context.invocation.child).toBe(f.child);
    expect(context.transferId).toBe(ref.transferId);
    expect(row.stage).toBe("reserved");
    expect(row.helper.stage).toBe("placed");
    expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
  });
  await f.transfer.start(ref, { stopScopes: f.stopScopes, signal: f.controller.signal });
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(row.stage).toBe("reserved");
});

it.each([false, 0, undefined])(
  "keeps a retained-role reservation failure %s unknown without delegating or replaying",
  async (reason) => {
    const f = await fixture();
    const binding = {
      launchRef: { operationId: "prior", role: "web", allocationId: "retained-web" },
    };
    const row = f.state.handoffs["original-bootstrap"];
    row.previous = { runtimes: { web: binding } };
    row.selected.runtimes.web = structuredClone(binding);
    const roots = structuredClone(f.state.leases);
    vi.spyOn(f.launches, "reserveCustody").mockRejectedValue(reason);
    await expect(f.transfer.start(ref, {
      stopScopes: f.stopScopes, signal: f.controller.signal,
    })).rejects.toBe(reason);
    expect(row.stage).toBe("unknown");
    expect(f.state.leases).toEqual(roots);
    expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
    await expect(f.transfer.delegate(ref)).rejects.toThrow(/original helper/i);
    await expect(f.transfer.start(ref, {
      stopScopes: f.stopScopes, signal: f.controller.signal,
    })).rejects.toThrow(/cannot be replayed/i);
  },
);

it("keeps roots and refuses delegation when cancellation follows role reservation", async () => {
  const f = await fixture();
  const binding = {
    launchRef: { operationId: "prior", role: "web", allocationId: "retained-web" },
  };
  const row = f.state.handoffs["original-bootstrap"];
  row.previous = { runtimes: { web: binding } };
  row.selected.runtimes.web = structuredClone(binding);
  const roots = structuredClone(f.state.leases);
  vi.spyOn(f.launches, "reserveCustody").mockImplementation(async () => {
    f.controller.abort(false);
  });
  await expect(f.transfer.start(ref, {
    stopScopes: f.stopScopes, signal: f.controller.signal,
  })).rejects.toBe(false);
  expect(row.stage).toBe("unknown");
  expect(f.state.leases).toEqual(roots);
  expect(f.owner.delegateBootstrapMutator).not.toHaveBeenCalled();
});
