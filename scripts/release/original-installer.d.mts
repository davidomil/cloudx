import type { OriginalInstallationLock } from "./installation-lock.mjs";
import type { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
export interface OriginalInstallerGrant {
  readonly allocationId: string;
  readonly root: string;
  readonly domains: readonly string[];
}
export class OriginalInstaller {
  static allocate(input: {
    root: string;
    domains: string[];
    hostInstanceId: string;
    placement: SystemdOriginalPlacement;
  }): Promise<{
    grant: OriginalInstallerGrant;
    custody: OriginalInstallationLock;
    placement: SystemdOriginalPlacement;
  }>;
}
export function originalInstallerPlacement(
  grant: OriginalInstallerGrant,
  custody: OriginalInstallationLock,
): SystemdOriginalPlacement;
export function assertOriginalInstallerGrant(
  grant: OriginalInstallerGrant,
  input: {
    root: string;
    domains: readonly string[];
    custody: OriginalInstallationLock;
    consume?: boolean;
  },
): Promise<void>;
export function assertOriginalInstallerCustody(
  grant: OriginalInstallerGrant,
  input: { root: string; custody: OriginalInstallationLock },
): Promise<void>;
