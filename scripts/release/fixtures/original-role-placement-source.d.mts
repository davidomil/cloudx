import type { OriginalPlacementIO } from "../systemd-original-placement.mjs";

export function originalRolePlacementSource(options?: {
  parentPid?: number;
  childPid?: number;
  bootId?: string;
  processStarted?: string;
  pidNamespace?: string;
  recordCommands?: boolean;
}): {
  io: OriginalPlacementIO;
  starts: Map<number, string>;
};
