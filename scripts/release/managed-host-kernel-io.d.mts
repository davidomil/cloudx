import type { ManagedHostSelf } from "./managed-host-bridge.mjs";
export interface ManagedHostKernelIO {
  observeProcess(pid: number): Promise<ManagedHostSelf>;
  processIdentity(pid: number): Promise<string | null>;
  commandLine(pid: number): Promise<string>;
  machineId(): Promise<string>;
  assertLocalRoot(root: string): Promise<void>;
  observeLocalTree(controlGroup: string): Promise<{ device: string; inode: string; populated: boolean } | null>;
}
export function managedControlGroup(value: unknown): boolean;
export function observeManagedProcess(pid: number): Promise<ManagedHostSelf>;
export const managedHostKernelIO: Readonly<ManagedHostKernelIO>;
