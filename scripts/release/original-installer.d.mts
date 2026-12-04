import type { OriginalInstallationLock } from "./installation-lock.mjs";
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
  }): Promise<{
    grant: OriginalInstallerGrant;
    custody: OriginalInstallationLock;
  }>;
}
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
