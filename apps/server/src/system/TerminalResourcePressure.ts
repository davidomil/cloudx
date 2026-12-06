import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { TerminalResourceCounters, TerminalResourceSample } from "@cloudx/shared";

const counters = { memoryHigh: ["memory.events", "high"], socketThrottled: ["memory.events", "sock_throttled"],
  oom: ["memory.events", "oom"], oomKill: ["memory.events", "oom_kill"], cpuThrottled: ["cpu.stat", "nr_throttled"] } as const;
type Counters = TerminalResourceCounters;

/** One previous sample for the web process. Counters alone never imply current pressure. */
export class TerminalResourcePressure {
  private previous?: { group: string; sampledAt: number; totals: Counters };
  private loop = performance.eventLoopUtilization();
  private sampledAt?: number;
  private reading?: Promise<TerminalResourceSample>;

  constructor(private readonly cgroupRoot = "/sys/fs/cgroup", private readonly membership = "/proc/self/cgroup") {}

  sample(): Promise<TerminalResourceSample> {
    this.reading ??= this.read().finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async read(): Promise<TerminalResourceSample> {
    const sampledAt = Date.now();
    const member = await readOptional(this.membership);
    const groupName = member?.split("\n").find(line => line.startsWith("0::"))?.slice(3);
    const group = groupName === undefined ? undefined : path.resolve(this.cgroupRoot, `.${groupName}`);
    const contained = group && (group === path.resolve(this.cgroupRoot) || group.startsWith(`${path.resolve(this.cgroupRoot)}${path.sep}`));
    const before = contained ? await fs.stat(group).catch(() => undefined) : undefined;
    const files = new Map<string, string | undefined>();
    if (contained) await Promise.all(["memory.events", "cpu.stat", "memory.pressure"].map(async name => { files.set(name, await readOptional(path.join(group, name))); }));
    const totals = mapCounters((_value, key) => counter(files.get(counters[key][0]), counters[key][1]));
    const previous = this.previous;
    const stat = contained ? await fs.stat(group).catch(() => undefined) : undefined;
    const identity = before && stat && before.dev === stat.dev && before.ino === stat.ino ? `${group}:${stat.dev}:${stat.ino}` : undefined;
    const sameGroup = Boolean(identity && previous?.group === identity);
    const deltas = mapCounters((value, key) => {
      const before = previous?.totals[key as keyof Counters];
      return sameGroup && value !== null && before !== null && before !== undefined && value >= before ? value - before : null;
    }, totals);
    const loop = performance.eventLoopUtilization();
    const utilization = performance.eventLoopUtilization(loop, this.loop).utilization;
    this.loop = loop;
    const intervalMs = this.sampledAt === undefined ? null : sampledAt - this.sampledAt;
    this.sampledAt = sampledAt;
    this.previous = identity ? { group: identity, sampledAt, totals } : undefined;
    return { scope: "web-process-cgroup", sampledAt, intervalMs: sameGroup ? sampledAt - previous!.sampledAt : null,
      eventLoopUtilization: intervalMs === null ? null : utilization,
      memoryPressure: { someAvg10: pressure(files.get("memory.pressure"), "some"), fullAvg10: pressure(files.get("memory.pressure"), "full") }, totals, deltas };
  }
}

function mapCounters(map: (value: number | null, key: keyof Counters) => number | null, values?: Counters): Counters {
  return { memoryHigh: map(values?.memoryHigh ?? null, "memoryHigh"), socketThrottled: map(values?.socketThrottled ?? null, "socketThrottled"),
    oom: map(values?.oom ?? null, "oom"), oomKill: map(values?.oomKill ?? null, "oomKill"), cpuThrottled: map(values?.cpuThrottled ?? null, "cpuThrottled") };
}

async function readOptional(file: string): Promise<string | undefined> {
  try { return await fs.readFile(file, "utf8"); } catch { return undefined; }
}

function counter(text: string | undefined, name: string): number | null {
  const raw = text?.split("\n").find(line => line.startsWith(`${name} `))?.split(/\s+/u)[1];
  const value = raw && /^\d+$/u.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function pressure(text: string | undefined, name: string): number | null {
  const value = Number(text?.split("\n").find(line => line.startsWith(`${name} `))?.match(/\bavg10=(\d+(?:\.\d+)?)\b/u)?.[1] ?? NaN);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}
