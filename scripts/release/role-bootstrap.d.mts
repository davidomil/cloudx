export function runRoleBootstrap(parent?: NodeJS.Process): Promise<{
  identity(): import("../../apps/server/src/lifecycle/LifecycleRuntime.js").RuntimeIdentity;
}>;
