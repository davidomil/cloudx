import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { managedControlGroup, managedHostKernelIO, observeManagedProcess } from "./managed-host-kernel-io.mjs";
import { processFacts } from "./fixtures/managed-placement-source.mjs";

afterEach(() => vi.restoreAllMocks());

it("observes actual positive process birth, namespaces, executable and command line", async () => {
  expect(await observeManagedProcess(process.pid)).toEqual(await processFacts());
  expect(await managedHostKernelIO.commandLine(process.pid)).toBe(await fs.readFile(`/proc/${process.pid}/cmdline`, "utf8"));
  expect(await managedHostKernelIO.processIdentity(process.pid)).toBe(`${(await processFacts()).bootId}:${(await processFacts()).startTime}`);
  expect(await managedHostKernelIO.machineId()).toMatch(/^[a-f0-9]{32}$/);
  for (const value of [0, -1, 1.5, NaN, 2147483648]) await expect(observeManagedProcess(value)).rejects.toThrow(/positive/);
});

it("rejects noncanonical cgroup paths before kernel observation", async () => {
  const read = vi.spyOn(fs, "readFile");
  for (const value of [undefined, "relative", "/a/../b", "/a/", "/a\n", "/a\0b"])
    expect(managedControlGroup(value)).toBe(false);
  for (const value of ["/", "/a/../b"]) await expect(managedHostKernelIO.observeLocalTree(value)).rejects.toThrow(/exact/);
  expect(read).not.toHaveBeenCalled();
});

function treeKernel() {
  const state = { events: "populated 0\nfrozen 0\n", inode: 304n, afterInode: 304n, missing: false, canonical: true };
  const stat = inode => ({ dev: 385n, ino: inode, isDirectory: () => true });
  const close = vi.fn(async () => {});
  vi.spyOn(fs, "statfs").mockResolvedValue({ type: 0x63677270 });
  let observations = 0;
  vi.spyOn(fs, "lstat").mockImplementation(async () => {
    if (state.missing) throw Object.assign(Error("missing"), { code: "ENOENT" });
    return stat(observations++ === 0 ? state.inode : state.afterInode);
  });
  vi.spyOn(fs, "realpath").mockImplementation(async file => state.canonical ? file : "/symlink/target");
  vi.spyOn(fs, "open").mockResolvedValue({ stat: async () => stat(state.inode), close });
  const read = vi.spyOn(fs, "readFile").mockImplementation(async file => {
    expect(file).toBe("/sys/fs/cgroup/fixture.scope/cgroup.events");
    return state.events;
  });
  return { state, close, read };
}

it("uses recursive cgroup.events rather than an empty top-level process list", async () => {
  const fixture = treeKernel();
  fixture.state.events = "populated 1\nfrozen 0\n";
  expect(await managedHostKernelIO.observeLocalTree("/fixture.scope")).toEqual({ device: "385", inode: "304", populated: true });
  expect(fixture.close).toHaveBeenCalledOnce();
  expect(fixture.read).toHaveBeenCalledOnce();
});

it("observes an exact empty original tree or an absent original tree without recreating it", async () => {
  const fixture = treeKernel();
  expect(await managedHostKernelIO.observeLocalTree("/fixture.scope")).toEqual({ device: "385", inode: "304", populated: false });
  fixture.state.missing = true;
  expect(await managedHostKernelIO.observeLocalTree("/fixture.scope")).toBeNull();
  expect(fixture.close).toHaveBeenCalledOnce();
});

for (const [name, change] of [
  ["unknown population", state => { state.events = "frozen 0\n"; }],
  ["replaced tree", state => { state.afterInode++; }],
  ["symlinked tree", state => { state.canonical = false; }],
]) it(`refuses ${name}`, async () => {
  const fixture = treeKernel();
  change(fixture.state);
  await expect(managedHostKernelIO.observeLocalTree("/fixture.scope")).rejects.toThrow();
});

it("requires actual cgroup v2 and refuses remote or unknown installation filesystems", async () => {
  vi.spyOn(fs, "statfs").mockResolvedValue({ type: 0x6969 });
  await expect(managedHostKernelIO.observeLocalTree("/fixture.scope")).rejects.toThrow(/cgroup v2/);
  await expect(managedHostKernelIO.assertLocalRoot("/fixture")).rejects.toThrow(/remote|unknown/);
});
