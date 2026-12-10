import fs from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { OriginalInstallationLock, assertOriginalLockReceipt } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { artifactFilename, canonicalJson, manifestDigest } from "./manifest.mjs";
import { managedBootstrapComponents } from "./managed-host-runtime.mjs";
import { spawnOriginalChild } from "./original-child.mjs";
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
    if (resource.custody) { resource.custody.revokeAfterDelegation(); await resource.custody.closeDelegatedCopy(); }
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
    const ended = () => finish(Error(`Original factory child ended before ${type}.`));
    const failed = error => finish(error);
    const timer = setTimeout(() => finish(Error(`Original factory ${type} deadline.`)), 9000);
    child.on("message", receive);
    child.once("exit", ended);
    child.once("error", failed);
  });
}

async function compose(scenario) {
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  await fs.mkdir(temporary.root, { mode: 0o700 });
  await fs.writeFile(path.join(temporary.root, "unknown-evidence"), "Keep unknown factory fixture work.", { mode: 0o600 });
  const owner = await modeledPlacement();
  const custody = await OriginalInstallationLock.acquire({ root: temporary.root, hostInstanceId: randomUUID() });
  const retained = { custody };
  resources.push(retained);
  const sourceRoot = path.join(temporary.directory, "offline-source");
  await fs.mkdir(sourceRoot, { mode: 0o700 });
  const source = await managedSeedFixture(sourceRoot);
  const store = new ArtifactStore({ root: path.join(temporary.root, "artifacts"), allowLocalSources: true });
  for (const component of source.manifest.components) {
    await custody.assertCurrent();
    const transport = { ...component, source: { ...component.source,
      url: pathToFileURL(path.join(source.distributionDirectory, artifactFilename(component))).href } };
    const directory = await store.install(transport, { attempt: randomUUID() });
    expect(await store.verify(directory, component)).toBe(true);
  }
  const approvalDirectory = path.join(temporary.root, "approvals");
  await fs.mkdir(approvalDirectory, { mode: 0o700 });
  const approval = path.join(approvalDirectory, source.digest.slice(7) + ".json");
  await fs.copyFile(path.join(source.catalog.directory, path.basename(approval)), approval, constants.COPYFILE_EXCL);
  await fs.chmod(approval, 0o444);
  const trustedKeys = Object.fromEntries([...source.catalog.keys].map(([name, key]) => [name, key.export({ type: "spki", format: "pem" })]));
  await fs.writeFile(path.join(temporary.directory, "fixture-input.json"), canonicalJson({ digest: source.digest, trustedKeys }), { mode: 0o444 });
  const configuration = { schema: 2, seedDirectory: path.join(temporary.directory, source.digest.slice(7)),
    host: { root: temporary.root, socketPath: path.join(temporary.root, "c.sock"), approvalDirectory,
      roleConfigurations: { web: { endpoint: path.join(temporary.root, "w.sock"), env: {}, assets: { componentId: "core", path: "assets" } },
        lifecycle: { endpoint: path.join(temporary.root, "l.sock"), env: { CLOUDX_DATA_DIR: path.join(temporary.root, "data") } },
        broker: { endpoint: path.join(temporary.root, "b.sock"), env: { CLOUDX_DATA_DIR: path.join(temporary.root, "data") } } },
      ingress: { host: "127.0.0.1", port: 8484, trustedOrigins: ["http://127.0.0.1:8484"] } },
    firstInstall: { operationId: "factory-install", domains: ["main"], selection: source.selection } };
  const configurationFile = path.join(temporary.directory, "startup.json");
  await fs.writeFile(configurationFile, canonicalJson(configuration), { mode: 0o600 });
  await removeManagedSeedFixture(sourceRoot);
  const command = process.execPath;
  const args = [fileURLToPath(new URL("./fixtures/managed-factory-received-child.mjs", import.meta.url)), temporary.directory, scenario];
  const child = spawnOriginalChild(command, args, { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  resources.push({ child });
  const born = await nextMessage(child, "fixture-born");
  expect(born.nodeVersion).toBe(process.version);
  expect(born.bootTargetDigest).toBe(manifestDigest(configuration));
  const transfer = { operationId: "factory-install", attempt: randomUUID(), transferId: randomUUID() };
  const invocation = await owner.placement.retainHost(owner.invocation, { child, command, args, transferId: transfer.transferId });
  const service = { unit: owner.state.unit.id, invocationId: owner.state.unit.invocationId,
    controlGroup: owner.state.unit.controlGroup, ...owner.state.manager };
  const journal = new ReleaseJournal(temporary.root);
  journal.bindOriginalMutator(custody, { epoch: 3 });
  const components = source.manifest.components.map(component => component.digest);
  const closure = managedBootstrapComponents(source.manifest).map(component => component.digest);
  const selected = { generation: 1, manifestDigest: source.digest, operationId: transfer.operationId, components,
    contracts: source.manifest.contracts, runtimes: { host: { generation: 1, manifestDigest: source.digest,
      componentDigest: source.manifest.components.find(component => component.id === "core").digest } } };
  const execution = { executionId: randomUUID(), bootId: custody.identity.processIdentity.split(":")[0], pidNamespace: custody.identity.pidNamespace,
    owner: { kind: "installation", hostInstanceId: custody.identity.hostInstanceId, operationId: transfer.operationId, attemptId: transfer.attempt } };
  await journal.withTransaction(state => {
    state.operations[transfer.operationId] = { id: transfer.operationId, attempt: transfer.attempt, stage: "ready",
      expectedGeneration: 0, manifest: source.manifest, manifestDigest: source.digest };
    state.handoffs["original-bootstrap"] = { schema: 1, kind: "original-bootstrap", ...transfer, stage: "reserved", deadlineMs: 7000,
      previous: null, selected, ownerHostInstanceId: custody.identity.hostInstanceId, roleCustody: {}, ownership: null,
      bootstrap: { topology: "managed-service-child", generation: 1, manifestDigest: source.digest, bootTargetDigest: born.bootTargetDigest,
        command, entry: args[0], args, configurationFile, components: closure, execution,
        service: { unit: service.unit, invocationId: service.invocationId, controlGroup: service.controlGroup } },
      helper: { stage: "placed", identity: born.identity, manager: service },
      mutator: { epoch: 3, transferId: transfer.transferId, identity: custody.identity } };
    state.leases[`bootstrap:${transfer.transferId}`] = { id: `bootstrap:${transfer.transferId}`, kind: "pending",
      components: [...new Set([...selected.components, ...closure])], consumer: { type: "bootstrap-transfer", ...transfer }, execution: structuredClone(execution) };
    state.leases["unknown-factory-work"] = { id: "unknown-factory-work", kind: "evidence-hold", components, consumer: { retain: true } };
    state.domains["original-data"] = { retained: true };
  });
  const receipt = await custody.offerManagedHost({ placement: owner.placement, invocation, transfer, target: born.identity,
    signal: new AbortController().signal, timeoutMs: 7000 });
  await assertOriginalLockReceipt(receipt, { custody, transfer, target: born.identity });
  const ready = nextMessage(child, "cloudx-bootstrap-mutator-ready");
  const claimed = nextMessage(child, "fixture-claimed");
  const next = { epoch: 4, transferId: transfer.transferId, identity: born.identity };
  await journal.delegateOriginalMutator(next, state => {
    state.handoffs["original-bootstrap"].stage = "helper-custody";
    state.handoffs["original-bootstrap"].mutator = next;
  });
  child.send({ type: "cloudx-bootstrap-mutator-commit", transfer, mutator: next });
  expect(await ready).toMatchObject({ transfer, mutator: next });
  expect(await claimed).toMatchObject({ identity: born.identity, reference: transfer, tupleKeys: ["custody", "journal", "reference"] });
  const resultMessage = nextMessage(child, "fixture-result");
  child.send({ type: "fixture-compose" });
  const result = await resultMessage;
  expect(result).toMatchObject({ held: true, registryPreserved: true, evidencePreserved: true, effects: [] });
  await custody.closeDelegatedCopy();
  retained.custody = undefined;
  await expect(OriginalInstallationLock.acquire({ root: temporary.root, hostInstanceId: randomUUID() })).rejects.toMatchObject({ code: "EADDRINUSE" });
  return { result, identity: born.identity };
}

it("constructs the actual managed host and owner/registry/runtime while control is locked before listen", async () => {
  const { result, identity } = await compose("positive");
  expect(result.outcome, result.failure?.stack).toBe("fulfilled");
  expect(result.composition).toEqual({ exactConstructors: true, sameOriginalJournal: true, sameCustody: true,
    hostInstanceId: identity.hostInstanceId, notListening: true, noOfflineSeed: true });
  expect(result.control).toMatchObject({ statusCode: 409, bodyReads: 0 });
  expect(result.control.body.error).toMatch(/first installation|control mutations/);
  expect(result.observations.trustOpens).toBeGreaterThan(0);
  expect(result.observations.trustCloses).toBe(result.observations.trustOpens);
  expect(result.observations.mountReads).toBe(1);
});

it.each(["foreign-target", "foreign-mutator", "foreign-reference", "descriptor-before", "original-send-before", "target-after-await", "trust-during-read"])(
  "refuses %s without opening an endpoint, calling Native or losing original holds", async scenario => {
    const { result } = await compose(scenario);
    expect(result.outcome).toBe("rejected");
    expect(result.failure.message).toMatch(/original|changed|transfer|source|trust|parent|custody|identity/i);
    expect(result.composition).toBeNull();
    expect(result.control).toBeNull();
  });
