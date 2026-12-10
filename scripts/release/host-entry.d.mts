type HostOptions = Parameters<typeof import("./host.mjs").createReleaseHost>[0];

export type HostStartupConfiguration = Required<
  Pick<
    HostOptions,
    | "root"
    | "socketPath"
    | "approvalDirectory"
    | "trustedKeys"
    | "executionProfile"
    | "roleConfigurations"
  >
> & {
  ingress: Omit<NonNullable<HostOptions["ingress"]>, "tls"> & {
    tls?: { keyFile: string; certFile: string };
  };
};

export function startReleaseHost(
  configurationFile: string,
  originalAllocation: NonNullable<
    Parameters<
      typeof import("./host.mjs").createReleaseHost
    >[0]["originalAllocation"]
  >,
): Promise<import("./host.mjs").ReleaseHost>;

export function startFreshReleaseHost(
  configurationFile: string,
  input: { domains: string[] },
): Promise<import("./host.mjs").ReleaseHost>;

export function installRelease(
  configurationFile: string,
  input: {
    domains: string[];
    operationId: string;
    selection: { channel: string } | { digest: string };
  },
): Promise<import("./journal.mjs").ActiveGeneration>;

export function startReleaseHostCommand(
  args: readonly string[],
): Promise<import("./host.mjs").ReleaseHost>;
export function startReceivedReleaseHost(
  configurationFile: string,
): Promise<import("./host.mjs").ReleaseHost>;
