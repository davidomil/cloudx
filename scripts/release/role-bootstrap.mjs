import { pathToFileURL } from "node:url";
import { processIdentity } from "./process-identity.mjs";
import { assert } from "./manifest.mjs";
import { installRoleImportBoundary } from "./role-imports.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { assertRoleSelection, assertRoleOwnership } from "./role-launches.mjs";
import { RoleCustodyChannel, assertCustodyOffer } from "./role-custody.mjs";

/** Called only by the exact interpreter/bootstrap command accepted by the original parent. */
export async function runRoleBootstrap(parent = process) {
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
  const assertOriginalChannel = () =>
    assert(
      !originalChannelLost && parent.connected,
      "Original parent disconnected during role startup; retain ownership.",
    );
  parent.once("disconnect", disconnected);
  try {
    const message = await new Promise((resolve, reject) => {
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
    const journal = allocation.installationRoot
      ? new ReleaseJournal(allocation.installationRoot)
      : null;
    if (allocation.role !== "web") {
      assert(
        journal,
        "Original writer bootstrap requires its installation journal.",
      );
      assertRoleSelection(
        await journal.read(),
        allocation,
        allocation.hostInstanceId,
      );
      assertOriginalChannel();
    }
    installRoleImportBoundary(allocation.componentDirectories);
    assertOriginalChannel();
    const entry = await import(pathToFileURL(allocation.entry).href);
    assertOriginalChannel();
    assert(
      typeof entry.startReleaseRole === "function",
      "Approved role entrypoint must expose original startup.",
    );
    runtime = await entry.startReleaseRole(
      Object.freeze(structuredClone(allocation)),
    );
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
      assert(
        !controlFault,
        "Original role control is unknown; retain all roots.",
      );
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
          (error) => (error ? reject(error) : resolve()),
        ),
      );
    let controlling = false;
    controlMessage = (control, handle) => {
      if (!control?.type?.startsWith("cloudx-role-")) return;
      if (controlling || controlFault) {
        controlFault ??= new Error(
          "Concurrent original role control is unknown.",
        );
        return;
      }
      controlling = true;
      Promise.resolve()
        .then(async () => {
          assertOriginalChannel();
          assert(
            control.allocationDigest === allocation.allocationDigest,
            "Foreign original role control allocation.",
          );
          if (control.type === "cloudx-role-admit") {
            assert(
              journal && typeof runtime.admit === "function",
              "Original writer admission is unavailable.",
            );
            assertRoleOwnership(
              await journal.read(),
              allocation,
              allocation.hostInstanceId,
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
            assert(
              journal && !custody,
              "Original retained role custody cannot be replayed.",
            );
            const offer = assertCustodyOffer(
              await journal.read(),
              allocation,
              control.transferId,
              "offered",
            );
            assertOriginalChannel();
            assert(
              offer.fromHostInstanceId === allocation.hostInstanceId &&
                control.nonce === offer.nonce,
              "Foreign original role custody offer.",
            );
            custody = new RoleCustodyChannel(handle);
            custody.listen(async (request) => {
              assert(
                ["cloudx-role-custody-ack", "cloudx-role-observe"].includes(
                  request.type,
                ),
                "Unsupported retained role custody request.",
              );
              const state = await journal.read();
              const durable = assertCustodyOffer(
                state,
                allocation,
                control.transferId,
                request.type === "cloudx-role-custody-ack"
                  ? "offered"
                  : "committed",
              );
              assert(
                !custody.fault &&
                  !controlFault &&
                  request.transferId === control.transferId &&
                  request.nonce === durable.nonce,
                "Retained role custody request changed its original offer.",
              );
              if (request.type === "cloudx-role-observe") {
                const stored =
                  state.operations[allocation.operationId]?.roleLaunches?.[
                    allocation.role
                  ];
                assert(
                  stored?.custody?.hostInstanceId ===
                    durable.toHostInstanceId &&
                    stored.custody.transferId === control.transferId,
                  "Retained role custody is not durably committed to the recipient.",
                );
              }
              return {
                type: "cloudx-role-custody-receipt",
                challenge: request.challenge,
                transferId: control.transferId,
                nonce: durable.nonce,
                allocationDigest: allocation.allocationDigest,
                executionId: message.execution.executionId,
                identity: originalIdentity(),
              };
            });
            await acknowledge("cloudx-role-custody-offered", {
              transferId: control.transferId,
              nonce: offer.nonce,
            });
          } else throw new Error("Unsupported original role control action.");
        })
        .catch((error) => {
          controlFault ??= error;
        })
        .finally(() => {
          controlling = false;
        });
    };
    parent.on("message", controlMessage);
    assertOriginalChannel();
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
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    assertOriginalChannel();
    return runtime;
  } finally {
    if (!runtime) {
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
    await runRoleBootstrap();
  } catch (error) {
    console.error("Original release role startup failed.", error);
    process.exitCode = 1;
  }
}
