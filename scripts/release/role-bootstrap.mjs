import { pathToFileURL } from "node:url";
import { processIdentity } from "./process-identity.mjs";
import { assert } from "./manifest.mjs";
import { installRoleImportBoundary } from "./role-imports.mjs";

/** Called only by the exact interpreter/bootstrap command accepted by the original parent. */
export async function runRoleBootstrap(parent = process) {
  assert(
    typeof parent.send === "function" && parent.connected,
    "Role startup requires its original parent IPC channel.",
  );
  const message = await new Promise((resolve, reject) => {
    parent.once("message", resolve);
    parent.once("disconnect", () =>
      reject(new Error("Original parent disconnected before role admission.")),
    );
  });
  assert(
    message?.type === "cloudx-role-start" &&
      message.execution?.pid === parent.pid &&
      message.execution.identity === (await processIdentity(parent.pid)),
    "Original role invocation does not match this bootstrap.",
  );
  const allocation = message.allocation;
  assert(
    allocation?.schema === 1 &&
      ["web", "lifecycle"].includes(allocation.role) &&
      typeof allocation.entry === "string" &&
      allocation.entry.startsWith("/") &&
      typeof allocation.allocationDigest === "string",
    "Unsupported original role allocation.",
  );
  installRoleImportBoundary(allocation.componentDirectories);
  const entry = await import(pathToFileURL(allocation.entry).href);
  assert(
    typeof entry.startReleaseRole === "function",
    "Approved role entrypoint must expose original startup.",
  );
  const runtime = await entry.startReleaseRole(
    Object.freeze(structuredClone(allocation)),
  );
  const identity = runtime.identity();
  assert(
    identity.component === allocation.role &&
      identity.generation === String(allocation.generation) &&
      identity.manifestDigest ===
        allocation.manifestDigest.replace(/^sha256:/, "") &&
      identity.pid === parent.pid &&
      `${identity.bootId}:${identity.processStarted}` ===
        message.execution.identity,
    "Started role does not match the original launch binding.",
  );
  assert(
    parent.connected,
    "Original parent disconnected during role startup; retain ownership.",
  );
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
  return runtime;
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
