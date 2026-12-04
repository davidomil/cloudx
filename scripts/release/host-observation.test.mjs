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
  const host = createReleaseHost({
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
  });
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
