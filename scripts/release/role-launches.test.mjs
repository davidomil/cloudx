import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  spawn: vi.fn(),
  pidIdentity: vi.fn(),
  ready: null,
  endpointInstance: null,
  endpointInode: 10,
}));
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
        "Num RefCount Protocol Flags Type St Inode Path\n0: 1 0 10000 0001 01 99 /owned/web.sock\n",
    ),
    readdir: vi.fn(async () => ["4"]),
    readlink: vi.fn(async () => "socket:[99]"),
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
                component: "web",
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
import { OriginalRoleLaunches } from "./role-launches.mjs";
import fs from "node:fs/promises";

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
      configurations: {
        web: {
          assets: { componentId: "web", path: "public" },
          endpoint: "/owned/web.sock",
          env: {
            CLOUDX_TRUSTED_ORIGINS: "http://localhost:3001",
            EXACT_ACCOUNT_FREE_CONFIG: "yes",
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
  fs.readlink.mockResolvedValue("socket:[99]");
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
      EXACT_ACCOUNT_FREE_CONFIG: "yes",
      CLOUDX_RELEASE_ROOT: "/owned/install",
      CLOUDX_RELEASE_GENERATION: "2",
      CLOUDX_RELEASE_MANIFEST_DIGEST: hash("d"),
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
    /bootstrap ownership transfer/i,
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
  fs.readlink.mockResolvedValue("socket:[100]");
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
