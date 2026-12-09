import fs from "node:fs/promises";
import path from "node:path";
import { ReleaseJournal } from "../../../scripts/release/journal.mjs";
import { buildWebGeneration } from "./lifecycle/WebGeneration.js";
import {
  loadWebGenerationConfig,
  readRuntimeSelection,
} from "./lifecycle/WebGenerationConfig.js";
import { ProcessShutdownController } from "./lifecycle/ProcessShutdownController.js";
import type { RuntimeIdentity } from "./lifecycle/LifecycleRuntime.js";
import type { RoleAllocation } from "../../../scripts/release/role-launches.mjs";

/** The approved bootstrap calls this after the original parent accepted this exact allocation. */
export async function startReleaseRole(allocation: RoleAllocation) {
  const config = loadWebGenerationConfig();
  if (
    allocation.role !== "web" ||
    config.root !== allocation.installationRoot ||
    config.socketPath !== allocation.endpoint ||
    config.lifecycleSocketPath !== allocation.lifecycleEndpoint ||
    config.webDistDir !== allocation.assetsDirectory ||
    config.generation !== String(allocation.generation) ||
    config.manifestDigest !== allocation.manifestDigest.replace(/^sha256:/u, "")
  )
    throw new Error(
      "Web configuration differs from the original host allocation.",
    );
  for (const directory of [config.root, path.dirname(config.socketPath)]) {
    const info = await fs.lstat(directory);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid!() ||
      (info.mode & 0o777) !== 0o700 ||
      (await fs.realpath(directory)) !== directory
    )
      throw new Error(
        "Web generation listeners require existing private owned installation directories.",
      );
  }
  const journal = new ReleaseJournal(config.root);
  const app = await buildWebGeneration({
    ...config,
    readSelection: () => readRuntimeSelection(journal),
    applicationJournal: journal,
  });
  const shutdown = new ProcessShutdownController(
    () => app.close(),
    process,
    (error) => {
      console.error("Web generation shutdown failed.", error);
      process.exitCode = 1;
    },
  );
  shutdown.start();
  try {
    await app.listen({ path: config.socketPath });
    await fs.chmod(config.socketPath, 0o600);
  } catch (error) {
    shutdown.dispose();
    await app.close();
    throw error;
  }
  return {
    identity: () =>
      (app as typeof app & { releaseIdentity: RuntimeIdentity })
        .releaseIdentity,
  };
}
