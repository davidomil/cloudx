import { expect, it } from "vitest";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";

const placementMethods = [
  "captureOriginalScope",
  "assertOriginalScope",
  "containInstaller",
  "assertInstallerInvocation",
  "launchBootstrap",
  "assertBootstrapInvocation",
  "placeRole",
  "assertRoleInvocation",
  "observeRoleScope",
];

it("refuses invalid installer identities and caller-supplied process arguments before manager IO", async () => {
  const { SystemdOriginalPlacement } = await import("./systemd-original-placement.mjs");
  let calls = 0;
  const unexpected = () => { calls++; throw new Error("No manager IO is admitted for invalid installer inputs."); };
  const placement = new SystemdOriginalPlacement({ io: {
    exec: unexpected, readFile: unexpected, readlink: unexpected, uid: unexpected,
  } });
  for (const invalid of [undefined, null, "installer", { allocationId: randomUUID(), pid: process.pid }])
    await expect(placement.containInstaller(invalid)).rejects.toThrow(/exact allocation identity/);
  await expect(placement.containInstaller(randomUUID(), process.pid)).rejects.toThrow(/exact allocation identity/);
  await expect(placement.assertInstallerInvocation({ allocationId: randomUUID() })).rejects.toThrow(/exact original installer/);
  expect(calls).toBe(0);
});

it("keeps original process placement authority out of the candidate manager", () => {
  const candidate = new SystemdCandidateManager();
  for (const method of placementMethods)
    expect(candidate[method]).toBeUndefined();
});

it("gives original placement its own concrete owner without candidate execution", async () => {
  const { SystemdOriginalPlacement } =
    await import("./systemd-original-placement.mjs");
  const placement = new SystemdOriginalPlacement();
  expect(
    Object.getOwnPropertyNames(SystemdOriginalPlacement.prototype).sort(),
  ).toEqual(["constructor", ...placementMethods].sort());
  for (const method of placementMethods)
    expect(placement[method]).toBeTypeOf("function");
  for (const method of Object.getOwnPropertyNames(
    SystemdCandidateManager.prototype,
  )) {
    if (method !== "constructor" && !placementMethods.includes(method))
      expect(placement[method]).toBeUndefined();
  }
});

it("wires candidate validation and original placement to distinct host authorities and IO", async () => {
  const { createReleaseHost } = await import("./host.mjs");
  const { SystemdOriginalPlacement } =
    await import("./systemd-original-placement.mjs");
  const { publicKey } = generateKeyPairSync("ed25519");
  const unavailable = () => {
    throw Error("No IO during host authority construction.");
  };
  const managerIO = Object.fromEntries(
    ["exec", "readFile", "readlink", "writeFile", "sleep", "now", "uid"].map(
      (name) => [name, unavailable],
    ),
  );
  const placementIO = Object.fromEntries(
    ["exec", "readFile", "readlink", "uid"].map((name) => [name, unavailable]),
  );
  const listeners = new Map(
    ["message", "error", "disconnect"].map((event) => [
      event,
      process.rawListeners(event),
    ]),
  );
  try {
    const host = createReleaseHost({
      root: "/inert/installation",
      socketPath: "/inert/control.sock",
      approvalDirectory: "/inert/approvals",
      trustedKeys: {
        fixture: publicKey.export({ type: "spki", format: "pem" }),
      },
      managerIO,
      placementIO,
      executionProfile: {
        id: "placement-boundary",
        rootfsComponentId: "rootfs",
        rootfsDigest: `sha256:${"a".repeat(64)}`,
        pythonPath: "/usr/bin/python3",
        runnerPath: "/runner.py",
        memoryBytes: 64 * 1024 ** 2,
        maxProcesses: 8,
        cpuQuotaPercent: 25,
        cpuTimeMs: 1000,
        wallTimeMs: 100,
        stopTimeoutMs: 10,
        fixtureBytes: 8192,
        fixtureInodes: 16,
        maxOutputBytes: 4096,
        ioReadBytes: 1024,
        ioWriteBytes: 1024,
        ioBytesPerSecond: 1024,
        ioOperationsPerSecond: 10,
        ioDevices: [{ path: "/dev/fixture", id: "8:0" }],
        pollIntervalMs: 10,
      },
    });
    const supervisor = host.owner.preparationAuthority;
    expect(supervisor).toBe(host.owner.settlementAuthority);
    expect(supervisor.manager).toBeInstanceOf(SystemdCandidateManager);
    expect(supervisor.manager.io).toBe(managerIO);
    expect(host.placement).toBeInstanceOf(SystemdOriginalPlacement);
    expect(host.placement.io).toBe(placementIO);
    expect(host.placement).not.toBe(supervisor.manager);
    expect(host.manager).toBeUndefined();
  } finally {
    for (const [event, original] of listeners)
      for (const listener of process.rawListeners(event))
        if (!original.includes(listener))
          process.removeListener(event, listener);
  }
});
