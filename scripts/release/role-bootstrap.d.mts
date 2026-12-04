export function runRoleBootstrap(parent?: NodeJS.Process): Promise<{
  admit?(): Promise<void>;
  identity(): import("../../apps/server/src/lifecycle/LifecycleRuntime.js").RuntimeIdentity;
}>;
