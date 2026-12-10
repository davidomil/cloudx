import type { SystemdManagerIO } from "./systemd-manager-io.mjs";
export type OriginalPlacementIO = Pick<
  SystemdManagerIO,
  "exec" | "readFile" | "readlink" | "uid"
>;
export interface OriginalManagerScope {
  readonly unit: string;
  readonly invocationId: string;
  readonly controlGroup: string;
  readonly execution: {
    pid: number;
    processIdentity: string;
    pidNamespace: string;
    controlGroup: string;
  };
}
export interface OriginalBootstrapInvocation {
  child: import("node:child_process").ChildProcess;
  transferId: string;
  unit: string;
  execution: OriginalManagerScope["execution"];
  binding: { invocationId: string; controlGroup: string };
  failure: Error | null;
}
export interface OriginalRoleInvocation {
  readonly child: import("node:child_process").ChildProcess;
  readonly scope: OriginalManagerScope;
  failure: Error | null;
}
export interface OriginalInstallerInvocation {
  readonly allocationId: string;
  readonly unit: string;
  readonly scope: OriginalManagerScope;
}
export class SystemdOriginalPlacement {
  #private;
  constructor(options?: { io?: OriginalPlacementIO });
  captureOriginalScope(
    actor?: NodeJS.Process | import("node:child_process").ChildProcess,
  ): Promise<OriginalManagerScope>;
  assertOriginalScope(scope: OriginalManagerScope): Promise<void>;
  containInstaller(allocationId: string): Promise<OriginalInstallerInvocation>;
  assertInstallerInvocation(invocation: OriginalInstallerInvocation): Promise<void>;
  placeRole(
    child: import("node:child_process").ChildProcess,
    allocation: { allocationId: string; role: "web" | "lifecycle" | "broker" },
  ): Promise<OriginalRoleInvocation>;
  assertRoleInvocation(invocation: OriginalRoleInvocation): Promise<void>;
  observeRoleScope(scope: OriginalManagerScope): Promise<OriginalManagerScope>;
  launchBootstrap(input: {
    allocation: {
      root: string;
      topology: "original-host-child";
      transferId: string;
      command: string;
      args: [string] | string[];
      entry: string;
      configurationFile: string;
      stopOwners: {
        old: { pid: number; processIdentity: string; pidNamespace: string };
      };
    };
    stopScopes: [OriginalManagerScope];
    signal: AbortSignal;
  }): Promise<OriginalBootstrapInvocation>;
  assertBootstrapInvocation(
    invocation: OriginalBootstrapInvocation,
  ): Promise<void>;
}
