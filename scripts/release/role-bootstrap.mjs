import { pathToFileURL } from "node:url";
import originalProcess from "node:process";
import { processIdentity } from "./process-identity.mjs";
import { assert, canonicalJson } from "./manifest.mjs";
import { installRoleImportBoundary } from "./role-imports.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { assertRoleSelection, assertRoleOwnership } from "./role-launches.mjs";
import { RoleCustodyChannel, assertCustodyOffer } from "./role-custody.mjs";
import { OriginalApplicationDependencyClient } from "./application-dependency-channel.mjs";
import { ManagedRoleStartup } from "./managed-role-startup.mjs";

function custodyCheckpoint(state) {
  const transfer = state.handoffs["original-bootstrap"];
  return {
    transfer,
    active: state.active,
    operation: state.operations[transfer?.operationId],
  };
}
function assertCustodyCheckpoint(state, checkpoint) {
  assert(canonicalJson(custodyCheckpoint(state)) === canonicalJson(checkpoint),
    "Original role custody phase, complete transfer, active selection or pending operation changed during its response.");
}

/** Called only by the exact interpreter/bootstrap command accepted by the original parent. */
export async function runRoleBootstrap(startup) {
  assert(arguments.length === 1 && Object.getPrototypeOf(startup) === ManagedRoleStartup.prototype,
    "Role startup requires the actual privately captured managed source, not a supplied parent.");
  ManagedRoleStartup.prototype.assertOriginal.call(startup);
  return startRoleBootstrap(originalProcess, startup);
}

export function runPublisherRoleBootstrap(parent = originalProcess) {
  return startRoleBootstrap(parent);
}

