import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it.each([
  ["apps/server/src/lifecycle-generation.ts", false],
  ["apps/server/src/index.ts", true],
] as const)("keeps checkout build capture at its actual entrypoint: %s", async (entrypoint, capturesBuild) => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("../../../../", import.meta.url)),
    entryPoints: [entrypoint],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    treeShaking: false,
    ignoreAnnotations: true,
    metafile: true,
    write: false,
    logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs).toContain("apps/server/src/server.ts");
  expect(inputs.includes("apps/server/src/system/RuntimeBuild.ts")).toBe(capturesBuild);
});
