export function startReleaseHost(
  configurationFile: string,
): Promise<import("./host.mjs").ReleaseHost>;

export function startFreshReleaseHost(
  configurationFile: string,
  input: { domains: string[] },
): Promise<import("./host.mjs").ReleaseHost>;
