import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  spawn: vi.fn(),
  pidIdentity: vi.fn(),
  ready: null,
  endpointInstance: null,
  endpointInode: 10,
  allocateChannel: vi.fn(),
  assertBootstrapInvocation: vi.fn(),
  net: { sockets: [], servers: [], writes: [], options: {} },
}));
vi.mock("./original-channel.mjs", () => ({
  OriginalConnectedChannel: { allocate: fake.allocateChannel },
}));
vi.mock("node:net", async () => {
  const { createInertNet } = await import("./fixtures/connected-channel-source.mjs");
  return createInertNet(fake.net);
});
vi.mock("node:child_process", () => ({ spawn: fake.spawn, execFile: vi.fn() }));
vi.mock("./process-identity.mjs", () => ({
  processIdentity: fake.pidIdentity,
}));
vi.mock("node:fs/promises", () => ({
  default: {
    open: vi.fn(async () => ({
      read: async (buffer) =>
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(buffer),
      close: async () => undefined,
    })),
    lstat: vi.fn(async (file) => ({
      isDirectory: () => !file.endsWith(".sock"),
      isSocket: () => file.endsWith(".sock"),
      uid: process.getuid(),
      mode: file.endsWith(".sock") ? 0o600 : 0o700,
      dev: 1,
      ino: fake.endpointInode,
    })),
    realpath: vi.fn(async (file) => file),
    readFile: vi.fn(
      async () =>
        `Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 99 ${fake.ready?.allocation.endpoint ?? "/owned/web.sock"}\n`,
    ),
    readdir: vi.fn(async () => ["4"]),
    readlink: vi.fn(async (file) =>
      file.endsWith("/ns/pid") ? "pid:[304]" : "socket:[99]",
    ),
  },
}));
vi.mock("node:http", () => ({
  default: {
    request: vi.fn((_options, receive) => {
      const request = new EventEmitter();
      request.end = () =>
        queueMicrotask(() => {
          const response = new EventEmitter();
          response.statusCode = 200;
          response.complete = true;
          receive(response);
          const a = fake.ready.allocation;
          response.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                component: a.role,
                generation: String(a.generation),
                manifestDigest: a.manifestDigest.slice(7),
                instanceId: fake.endpointInstance ?? fake.ready.instanceId,
                pid: 999,
                bootId: "11111111-1111-1111-1111-111111111111",
                processStarted: "10",
              }),
            ),
          );
          response.emit("end");
          request.emit("close");
        });
      request.destroy = (error) => {
        request.emit("error", error);
        request.emit("close");
      };
      return request;
    }),
  },
}));
import { OriginalRoleLaunches, assertRoleOwnership } from "./role-launches.mjs";
import fs from "node:fs/promises";
import net from "node:net";
import { RoleCustodyChannel } from "./role-custody.mjs";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { originalRolePlacementSource } from "./fixtures/original-role-placement-source.mjs";

