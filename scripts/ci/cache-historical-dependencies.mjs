import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const historicalDependencyPackages = [
  "@isaacs/fs-minipass@4.0.1",
  "@vitest/coverage-v8@4.1.6",
  "@vitest/expect@4.1.6",
  "@vitest/mocker@4.1.6",
  "@vitest/pretty-format@4.1.6",
  "@vitest/runner@4.1.6",
  "@vitest/snapshot@4.1.6",
  "@vitest/spy@4.1.6",
  "@vitest/utils@4.1.6",
  "brace-expansion@5.0.9",
  "chownr@3.0.0",
  "cross-spawn@7.0.6",
  "dompurify@3.4.11",
  "fast-uri@3.1.7",
  "fast-uri@4.1.4",
  "fastify@5.10.0",
  "minizlib@3.1.0",
  "process-warning@5.0.0",
  "semver@7.8.0",
  "smol-toml@1.7.0",
  "smol-toml@1.7.1",
  "source-map-js@1.2.1",
  "tar@7.5.22",
  "undici@7.29.1",
  "vite@8.1.4",
  "vitest@4.1.6",
  "ws@8.21.0",
  "yallist@5.0.0",
];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  execFileSync("npm", ["cache", "add", ...historicalDependencyPackages], {
    stdio: "inherit",
    timeout: 120_000,
  });
