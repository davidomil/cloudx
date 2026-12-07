import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseTerminalResourceSample, type TerminalResourceCounters } from "@cloudx/shared";
import { TerminalResourcePressure } from "./TerminalResourcePressure.js";

const roots: string[] = [];
const unknown: TerminalResourceCounters = { memoryHigh: null, socketThrottled: null, oom: null, oomKill: null, cpuThrottled: null };
const historical: TerminalResourceCounters = { memoryHigh: 2260, socketThrottled: 120, oom: 2, oomKill: 1, cpuThrottled: 9000 };
const zero: TerminalResourceCounters = { memoryHigh: 0, socketThrottled: 0, oom: 0, oomKill: 0, cpuThrottled: 0 };

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-pressure-")); roots.push(root);
  const cgroupRoot = path.join(root, "cgroup"), membership = path.join(root, "membership");
  const group = path.join(cgroupRoot, "web.slice/cloudx.service");
  const write = async (file: string, text: string) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); };
  const events = async (target: string, totals = historical, pressure = { some: 0, full: 0 }) => {
    await write(path.join(target, "memory.events"), `high ${totals.memoryHigh}\nsock_throttled ${totals.socketThrottled}\noom ${totals.oom}\noom_kill ${totals.oomKill}\n`);
    await write(path.join(target, "cpu.stat"), `usage_usec 9999999\nnr_periods 20000\nnr_throttled ${totals.cpuThrottled}\nthrottled_usec 999999\n`);
    await write(path.join(target, "memory.pressure"), `some avg10=${pressure.some} avg60=0.00 avg300=0.00 total=500\nfull avg10=${pressure.full} avg60=0.00 avg300=0.00 total=300\n`);
  };
  await write(membership, "0::/web.slice/cloudx.service\n"); await events(group);
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  return { root, cgroupRoot, membership, group, events, write, clock, sampler: new TerminalResourcePressure(cgroupRoot, membership) };
}

it("separates historical event totals from unchanged counters and newly observed pressure", async () => {
  const f = await fixture();
  const first = await f.sampler.sample();
  expect(first).toMatchObject({ scope: "web-process-cgroup", sampledAt: 1000, intervalMs: null, eventLoopUtilization: null, totals: historical, deltas: unknown, memoryPressure: { someAvg10: 0, fullAvg10: 0 } });
  f.clock.mockReturnValue(2000);
  const unchanged = await f.sampler.sample();
  expect(unchanged).toMatchObject({ intervalMs: 1000, totals: historical, deltas: zero, memoryPressure: { someAvg10: 0, fullAvg10: 0 } });
  expect(unchanged.eventLoopUtilization).toBeGreaterThanOrEqual(0); expect(unchanged.eventLoopUtilization).toBeLessThanOrEqual(1);
  await f.events(f.group, { memoryHigh: 2263, socketThrottled: 124, oom: 3, oomKill: 2, cpuThrottled: 9010 }, { some: 12.5, full: 1.25 });
  f.clock.mockReturnValue(2500);
  const pressure = await f.sampler.sample();
  expect(pressure).toMatchObject({ intervalMs: 500, deltas: { memoryHigh: 3, socketThrottled: 4, oom: 1, oomKill: 1, cpuThrottled: 10 }, memoryPressure: { someAvg10: 12.5, fullAvg10: 1.25 } });
  expect(parseTerminalResourceSample(pressure)).toEqual(pressure);
});

it("uses a lower counter as a new baseline instead of reporting a negative event delta", async () => {
  const f = await fixture(); await f.sampler.sample();
  await f.events(f.group, { ...historical, memoryHigh: 2, socketThrottled: 1, cpuThrottled: 4 });
  f.clock.mockReturnValue(2000);
  expect((await f.sampler.sample()).deltas).toEqual({ ...zero, memoryHigh: null, socketThrottled: null, cpuThrottled: null });
  await f.events(f.group, { ...historical, memoryHigh: 3, socketThrottled: 2, cpuThrottled: 5 });
  f.clock.mockReturnValue(3000);
  expect((await f.sampler.sample()).deltas).toEqual({ ...zero, memoryHigh: 1, socketThrottled: 1, cpuThrottled: 1 });
});

