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

export function startReleaseHostCommand(
  args: readonly string[],
): Promise<import("./host.mjs").ReleaseHost>;
export function startReceivedReleaseHost(
  configurationFile: string,
): Promise<import("./host.mjs").ReleaseHost>;
