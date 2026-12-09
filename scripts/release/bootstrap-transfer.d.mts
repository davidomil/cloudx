import type { InstallationOwner } from "./release-owner.mjs";
import type { ReleaseJournal, OriginalLockIdentity } from "./journal.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { OriginalRoleLaunches } from "./role-launches.mjs";
import type {
  SystemdOriginalPlacement,
  OriginalManagerScope,
} from "./systemd-original-placement.mjs";
import type {
  BootstrapReference,
  OriginalInstallationLock,
} from "./installation-lock.mjs";
export {
  OriginalInstallationLock,
  assertOriginalLockReceipt,
} from "./installation-lock.mjs";
export class BootstrapTransfer {
  constructor(input: {
    journal: ReleaseJournal;
    owner: InstallationOwner;
    store: ArtifactStore;
    placement: SystemdOriginalPlacement;
    custody: OriginalInstallationLock;
    launches: OriginalRoleLaunches;
  });
  reserve(
    input: Parameters<InstallationOwner["reserveBootstrapTransfer"]>[0],
  ): ReturnType<InstallationOwner["reserveBootstrapTransfer"]>;
  start(
    reference: BootstrapReference,
    input: {
      stopScopes: [OriginalManagerScope, OriginalManagerScope];
      signal: AbortSignal;
    },
  ): Promise<Readonly<OriginalLockIdentity>>;
  delegate(reference: BootstrapReference): Promise<unknown>;
}
