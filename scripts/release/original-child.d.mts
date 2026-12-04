import type { ChildProcess, SpawnOptions } from "node:child_process";
export function spawnOriginalChild(
  command: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess;
export function assertOriginalChild(
  child: unknown,
): asserts child is ChildProcess;
