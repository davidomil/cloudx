import type { ChildProcess } from "node:child_process";
import type { ManagedHostSelf, ManagedHostService } from "./managed-host-bridge.mjs";
import type { ManagedHostKernelIO } from "./managed-host-kernel-io.mjs";
declare const coordinatorBrand: unique symbol;
declare const childBrand: unique symbol;
export interface ManagedCoordinatorInvocation {
  readonly [coordinatorBrand]: true;
  readonly id: string;
  readonly unit: string;
  readonly invocationId: string;
}
export interface ManagedHostChildInvocation {
  readonly [childBrand]: true;
  readonly id: string;
  readonly transferId: string;
  readonly child: ChildProcess;
  readonly unit: string;
  readonly invocationId: string;
}
export class SystemdManagedHostPlacement {
  #private;
  constructor(options?: {
    bridge?: { observeService(): Promise<ManagedHostService> };
    io?: ManagedHostKernelIO;
  });
  captureCoordinator(): Promise<ManagedCoordinatorInvocation>;
  assertCoordinator(invocation: ManagedCoordinatorInvocation): Promise<ManagedHostService>;
  retainHost(coordinator: ManagedCoordinatorInvocation, input: {
    child: ChildProcess;
    transferId: string;
    command: string;
    args: string[];
  }): Promise<ManagedHostChildInvocation>;
  assertHost(invocation: ManagedHostChildInvocation): Promise<ManagedHostSelf>;
  assertHostService(invocation: ManagedHostChildInvocation): Promise<ManagedHostService>;
  assertMainAccepted(invocation: ManagedHostChildInvocation): Promise<ManagedHostSelf>;
}
