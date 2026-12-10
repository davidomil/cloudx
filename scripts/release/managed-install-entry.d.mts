export function runManagedFirstInstall(): Promise<Readonly<{
  transfer: Readonly<import("./installation-lock.mjs").BootstrapReference>;
  phase: "prepared";
}>>;
