import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createReleaseHost, createFreshReleaseHost } from "./host.mjs";
import { assert } from "./manifest.mjs";

/** Explicit installation startup. It neither discovers nor adopts an existing role process. */
async function readHostConfiguration(configurationFile) {
  assert(
    typeof configurationFile === "string" &&
      path.isAbsolute(configurationFile) &&
      (await fs.realpath(configurationFile)) === configurationFile,
    "Use an exact absolute host configuration path without symbolic links.",
  );
  const file = await fs.open(
    configurationFile,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let config;
  try {
    const info = await file.stat();
    assert(
      info.isFile() &&
        info.uid === process.getuid() &&
        info.nlink === 1 &&
        (info.mode & 0o777) === 0o600 &&
        info.size <= 65536,
      "Host configuration must be a bounded private owned regular file.",
    );
    try {
      config = JSON.parse(await file.readFile("utf8"));
    } catch {
      throw new Error("Host configuration must be valid JSON.");
    }
  } finally {
    await file.close();
  }
  const fields = [
    "root",
    "socketPath",
    "approvalDirectory",
    "trustedKeys",
    "executionProfile",
    "roleConfigurations",
    "ingress",
  ];
  assert(
    config &&
      Object.getPrototypeOf(config) === Object.prototype &&
      Object.keys(config).every((name) => fields.includes(name)) &&
      fields.every((name) => Object.hasOwn(config, name)),
    "The original host requires its explicit closed installation configuration.",
  );
  assert(
    config.ingress &&
      Object.getPrototypeOf(config.ingress) === Object.prototype,
    "An explicit ingress configuration is required.",
  );
  assert(
    !config.ingress.tls,
    "TLS key bytes must be supplied through the original in-process host composition; JSON startup cannot carry private key material.",
  );
  return config;
}

export async function startReleaseHost(configurationFile) {
  return createReleaseHost(
    await readHostConfiguration(configurationFile),
  ).listen();
}

/** A caller must supply explicit new domain identities; existing roots refuse allocation. */
export async function startFreshReleaseHost(configurationFile, { domains }) {
  const host = await createFreshReleaseHost(
    await readHostConfiguration(configurationFile),
    { domains },
  );
  return host.listen();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [configurationFile, ...extra] = process.argv.slice(2);
    assert(
      extra.length === 0,
      "Usage: host-entry.mjs <private host configuration>",
    );
    const host = await startReleaseHost(configurationFile);
    let closing;
    const close = () => {
      closing ??= host.close().catch((error) => {
        console.error("Release host shutdown failed.", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  } catch {
    console.error(
      "Release host startup refused. Check the private installation configuration and original ownership.",
    );
    process.exitCode = 1;
  }
}
