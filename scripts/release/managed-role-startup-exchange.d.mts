import type { ChildProcess } from "node:child_process";
import type { RoleAllocation, RoleLaunchReference } from "./role-launches.mjs";
import type { SettlementExecution } from "./completion-proof.mjs";

export type ManagedRoleReference = RoleLaunchReference & { role: "web" | "lifecycle" | "broker" };
export interface OriginalRoleReady {
  readonly type: "cloudx-role-ready";
  readonly allocationDigest: string;
  readonly endpoint: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly processIdentity: string;
}

export class ManagedRoleStartupExchange {
  #private;
  constructor(input: {
    child: ChildProcess;
    reference: ManagedRoleReference;
    allocationDigest: string;
    executionId: string;
  });
  waitListening(): Promise<void>;
  place(): Promise<void>;
  start(allocation: RoleAllocation, execution: SettlementExecution & { pid: number; identity: string }): Promise<OriginalRoleReady>;
  assertCurrent(): void;
  close(): void;
}
