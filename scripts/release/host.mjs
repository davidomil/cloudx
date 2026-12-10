import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import {
  trustedDirectory,
  writeDurableJson,
  operationPage,
  unfinishedOperation,
} from "./journal.mjs";
import { canonicalJson } from "./manifest.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { CandidateSupervisor } from "./candidate-supervisor.mjs";
import { SystemdCandidateManager } from "./systemd-candidate-manager.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { ContainedCandidateValidator } from "./validation.mjs";
import { OriginalRoleLaunches, readRoleJson } from "./role-launches.mjs";
import { StableIngress } from "./stable-ingress.mjs";
import { assert } from "./manifest.mjs";
import { BootstrapTransfer } from "./bootstrap-transfer.mjs";
import { OriginalInstallationHost } from "./installation-host.mjs";
import { ManagedInstallationHost } from "./managed-installation-host.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ManagedDistributionTrust } from "./managed-distribution-trust.mjs";
import { ManagedHostRuntime } from "./managed-host-runtime.mjs";
import { ManagedRolePlacement } from "./managed-role-placement.mjs";
import { assertOriginalAttachmentJoins } from "./attachment-custody.mjs";
import {
  OriginalInstaller,
  originalInstallerPlacement,
  assertOriginalInstallerGrant,
} from "./original-installer.mjs";
import {
  OriginalInstallationLock,
  assertReceivedInstallationLock,
  takeReceivedInstallationJournal,
  assertReceivedInstallationJournal,
} from "./installation-lock.mjs";

const MAX_CONTROL_BYTES = 4 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function input(value, keys, required = keys) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key)) ||
    required.some((key) => !Object.hasOwn(value, key))
  )
    throw Object.assign(new Error("Invalid installation request."), {
      statusCode: 400,
    });
  if (
    "operationId" in value &&
    (typeof value.operationId !== "string" ||
      !ID.test(value.operationId) ||
      ["__proto__", "constructor", "prototype"].includes(value.operationId))
  )
    throw Object.assign(new Error("Invalid operation identity."), {
      statusCode: 400,
    });
  if (
    "expectedGeneration" in value &&
    (!Number.isSafeInteger(value.expectedGeneration) ||
      value.expectedGeneration < 0)
  )
    throw Object.assign(new Error("Invalid expected generation."), {
      statusCode: 400,
    });
  return value;
}
const conflict = (message) =>
  Object.assign(new Error(message), { statusCode: 409 });

class UpdateNotAdmitted extends Error {
  statusCode = 409;
  constructor(operationId, message) {
    super(message);
    this.operationId = operationId;
  }
}

async function joinReleaseJob(job) {
  const [admission, completion] = await Promise.allSettled([
    job.admission,
    job.finished,
  ]);
  if (completion.status === "rejected") throw completion.reason;
  if (job.failure) throw job.failure.reason;
  if (admission.status === "rejected") throw admission.reason;
  return { admission: admission.value, result: completion.value };
}

/** Explicit installation startup. Role launch and observation retain their original host authority. */
export function createReleaseHost({
  root,
  socketPath,
  approvalDirectory,
  trustedKeys,
  executionProfile,
  managerIO,
  placementIO,
  allowLocalSources = false,
  accountStore,
  serviceRuntime,
  accountAuthorityCheckpointSource,
  approvedTargetSource,
  roleConfigurations,
  ingress: ingressOptions,
  originalAllocation,
  bootstrapConfigurationFile,
}) {
  const hostInstanceId =
    originalAllocation?.custody.identity.hostInstanceId ?? randomUUID();
  const journal = originalAllocation && !originalAllocation.grant
    ? takeReceivedInstallationJournal(originalAllocation.custody)
    : new ReleaseJournal(root);
  assert(journal.root === root, "Original host configuration and journal must name the same installation.");
  const store = new ArtifactStore({
    root: path.join(root, "artifacts"),
    allowLocalSources,
  });
  const catalog = new ApprovedReleaseCatalog({
    directory: approvalDirectory,
    trustedKeys,
  });
  const manager = new SystemdCandidateManager({ io: managerIO });
  const placement = originalAllocation?.grant
    ? originalInstallerPlacement(originalAllocation.grant, originalAllocation.custody)
    : new SystemdOriginalPlacement({ io: placementIO });
  assert(placement instanceof SystemdOriginalPlacement &&
    (!originalAllocation?.grant || originalAllocation.placement === placement),
    "Fresh host requires its original installer placement owner.");
  const supervisor = new CandidateSupervisor({
    root: path.join(root, "preparations"),
    hostInstanceId,
    manager,
  });
  const validator = new ContainedCandidateValidator({
    supervisor,
    profile: executionProfile,
  });
  let host;
  const owner = new InstallationOwner({
    journal,
    store,
    bootstrapConfigurationFile,
    serviceRuntime,
    accountAuthorityCheckpointSource,
    approvedTargetSource,
    serviceAccountAuthority: accountStore
      ? {
          assertCurrent: (grant, scope) =>
            accountStore.assertConversationContextServiceGrant(grant, scope),
          assertExecutionCurrent: (grant, scope) =>
            accountStore.assertPlannerExecutionGrant(grant, scope),
        }
      : undefined,
    serviceExecutionAuthority: accountStore
      ? {
          assertCurrent: (grant, execution) =>
            accountStore.assertPlannerRequest(grant, execution),
        }
      : undefined,
    preparationAuthority: supervisor,
    settlementAuthority: supervisor,
    validateCandidate: (manifest, context) =>
      validator.validate(manifest, context),
    observeCandidate: (active) => host.observeRuntimeSelection(active),
  });
  accountStore?.bindInstallationOwner(owner);
  const configurations = structuredClone(roleConfigurations);
  if (configurations?.lifecycle) {
    const environment = configurations.lifecycle.env;
    assert(environment && typeof environment === "object" &&
      (!Object.hasOwn(environment, "CLOUDX_RELEASE_CONTROL_SOCKET") || environment.CLOUDX_RELEASE_CONTROL_SOCKET === socketPath),
    "Lifecycle update configuration must use this installation host's control socket.");
    environment.CLOUDX_RELEASE_CONTROL_SOCKET = socketPath;
  }
  const launches = new OriginalRoleLaunches({
    journal,
    store,
    hostInstanceId,
    configurations,
    placement,
  });
  owner.bindRoleLaunches(launches);
  const ingress = ingressOptions
    ? new StableIngress({ ...ingressOptions, journal, hostInstanceId, launches })
    : undefined;
  host = new ReleaseHost({
    root,
    socketPath,
    journal,
    owner,
    catalog,
    hostInstanceId,
    launches,
    ingress,
    originalAllocation,
    placement,
    store,
  });
  return host;
}

