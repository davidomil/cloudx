import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  OriginalInstallationLock,
  assertOriginalLockReceipt,
} from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { spawnOriginalChild } from "./original-child.mjs";
import {
  modeledPlacement,
  temporaryInstallation,
  releaseFixture,
} from "./fixtures/managed-placement-source.mjs";

const resources = [];
afterEach(async () => {
  for (const resource of resources.splice(0).reverse())
    await releaseFixture(resource);
});

function childMessage(child, type) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.removeListener("message", received);
      child.removeListener("exit", ended);
    };
    const ended = () => {
      cleanup();
      reject(Error(`Original fixture child ended before ${type}`));
    };
    const received = (message) => {
      if (message?.type === "fixture-error") {
        cleanup();
        reject(Error(message.message));
      } else if (message?.type === type) {
        cleanup();
        resolve(message);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(Error(`Original fixture ${type} deadline`));
    }, 7000);
    child.on("message", received);
    child.once("exit", ended);
  });
}

it("passes the genuine held Server over original child IPC, commits delegation and retains C custody after A closes its copy", async () => {
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  await fs.mkdir(temporary.root, { mode: 0o700 });
  const owner = await modeledPlacement();
  const custody = await OriginalInstallationLock.acquire({
    root: temporary.root,
    hostInstanceId: "actual-A",
  });
  const retained = { custody };
  resources.push(retained);
  const command = process.execPath;
  const args = [
    fileURLToPath(
      new URL("./fixtures/managed-lock-child.mjs", import.meta.url),
    ),
  ];
  const child = spawnOriginalChild(command, args, {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  resources.push({ child });
  const born = await childMessage(child, "fixture-born");
  const transfer = {
    operationId: "actual-install",
    attempt: "actual-attempt",
    transferId: "actual-transfer",
  };
  const invocation = await owner.placement.retainHost(owner.invocation, {
    child,
    command,
    args,
    transferId: transfer.transferId,
  });
  const service = {
    unit: owner.state.unit.id,
    invocationId: owner.state.unit.invocationId,
    controlGroup: owner.state.unit.controlGroup,
    ...owner.state.manager,
  };
  const journal = new ReleaseJournal(temporary.root);
  journal.bindOriginalMutator(custody, { epoch: 3 });
  await journal.withTransaction((state) => {
    state.handoffs["original-bootstrap"] = {
      schema: 1,
      kind: "original-bootstrap",
      ...transfer,
      stage: "reserved",
      deadlineMs: 5000,
      bootstrap: {
        topology: "managed-service-child",
        bootTargetDigest: `sha256:${"b".repeat(64)}`,
        service: {
          unit: service.unit,
          invocationId: service.invocationId,
          controlGroup: service.controlGroup,
        },
      },
      helper: { stage: "placed", identity: born.identity, manager: service },
      mutator: {
        epoch: 3,
        transferId: transfer.transferId,
        identity: custody.identity,
      },
    };
  });
  const target = born.identity;
  const receipt = await custody.offerManagedHost({
    placement: owner.placement,
    invocation,
    transfer,
    target,
    signal: new AbortController().signal,
    timeoutMs: 5000,
  });
  expect(receipt.type).toBe("cloudx-managed-host-lock-ack");
  await assertOriginalLockReceipt(receipt, { custody, transfer, target });
  await expect(
    assertOriginalLockReceipt({ ...receipt }, { custody, transfer, target }),
  ).rejects.toThrow(/original/);
  const confirmed = childMessage(child, "fixture-confirmed");
  const next = { epoch: 4, transferId: transfer.transferId, identity: target };
  await journal.delegateOriginalMutator(next, (state) => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  child.send({ type: "fixture-delegated", mutator: next });
  const delegated = await confirmed;
  expect(delegated.epoch).toBe(4);
  expect(delegated.parent).toEqual(custody.identity);
  await custody.closeDelegatedCopy();
  retained.custody = undefined;
  await expect(
    OriginalInstallationLock.acquire({
      root: temporary.root,
      hostInstanceId: "competitor",
    }),
  ).rejects.toMatchObject({ code: "EADDRINUSE" });
  const current = childMessage(child, "fixture-current");
  child.send({ type: "fixture-inspect" });
  expect((await current).epoch).toBe(4);
  expect(
    journal.readExisting((state) => state.domains["actual-managed-C"]),
  ).toEqual({ epoch: 4 });
});
