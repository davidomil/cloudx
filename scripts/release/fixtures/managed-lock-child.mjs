import {
  OriginalInstallationLock,
  takeReceivedInstallationJournal,
  assertReceivedInstallationJournal,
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
  journal.bindOriginalMutator(received.custody, { epoch: mutator.epoch });
  const claimed = takeReceivedInstallationJournal(received.custody);
  assertReceivedInstallationJournal(received.custody, claimed);
  await claimed.withTransaction((state) => {
    state.domains["actual-managed-C"] = { epoch: mutator.epoch };
  });
  await send({ type: "fixture-confirmed", epoch: mutator.epoch });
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
