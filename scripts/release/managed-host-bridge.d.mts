export interface ManagedHostSelf {
  pid: number;
  parentPID: number;
  uid: number;
  bootId: string;
  startTime: string;
  controlGroup: string;
  executable: string;
  pidNamespace: string;
  mountNamespace: string;
  networkNamespace: string;
}

export interface ManagedHostService {
  self: ManagedHostSelf;
  manager: { pid: number; uid: number; uniqueName: string; version: string; startTime: string; executable: string };
  unit: {
    id: string;
    invocationId: string;
    controlGroup: string;
    activeState: string;
    subState: string;
    notifyAccess: string;
    mainPID: number;
  };
}

export interface ManagedHostABIRequest {
  file: string;
  digest: string;
  platform: string;
  architecture: string;
  nodeApi: 8;
  dependencies: string[];
}

export interface SelfScopeRequest {
  allocationId: string;
  role: "web" | "lifecycle" | "broker";
}
export interface ManagedSelfScopeObservation {
  self: ManagedHostSelf;
  manager: ManagedHostService["manager"];
  origin: {
    unit: string;
    invocationId: string;
    controlGroup: string;
    parentPID: number;
    parentStartTime: string;
  };
  scope: {
    unit: string;
    invocationId: string;
    controlGroup: string;
    activeState: "active";
    subState: "running";
    killMode: "control-group";
    sendSIGKILL: true;
    device: string;
    inode: string;
  };
}

export interface ManagedHostABIAuthority {
  verifyLoaded(dependencies: Record<string, string>): Promise<void>;
  assertCurrent(): Promise<void>;
}

export interface ManagedRoleScopeObservation {
  host: ManagedHostService;
  scope: ManagedSelfScopeObservation["scope"];
}

export class ManagedHostNativeBridge {
  #private;
  constructor(configuration?: {
    file: string;
    digest: string;
    verifyHostABI(request: ManagedHostABIRequest): Promise<ManagedHostABIAuthority>;
  });
  observeSelf(): Promise<ManagedHostSelf>;
  observeService(): Promise<ManagedHostService>;
  claimMain(): Promise<ManagedHostService>;
  restrictNotifications(): Promise<ManagedHostService>;
  waitParentRetirement(): Promise<ManagedHostService>;
  ready(): Promise<ManagedHostService>;
  placeSelfScope(request: SelfScopeRequest): Promise<ManagedSelfScopeObservation>;
  observeSelfScope(): Promise<ManagedSelfScopeObservation>;
  observeRoleScope(request: SelfScopeRequest): Promise<ManagedRoleScopeObservation>;
}
