export function runRoleBootstrap(startup: import("./managed-role-startup.mjs").ManagedRoleStartup): Promise<{
  admit?(): Promise<void>;
  identity(): import("../../apps/server/src/lifecycle/RuntimeIdentity.js").RuntimeIdentity;
}>;
export function runPublisherRoleBootstrap(parent?: NodeJS.Process): Promise<{
  admit?(): Promise<void>;
  identity(): import("../../apps/server/src/lifecycle/RuntimeIdentity.js").RuntimeIdentity;
}>;
export interface OriginalBrokerServices {
  brokerCredentialPrograms: import("./original-broker-credential-programs.mjs").OriginalBrokerCredentialPrograms;
}
