import type { ReleaseJournal } from "./journal.mjs";
import type { ArtifactStore } from "./artifact-store.mjs";
import type { Entrypoint } from "./manifest.mjs";
export interface RoleLaunchReference {
  operationId: string;
  role: string;
  allocationId: string;
}
export interface RoleAllocation {
  schema: 1;
  allocationId: string;
  allocationDigest: string;
  hostInstanceId: string;
  operationId: string;
  attempt: string;
  role: string;
  generation: number;
  manifestDigest: string;
  componentDigest: string;
  components: string[];
  componentDirectories: string[];
  entrypoint: Entrypoint;
  interpreter: Entrypoint;
  bootstrap: Entrypoint;
  command: string;
  args: string[];
  entry: string;
  endpoint: string;
  lifecycleEndpoint: string;
  assetsDirectory: string;
  observationHost: string;
  configurationDigest: string;
  stage: "accepted" | "dispatched" | "live" | "unknown";
}
export interface RoleObservation {
  generation: number;
  manifestDigest: string;
  componentDigest: string;
  launchRef: RoleLaunchReference;
  hostInstanceId: string;
  allocationDigest: string;
  components: string[];
  endpoint: string;
  instanceId: string;
  executionId: string;
  endpointIdentity: {
    device: number;
    inode: number;
    uid: number;
    socketInode: string;
  };
  owner: { pid: number; identity: string };
}
export class OriginalRoleLaunches {
  constructor(options: {
    journal: ReleaseJournal;
    store: ArtifactStore;
    hostInstanceId: string;
    configurations?: Record<
      string,
      {
        endpoint: string;
        env: Record<string, string>;
        assets: { componentId: string; path: string };
      }
    >;
  });
  launch(operationId: string, role: string): Promise<RoleObservation>;
  observe(
    reference: RoleLaunchReference | RoleAllocation,
  ): Promise<RoleObservation>;
}
export function readRoleJson(
  endpoint: string,
  pathname: string,
  host?: string,
): Promise<any>;
