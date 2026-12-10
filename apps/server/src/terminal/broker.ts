import { loadConfig } from "../config.js";
import { NodePtyTerminalProcessFactory } from "./NodePtyTerminalProcess.js";
import { TerminalBroker } from "./TerminalBroker.js";
import { terminalSocketPath } from "./TerminalBrokerProtocol.js";
import { runtimeIdentity } from "../lifecycle/RuntimeIdentity.js";
import { ProcessShutdownController } from "../lifecycle/ProcessShutdownController.js";
import { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertRoleOwnership, assertRoleSelection } from "../../../../scripts/release/role-launches.mjs";
import type { RoleAllocation } from "../../../../scripts/release/role-launches.mjs";
import { OriginalBrokerCredentialPrograms } from "../../../../scripts/release/original-broker-credential-programs.mjs";
import type { OriginalBrokerServices } from "../../../../scripts/release/role-bootstrap.mjs";

/** No standalone start or saved labels can adopt a broker as an installation writer. */
export async function startReleaseRole(allocation: RoleAllocation, services: OriginalBrokerServices) {
  const programs = services?.brokerCredentialPrograms;
  if (!programs || Object.getPrototypeOf(programs) !== OriginalBrokerCredentialPrograms.prototype)
    throw new Error("Broker startup requires its original captured credential program source.");
  OriginalBrokerCredentialPrograms.prototype.assertAllocation.call(programs, allocation);
  const root = process.env.CLOUDX_RELEASE_ROOT;
  if (allocation.role !== "broker" || !root || root !== allocation.installationRoot ||
    process.env.CLOUDX_BROKER_SOCKET !== allocation.endpoint)
    throw new Error("Broker configuration differs from its original allocation.");
  const journal = new ReleaseJournal(root);
  const assertOriginal = async (admission: boolean) => {
    const state = await journal.read();
    const stored = (state.operations[allocation.operationId]?.roleLaunches as Record<string, RoleAllocation & {
      custody?: { hostInstanceId: string }; execution?: { pid: number };
    }> | undefined)?.broker;
    if (stored?.allocationDigest !== allocation.allocationDigest || stored.execution?.pid !== process.pid)
      throw new Error("Broker startup requires its exact original parent execution.");
    (admission ? assertRoleOwnership : assertRoleSelection)(state, allocation,
      stored.custody?.hostInstanceId ?? allocation.hostInstanceId);
  };
  await assertOriginal(false);
  const processBinding = runtimeIdentity("broker", { generation: String(allocation.generation),
    manifestDigest: allocation.manifestDigest.replace(/^sha256:/u, "") });
  const config = loadConfig();
  if (terminalSocketPath(config.dataDir) !== allocation.endpoint)
    throw new Error("The broker endpoint must be its exact selected data socket.");
  // Construction allocates its original identity and an unbound server; start and producer admission stay closed.
  const broker = new TerminalBroker(allocation.endpoint, NodePtyTerminalProcessFactory.managed(programs), config.terminalReplayBytes,
    { passive: true });
  let admitting: Promise<void> | undefined;
  return {
    identity: () => ({ ...processBinding, instanceId: broker.identity().instanceId,
      admission: broker.identity().admissionOpen ? "active" : "passive" }),
    admit() {
      if (admitting) return Promise.reject(new Error("Original broker admission cannot be replayed."));
      admitting = (async () => {
        await assertOriginal(true);
        try {
          await broker.start();
          await assertOriginal(true);
          broker.activateAdmission();
        } catch (failure) {
          try { await broker.stop(); }
          catch (cleanup) { throw new AggregateError([failure, cleanup], "Broker admission and owned startup cleanup failed.", { cause: failure }); }
          throw failure;
        }
        new ProcessShutdownController(() => broker.stop(), process, error => {
          console.error("Broker shutdown failed.", error);
          process.exitCode = 1;
        }).start();
      })();
      return admitting;
    },
  };
}
