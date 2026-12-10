import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { OriginalInstallationLock, assertOriginalLockReceipt } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { spawnOriginalChild } from "./original-child.mjs";
import { managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { artifactFilename, canonicalJson } from "./manifest.mjs";
import { modeledPlacement, temporaryInstallation } from "./fixtures/managed-placement-source.mjs";
import { managedSeedFixture, removeManagedSeedFixture } from "./fixtures/managed-startup-seed.mjs";

const resources = [];
afterEach(async () => {
  for (const resource of resources.splice(0).reverse()) {
    if (resource.child && resource.child.exitCode === null && resource.child.signalCode === null) {
      const exited = once(resource.child, "exit", { signal: AbortSignal.timeout(3000) });
      resource.child.kill();
      await exited;
    }
    if (resource.custody) {
      resource.custody.revokeAfterDelegation();
      await resource.custody.closeDelegatedCopy();
    }
    if (resource.directory) await removeManagedSeedFixture(resource.directory);
  }
});

function nextMessage(child, type) {
  return new Promise((resolve, reject) => {
    const finish = (error, message) => {
      clearTimeout(timer);
      child.removeListener("message", receive);
      child.removeListener("exit", ended);
      child.removeListener("error", failed);
      error ? reject(error) : resolve(message);
    };
    const receive = message => {
      if (message?.type === "fixture-error") finish(Error(message.stack ?? message.message));
      else if (message?.type === type) finish(undefined, message);
    };
    const ended = () => finish(Error(`Original seed child ended before ${type}.`));
    const failed = error => finish(error);
    const timer = setTimeout(() => finish(Error(`Original seed ${type} exceeded its finite test deadline.`)), 9000);
    child.on("message", receive);
    child.once("exit", ended);
    child.once("error", failed);
  });
}

async function receivedProfile(scenario) {
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  await fs.mkdir(temporary.root, { mode: 0o700 });
  await fs.writeFile(path.join(temporary.root, "unknown-evidence"), "Retain unknown fixture work.", { mode: 0o600 });
  const owner = await modeledPlacement();
  const custody = await OriginalInstallationLock.acquire({ root: temporary.root, hostInstanceId: randomUUID() });
  const retained = { custody };
  resources.push(retained);
  const seedRoot = path.join(temporary.directory, "seed-source");
  await fs.mkdir(seedRoot, { mode: 0o700 });
  const source = await managedSeedFixture(seedRoot);
  const store = new ArtifactStore({ root: path.join(temporary.root, "artifacts"), allowLocalSources: true });
  for (const component of source.manifest.components) {
    await custody.assertCurrent();
    const transport = { ...component, source: { ...component.source,
      url: pathToFileURL(path.join(source.distributionDirectory, artifactFilename(component))).href } };
    const installed = await store.install(transport, { attempt: randomUUID() });
    expect(await store.verify(installed, component)).toBe(true);
    await custody.assertCurrent();
  }
  const approvalDirectory = path.join(temporary.root, "approvals");
  await fs.mkdir(approvalDirectory, { mode: 0o700 });
  const approval = path.join(approvalDirectory, source.digest.slice(7) + ".json");
  await fs.copyFile(path.join(source.catalog.directory, path.basename(approval)), approval, constants.COPYFILE_EXCL);
  await fs.chmod(approval, 0o444);
  const trustedKeys = Object.fromEntries([...source.catalog.keys].map(([id, key]) => [id, key.export({ format: "pem", type: "spki" })]));
  let artifactRoot = store.root;
  if (scenario === "foreign-runtime-store") {
    artifactRoot = path.join(temporary.directory, "foreign-artifacts");
    await fs.rename(store.root, artifactRoot);
  }
  await fs.writeFile(path.join(temporary.directory, "fixture-input.json"), canonicalJson({ digest: source.digest,
    manifest: source.manifest, profile: source.profile, trustedKeys, artifactRoot }), { mode: 0o444 });
  await removeManagedSeedFixture(seedRoot);
  await expect(fs.lstat(seedRoot)).rejects.toMatchObject({ code: "ENOENT" });
  const command = process.execPath;
  const args = [fileURLToPath(new URL("./fixtures/managed-runtime-received-child.mjs", import.meta.url)), temporary.directory, scenario];
  const child = spawnOriginalChild(command, args, { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  resources.push({ child });
  const born = await nextMessage(child, "fixture-born");
  expect(born.nodeVersion).toBe(process.version);
  expect(born.offlineSeedAbsent).toBe(true);
  const transfer = { operationId: "seed-install", attempt: randomUUID(), transferId: "seed-transfer" };
  const invocation = await owner.placement.retainHost(owner.invocation, { child, command, args, transferId: transfer.transferId });
  const service = { unit: owner.state.unit.id, invocationId: owner.state.unit.invocationId,
    controlGroup: owner.state.unit.controlGroup, ...owner.state.manager };
  const journal = new ReleaseJournal(temporary.root);
  journal.bindOriginalMutator(custody, { epoch: 3 });
  const components = born.manifest.components.map(component => component.digest);
  const selected = { generation: 1, manifestDigest: born.digest, operationId: transfer.operationId, components,
    contracts: born.manifest.contracts, runtimes: { host: { generation: 1, manifestDigest: born.digest,
      componentDigest: born.manifest.components.find(component => component.id === "core").digest } } };
  const execution = { executionId: randomUUID(), bootId: custody.identity.processIdentity.split(":")[0],
    pidNamespace: custody.identity.pidNamespace, owner: { kind: "installation", hostInstanceId: custody.identity.hostInstanceId,
      operationId: transfer.operationId, attemptId: transfer.attempt } };
  await journal.withTransaction(state => {
    state.operations[transfer.operationId] = { id: transfer.operationId, attempt: transfer.attempt,
      stage: "ready", expectedGeneration: 0, manifest: born.manifest, manifestDigest: born.digest };
    state.handoffs["original-bootstrap"] = { schema: 1, kind: "original-bootstrap", ...transfer, stage: "reserved", deadlineMs: 7000,
      previous: null, selected, ownerHostInstanceId: custody.identity.hostInstanceId, roleCustody: {}, ownership: null,
      bootstrap: { topology: "managed-service-child", generation: 1, manifestDigest: born.digest, bootTargetDigest: born.digest,
        command, entry: args[0], args, configurationFile: path.join(temporary.directory, "inert-configuration.json"),
        components: managedBootstrapComponents(born.manifest).map(component => component.digest), execution,
        service: { unit: service.unit, invocationId: service.invocationId, controlGroup: service.controlGroup } },
      helper: { stage: "placed", identity: born.identity, manager: service },
      mutator: { epoch: 3, transferId: transfer.transferId, identity: custody.identity } };
    state.leases[`bootstrap:${transfer.transferId}`] = { id: `bootstrap:${transfer.transferId}`, kind: "pending", components,
      consumer: { type: "bootstrap-transfer", ...transfer }, execution: structuredClone(execution) };
    state.leases["unknown-work"] = { id: "unknown-work", kind: "evidence-hold", components,
      consumer: { evidence: "unknown-evidence", preserve: true } };
    state.domains["original-data"] = { retained: "No cleanup or profile rewrite." };
    state.consumedSettlements["prior-receipt"] = { retained: true };
  });
  const receipt = await custody.offerManagedHost({ placement: owner.placement, invocation, transfer, target: born.identity,
    signal: new AbortController().signal, timeoutMs: 7000 });
  await assertOriginalLockReceipt(receipt, { custody, transfer, target: born.identity });
  const confirmed = nextMessage(child, "fixture-confirmed");
  const next = { epoch: 4, transferId: transfer.transferId, identity: born.identity };
  await journal.delegateOriginalMutator(next, state => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  child.send({ type: "fixture-delegated", mutator: next });
  const delegated = await confirmed;
  expect(delegated).toMatchObject({ epoch: 4, claimed: scenario !== "unclaimed-journal", received: born.identity, source: custody.identity });
  const resultMessage = nextMessage(child, "fixture-result");
  child.send({ type: "fixture-profile" });
  const result = await resultMessage;
  expect(result.methodExists, "Actual ManagedHostRuntime.executionProfileForHost port must exist; an absent method is not a valid refusal control.").toBe(true);
  expect(result).toMatchObject({ held: true, evidencePreserved: true, protectedRootsPreserved: true });
  expect(result.protectedRootCount).toBeGreaterThan(0);
  await custody.closeDelegatedCopy();
  retained.custody = undefined;
  await expect(OriginalInstallationLock.acquire({ root: temporary.root, hostInstanceId: "not-an-adopter" }))
    .rejects.toMatchObject({ code: "EADDRINUSE" });
  return { born, result };
}

it.each(["helper-custody", "selection-committed", "ownership-committed", "root-mount"])(
  "derives the exact signed finite profile from genuine received/claimed C custody at %s", async stage => {
    const { born, result } = await receivedProfile(stage);
    expect(result.outcome).toBe("fulfilled");
    expect(result.failure).toBeNull();
    expect(result.profile).toEqual({ ...born.profile, ioDevices: [result.expectedDevice] });
    expect(result.storage).toMatchObject({ mountReads: 1, closedMountReads: 1, deviceResolutions: 1, deviceStats: 1 });
  });

it.each(["copied-custody", "copied-journal", "foreign-journal", "foreign-bound-journal", "acquired-custody", "unclaimed-journal", "extra-input", "hidden-input", "foreign-runtime-store"])(
  "refuses %s without deriving device approval or releasing held roots", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.failure.message).toMatch(/original|received|custody|journal|closed|exact|host|profile/i);
    expect(result.profile).toBeNull();
    expect(result.storage.mountReads).toBe(0);
  });

it.each(["wrong-schema", "wrong-kind", "old-topology", "wrong-stage", "complete", "wrong-attempt", "wrong-reference", "wrong-transfer",
  "wrong-bootstrap-digest", "foreign-helper", "epoch-before", "manifest-before"])(
  "rejects %s in the actual received registry before physical storage observation", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.profile).toBeNull();
    expect(result.storage.mountReads).toBe(0);
  });

