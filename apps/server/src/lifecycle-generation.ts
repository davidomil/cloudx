import { loadConfig } from "./config.js";
import { ReleaseJournal } from "../../../scripts/release/journal.mjs";
import type { RoleAllocation } from "../../../scripts/release/role-launches.mjs";
import { startLifecycleServer } from "./lifecycle/LifecycleServer.js";
import { readRuntimeSelection } from "./lifecycle/WebGenerationConfig.js";
import { ProcessShutdownController } from "./lifecycle/ProcessShutdownController.js";

/** Domain composition is reachable only from the original selected role bootstrap. */
export async function startReleaseRole(allocation: RoleAllocation) {
  if (allocation.role !== "lifecycle")
    throw new Error("A lifecycle launch allocation is required.");
  const root = process.env.CLOUDX_RELEASE_ROOT;
  if (!root) throw new Error("The original installation root is required.");
  const journal = new ReleaseJournal(root);
  const owner = await startLifecycleServer(loadConfig(), {
    generation: String(allocation.generation),
    manifestDigest: allocation.manifestDigest.replace(/^sha256:/u, ""),
    socketPath: allocation.endpoint,
    readSelection: () => readRuntimeSelection(journal),
    // Local disposal cannot manufacture the missing writer/effect settlement proof.
    settle: async () => {
      throw new Error("Original lifecycle writer settlement is unavailable.");
    },
  });
  new ProcessShutdownController(
    () => owner.app.close(),
    process,
    (error) => {
      console.error("Lifecycle shutdown failed.", error);
      process.exitCode = 1;
    },
  ).start();
  return { identity: () => owner.runtime.identity() };
}
