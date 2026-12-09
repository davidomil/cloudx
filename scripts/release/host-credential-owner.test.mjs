import { generateKeyPairSync } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createReleaseHost } from "./host.mjs";
import { OriginalRoleLaunches } from "./role-launches.mjs";

it("binds role credential commands to the factory's exact original installation owner without manager actions", () => {
  const binding = vi.spyOn(OriginalRoleLaunches.prototype, "bindCredentialMutationOwner");
  const unavailable = vi.fn(() => { throw new Error("No host or manager actions during construction."); });
  const listeners = new Map(["message", "error", "disconnect"].map(event => [event, process.rawListeners(event)]));
  try {
    const host = createReleaseHost({
      root: "/inert/installation", socketPath: "/inert/control.sock", approvalDirectory: "/inert/approved",
      trustedKeys: { inert: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }) },
      executionProfile: {
        id: "inert-construction", rootfsComponentId: "rootfs", rootfsDigest: `sha256:${"a".repeat(64)}`,
        pythonPath: "/usr/bin/python3", runnerPath: "/inert/runner.py", memoryBytes: 64 * 1024 ** 2,
        maxProcesses: 8, cpuQuotaPercent: 25, cpuTimeMs: 1000, wallTimeMs: 100, stopTimeoutMs: 10,
        fixtureBytes: 8192, fixtureInodes: 16, maxOutputBytes: 4096, ioReadBytes: 1024, ioWriteBytes: 1024,
        ioBytesPerSecond: 1024, ioOperationsPerSecond: 10, ioDevices: [{ path: "/dev/inert", id: "8:0" }],
        pollIntervalMs: 10,
      },
      managerIO: { exec: unavailable }, placementIO: { exec: unavailable },
    });
    expect(binding).toHaveBeenCalledExactlyOnceWith(host.owner);
    expect(binding.mock.instances[0]).toBe(host.launches);
    expect(host.owner.journal).toBe(host.journal);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    binding.mockRestore();
    for (const [event, original] of listeners)
      for (const listener of process.rawListeners(event))
        if (!original.includes(listener)) process.removeListener(event, listener);
  }
});
