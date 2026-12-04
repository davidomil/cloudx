import { pathToFileURL } from "node:url";
import { assert, canonicalJson } from "./manifest.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";

/** Passive until the original parent passes its held lock and commits durable delegation. */
export async function runBootstrapHelper(parent = process) {
  assert(
    parent.connected && typeof parent.send === "function",
    "The fixed bootstrap helper requires its original parent IPC channel.",
  );
  let failure, rejectWait;
  const lost = () => {
    failure ??= new Error(
      "Original bootstrap parent channel disconnected before custody commit.",
    );
    rejectWait?.(failure);
  };
  parent.once("disconnect", lost);
  const wait = (type, timeoutMs) =>
    new Promise((resolve, reject) => {
      let timer;
      const clear = () => {
        clearTimeout(timer);
        parent.removeListener("message", received);
        rejectWait = undefined;
      };
      const failed = (error) => {
        clear();
        reject(error);
      };
      rejectWait = failed;
      const received = (message, handle) => {
        if (message?.type !== type) return;
        clear();
        resolve({ message, handle });
      };
      parent.on("message", received);
      timer = setTimeout(() => {
        failed(
          new Error(
            "Original bootstrap custody message is unknown after its bounded deadline.",
          ),
        );
      }, timeoutMs);
      if (failure) failed(failure);
    });
  try {
    // A missing or lost offer cannot authorize any filesystem, listener, writer, or manager effect.
    const { message, handle } = await wait(
      "cloudx-bootstrap-lock-offer",
      60000,
    );
    const custody = await OriginalInstallationLock.receive({
      message,
      handle,
      parent,
    });
    const journal = new ReleaseJournal(custody.root);
    const before = (await journal.read()).handoffs["original-bootstrap"];
    assert(
      before?.stage === "reserved" &&
        before.helper?.stage === "placed" &&
        canonicalJson(before.helper.identity) ===
          canonicalJson(custody.identity) &&
        canonicalJson({
          operationId: before.operationId,
          attempt: before.attempt,
          transferId: before.transferId,
        }) === canonicalJson(message.transfer) &&
        canonicalJson(before.mutator.identity) ===
          canonicalJson(message.source),
      "The original helper placement, parent and reserved journal transfer must agree before custody ACK.",
    );
    const committed = wait(
      "cloudx-bootstrap-mutator-commit",
      before.deadlineMs,
    );
    // Attach rejection immediately while the original IPC send is in flight.
    void committed.catch(() => {});
    await custody.acknowledge(parent, message);
    const { message: commit } = await committed;
    assert(
      canonicalJson(commit.transfer) === canonicalJson(message.transfer) &&
        commit.mutator?.epoch === before.mutator.epoch + 1 &&
        canonicalJson(commit.mutator.identity) ===
          canonicalJson(custody.identity),
      "The exact original helper mutator commit is required.",
    );
    await custody.confirmDelegation(journal, commit.mutator);
    journal.bindOriginalMutator(custody, { epoch: commit.mutator.epoch });
    await new Promise((resolve, reject) =>
      parent.send(
        {
          type: "cloudx-bootstrap-mutator-ready",
          transfer: message.transfer,
          mutator: commit.mutator,
        },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    parent.removeListener("disconnect", lost);
    // The original held Server keeps unknown outcomes protected. No actor is killed on a deadline.
    return Object.freeze({
      custody,
      journal,
      reference: Object.freeze(structuredClone(message.transfer)),
    });
  } catch (error) {
    rejectWait?.(error);
    throw error;
  } finally {
    parent.removeListener("disconnect", lost);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await runBootstrapHelper();
  } catch (error) {
    console.error(
      "Original bootstrap transfer stopped; retain its attempt and all possibly-live roots.",
      error,
    );
    process.exitCode = 1;
  }
}
