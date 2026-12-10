import fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webRoleAllocation } from "./fixtures/WebRoleAllocation.js";
import { startReleaseRole } from "./web-generation.js";

const environment = {
  CLOUDX_RELEASE_ROOT: "/installation",
  CLOUDX_RELEASE_GENERATION: "2",
  CLOUDX_RELEASE_MANIFEST_DIGEST: `sha256:${"a".repeat(64)}`,
  CLOUDX_LIFECYCLE_SOCKET: "/private/lifecycle.sock",
  CLOUDX_WEB_SOCKET: "/private/web.sock",
  CLOUDX_WEB_DIST_DIR: "/artifacts/web/public",
  CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example",
};

const allocation = webRoleAllocation();

beforeEach(() => {
  for (const [name, value] of Object.entries(environment))
    vi.stubEnv(name, value);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ["CLOUDX_RELEASE_ROOT", "/another-installation"],
  ["CLOUDX_LIFECYCLE_SOCKET", "/private/another-lifecycle.sock"],
  ["CLOUDX_WEB_DIST_DIR", "/artifacts/another-web/public"],
  ["CLOUDX_WEB_SOCKET", "/private/another-web.sock"],
  ["CLOUDX_RELEASE_GENERATION", "3"],
  ["CLOUDX_RELEASE_MANIFEST_DIGEST", `sha256:${"e".repeat(64)}`],
])(
  "refuses changed %s before probing an unallocated path",
  async (name, value) => {
    const probe = vi
      .spyOn(fs, "lstat")
      .mockRejectedValue(new Error("Unexpected filesystem probe."));
    vi.stubEnv(name, value);

    await expect(startReleaseRole(allocation)).rejects.toThrow(
      "original host allocation",
    );
    expect(probe).not.toHaveBeenCalled();
  },
);

it("refuses a non-web allocation before probing its filesystem", async () => {
  const probe = vi
    .spyOn(fs, "lstat")
    .mockRejectedValue(new Error("Unexpected filesystem probe."));

  await expect(
    startReleaseRole({ ...allocation, role: "lifecycle" }),
  ).rejects.toThrow("original host allocation");
  expect(probe).not.toHaveBeenCalled();
});

it.each(["assetsDirectory", "lifecycleEndpoint"] as const)(
  "refuses an allocation without its original %s",
  async (field) => {
    const probe = vi
      .spyOn(fs, "lstat")
      .mockRejectedValue(new Error("Unexpected filesystem probe."));

    await expect(
      startReleaseRole({ ...allocation, [field]: undefined }),
    ).rejects.toThrow("original host allocation");
    expect(probe).not.toHaveBeenCalled();
  },
);

it("checks the real installation only after every configured allocation path matches", async () => {
  const failure = new Error("Original installation probe.");
  const probe = vi.spyOn(fs, "lstat").mockRejectedValue(failure);

  await expect(startReleaseRole(allocation)).rejects.toBe(failure);
  expect(probe).toHaveBeenCalledExactlyOnceWith(allocation.installationRoot);
});
