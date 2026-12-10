import { beforeEach, expect, it, vi } from "vitest";

const modeled = vi.hoisted(() => ({ mount: "/private", filesystem: "ext4", device: "8:1", changed: false, reads: 0,
  block: true, deviceUID: 0n, devicePath: "/dev/fixture-block", deviceNumber: 2049n }));
vi.mock("node:fs/promises", () => ({ default: {
  lstat: async file => {
    if (file !== "/private/installation") return { isBlockDevice: () => modeled.block, uid: modeled.deviceUID, rdev: modeled.deviceNumber };
    modeled.reads++;
    return { dev: 2049n, ino: modeled.changed && modeled.reads > 1 ? 3n : 2n, uid: 1000n, mode: 0o40700n,
      size: 4096n, mtimeNs: 1n, ctimeNs: 1n };
  },
  realpath: async () => modeled.devicePath,
} }));
vi.mock("./managed-storage-observation.mjs", () => ({ readManagedMountInfo: async () =>
  Buffer.from(`28 1 ${modeled.device} / ${modeled.mount} rw - ${modeled.filesystem} /dev/fixture-block rw\n`) }));
import { observeManagedCandidateStorage } from "./managed-candidate-storage.mjs";

const template = () => ({ schema: 1, kind: "managed-candidate-profile", profile: {
  id: "inert-profile", rootfsComponentId: "rootfs", rootfsDigest: `sha256:${"a".repeat(64)}`,
  pythonPath: "/bin/python", runnerPath: "/candidate-runner.py", memoryBytes: 16777216, maxProcesses: 8,
  cpuQuotaPercent: 10, cpuTimeMs: 1000, wallTimeMs: 2000, stopTimeoutMs: 500,
  fixtureBytes: 4096, fixtureInodes: 8, maxOutputBytes: 1024, ioReadBytes: 4096, ioWriteBytes: 4096,
  ioBytesPerSecond: 4096, ioOperationsPerSecond: 16, pollIntervalMs: 10,
} });
beforeEach(() => Object.assign(modeled, { mount: "/private", filesystem: "ext4", device: "8:1", changed: false, reads: 0,
  block: true, deviceUID: 0n, devicePath: "/dev/fixture-block", deviceNumber: 2049n }));

it.each(["/private", "/"])("observes a root under mount %s without requiring a caller device", async mount => {
  modeled.mount = mount;
  const profile = await observeManagedCandidateStorage("/private/installation", template());
  expect(profile.ioDevices).toEqual([{ path: "/dev/fixture-block", id: "8:1" }]);
});

it.each(["overlay", "wrong device", "nonblock", "device owner", "device identity", "outside dev", "changed root", "lookalike mount"])(
  "refuses %s rather than returning a usable profile", async changed => {
    if (changed === "overlay") modeled.filesystem = "overlay";
    if (changed === "wrong device") modeled.device = "8:2";
    if (changed === "nonblock") modeled.block = false;
    if (changed === "device owner") modeled.deviceUID = 1000n;
    if (changed === "device identity") modeled.deviceNumber = 2050n;
    if (changed === "outside dev") modeled.devicePath = "/tmp/fixture-block";
    if (changed === "changed root") modeled.changed = true;
    if (changed === "lookalike mount") modeled.mount = "/priv";
    await expect(observeManagedCandidateStorage("/private/installation", template())).rejects.toThrow();
  },
);

it.each(["relative", "/", "/private/../installation", "/private/installation\0"])("refuses invalid original root %s before physical reads", async root => {
  await expect(observeManagedCandidateStorage(root, template())).rejects.toThrow();
  expect(modeled.reads).toBe(0);
});
