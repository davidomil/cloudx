import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps lifecycle domain services out of the standalone web entry dependency closure", async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("../../../../", import.meta.url)),
    entryPoints: ["apps/server/src/web-generation.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    metafile: true,
    write: false,
  });
  const inputs = Object.keys(result.metafile.inputs);
  const webModules = [
    "apps/server/src/web-generation.ts",
    "apps/server/src/lifecycle/WebGeneration.ts",
    "apps/server/src/lifecycle/WebGenerationConfig.ts",
    "apps/server/src/lifecycle/ProcessShutdownController.ts",
    "apps/server/src/lifecycle/RuntimeIdentity.ts",
  ];
  expect(
    inputs.filter(
      (input) => input.startsWith("apps/server/src/") && !webModules.includes(input),
    ),
  ).toEqual([]);
  expect(inputs).toEqual(expect.arrayContaining(webModules));
});