it.each(["epoch-after-await", "manifest-after-await", "transfer-after-await", "runtime-after-await"])(
  "rechecks %s after the actual storage await and preserves dependency holds", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.profile).toBeNull();
    expect(result.storage.mountReads).toBe(1);
    expect(result.storage.closedMountReads).toBe(1);
  });

it.each(["missing-lease", "empty-lease", "foreign-lease-consumer", "foreign-lease-execution"])(
  "refuses %s before storage observation and preserves the remaining holds", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.failure.message).toMatch(/lease|pending|bootstrap/i);
    expect(result.profile).toBeNull();
    expect(result.storage.mountReads).toBe(0);
  });

it.each(["lease-after-await", "lease-extra-field-after-await"])(
  "pins the complete pending lease across %s", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.failure.message).toMatch(/lease|checkpoint|pending/i);
    expect(result.profile).toBeNull();
    expect(result.storage).toMatchObject({ mountReads: 1, closedMountReads: 1 });
  });

it.each(["wrong-device-owner", "wrong-device-id", "not-block-device", "unsupported-filesystem", "wrong-mount-id"])(
  "rejects modeled physical %s without using caller ioDevices", async scenario => {
    const { result } = await receivedProfile(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.profile).toBeNull();
    expect(result.storage.mountReads).toBe(1);
  });

it("refuses changed actual installed runtime bytes while keeping the genuine received lock and unknown work", async () => {
  const { result } = await receivedProfile("runtime-before");
  expect(result.outcome).toBe("rejected");
  expect(result.profile).toBeNull();
  expect(result.storage.mountReads).toBe(0);
});

it("does not accept a reconstructed A allocator grant as an extra runtime profile input", async () => {
  const { result } = await receivedProfile("allocator-grant");
  expect(result.outcome).toBe("rejected");
  expect(result.failure.message).toMatch(/original|grant|managed/i);
  expect(result.storage.mountReads).toBe(0);
});
