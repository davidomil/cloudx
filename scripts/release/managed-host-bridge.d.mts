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

export interface ManagedHostABIAuthority {
  verifyLoaded(dependencies: Record<string, string>): Promise<void>;
  assertCurrent(): Promise<void>;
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
  ready(): Promise<ManagedHostService>;
}