const hash = (letter) => `sha256:${letter.repeat(64)}`;
function fixture({ dependencies = ["node", "bootstrap"] } = {}) {
  const components = ["web", "node", "bootstrap"].map((id, index) => ({
    id,
    digest: hash("abc"[index]),
    dependencies: id === "web" ? dependencies : [],
    files: id === "web" ? [{ path: "public/index.html" }] : [],
  }));
  const manifest = {
    components,
    entrypoints: {
      web: { componentId: "web", path: "web.js" },
      node: { componentId: "node", path: "node" },
      "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" },
    },
  };
  const state = {
    revision: 0,
    active: {
      operationId: "update",
      generation: 2,
      manifestDigest: hash("d"),
      components: components.map((c) => c.digest),
      runtimes: {
        lifecycle: {
          generation: 1,
          manifestDigest: hash("e"),
          componentDigest: hash("e"),
          launchRef: {
            operationId: "prior",
            role: "lifecycle",
            allocationId: "original-lifecycle",
          },
        },
        web: {
          generation: 2,
          manifestDigest: hash("d"),
          componentDigest: hash("a"),
        },
      },
    },
    operations: {
      prior: {
        roleLaunches: {
          lifecycle: {
            allocationId: "original-lifecycle",
            hostInstanceId: "original-host",
            endpoint: "/owned/lifecycle.sock",
          },
        },
      },
      update: {
        id: "update",
        attempt: "original-attempt",
        stage: "committed",
        manifestDigest: hash("d"),
        manifest,
      },
    },
    leases: {},
    handoffs: {},
  };
  const journal = {
    root: "/owned/install",
    read: async () => structuredClone(state),
    readExisting: (read) => read(structuredClone(state)),
    withTransaction: async (change) => {
      const copy = structuredClone(state);
      const result = await change(copy);
      Object.assign(state, copy);
      return result;
    },
  };
  const store = {
    componentPath: (digest) => `/artifacts/${digest.slice(7)}`,
    has: vi.fn(async () => {
      expect(Object.values(state.leases)[0]?.components).toEqual(
        components.map((c) => c.digest).sort(),
      );
      return true;
    }),
  };
  const placementSource = originalRolePlacementSource();
  const rolePlacement = new SystemdOriginalPlacement({ io: placementSource.io });
  const make = (hostInstanceId = "original-host") =>
    new OriginalRoleLaunches({
      journal,
      store,
      hostInstanceId,
      placement: rolePlacement,
      parent: Object.assign(new EventEmitter(), { connected: true }),
      configurations: {
        web: {
          assets: { componentId: "web", path: "public" },
          endpoint: "/owned/web.sock",
          env: {
            CLOUDX_TRUSTED_ORIGINS: "http://localhost:3001",
          },
        },
      },
    });
  const launches = make();
  return { state, journal, store, launches, make, placementSource, rolePlacement };
}
beforeEach(() => {
  fake.spawn.mockReset();
  fake.pidIdentity.mockReset();
  fake.allocateChannel.mockReset();
  fake.assertBootstrapInvocation.mockReset();
  fake.net.sockets.length = 0;
  fake.net.servers.length = 0;
  fake.net.writes.length = 0;
  fake.net.options = {};
  fake.endpointInstance = null;
  fake.endpointInode = 10;
  fake.ready = null;
  fs.readlink.mockImplementation(async (file) =>
    file.endsWith("/ns/pid") ? "pid:[304]" : "socket:[99]",
  );
  fake.pidIdentity.mockResolvedValue("11111111-1111-1111-1111-111111111111:10");
  fake.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    Object.assign(child, {
      pid: 999,
      connected: true,
      exitCode: null,
      signalCode: null,
    });
    child.send = (message, done) => {
      if (message.type === "cloudx-role-admit") {
        done();
        queueMicrotask(() =>
          child.emit("message", {
            type: "cloudx-role-admitted",
            allocationDigest: message.allocationDigest,
            instanceId: fake.ready.instanceId,
          }),
        );
        return;
      }
      const instanceId = "22222222-2222-2222-2222-222222222222";
      fake.ready = { allocation: message.allocation, instanceId };
      done();
      queueMicrotask(() =>
        child.emit("message", {
          type: "cloudx-role-ready",
          allocationDigest: message.allocation.allocationDigest,
          endpoint: message.allocation.endpoint,
          instanceId,
          pid: 999,
          processIdentity: "11111111-1111-1111-1111-111111111111:10",
        }),
      );
    };
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});
it("reserves the full closure before verified exact parent launch and reuses the original role", async () => {
  const f = fixture();
  fake.spawn.mockImplementationOnce((command, args, options) => {
    expect(f.state.leases[Object.keys(f.state.leases)[0]].components).toEqual([
      hash("a"),
      hash("b"),
      hash("c"),
    ]);
    expect(command).toBe(`/artifacts/${"b".repeat(64)}/node`);
    expect(args).toEqual([`/artifacts/${"c".repeat(64)}/bootstrap.mjs`]);
    expect(options.env).toEqual({
      CLOUDX_TRUSTED_ORIGINS: "http://localhost:3001",
      CLOUDX_RELEASE_ROOT: "/owned/install",
      CLOUDX_RELEASE_GENERATION: "2",
      CLOUDX_RELEASE_MANIFEST_DIGEST: hash("d"),
      CLOUDX_ROLE_ALLOCATION_ID: expect.any(String),
      CLOUDX_WEB_SOCKET: "/owned/web.sock",
      CLOUDX_LIFECYCLE_SOCKET: "/owned/lifecycle.sock",
      CLOUDX_WEB_DIST_DIR: `/artifacts/${"a".repeat(64)}/public`,
    });
    const child = new EventEmitter();
    Object.assign(child, {
      pid: 999,
      connected: true,
      exitCode: null,
      signalCode: null,
    });
    child.send = (message, done) => {
      fake.ready = {
        allocation: message.allocation,
        instanceId: "22222222-2222-2222-2222-222222222222",
      };
      done();
      queueMicrotask(() =>
        child.emit("message", {
          type: "cloudx-role-ready",
          allocationDigest: message.allocation.allocationDigest,
          endpoint: message.allocation.endpoint,
          instanceId: fake.ready.instanceId,
          pid: 999,
          processIdentity: "11111111-1111-1111-1111-111111111111:10",
        }),
      );
    };
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  const first = await f.launches.launch("update", "web");
  expect(first).toMatchObject({
    hostInstanceId: "original-host",
    endpoint: "/owned/web.sock",
    endpointIdentity: { socketInode: "99" },
    owner: { pid: 999 },
  });
  expect(await f.launches.launch("update", "web")).toEqual(first);
  expect(fake.spawn).toHaveBeenCalledTimes(1);
  expect(f.state.operations.update.roleLaunches.web.stage).toBe("live");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it("refuses a foreign or reconstructed host instead of adopting the same matching endpoint", async () => {
  const f = fixture();
  const first = await f.launches.launch("update", "web");
  await expect(f.make("foreign").observe(first.launchRef)).rejects.toThrow(
    /original.*unavailable/i,
  );
  await expect(f.make().launch("update", "web")).rejects.toThrow(
    /original.*unavailable/i,
  );
  expect(fake.spawn).toHaveBeenCalledTimes(1);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it.each(["pid", "instance", "endpoint"])(
  "retains original roots when the %s identity changes",
  async (changed) => {
    const f = fixture();
    const first = await f.launches.launch("update", "web");
    if (changed === "pid")
      fake.pidIdentity.mockResolvedValue(
        "11111111-1111-1111-1111-111111111111:11",
      );
    if (changed === "instance")
      fake.endpointInstance = "33333333-3333-3333-3333-333333333333";
    if (changed === "endpoint") fake.endpointInode = 11;
    await expect(f.launches.observe(first.launchRef)).rejects.toThrow(
      /original|runtime|endpoint/i,
    );
    expect(Object.keys(f.state.leases)).toHaveLength(1);
  },
);
it("does not dispatch when verification or selection changes after reservation", async () => {
  const f = fixture();
  f.store.has.mockImplementation(async () => {
    f.state.active.generation++;
    f.state.active.runtimes.web.generation++;
    return true;
  });
  await expect(f.launches.launch("update", "web")).rejects.toThrow(
    /selection changed/i,
  );
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
  expect(f.state.operations.update.roleLaunches.web.stage).toBe("unknown");
});
it("refuses an interpreter outside the approved role closure before any effect", async () => {
  const f = fixture({ dependencies: ["bootstrap"] });
  await expect(f.launches.launch("update", "web")).rejects.toThrow(
    /complete role closure/i,
  );
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.store.has).not.toHaveBeenCalled();
  expect(f.state.leases).toEqual({});
});
it("does not turn initial writer startup into legacy adoption", async () => {
  const f = fixture();
  f.state.active.runtimes.lifecycle = { ...f.state.active.runtimes.web };
  await expect(f.launches.launch("update", "lifecycle")).rejects.toThrow(
    /bootstrap selection commit/i,
  );
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.state.leases).toEqual({});
});
it("rejects a replayed foreign IPC receipt while retaining the exact original allocation", async () => {
  const original = fake.spawn.getMockImplementation();
  fake.spawn.mockImplementationOnce((...args) => {
    const child = original(...args),
      emit = child.emit.bind(child);
    child.emit = (event, value, ...rest) =>
      emit(
        event,
        event === "message" ? { ...value, allocationDigest: hash("f") } : value,
        ...rest,
      );
    return child;
  });
  const f = fixture();
  await expect(f.launches.launch("update", "web")).rejects.toThrow(
    /bootstrap receipt/i,
  );
  expect(f.state.operations.update.roleLaunches.web.stage).toBe("unknown");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it("rejects a matching endpoint whose kernel socket belongs to another process", async () => {
  const f = fixture();
  fs.readlink.mockImplementation(async (file) =>
    file.endsWith("/ns/pid") ? "pid:[304]" : "socket:[100]",
  );
  await expect(f.launches.launch("update", "web")).rejects.toThrow(
    /not held by the original role/i,
  );
  expect(f.state.operations.update.roleLaunches.web.stage).toBe("unknown");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it("rechecks original kernel socket ownership after the asynchronous endpoint probe", async () => {
  const f = fixture();
  fs.readFile
    .mockResolvedValueOnce(
      "Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 99 /owned/web.sock\n",
    )
    .mockResolvedValueOnce(
      "Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 100 /owned/web.sock\n",
    );
  await expect(f.launches.launch("update", "web")).rejects.toThrow(
    /not held by the original role|endpoint changed/i,
  );
  expect(f.state.operations.update.roleLaunches.web.stage).toBe("unknown");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

function initialLifecycleFixture() {
  const f = fixture();
  const manifest = f.state.operations.update.manifest;
  manifest.entrypoints.lifecycle = manifest.entrypoints.web;
  f.state.active.runtimes.lifecycle = { ...f.state.active.runtimes.web };
  f.state.handoffs = {
    "original-bootstrap": {
      schema: 1,
      kind: "original-bootstrap",
      stage: "selection-committed",
      operationId: "update",
      attempt: "original-attempt",
      ownerHostInstanceId: "original-host",
      selected: structuredClone(f.state.active),
    },
  };
  f.launches.configurations.lifecycle = {
    endpoint: "/owned/lifecycle.sock",
    env: { CLOUDX_DATA_DIR: "/owned/data" },
  };
  return f;
}
it("starts the selected original lifecycle without a circular lifecycle endpoint and leaves admission passive", async () => {
  const f = initialLifecycleFixture();
  const ready = await f.launches.launch("update", "lifecycle");
  expect(ready.admission).toBe("passive");
  expect(ready.endpointIdentity).toBeNull();
  expect(fake.spawn.mock.calls[0][2].env).toEqual({
    CLOUDX_DATA_DIR: "/owned/data",
    CLOUDX_RELEASE_ROOT: "/owned/install",
    CLOUDX_RELEASE_GENERATION: "2",
    CLOUDX_RELEASE_MANIFEST_DIGEST: hash("d"),
    CLOUDX_ROLE_ALLOCATION_ID: expect.any(String),
    CLOUDX_LIFECYCLE_SOCKET: "/owned/lifecycle.sock",
  });
  await expect(f.launches.admit(ready.launchRef)).rejects.toThrow(
    /ownership commit/i,
  );
  expect(f.state.operations.update.roleLaunches.lifecycle.admission).toBe(
    "passive",
  );
  f.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  expect((await f.launches.admit(ready.launchRef)).admission).toBe("active");
  await expect(f.launches.admit(ready.launchRef)).rejects.toThrow(
    /not pending/i,
  );
});
it("admits one original writer when duplicate requests overlap placement checks", async () => {
  const subject = initialLifecycleFixture();
  const ready = await subject.launches.launch("update", "lifecycle");
  subject.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  const results = await Promise.allSettled([
    subject.launches.admit(ready.launchRef),
    subject.launches.admit(ready.launchRef),
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find(result => result.status === "rejected");
  expect(rejected.reason.message).toMatch(/not pending/i);
  expect(subject.state.operations.update.roleLaunches.lifecycle.admission).toBe("active");
  expect((await subject.launches.observe(ready.launchRef)).admission).toBe("active");
  expect(Object.keys(subject.state.leases)).toHaveLength(1);
});

async function applicationDependencyFixture({ admit = true } = {}) {
  const subject = initialLifecycleFixture();
  const ready = await subject.launches.launch("update", "lifecycle");
  subject.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  if (admit) await subject.launches.admit(ready.launchRef);
  const child = fake.spawn.mock.results[0].value;
  const responses = [];
  const originalSend = child.send;
  child.send = (message, done) => {
    if (message.type !== "cloudx-application-dependency-result") return originalSend(message, done);
    responses.push(structuredClone(message));
    done();
  };
  const requestId = "33333333-3333-4333-8333-333333333333";
  const receiverId = "44444444-4444-4444-8444-444444444444";
  const binding = { requestId, nonce: "55555555-5555-4555-8555-555555555555",
    ingressInstanceId: "66666666-6666-4666-8666-666666666666", hostInstanceId: "original-host",
    operationId: "update", generation: 2, manifestDigest: hash("d"),
    webGeneration: 2, webManifestDigest: hash("d"),
    launchRef: { operationId: "update", role: "web", allocationId: "original-web" },
    method: "POST", target: "/api/tabs", kind: "http" };
  const components = [hash("a"), hash("b")];
  subject.state.operations.update.ingressSelection = { ...binding, instanceId: binding.ingressInstanceId,
    web: { generation: binding.webGeneration, manifestDigest: binding.webManifestDigest, launchRef: binding.launchRef } };
  subject.state.leases[`ingress:${requestId}`] = { kind: "ingress", components,
    consumer: { hostInstanceId: binding.hostInstanceId, ingressInstanceId: binding.ingressInstanceId, requestId,
      operationId: binding.operationId, kind: binding.kind, launchRef: binding.launchRef, application: binding } };
  const command = { kind: "reserve-session", request: { binding, components }, receiver: { kind: "session",
    leaseId: `application-session:${receiverId}`, allocationId: receiverId, ownerInstanceId: "77777777-7777-4777-8777-777777777777",
    tabId: "original_tab", domains: ["workspace", "sessions"].map(domainId => ({ domainId, ownerInstanceId: "lifecycle", generation: "2" })) } };
  const message = { type: "cloudx-application-dependencies", allocationDigest: fake.ready.allocation.allocationDigest,
    requestId: "88888888-8888-4888-8888-888888888888", sequence: 1, command };
  async function exchange(value = message, handle) {
    const count = responses.length;
    child.emit("message", value, handle);
    await vi.waitFor(() => expect(responses.length).toBe(count + 1), { timeout: 200 });
    return responses.at(-1);
  }
  return { ...subject, child, responses, ready, command, message, exchange };
}

it("commits receiving roots only through the actual admitted original lifecycle child", async () => {
  const subject = await applicationDependencyFixture();
  const response = await subject.exchange();
  expect(response).toMatchObject({ type: "cloudx-application-dependency-result", ok: true,
    allocationDigest: subject.message.allocationDigest, requestId: subject.message.requestId, sequence: 1,
    result: { leaseId: subject.command.receiver.leaseId, components: subject.command.request.components } });
  expect(subject.state.leases[subject.command.receiver.leaseId]).toMatchObject({ kind: "application-consumer",
    components: subject.command.request.components });
});

it.each(["passive", "foreign allocation", "missing role roots", "wrong execution", "unknown command", "extra field", "unexpected handle"])(
  "retains receiving roots without effects for %s", async boundary => {
    const subject = await applicationDependencyFixture({ admit: boundary !== "passive" });
    const request = structuredClone(subject.message);
    if (boundary === "foreign allocation") request.allocationDigest = hash("e");
    if (boundary === "missing role roots") delete subject.state.leases[`role:${subject.ready.launchRef.allocationId}`];
    if (boundary === "wrong execution") subject.state.operations.update.roleLaunches.lifecycle.execution.pid++;
    if (boundary === "unknown command") request.command.kind = "rewrite-registry";
    if (boundary === "extra field") request.reduce = "arbitrary reducer";
    const response = await subject.exchange(request, boundary === "unexpected handle" ? {} : undefined);
    expect(response.ok).toBe(false);
    expect(subject.state.leases[subject.command.receiver.leaseId]).toBeUndefined();
    expect(subject.state.leases[`ingress:${subject.command.request.binding.requestId}`]).toBeDefined();
    await expect(subject.launches.observe(subject.ready.launchRef)).rejects.toBeDefined();
  },
);

it("refuses a replayed original receiving command without releasing its committed roots", async () => {
  const subject = await applicationDependencyFixture();
  expect((await subject.exchange()).ok).toBe(true);
  expect((await subject.exchange()).ok).toBe(false);
  expect(subject.state.leases[subject.command.receiver.leaseId].components).toEqual(subject.command.request.components);
  await expect(subject.launches.observe(subject.ready.launchRef)).rejects.toBeDefined();
});

it("retains an unstarted reservation when the remote caller cannot exclude local effects", async () => {
  const subject = await applicationDependencyFixture();
  expect((await subject.exchange()).ok).toBe(true);
  const request = { ...subject.message, sequence: 2, requestId: "99999999-9999-4999-8999-999999999999",
    command: { kind: "cancel-unstarted-session", request: subject.command.request,
      receiver: { consumer: subject.command.receiver, components: subject.command.request.components } } };
  const response = await subject.exchange(request);
  expect(response).toMatchObject({ ok: false, error: expect.stringMatching(/effect exclusion/) });
  expect(subject.state.leases[subject.command.receiver.leaseId]).toBeDefined();
});

it("checks original writer ownership inside the receiving transaction after its wait", async () => {
  const subject = await applicationDependencyFixture();
  const original = subject.journal.withTransaction;
  subject.journal.withTransaction = async change => {
    subject.state.handoffs["original-bootstrap"].ownerHostInstanceId = "foreign-host";
    return original(change);
  };
  expect((await subject.exchange()).ok).toBe(false);
  expect(subject.state.leases[subject.command.receiver.leaseId]).toBeUndefined();
  expect(subject.state.leases[`ingress:${subject.command.request.binding.requestId}`]).toBeDefined();
});

it("keeps committed receiving roots if original placement changes after the write", async () => {
  const subject = await applicationDependencyFixture();
  const original = subject.journal.withTransaction;
  subject.journal.withTransaction = async change => {
    const result = await original(change);
    const scope = subject.state.operations.update.roleLaunches.lifecycle.placement;
    subject.placementSource.units.get(scope.unit).invocationId = "e".repeat(32);
    return result;
  };
  expect((await subject.exchange()).ok).toBe(false);
  expect(subject.state.leases[subject.command.receiver.leaseId].components).toEqual(subject.command.request.components);
});

it("observes and admits the original selected writer after final successor custody", async () => {
  const f = initialLifecycleFixture();
  const ready = await f.launches.launch("update", "lifecycle");
  const transfer = f.state.handoffs["original-bootstrap"];
  transfer.stage = "successor-custody";
  expect((await f.launches.observe(ready.launchRef)).admission).toBe("passive");
  await expect(f.make("foreign").observe(ready.launchRef)).rejects.toThrow(
    /original.*unavailable/i,
  );
  await expect(f.make().admit(ready.launchRef)).rejects.toThrow(
    /original.*unavailable/i,
  );
  expect((await f.launches.admit(ready.launchRef)).admission).toBe("active");
  await expect(f.launches.admit(ready.launchRef)).rejects.toThrow(/not pending/i);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it.each(["owner", "attempt", "selection"])(
  "refuses a changed %s during final successor custody before writer admission",
  async (changed) => {
    const f = initialLifecycleFixture();
    const ready = await f.launches.launch("update", "lifecycle");
    const transfer = f.state.handoffs["original-bootstrap"];
    transfer.stage = "successor-custody";
    if (changed === "owner") transfer.ownerHostInstanceId = "foreign";
    if (changed === "attempt") f.state.operations.update.attempt = "replayed";
    if (changed === "selection") f.state.active.runtimes.lifecycle.generation++;
    await expect(f.launches.observe(ready.launchRef)).rejects.toThrow(/selection/i);
    await expect(f.launches.admit(ready.launchRef)).rejects.toThrow(/selection/i);
    expect(f.state.operations.update.roleLaunches.lifecycle.admission).toBe(
      "passive",
    );
    expect(Object.keys(f.state.leases)).toHaveLength(1);
  },
);
it("keeps original writer ownership after a compatible web-only selection", async () => {
  const f = initialLifecycleFixture();
  const ready = await f.launches.launch("update", "lifecycle");
  const allocation = f.state.operations.update.roleLaunches.lifecycle;
  f.state.handoffs["original-bootstrap"].stage = "ownership-committed";
  f.state.active.operationId = "web-next";
  f.state.active.generation = 3;
  f.state.active.components = [hash("f")];
  f.state.active.runtimes.web = {
    generation: 3,
    manifestDigest: hash("f"),
    componentDigest: hash("f"),
  };
  expect(() =>
    assertRoleOwnership(f.state, allocation, "original-host"),
  ).not.toThrow();
  expect((await f.launches.observe(ready.launchRef)).admission).toBe("passive");
  f.state.active.runtimes.lifecycle.generation++;
  expect(() =>
    assertRoleOwnership(f.state, allocation, "original-host"),
  ).toThrow(/selection commit/i);
});
async function retainedCustodyFixture(role = "web") {
  const f = role === "web" ? fixture() : initialLifecycleFixture();
  let ready = await f.launches.launch("update", role);
  if (role !== "web") {
    f.state.handoffs["original-bootstrap"].stage = "ownership-committed";
    ready = await f.launches.admit(ready.launchRef);
  }
  const allocation = f.state.operations.update.roleLaunches[role];
  const transferId = "33333333-3333-4333-8333-333333333333";
  const identity = {
    hostInstanceId: transferId,
    pid: 1000,
    processIdentity: "11111111-1111-1111-1111-111111111111:20",
    pidNamespace: "pid:[304]",
  };
  const selected = {
    ...structuredClone(f.state.active),
    operationId: "next-update",
    generation: 3,
  };
  f.state.operations["next-update"] = {
    ...structuredClone(f.state.operations.update),
    id: "next-update",
    attempt: "next-attempt",
    expectedGeneration: 2,
    stage: "ready",
  };
  f.state.handoffs = {
    "original-bootstrap": {
      schema: 1,
      kind: "original-bootstrap",
      stage: "reserved",
      transferId,
      operationId: "next-update",
      attempt: "next-attempt",
      previous: structuredClone(f.state.active),
      selected,
      ownerHostInstanceId: "original-host",
      deadlineMs: 1000,
      bootstrap: { components: [hash("b"), hash("c")] },
      helper: {
        stage: "placed",
        identity,
        stopOwners: { old: { pid: process.pid }, next: { pid: 1001 } },
        manager: {
          unit: `cloudx-bootstrap-${transferId}.scope`,
          invocationId: "a".repeat(32),
          controlGroup: `/system.slice/cloudx-bootstrap-${transferId}.scope`,
        },
      },
      mutator: {
        epoch: 4,
        transferId: "prior-transfer",
        identity: {
          hostInstanceId: "original-host",
          pid: process.pid,
          processIdentity: "11111111-1111-1111-1111-111111111111:10",
          pidNamespace: "pid:[304]",
        },
      },
      roleCustody: {},
      ownership: null,
    },
  };
  const transfer = f.state.handoffs["original-bootstrap"];
  const parent = Object.assign(new EventEmitter(), {
    connected: true, pid: identity.pid, ppid: process.pid,
  });
  const recipient = new OriginalRoleLaunches({
    journal: f.journal,
    store: f.store,
    hostInstanceId: identity.hostInstanceId,
    configurations: f.launches.configurations,
    parent,
    placement: new SystemdOriginalPlacement({ io: f.placementSource.io }),
  });
  const helper = Object.assign(new EventEmitter(), {
    pid: identity.pid,
    connected: true,
    exitCode: null,
    signalCode: null,
  });
  helper.send = vi.fn((message, handle, options, done) => {
    expect(options).toEqual({ keepOpen: true });
    parent.emit("message", message, handle);
    done();
  });
  const groups = new Map([
    [process.pid, "/system.slice/old.service"],
    [999, "/system.slice/selected.service"],
    [identity.pid, "/system.slice/old.service"],
  ]);
  const placement = new SystemdOriginalPlacement({ io: {
    uid: () => 0,
    readlink: async (file) => file.endsWith("/mnt") ? "mnt:[system]" : "pid:[304]",
    readFile: async (file) => {
      if (file.endsWith("/boot_id")) return identity.processIdentity.split(":")[0];
      if (file.endsWith("/cgroup.procs")) return `${identity.pid}\n`;
      const pid = Number(file.split("/")[2]);
      if (file.endsWith("/cgroup")) return `0::${groups.get(pid)}\n`;
      if (file.endsWith("/stat")) {
        const fields = Array(20).fill("0");
        fields[0] = "S";
        fields[1] = String(process.pid);
        fields[19] = pid === identity.pid ? "20" : "10";
        return `${pid} (inert original actor) ${fields.join(" ")}`;
      }
      throw Error(`Unexpected placement read: ${file}`);
    },
    exec: async (file, args) => {
      if (file === "/usr/bin/busctl") {
        groups.set(identity.pid, transfer.helper.manager.controlGroup);
        return 'o "/fixture/job/1"';
      }
      if (args.includes("--property=Version")) return "Version=257\n";
      const unit = args[2];
      return `LoadState=loaded\nActiveState=active\nInvocationID=${"a".repeat(32)}\nControlGroup=/system.slice/${unit}\n`;
    },
  } });
  const child = fake.spawn.mock.results[0].value;
  const stopScopes = [
    await placement.captureOriginalScope(),
  ];
  fake.spawn.mockImplementationOnce(() => {
    queueMicrotask(() => helper.emit("spawn"));
    return helper;
  });
  const invocation = await placement.launchBootstrap({
    allocation: {
      root: f.journal.root, transferId, topology: "original-host-child",
      command: "/inert/node", args: ["/inert/bootstrap-entry.mjs", "/inert/private-host.json"], entry: "/inert/bootstrap-entry.mjs", configurationFile: "/inert/private-host.json",
      stopOwners: { old: stopScopes[0].execution },
    },
    stopScopes,
    signal: new AbortController().signal,
  });
  const assertInvocation = placement.assertBootstrapInvocation.bind(placement);
  fake.assertBootstrapInvocation = vi.spyOn(placement, "assertBootstrapInvocation").mockImplementation(async (value) => {
    await assertInvocation(value);
    expect(value).toBe(invocation);
  });
  fake.pidIdentity.mockImplementation(async (pid) =>
    pid === identity.pid ? identity.processIdentity : "11111111-1111-1111-1111-111111111111:10",
  );
  const first = new net.Socket(), second = new net.Socket();
  first.peer = second;
  second.peer = first;
  let listenerClosed;
  let pair = {
    first,
    second,
    assertCurrent: vi.fn(),
    close: vi.fn(async () => listenerClosed()),
    listenerClosed: new Promise((resolve) => { listenerClosed = resolve; }),
  };
  fake.allocateChannel.mockResolvedValue(pair);
  const useOriginalChannel = () => fake.allocateChannel.mockImplementation(async (options) => {
    const { OriginalConnectedChannel } = await vi.importActual("./original-channel.mjs");
    pair = await OriginalConnectedChannel.allocate(options);
    return pair;
  });
  const roleAcknowledgement = (message) => ({
    type: "cloudx-role-custody-offered",
    transferId,
    nonce: message.nonce,
    allocationDigest: allocation.allocationDigest,
    instanceId: ready.instanceId,
  });
  child.send = vi.fn((message, handle, options, done) => {
    expect(message.type).toBe("cloudx-role-custody-offer");
    expect(handle).toBe(pair.first);
    expect(options).toEqual({ keepOpen: true });
    const producer = new RoleCustodyChannel(handle);
    producer.listen((request) => ({
      type: "cloudx-role-custody-receipt",
      challenge: request.challenge,
      transferId,
      nonce: message.nonce,
      allocationDigest: allocation.allocationDigest,
      executionId: allocation.execution.executionId,
      identity: {
        component: role,
        generation: String(ready.generation),
        manifestDigest: hash("d").slice(7),
        instanceId: ready.instanceId,
        pid: 999,
        pidNamespace: "pid:[304]",
        bootId: allocation.execution.bootId,
        processStarted: "10",
      },
    }));
    done();
    queueMicrotask(() =>
      child.emit("message", roleAcknowledgement(message)),
    );
  });
  const cancellation = new AbortController();
  const reserve = () => f.launches.reserveCustody(ready.launchRef, {
    transferId, placement, invocation, signal: cancellation.signal,
  });
  const delegate = () => {
    const current = f.state.handoffs["original-bootstrap"];
    current.stage = "helper-custody";
    current.mutator = { epoch: 5, identity, transferId };
  };
  const select = () => {
    delegate();
    f.state.handoffs["original-bootstrap"].stage = "selection-committed";
    f.state.active = structuredClone(selected);
    f.state.operations["next-update"].stage = "committed";
  };
  return { ...f, ready, allocation,
    get transfer() { return f.state.handoffs["original-bootstrap"]; },
    transferId, identity, parent,
    recipient, helper, invocation, placement, child,
    get pair() { return pair; },
    cancellation, reserve, useOriginalChannel,
    delegate, select, roleAcknowledgement };
}

it.each(["web", "lifecycle"])("delivers retained %s custody and joins the helper peer ACK before selection", async (role) => {
  const f = await retainedCustodyFixture(role);
  f.useOriginalChannel();
  const offer = await f.reserve();
  const roots = structuredClone(f.state.leases);
  f.delegate();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  const accepted = await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  await f.recipient.assertCustodyAccepted(accepted);
  expect(fake.net.servers).toHaveLength(1);
  expect(f.helper.send.mock.calls[0][1]).toBe(f.pair.second);
  expect(f.transfer.stage).toBe("helper-custody");
  expect(f.state.active).toEqual(f.transfer.previous);
  expect(f.state.operations["next-update"].stage).toBe("ready");
  expect(f.transfer.roleCustody[f.allocation.allocationId]).toEqual(offer);
  expect(f.allocation.custody).toBeUndefined();
  expect(f.state.leases).toEqual(roots);
  await expect(f.recipient.observeForOwnership(f.ready.launchRef)).rejects.toThrow(/selection|ownership/i);
  await expect(f.recipient.admit(f.ready.launchRef)).rejects.toThrow(/selection|ownership|original role allocation is unavailable/i);
  f.select();
  await f.recipient.assertCustodyAccepted(accepted);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("committed");
  expect(f.pair.first.destroyed).toBe(false);
  expect(f.pair.second.destroyed).toBe(false);
});

it.each([
  ["selection phase", (f) => f.select()],
  ["pending operation", (f) => { f.state.operations["next-update"].stage = "committed"; }],
  ["previous active generation", (f) => { f.state.active.generation++; }],
  ["helper epoch", (f) => { f.transfer.mutator.epoch++; }],
])("retains the allocated pair when the preselection %s changes during allocation", async (_name, change) => {
  const f = await retainedCustodyFixture();
  f.useOriginalChannel();
  await f.reserve();
  f.delegate();
  const roots = structuredClone(f.state.leases);
  const allocate = fake.allocateChannel.getMockImplementation();
  fake.allocateChannel.mockImplementationOnce(async (options) => {
    const pair = await allocate(options);
    change(f);
    return pair;
  });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toThrow();
  expect(fake.allocateChannel).toHaveBeenCalledTimes(1);
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.state.leases).toEqual(roots);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
});

it("refuses selection that starts while a preselection role handle is in delivery", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.delegate();
  const send = f.child.send.getMockImplementation();
  f.child.send.mockImplementationOnce((...args) => {
    send(...args);
    f.select();
  });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toThrow();
  expect(f.child.send).toHaveBeenCalledTimes(1);
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(f.state.leases[`role:${f.allocation.allocationId}`].hostInstanceId).toBe("original-host");
});

it("refuses a phase change during the helper recipient identity check", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.delegate();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  const identity = fake.pidIdentity.getMockImplementation();
  fake.pidIdentity.mockImplementationOnce(async (pid) => {
    f.select();
    return identity(pid);
  });
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId)).rejects.toThrow();
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(f.allocation.custody).toBeUndefined();
  expect(f.pair.close).not.toHaveBeenCalled();
});

it("reserves the complete original retained-role offer before allocating any channel", async () => {
  const f = await retainedCustodyFixture();
  const offer = await f.reserve();
  expect(offer).toMatchObject({
    transferId: f.transferId,
    stage: "offered",
    root: f.journal.root,
    operationId: "next-update",
    attempt: "next-attempt",
    fromHostInstanceId: "original-host",
    toHostInstanceId: f.identity.hostInstanceId,
    source: f.transfer.mutator.identity,
    target: f.identity,
    mutator: f.transfer.mutator,
    helper: f.transfer.helper,
    reference: f.ready.launchRef,
    selected: f.transfer.selected.runtimes.web,
    allocation: f.allocation,
    lease: f.state.leases[`role:${f.allocation.allocationId}`],
  });
  expect(f.transfer.roleCustody[f.allocation.allocationId]).toEqual(offer);
  expect(fake.allocateChannel).not.toHaveBeenCalled();
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  await expect(f.reserve()).rejects.toThrow(/already|replay/i);
});

it.each([undefined, false, 0])(
  "retains original role error %s before reservation without offering, delivering or committing custody",
  async (reason) => {
    const f = await retainedCustodyFixture();
    f.useOriginalChannel();
    const roots = structuredClone(f.state.leases);
    f.child.emit("error", reason);
    const continuation = (async () => {
      await f.reserve();
      f.select();
      await f.launches.offerCustody(f.ready.launchRef, f.transferId);
      await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
      const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
      f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
    })();
    await expect(continuation).rejects.toBe(reason);
    expect(f.transfer.roleCustody).toEqual({});
    expect(fake.allocateChannel).not.toHaveBeenCalled();
    expect(f.child.send).not.toHaveBeenCalled();
    expect(f.helper.send).not.toHaveBeenCalled();
    expect(f.state.leases).toEqual(roots);
    await expect(f.reserve()).rejects.toThrow(/already|replay/i);
  },
);

it.each([undefined, false, 0])("keeps the first original role failure %s after another error before reservation", async (reason) => {
  const f = await retainedCustodyFixture();
  f.child.emit("error", reason);
  f.child.emit("error", new Error("later original role failure"));
  await expect(f.reserve()).rejects.toBe(reason);
  expect(f.transfer.roleCustody).toEqual({});
  expect(fake.allocateChannel).not.toHaveBeenCalled();
});

it("reserves an original retained lifecycle without opening reserved writer admission", async () => {
  const f = await retainedCustodyFixture("lifecycle");
  const offer = await f.reserve();
  expect(offer.allocation.role).toBe("lifecycle");
  await expect(f.launches.observe(f.ready.launchRef)).rejects.toThrow(/selection commit/i);
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(f.state.leases[`role:${f.allocation.allocationId}`].hostInstanceId).toBe("original-host");
});

it("delivers original counterparts and commits custody only after genuine peer acknowledgements", async () => {
  const f = await retainedCustodyFixture();
  const offer = await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  expect(fake.allocateChannel).toHaveBeenCalledWith({
    nonce: offer.nonce, signal: f.cancellation.signal, timeoutMs: 1000,
  });
  expect(f.helper.send.mock.calls[0].slice(0, 3)).toEqual([
    { type: "cloudx-role-custody-receive", transferId: f.transferId,
      allocationId: f.allocation.allocationId, offer },
    f.pair.second,
    { keepOpen: true },
  ]);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(f.allocation.custody).toBeUndefined();
  const accepted = await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  await expect(
    f.recipient.assertCustodyAccepted({ ...accepted }),
  ).rejects.toThrow(/original received-channel/i);
  await f.recipient.assertCustodyAccepted(accepted);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  expect(() =>
    f.recipient.commitCustody(f.state, f.ready.launchRef, { ...observed }),
  ).toThrow(/exact original live observation/i);
  f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
  expect(f.state.operations.update.roleLaunches.web.custody).toEqual({
    transferId: f.transferId,
    hostInstanceId: f.identity.hostInstanceId,
  });
  expect((await f.recipient.observe(f.ready.launchRef)).hostInstanceId).toBe(
    f.identity.hostInstanceId,
  );
  f.state.handoffs["original-bootstrap"].stage = "successor-custody";
  expect((await f.recipient.observe(f.ready.launchRef)).hostInstanceId).toBe(
    f.identity.hostInstanceId,
  );
  await expect(
    f.recipient.acceptCustody(f.ready.launchRef, f.transferId),
  ).rejects.toThrow(/durable bootstrap offer/i);
  await expect(f.launches.observe(f.ready.launchRef)).rejects.toThrow(
    /original role allocation is unavailable/i,
  );
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("joins the production allocator, original role delivery and peer custody under inert public-net actors", async () => {
  const f = await retainedCustodyFixture();
  f.useOriginalChannel();
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  expect(fake.net.servers).toHaveLength(1);
  expect(fake.net.servers[0].listening).toBe(false);
  expect(fake.net.servers[0].closed).toBeUndefined();
  const accepted = await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  await f.recipient.assertCustodyAccepted(accepted);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("committed");
  expect(f.pair.first.destroyed).toBe(false);
  expect(f.pair.second.destroyed).toBe(false);
  await f.pair.close();
  await f.pair.listenerClosed;
  expect(fake.net.servers[0].closed).toBe(true);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("materializes passive indexed rows inside readExisting without initializing a registry", async () => {
  const f = await retainedCustodyFixture();
  f.journal.read = () => { throw new Error("Passive custody must not initialize the registry."); };
  f.journal.readExisting = (read) => {
    const snapshot = structuredClone(f.state);
    let open = true;
    for (const collection of ["operations", "handoffs", "leases"]) {
      snapshot[collection] = new Proxy(snapshot[collection], {
        get(target, key) {
          if (!open) throw new Error("Indexed view escaped its read transaction.");
          return target[key];
        },
      });
    }
    try { return read(snapshot); } finally { open = false; }
  };
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  const accepted = await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  await f.recipient.assertCustodyAccepted(accepted);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it.each([
  ["stage", (f) => { f.transfer.stage = "helper-custody"; }],
  ["unplaced helper", (f) => { f.transfer.helper.stage = "dispatching"; }],
  ["source", (f) => { f.transfer.mutator.identity.hostInstanceId = "foreign"; }],
  ["source PID", (f) => { f.transfer.mutator.identity.pid++; }],
  ["target", (f) => { f.transfer.helper.identity.pid++; }],
  ["attempt", (f) => { f.transfer.attempt = "foreign"; }],
  ["selection", (f) => { f.transfer.selected.runtimes.web.generation++; }],
  ["lease", (f) => { f.state.leases[`role:${f.allocation.allocationId}`].components = []; }],
  ["root", (f) => { f.journal.root = "/foreign"; }],
])("refuses a changed %s before reserving role custody or creating a channel", async (_name, change) => {
  const f = await retainedCustodyFixture();
  change(f);
  await expect(f.reserve()).rejects.toThrow(/original|custody|bootstrap|retained/i);
  expect(f.transfer.roleCustody).toEqual({});
  expect(fake.allocateChannel).not.toHaveBeenCalled();
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("refuses reconstructed managers and invocation labels before durable role offers", async () => {
  const f = await retainedCustodyFixture();
  await expect(f.launches.reserveCustody(f.ready.launchRef, {
    transferId: f.transferId, placement: { assertBootstrapInvocation() {} },
    invocation: f.invocation, signal: f.cancellation.signal,
  })).rejects.toThrow(/original manager/i);
  expect(f.transfer.roleCustody).toEqual({});
  fake.assertBootstrapInvocation.mockResolvedValueOnce(true);
  await expect(f.reserve()).rejects.toThrow(/currentness|authorization/i);
  expect(f.transfer.roleCustody).toEqual({});
  expect(fake.allocateChannel).not.toHaveBeenCalled();
});

it("rejects candidate authority and a reconstructed invocation before retained-role custody", async () => {
  const f = await retainedCustodyFixture();
  await expect(f.launches.reserveCustody(f.ready.launchRef, {
    transferId: f.transferId, placement: new SystemdCandidateManager(),
    invocation: f.invocation, signal: f.cancellation.signal,
  })).rejects.toThrow(/original manager/i);
  expect(fake.assertBootstrapInvocation).not.toHaveBeenCalled();
  await expect(f.launches.reserveCustody(f.ready.launchRef, {
    transferId: f.transferId, placement: f.placement,
    invocation: { ...f.invocation }, signal: f.cancellation.signal,
  })).rejects.toThrow(/original manager-launched/i);
  expect(f.transfer.roleCustody).toEqual({});
  expect(fake.allocateChannel).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.child.send).not.toHaveBeenCalled();
});

it("detects reservation drift across the original manager wait before persisting an offer", async () => {
  const f = await retainedCustodyFixture();
  fake.assertBootstrapInvocation.mockImplementationOnce(async () => {
    f.transfer.selected.runtimes.web.componentDigest = hash("f");
  });
  await expect(f.reserve()).rejects.toThrow(/changed|retained/i);
  expect(f.transfer.roleCustody).toEqual({});
  expect(fake.allocateChannel).not.toHaveBeenCalled();
});

it("refuses original custody delivery before selection and refuses external socket authority", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId, f.pair.first))
    .rejects.toThrow(/two|socket|arguments/i);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId))
    .rejects.toThrow(/selection|custody/i);
  expect(fake.allocateChannel).not.toHaveBeenCalled();
  expect(f.child.send).not.toHaveBeenCalled();
});

it.each([
  ["epoch", (f) => { f.transfer.mutator.epoch++; }],
  ["mutator", (f) => { f.transfer.mutator.identity.pid++; }],
  ["helper", (f) => { f.transfer.helper.manager.invocationId = "b".repeat(32); }],
  ["role", (f) => { f.state.operations.update.roleLaunches.web.endpoint = "/foreign.sock"; }],
  ["selected role", (f) => { f.state.active.runtimes.web.launchRef.allocationId = "foreign"; }],
  ["reserved selection", (f) => { f.transfer.selected.runtimes.web.generation++; }],
  ["offer", (f) => { f.transfer.roleCustody[f.allocation.allocationId].nonce = "foreign"; }],
  ["lease", (f) => { f.state.leases[`role:${f.allocation.allocationId}`].hostInstanceId = "foreign"; }],
  ["child", (f) => { f.invocation.child = Object.assign(new EventEmitter(), { connected: true }); }],
])("retains roots and sends no handle after a reserved %s changes", async (_name, change) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  change(f);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toThrow();
  expect(fake.allocateChannel).not.toHaveBeenCalled();
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

async function untilStarted(condition) {
  for (let turns = 0; turns < 1000 && !condition(); turns++) await Promise.resolve();
  expect(condition()).toBe(true);
}

it("joins a delayed role send callback after the role ACK before delivering the counterpart", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  let complete;
  f.child.send.mockImplementation((message, _handle, _options, done) => {
    complete = done;
    f.child.emit("message", f.roleAcknowledgement(message));
  });
  let returned = false;
  const delivery = f.launches.offerCustody(f.ready.launchRef, f.transferId)
    .then(() => { returned = true; });
  await untilStarted(() => typeof complete === "function");
  expect(returned).toBe(false);
  expect(f.helper.send).not.toHaveBeenCalled();
  complete();
  await delivery;
  expect(f.helper.send).toHaveBeenCalledTimes(1);
  expect(f.pair.close).not.toHaveBeenCalled();
});

it("snapshots the delivery reference before awaits and never exposes its private offer", async () => {
  const f = await retainedCustodyFixture();
  const returnedOffer = await f.reserve();
  returnedOffer.target.pid++;
  f.select();
  const ref = { ...f.ready.launchRef };
  fake.assertBootstrapInvocation.mockImplementationOnce(async () => {
    ref.allocationId = "foreign";
  });
  await f.launches.offerCustody(ref, f.transferId);
  expect(f.helper.send.mock.calls[0][0].allocationId).toBe(f.allocation.allocationId);
  expect(f.helper.send.mock.calls[0][0].offer.target.pid).toBe(f.identity.pid);
  expect(f.pair.close).not.toHaveBeenCalled();
});

it.each([false, 0, undefined])("keeps primitive failure %s sticky after a possible role handle send", async (reason) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  f.child.send.mockImplementation(() => { throw reason; });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(reason);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(reason);
  expect(f.child.send).toHaveBeenCalledTimes(1);
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it.each([false, 0])("does not mask send callback failure %s with an earlier role ACK", async (reason) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  f.child.send.mockImplementation((message, _handle, _options, done) => {
    f.child.emit("message", f.roleAcknowledgement(message));
    done(reason);
  });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(reason);
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.pair.close).not.toHaveBeenCalled();
});

it("retains both endpoints after a half-received helper delivery and refuses replay", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  const failure = new Error("Helper counterpart send is unknown.");
  f.helper.send.mockImplementation((message, handle, _options, done) => {
    f.parent.emit("message", message, handle);
    done(failure);
  });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(failure);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(failure);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(f.helper.send).toHaveBeenCalledTimes(1);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("closes an owned pair only when currentness fails before any possible delivery", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  const failure = new Error("Original pair changed before dispatch.");
  f.pair.assertCurrent.mockImplementation(() => { throw failure; });
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(failure);
  expect(f.pair.close).toHaveBeenCalledTimes(1);
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("preserves primary and independent owned-pair cleanup errors in encounter order", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  f.pair.assertCurrent.mockImplementation(() => { throw false; });
  f.pair.close.mockRejectedValue(0);
  const failure = await f.launches.offerCustody(f.ready.launchRef, f.transferId).catch((reason) => reason);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors).toEqual([false, 0]);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(failure);
  expect(f.child.send).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
});

it("retains possible delivery on cancellation and joins no invented settlement", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  let began = false;
  f.child.send.mockImplementation(() => { began = true; });
  const delivery = f.launches.offerCustody(f.ready.launchRef, f.transferId);
  const observed = delivery.catch((reason) => reason);
  await untilStarted(() => began);
  f.cancellation.abort(0);
  expect(await observed).toBe(0);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(f.helper.send).not.toHaveBeenCalled();
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
});

it("requires original counterpart delivery and refuses edited full recipient offers", async () => {
  const f = await retainedCustodyFixture();
  const offer = await f.reserve();
  f.select();
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId))
    .rejects.toThrow(/original parent sendHandle/i);
  f.parent.emit("message", { type: "cloudx-role-custody-receive",
    transferId: f.transferId, allocationId: f.allocation.allocationId,
    offer: { ...offer, root: "/foreign" } }, f.pair.second);
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId))
    .rejects.toThrow(/offer|delivery/i);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it.each(["execution", "receipt"])("refuses current allocation %s drift during recipient identity checks", async (changed) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  if (changed === "execution") {
    const identity = fake.pidIdentity.getMockImplementation();
    fake.pidIdentity.mockImplementationOnce(async (pid) => {
      f.state.operations.update.roleLaunches.web.execution.identity = "foreign:99";
      return identity(pid);
    });
  } else {
    const readlink = fs.readlink.getMockImplementation();
    fs.readlink.mockImplementationOnce(async (file) => {
      f.state.operations.update.roleLaunches.web.receipt.instanceId = "foreign";
      return readlink(file);
    });
  }
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId))
    .rejects.toThrow(/allocation|custody|changed/i);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it.each(["execution", "receipt", "stage", "placement"])("refuses current allocation %s drift at custody commit", async (changed) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  const current = f.state.operations.update.roleLaunches.web;
  if (changed === "execution") current.execution.pid++;
  else if (changed === "receipt") current.receipt.instanceId = "foreign";
  else if (changed === "placement") current.placement.invocationId = "b".repeat(32);
  else current.stage = "unknown";
  expect(() => f.recipient.commitCustody(f.state, f.ready.launchRef, observed))
    .toThrow(/allocation|custody|changed/i);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(f.state.leases[`role:${f.allocation.allocationId}`].hostInstanceId).toBe("original-host");
});

it.each([false, 0, undefined])("keeps parent error %s before delivery sticky for the eventual recipient", async (reason) => {
  const f = await retainedCustodyFixture();
  f.parent.emit("error", reason);
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId)).rejects.toBe(reason);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("does not recover original parent lineage when connected is restored after disconnect", async () => {
  const f = await retainedCustodyFixture();
  f.parent.connected = false;
  f.parent.emit("disconnect");
  f.parent.connected = true;
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await expect(f.recipient.acceptCustody(f.ready.launchRef, f.transferId))
    .rejects.toThrow(/parent disconnected/i);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
});

it("waits for a delayed helper counterpart send callback after genuine receiver possession", async () => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  let complete;
  f.helper.send.mockImplementation((message, handle, _options, done) => {
    f.parent.emit("message", message, handle);
    complete = done;
  });
  let returned = false;
  const delivery = f.launches.offerCustody(f.ready.launchRef, f.transferId)
    .then(() => { returned = true; });
  await untilStarted(() => typeof complete === "function");
  await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  expect(returned).toBe(false);
  expect(f.transfer.roleCustody[f.allocation.allocationId].stage).toBe("offered");
  complete();
  await delivery;
  expect(f.pair.close).not.toHaveBeenCalled();
});

it.each([false, 0, undefined])("retains late primitive source failure %s after both handle deliveries", async (reason) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  f.helper.emit("error", reason);
  await expect(f.launches.offerCustody(f.ready.launchRef, f.transferId)).rejects.toBe(reason);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(f.child.send).toHaveBeenCalledTimes(1);
  expect(f.helper.send).toHaveBeenCalledTimes(1);
});

it("observes durably committed custody after original parent retirement and refuses duplicate delivery", async () => {
  const f = await retainedCustodyFixture();
  const offer = await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
  f.parent.connected = false;
  f.parent.emit("disconnect");
  expect((await f.recipient.observe(f.ready.launchRef)).hostInstanceId).toBe(f.identity.hostInstanceId);
  const duplicate = new net.Socket();
  f.parent.emit("message", { type: "cloudx-role-custody-receive", transferId: f.transferId,
    allocationId: f.allocation.allocationId, offer }, duplicate);
  await expect(f.recipient.observe(f.ready.launchRef)).rejects.toThrow();
  expect(duplicate.destroyed).toBe(false);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it.each([
  ["offer stage", (f) => { f.transfer.roleCustody[f.allocation.allocationId].stage = "offered"; }],
  ["offer snapshot", (f) => { f.transfer.roleCustody[f.allocation.allocationId].helper.manager.unit = "foreign.scope"; }],
  ["execution", (f) => { f.state.operations.update.roleLaunches.web.execution.executionId = "foreign"; }],
  ["receipt", (f) => { f.state.operations.update.roleLaunches.web.receipt.instanceId = "foreign"; }],
  ["allocation stage", (f) => { f.state.operations.update.roleLaunches.web.stage = "unknown"; }],
  ["placement", (subject) => { subject.state.operations.update.roleLaunches.web.placement.invocationId = "b".repeat(32); }],
  ["custody", (f) => { f.state.operations.update.roleLaunches.web.custody.transferId = "foreign"; }],
  ["lease roots", (f) => { f.state.leases[`role:${f.allocation.allocationId}`].components = []; }],
  ["extra lease field", (f) => { f.state.leases[`role:${f.allocation.allocationId}`].authority = "foreign"; }],
])("permits only the exact committed transition and refuses changed %s", async (_name, change) => {
  const f = await retainedCustodyFixture();
  await f.reserve();
  f.select();
  await f.launches.offerCustody(f.ready.launchRef, f.transferId);
  await f.recipient.acceptCustody(f.ready.launchRef, f.transferId);
  const observed = await f.recipient.observeForOwnership(f.ready.launchRef);
  f.recipient.commitCustody(f.state, f.ready.launchRef, observed);
  const writes = fake.net.writes.length;
  change(f);
  await expect(f.recipient.observe(f.ready.launchRef)).rejects.toThrow();
  expect(fake.net.writes).toHaveLength(writes);
  expect(f.pair.close).not.toHaveBeenCalled();
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});
it("refuses replayed or edited original local ownership observations", async () => {
  const f = initialLifecycleFixture();
  const observed = await f.launches.launch("update", "lifecycle");
  f.launches.commitCustody(f.state, observed.launchRef, observed);
  observed.owner.execution.pidNamespace = "pid:[foreign]";
  expect(() =>
    f.launches.commitCustody(f.state, observed.launchRef, observed),
  ).toThrow(/exact original live observation/i);
});

it("allows the exact delegated helper to start passive writers without granting domain ownership", async () => {
  const f = initialLifecycleFixture();
  const anchor = f.state.handoffs["original-bootstrap"];
  anchor.ownerHostInstanceId = "prior-original-host";
  anchor.transferId = "transfer";
  anchor.mutator = {
    epoch: 1,
    transferId: "transfer",
    identity: { hostInstanceId: "original-host" },
  };
  const ready = await f.launches.launch("update", "lifecycle");
  expect(ready.admission).toBe("passive");
  await expect(f.launches.admit(ready.launchRef)).rejects.toThrow(
    /ownership commit/i,
  );
});

it("refuses environment keys outside the selected role's closed configuration", async () => {
  const f = initialLifecycleFixture();
  f.launches.configurations.lifecycle.env.CLOUDX_WEB_SOCKET =
    "/caller/authority.sock";
  await expect(f.launches.launch("update", "lifecycle")).rejects.toThrow(
    /configuration is invalid/i,
  );
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(f.state.leases).toEqual({});
});

it.each([
  ["missing placement", () => undefined],
  ["candidate manager", () => new SystemdCandidateManager()],
  ["placement lookalike", () => ({ placeRole() {}, assertRoleInvocation() {}, observeRoleScope() {} })],
])("rejects a %s as role placement authority", (_name, authority) => {
  expect(() => new OriginalRoleLaunches({ placement: authority() }))
    .toThrow(/concrete original placement authority/i);
});

it("waits for actual manager placement and stores its scope before sending startup input", async () => {
  const subject = fixture();
  const execute = subject.placementSource.io.exec;
  let releasePlacement;
  subject.placementSource.io.exec = async (file, args) => {
    const result = await execute(file, args);
    if (file === "/usr/bin/busctl")
      await new Promise((resolve) => { releasePlacement = resolve; });
    return result;
  };
  const launched = subject.launches.launch("update", "web");
  await untilStarted(() => typeof releasePlacement === "function");
  const allocation = subject.state.operations.update.roleLaunches.web;
  const roots = structuredClone(subject.state.leases);
  expect(allocation.stage).toBe("accepted");
  expect(allocation.placement).toBeUndefined();
  expect(fake.ready).toBeNull();
  releasePlacement();
  const observed = await launched;
  const stored = subject.state.operations.update.roleLaunches.web;
  expect(stored.placement).toEqual({
    unit: `cloudx-role-${allocation.allocationId}.scope`,
    invocationId: "a".repeat(32),
    controlGroup: subject.placementSource.groups.get(999),
    execution: {
      pid: observed.owner.pid, processIdentity: observed.owner.identity,
      pidNamespace: observed.owner.execution.pidNamespace,
      controlGroup: subject.placementSource.groups.get(999),
    },
  });
  expect(fake.ready.allocation.placement).toEqual(stored.placement);
  expect(subject.state.leases).toEqual(roots);
});

it.each(["parent scope", "nested parent scope", "different birth", "different namespace", "unknown dispatch"])(
  "refuses %s before sending any role startup input and keeps all roots",
  async (boundary) => {
    const subject = fixture();
    const source = subject.placementSource;
    const execute = source.io.exec;
    if (boundary === "different birth") source.starts.set(999, "11");
    if (boundary === "different namespace") source.namespaces.set(999, "pid:[305]");
    source.io.exec = async (file, args) => {
      if (file === "/usr/bin/busctl" && boundary === "parent scope") return 'o "/fixture/job/1"';
      const result = await execute(file, args);
      if (file === "/usr/bin/busctl") {
        if (boundary === "nested parent scope") {
          const unit = source.units.get(args[8]);
          unit.controlGroup = `${source.groups.get(process.pid)}/${args[8]}`;
          source.groups.set(999, unit.controlGroup);
        }
        if (boundary === "unknown dispatch") throw Error("Inert role placement outcome is unknown.");
      }
      return result;
    };
    try {
      await expect(subject.launches.launch("update", "web")).rejects.toThrow(/scope|execution|placement/i);
      expect(fake.ready).toBeNull();
      expect(fake.spawn).toHaveBeenCalledTimes(1);
      expect(subject.state.operations.update.roleLaunches.web.stage).toBe("unknown");
      const roots = structuredClone(subject.state.leases);
      expect(Object.keys(roots)).toHaveLength(1);
      await expect(subject.launches.launch("update", "web")).rejects.toThrow(/cannot be replayed/i);
      expect(subject.state.leases).toEqual(roots);
    } finally {
      fake.spawn.mock.results[0].value.emit("exit");
    }
  },
);

it("rechecks original placement after its durable dispatch checkpoint and before startup send", async () => {
  const subject = fixture();
  const transaction = subject.journal.withTransaction;
  subject.journal.withTransaction = async (change) => {
    const result = await transaction(change);
    const allocation = subject.state.operations.update.roleLaunches?.web;
    if (allocation?.stage === "dispatched")
      subject.placementSource.units.get(allocation.placement.unit).invocationId = "b".repeat(32);
    return result;
  };
  try {
    await expect(subject.launches.launch("update", "web")).rejects.toThrow(/scope|invocation|placement/i);
    expect(fake.ready).toBeNull();
    expect(subject.state.operations.update.roleLaunches.web.stage).toBe("unknown");
    expect(Object.keys(subject.state.leases)).toHaveLength(1);
  } finally {
    fake.spawn.mock.results[0].value.emit("exit");
  }
});

it.each(["before admission", "during admission checkpoint"])(
  "refuses role scope drift %s without sending writer admission",
  async (boundary) => {
    const subject = initialLifecycleFixture();
    const observed = await subject.launches.launch("update", "lifecycle");
    subject.state.handoffs["original-bootstrap"].stage = "ownership-committed";
    const allocation = subject.state.operations.update.roleLaunches.lifecycle;
    const roots = structuredClone(subject.state.leases);
    const send = vi.spyOn(fake.spawn.mock.results[0].value, "send");
    const drift = () => { subject.placementSource.units.get(allocation.placement.unit).invocationId = "b".repeat(32); };
    if (boundary === "before admission") drift();
    else {
      const transaction = subject.journal.withTransaction;
      subject.journal.withTransaction = async (change) => {
        const result = await transaction(change);
        if (subject.state.operations.update.roleLaunches.lifecycle.admission === "opening") drift();
        return result;
      };
    }
    await expect(subject.launches.admit(observed.launchRef)).rejects.toThrow(/scope|invocation|placement/i);
    expect(send).not.toHaveBeenCalled();
    expect(subject.state.leases).toEqual(roots);
  },
);

it("rejects edited local placement metadata without replacing its opaque invocation", async () => {
  const subject = fixture();
  const observed = await subject.launches.launch("update", "web");
  const allocation = subject.state.operations.update.roleLaunches.web;
  allocation.placement.invocationId = "b".repeat(32);
  subject.placementSource.units.get(allocation.placement.unit).invocationId = allocation.placement.invocationId;
  await expect(subject.launches.observe(observed.launchRef)).rejects.toThrow(/invocation|scope changed/i);
  expect(Object.keys(subject.state.leases)).toHaveLength(1);
});

it.each(["accepted receipt", "ownership observation", "committed observation"])(
  "requires current transferred placement before %s and keeps all custody guards",
  async (boundary) => {
    const subject = await retainedCustodyFixture();
    await subject.reserve();
    subject.select();
    await subject.launches.offerCustody(subject.ready.launchRef, subject.transferId);
    const accepted = await subject.recipient.acceptCustody(subject.ready.launchRef, subject.transferId);
    if (boundary === "committed observation") {
      const observed = await subject.recipient.observeForOwnership(subject.ready.launchRef);
      subject.recipient.commitCustody(subject.state, subject.ready.launchRef, observed);
    }
    const before = structuredClone(subject.state);
    const writes = fake.net.writes.length;
    subject.placementSource.units.get(subject.allocation.placement.unit).invocationId = "b".repeat(32);
    const result = boundary === "accepted receipt"
      ? subject.recipient.assertCustodyAccepted(accepted)
      : boundary === "ownership observation"
        ? subject.recipient.observeForOwnership(subject.ready.launchRef)
        : subject.recipient.observe(subject.ready.launchRef);
    await expect(result).rejects.toThrow(/role.*invocation|role.*placement/i);
    expect(fake.net.writes).toHaveLength(writes);
    expect(subject.state).toEqual(before);
    expect(subject.pair.first.destroyed).toBe(false);
    expect(subject.pair.second.destroyed).toBe(false);
  },
);