it("starts a new baseline when the process moves to a different cgroup", async () => {
  const f = await fixture(); await f.sampler.sample();
  const group = path.join(f.cgroupRoot, "other.slice/cloudx.service");
  await f.events(group, { ...historical, memoryHigh: 5000 });
  await f.write(f.membership, "0::/other.slice/cloudx.service\n");
  f.clock.mockReturnValue(2000);
  expect(await f.sampler.sample()).toMatchObject({ intervalMs: null, totals: { ...historical, memoryHigh: 5000 }, deltas: unknown });
  f.clock.mockReturnValue(3000);
  expect((await f.sampler.sample()).deltas).toEqual(zero);
});

it("starts a new baseline when a cgroup is replaced at the same path", async () => {
  const f = await fixture(); await f.sampler.sample();
  await fs.rename(f.group, path.join(f.root, "retired-cgroup"));
  await f.events(f.group, { memoryHigh: 5000, socketThrottled: 400, oom: 20, oomKill: 10, cpuThrottled: 20000 });
  f.clock.mockReturnValue(2000);
  expect(await f.sampler.sample()).toMatchObject({ intervalMs: null, deltas: unknown });
});

it("does not attribute counters read across a cgroup replacement to the new identity", async () => {
  const f = await fixture(); await f.sampler.sample();
  const readFile = fs.readFile.bind(fs);
  const reads = vi.spyOn(fs, "readFile").mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
    const result = await readFile(...args);
    if (args[0] === path.join(f.group, "memory.events")) {
      await fs.rename(f.group, path.join(f.root, "retired-cgroup"));
      await f.events(f.group, { ...historical, memoryHigh: 5000 });
    }
    return result;
  });
  f.clock.mockReturnValue(2000);
  expect((await f.sampler.sample()).deltas).toEqual(unknown);
  reads.mockRestore(); f.clock.mockReturnValue(3000);
  expect((await f.sampler.sample()).deltas).toEqual(unknown);
});

it("keeps missing telemetry unknown and reestablishes baselines after membership disappears", async () => {
  const f = await fixture(); await f.sampler.sample();
  await fs.unlink(path.join(f.group, "memory.events"));
  f.clock.mockReturnValue(2000);
  expect(await f.sampler.sample()).toMatchObject({ totals: { ...unknown, cpuThrottled: 9000 }, deltas: { ...unknown, cpuThrottled: 0 } });
  await f.events(f.group); f.clock.mockReturnValue(3000);
  expect((await f.sampler.sample()).deltas).toEqual({ ...unknown, cpuThrottled: 0 });
  await fs.unlink(f.membership); f.clock.mockReturnValue(4000);
  expect(await f.sampler.sample()).toMatchObject({ intervalMs: null, totals: unknown, deltas: unknown, memoryPressure: { someAvg10: null, fullAvg10: null } });
  await f.write(f.membership, "0::/web.slice/cloudx.service\n"); f.clock.mockReturnValue(5000);
  expect(await f.sampler.sample()).toMatchObject({ intervalMs: null, totals: historical, deltas: unknown });
});

it.each(["0::/../../outside\n", "0::/../cgroup-other\n", "1:memory:/web.slice/cloudx.service\n"])("does not read event files outside the unified cgroup root: %s", async membership => {
  const f = await fixture(); await f.write(f.membership, membership);
  const reads = vi.spyOn(fs, "readFile");
  expect(await f.sampler.sample()).toMatchObject({ totals: unknown, deltas: unknown, memoryPressure: { someAvg10: null, fullAvg10: null } });
  expect(reads.mock.calls.map(([file]) => file)).toEqual([f.membership]);
});

it("keeps malformed, negative, and unsafe counters or pressure values unknown", async () => {
  const f = await fixture();
  await f.write(path.join(f.group, "memory.events"), "high -1\nsock_throttled 1.5\noom invalid\noom_kill 9007199254740992\n");
  await f.write(path.join(f.group, "cpu.stat"), "nr_throttled Infinity\n");
  await f.write(path.join(f.group, "memory.pressure"), "some avg10=101.00 avg60=0 total=1\nfull avg10=-0.01 avg60=0 total=1\n");
  expect(await f.sampler.sample()).toMatchObject({ totals: unknown, deltas: unknown, memoryPressure: { someAvg10: null, fullAvg10: null } });
});

it("joins concurrent readers into one bounded sample", async () => {
  const f = await fixture(), reads = vi.spyOn(fs, "readFile");
  const first = f.sampler.sample(), second = f.sampler.sample(), third = f.sampler.sample();
  expect(first).toBe(second); expect(second).toBe(third);
  const sample = await first;
  expect(sample.deltas).toEqual(unknown);
  expect(reads).toHaveBeenCalledTimes(4);
  expect(await f.sampler.sample()).toMatchObject({ deltas: zero });
});
