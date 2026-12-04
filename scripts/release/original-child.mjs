import { spawn } from "node:child_process";
import { assert } from "./manifest.mjs";

const originals = new WeakSet();

/** Only the exact child returned by the original spawn can carry process custody. */
export function spawnOriginalChild(command, args, options) {
  const child = spawn(command, args, options);
  originals.add(child);
  return child;
}

export function assertOriginalChild(child) {
  assert(
    originals.has(child),
    "An exact original spawn-returned child is required; reconstructed ChildProcess fields do not grant custody.",
  );
}
