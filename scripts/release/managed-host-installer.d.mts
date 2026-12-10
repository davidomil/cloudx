import type { OriginalInstallationLock } from "./installation-lock.mjs";
import type { ManagedCoordinatorInvocation, SystemdManagedHostPlacement } from "./systemd-managed-host-placement.mjs";
declare const allocationBrand: unique symbol;
export interface ManagedInstallerGrant {
  readonly [allocationBrand]: true;
  readonly allocationId: string;
  readonly root: string;
  readonly domains: readonly string[];
}
export interface ManagedInstallationAllocation {
  readonly grant: ManagedInstallerGrant;
  readonly custody: OriginalInstallationLock;
  readonly placement: SystemdManagedHostPlacement;
  readonly invocation: ManagedCoordinatorInvocation;
}
export class ManagedHostInstaller {
  static allocate(input: {
    root: string;
    domains: string[];
    hostInstanceId: string;
    placement: SystemdManagedHostPlacement;
    invocation: ManagedCoordinatorInvocation;
  }): Promise<ManagedInstallationAllocation>;
}
export function assertManagedInstallerCustody(grant: ManagedInstallerGrant,
  input: { root: string; custody: OriginalInstallationLock }): Promise<void>;
export function assertManagedInstallerGrant(grant: ManagedInstallerGrant,
  input: { root: string; domains: readonly string[]; custody: OriginalInstallationLock; consume?: boolean }): Promise<void>;