async function startRoleBootstrap(parent, managedStartup) {
  assert(
    typeof parent.send === "function" && parent.connected,
    "Role startup requires its original parent IPC channel.",
  );
  let originalChannelLost = false;
  let rejectAdmission;
  let receiveMessage;
  let controlMessage;
  let runtime;
  let custody;
  let controlFault;
  const disconnected = () => {
    originalChannelLost = true;
    rejectAdmission?.(
      new Error("Original parent disconnected before role admission."),
    );
  };
  const assertOriginalChannel = () => {
    if (managedStartup) ManagedRoleStartup.prototype.assertOriginal.call(managedStartup);
    assert(
      !originalChannelLost && parent.connected,
      "Original parent disconnected during role startup; retain ownership.",
    );
  };
  parent.once("disconnect", disconnected);
  try {
    const message = managedStartup ? { type: "cloudx-role-start", ...await ManagedRoleStartup.prototype.receive.call(managedStartup) } : await new Promise((resolve, reject) => {
      rejectAdmission = reject;
      receiveMessage = resolve;
      parent.once("message", receiveMessage);
    });
    rejectAdmission = undefined;
    assertOriginalChannel();
    assert(
      message?.type === "cloudx-role-start" &&
        message.execution?.pid === parent.pid,
      "Original role invocation does not match this bootstrap.",
    );
    const observedIdentity = await processIdentity(parent.pid);
    assertOriginalChannel();
    assert(
      message.execution.identity === observedIdentity,
      "Original role invocation does not match this bootstrap.",
    );
    const allocation = message.allocation;
    assert(
      allocation?.schema === 1 &&
        ["web", "lifecycle", "broker"].includes(allocation.role) &&
        typeof allocation.entry === "string" &&
        allocation.entry.startsWith("/") &&
        typeof allocation.allocationDigest === "string",
      "Unsupported original role allocation.",
    );
    const brokerCredentialPrograms = allocation.role === "broker" && managedStartup
      ? ManagedRoleStartup.prototype.originalBrokerPrograms.call(managedStartup) : undefined;
    assert(allocation.role !== "broker" || brokerCredentialPrograms,
      "Broker startup requires its captured original imported-process source, not a supplied parent.");
    const journal = allocation.installationRoot
      ? new ReleaseJournal(allocation.installationRoot)
      : null;
    if (allocation.role !== "web") {
      assert(
        journal,
        "Original writer bootstrap requires its installation journal.",
      );
      journal.readExisting((state) =>
        assertRoleSelection(state, allocation, allocation.hostInstanceId),
      );
      assertOriginalChannel();
    }
    if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
    installRoleImportBoundary(allocation.componentDirectories);
    assertOriginalChannel();
    const entry = await import(pathToFileURL(allocation.entry).href);
    if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
    assertOriginalChannel();
    assert(
      typeof entry.startReleaseRole === "function",
      "Approved role entrypoint must expose original startup.",
    );
    const services = allocation.role === "lifecycle"
      ? { applicationDependencies: OriginalApplicationDependencyClient.receive(allocation) }
      : allocation.role === "broker" ? { brokerCredentialPrograms } : undefined;
    runtime = await entry.startReleaseRole(
      Object.freeze(structuredClone(allocation)), services,
    );
    if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
    assertOriginalChannel();
    const identity = runtime.identity();
    assert(
      identity.component === allocation.role &&
        identity.generation === String(allocation.generation) &&
        identity.manifestDigest ===
          allocation.manifestDigest.replace(/^sha256:/, "") &&
        identity.pid === parent.pid &&
        identity.pidNamespace === message.execution.pidNamespace &&
        `${identity.bootId}:${identity.processStarted}` ===
          message.execution.identity,
      "Started role does not match the original launch binding.",
    );
    const originalIdentity = () => {
      if (controlFault) throw controlFault.reason;
      const current = runtime.identity();
      assert(
        current.instanceId === identity.instanceId &&
          current.pid === parent.pid &&
          current.component === allocation.role &&
          current.pidNamespace === message.execution.pidNamespace &&
          current.generation === String(allocation.generation) &&
          current.manifestDigest ===
            allocation.manifestDigest.replace(/^sha256:/, "") &&
          `${current.bootId}:${current.processStarted}` ===
            message.execution.identity,
        "Original role identity changed during custody.",
      );
      return current;
    };
    const acknowledge = (type, extra = {}) =>
      new Promise((resolve, reject) =>
        parent.send(
          {
            type,
            allocationDigest: allocation.allocationDigest,
            instanceId: originalIdentity().instanceId,
            ...extra,
          },
          (error) => (error == null ? resolve() : reject(error)),
        ),
      );
    let controlling = false;
    controlMessage = (control, handle) => {
      if (!control?.type?.startsWith("cloudx-role-")) return;
      if (controlling || controlFault) {
        controlFault ??= {
          reason: new Error("Concurrent original role control is unknown."),
        };
        return;
      }
      controlling = true;
      Promise.resolve()
        .then(async () => {
          assertOriginalChannel();
          if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
          assert(
            control.allocationDigest === allocation.allocationDigest,
            "Foreign original role control allocation.",
          );
          if (control.type === "cloudx-role-admit") {
            assert(
              journal && typeof runtime.admit === "function",
              "Original writer admission is unavailable.",
            );
            journal.readExisting((state) =>
              assertRoleOwnership(state, allocation, allocation.hostInstanceId),
            );
            assertOriginalChannel();
            await runtime.admit();
            assertOriginalChannel();
            await acknowledge("cloudx-role-admitted");
          } else if (control.type === "cloudx-role-observe") {
            await acknowledge("cloudx-role-observation", {
              challenge: control.challenge,
              identity: originalIdentity(),
            });
          } else if (control.type === "cloudx-role-custody-offer") {
            assert(!managedStartup, "Managed role custody adoption requires a separately sealed restart, not an old scope transfer.");
            assert(
              journal && !custody,
              "Original retained role custody cannot be replayed.",
            );
            const { offer, checkpoint } = journal.readExisting((state) => ({
              offer: structuredClone(assertCustodyOffer(
                state, allocation, control.transferId, "offered",
              )),
              checkpoint: structuredClone(custodyCheckpoint(state)),
            }));
            assertOriginalChannel();
            assert(
              offer.fromHostInstanceId === allocation.hostInstanceId &&
                control.nonce === offer.nonce &&
                canonicalJson(control.offer) === canonicalJson(offer),
              "Foreign original role custody offer.",
            );
            custody = new RoleCustodyChannel(handle);
            let responseCheckpoint;
            custody.listen(async (request) => {
              assert(
                ["cloudx-role-custody-ack", "cloudx-role-observe"].includes(
                  request.type,
                ),
                "Unsupported retained role custody request.",
              );
              const durable = journal.readExisting((state) => {
                const current = assertCustodyOffer(
                  state,
                  allocation,
                  control.transferId,
                  request.type === "cloudx-role-custody-ack"
                    ? "offered" : "committed",
                );
                assert(
                  !custody.fault &&
                    !controlFault &&
                    request.transferId === control.transferId &&
                    request.nonce === current.nonce &&
                    canonicalJson({ ...current, stage: "offered" }) ===
                      canonicalJson(offer),
                  "Retained role custody request changed its original offer.",
                );
                const committed = current.stage === "committed";
                const stored = state.operations[allocation.operationId]?.roleLaunches?.[allocation.role];
                const expectedAllocation = committed ? {
                  ...offer.allocation,
                  custody: { hostInstanceId: offer.toHostInstanceId, transferId: control.transferId },
                } : offer.allocation;
                const expectedLease = committed ? {
                  ...offer.lease, hostInstanceId: offer.toHostInstanceId,
                } : offer.lease;
                assert(
                  canonicalJson(stored) === canonicalJson(expectedAllocation) &&
                    canonicalJson(state.leases[`role:${allocation.allocationId}`]) ===
                      canonicalJson(expectedLease),
                  "Retained role custody changed its complete original allocation or lease.",
                );
                responseCheckpoint = structuredClone(custodyCheckpoint(state));
                return current;
              });
              return {
                type: "cloudx-role-custody-receipt",
                challenge: request.challenge,
                transferId: control.transferId,
                nonce: durable.nonce,
                allocationDigest: allocation.allocationDigest,
                executionId: message.execution.executionId,
                identity: originalIdentity(),
              };
            }, () => journal.readExisting((state) => {
              assertCustodyCheckpoint(state, responseCheckpoint);
            }));
            await acknowledge("cloudx-role-custody-offered", {
              transferId: control.transferId,
              nonce: offer.nonce,
            });
            journal.readExisting((state) => {
              assertCustodyCheckpoint(state, checkpoint);
            });
          } else throw new Error("Unsupported original role control action.");
        })
        .catch((error) => {
          controlFault ??= { reason: error };
        })
        .finally(() => {
          controlling = false;
        });
    };
    parent.on("message", controlMessage);
    assertOriginalChannel();
    if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
    await new Promise((resolve, reject) =>
      parent.send(
        {
          type: "cloudx-role-ready",
          allocationDigest: allocation.allocationDigest,
          endpoint: allocation.endpoint,
          instanceId: identity.instanceId,
          pid: parent.pid,
          processIdentity: message.execution.identity,
        },
        (error) => (error == null ? resolve() : reject(error)),
      ),
    );
    if (managedStartup) await ManagedRoleStartup.prototype.assertCurrent.call(managedStartup);
    assertOriginalChannel();
    return runtime;
  } finally {
    if (!runtime) {
      managedStartup?.close();
      parent.removeListener("disconnect", disconnected);
      if (controlMessage) parent.removeListener("message", controlMessage);
    }
    if (receiveMessage) parent.removeListener("message", receiveMessage);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const startup = ManagedRoleStartup.capture();
    await runRoleBootstrap(startup);
  } catch (error) {
    console.error("Original release role startup failed.", error);
    process.exitCode = 1;
  }
}
