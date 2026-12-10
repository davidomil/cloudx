import { loadConfig } from "./config.js";
import { ReleaseJournal } from "../../../scripts/release/journal.mjs";
import { assertRoleOwnership, assertRoleSelection } from "../../../scripts/release/role-launches.mjs";
import type { RoleAllocation } from "../../../scripts/release/role-launches.mjs";
import { startLifecycleServer } from "./lifecycle/LifecycleServer.js";
import { LifecycleRuntime } from "./lifecycle/LifecycleRuntime.js";
import { readRuntimeSelection } from "./lifecycle/WebGenerationConfig.js";
import { ProcessShutdownController } from "./lifecycle/ProcessShutdownController.js";
import { OriginalApplicationDependencyClient } from "../../../scripts/release/application-dependency-channel.mjs";

/** The selected child starts with identity only. Domain construction waits for ownership admission. */
export async function startReleaseRole(allocation: RoleAllocation, services: { applicationDependencies: OriginalApplicationDependencyClient }) {
  if (allocation.role !== "lifecycle") throw new Error("A lifecycle launch allocation is required.");
  if (!(services?.applicationDependencies instanceof OriginalApplicationDependencyClient) ||
    Object.getPrototypeOf(services.applicationDependencies) !== OriginalApplicationDependencyClient.prototype)
    throw new Error("The lifecycle requires its original receiving-dependency client.");
  const root = process.env.CLOUDX_RELEASE_ROOT;
  if (!root || root !== allocation.installationRoot || process.env.CLOUDX_LIFECYCLE_SOCKET !== allocation.endpoint)
    throw new Error("Lifecycle configuration differs from its original allocation.");
  const journal = new ReleaseJournal(root);
  const assertOriginal = async (admission: boolean) => {
    journal.readExisting(state => {
      const stored = (state.operations[allocation.operationId]?.roleLaunches as Record<string, RoleAllocation & {
        custody?: { hostInstanceId: string }; execution?: { pid: number };
      }> | undefined)?.lifecycle;
      if (stored?.allocationDigest !== allocation.allocationDigest || stored.execution?.pid !== process.pid)
        throw new Error("Lifecycle construction requires its exact original parent execution.");
      const owner = stored.custody?.hostInstanceId ?? allocation.hostInstanceId;
      (admission ? assertRoleOwnership : assertRoleSelection)(state, allocation, owner);
    });
  };
  await assertOriginal(false);
  const binding = {
    generation: String(allocation.generation),
    manifestDigest: allocation.manifestDigest.replace(/^sha256:/u, ""),
    readSelection: () => readRuntimeSelection(journal),
    assertOwnership: () => assertOriginal(true),
    settle: async () => { throw new Error("Original lifecycle writer settlement is unavailable."); },
    applicationJournal: journal,
    applicationDependencies: services.applicationDependencies,
  };
  const runtime = new LifecycleRuntime(binding);
  let admitting: Promise<void> | undefined;
  return {
    identity: () => runtime.identity(),
    admit() {
      if (admitting) return Promise.reject(new Error("Original lifecycle admission cannot be replayed."));
      admitting = (async () => {
        await assertOriginal(true);
        const owner = await startLifecycleServer(loadConfig(), { ...binding, runtime, socketPath: allocation.endpoint });
        try {
          await runtime.openAdmission();
        } catch (failure) {
          try { await owner.app.close(); }
          catch (cleanup) { throw new AggregateError([failure, cleanup], "Lifecycle admission and owned app cleanup failed.", { cause: failure }); }
          throw failure;
        }
        const shutdown = new ProcessShutdownController(() => owner.app.close(), process, error => {
          console.error("Lifecycle shutdown failed.", error);
          process.exitCode = 1;
        });
        shutdown.start();
      })();
      return admitting;
    },
  };
}
