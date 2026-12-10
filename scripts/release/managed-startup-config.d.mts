import type { HostStartupConfiguration } from "./host-entry.mjs";

export interface ManagedStartupConfiguration {
  readonly schema: 2;
  readonly seedDirectory: string;
  readonly host: Omit<HostStartupConfiguration, "trustedKeys" | "executionProfile">;
  readonly firstInstall: {
    readonly operationId: string;
    readonly domains: string[];
    readonly selection: { readonly digest: string };
  };
}
export function parseManagedStartupConfiguration(value: unknown): ManagedStartupConfiguration;
export class ManagedStartupConfig {
  #private;
  private constructor();
  static read(file: string): Promise<ManagedStartupConfig>;
  readonly file: string;
  readonly configuration: ManagedStartupConfiguration;
  readonly bootTargetDigest: string;
  readonly ingress: Omit<HostStartupConfiguration["ingress"], "tls"> & { tls?: { key: Buffer; cert: Buffer } };
  assertCurrent(): Promise<void>;
}
