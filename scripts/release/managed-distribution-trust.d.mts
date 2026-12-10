import type { ApprovedReleaseCatalog } from "./catalog.mjs";

export class ManagedDistributionTrust {
  #private;
  private constructor();
  static read(): Promise<ManagedDistributionTrust>;
  catalogAt(directory: string): ApprovedReleaseCatalog;
  assertCurrent(): Promise<void>;
}

export function sourceForCatalog(catalog: ApprovedReleaseCatalog): ManagedDistributionTrust | undefined;
