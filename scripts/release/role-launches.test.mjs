import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  spawn: vi.fn(),
  pidIdentity: vi.fn(),
  ready: null,
  endpointInstance: null,
  endpointInode: 10,
}));
vi.mock("node:net", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: {
      Socket: class extends EventEmitter {
        readable = true;
        writable = true;
        destroyed = false;
        connecting = false;
        pending = false;
        setEncoding() {}
        write(data, done) {
          queueMicrotask(() => {
            done();
            this.peer.emit("data", data);
          });
        }
      },
    },
  };
});
vi.mock("node:child_process", () => ({ spawn: fake.spawn }));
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
  };
  const journal = {
    root: "/owned/install",
    read: async () => structuredClone(state),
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
  const make = (hostInstanceId = "original-host") =>
    new OriginalRoleLaunches({
      journal,
      store,
      hostInstanceId,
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
  return { state, journal, store, launches, make };
}
beforeEach(() => {
  fake.spawn.mockReset();
  fake.pidIdentity.mockReset();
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
it("refuses a saved retained-role label without original parent handle delivery", async () => {
  const f = fixture();
  const ready = await f.launches.launch("update", "web");
  const allocation = f.state.operations.update.roleLaunches.web;
  f.state.handoffs = {
    "original-bootstrap": {
      schema: 1,
      kind: "original-bootstrap",
      stage: "selection-committed",
      transferId: "transfer",
      operationId: "update",
      attempt: "original-attempt",
      roleCustody: {
        [allocation.allocationId]: {
          stage: "offered",
          transferId: "transfer",
          allocationDigest: allocation.allocationDigest,
          nonce: "33333333-3333-3333-3333-333333333333",
          fromHostInstanceId: "original-host",
          toHostInstanceId: "next-host",
        },
      },
    },
  };
  await expect(
    f.make("next-host").acceptCustody(ready.launchRef, "transfer"),
  ).rejects.toThrow(/original parent sendHandle/i);
  expect(Object.keys(f.state.leases)).toHaveLength(1);
});

it("commits retained role custody only after original handle delivery and fresh producer acknowledgements", async () => {
  const f = fixture();
  const ready = await f.launches.launch("update", "web");
  const allocation = f.state.operations.update.roleLaunches.web;
  const transferId = "transfer",
    nonce = "33333333-3333-4333-8333-333333333333";
  f.state.handoffs = {
    "original-bootstrap": {
      schema: 1,
      kind: "original-bootstrap",
      stage: "selection-committed",
      transferId,
      operationId: "update",
      attempt: "original-attempt",
      roleCustody: {
        [allocation.allocationId]: {
          transferId,
          stage: "offered",
          nonce,
          allocationDigest: allocation.allocationDigest,
          fromHostInstanceId: "original-host",
          toHostInstanceId: "next-host",
        },
      },
    },
  };
  const roleSocket = new net.Socket(),
    hostSocket = new net.Socket();
  roleSocket.peer = hostSocket;
  hostSocket.peer = roleSocket;
  const child = fake.spawn.mock.results[0].value;
  child.send = (message, handle, options, done) => {
    expect(message.type).toBe("cloudx-role-custody-offer");
    expect(handle).toBe(roleSocket);
    expect(options).toEqual({ keepOpen: true });
    const producer = new RoleCustodyChannel(handle);
    producer.listen((request) => ({
      type: "cloudx-role-custody-receipt",
      challenge: request.challenge,
      transferId,
      nonce,
      allocationDigest: allocation.allocationDigest,
      executionId: allocation.execution.executionId,
      identity: {
        component: "web",
        generation: "2",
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
      child.emit("message", {
        type: "cloudx-role-custody-offered",
        transferId,
        nonce,
        allocationDigest: allocation.allocationDigest,
      }),
    );
  };
  const parent = Object.assign(new EventEmitter(), { connected: true });
  const recipient = new OriginalRoleLaunches({
    journal: f.journal,
    store: f.store,
    hostInstanceId: "next-host",
    configurations: f.launches.configurations,
    parent,
  });
  parent.emit(
    "message",
    {
      type: "cloudx-role-custody-receive",
      transferId,
      allocationId: allocation.allocationId,
    },
    hostSocket,
  );
  await f.launches.offerCustody(ready.launchRef, transferId, roleSocket);
  const accepted = await recipient.acceptCustody(ready.launchRef, transferId);
  await expect(
    recipient.assertCustodyAccepted({ ...accepted }),
  ).rejects.toThrow(/original received-channel/i);
  await recipient.assertCustodyAccepted(accepted);
  const observed = await recipient.observeForOwnership(ready.launchRef);
  expect(() =>
    recipient.commitCustody(f.state, ready.launchRef, { ...observed }),
  ).toThrow(/exact original live observation/i);
  recipient.commitCustody(f.state, ready.launchRef, observed);
  expect(f.state.operations.update.roleLaunches.web.custody).toEqual({
    transferId,
    hostInstanceId: "next-host",
  });
  expect((await recipient.observe(ready.launchRef)).hostInstanceId).toBe(
    "next-host",
  );
  f.state.handoffs["original-bootstrap"].stage = "successor-custody";
  expect((await recipient.observe(ready.launchRef)).hostInstanceId).toBe(
    "next-host",
  );
  await expect(
    recipient.acceptCustody(ready.launchRef, transferId),
  ).rejects.toThrow(/durable bootstrap offer/i);
  await expect(f.launches.observe(ready.launchRef)).rejects.toThrow(
    /original role allocation is unavailable/i,
  );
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