/** Allocates fresh original directories. It never adopts an existing installation. */
export async function createFreshReleaseHost(options, { domains }) {
  const placement = new SystemdOriginalPlacement({ io: options.placementIO });
  const originalAllocation = await OriginalInstaller.allocate({
    root: options.root,
    domains,
    hostInstanceId: randomUUID(),
    placement,
  });
  return createReleaseHost({ ...options, originalAllocation });
}

export async function createManagedReleaseHost(source) {
  const closed = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(name =>
      Object.hasOwn(value, name) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, name), "value"));
  assert(arguments.length === 1 && closed(source, ["startup", "originalAllocation"]),
    "Managed host composition requires only the closed original startup and received allocation.");
  const { startup, originalAllocation } = source;
  assert(startup instanceof ManagedStartupConfig && Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype &&
    Object.isFrozen(startup) && Reflect.ownKeys(startup).length === 0 &&
    closed(originalAllocation, ["custody", "journal", "reference"]),
  "Managed host composition requires its original private startup and received source.");
  const { custody, journal } = originalAllocation;
  const reference = structuredClone(originalAllocation.reference);
  const site = startup.configuration.host;
  const read = () => {
    assertReceivedInstallationJournal(custody, journal);
    return journal.readExisting(state => {
      ReleaseJournal.prototype.assertOriginalMutator.call(journal, state);
      const transfer = state.handoffs["original-bootstrap"];
      assert(site.root === custody.root && journal.root === custody.root &&
        transfer?.bootstrap?.topology === "managed-service-child" &&
        transfer.bootstrap.configurationFile === startup.file && transfer.bootstrap.bootTargetDigest === startup.bootTargetDigest &&
        startup.configuration.firstInstall.selection.digest === transfer.bootstrap.manifestDigest &&
        /^sha256:[a-f0-9]{64}$/.test(transfer.bootstrap.manifestDigest) &&
        canonicalJson({ operationId: transfer.operationId, attempt: transfer.attempt, transferId: transfer.transferId }) === canonicalJson(reference) &&
        canonicalJson(transfer.helper?.identity) === canonicalJson(custody.identity),
      "Managed host composition belongs to another original transfer or installation.");
      return { digest: transfer.bootstrap.manifestDigest, checkpoint: canonicalJson(transfer) };
    });
  };
  const original = read();
  const current = () => assert(canonicalJson(read()) === canonicalJson(original),
    "The original managed host composition changed before startup.");
  await ManagedStartupConfig.prototype.assertCurrent.call(startup);
  current();
  await OriginalInstallationLock.prototype.assertCurrent.call(custody);
  current();
  const trust = await ManagedDistributionTrust.read();
  current();
  const store = new ArtifactStore({ root: path.join(site.root, "artifacts") });
  const catalog = trust.catalogAt(site.approvalDirectory);
  const runtime = await ManagedHostRuntime.fromCatalog(catalog, store, { digest: original.digest });
  current();
  const profile = await runtime.executionProfileForHost({ custody, journal });
  current();
  await startup.assertCurrent();
  current();
  await trust.assertCurrent();
  current();
  const hostInstanceId = custody.identity.hostInstanceId;
  const manager = new SystemdCandidateManager();
  const supervisor = new CandidateSupervisor({ root: path.join(site.root, "preparations"), hostInstanceId, manager });
  const validator = new ContainedCandidateValidator({ supervisor, profile });
  let host;
  const owner = new InstallationOwner({ journal, store, bootstrapConfigurationFile: startup.file,
    preparationAuthority: supervisor, settlementAuthority: supervisor,
    validateCandidate: (manifest, context) => validator.validate(manifest, context),
    observeCandidate: active => host.observeRuntimeSelection(active) });
  const placement = new ManagedRolePlacement({ bridge: runtime.bridge() });
  const launches = new OriginalRoleLaunches({ journal, store, hostInstanceId, placement, startup,
    configurations: site.roleConfigurations });
  owner.bindRoleLaunches(launches);
  const ingress = new StableIngress({ ...startup.ingress, journal, hostInstanceId, launches });
  const installationHost = new ManagedInstallationHost({ custody, journal, store, runtime, startup });
  host = new ReleaseHost({ root: site.root, socketPath: site.socketPath, journal, owner, catalog, hostInstanceId,
    launches, ingress, originalAllocation: { custody, journal, reference }, placement, store, installationHost });
  current();
  return Object.freeze({ host, runtime });
}

