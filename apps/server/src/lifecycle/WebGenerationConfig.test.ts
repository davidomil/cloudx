import { describe, expect, it } from "vitest";
import {
  loadWebGenerationConfig,
  readRuntimeSelection,
} from "./WebGenerationConfig.js";

const digest = "a".repeat(64);
const env = {
  CLOUDX_RELEASE_ROOT: "/installation",
  CLOUDX_RELEASE_GENERATION: "2",
  CLOUDX_RELEASE_MANIFEST_DIGEST: `sha256:${digest}`,
  CLOUDX_LIFECYCLE_SOCKET: "/private/lifecycle.sock",
  CLOUDX_WEB_SOCKET: "/private/web.sock",
  CLOUDX_WEB_DIST_DIR: "/artifacts/web",
  CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example,http://127.0.0.1:3001",
};

describe("standalone web generation configuration", () => {
  it("requires explicit immutable identity, installation root and private endpoints", () => {
    expect(loadWebGenerationConfig(env)).toEqual({
      root: "/installation",
      generation: "2",
      manifestDigest: digest,
      lifecycleSocketPath: "/private/lifecycle.sock",
      socketPath: "/private/web.sock",
      webDistDir: "/artifacts/web",
      trustedOrigins: ["https://cloudx.example", "http://127.0.0.1:3001"],
    });
    for (const key of Object.keys(env))
      expect(() => loadWebGenerationConfig({ ...env, [key]: "" })).toThrow();
    expect(() =>
      loadWebGenerationConfig({ ...env, CLOUDX_RELEASE_ROOT: "relative" }),
    ).toThrow("absolute");
    expect(() =>
      loadWebGenerationConfig({
        ...env,
        CLOUDX_TRUSTED_ORIGINS: "https://cloudx.example/path",
      }),
    ).toThrow("origin");
  });

  it("reads independently retained component references without assigning the global generation to them", async () => {
    const journal = {
      readActive: async () => ({
        generation: 9,
        runtimes: {
          web: { generation: 9, manifestDigest: `sha256:${digest}` },
          lifecycle: {
            generation: 3,
            manifestDigest: `sha256:${"b".repeat(64)}`,
          },
        },
      }),
    };
    expect(await readRuntimeSelection(journal)).toEqual({
      web: { generation: "9", manifestDigest: digest },
      lifecycle: { generation: "3", manifestDigest: "b".repeat(64) },
    });
  });

  it("rejects missing or malformed role references instead of manufacturing legacy provenance", async () => {
    expect(
      await readRuntimeSelection({ readActive: async () => null }),
    ).toBeNull();
    for (const active of [
      { generation: 9 },
      { runtimes: { web: { generation: 1, manifestDigest: digest } } },
      {
        runtimes: {
          web: { manifestDigest: digest },
          lifecycle: { generation: 1, manifestDigest: digest },
        },
      },
    ])
      await expect(
        readRuntimeSelection({ readActive: async () => active }),
      ).rejects.toThrow();
  });
});
