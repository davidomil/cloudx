import net from "node:net";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({ readRoleJson: vi.fn() }));
vi.mock("./role-launches.mjs", async (original) => ({
  ...(await original()),
  readRoleJson: fake.readRoleJson,
}));
vi.mock("./process-identity.mjs", async (original) => ({
  ...(await original()),
  processIdentity: vi.fn(async () => "11111111-1111-1111-1111-111111111111:10"),
}));
import { createReleaseHost, ReleaseHost } from "./host.mjs";
import { InstallationOwner } from "./release-owner.mjs";
it("the real factory supplies its existing InstallationOwner observer from the original host", async () => {
  const options = {
    root: "/owned/install",
    socketPath: "/owned/host.sock",
    approvalDirectory: "/owned/approved",
    trustedKeys: {
      fixture: `-----BEGIN PUBLIC KEY-----\n${Buffer.from("302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex").toString("base64")}\n-----END PUBLIC KEY-----\n`,
    },
    executionProfile: {
      id: "source-profile",
      rootfsComponentId: "rootfs",
      rootfsDigest: `sha256:${"a".repeat(64)}`,
      pythonPath: "/usr/bin/python3",
      runnerPath: "/runner.py",
      ioDevices: [{ id: "8:1", path: "/dev/source-fixture" }],
      memoryBytes: 64 * 1024 * 1024,
      maxProcesses: 8,
      cpuQuotaPercent: 10,
      cpuTimeMs: 1000,
      wallTimeMs: 1000,
      stopTimeoutMs: 100,
      fixtureBytes: 4096,
      fixtureInodes: 8,
      maxOutputBytes: 4096,
      ioReadBytes: 1024,
      ioWriteBytes: 1024,
      ioBytesPerSecond: 1024,
      ioOperationsPerSecond: 8,
      pollIntervalMs: 10,
    },
    roleConfigurations: { lifecycle: { endpoint: "/owned/lifecycle.sock", env: {} } },
  };
  const host = createReleaseHost(options);
  expect(host.launches.configurations.lifecycle.env.CLOUDX_RELEASE_CONTROL_SOCKET).toBe(options.socketPath);
  expect(options.roleConfigurations.lifecycle.env).toEqual({});
  expect(() => createReleaseHost({ ...options, roleConfigurations: { lifecycle: {
    endpoint: "/owned/lifecycle.sock", env: { CLOUDX_RELEASE_CONTROL_SOCKET: "/foreign/host.sock" },
  } } })).toThrow(/this installation host's control socket/);
  const observe = vi
    .spyOn(host, "observeRuntimeSelection")
    .mockRejectedValue(new Error("original boundary reached"));
  await expect(host.owner.observeCandidate({ generation: 1 })).rejects.toThrow(
    "original boundary reached",
  );
  expect(observe).toHaveBeenCalledWith({ generation: 1 });
});
it("requires actual original launch references and configured public ingress instead of ready flags", async () => {
  const host = new ReleaseHost({
    root: "/owned/install",
    socketPath: "/owned/host.sock",
    journal: {},
    owner: {},
    catalog: {},
  });
  await expect(
    host.observeRuntimeSelection({
      runtimeReady: true,
      attachmentsReady: true,
    }),
  ).rejects.toThrow(/original host role\/ingress/);
});
it("never launches web work before the original retained writer/bootstrap owner is proven", async () => {
  const launch = vi.fn();
  const active = {
    operationId: "update",
    generation: 2,
    runtimes: { web: {}, lifecycle: {} },
  };
  const host = new ReleaseHost({
    root: "/owned/install",
    socketPath: "/owned/host.sock",
    journal: { read: async () => ({ active }) },
    owner: {},
    catalog: {},
    launches: { launch, observe: vi.fn() },
    ingress: {},
  });
  await expect(host.activate("update")).rejects.toThrow(
    /bootstrap ownership transfer/,
  );
  expect(launch).not.toHaveBeenCalled();
});
it("the transaction owner rejects endpoint/PID/ready flags without an original launch reference and retains roots", async () => {
  const selected = {
    generation: 2,
    manifestDigest: `sha256:${"a".repeat(64)}`,
    componentDigest: `sha256:${"b".repeat(64)}`,
  };
  const active = {
    operationId: "update",
    generation: 2,
    manifestDigest: selected.manifestDigest,
    components: [selected.componentDigest],
    runtimes: { web: selected },
  };
  const operation = {
    id: "update",
    stage: "committed",
    manifestDigest: selected.manifestDigest,
    manifest: {
      components: [
        { id: "web", digest: selected.componentDigest, dependencies: [] },
      ],
      entrypoints: { web: { componentId: "web", path: "main.js" } },
    },
  };
  const state = {
    active,
    operations: { update: operation },
    leases: { "previous:update": { components: ["old-root"] } },
  };
  const journal = {
    read: async () => structuredClone(state),
    withTransaction: async (change) => change(state),
  };
  const owner = new InstallationOwner({
    journal,
    store: {},
    observeCandidate: async () => ({
      generation: 2,
      manifestDigest: selected.manifestDigest,
      writerGeneration: 2,
      runtimeReady: true,
      attachmentsReady: true,
      runtimes: {
        web: {
          ...selected,
          owner: {
            pid: 999,
            identity: "11111111-1111-1111-1111-111111111111:10",
          },
        },
      },
    }),
  });
  await expect(owner.observe({ operationId: "update" })).rejects.toThrow(
    /actual web owner observation/i,
  );
  expect(state.operations.update.stage).toBe("committed");
  expect(state.leases["previous:update"].components).toEqual(["old-root"]);
});

function retainedWork() {
  const hostInstanceId = "original-host";
  const active = {
    generation: 2,
    operationId: "update",
    manifestDigest: `sha256:${"a".repeat(64)}`,
    runtimes: Object.fromEntries(
      ["web", "lifecycle", "broker", "host"].map((role) => [
        role,
        {
          generation: 2,
          launchRef: {
            role,
            operationId: "update",
            allocationId: `original-${role}`,
          },
        },
      ]),
    ),
  };
  const roles = Object.fromEntries(
    Object.keys(active.runtimes).map((role) => [
      role,
      {
        hostInstanceId,
        instanceId: `original-${role}`,
        generation: 2,
        admission: "active",
        endpointIdentity: { inode: 1 },
        endpoint: `/original/${role}.sock`,
        owner: {
          pid: 1234,
          identity: "11111111-1111-1111-1111-111111111111:12",
        },
      },
    ]),
  );
  const terminal = {
    brokerInstanceId: roles.broker.instanceId,
    sessionId: "tab-original",
    allocationId: "allocation-original",
    attachmentId: "broker-attachment-original",
    revision: 1,
    clientId: "client-original",
    requestId: "request-original",
    nonce: "nonce-original",
    execution: {
      executionId: "execution-original",
      directory: "/source/execution-original",
      bootId: "11111111-1111-1111-1111-111111111111",
      pidNamespace: "pid:[321]",
      owner: {
        workerId: "worker-original",
        attemptId: "attempt-original",
        tabId: "tab-original",
      },
    },
  };
  const observation = {
    runtime: {
      instanceId: roles.lifecycle.instanceId,
      pid: 1234,
      bootId: "11111111-1111-1111-1111-111111111111",
      processStarted: "12",
    },
    sessions: {
      instanceId: "session-store-original",
      revision: 1,
      lifecycle: {
        domainId: "sessions",
        ownerInstanceId: roles.lifecycle.instanceId,
        generation: "2",
      },
      sessions: [
        { tabId: "tab-original", sessionId: "session-original", terminal },
      ],
      attachments: [
        {
          attachmentId: "browser-original",
          tabId: "tab-original",
          sessionId: "session-original",
          terminal,
        },
      ],
    },
    broker: {
      brokerInstanceId: roles.broker.instanceId,
      revision: 1,
      stopping: false,
      allocations: [
        {
          sessionId: terminal.sessionId,
          allocationId: terminal.allocationId,
          revision: 1,
          state: "open",
          execution: terminal.execution,
          attachments: [{ ...terminal, acknowledged: true }],
        },
      ],
    },
  };
  fake.readRoleJson.mockReset();
  fake.readRoleJson.mockImplementation(async () =>
    structuredClone(observation),
  );
  const launches = {
    observe: vi.fn(async (ref) => structuredClone(roles[ref.role])),
  };
  const host = new ReleaseHost({
    root: "/source/installation",
    socketPath: "/source/installation/host.sock",
    hostInstanceId,
    journal: { read: async () => ({ active: structuredClone(active) }) },
    owner: {},
    catalog: {},
    launches,
    ingress: { observe: vi.fn(async () => ({ selected: "original" })) },
  });
  host.installationHost = { observe: vi.fn(async () => structuredClone(roles.host)) };
  return { host, active, roles, observation, launches };
}
it("the real host joins nonempty original broker, durable client, session and browser attachment producers", async () => {
  const f = retainedWork();
  const observed = await f.host.observeRuntimeSelection(f.active);
  expect(observed.attachmentsReady).toBe(true);
  expect(observed.attachments.sessions.sessions).toHaveLength(1);
  expect(f.launches.observe).toHaveBeenCalledTimes(6);
  expect(f.host.installationHost.observe).toHaveBeenCalledTimes(2);
  expect(f.launches.observe.mock.calls.every(([reference]) => reference.role !== "host")).toBe(true);
  expect(fake.readRoleJson).toHaveBeenCalledTimes(2);
});
it.each([
  "missing",
  "foreign",
  "duplicate",
  "unacknowledged",
  "unjoined",
  "passive",
])(
  "the real host refuses %s retained custody without treating ready labels as ownership",
  async (problem) => {
    const f = retainedWork();
    const allocation = f.observation.broker.allocations[0];
    if (problem === "missing")
      f.observation.sessions.sessions[0].terminal = null;
    if (problem === "foreign")
      allocation.attachments[0].clientId = "foreign-client";
    if (problem === "duplicate")
      allocation.attachments.push(structuredClone(allocation.attachments[0]));
    if (problem === "unacknowledged")
      allocation.attachments[0].acknowledged = false;
    if (problem === "unjoined") f.observation.sessions.sessions = [];
    if (problem === "passive") f.roles.lifecycle.admission = "passive";
    await expect(f.host.observeRuntimeSelection(f.active)).rejects.toThrow();
  },
);
it("the real host rechecks original attachments after all asynchronous owner observations", async () => {
  const f = retainedWork();
  fake.readRoleJson
    .mockImplementationOnce(async () => structuredClone(f.observation))
    .mockImplementationOnce(async () => ({
      ...structuredClone(f.observation),
      revision: "foreign",
    }));
  await expect(f.host.observeRuntimeSelection(f.active)).rejects.toThrow(
    /attachments changed/,
  );
});

it("checks the original existing control endpoint before unlinking any socket", async () => {
  const socket = new EventEmitter();
  socket.destroy = vi.fn();
  const connect = vi.spyOn(net, "createConnection").mockImplementation(() => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const info = {
    dev: 12,
    ino: 34,
    uid: process.getuid(),
    isSocket: () => true,
  };
  vi.spyOn(fs, "lstat").mockResolvedValue(info);
  vi.spyOn(fs, "open").mockResolvedValue({
    stat: async () => ({ size: 100 }),
    readFile: async () =>
      JSON.stringify({
        schema: 1,
        path: "/source/host.sock",
        device: info.dev,
        inode: info.ino,
        uid: info.uid,
      }),
    close: async () => {},
  });
  const unlink = vi.spyOn(fs, "unlink").mockResolvedValue();
  try {
    const host = new ReleaseHost({
      root: "/source/install",
      socketPath: "/source/host.sock",
      owner: {},
      journal: {},
      catalog: {},
    });
    await expect(host.reconcileEndpoint()).rejects.toThrow(
      /previous control endpoint is still active/,
    );
    expect(connect).toHaveBeenCalledWith("/source/host.sock");
    expect(unlink).not.toHaveBeenCalled();
    expect(socket.destroy).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});
