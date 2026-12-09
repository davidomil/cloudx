import { pathToFileURL } from "node:url";
import process from "node:process";
import { assert, canonicalJson } from "./manifest.mjs";
import { OriginalInstallationLock } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";

/** Passive until the original parent passes its held lock and commits durable delegation. */
export async function runBootstrapHelper() {
  assert(
    arguments.length === 0 &&
      process.connected &&
      typeof process.send === "function",
    "The fixed bootstrap helper takes no caller arguments and requires its imported original process IPC channel.",
  );
  const { custody, offer, reservation } =
    await OriginalInstallationLock.receive();
  let channelFailed = false,
    channelFailure,
    rejectWait;
  const failed = (error) => {
    if (!channelFailed) {
      channelFailed = true;
      channelFailure = error;
    }
    rejectWait?.(channelFailure);
  };
  const lost = () =>
    failed(
      new Error(
        "Original bootstrap parent channel disconnected before custody commit.",
      ),
    );
  const assertChannel = () => {
    if (channelFailed) throw channelFailure;
    assert(
      process.connected && typeof process.send === "function",
      "The fixed bootstrap helper lost its original parent IPC channel.",
    );
  };
  const wait = (start) => {
    let cancel;
    const ready = new Promise((resolve, reject) => {
      let timer,
        settled = false;
      const disposers = [];
      const finish = (errors = [], value) => {
        if (settled) return;
        settled = true;
        rejectWait = undefined;
        for (const dispose of [() => clearTimeout(timer), ...disposers]) {
          try {
            dispose();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length > 1)
          reject(
            new AggregateError(
              errors,
              "Original bootstrap custody exchange and its cleanup failed.",
              { cause: errors[0] },
            ),
          );
        else if (errors.length) reject(errors[0]);
        else resolve(value);
      };
      const rejected = (error) => finish([error]);
      cancel = () => finish();
      rejectWait = rejected;
      try {
        timer = setTimeout(
          () =>
            rejected(
              new Error(
                "Original bootstrap custody message is unknown after its bounded deadline.",
              ),
            ),
          reservation.deadlineMs,
        );
        assertChannel();
        start(
          (value) => finish([], value),
          rejected,
          (dispose) => disposers.push(dispose),
        );
      } catch (error) {
        rejected(error);
      }
    });
    return { ready, cancel };
  };
  let committed,
    joined = false,
    result;
  const errors = [];
  try {
    process.once("disconnect", lost);
    process.on("error", failed);
    const journal = new ReleaseJournal(custody.root);
    const expected = Object.freeze({
      epoch: reservation.mutator.epoch + 1,
      identity: offer.target,
      transferId: offer.transfer.transferId,
    });
    assert(
      Number.isSafeInteger(expected.epoch),
      "The exact original helper mutator epoch is required.",
    );
    committed = wait((resolve, reject, own) => {
      const received = (message, handle) => {
        if (message?.type !== "cloudx-bootstrap-mutator-commit") return;
        try {
          assert(
            handle == null &&
              canonicalJson(message.transfer) ===
                canonicalJson(offer.transfer) &&
              canonicalJson(message.mutator) === canonicalJson(expected),
            "The exact original helper mutator commit is required.",
          );
          resolve(expected);
        } catch (error) {
          reject(error);
        }
      };
      own(() => process.removeListener("message", received));
      process.on("message", received);
    });
    void committed.ready.catch(() => {});
    await custody.acknowledge();
    let mutator;
    try {
      mutator = await committed.ready;
    } finally {
      joined = true;
    }
    assertChannel();
    await custody.confirmDelegation(journal, mutator);
    assertChannel();
    journal.bindOriginalMutator(custody, { epoch: mutator.epoch });
    await wait((resolve, reject) =>
      process.send(
        {
          type: "cloudx-bootstrap-mutator-ready",
          transfer: offer.transfer,
          mutator,
        },
        (error) => (error == null ? resolve() : reject(error)),
      ),
    ).ready;
    assertChannel();
    custody.assertHeld();
    result = Object.freeze({
      custody,
      journal,
      reference: offer.transfer,
    });
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      committed?.cancel();
    } catch (error) {
      errors.push(error);
    }
    if (committed && !joined) {
      try {
        await committed.ready;
      } catch (error) {
        errors.push(error);
      }
    }
    for (const dispose of [
      () => process.removeListener("disconnect", lost),
      () => process.removeListener("error", failed),
    ]) {
      try {
        dispose();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length > 1)
    throw new AggregateError(
      errors,
      "Original bootstrap helper stopped and its custody cleanup failed.",
      { cause: errors[0] },
    );
  if (errors.length) throw errors[0];
  return result;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let original;
  try {
    assert(process.argv.length === 3, "Original bootstrap host requires its fixed private configuration path.");
    original = await runBootstrapHelper();
    const { startReleaseHost } = await import("./host-entry.mjs");
    const host = await startReleaseHost(process.argv[2], original);
    const mutator = original.journal.readExisting((state) => state.handoffs["original-bootstrap"].mutator);
    let closing;
    const close = () => {
      closing ??= host.close().catch((error) => {
        console.error("Original bootstrap host shutdown failed.", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
    await host.continueBootstrap(original.reference);
    await new Promise((resolve, reject) => process.send({
      type: "cloudx-bootstrap-host-ready", transfer: original.reference, mutator,
    }, (error) => error == null ? resolve() : reject(error)));
  } catch (error) {
    if (original) {
      try {
        await original.journal.withTransaction((state) => {
          const transfer = state.handoffs["original-bootstrap"];
          assert(transfer && ["operationId", "attempt", "transferId"].every((key) =>
            transfer[key] === original.reference[key]),
          "Original bootstrap failure belongs to another transfer.");
          const diagnostic = String(error?.message ?? error).slice(0, 4096);
          transfer.diagnostic = diagnostic;
          const operation = state.operations[original.reference.operationId];
          if (operation) operation.diagnostic = diagnostic;
        });
      } catch (checkpoint) {
        error = new AggregateError([error, checkpoint], "Original bootstrap startup failed and its diagnostic could not be checkpointed.");
      }
    }
    console.error(
      "Original bootstrap transfer stopped; retain its attempt and all possibly-live roots.",
      error,
    );
    process.exitCode = 1;
  }
}
