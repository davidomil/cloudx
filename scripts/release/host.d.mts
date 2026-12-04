import type { ApprovedReleaseCatalog } from "./catalog.mjs";
import type { InstallationOwner } from "./release-owner.mjs";
import type { ReleaseJournal } from "./journal.mjs";
type InstallationOptions = ConstructorParameters<typeof InstallationOwner>[0];
export function createReleaseHost(options: {
  root: string;
  socketPath: string;
  approvalDirectory: string;
  trustedKeys: Record<string, string>;
  executionProfile: import("./validation.mjs").CandidateExecutionProfile;
  managerIO?: import("./systemd-candidate-manager.mjs").CandidateManagerIO;
  allowLocalSources?: boolean;
  accountStore?: {
    bindInstallationOwner(owner: InstallationOwner): void;
    assertConversationContextServiceGrant(
      grant: unknown,
      scope:
        | import("./provider-state.mjs").ServiceQueryInput
        | import("./provider-state.mjs").ServiceQueryScope,
    ): void;
  };
  serviceRuntime?: InstallationOptions["serviceRuntime"];
  accountAuthorityCheckpointSource?: InstallationOptions["accountAuthorityCheckpointSource"];
  approvedTargetSource?: InstallationOptions["approvedTargetSource"];
}): ReleaseHost;
export class ReleaseHost {
  owner: InstallationOwner;
  constructor(options: {
    root: string;
    socketPath: string;
    journal: ReleaseJournal;
    owner: InstallationOwner;
    catalog: ApprovedReleaseCatalog;
  });
  listen(): Promise<this>;
  close(): Promise<void>;
  status(): Promise<object>;
}
export function requestReleaseHost(
  socketPath: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ statusCode: number; body: unknown }>;
