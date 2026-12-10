import assert from "node:assert/strict";
import {
  OriginalInstallationLock,
  takeReceivedInstallationJournal,
  assertReceivedInstallationJournal,
  readOriginalManagedParent,
  assertOriginalManagedParent,
} from "../installation-lock.mjs";
import { ReleaseJournal } from "../journal.mjs";
import { observeManagedProcess } from "../managed-host-kernel-io.mjs";

const send = (message) =>
  new Promise((resolve, reject) =>
    process.send(message, (error) => (error ? reject(error) : resolve())),
  );
const delegated = new Promise((resolve) =>
  process.on("message", (message) => {
    if (message?.type === "fixture-delegated") resolve(message.mutator);
  }),
);

try {
  const self = await observeManagedProcess(process.pid);
  await send({
    type: "fixture-born",
    identity: {
      hostInstanceId: "actual-C",
      pid: self.pid,
      processIdentity: `${self.bootId}:${self.startTime}`,
      pidNamespace: self.pidNamespace,
    },
  });
  const received = await OriginalInstallationLock.receive({ timeoutMs: 5000 });
  await received.custody.acknowledge();
  const mutator = await delegated;
  const journal = new ReleaseJournal(received.offer.root);
  await received.custody.confirmDelegation(journal, mutator);
  await assert.rejects(readOriginalManagedParent(received.custody, journal), /original claimed/);
  journal.bindOriginalMutator(received.custody, { epoch: mutator.epoch });
  const claimed = takeReceivedInstallationJournal(received.custody);
  assertReceivedInstallationJournal(received.custody, claimed);
  const parent = await readOriginalManagedParent(received.custody, claimed);
  assert.deepEqual(parent, received.offer.source);
  assert.equal(Object.isFrozen(parent), true);
  assert.throws(() => assertOriginalManagedParent(received.custody, claimed, { ...parent }), /original/);
  assertOriginalManagedParent(received.custody, claimed, parent);
  await claimed.withTransaction((state) => {
    state.domains["actual-managed-C"] = { epoch: mutator.epoch };
  });
  await send({ type: "fixture-confirmed", epoch: mutator.epoch, parent });
  process.on("message", async (message) => {
    if (message?.type !== "fixture-inspect") return;
    try {
      await received.custody.assertCurrent();
      await send({
        type: "fixture-current",
        epoch: claimed.readExisting(
          (state) => state.domains["actual-managed-C"].epoch,
        ),
      });
    } catch (error) {
      await send({ type: "fixture-error", message: error.message });
    }
  });
} catch (error) {
  await send({ type: "fixture-error", message: error.message });
}
