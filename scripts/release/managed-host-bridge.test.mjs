import { afterAll, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-host-bridge-"));
afterAll(() => fs.rm(temporary, { recursive: true, force: true }));
const execute = (file, args) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { timeout: 10_000, maxBuffer: 64 * 1024 },
    (error, stdout) => error ? reject(error) : resolve({ stdout, pid: child.pid }));
});
const native = fileURLToPath(new URL("./native/", import.meta.url));

it("refuses a native artifact without its verified runtime ABI before loading it", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const bridge = new ManagedHostNativeBridge({
    file: "/not-approved/managed-host-bridge.node",
    digest: `sha256:${"a".repeat(64)}`,
  });
  await expect(bridge.observeSelf()).rejects.toThrow(/ABI|runtime dependency/);
});

it("rejects caller PID and notification arguments before any native operation", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const bridge = new ManagedHostNativeBridge();
  for (const method of ["observeSelf", "observeService", "claimMain", "restrictNotifications", "waitParentRetirement", "ready"])
    await expect(bridge[method]({ pid: 0, state: "READY=1" })).rejects.toThrow(/arguments|self-only/);
});

it("exposes the closed read-only parent observer without caller PID or property authority", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const bridge = new ManagedHostNativeBridge();
  for (const input of [undefined, {}, { allocationId: "latest", role: "broker" },
    { allocationId: "11111111-1111-4111-8111-111111111111", role: "broker", pid: 0 }])
    await expect(bridge.observeRoleScope(input)).rejects.toThrow(/scope|allocation|caller/i);
  await expect(bridge.observeRoleScope({ allocationId: "11111111-1111-4111-8111-111111111111", role: "broker" })).rejects.toThrow(/ABI|runtime/);
});

it("fails the full build clearly when the explicit libsystemd prerequisite is missing", async () => {
  const { buildManagedHostBridge } = await import("./build-managed-host-bridge.mjs");
  await expect(buildManagedHostBridge({
    compiler: "/usr/bin/cc",
    nodeIncludeDirectory: "/usr/include/node",
    pkgConfig: "/usr/bin/false",
    outputDirectory: path.join(temporary, "not-created"),
  })).rejects.toThrow(/libsystemd.*development|development.*libsystemd/);
  await expect(fs.stat(path.join(temporary, "not-created"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("queries real self kernel facts and a real self pidfd without contacting a manager", async () => {
  const executable = path.join(temporary, "kernel-self");
  await execute("/usr/bin/cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
    path.join(native, "managed-host-kernel.c"),
    fileURLToPath(new URL("./fixtures/managed-host-kernel-self.c", import.meta.url)), "-o", executable]);
  const { stdout, pid } = await execute(executable, []);
  const lines = stdout.trim().split("\n");
  expect(Number(lines[0])).toBe(pid);
  expect(Number(lines[0])).toBeGreaterThan(0);
  expect(Number(lines[1])).toBe(process.pid);
  expect(Number(lines[2])).toBe(process.getuid());
  expect(lines[3]).toMatch(/^[a-f0-9-]{36}:\d+$/);
  expect(lines[3].split(":")[0]).toBe((await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim());
  expect(lines[4]).toBe((await fs.readFile("/proc/self/cgroup", "utf8")).trim().slice(3));
  expect(lines[5]).toBe(executable);
  expect(lines.slice(6)).toEqual(await Promise.all(["pid", "mnt", "net"].map(name => fs.readlink(`/proc/self/ns/${name}`))));
  await expect(execute(executable, [String(process.pid)])).rejects.toMatchObject({ code: 64 });
});

it("rejects build input overrides before running build tools", async () => {
  const { buildManagedHostBridge } = await import("./build-managed-host-bridge.mjs");
  for (const input of [undefined, {}, { compiler: "cc" }, {
    compiler: "/usr/bin/cc", nodeIncludeDirectory: "/usr/include/node", pkgConfig: "/usr/bin/false",
    outputDirectory: path.join(temporary, "unknown-flags"), flags: ["-DFAKE_SYSTEMD"],
  }]) await expect(buildManagedHostBridge(input)).rejects.toThrow(/Explicit/);
});

it("does not accept a fabricated native bridge instance", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  expect(() => Object.create(ManagedHostNativeBridge.prototype).observeSelf()).toThrow();
});

it("refuses changed approved native bytes before invoking the ABI producer", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const file = path.join(temporary, "changed.node");
  await fs.writeFile(file, Buffer.from([127, 69, 76, 70, 0]), { mode: 0o444 });
  let verifications = 0;
  const bridge = new ManagedHostNativeBridge({ file, digest: `sha256:${"a".repeat(64)}`,
    verifyHostABI() { verifications++; throw Error("ABI verification is not reached."); } });
  await expect(bridge.observeSelf()).rejects.toThrow(/bytes.*approval/);
  expect(verifications).toBe(0);
});

it("refuses a runtime verification boolean instead of retained ABI authority", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const file = path.join(temporary, "inert-not-addon.node");
  const bytes = Buffer.from([127, 69, 76, 70, 0]);
  await fs.writeFile(file, bytes, { mode: 0o444 });
  const bridge = new ManagedHostNativeBridge({ file,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    verifyHostABI: async () => true });
  await expect(bridge.observeSelf()).rejects.toThrow(/retai.*authority/);
});

it("does not expose caller-selected process or notification APIs", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  expect(Object.getOwnPropertyNames(ManagedHostNativeBridge.prototype).sort()).toEqual([
    "constructor", "observeSelf", "observeService", "claimMain", "restrictNotifications", "waitParentRetirement", "ready", "placeSelfScope", "observeSelfScope", "observeRoleScope",
  ].sort());
});

it("retains ABI rejection and never retries native admission", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const file = path.join(temporary, "refused-abi.node");
  const bytes = Buffer.from([127, 69, 76, 70, 0]);
  await fs.writeFile(file, bytes, { mode: 0o444 });
  const failure = new Error("The actual host ABI is not admitted.");
  let verifications = 0;
  const bridge = new ManagedHostNativeBridge({ file,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    verifyHostABI: async () => { verifications++; throw failure; } });
  await expect(bridge.observeSelf()).rejects.toBe(failure);
  await expect(bridge.observeSelf()).rejects.toBe(failure);
  expect(verifications).toBe(1);
});

it("rejects caller-selected scope PIDs and properties before native loading", async () => {
  const { ManagedHostNativeBridge } = await import("./managed-host-bridge.mjs");
  const bridge = new ManagedHostNativeBridge();
  for (const input of [undefined, { allocationId: "bad", role: "web" }, {
    allocationId: "11111111-1111-4111-8111-111111111111", role: "web", pid: 0,
  }]) await expect(bridge.placeSelfScope(input)).rejects.toThrow(/scope|allocation|closed/);
  await expect(bridge.observeSelfScope({ pid: 0 })).rejects.toThrow(/arguments|self-only/);
});