/** This operation owner survives web generations; clients submit fixed protocol actions. */
export class ReleaseHost {
  #installationStarted = false;
  #installing = false;
  #controlActions = 0;
  #managedBootstrap;
  #managedStartupHost;

  #assertControlAvailable() {
    if (this.#installing)
      throw conflict("The original first installation still owns control mutations.");
  }

  async #controlAction(action) {
    this.#assertControlAvailable();
    this.#controlActions++;
    try {
      return await action();
    } finally {
      this.#controlActions--;
    }
  }

  constructor({
    root,
    socketPath,
    journal,
    owner,
    catalog,
    hostInstanceId = randomUUID(),
    launches,
    ingress,
    originalAllocation,
    placement,
    store,
    installationHost,
  }) {
    if (
      !path.isAbsolute(root) ||
      !path.isAbsolute(socketPath) ||
      Buffer.byteLength(socketPath) > 100
    )
      throw new Error(
        "Use absolute installation paths and a control socket path below 101 bytes.",
      );
    this.root = root;
    this.socketPath = socketPath;
    this.journal = journal;
    this.owner = owner;
    this.catalog = catalog;
    this.hostInstanceId = hostInstanceId;
    this.launches = launches;
    this.ingress = ingress;
    this.originalAllocation = originalAllocation;
    this.placement = placement;
    this.store = store;
    if (installationHost !== undefined) {
      assert(installationHost instanceof ManagedInstallationHost &&
        Object.getPrototypeOf(installationHost) === ManagedInstallationHost.prototype &&
        originalAllocation && !originalAllocation.grant && originalAllocation.journal === journal,
      "Managed startup requires its concrete original installation host and received journal at construction.");
      installationHost.assertOwner(originalAllocation.custody, journal);
      this.custody = originalAllocation.custody;
      this.installationHost = installationHost;
      this.#managedStartupHost = installationHost;
      this.#installing = true;
    }
  }

  async listen() {
    await trustedDirectory(this.root);
    await trustedDirectory(path.dirname(this.socketPath));
    await privateSocketDirectory(this.socketPath);
    try {
      assert(
        this.originalAllocation?.custody instanceof OriginalInstallationLock,
        "Original installer or received bootstrap custody is required; legacy adoption is unavailable.",
      );
      this.custody = this.originalAllocation.custody;
      await this.custody.assertCurrent();
      assert(
        this.custody.root === this.root &&
          this.custody.identity.hostInstanceId === this.hostInstanceId,
        "Original installation lock custody belongs to another host or root.",
      );
      if (this.originalAllocation.grant)
        await assertOriginalInstallerGrant(this.originalAllocation.grant, {
          root: this.root,
          domains: this.originalAllocation.grant.domains,
          custody: this.custody,
        });
      else assertReceivedInstallationLock(this.custody);
      const state = await this.journal.read();
      const epoch = state.handoffs["original-bootstrap"]?.mutator?.epoch ?? 0;
      if (this.originalAllocation.grant)
        this.journal.bindOriginalMutator(this.custody, { epoch });
      else assertReceivedInstallationJournal(this.custody, this.journal);
      this.owner.bindBootstrapCustody(this.custody);
      if (this.originalAllocation.grant)
        await this.owner.initializeBootstrapInstaller(
          this.originalAllocation.grant,
        );
      else
        assert(
          state.handoffs["original-bootstrap"]?.mutator &&
            canonicalJson(
              state.handoffs["original-bootstrap"].mutator.identity,
            ) === canonicalJson(this.custody.identity),
          "Received bootstrap custody requires its exact durable sole-mutator delegation.",
        );
      if (this.#managedStartupHost) {
        assert(this.installationHost === this.#managedStartupHost && this.#installing,
          "The original managed host or exclusive startup admission changed before listening.");
        this.owner.bindManagedInstallationHost(this.#managedStartupHost);
      } else {
        this.bootstrap = new BootstrapTransfer({
          journal: this.journal,
          owner: this.owner,
          store: this.store,
          placement: this.placement,
          custody: this.custody,
          launches: this.launches,
        });
      }
      await this.reconcileEndpoint();
      this.server = http.createServer((request, response) => {
        void this.handle(request, response);
      });
      await new Promise((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.socketPath, resolve);
      });
      await fs.chmod(this.socketPath, 0o600);
      const info = await fs.lstat(this.socketPath);
      await writeDurableJson(path.join(this.root, "host-endpoint.json"), {
        schema: 1,
        path: this.socketPath,
        device: info.dev,
        inode: info.ino,
        uid: info.uid,
      });
      if (this.ingress) await this.ingress.listen();
      if (!this.originalAllocation.grant && !this.#managedStartupHost) {
        this.installationHost = new OriginalInstallationHost({
          custody: this.custody,
          journal: this.journal,
          store: this.store,
          placement: this.placement,
          endpoint: this.socketPath,
        });
        this.owner.bindInstallationHost(this.installationHost);
      }
      return this;
    } catch (error) {
      try {
        await this.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          "Release host startup and cleanup failed.",
        );
      }
      throw error;
    }
  }

  async reconcileEndpoint() {
    let info;
    try {
      info = await fs.lstat(this.socketPath);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (!info.isSocket() || info.uid !== process.getuid())
      throw conflict("Control endpoint ownership is unresolved.");
    const record = await fs.open(
      path.join(this.root, "host-endpoint.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let receipt;
    try {
      if ((await record.stat()).size > 8192)
        throw conflict("Control endpoint ownership is unresolved.");
      receipt = JSON.parse(await record.readFile("utf8"));
    } finally {
      await record.close();
    }
    if (
      receipt.schema !== 1 ||
      receipt.path !== this.socketPath ||
      receipt.device !== info.dev ||
      receipt.inode !== info.ino ||
      receipt.uid !== info.uid
    )
      throw conflict("Control endpoint ownership is unresolved.");
    await new Promise((resolve, reject) => {
      const client = net.createConnection(this.socketPath);
      client.once("connect", () => {
        client.destroy();
        reject(conflict("The previous control endpoint is still active."));
      });
      client.once("error", (error) => {
        client.destroy();
        if (error.code === "ECONNREFUSED") resolve();
        else reject(error);
      });
    });
    await fs.unlink(this.socketPath);
  }

  async handle(request, response) {
    let code = 200,
      body,
      mutating = false;
    try {
      if (request.headers.origin || request.headers.authorization)
        throw Object.assign(new Error("Use the private installation client."), {
          statusCode: 403,
        });
      if (request.method === "GET" && request.url === "/v1/update/status")
        body = await this.updateStatus();
      else if (request.method === "GET" && request.url === "/v1/status")
        body = await this.status();
      else if (request.method === "POST") {
        this.#assertControlAvailable();
        this.#controlActions++;
        mutating = true;
        let length = 0;
        const chunks = [];
        for await (const chunk of request) {
          length += chunk.length;
          if (length > MAX_CONTROL_BYTES)
            throw Object.assign(
              new Error("Installation request exceeds its size limit."),
              { statusCode: 413 },
            );
          chunks.push(chunk);
        }
        let value;
        try {
          value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          throw Object.assign(new Error("Installation request must be JSON."), {
            statusCode: 400,
          });
        }
        if (this.job?.kind === "update" && ["/v1/promote", "/v1/observe", "/v1/reconcile", "/v1/collect", "/v1/initialize"].includes(request.url))
          throw conflict("The original background update still owns this operation.");
        if (request.url === "/v1/update") {
          input(value, ["operationId", "selection", "expectedGeneration"]);
          const pending = (this.admissionQueue ?? Promise.resolve()).then(() => this.update(value));
          this.admissionQueue = pending.then(() => undefined, () => undefined);
          body = await pending;
          code = 202;
        } else if (request.url === "/v1/prepare") {
          input(value, ["operationId", "selection", "expectedGeneration"]);
          const pending = (this.admissionQueue ?? Promise.resolve()).then(() =>
            this.prepare(value),
          );
          this.admissionQueue = pending.then(
            () => undefined,
            () => undefined,
          );
          body = await pending;
          code = 202;
        } else if (request.url === "/v1/initialize") {
          body = await this.initialize(input(value, ["operationId", "expectedGeneration"]));
          code = 202;
        } else if (request.url === "/v1/promote") {
          body = await this.owner.promote(
            input(value, ["operationId", "expectedGeneration"]),
          );
          if (this.launches) await this.activate(value.operationId);
        } else if (request.url === "/v1/observe")
          body = await this.owner.observe(input(value, ["operationId"]));
        else if (request.url === "/v1/reconcile")
          body = await this.owner.reconcile(input(value, ["operationId"]));
        else if (request.url === "/v1/collect") {
          input(value, []);
          body = await this.owner.collect();
        } else
          throw Object.assign(new Error("Unknown installation operation."), {
            statusCode: 404,
          });
      } else
        throw Object.assign(new Error("Unknown installation operation."), {
          statusCode: 404,
        });
    } catch (error) {
      code = error.statusCode ?? (error.code === "EADDRINUSE" ? 409 : 400);
      body = error instanceof UpdateNotAdmitted
        ? { protocolVersion: 2, operationId: error.operationId, outcome: "not-admitted", error: error.message }
        : { error: error.message };
    } finally {
      if (mutating) this.#controlActions--;
    }
    response.writeHead(code, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(body ?? {}));
  }

  async install(value) {
    this.#assertControlAvailable();
    value = input(structuredClone(value), ["operationId", "selection"]);
    assert(!this.#installationStarted, "First installation cannot be replayed.");
    assert(
      this.originalAllocation?.grant && this.bootstrap &&
        this.custody === this.originalAllocation.custody && !this.job && !this.#controlActions,
      "First installation requires this listening original installer without a competing operation.",
    );
    this.#installationStarted = true;
    this.#installing = true;
    try {
      const before = await this.journal.read();
      assert(!before.active && before.handoffs["original-bootstrap"]?.stage === "installer-custody",
        "First installation requires unused original installer custody, not an existing selection.");
      const preparation = await this.#prepareJob({ ...value, expectedGeneration: 0 });
      const { result: prepared } = await joinReleaseJob(preparation);
      const ready = (await this.journal.read()).operations[value.operationId];
      assert(prepared?.id === value.operationId && prepared.stage === "ready" &&
        prepared.expectedGeneration === 0 && canonicalJson(ready) === canonicalJson(prepared),
      "First installation requires its exact completed ready preparation.");
      const initialization = this.#initializeJob({ operationId: value.operationId, expectedGeneration: 0 });
      const { admission } = await joinReleaseJob(initialization);
      const state = await this.journal.read();
      const operation = state.operations[value.operationId];
      const transfer = state.handoffs["original-bootstrap"];
      assert(operation?.stage === "active" && operation.attempt === prepared.attempt &&
        operation.manifestDigest === prepared.manifestDigest &&
        transfer?.stage === "complete" && transfer.previous === null &&
        transfer.operationId === value.operationId && transfer.attempt === prepared.attempt &&
        transfer.transferId === admission.transferId &&
        state.active?.operationId === value.operationId && state.active.generation === 1 &&
        state.active.manifestDigest === prepared.manifestDigest &&
        canonicalJson(state.active) === canonicalJson(transfer.selected),
      "First installation requires its exact completed bootstrap and observed active release.");
      return structuredClone(state.active);
    } finally {
      this.#installing = false;
    }
  }

  async prepare(value) {
    return this.#controlAction(async () => {
      const job = await this.#prepareJob(value);
      await job.admission;
      return {
        operationId: value.operationId,
        stage: (await this.journal.read()).operations[value.operationId].stage,
      };
    });
  }

  async #prepareJob(value) {
    const existing = (await this.journal.read()).operations[value.operationId];
    let release;
    if (existing) {
      if (
        existing.intent !== "prepare" || existing.expectedGeneration !== value.expectedGeneration ||
        canonicalJson(existing.requestSelection) !==
          canonicalJson(value.selection)
      )
        throw conflict("Operation ID already names a different request.");
      release = {
        manifest: existing.manifest,
        approvedDigest: existing.manifestDigest,
      };
    } else release = await this.catalog.resolve(value.selection);
    if (
      this.job &&
      (this.job.kind !== "prepare" || this.job.id !== value.operationId ||
        this.job.digest !== release.approvedDigest ||
        this.job.expectedGeneration !== value.expectedGeneration)
    )
      throw conflict("Another release operation is preparing.");
    let job = this.job;
    if (!job) {
      let admitted, failed;
      const admission = new Promise((resolve, reject) => {
        admitted = resolve;
        failed = reject;
      });
      job = {
        kind: "prepare",
        id: value.operationId,
        digest: release.approvedDigest,
        expectedGeneration: value.expectedGeneration,
        admission,
      };
      this.job = job;
      job.finished = this.owner
        .prepare({
          ...release,
          operationId: value.operationId,
          expectedGeneration: value.expectedGeneration,
          requestSelection: value.selection,
          onAdmitted: admitted,
        })
        .catch((error) => {
          job.failure = { reason: error };
          failed(error);
        })
        .finally(() => {
          if (this.job === job) this.job = undefined;
        });
    }
    return job;
  }

  async update(value) {
    return this.#controlAction(() => this.#update(value));
  }

  async #update(value) {
    value = structuredClone(value);
    input(value, ["operationId", "selection", "expectedGeneration"]);
    const before = await this.journal.read();
    const existing = before.operations[value.operationId];
    if (existing) {
      if (existing.intent !== "update" || existing.expectedGeneration !== value.expectedGeneration ||
          canonicalJson(existing.requestSelection) !== canonicalJson(value.selection))
        throw conflict("Operation ID already names a different request or manual preparation intent.");
      return { operationId: existing.id, stage: existing.stage };
    }
    if (this.job) {
      if (this.job.id === value.operationId) throw conflict("Another installation operation is still running.");
      throw new UpdateNotAdmitted(value.operationId, "Another installation operation is still running.");
    }
    if (!before.active) throw new UpdateNotAdmitted(value.operationId, "The original installer must complete first startup before an update.");
    if (before.active.generation !== value.expectedGeneration)
      throw new UpdateNotAdmitted(value.operationId, "Active generation changed before update admission.");
    const release = await this.catalog.resolve(value.selection);
    if (this.job) {
      if (this.job.id === value.operationId) throw conflict("Another installation operation is still running.");
      throw new UpdateNotAdmitted(value.operationId, "Another installation operation is still running.");
    }
    let admitted, failed;
    const admission = new Promise((resolve, reject) => { admitted = resolve; failed = reject; });
    const job = { kind: "update", id: value.operationId, digest: release.approvedDigest, expectedGeneration: value.expectedGeneration, admission };
    this.job = job;
    job.finished = (async () => {
      await this.owner.prepareUpdate({ ...release, operationId: value.operationId, expectedGeneration: value.expectedGeneration,
        requestSelection: value.selection, onAdmitted: admitted });
      await this.owner.promote({ operationId: value.operationId, expectedGeneration: value.expectedGeneration });
      if (this.launches) await this.activate(value.operationId);
      await this.owner.observe({ operationId: value.operationId });
      await this.owner.collect();
    })().catch(async error => {
      failed(error);
      const diagnostic = String(error?.message ?? error).slice(-4096);
      try {
        await this.journal.withTransaction(state => {
          const operation = state.operations[value.operationId];
          if (operation) operation.diagnostic = diagnostic;
        });
      } catch (checkpoint) {
        this.updateFailure = { operationId: value.operationId, diagnostic };
        console.error("Background update failure could not be checkpointed.", new AggregateError([error, checkpoint]));
      }
    }).finally(() => { if (this.job === job) this.job = undefined; });
    await admission;
    const operation = (await this.journal.read()).operations[value.operationId];
    return { operationId: operation.id, stage: operation.stage };
  }

  async updateStatus() {
    const state = await this.journal.read();
    const selected = state.active;
    const original = selected && state.operations[selected.operationId];
    assert(!selected || original?.manifestDigest === selected.manifestDigest,
      "The selected release has no matching archived origin.");
    const operations = new Map([...operationPage(state), unfinishedOperation(state), original].filter(Boolean).map(operation => [operation.id, operation]));
    const pending = unfinishedOperation(state);
    return {
      protocolVersion: 2, available: true,
      active: selected ? {
        generation: selected.generation, operationId: selected.operationId,
        release: original.manifest.release, manifestDigest: original.manifestDigest,
        components: original.manifest.components.map(({ id, version, digest, installedBytes }) => ({ id, version, digest, installedBytes })),
        capabilities: structuredClone(original.manifest.capabilities),
      } : null,
      operations: [...operations.values()].map(operation => ({
        id: operation.id, stage: operation.stage, release: operation.manifest.release, manifestDigest: operation.manifestDigest,
        diagnostic: (this.updateFailure?.operationId === operation.id ? this.updateFailure.diagnostic : operation.diagnostic)?.slice(-4096) ?? null,
      })),
      pendingOperationId: pending?.id ?? null,
    };
  }

  async initialize(value) {
    return this.#controlAction(() => this.#initializeJob(value).admission);
  }

  #initializeJob(value) {
    value = structuredClone(value);
    assert(value.expectedGeneration === 0 && this.originalAllocation?.grant && this.bootstrap,
      "First startup requires an original installer and expected generation zero.");
    if (this.job) {
      assert(this.job.kind === "initialize" && this.job.id === value.operationId,
        "Another installation operation is already running.");
      return this.job;
    }
    let admitted, failed;
    const admission = new Promise((resolve, reject) => { admitted = resolve; failed = reject; });
    const job = { kind: "initialize", id: value.operationId, admission };
    this.job = job;
    job.finished = (async () => {
      const reference = await this.owner.reserveFirstBootstrap(value);
      admitted({ operationId: value.operationId, stage: "ready", bootstrapStage: "reserved", transferId: reference.transferId });
      const scope = await this.placement.captureOriginalScope();
      return this.dispatchBootstrap(reference, { stopScopes: [scope], signal: new AbortController().signal });
    })().catch(async (error) => {
      job.failure = { reason: error };
      failed(error);
      const diagnostic = String(error?.message ?? error).slice(0, 4096);
      this.bootstrapFailure = { operationId: value.operationId, diagnostic };
      try {
        await this.journal.withTransaction((state) => {
          const operation = state.operations[value.operationId];
          if (operation) operation.diagnostic = diagnostic;
        });
      } catch (checkpoint) {
        console.error("Original first-startup failure could not be checkpointed.", new AggregateError([error, checkpoint]));
      }
    }).finally(() => {
      if (this.job === job) this.job = undefined;
    });
    return job;
  }

  async beginBootstrapTransfer(input, options) {
    return this.#controlAction(async () => {
      assert(input.previous === null,
        "Existing installation ownership requires sealed maintenance before host replacement.");
      assert(
        this.bootstrap,
        "The original installation host must hold current bootstrap custody.",
      );
      const reference = await this.bootstrap.reserve(input);
      return this.dispatchBootstrap(reference, options);
    });
  }

  async dispatchBootstrap(reference, options) {
    await this.bootstrap.start(reference, options);
    await this.drainEndpoints();
    const result = await this.bootstrap.delegate(reference);
    await this.custody.closeDelegatedCopy();
    return result;
  }

  async continueBootstrap(reference) {
    reference = structuredClone(reference);
    assert(this.installationHost instanceof OriginalInstallationHost,
      "First startup requires the actual received installation host.");
    this.installationHost.assertOwner(this.custody, this.journal);
    await this.custody.assertCurrent();
    const state = await this.journal.read();
    const transfer = state.handoffs["original-bootstrap"];
    assert(
      transfer?.stage === "helper-custody" && transfer.previous === null &&
        ["operationId", "attempt", "transferId"].every((key) => transfer[key] === reference[key]) &&
        canonicalJson(transfer.mutator.identity) === canonicalJson(this.custody.identity),
      "First startup requires original received installer custody; existing ownership needs sealed maintenance.",
    );
    const helperIdentity = this.custody.identity;
    await this.owner.commitBootstrapSelection(reference, { helperIdentity });
    for (const role of ["broker", "lifecycle", "web"])
      await this.launches.launch(reference.operationId, role);
    await this.owner.commitBootstrapOwnership(reference, { helperIdentity });
    const selected = (await this.journal.read()).active;
    for (const role of ["broker", "lifecycle"])
      await this.launches.admit(selected.runtimes[role].launchRef);
    await this.activate(reference.operationId);
    await this.owner.observe({ operationId: reference.operationId });
    return this.owner.completeBootstrapTransfer(reference, { newHostIdentity: helperIdentity });
  }

  async prepareManagedBootstrap(reference) {
    reference = structuredClone(reference);
    assert(this.installationHost instanceof ManagedInstallationHost && this.installationHost === this.#managedStartupHost && !this.#managedBootstrap,
      "Prepare the actual received managed installation host exactly once.");
    assert(!this.#installationStarted && this.#installing && !this.job && this.#controlActions === 0,
      "Managed first startup requires exclusive admission without a competing installation operation.");
    this.installationHost.assertOwner(this.custody, this.journal);
    const continuation = { reference, host: this.installationHost, custody: this.custody,
      journal: this.journal, owner: this.owner, launches: this.launches, ingress: this.ingress, phase: "preparing" };
    this.#managedBootstrap = continuation;
    this.#installationStarted = true;
    this.#installing = true;
    try {
      await this.custody.assertCurrent();
      const before = await this.journal.read();
      const transfer = before.handoffs["original-bootstrap"];
      assert(transfer?.stage === "helper-custody" && transfer.previous === null &&
        transfer.bootstrap?.topology === "managed-service-child" &&
        ["operationId", "attempt", "transferId"].every(key => transfer[key] === reference[key]) &&
        canonicalJson(transfer.mutator.identity) === canonicalJson(this.custody.identity),
      "Managed preparation requires original received first-startup custody; existing ownership needs sealed maintenance.");
      const helperIdentity = this.custody.identity;
      await this.owner.commitBootstrapSelection(reference, { helperIdentity });
      for (const role of ["broker", "lifecycle", "web"])
        await this.launches.launch(reference.operationId, role);
      await this.owner.commitManagedBootstrapOwnership(reference, { helperIdentity });
      const selected = (await this.journal.read()).active;
      for (const role of ["broker", "lifecycle"])
        await this.launches.admit(selected.runtimes[role].launchRef);
      const web = await this.launches.observe(selected.runtimes.web.launchRef);
      const lifecycle = await this.launches.observe(selected.runtimes.lifecycle.launchRef);
      await this.ingress.select(selected, web, lifecycle);
      const proof = await this.installationHost.observePrepared(selected);
      this.journal.readExisting(state => {
        this.installationHost.assertPreparedObservation(state, proof);
        continuation.selection = canonicalJson({ active: state.active, transfer: state.handoffs["original-bootstrap"] });
      });
      this.#assertManagedContinuation(continuation, reference);
      continuation.phase = "prepared";
      return Object.freeze({ ...reference });
    } catch (reason) {
      continuation.failure = { reason };
      throw reason;
    }
  }

  #assertManagedContinuation(continuation, reference) {
    assert(continuation === this.#managedBootstrap && !continuation.failure &&
      canonicalJson(continuation.reference) === canonicalJson(reference) &&
      continuation.host === this.installationHost && continuation.custody === this.custody &&
      continuation.journal === this.journal && continuation.owner === this.owner &&
      continuation.launches === this.launches && continuation.ingress === this.ingress,
    "The original managed bootstrap continuation changed; retain its pending roots.");
  }

  async completeManagedBootstrap(reference) {
    reference = structuredClone(reference);
    const continuation = this.#managedBootstrap;
    assert(continuation?.phase === "prepared", "Complete the original prepared managed bootstrap exactly once.");
    this.#assertManagedContinuation(continuation, reference);
    continuation.phase = "completing";
    try {
      await this.custody.assertCurrent();
      this.#assertManagedContinuation(continuation, reference);
      const state = await this.journal.read();
      assert(canonicalJson({ active: state.active, transfer: state.handoffs["original-bootstrap"] }) === continuation.selection,
        "The original managed preparation changed before final activation.");
      await this.activate(reference.operationId);
      await this.owner.observe({ operationId: reference.operationId });
      const completed = await this.owner.completeManagedBootstrapTransfer(reference, { newHostIdentity: this.custody.identity });
      this.#assertManagedContinuation(continuation, reference);
      assert(completed?.stage === "complete", "Managed startup retains admission until its actual completed ownership checkpoint.");
      continuation.phase = "complete";
      this.#installing = false;
      return completed;
    } catch (reason) {
      continuation.failure = { reason };
      throw reason;
    }
  }

  async status() {
    const state = await this.journal.read();
    const operations = new Map(
      [
        ...operationPage(state),
        unfinishedOperation(state),
        state.active && state.operations[state.active.operationId],
      ]
        .filter(Boolean)
        .map((operation) => [operation.id, operation]),
    );
    return {
      protocolVersion: 1,
      active: state.active,
      operations: [...operations.values()].map((operation) => ({
        id: operation.id,
        stage: operation.stage,
        release: operation.manifest.release,
        manifestDigest: operation.manifestDigest,
        diagnostic: this.bootstrapFailure?.operationId === operation.id
          ? this.bootstrapFailure.diagnostic : operation.diagnostic ?? null,
      })),
    };
  }

  async activate(operationId) {
    assert(
      this.launches && this.ingress,
      "Original role launcher and public ingress configuration are required.",
    );
    const active = (await this.journal.read()).active;
    assert(
      active?.operationId === operationId && active.runtimes?.web,
      "The committed web generation is not selected.",
    );
    for (const [role, runtime] of Object.entries(active.runtimes))
      if (role !== "web") {
        if (role === "host") {
          assert(this.installationHost, "The actual received installation host is required.");
          await this.installationHost.observe(active);
          continue;
        }
        assert(
          runtime.launchRef,
          "Original writer/bootstrap ownership transfer is required before web launch.",
        );
        await this.launches.observe(runtime.launchRef);
      }
    const web = await this.launches.launch(operationId, "web");
    const current = (await this.journal.read()).active;
    assert(
      current?.operationId === operationId &&
        current.generation === active.generation,
      "Selection changed during role activation.",
    );
    const lifecycle = await this.launches.observe(current.runtimes.lifecycle.launchRef);
    await this.ingress.select(current, web, lifecycle);
  }

  async observeRuntimeSelection(active) {
    assert(
      this.launches && this.ingress,
      "The original host role/ingress observers are unavailable.",
    );
    const selected = canonicalJson(active);
    const runtimes = {};
    for (const role of ["web", "lifecycle", "broker", "host"]) {
      if (role === "host") {
        assert(this.installationHost, "The actual received installation host is required.");
        runtimes.host = await this.installationHost.observe(active);
        continue;
      }
      assert(
        active.runtimes?.[role]?.launchRef,
        `The original ${role} launch reference is required.`,
      );
      runtimes[role] = await this.launches.observe(
        active.runtimes[role].launchRef,
      );
      assert(
        runtimes[role].hostInstanceId === this.hostInstanceId &&
          runtimes[role].admission === "active" &&
          runtimes[role].endpointIdentity,
        "A foreign host launch cannot prove this selection.",
      );
    }
    const ingress = await this.ingress.observe(active);
    const attachments = await readRoleJson(
      runtimes.lifecycle.endpoint,
      "/internal/lifecycle/attachments",
    );
    assertAttachmentOwners(attachments, runtimes);
    const after = await readRoleJson(
      runtimes.lifecycle.endpoint,
      "/internal/lifecycle/attachments",
    );
    assert(
      canonicalJson(after) === canonicalJson(attachments),
      "Original broker/session/client attachments changed during observation.",
    );
    for (const [role, runtime] of Object.entries(runtimes)) {
      const current = role === "host"
        ? await this.installationHost.observe(active)
        : await this.launches.observe(active.runtimes[role].launchRef);
      assert(
        canonicalJson(current) === canonicalJson(runtime),
        "Original role invocation or endpoint changed during attachment observation.",
      );
      runtimes[role] = current;
    }
    assert(
      canonicalJson(await this.ingress.observe(active)) ===
        canonicalJson(ingress) &&
        canonicalJson((await this.journal.read()).active) === selected,
      "Original ingress/selection changed during attachment observation.",
    );
    return {
      generation: active.generation,
      manifestDigest: active.manifestDigest,
      writerGeneration: active.runtimes.web.generation,
      runtimeReady: true,
      attachmentsReady: true,
      hostInstanceId: this.hostInstanceId,
      runtimes,
      ingress,
      attachments,
    };
  }

  async drainEndpoints() {
    if (this.ingress?.server.listening) await this.ingress.close();
    if (this.server?.listening)
      await new Promise((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
  }

  async close() {
    await this.drainEndpoints();
    await this.job?.finished;
    // Original lock custody remains held until durable delegation. Closing HTTP is not writer settlement.
  }
}

function assertAttachmentOwners(value, runtimes) {
  assert(
    value?.runtime?.instanceId === runtimes.lifecycle.instanceId &&
      value.runtime.pid === runtimes.lifecycle.owner.pid &&
      `${value.runtime.bootId}:${value.runtime.processStarted}` ===
        runtimes.lifecycle.owner.identity &&
      value.sessions?.lifecycle?.ownerInstanceId ===
        runtimes.lifecycle.instanceId &&
      value.sessions.lifecycle.generation ===
        String(runtimes.lifecycle.generation) &&
      value.broker?.brokerInstanceId === runtimes.broker.instanceId &&
      value.broker.stopping === false,
    "Attachment facts do not belong to the original lifecycle/broker owners.",
  );
  assert(
    Array.isArray(value.sessions.sessions) &&
      Array.isArray(value.sessions.attachments) &&
      Array.isArray(value.broker.allocations),
    "Original attachment collections are unavailable.",
  );
  assertOriginalAttachmentJoins(value.sessions, value.broker);
}

async function privateSocketDirectory(socketPath) {
  if (!path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100)
    throw new Error("An absolute private control socket path is required.");
  const directory = path.dirname(socketPath),
    info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o700 ||
    (await fs.realpath(directory)) !== directory
  )
    throw new Error(
      "The control socket requires a private owned directory with mode 0700.",
    );
}

export async function requestReleaseHost(socketPath, method, url, body) {
  await privateSocketDirectory(socketPath);
  const info = await fs.lstat(socketPath);
  if (
    !info.isSocket() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o777) !== 0o600
  )
    throw new Error(
      "The control endpoint requires a private owned socket with mode 0600.",
    );
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        method,
        path: url,
        headers: { "content-type": "application/json" },
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_CONTROL_BYTES)
            response.destroy(
              new Error("Installation response exceeds its size limit."),
            );
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve({
              statusCode: response.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.setTimeout(10_000, () =>
      request.destroy(new Error("Installation control request timed out.")),
    );
    request.on("error", reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
