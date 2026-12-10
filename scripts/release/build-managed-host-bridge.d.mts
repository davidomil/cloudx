export function buildManagedHostBridge(input: {
  compiler: string;
  nodeIncludeDirectory: string;
  outputDirectory: string;
  pkgConfig: string;
}): Promise<{
  file: string;
  digest: string;
  nodeApi: 8;
  nativeContract: "cloudx-managed-host-bridge-v2";
  nativeExports: ["observeSelf", "observeService", "claimMain", "restrictNotifications", "waitParentRetirement",
    "ready", "runtimeDependencies", "placeSelfScope", "observeSelfScope", "observeRoleScope"];
  platform: string;
  architecture: string;
  systemdVersion: string;
  compilerVersion: string;
  inputs: Record<string, string>;
  arguments: string[];
  runtimeDependencies: string[];
}>;
