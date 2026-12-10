import type { ChildProcess } from "node:child_process";
import type * as filesystem from "node:fs/promises";
import type { ManagedHostNativeBridge, ManagedHostSelf, ManagedHostService, ManagedSelfScopeObservation, SelfScopeRequest } from "./managed-host-bridge.mjs";
import type { ManagedHostKernelIO } from "./managed-host-kernel-io.mjs";

declare const candidateBrand: unique symbol;
declare const scopeBrand: unique symbol;
export interface ManagedRoleCandidate extends Readonly<SelfScopeRequest> {
  readonly [candidateBrand]: true;
  readonly id: string;
}
export interface OriginalManagedRoleScope extends Readonly<SelfScopeRequest> {
  readonly [scopeBrand]: true;
  readonly id: string;
}
export interface ManagedRolePlacementObservation {
  host: ManagedHostService;
  execution: ManagedHostSelf;
  scope: ManagedSelfScopeObservation["scope"];
}
export interface ManagedRoleScopeRecord {
  readonly kind: "managed-role-scope";
  readonly observation: ManagedRolePlacementObservation;
}
export function readManagedRoleScope(value: unknown): ManagedRoleScopeRecord;
export class ManagedRolePlacement {
  #private;
  constructor(options?: {
    bridge?: Pick<ManagedHostNativeBridge, "observeService" | "observeRoleScope">;
    io?: Pick<ManagedHostKernelIO, "observeProcess" | "commandLine">;
    filesystem?: Pick<typeof filesystem, "realpath" | "open" | "lstat" | "statfs">;
  });
  retainChild(input: SelfScopeRequest & {
    allocationDigest: string;
    child: ChildProcess;
    command: string;
    args: string[];
  }): Promise<ManagedRoleCandidate>;
  assertRetained(candidate: ManagedRoleCandidate): Promise<void>;
  acceptScope(candidate: ManagedRoleCandidate): Promise<OriginalManagedRoleScope>;
  assertCurrent(scope: OriginalManagedRoleScope): Promise<ManagedRolePlacementObservation>;
}
