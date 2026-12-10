import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { getHeapStatistics } from "node:v8";

const configurationFile = process.argv[2];
const commands = [];
let begin;
const started = new Promise((resolve) => {
  begin = resolve;
});
let finish;
const stopped = new Promise((resolve) => {
  finish = resolve;
});
process.on("message", (message) => {
  if (message?.type === "fixture-start") begin();
  if (message?.type === "fixture-stop") finish();
  commands.push(message?.type);
});
process.once("SIGTERM", () => process.exit(1));
process.once("disconnect", () => process.exit(1));

function report(message) {
  return new Promise((resolve, reject) =>
    process.send(message, (error) => (error ? reject(error) : resolve())),
  );
}

async function run() {
  await started;
  const configuration = JSON.parse(
    await fs.readFile(configurationFile, "utf8"),
  );
  const startup = path.basename(configurationFile, ".json");
  assert.ok(["factory", "entry", "packaged"].includes(startup));
  const { realIO } = await import("../systemd-manager-io.mjs");
  const { originalPlacementIO } = await import("../original-placement-io.mjs");
  const managerCalls = [];
  for (const io of [realIO, originalPlacementIO])
    for (const method of Object.keys(io))
      io[method] = () => {
        managerCalls.push(method);
        throw new Error(
          `Received control-only startup must not call manager IO: ${method}`,
        );
      };
  const { createReleaseHost } = await import("../host.mjs");
  const { InstallationOwner } = await import("../release-owner.mjs");
  const { OriginalInstallationHost } = await import("../installation-host.mjs");
  const { ReleaseJournal } = await import("../journal.mjs");
  const { assertReceivedInstallationJournal, takeReceivedInstallationJournal } =
    await import("../installation-lock.mjs");
  const { runBootstrapHelper } = await import("../bootstrap-entry.mjs");
  const { startReceivedReleaseHost } = await import("../host-entry.mjs");
  let selfPlacement;
  let inspectPackagedHost;
  if (startup === "packaged") {
    const { modeledSelfPlacement, observePackagedHost } =
      await import("./host-received-startup-observation.mjs");
    selfPlacement = modeledSelfPlacement();
    inspectPackagedHost = observePackagedHost;
  }
  const receiving = new Promise((resolve) => {
    const observed = (event) => {
      if (event !== "message") return;
      process.removeListener("newListener", observed);
      setImmediate(resolve);
    };
    process.on("newListener", observed);
  });
  let received;
  const pending =
    startup === "entry"
      ? startReceivedReleaseHost(configurationFile)
      : runBootstrapHelper().then(async (allocation) => {
          received = allocation;
          if (selfPlacement)
            selfPlacement.bind(
              allocation.journal.readExisting((state) =>
                structuredClone(
                  state.handoffs["original-bootstrap"].helper.manager,
                ),
              ),
            );
          return createReleaseHost({
            ...configuration,
            ingress: undefined,
            managerIO: realIO,
            placementIO: selfPlacement ? selfPlacement.io : originalPlacementIO,
            originalAllocation: allocation,
          }).listen();
        });
  void pending.catch(() => {});
  await Promise.race([
    receiving,
    pending.then(() => {
      throw new Error("Received host started without original lock reception.");
    }),
  ]);
  await report({ type: "fixture-receiving" });
  const host = await pending;
  received ??= host.originalAllocation;
  assert.ok(host.owner instanceof InstallationOwner);
  assert.ok(host.installationHost instanceof OriginalInstallationHost);
  host.installationHost.assertOwner(host.custody, host.journal);
  await assert.rejects(
    host.installationHost.observe(null),
    /actual received host must own the selected bootstrap epoch/,
  );
  assert.ok(host.journal instanceof ReleaseJournal);
  assert.equal(host.journal, received.journal);
  assert.equal(host.owner.journal, received.journal);
  assert.equal(host.custody, received.custody);
  assert.equal(host.originalAllocation, received);
  assert.equal(host.originalAllocation.grant, undefined);
  assertReceivedInstallationJournal(host.custody, host.journal);
  assert.throws(
    () => takeReceivedInstallationJournal(host.custody),
    /exactly once/,
  );
  assert.throws(
    () =>
      assertReceivedInstallationJournal(
        host.custody,
        new ReleaseJournal(host.root),
      ),
    /original claimed/,
  );
  assert.throws(
    () => host.journal.bindOriginalMutator(host.custody, { epoch: 1 }),
    /exactly once/,
  );
  await host.custody.assertCurrent();
  await host.journal.withTransaction((state) => {
    state.bindings["received-control-probe"] = {
      epoch: state.handoffs["original-bootstrap"].mutator.epoch,
      hostInstanceId: host.hostInstanceId,
    };
  });
  const packagedObservation = inspectPackagedHost
    ? await inspectPackagedHost(host, selfPlacement)
    : undefined;
  assert.deepEqual(managerCalls, []);
  await report({
    type: "fixture-ready",
    startup,
    nativeVersion: process.version,
    heapLimit: getHeapStatistics().heap_size_limit,
    journalStable: host.journal === received.journal,
    identity: host.custody.identity,
    reference: received.reference,
    revision: host.journal.readExisting((state) => state.revision),
    status: await host.status(),
    managerCalls,
    ...(packagedObservation ? { packagedObservation } : {}),
  });
  await stopped;
  await host.custody.assertCurrent();
  await host.close();
  assert.deepEqual(managerCalls, []);
  assert.ok(commands.includes("fixture-start"));
}

try {
  await run();
  process.exit(0);
} catch (error) {
  await report({
    type: "fixture-failure",
    message: String(error.stack).slice(0, 8192),
  }).catch(() => {});
  process.exit(1);
}
