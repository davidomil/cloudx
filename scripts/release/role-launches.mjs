import { randomUUID, createHash } from "node:crypto";
import { spawnOriginalChild } from "./original-child.mjs";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import http from "node:http";
import {
  assert,
  canonicalJson,
  resolveComponentClosure,
  relativePath,
} from "./manifest.mjs";
import { ReleaseJournal, findOperationByDigest } from "./journal.mjs";
import { processIdentity } from "./process-identity.mjs";
import { RoleCustodyChannel, assertCustodyOffer } from "./role-custody.mjs";
import { OriginalConnectedChannel } from "./original-channel.mjs";
import { SystemdOriginalPlacement } from "./systemd-original-placement.mjs";
import { ManagedRolePlacement, readManagedRoleScope } from "./managed-role-placement.mjs";
import { ManagedRoleStartupExchange } from "./managed-role-startup-exchange.mjs";
import { ManagedStartupConfig } from "./managed-startup-config.mjs";
import { ApplicationDependencies, readApplicationDependencyCommand } from "./application-dependencies.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { credentialMutationKinds } from "./credential-mutations.mjs";



import { plannerCommandKinds } from "./planner-executions.mjs";

const roles = ["web", "lifecycle", "broker", "host"];
const processEnvironment = ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "TZ"];
const roleEnvironment = {
  web: new Set([...processEnvironment, "CLOUDX_TRUSTED_ORIGINS"]),
  lifecycle: new Set([
    ...processEnvironment,
    "CLOUDX_DATA_DIR",
    "CLOUDX_ALLOWED_ROOTS",
    "CLOUDX_TRUSTED_ORIGINS",
    "CLOUDX_LOG_LEVEL",
    "CLOUDX_ASR_URL",
    "CLOUDX_ASR_TIMEOUT_MS",
    "CLOUDX_VOICE_MODEL",
    "CLOUDX_APP_SERVER_ENABLED",
    "CLOUDX_AUTOMATION_START_DISABLED",
    "CLOUDX_TERMINAL_REPLAY_BYTES",
    "CLOUDX_VOICE_AUDIO_UPLOAD_MAX_BYTES",
    "CLOUDX_DOCUMENTATION_URL",
    "CLOUDX_DOCUMENTATION_TIMEOUT_MS",
    "CLOUDX_DOCUMENTATION_RESPONSE_MAX_BYTES",
    "CLOUDX_DOCUMENTATION_UPLOAD_MAX_BYTES",
    "CLOUDX_VOICE_DEBUG_TRANSCRIPTS",
  ]),
  broker: new Set([
    ...processEnvironment,
    "CLOUDX_DATA_DIR",
    "CLOUDX_TERMINAL_REPLAY_BYTES",
    "CLOUDX_LOG_LEVEL",
  ]),
};
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const digest = (value) =>
  `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
const reference = (allocation) => ({
  operationId: allocation.operationId,
  role: allocation.role,
  allocationId: allocation.allocationId,
});
const transferReference = ({ operationId, attempt, transferId }) => ({
  operationId, attempt, transferId,
});
const custodyKey = (ref, transferId) => `${transferId}:${ref.allocationId}`;
function managedPlacementBinding({ host, execution, scope }) {
  const { parentPID: _parent, ...self } = host.self;
  const { activeState: _active, subState: _substate, ...unit } = host.unit;
  return { host: { ...host, self, unit }, execution, scope };
}
function transferBinding({ stage: _stage, mutator: _mutator, roleCustody: _offers, ...binding }) {
  return binding;
}
function invocationBinding({ transferId, unit, execution, binding }) {
  return { transferId, unit, execution, binding };
}
function custodyCheckpoint(state) {
  const transfer = state.handoffs["original-bootstrap"];
  return {
    transfer,
    active: state.active,
    operation: state.operations[transfer?.operationId],
  };
}
function assertCustodyCheckpoint(state, checkpoint) {
  assert(same(custodyCheckpoint(state), checkpoint),
    "Original custody phase, complete transfer, active selection or pending operation changed during its exchange.");
}
function failReservation(reservation, reason) {
  if (!reservation.failed) {
    reservation.failed = true;
    reservation.failure = reason;
  } else if (!Object.is(reason, reservation.failure)) {
    if (reason instanceof AggregateError && reason.errors.some((error) => Object.is(error, reservation.failure)))
      reservation.failure = reason;
    else if (!(reservation.failure instanceof AggregateError &&
      reservation.failure.errors.some((error) => Object.is(error, reason))))
      reservation.failure = new AggregateError([reservation.failure, reason],
        "Original role custody has independent unknown outcomes.", { cause: reservation.failure });
  }
}

/** Original parent allocations; the existing journal protects every launch before effects. */
export class OriginalRoleLaunches {
  #live = new Map();
  #launching = new Map();
  #receivedCustody = new Map();
  #acceptedCustody = new WeakMap();
  #custodyObservations = new WeakMap();
  #custodyReservations = new Map();
  #recipientParentFailure;
  #placement;
  #managedStartup;
  #managedLocalTreeSource;
  #managedLocalTrees = new WeakMap();
  #credentialMutationOwner;
  #credentialDataDir;
  constructor({
    journal,
    store,
    hostInstanceId,
    configurations = {},
    parent = process,
    placement,
    startup,
  }) {
    const managed = placement instanceof ManagedRolePlacement &&
      Object.getPrototypeOf(placement) === ManagedRolePlacement.prototype;
    assert(
      managed || (placement instanceof SystemdOriginalPlacement &&
        Object.getPrototypeOf(placement) === SystemdOriginalPlacement.prototype),
      "Original role launches require the concrete original placement authority.",
    );
    assert(managed ? startup instanceof ManagedStartupConfig &&
      Object.getPrototypeOf(startup) === ManagedStartupConfig.prototype && Object.isFrozen(startup) &&
      Reflect.ownKeys(startup).length === 0 : startup === undefined,
    "Only managed role placement requires the original retained startup descriptor.");
    this.#placement = placement;
    this.#managedStartup = startup;
    if (managed) this.#managedLocalTreeSource = Object.freeze({ journal, store, hostInstanceId,
      root: journal.root, file: journal.file, storeRoot: store?.root });
    this.journal = journal;
    this.store = store;
    this.hostInstanceId = hostInstanceId;
    this.configurations = structuredClone(configurations);
    this.#credentialDataDir = configurations.lifecycle?.env?.CLOUDX_DATA_DIR;
    // Only public sendHandle delivery on this host's original parent channel can populate custody.
    parent.on("message", (message, handle) => {
      if (message?.type !== "cloudx-role-custody-receive") return;
      const key = `${message.transferId}:${message.allocationId}`;
      if (this.#receivedCustody.has(key)) {
        const received = this.#receivedCustody.get(key);
        received.duplicates ??= [];
        received.duplicates.push(handle);
        if (!received.failed) {
          received.failed = true;
          received.fault = new Error("Duplicate original role custody delivery.");
        }
        return;
      }
      const received = {
        handle, parent,
        failed: !!this.#recipientParentFailure,
        fault: this.#recipientParentFailure?.reason,
      };
      this.#receivedCustody.set(key, received);
      try {
        received.message = structuredClone(message);
      } catch (reason) {
        if (!received.failed) {
          received.failed = true;
          received.fault = reason;
        }
      }
    });
    const failed = (reason) => {
      this.#recipientParentFailure ??= { reason };
      for (const received of this.#receivedCustody.values()) {
        if (!received.failed) {
          received.failed = true;
          received.fault = this.#recipientParentFailure.reason;
        }
      }
    };
    parent.on("error", failed);
    parent.on("disconnect", () => failed(new Error("Original recipient parent disconnected before custody commit.")));
  }

  #readSnapshot(ref, assertSource) {
    assertSource?.();
    return this.journal.readExisting((state) => {
      const active = structuredClone(state.active);
      const transfer = structuredClone(state.handoffs["original-bootstrap"]);
      const operations = {};
      for (const id of new Set([ref.operationId, active?.operationId, transfer?.operationId])) {
        if (typeof id === "string" && id.length) {
          const operation = state.operations[id];
          if (operation) operations[id] = structuredClone(operation);
        }
      }
      const allocation = operations[ref.operationId]?.roleLaunches?.[ref.role];
      const leaseId = `role:${ref.allocationId}`;
      const lease = state.leases[leaseId];
      return {
        schema: state.schema,
        revision: state.revision,
        active,
        operations,
        handoffs: { "original-bootstrap": transfer },
        leases: lease ? { [leaseId]: structuredClone(lease) } : {},
        origin: allocation
          ? structuredClone(findOperationByDigest(state, allocation.manifestDigest))
          : undefined,
      };
    });
  }

  async launch(operationId, role) {
    assert(roles.includes(role), "Unknown installation role.");
    const key = `${operationId}:${role}`;
    assert(
      !this.#launching.has(key),
      "This original role launch is already pending.",
    );
    const work = this.#launch(operationId, role);
    this.#launching.set(key, work);
    try {
      return await work;
    } finally {
      this.#launching.delete(key);
    }
  }

  async #launch(operationId, role) {
    if (this.#managedStartup) await this.#assertManagedStartup();
    const allocation = await this.journal.withTransaction((state) => {
      const selected = state.active?.runtimes?.[role];
      assert(
        state.active?.operationId === operationId && selected,
        "The role is not selected.",
      );
      if (selected.launchRef)
        return this.#requireOriginal(state, selected.launchRef);
      const operation = state.operations[operationId];
      assert(
        operation?.stage === "committed",
        "Only a committed operation can allocate a role.",
      );
      assert(
        !operation.roleLaunches?.[role],
        "An existing role allocation requires original reconciliation, never replay.",
      );
      assert(
        role !== "host",
        "Host startup requires the original bootstrap helper, not a role child.",
      );
      if (role !== "web")
        assertRoleSelection(
          state,
          {
            operationId,
            attempt: operation.attempt,
            role,
            generation: selected.generation,
            manifestDigest: selected.manifestDigest,
            componentDigest: selected.componentDigest,
          },
          this.hostInstanceId,
        );
      const origin = findOperationByDigest(state, selected.manifestDigest);
      assert(origin, "The selected role manifest is unavailable.");
      const manifest = origin.manifest;
      const entry = manifest.entrypoints[role],
        node = manifest.entrypoints.node,
        bootstrap = manifest.entrypoints["role-bootstrap"];
      assert(
        entry && node && bootstrap,
        "Role, Node interpreter and role bootstrap must be approved entrypoints.",
      );
      assert(
        !node.args?.length && !bootstrap.args?.length && !entry.args?.length,
        "Interpreter/bootstrap option injection is forbidden.",
      );
      const components = resolveComponentClosure(manifest, [entry.componentId]);
      const file = (entrypoint) => {
        const component = manifest.components.find(
          (item) => item.id === entrypoint.componentId,
        );
        assert(
          components.includes(component?.digest),
          "Interpreter and bootstrap must belong to the approved complete role closure.",
        );
        return path.join(
          this.store.componentPath(component.digest),
          entrypoint.path,
        );
      };
      const config = this.configurations[role];
      assert(
        config &&
          Object.keys(config).sort().join() ===
            (role === "web" ? "assets,endpoint,env" : "endpoint,env") &&
          path.isAbsolute(config.endpoint) &&
          !/\s|\0/.test(config.endpoint) &&
          Buffer.byteLength(config.endpoint) <= 100,
        "An explicit private role endpoint and environment are required.",
      );
      assert(
        config.env &&
          Object.getPrototypeOf(config.env) === Object.prototype &&
          Object.entries(config.env).every(
            ([name, value]) =>
              roleEnvironment[role].has(name) &&
              typeof value === "string" &&
              !value.includes("\0"),
          ) &&
          Buffer.byteLength(canonicalJson(config)) <= 65536,
        "Role launch configuration is invalid or exceeds its budget.",
      );
      assert(
        !Object.keys(config.env).some(
          (name) =>
            /^(NODE_|LD_|DYLD_)/.test(name) ||
            [
              "CLOUDX_RELEASE_ROOT",
              "CLOUDX_RELEASE_GENERATION",
              "CLOUDX_RELEASE_MANIFEST_DIGEST",
              "CLOUDX_WEB_SOCKET",
              "CLOUDX_LIFECYCLE_SOCKET",
              "CLOUDX_WEB_DIST_DIR",
              "CLOUDX_BROKER_SOCKET",
              "CLOUDX_ROLE_ALLOCATION_ID",
            ].includes(name),
        ),
        "Interpreter injection and configured runtime authority overrides are forbidden.",
      );
      const assets = manifest.components.find(
        (item) => item.id === config.assets?.componentId,
      );
      assert(
        role !== "web" ||
          (config.assets &&
            Object.keys(config.assets).sort().join() === "componentId,path" &&
            assets &&
            components.includes(assets.digest) &&
            relativePath(config.assets.path) &&
            assets.files.some((file) =>
              file.path.startsWith(`${config.assets.path}/`),
            )),
        "Web assets must name an explicit directory in the approved complete role closure.",
      );
      const lifecycleRef = state.active.runtimes.lifecycle?.launchRef;
      const lifecycle =
        lifecycleRef &&
        state.operations[lifecycleRef.operationId]?.roleLaunches?.lifecycle;
      assert(
        role !== "web" ||
          (lifecycle &&
            lifecycle.allocationId === lifecycleRef.allocationId &&
            lifecycle.hostInstanceId === this.hostInstanceId &&
            path.isAbsolute(lifecycle.endpoint)),
        "Web launch requires the original selected lifecycle endpoint binding.",
      );
      assert(
        path.isAbsolute(this.journal.root),
        "Original installation root is required for role configuration.",
      );
      const allocation = {
        schema: 1,
        installationRoot: this.journal.root,
        allocationId: randomUUID(),
        hostInstanceId: this.hostInstanceId,
        operationId,
        attempt: operation.attempt,
        role,
        generation: selected.generation,
        manifestDigest: selected.manifestDigest,
        componentDigest: selected.componentDigest,
        components,
        componentDirectories: components.map((component) =>
          this.store.componentPath(component),
        ),
        entrypoint: structuredClone(entry),
        interpreter: structuredClone(node),
        bootstrap: structuredClone(bootstrap),
        command: file(node),
        args: [...(node.args ?? []), file(bootstrap), ...(this.#managedStartup ? [this.#managedStartup.file] : [])],
        entry: file(entry),
        endpoint: config.endpoint,
        ...(role === "web"
          ? {
              lifecycleEndpoint: lifecycle.endpoint,
              assetsDirectory: path.join(
                this.store.componentPath(assets.digest),
                config.assets.path,
              ),
            }
          : {}),
        observationHost:
          role === "web"
            ? new URL(config.env.CLOUDX_TRUSTED_ORIGINS?.split(",")[0]).host
            : "localhost",
        stage: "accepted",
      };
      allocation.configurationDigest = digest(this.#configuration(allocation));
      allocation.allocationDigest = digest(allocation);
      operation.roleLaunches ??= {};
      operation.roleLaunches[role] = allocation;
      selected.launchRef = reference(allocation);
      state.leases[`role:${allocation.allocationId}`] = {
        id: `role:${allocation.allocationId}`,
        kind: "role-launch",
        components,
        consumer: reference(allocation),
        hostInstanceId: this.hostInstanceId,
      };
      return structuredClone(allocation);
    });
    if (allocation.stage === "live") return this.observe(allocation);
    assert(
      allocation.stage === "accepted" &&
        allocation.hostInstanceId === this.hostInstanceId,
      "Unknown role launch remains protected; it cannot be replayed.",
    );
    try {
      const state = this.#readSnapshot(allocation);
      const origin = state.origin;
      for (const component of origin.manifest.components.filter((item) =>
        allocation.components.includes(item.digest),
      ))
        assert(
          await this.store.has(component),
          "The approved role closure is missing or changed.",
        );
      const executable = await fs.open(
        allocation.command,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const magic = Buffer.alloc(4);
        await executable.read(magic, 0, 4, 0);
        assert(
          magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])),
          "The approved Node interpreter must be a native ELF executable.",
        );
      } finally {
        await executable.close();
      }
      await this.#current(allocation);
      const config = this.#configuration(allocation);
      assert(
        digest(config) === allocation.configurationDigest,
        "Original role configuration changed before dispatch.",
      );
      const child = spawnOriginalChild(allocation.command, allocation.args, {
        env: { ...config.env },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        shell: false,
      });
      const live = { child, allocation, fault: null, receipt: null, executionId: randomUUID() };
      this.#live.set(allocation.allocationId, live);
      if (role === "lifecycle") this.#serveApplicationDependencies(allocation, live);
      const failed = (reason) => {
        if (live.failure) return;
        live.failure = { reason };
        live.fault = reason;
      };
      child.once("exit", () =>
        failed(new Error(
          "The original role process exited; writer settlement remains unknown.",
        )),
      );
      child.on("error", failed);
      if (this.#managedStartup)
        live.exchange = new ManagedRoleStartupExchange({ child, reference: reference(allocation),
          allocationDigest: allocation.allocationDigest, executionId: live.executionId });
      const ready = this.#managedStartup ? undefined : new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () =>
            reject(
              new Error("Original role bootstrap timed out; keep its roots."),
            ),
          10_000,
        );
        const fail = (error) => {
          clearTimeout(deadline);
          reject(error);
        };
        child.once("error", fail);
        child.once("exit", () => fail(live.fault));
        child.once("message", (message) => {
          clearTimeout(deadline);
          resolve(message);
        });
      });
      // Attach rejection handling before spawn/PID inspection awaits; failure never releases this allocation.
      ready?.catch(() => undefined);
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      const identity = await processIdentity(child.pid);
      assert(
        identity,
        "The original launched process has no boot/start identity.",
      );
      const pidNamespace = await fs.readlink(`/proc/${child.pid}/ns/pid`);
      assert(
        /^pid:\[\d+\]$/.test(pidNamespace),
        "Original role PID namespace is unavailable.",
      );
      live.execution = {
        executionId: live.executionId,
        pid: child.pid,
        identity,
        bootId: identity.split(":")[0],
        pidNamespace,
        owner: {
          kind: "installation",
          hostInstanceId: allocation.hostInstanceId,
          operationId: allocation.operationId,
          attemptId: allocation.attempt,
        },
      };
      if (this.#managedStartup) {
        live.candidate = await this.#placement.retainChild({ child, allocationId: allocation.allocationId,
          role, allocationDigest: allocation.allocationDigest, command: allocation.command, args: allocation.args });
        await live.exchange.waitListening();
        await this.#assertManagedStartup();
        await this.#placement.assertRetained(live.candidate);
        live.exchange.assertCurrent();
        await this.#record(allocation, stored => {
          assert(stored.stage === "accepted" && !stored.execution && !stored.placement,
            "Only the original pending role can record its first retained execution.");
          stored.execution = structuredClone(live.execution);
        });
        await this.#assertManagedStartup();
        await this.#placement.assertRetained(live.candidate);
        this.journal.readExisting(state => this.#assertPendingManagedDispatch(state, allocation, live));
        live.exchange.assertCurrent();
        await live.exchange.place();
        live.managedScope = await this.#placement.acceptScope(live.candidate);
        allocation.placement = readManagedRoleScope({ kind: "managed-role-scope",
          observation: await this.#placement.assertCurrent(live.managedScope) });
      } else {
        live.invocation = await this.#placement.placeRole(child, {
          allocationId: allocation.allocationId,
          role,
        });
        assert(
          live.invocation.child === child &&
            live.invocation.scope?.execution.pid === live.execution.pid &&
            live.invocation.scope.execution.processIdentity === live.execution.identity &&
            live.invocation.scope.execution.pidNamespace === live.execution.pidNamespace,
          "Original role placement does not match the actual launched execution.",
        );
        allocation.placement = structuredClone(live.invocation.scope);
      }
      await this.#rolePlacementCurrent(allocation, live);
      await this.#record(allocation, (stored) => {
        stored.stage = "dispatched";
        stored.execution = live.execution;
        stored.placement = structuredClone(allocation.placement);
      });
      await this.#current(allocation);
      assert(!live.fault, "Original role invocation changed before bootstrap.");
      let receipt;
      if (this.#managedStartup) {
        live.exchange.assertCurrent();
        receipt = await live.exchange.start(allocation, live.execution);
        live.exchange.assertCurrent();
      } else {
        child.send(
          { type: "cloudx-role-start", allocation, execution: live.execution },
          (error) => {
            if (error) live.fault ??= error;
          },
        );
        receipt = await ready;
      }
      assert(
        receipt?.type === "cloudx-role-ready" &&
          Object.keys(receipt).sort().join() ===
            "allocationDigest,endpoint,instanceId,pid,processIdentity,type" &&
          receipt.allocationDigest === allocation.allocationDigest &&
          receipt.endpoint === allocation.endpoint &&
          receipt.pid === live.execution.pid &&
          receipt.processIdentity === identity &&
          typeof receipt.instanceId === "string" &&
          /^[a-f0-9-]{36}$/.test(receipt.instanceId),
        "Bootstrap receipt does not belong to the original parent allocation.",
      );
      live.receipt = structuredClone(receipt);
      live.admission = role === "web" ? "active" : "passive";
      await this.observe(allocation);
      await this.#record(allocation, (stored) => {
        stored.stage = "live";
        stored.receipt = live.receipt;
        stored.endpointIdentity = live.endpointIdentity ?? null;
        stored.admission = live.admission;
      });
      const observed = await this.observe(allocation);
      if (live.exchange) {
        live.exchangeClosed = true;
        live.exchange.close();
      }
      return observed;
    } catch (error) {
      const live = this.#live.get(allocation.allocationId);
      if (live?.exchange && !live.exchangeClosed) {
        live.exchangeClosed = true;
        try { live.exchange.close(); }
        catch (cleanup) { error = new AggregateError([error, cleanup], "Original managed startup and its IPC cleanup failed.", { cause: error }); }
      }
      try {
        await this.#record(allocation, (stored) => {
          stored.stage = "unknown";
          stored.diagnostic = String(error?.message ?? error).slice(0, 4096);
        });
      } catch (recording) {
        throw new AggregateError(
          [error, recording],
          "Original role launch failed and its unknown-state checkpoint also failed; retain all roots.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  bindCredentialMutationOwner(owner) {
    assert(!this.#credentialMutationOwner && owner instanceof InstallationOwner && owner.journal === this.journal,
      "Bind the original installation credential writer exactly once.");
    this.#credentialMutationOwner = owner;
  }

  assertAccountCredentialWriter(state, allocation) {
    const live = this.#live.get(allocation.allocationId);
    const stored = this.#requireOriginal(state, reference(allocation));
    assertRoleOwnership(state, stored, this.hostInstanceId);
    const lease = state.leases[`role:${allocation.allocationId}`];
    assert(live && live.allocation === allocation && allocation.role === "lifecycle" && !live.failure && !live.fault &&
      live.child.connected && live.child.exitCode === null && live.child.signalCode === null &&
      live.admission === "active" && stored.admission === "active" && stored.stage === "live" && !stored.custody &&
      same(stored.execution, live.execution) && same(stored.placement, allocation.placement) &&
      lease?.kind === "role-launch" && lease.hostInstanceId === this.hostInstanceId &&
      same(lease.consumer, reference(allocation)) && same(lease.components, allocation.components),
    "Account credential mutation requires the exact admitted original lifecycle child and roots.");
    return live.receipt.instanceId;
  }

  accountCredentialContext(state, allocation, owner) {
    assert(owner === this.#credentialMutationOwner, "The bound original credential owner is required.");
    const instanceId = this.assertAccountCredentialWriter(state, allocation);
    assert(typeof this.#credentialDataDir === "string" && path.isAbsolute(this.#credentialDataDir),
      "The original lifecycle credential data configuration is unavailable.");
    return { instanceId, dataDir: this.#credentialDataDir,
      execution: structuredClone(state.operations[allocation.operationId].roleLaunches.lifecycle.execution) };
  }







  #serveApplicationDependencies(allocation, live) {
    const channel = { sequence: 0, pending: 0, tail: Promise.resolve() };
    live.applicationDependencies = channel;
    const assertWriter = (state) => {
      const stored = this.#requireOriginal(state, reference(allocation));
      assertRoleOwnership(state, stored, this.hostInstanceId);
      const lease = state.leases[`role:${allocation.allocationId}`];
      assert(
        !live.failure && !live.fault && live.child.connected &&
          live.child.exitCode === null && live.child.signalCode === null &&
          live.admission === "active" && stored.admission === "active" &&
          stored.stage === "live" && !stored.custody &&
          same(stored.execution, live.execution) && same(stored.placement, allocation.placement) &&
          lease?.kind === "role-launch" && lease.hostInstanceId === this.hostInstanceId &&
          same(lease.consumer, reference(allocation)) && same(lease.components, allocation.components),
        "Original receiving work requires its actual admitted lifecycle and complete role roots.",
      );
    };
    const writer = new ApplicationDependencies({
      withTransaction: (change) => this.journal.withTransaction((state) => {
        assertWriter(state);
        return change(state);
      }),
    });
    const fail = (reason) => {
      live.failure ??= { reason };
      live.fault = live.failure.reason;
    };
    const send = (message) => new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        const error = new Error("Original receiving reply send is unknown; retain all roots.");
        fail(error);
        reject(error);
      }, 10_000);
      const sent = (error) => {
        clearTimeout(deadline);
        if (error != null) {
          fail(error);
          reject(error);
        } else resolve();
      };
      try { live.child.send(message, sent); }
      catch (error) { sent(error); }
    });
    const receive = (message, handle) => {
      if (message?.type !== "cloudx-application-dependencies") return;
      let request, command, invalid;
      try {
        request = structuredClone(message);
        assert(
          handle == null && Object.keys(request).sort().join() ===
            "allocationDigest,command,requestId,sequence,type" &&
            Buffer.byteLength(canonicalJson(request)) <= 65536 &&
            request.allocationDigest === allocation.allocationDigest &&
            typeof request.requestId === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.requestId) &&
            Number.isSafeInteger(request.sequence) && request.sequence === channel.sequence + 1 &&
            channel.pending < 1024,
          "An exact bounded original receiving command is required.",
        );
        command = readApplicationDependencyCommand(request.command);
        assert(command.kind !== "cancel-unstarted-session",
          "Remote unstarted-session cancellation lacks original local effect exclusion; retain its roots.");
        channel.sequence = request.sequence;
      } catch (error) {
        invalid = { reason: error };
        fail(error);
        live.child.removeListener("message", receive);
      }
      if (!request || channel.pending >= 1024) return;
      channel.pending++;
      const work = channel.tail.then(async () => {
        const response = { type: "cloudx-application-dependency-result", allocationDigest: allocation.allocationDigest,
          sequence: request.sequence, requestId: request.requestId };
        try {
          if (invalid) throw invalid.reason;
          if (live.failure) throw live.failure.reason;
          await this.#current(allocation);
          const result = credentialMutationKinds.includes(command.kind)
            ? await this.#credentialMutationOwner.dispatchAccountCredentialMutation(allocation, command, this)
            : plannerCommandKinds.includes(command.kind)
              ? await this.#credentialMutationOwner.dispatchPlannerCommand(allocation, command, this)
            : await writer.apply(command);
          await this.#current(allocation);
          this.journal.readExisting(assertWriter);
          await send({ ...response, ok: true, result: result ?? null });
        } catch (error) {
          fail(error);
          try {
            await send({ ...response, ok: false, error: String(error?.message ?? error).slice(0, 1024) });
          } catch (replyFailure) {
            channel.replyFailure ??= { reason: replyFailure };
          }
        }
      });
      channel.tail = work.finally(() => { channel.pending--; });
      void channel.tail.catch(fail);
    };
    live.child.on("message", receive);
    live.child.once("disconnect", () => {
      fail(new Error("The original receiving parent channel disconnected; retain all roots."));
      live.child.removeListener("message", receive);
    });
    live.child.once("exit", () => live.child.removeListener("message", receive));
  }

  #configuration(allocation) {
    return {
      endpoint: allocation.endpoint,
      env: {
        ...this.configurations[allocation.role].env,
        ...(this.#managedStartup ? { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid()}/bus`,
          ...(allocation.role === "lifecycle" ? { CLOUDX_RELEASE_CONTROL_SOCKET: this.#managedStartup.configuration.host.socketPath } : {}) } : {}),
        CLOUDX_RELEASE_ROOT: this.journal.root,
        CLOUDX_RELEASE_GENERATION: String(allocation.generation),
        CLOUDX_RELEASE_MANIFEST_DIGEST: allocation.manifestDigest,
        CLOUDX_ROLE_ALLOCATION_ID: allocation.allocationId,
        ...(allocation.role === "web"
          ? {
              CLOUDX_WEB_SOCKET: allocation.endpoint,
              CLOUDX_LIFECYCLE_SOCKET: allocation.lifecycleEndpoint,
              CLOUDX_WEB_DIST_DIR: allocation.assetsDirectory,
            }
          : allocation.role === "lifecycle"
            ? { CLOUDX_LIFECYCLE_SOCKET: allocation.endpoint }
            : { CLOUDX_BROKER_SOCKET: allocation.endpoint }),
      },
    };
  }

  async #assertManagedStartup(assertSource) {
    assertSource?.();
    await ManagedStartupConfig.prototype.assertCurrent.call(this.#managedStartup);
    assertSource?.();
    this.journal.readExisting(state => this.#assertManagedStartupState(state));
  }

  #assertManagedStartupState(state) {
    const configuration = this.#managedStartup.configuration.host;
    assert(configuration.root === this.journal.root && same(configuration.roleConfigurations, this.configurations),
      "The original managed role configuration or installation root changed.");
    ReleaseJournal.prototype.assertOriginalMutator.call(this.journal, state);
    const transfer = state.handoffs["original-bootstrap"];
    assert(transfer?.bootstrap?.topology === "managed-service-child" &&
      transfer.bootstrap.configurationFile === this.#managedStartup.file &&
      transfer.bootstrap.bootTargetDigest === this.#managedStartup.bootTargetDigest &&
      transfer.mutator?.identity?.hostInstanceId === this.hostInstanceId &&
      transfer.mutator.identity.pid === process.pid,
    "Managed role startup requires the original C mutator and retained service descriptor.");
  }

  #assertPendingManagedDispatch(state, allocation, live) {
    this.#assertManagedStartupState(state);
    const selected = state.active?.runtimes?.[allocation.role];
    const operation = state.operations[allocation.operationId];
    const stored = operation?.roleLaunches?.[allocation.role];
    const leaseId = `role:${allocation.allocationId}`;
    assert(!live.failure && !live.fault && live.candidate && !live.managedScope &&
      live.child.connected && live.child.exitCode === null && live.child.signalCode === null &&
      operation?.stage === "committed" && operation.attempt === allocation.attempt &&
      selected && same(selected.launchRef, reference(allocation)) && selected.generation === allocation.generation &&
      selected.manifestDigest === allocation.manifestDigest && selected.componentDigest === allocation.componentDigest &&
      same(stored, { ...allocation, execution: live.execution }) &&
      same(state.leases[leaseId], { id: leaseId, kind: "role-launch", components: allocation.components,
        consumer: reference(allocation), hostInstanceId: this.hostInstanceId }),
    "The original pending role selection, complete execution or roots changed before placement dispatch.");
    if (allocation.role !== "web") assertRoleSelection(state, allocation, this.hostInstanceId);
  }

  #requireOriginal(state, ref) {
    const allocation =
      state.operations[ref.operationId]?.roleLaunches?.[ref.role];
    assert(
      allocation &&
        same(reference(allocation), ref) &&
        (allocation.custody?.hostInstanceId ?? allocation.hostInstanceId) ===
          this.hostInstanceId &&
        this.#live.has(ref.allocationId),
      "The original role allocation is unavailable; do not adopt or relaunch a discovered process.",
    );
    return structuredClone(allocation);
  }
  async #rolePlacementCurrent(allocation, live) {
    if (this.#managedStartup) {
      const placed = allocation.placement;
      assert(!live.custody && placed?.kind === "managed-role-scope" && live.managedScope,
        "Managed role placement requires its original independently accepted scope, never adopted JSON.");
      const observed = await this.#placement.assertCurrent(live.managedScope);
      assert(same(managedPlacementBinding(observed), managedPlacementBinding(placed.observation)) &&
        observed.execution.pid === live.execution.pid &&
        `${observed.execution.bootId}:${observed.execution.startTime}` === live.execution.identity &&
        observed.execution.pidNamespace === live.execution.pidNamespace,
      "The original managed role scope, C identity or actual child changed.");
      return observed;
    }
    const scope = allocation.placement;
    assert(
      scope?.execution.pid === live.execution.pid &&
        scope.execution.processIdentity === live.execution.identity &&
        scope.execution.pidNamespace === live.execution.pidNamespace,
      "Original role scope does not match its allocated execution.",
    );
    if (live.custody) {
      const observed = await this.#placement.observeRoleScope(scope);
      assert(same(observed, scope), "Received role manager scope changed during observation.");
    } else {
      assert(
        live.invocation?.child === live.child && same(live.invocation.scope, scope),
        "Original role placement invocation or allocated scope changed.",
      );
      const checked = await this.#placement.assertRoleInvocation(live.invocation);
      assert(
        checked === undefined && live.invocation.child === live.child &&
          same(live.invocation.scope, scope),
        "Original role placement currentness cannot grant reconstructed authority.",
      );
    }
  }
  async #current(allocation, assertSource) {
    if (this.#managedStartup) await this.#assertManagedStartup(assertSource);
    const live = this.#live.get(allocation.allocationId);
    const failure = live?.failure;
    if (failure) throw failure.reason;
    if (live?.execution) await this.#rolePlacementCurrent(allocation, live);
    const state = this.#readSnapshot(allocation, assertSource);
    const selected = state.active?.runtimes?.[allocation.role];
    assert(
      selected &&
        same(selected.launchRef, reference(allocation)) &&
        selected.generation === allocation.generation &&
        selected.manifestDigest === allocation.manifestDigest &&
        selected.componentDigest === allocation.componentDigest,
      "Role selection changed during original launch or observation.",
    );
    if (allocation.role !== "web")
      assertRoleSelection(state, allocation, this.hostInstanceId);
    const stored =
      state.operations[allocation.operationId]?.roleLaunches?.[allocation.role];
    assert(
      stored?.allocationDigest === allocation.allocationDigest &&
        (stored.custody?.hostInstanceId ?? stored.hostInstanceId) ===
          this.hostInstanceId,
      "Original role allocation changed during launch.",
    );
    if (live?.execution) {
      assert(same(stored.placement, allocation.placement), "Original allocated role placement changed.");
    }
  }
  async #record(allocation, change) {
    await this.journal.withTransaction((state) => {
      const stored =
        state.operations[allocation.operationId]?.roleLaunches?.[
          allocation.role
        ];
      assert(
        stored?.allocationDigest === allocation.allocationDigest,
        "Original role allocation changed; preserve its roots.",
      );
      change(stored);
    });
  }
  async admit(ref) {
    const state = this.#readSnapshot(ref);
    const allocation = this.#requireOriginal(state, ref);
    assertRoleOwnership(state, allocation, this.hostInstanceId);
    const live = this.#live.get(allocation.allocationId);
    assert(
      live.admission === "passive" && live.child && !live.fault,
      "Original writer admission is not pending on this original child.",
    );
    await this.#rolePlacementCurrent(allocation, live);
    assert(
      live.admission === "passive" && live.child && !live.fault,
      "Original writer admission is not pending on this original child.",
    );
    live.admission = "opening";
    try {
      await this.#record(allocation, (stored) => {
        assert(
          stored.admission === "passive",
          "Original writer admission was already attempted.",
        );
        stored.admission = "opening";
      });
      await this.#current(allocation);
      assertRoleOwnership(this.#readSnapshot(ref), allocation, this.hostInstanceId);
      const admitted = waitForRoleMessage(
        live.child,
        "cloudx-role-admitted",
        (failed) =>
          live.child.send(
            {
              type: "cloudx-role-admit",
              allocationDigest: allocation.allocationDigest,
            },
            (error) => {
              if (error) {
                live.fault ??= error;
                failed(error);
              }
            },
          ),
      );
      const acknowledgement = await admitted;
      await this.#rolePlacementCurrent(allocation, live);
      assert(
        acknowledgement.allocationDigest === allocation.allocationDigest &&
          acknowledgement.instanceId === live.receipt.instanceId &&
          !live.fault,
        "Original writer admission did not acknowledge this allocation.",
      );
      assertRoleOwnership(
        this.#readSnapshot(ref),
        allocation,
        this.hostInstanceId,
      );
      live.admission = "active";
      await this.#record(allocation, (stored) => {
        stored.admission = "active";
      });
      return await this.observe(ref);
    } catch (error) {
      live.fault ??= error;
      throw error;
    }
  }

  /** Reserve under the old writer before delegation. This allocates no transport. */
  async reserveCustody(ref, options) {
    assert(!this.#managedStartup, "Managed roles require sealed maintenance and fresh executions, not custody adoption.");
    assert(
      arguments.length === 2 && options &&
        Object.keys(options).sort().join() === "invocation,placement,signal,transferId" &&
        options.placement instanceof SystemdOriginalPlacement,
      "Original manager custody reservation requires its closed invocation, signal and transfer input.",
    );
    const { transferId, placement, invocation, signal } = options;
    assert(
      signal && typeof signal.throwIfAborted === "function" &&
        typeof signal.addEventListener === "function" &&
        typeof signal.removeEventListener === "function",
      "Original role custody requires its transfer cancellation scope.",
    );
    ref = structuredClone(ref);
    const key = custodyKey(ref, transferId);
    assert(!this.#custodyReservations.has(key), "Original role custody is already reserved; never replay its attempt.");
    const reservation = {
      ref, transferId, placement, invocation, signal, child: invocation?.child,
      failed: false, attempted: false, possibleDelivery: false,
    };
    this.#custodyReservations.set(key, reservation);
    try {
      signal.throwIfAborted();
      const state = this.#readSnapshot(ref);
      const row = state.handoffs?.["original-bootstrap"];
      const allocation = this.#requireOriginal(state, ref);
      const live = this.#live.get(ref.allocationId);
      const lease = state.leases[`role:${ref.allocationId}`];
      assert(
        row?.schema === 1 && row.kind === "original-bootstrap" &&
          row.stage === "reserved" && row.transferId === transferId &&
          row.helper?.stage === "placed" &&
          row.ownerHostInstanceId === this.hostInstanceId &&
          row.mutator?.identity?.hostInstanceId === this.hostInstanceId &&
          row.mutator.identity.pid === process.pid &&
          Number.isSafeInteger(row.mutator.epoch) && row.mutator.epoch >= 0 &&
          row.mutator.epoch < Number.MAX_SAFE_INTEGER &&
          state.operations[row.operationId]?.attempt === row.attempt &&
          state.operations[row.operationId]?.stage === "ready" &&
          same(state.active, row.previous) &&
          same(state.active?.runtimes?.[ref.role], row.selected?.runtimes?.[ref.role]) &&
          same(row.selected.runtimes[ref.role].launchRef, ref) &&
          path.isAbsolute(this.journal.root) &&
          allocation.installationRoot === this.journal.root &&
          allocation.stage === "live" && !allocation.custody && live?.child && !live.custody &&
          state.operations[ref.operationId]?.attempt === allocation.attempt &&
          lease?.kind === "role-launch" && same(lease.consumer, ref) &&
          lease.hostInstanceId === this.hostInstanceId &&
          same(lease.components, allocation.components) &&
          !row.roleCustody?.[ref.allocationId] &&
          Number.isSafeInteger(row.deadlineMs) && row.deadlineMs > 0 && row.deadlineMs <= 60000,
        "Original retained-role custody requires its unchanged reserved transfer, placed helper, source, selection and full roots.",
      );
      const target = row.helper.identity;
      assert(
        target.hostInstanceId === transferId &&
          target.hostInstanceId !== this.hostInstanceId &&
          target.pid !== process.pid && invocation?.transferId === transferId &&
          invocation.child?.pid === target.pid &&
          invocation.execution?.pid === target.pid &&
          invocation.execution.processIdentity === target.processIdentity &&
          invocation.execution.pidNamespace === target.pidNamespace &&
          invocation.unit === row.helper.manager?.unit &&
          same(invocation.binding, {
            invocationId: row.helper.manager.invocationId,
            controlGroup: row.helper.manager.controlGroup,
          }) && invocation.execution.controlGroup === row.helper.manager.controlGroup,
        "Original role custody target must be the exact placed manager helper invocation.",
      );
      const offer = {
        transferId, stage: "offered", nonce: randomUUID(),
        root: this.journal.root, operationId: row.operationId, attempt: row.attempt,
        allocationDigest: allocation.allocationDigest,
        fromHostInstanceId: this.hostInstanceId, toHostInstanceId: target.hostInstanceId,
        source: structuredClone(row.mutator.identity), target: structuredClone(target),
        mutator: structuredClone(row.mutator), helper: structuredClone(row.helper),
        reference: ref, selected: structuredClone(row.selected.runtimes[ref.role]),
        allocation, lease: structuredClone(lease),
      };
      assert(
        [{ type: "cloudx-role-custody-receive", transferId, allocationId: ref.allocationId, offer },
          { type: "cloudx-role-custody-offer", transferId, allocationDigest: offer.allocationDigest,
            nonce: offer.nonce, offer }]
          .every((message) => Buffer.byteLength(canonicalJson(message)) <= 65536),
        "Original role custody offer exceeds its transport metadata budget.",
      );
      Object.assign(reservation, {
        offer: structuredClone(offer), live, root: this.journal.root,
        transfer: transferReference(row), binding: structuredClone(transferBinding(row)),
        invocationBinding: structuredClone(invocationBinding(invocation)),
      });
      const failed = (reason) => failReservation(reservation, reason);
      const lost = () => failed(new Error("Original role custody actor was lost; retain its roots."));
      for (const actor of [live.child, invocation.child]) {
        actor.on("error", failed);
        actor.on("exit", lost);
        actor.on("disconnect", lost);
      }
      signal.addEventListener("abort", () => failed(signal.reason), { once: true });
      await this.#custodyActorsCurrent(reservation);
      reservation.observation = await this.#observe(ref, false, reservation);
      this.#assertCustodyActors(reservation);
      await this.#custodyActorsCurrent(reservation);
      await this.journal.withTransaction((current) => {
        this.#assertCustodyActors(reservation);
        assert(
          same(current.handoffs["original-bootstrap"], row) &&
            same(this.#requireOriginal(current, ref), allocation) &&
            same(current.leases[`role:${ref.allocationId}`], lease) &&
            same(current.active, state.active) &&
            current.operations[row.operationId]?.attempt === row.attempt &&
            current.operations[row.operationId]?.stage === "ready",
          "Original retained-role reservation changed during manager and role currentness checks.",
        );
        current.handoffs["original-bootstrap"].roleCustody[ref.allocationId] = structuredClone(offer);
      });
      reservation.durable = true;
      await this.#custodyCurrent(reservation, "reserved");
      return structuredClone(offer);
    } catch (reason) {
      failReservation(reservation, reason);
      throw reservation.failure;
    }
  }

  #assertCustodyActors(reservation) {
    if (reservation.failed) throw reservation.failure;
    reservation.signal.throwIfAborted();
    assert(
      this.journal.root === reservation.root &&
        reservation.invocation.child === reservation.child &&
        same(invocationBinding(reservation.invocation), reservation.invocationBinding) &&
        reservation.child.connected && reservation.child.exitCode == null &&
        reservation.child.signalCode == null &&
        reservation.live === this.#live.get(reservation.ref.allocationId) &&
        reservation.live.child.connected && reservation.live.child.exitCode == null &&
        reservation.live.child.signalCode == null,
      "Original role custody actors or helper invocation changed.",
    );
    if (reservation.live.failure) throw reservation.live.failure.reason;
    if (reservation.live.fault != null) throw reservation.live.fault;
    if (reservation.invocation.failure != null) throw reservation.invocation.failure;
  }

  async #custodyActorsCurrent(reservation) {
    this.#assertCustodyActors(reservation);
    await this.#rolePlacementCurrent(reservation.offer.allocation, reservation.live);
    this.#assertCustodyActors(reservation);
    const checked = await reservation.placement.assertBootstrapInvocation(reservation.invocation);
    this.#assertCustodyActors(reservation);
    assert(checked === undefined, "Original manager currentness cannot return an authorization flag.");
    const sourceIdentity = await processIdentity(process.pid);
    this.#assertCustodyActors(reservation);
    assert(sourceIdentity === reservation.offer.source.processIdentity,
      "Original role custody source process changed.");
    const sourceNamespace = await fs.readlink(`/proc/${process.pid}/ns/pid`);
    this.#assertCustodyActors(reservation);
    assert(sourceNamespace === reservation.offer.source.pidNamespace,
      "Original role custody source namespace changed.");
  }

  async #custodyCurrent(reservation, stage, checkpoint) {
    await this.#custodyActorsCurrent(reservation);
    const observation = await this.#observe(reservation.ref, false,
      stage === "selection-committed" ? undefined : reservation, stage);
    this.#assertCustodyActors(reservation);
    assert(same(observation, reservation.observation), "Original retained role changed after custody reservation.");
    await this.#custodyActorsCurrent(reservation);
    const state = this.#readSnapshot(reservation.ref);
    this.#assertCustodyActors(reservation);
    this.#assertCustodyState(reservation, state, stage);
    if (checkpoint) assertCustodyCheckpoint(state, checkpoint);
    reservation.pair?.assertCurrent();
    return reservation.offer;
  }

  #assertCustodyState(reservation, state, stage) {
    this.#assertCustodyActors(reservation);
    const row = state.handoffs?.["original-bootstrap"];
    const offer = reservation.offer;
    const mutator = stage === "reserved" ? offer.mutator : {
      epoch: offer.mutator.epoch + 1, identity: offer.target, transferId: offer.transferId,
    };
    assert(
      row?.stage === stage && same(transferReference(row), reservation.transfer) &&
        same(transferBinding(row), reservation.binding) && same(row.mutator, mutator) &&
        (reservation.durable
          ? same(row.roleCustody?.[reservation.ref.allocationId], offer)
          : !row.roleCustody?.[reservation.ref.allocationId]) &&
        same(this.#requireOriginal(state, reservation.ref), offer.allocation) &&
        state.operations[reservation.ref.operationId]?.attempt === offer.allocation.attempt &&
        same(state.leases[`role:${reservation.ref.allocationId}`], offer.lease) &&
        same(state.active?.runtimes?.[reservation.ref.role], offer.selected) &&
        state.operations[row.operationId]?.attempt === row.attempt &&
        state.operations[row.operationId]?.stage === (stage === "selection-committed" ? "committed" : "ready") &&
        (stage !== "selection-committed" ? same(state.active, row.previous) :
          state.active?.operationId === row.operationId &&
          state.active.generation === row.selected.generation &&
          state.active.manifestDigest === row.selected.manifestDigest &&
          same(state.active.components, row.selected.components)),
      "Original role custody selection, helper epoch, full offer, allocation or lease changed.",
    );
  }

  /** Delivery preserves the original pair. Only the recipient's peer ACK can accept custody. */
  async offerCustody(ref, transferId) {
    assert(!this.#managedStartup, "Managed roles cannot offer retained custody to another host.");
    assert(arguments.length === 2, "Original custody delivery takes exactly two arguments and no caller Socket.");
    ref = structuredClone(ref);
    const reservation = this.#custodyReservations.get(custodyKey(ref, transferId));
    assert(reservation && same(reservation.ref, ref), "Original private custody reservation is required before delivery.");
    if (reservation.failed) throw reservation.failure;
    assert(!reservation.attempted, "Original role custody delivery was already attempted; never replay it.");
    reservation.attempted = true;
    try {
      const checkpoint = custodyCheckpoint(this.#readSnapshot(ref));
      const stage = checkpoint.transfer?.stage;
      assert(["helper-custody", "selection-committed"].includes(stage),
        "Original retained transport requires exact helper custody or committed selection.");
      const current = () => this.#custodyCurrent(reservation, stage, checkpoint);
      const offer = await current();
      reservation.pair = await OriginalConnectedChannel.allocate({
        nonce: offer.nonce, signal: reservation.signal, timeoutMs: reservation.binding.deadlineMs,
      });
      await current();
      const roleAcknowledgement = await this.#sendCustodyHandle(reservation, checkpoint,
        reservation.live.child, {
          type: "cloudx-role-custody-offer", transferId,
          allocationDigest: offer.allocationDigest, nonce: offer.nonce,
          offer: structuredClone(offer),
        }, reservation.pair.first, (message) => {
          assert(
            message.transferId === transferId && message.nonce === offer.nonce &&
              message.allocationDigest === offer.allocationDigest &&
              message.instanceId === reservation.live.receipt.instanceId,
            "The original role did not acknowledge this complete custody offer.",
          );
        });
      await current();
      await this.#sendCustodyHandle(reservation, checkpoint, reservation.child, {
        type: "cloudx-role-custody-receive", transferId,
        allocationId: ref.allocationId, offer: structuredClone(offer),
      }, reservation.pair.second);
      await current();
      reservation.delivered = true;
      return structuredClone(roleAcknowledgement);
    } catch (reason) {
      failReservation(reservation, reason);
      if (reservation.pair && !reservation.possibleDelivery) {
        try {
          await reservation.pair.close();
        } catch (cleanup) {
          failReservation(reservation, new AggregateError([reservation.failure, cleanup],
            "Original custody delivery and its owned pair cleanup failed.", { cause: reservation.failure }));
        }
      }
      throw reservation.failure;
    }
  }

  async #sendCustodyHandle(reservation, checkpoint, child, message, handle, acknowledge) {
    await this.#rolePlacementCurrent(reservation.offer.allocation, reservation.live);
    const state = this.#readSnapshot(reservation.ref);
    this.#assertCustodyState(reservation, state, checkpoint.transfer.stage);
    assertCustodyCheckpoint(state, checkpoint);
    return new Promise((resolve, reject) => {
      let settled = false, sent = false, answer, answered = !acknowledge;
      const disposers = [];
      let deadline;
      const finish = (errors = []) => {
        if (errors.length) failReservation(reservation, errors[0]);
        if (settled || (!errors.length && (!sent || !answered))) return;
        settled = true;
        for (const dispose of [() => clearTimeout(deadline), ...disposers]) {
          try { dispose(); } catch (reason) { errors.push(reason); }
        }
        if (errors.length) {
          failReservation(reservation, errors[0]);
          reject(errors.length === 1 ? errors[0] : new AggregateError(errors,
            "Original custody send and exchange cleanup failed.", { cause: errors[0] }));
        } else resolve(answer);
      };
      const failed = (reason) => finish([reason]);
      const lost = () => failed(new Error("Original custody child was lost before joined delivery."));
      const cancelled = () => failed(reservation.signal.reason);
      const receive = (value) => {
        if (value?.type !== "cloudx-role-custody-offered") return;
        try {
          assert(!answered, "Duplicate original role custody acknowledgement.");
          acknowledge(value);
          answer = structuredClone(value);
          answered = true;
          finish();
        } catch (reason) { failed(reason); }
      };
      try {
        for (const [event, listener] of [
          ["error", failed], ["exit", lost], ["disconnect", lost],
          ...(acknowledge ? [["message", receive]] : []),
        ]) {
          child.on(event, listener);
          disposers.push(() => child.removeListener(event, listener));
        }
        reservation.signal.addEventListener("abort", cancelled, { once: true });
        disposers.push(() => reservation.signal.removeEventListener("abort", cancelled));
        deadline = setTimeout(() => failed(new Error("Original custody send is unknown after its deadline.")),
          reservation.binding.deadlineMs);
        this.#assertCustodyActors(reservation);
        reservation.pair.assertCurrent();
        reservation.possibleDelivery = true;
        child.send(message, handle, { keepOpen: true }, (reason) => {
          if (reason != null) failed(reason);
          else { sent = true; finish(); }
        });
      } catch (reason) { failed(reason); }
    });
  }

  async acceptCustody(ref, transferId) {
    assert(!this.#managedStartup, "Managed roles cannot adopt another host's retained execution.");
    ref = structuredClone(ref);
    const state = this.#readSnapshot(ref);
    const allocation =
      state.operations[ref.operationId]?.roleLaunches?.[ref.role];
    assert(
      allocation && same(reference(allocation), ref),
      "Original retained role allocation is missing.",
    );
    const offer = assertCustodyOffer(state, allocation, transferId, "offered");
    const checkpoint = custodyCheckpoint(state);
    assert(
      offer.toHostInstanceId === this.hostInstanceId &&
        !this.#live.has(ref.allocationId),
      "Original role custody cannot be replayed or assigned to another host.",
    );
    const key = `${transferId}:${ref.allocationId}`;
    const received = this.#receivedCustody.get(key);
    if (received?.failed) throw received.fault;
    assert(
      received &&
        !received.failed &&
        !received.consumed &&
        received.parent.connected,
      "Retained role custody requires original parent sendHandle delivery.",
    );
    received.consumed = true;
    try {
      return await this.#acceptReceivedCustody(ref, transferId, allocation, offer, received, checkpoint);
    } catch (reason) {
      if (!received.failed) {
        received.failed = true;
        received.fault = reason;
      }
      throw received.fault;
    }
  }

  async #acceptReceivedCustody(ref, transferId, allocation, offer, received, checkpoint) {
    await this.#receivedCustodyCurrent(allocation, transferId, received, checkpoint);
    const custody = new RoleCustodyChannel(received.handle);
    received.custody = custody;
    const execution = allocation.execution,
      receipt = allocation.receipt;
    assert(
      execution && receipt,
      "Original retained role execution and receipt are missing.",
    );
    const ack = await custody.request({
      type: "cloudx-role-custody-ack",
      transferId,
      nonce: offer.nonce,
      challenge: randomUUID(),
    });
    assert(
      ack.transferId === transferId && ack.nonce === offer.nonce,
      "Custody ACK belongs to another original offer.",
    );
    assertRoleCustodyReceipt(ack, allocation, execution, receipt);
    assertCustodyOffer(
      this.#readSnapshot(ref),
      allocation,
      transferId,
      "offered",
    );
    await this.#receivedCustodyCurrent(allocation, transferId, received, checkpoint);
    this.#live.set(ref.allocationId, {
      allocation,
      execution,
      receipt,
      custody,
      endpointIdentity: allocation.endpointIdentity,
      admission: allocation.admission,
      transferId,
      nonce: offer.nonce,
      delivery: received,
      fault: null,
    });
    const accepted = Object.freeze({
      transferId,
      allocationId: ref.allocationId,
      allocationDigest: allocation.allocationDigest,
      instanceId: receipt.instanceId,
      executionId: execution.executionId,
      hostInstanceId: this.hostInstanceId,
      nonce: offer.nonce,
    });
    this.#acceptedCustody.set(accepted, { ref, custody, allocation, offer, received });
    return accepted;
  }

  #assertReceivedCustody(state, allocation, transferId, received, checkpoint) {
    if (received.failed) throw received.fault;
    const offer = assertCustodyOffer(state, allocation, transferId, "offered");
    const row = state.handoffs["original-bootstrap"];
    const selected = state.active?.runtimes?.[allocation.role];
    if (checkpoint) assertCustodyCheckpoint(state, checkpoint);
    assert(
      ["helper-custody", "selection-committed"].includes(row.stage) &&
        state.operations[row.operationId]?.stage ===
          (row.stage === "helper-custody" ? "ready" : "committed") &&
        (row.stage !== "helper-custody" || same(state.active, row.previous)) &&
      received.parent.connected &&
        Object.keys(received.message).sort().join() === "allocationId,offer,transferId,type" &&
        received.message.transferId === transferId &&
        received.message.allocationId === allocation.allocationId &&
        same(received.message.offer, offer) &&
        offer.root === this.journal.root && allocation.installationRoot === this.journal.root &&
        offer.operationId === row.operationId && offer.attempt === row.attempt &&
        same(offer.reference, reference(allocation)) &&
        same(offer.selected, selected) &&
        same(row.selected.runtimes[allocation.role], selected) &&
        same(offer.allocation, allocation) &&
        same(state.operations[allocation.operationId]?.roleLaunches?.[allocation.role], offer.allocation) &&
        state.operations[allocation.operationId]?.attempt === allocation.attempt &&
        same(offer.lease, state.leases[`role:${allocation.allocationId}`]) &&
        offer.fromHostInstanceId === offer.source?.hostInstanceId &&
        offer.source.hostInstanceId === allocation.hostInstanceId &&
        offer.toHostInstanceId === this.hostInstanceId &&
        offer.target?.hostInstanceId === this.hostInstanceId &&
        received.parent.ppid === offer.source.pid && received.parent.pid === offer.target.pid &&
        same(row.helper, offer.helper) && row.helper.stage === "placed" &&
        same(row.helper.identity, offer.target) &&
        Number.isSafeInteger(offer.mutator?.epoch) &&
        offer.mutator.epoch >= 0 && offer.mutator.epoch < Number.MAX_SAFE_INTEGER &&
        Number.isSafeInteger(row.mutator?.epoch) &&
        same(offer.mutator.identity, offer.source) &&
        same(row.mutator, {
          epoch: offer.mutator.epoch + 1, identity: offer.target, transferId,
        }),
      "Original received custody delivery does not match its complete durable helper offer and target epoch.",
    );
    return offer;
  }

  #assertCommittedCustody(state, ref, live) {
    if (live.delivery.duplicates?.length) throw live.delivery.fault;
    const original = live.delivery.message.offer;
    const offer = assertCustodyOffer(state, original.allocation, live.transferId, "committed");
    const custody = { hostInstanceId: this.hostInstanceId, transferId: live.transferId };
    assert(
      same(offer, { ...original, stage: "committed" }) &&
        offer.toHostInstanceId === this.hostInstanceId &&
        offer.root === this.journal.root &&
        same(state.active?.runtimes?.[ref.role], offer.selected) &&
        same(state.operations[ref.operationId]?.roleLaunches?.[ref.role], {
          ...offer.allocation, custody,
        }) && state.operations[ref.operationId]?.attempt === offer.allocation.attempt &&
        same(state.leases[`role:${ref.allocationId}`], {
          ...offer.lease, hostInstanceId: this.hostInstanceId,
        }),
      "Original committed custody allocation, offer, selection or full lease changed.",
    );
  }

  async #receivedCustodyCurrent(allocation, transferId, received, checkpoint) {
    const state = this.#readSnapshot(allocation);
    const offer = this.#assertReceivedCustody(state, allocation, transferId, received, checkpoint);
    const identity = await processIdentity(received.parent.pid);
    this.#assertReceivedCustody(state, allocation, transferId, received, checkpoint);
    assert(identity === offer.target.processIdentity, "Original custody recipient process changed.");
    const namespace = await fs.readlink(`/proc/${received.parent.pid}/ns/pid`);
    this.#assertReceivedCustody(state, allocation, transferId, received, checkpoint);
    assert(namespace === offer.target.pidNamespace, "Original custody recipient namespace changed.");
    assert(
      allocation.execution && allocation.placement &&
        allocation.placement.execution.pid === allocation.execution.pid &&
        allocation.placement.execution.processIdentity === allocation.execution.identity &&
        allocation.placement.execution.pidNamespace === allocation.execution.pidNamespace,
      "Received role scope does not match its allocated execution.",
    );
    const observed = await this.#placement.observeRoleScope(allocation.placement);
    assert(same(observed, allocation.placement), "Received role manager scope changed during custody observation.");
    return this.#assertReceivedCustody(this.#readSnapshot(allocation), allocation, transferId, received, checkpoint);
  }

  async assertCustodyAccepted(receipt) {
    const accepted = this.#acceptedCustody.get(receipt);
    assert(
      accepted && !accepted.custody.fault,
      "Custody acknowledgement is not an original received-channel receipt.",
    );
    const state = this.#readSnapshot(accepted.ref);
    const checkpoint = custodyCheckpoint(state);
    assertCustodyOffer(
      state,
      accepted.allocation,
      receipt.transferId,
      "offered",
    );
    await this.#receivedCustodyCurrent(accepted.allocation, receipt.transferId, accepted.received, checkpoint);
    const ack = await accepted.custody.request({
      type: "cloudx-role-custody-ack",
      transferId: receipt.transferId,
      nonce: accepted.offer.nonce,
      challenge: randomUUID(),
    });
    const live = this.#live.get(receipt.allocationId);
    assertRoleCustodyReceipt(
      ack,
      accepted.allocation,
      live.execution,
      live.receipt,
    );
    assert(
      !accepted.custody.fault,
      "Original role custody changed before commit.",
    );
    await this.#receivedCustodyCurrent(accepted.allocation, receipt.transferId, accepted.received, checkpoint);
    return true;
  }

  observe(allocationOrReference) {
    return this.#observe(allocationOrReference, false);
  }
  observeForOwnership(ref) {
    return this.#observe(ref, true);
  }

  #assertManagedLocalTreeSource() {
    const source = this.#managedLocalTreeSource;
    assert(source && this.journal === source.journal && this.store === source.store &&
      this.hostInstanceId === source.hostInstanceId && this.journal.root === source.root &&
      this.journal.file === source.file && source.file === path.join(source.root, "registry.sqlite") &&
      this.store.root === source.storeRoot && source.storeRoot === path.join(source.root, "artifacts") &&
      this.#managedStartup.configuration.host.root === source.root,
    "Managed local trees require the original retained journal, registry path, store and host.");
  }

  #managedLocalTreeSnapshot(state) {
    this.#assertManagedLocalTreeSource();
    this.#assertManagedStartupState(state);
    const transfer = state.handoffs["original-bootstrap"];
    assert(transfer?.schema === 1 && transfer.kind === "original-bootstrap" &&
      ["ownership-committed", "complete"].includes(transfer.stage) &&
      transfer.ownerHostInstanceId === this.hostInstanceId &&
      Number.isSafeInteger(transfer.mutator.epoch) && transfer.mutator.epoch > 0 &&
      transfer.mutator.transferId === transfer.transferId && same(transfer.helper?.identity, transfer.mutator.identity),
    "Live managed trees require the exact original C ownership transfer and delegated epoch.");
    const allocations = ["broker", "lifecycle", "web"].map(role => {
      const ref = state.active?.runtimes?.[role]?.launchRef;
      assert(ref?.role === role, "Every live managed role requires its exact selected original reference.");
      const allocation = this.#requireOriginal(state, ref);
      const live = this.#live.get(ref.allocationId);
      if (live.failure) throw live.failure.reason;
      assert(!allocation.custody && !live.custody && !live.fault && live.child && live.managedScope &&
        allocation.stage === "live" && allocation.admission === "active" && live.admission === "active" &&
        allocation.hostInstanceId === this.hostInstanceId && same(allocation.execution, live.execution) &&
        same(allocation.receipt, live.receipt) && live.child.connected && live.child.pid === live.execution.pid &&
        live.child.exitCode === null && live.child.signalCode === null,
      "Managed local trees require three original admitted live children, never adopted role labels.");
      assertRoleOwnership(state, allocation, this.hostInstanceId);
      const leaseId = `role:${ref.allocationId}`;
      const lease = state.leases[leaseId];
      assert(same(lease, { id: leaseId, kind: "role-launch", components: allocation.components,
        consumer: ref, hostInstanceId: this.hostInstanceId }),
      "The complete original role roots must remain held during live tree observation.");
      return { allocation, lease };
    });
    return structuredClone({ ...custodyCheckpoint(state), allocations });
  }

  #assertManagedLocalTreeRecord(state, record) {
    assert(same(this.#managedLocalTreeSnapshot(state), record.snapshot),
      "The original managed active selection, transfer, execution or complete role lease changed.");
    for (const entry of record.entries) {
      const live = this.#live.get(entry.ref.allocationId);
      assert(live === entry.live && live.child === entry.child && live.managedScope === entry.scope &&
        same(live.allocation, entry.allocation) && same(live.execution, entry.execution) && same(live.receipt, entry.receipt),
      "The original private managed role invocation or accepted scope changed.");
    }
  }

  async observeManagedLocalTrees(active) {
    assert(arguments.length === 1, "Observe only the original selected managed roles, without caller tree facts.");
    active = structuredClone(active);
    this.#assertManagedLocalTreeSource();
    const snapshot = this.journal.readExisting(state => this.#managedLocalTreeSnapshot(state));
    assert(same(active, snapshot.active), "The exact current managed active selection is required.");
    const record = { snapshot, entries: snapshot.allocations.map(({ allocation }) => {
      const ref = reference(allocation);
      const live = this.#live.get(ref.allocationId);
      return { ref, live, child: live.child, scope: live.managedScope, allocation: structuredClone(live.allocation),
        execution: structuredClone(live.execution), receipt: structuredClone(live.receipt) };
    }), observations: [] };
    const assertSource = () => this.#assertManagedLocalTreeSource();
    const current = () => {
      assertSource();
      this.journal.readExisting(state => this.#assertManagedLocalTreeRecord(state, record));
    };
    await ManagedStartupConfig.prototype.assertCurrent.call(this.#managedStartup);
    current();
    for (const entry of record.entries) {
      const before = await this.#observe(entry.ref, false, undefined, undefined, assertSource);
      current();
      const observed = await this.#rolePlacementCurrent(entry.live.allocation, entry.live);
      current();
      const after = await this.#observe(entry.ref, false, undefined, undefined, assertSource);
      current();
      const { self, unit } = observed.host;
      const identity = snapshot.transfer.mutator.identity;
      assert(same(before, after) && after.admission === "active" && after.endpointIdentity &&
        self.pid === identity.pid && `${self.bootId}:${self.startTime}` === identity.processIdentity &&
        self.pidNamespace === identity.pidNamespace && unit.mainPID === self.pid &&
        unit.activeState === "active" && unit.subState === "running" &&
        same({ unit: unit.id, invocationId: unit.invocationId, controlGroup: unit.controlGroup }, snapshot.transfer.bootstrap.service) &&
        (!record.observations.length || same(record.observations[0].host, observed.host)),
      "Live managed roots require unchanged original endpoints, C kernel identity and active service invocation.");
      record.observations.push(structuredClone(observed));
    }
    record.trees = record.observations.map(({ scope: { controlGroup, device, inode } }) => ({ controlGroup, device, inode }));
    assert(new Set(record.trees.map(tree => tree.controlGroup)).size === 3 &&
      new Set(record.trees.map(tree => `${tree.device}:${tree.inode}`)).size === 3,
    "The three original live managed roots must have distinct directory identities.");
    current();
    const proof = Object.freeze({});
    this.#managedLocalTrees.set(proof, record);
    return proof;
  }

  assertManagedLocalTrees(state, proof) {
    assert(arguments.length === 2, "Assert only the original managed state and opaque local-tree proof.");
    const record = this.#managedLocalTrees.get(proof);
    assert(record, "The exact original private managed local-tree proof is required.");
    if (record.failure) throw record.failure.reason;
    try {
      this.#assertManagedLocalTreeRecord(state, record);
      this.#assertManagedLocalTreeSource();
      this.journal.readExisting(current => this.#assertManagedLocalTreeRecord(current, record));
      return structuredClone(record.trees);
    } catch (reason) { record.failure = { reason }; throw reason; }
  }

  commitCustody(state, ref, observation) {
    const original = this.#custodyObservations.get(observation);
    assert(
      original &&
        same(original.ref, ref) &&
        original.live === this.#live.get(ref.allocationId) &&
        !original.live.failure && !original.live.fault &&
        digest(observation) === original.observationDigest,
      "Role custody commit requires its exact original live observation.",
    );
    const stored = state.operations[ref.operationId]?.roleLaunches?.[ref.role];
    assert(
      stored?.allocationDigest === original.allocation.allocationDigest &&
        same(stored.placement, original.allocation.placement) &&
        same(state.active?.runtimes?.[ref.role]?.launchRef, ref),
      "Original role selection changed before custody commit.",
    );
    const lease = state.leases[`role:${ref.allocationId}`];
    assert(
      lease && lease.kind === "role-launch" && same(lease.consumer, ref),
      "Original role roots are not reserved by their exact allocation.",
    );
    if (!original.live.custody) {
      assert(
        original.live.child.connected &&
          original.live.child.exitCode === null &&
          original.live.child.signalCode === null &&
          stored.hostInstanceId === this.hostInstanceId &&
          !stored.custody,
        "Original local role parent changed before ownership commit.",
      );
      if (stored.role !== "web")
        assertRoleSelection(state, stored, this.hostInstanceId);
      return;
    }
    assert(
      !original.live.custody.fault,
      "Original received role channel changed before custody commit.",
    );
    assert(state.handoffs["original-bootstrap"]?.stage === "selection-committed",
      "Original retained role ownership requires the selection commit.");
    const offer = assertCustodyOffer(
      state,
      original.allocation,
      original.live.transferId,
      "offered",
    );
    assert(
      same(offer, original.offer) &&
        offer.toHostInstanceId === this.hostInstanceId,
      "Original retained role custody offer changed before its commit.",
    );
    assert(
      !original.live.delivery.failed && original.live.delivery.parent.connected,
      "Original recipient parent custody changed before commit.",
    );
    this.#assertReceivedCustody(state, original.allocation, original.live.transferId, original.live.delivery);
    stored.custody = {
      hostInstanceId: this.hostInstanceId,
      transferId: original.live.transferId,
    };
    lease.hostInstanceId = this.hostInstanceId;
    offer.stage = "committed";
  }
  async #observe(allocationOrReference, forOwnership, reservation, custodyStage, assertSource) {
    const state = this.#readSnapshot(allocationOrReference, assertSource);
    const ref = allocationOrReference.allocationDigest
      ? reference(allocationOrReference)
      : allocationOrReference;
    let allocation;
    let checkpoint;
    if (forOwnership) {
      assert(state.handoffs["original-bootstrap"]?.stage === "selection-committed",
        "Original retained role ownership requires the selection commit.");
      checkpoint = custodyCheckpoint(state);
      allocation = state.operations[ref.operationId]?.roleLaunches?.[ref.role];
      assert(
        allocation && same(reference(allocation), ref),
        "Original retained role selection is unavailable.",
      );
      const received = this.#live.get(ref.allocationId);
      if (!received?.custody) return this.observe(ref);
      if (received.delivery.failed) throw received.delivery.fault;
      const offer = assertCustodyOffer(
        state,
        allocation,
        received.transferId,
        "offered",
      );
      assert(
        offer.toHostInstanceId === this.hostInstanceId &&
          !received.custody.fault &&
          !received.delivery.failed &&
          received.delivery.parent.connected,
        "Original retained role custody is not offered to this host.",
      );
      allocation = structuredClone(allocation);
      await this.#receivedCustodyCurrent(allocation, received.transferId, received.delivery, checkpoint);
    } else allocation = this.#requireOriginal(state, ref);
    const live = this.#live.get(allocation.allocationId);
    if (live?.failure) throw live.failure.reason;
    if (live?.custody && !forOwnership) this.#assertCommittedCustody(state, ref, live);
    assert(
      live &&
        !live.fault &&
        live.receipt &&
        ["passive", "active"].includes(live.admission) &&
        (live.custody
          ? !live.custody.fault
          : live.child.connected &&
            live.child.pid === live.execution.pid &&
            live.child.exitCode === null &&
            live.child.signalCode === null) &&
        (await processIdentity(live.execution.pid)) ===
          live.execution.identity &&
        (await fs.readlink(`/proc/${live.execution.pid}/ns/pid`)) ===
          live.execution.pidNamespace,
      "The original role invocation is no longer live and proven.",
    );
    await this.#rolePlacementCurrent(allocation, live);
    if (live.custody) {
      const observation = await live.custody.request({
        type: forOwnership ? "cloudx-role-custody-ack" : "cloudx-role-observe",
        transferId: live.transferId,
        nonce: live.nonce,
        challenge: randomUUID(),
      });
      assertRoleCustodyReceipt(
        observation,
        allocation,
        live.execution,
        live.receipt,
      );
    }
    const endpointIdentity =
      live.admission === "passive"
        ? null
        : await observeRoleEndpoint(allocation, live, forOwnership,
          () => this.#rolePlacementCurrent(allocation, live));
    if (live.endpointIdentity && endpointIdentity)
      assert(
        same(endpointIdentity, live.endpointIdentity),
        "Original role endpoint ownership changed.",
      );
    else if (endpointIdentity) live.endpointIdentity = endpointIdentity;
    if (forOwnership && live.custody) {
      const current = this.#readSnapshot(ref);
      await this.#receivedCustodyCurrent(allocation, live.transferId, live.delivery, checkpoint);
      assertCustodyOffer(current, allocation, live.transferId, "offered");
      assert(
        same(
          current.active?.runtimes?.[allocation.role]?.launchRef,
          reference(allocation),
        ),
        "Original retained role selection changed during custody observation.",
      );
      if (allocation.role !== "web")
        assertRoleSelection(current, allocation, this.hostInstanceId);
    } else if (reservation)
      this.#assertCustodyState(reservation, this.#readSnapshot(ref), custodyStage ?? "reserved");
    else await this.#current(allocation, assertSource);
    assert(
      !live.fault &&
        (await processIdentity(live.execution.pid)) ===
          live.execution.identity &&
        (await fs.readlink(`/proc/${live.execution.pid}/ns/pid`)) ===
          live.execution.pidNamespace,
      "Original role changed during observation.",
    );
    await this.#rolePlacementCurrent(allocation, live);
    if (live.custody) {
      const current = this.#readSnapshot(ref);
      if (forOwnership)
        this.#assertReceivedCustody(current, allocation, live.transferId, live.delivery, checkpoint);
      else this.#assertCommittedCustody(current, ref, live);
    }
    const result = {
      generation: allocation.generation,
      manifestDigest: allocation.manifestDigest,
      componentDigest: allocation.componentDigest,
      launchRef: reference(allocation),
      hostInstanceId: this.hostInstanceId,
      allocationDigest: allocation.allocationDigest,
      components: allocation.components,
      endpoint: allocation.endpoint,
      endpointIdentity,
      instanceId: live.receipt.instanceId,
      owner: {
        pid: live.execution.pid,
        identity: live.execution.identity,
        execution: {
          executionId: live.execution.executionId,
          bootId: live.execution.bootId,
          pidNamespace: live.execution.pidNamespace,
          owner: structuredClone(live.execution.owner),
        },
      },
      admission: live.admission ?? "active",
      executionId: live.execution.executionId,
    };
    this.#custodyObservations.set(result, {
      ref: reference(allocation),
      allocation,
      live,
      observationDigest: digest(result),
      ...(forOwnership && live.custody
        ? {
            offer: structuredClone(
              assertCustodyOffer(
                this.#readSnapshot(ref),
                allocation,
                live.transferId,
                "offered",
              ),
            ),
          }
        : {}),
    });
    return result;
  }
}

async function privateSocketIdentity(endpoint) {
  const parent = path.dirname(endpoint);
  const directory = await fs.lstat(parent),
    info = await fs.lstat(endpoint);
  assert(
    directory.isDirectory() &&
      directory.uid === process.getuid() &&
      (directory.mode & 0o777) === 0o700 &&
      (await fs.realpath(parent)) === parent &&
      info.isSocket() &&
      info.uid === process.getuid() &&
      (info.mode & 0o777) === 0o600,
    "Role endpoint must be an original private owned socket.",
  );
  return { device: info.dev, inode: info.ino, uid: info.uid };
}
async function observeRoleEndpoint(allocation, live, forOwnership, assertPlacement) {
  const before = await privateSocketIdentity(allocation.endpoint);
  // The pathname alone is not ownership. Correlate the kernel Unix socket with the original child descriptor.
  const inode = await originalSocketInode(
    allocation.endpoint,
    live.execution.pid,
  );
  await assertPlacement();
  let value;
  if (allocation.role === "broker") {
    if (live.custody)
      value = (
        await live.custody.request({
          type: forOwnership
            ? "cloudx-role-custody-ack"
            : "cloudx-role-observe",
          transferId: live.transferId,
          nonce: live.nonce,
          challenge: randomUUID(),
        })
      ).identity;
    else {
      const challenge = randomUUID();
      const response = waitForRoleMessage(
        live.child,
        "cloudx-role-observation",
        (failed) =>
          live.child.send(
            {
              type: "cloudx-role-observe",
              allocationDigest: allocation.allocationDigest,
              challenge,
            },
            (error) => {
              if (error) {
                live.fault ??= error;
                failed(error);
              }
            },
          ),
      );
      const observed = await response;
      assert(
        observed.challenge === challenge && !live.fault,
        "Original broker observation has a foreign challenge.",
      );
      value = observed.identity;
    }
  } else
    value = await readRoleJson(
      allocation.endpoint,
      allocation.role === "web" ? "/api/runtime" : "/internal/lifecycle",
      allocation.observationHost,
    );
  assert(
    value.component === allocation.role &&
      value.generation === String(allocation.generation) &&
      value.manifestDigest ===
        allocation.manifestDigest.replace(/^sha256:/, "") &&
      value.instanceId === live.receipt.instanceId &&
      value.pid === live.execution.pid &&
      `${value.bootId}:${value.processStarted}` === live.execution.identity,
    "Endpoint runtime does not match the original launched role.",
  );
  assert(
    same(before, await privateSocketIdentity(allocation.endpoint)) &&
      (await originalSocketInode(allocation.endpoint, live.execution.pid)) ===
        inode,
    "Role endpoint changed during observation.",
  );
  return { ...before, socketInode: inode };
}
async function originalSocketInode(endpoint, pid) {
  const sockets = (await fs.readFile(`/proc/${pid}/net/unix`, "utf8"))
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[7] === endpoint && /^0*10000$/i.test(fields[3]) && /^0*1$/.test(fields[4]) && /^0*1$/.test(fields[5]));
  assert(
    sockets.length === 1 && /^\d+$/.test(sockets[0][6]),
    "The original role endpoint has no unique kernel socket identity.",
  );
  const inode = sockets[0][6];
  const descriptors = await fs.readdir(`/proc/${pid}/fd`);
  let owned = false;
  for (const descriptor of descriptors) {
    try {
      if (
        (await fs.readlink(`/proc/${pid}/fd/${descriptor}`)) ===
        `socket:[${inode}]`
      )
        owned = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  assert(
    owned,
    "The endpoint socket is not held by the original role process.",
  );
  return inode;
}
export async function observeOriginalEndpoint(endpoint, pid) {
  const before = await privateSocketIdentity(endpoint);
  const socketInode = await originalSocketInode(endpoint, pid);
  assert(
    same(before, await privateSocketIdentity(endpoint)) &&
      socketInode === await originalSocketInode(endpoint, pid),
    "Original endpoint changed during its kernel ownership observation.",
  );
  return { ...before, socketInode };
}
export function readRoleJson(endpoint, pathname, host = "localhost") {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: endpoint,
        method: "GET",
        path: pathname,
        agent: false,
        headers: { host },
      },
      (response) => {
        let size = 0;
        const chunks = [];
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024)
            request.destroy(
              new Error("Role observation exceeds its byte budget."),
            );
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.once("end", () => {
          try {
            assert(
              response.statusCode === 200 && response.complete,
              "Original role observation is incomplete.",
            );
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error("Original role observation timed out.")),
      2000,
    );
    request.once("close", () => clearTimeout(deadline));
    request.on("error", reject);
    request.end();
  });
}

/** Passive construction is bound to the exact reserved selected writer and original bootstrap. */
export function assertRoleSelection(state, allocation, hostInstanceId) {
  const ownership = state.handoffs?.["original-bootstrap"];
  const operation = state.operations?.[allocation.operationId];
  const selected = state.active?.runtimes?.[allocation.role];
  const committed = ownership?.selected?.runtimes?.[allocation.role];
  const passiveCustodian =
    ownership?.stage === "selection-committed" &&
    ((ownership.mutator?.identity?.hostInstanceId === hostInstanceId &&
      ownership.mutator.transferId === ownership.transferId &&
      Number.isSafeInteger(ownership.mutator.epoch)) ||
      (allocation.allocationId &&
        ownership.roleCustody?.[allocation.allocationId]?.toHostInstanceId ===
          hostInstanceId &&
        ownership.roleCustody[allocation.allocationId].stage === "offered"));
  assert(
    ownership?.schema === 1 &&
      ownership.kind === "original-bootstrap" &&
      [
        "selection-committed",
        "ownership-committed",
        "successor-custody",
        "complete",
      ].includes(ownership.stage) &&
      ownership.attempt ===
        state.operations?.[ownership.operationId]?.attempt &&
      (ownership.ownerHostInstanceId === hostInstanceId || passiveCustodian) &&
      operation?.attempt === allocation.attempt &&
      selected &&
      committed &&
      same(withoutLaunchRef(selected), withoutLaunchRef(committed)) &&
      selected.generation === allocation.generation &&
      selected.manifestDigest === allocation.manifestDigest &&
      selected.componentDigest === allocation.componentDigest,
    "Writer startup requires the original bootstrap selection commit.",
  );
}
/** Selection authorizes no domain writes. Only the original ownership commit opens admission. */
export function assertRoleOwnership(state, allocation, hostInstanceId) {
  assertRoleSelection(state, allocation, hostInstanceId);
  assert(
    ["ownership-committed", "successor-custody", "complete"].includes(
      state.handoffs["original-bootstrap"].stage,
    ) &&
      state.handoffs["original-bootstrap"].ownerHostInstanceId ===
        hostInstanceId,
    "Writer admission requires the original bootstrap ownership commit.",
  );
}
function withoutLaunchRef({ launchRef: _launchRef, ...binding }) {
  return binding;
}
function assertRoleCustodyReceipt(value, allocation, execution, receipt) {
  assert(
    value?.allocationDigest === allocation.allocationDigest &&
      value.executionId === execution.executionId &&
      value.identity?.instanceId === receipt.instanceId &&
      value.identity.component === allocation.role &&
      value.identity.pid === execution.pid &&
      value.identity.pidNamespace === execution.pidNamespace &&
      value.identity.generation === String(allocation.generation) &&
      value.identity.manifestDigest ===
        allocation.manifestDigest.replace(/^sha256:/, "") &&
      `${value.identity.bootId}:${value.identity.processStarted}` ===
        execution.identity,
    "Received role custody does not acknowledge the original execution identity.",
  );
}
function waitForRoleMessage(child, type, send) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () =>
        finish(
          new Error("Original role acknowledgement timed out; keep all roots."),
        ),
      10_000,
    );
    const receive = (message) => {
      if (message?.type === type) finish(null, message);
    };
    const fail = (error) => finish(error);
    const exited = () =>
      finish(new Error("Original role exited before acknowledgement."));
    function finish(error, message) {
      clearTimeout(deadline);
      child.removeListener("message", receive);
      child.removeListener("error", fail);
      child.removeListener("exit", exited);
      child.removeListener("disconnect", exited);
      error ? reject(error) : resolve(message);
    }
    child.on("message", receive);
    child.once("error", fail);
    child.once("exit", exited);
    child.once("disconnect", exited);
    try {
      send?.(fail);
    } catch (error) {
      finish(error);
    }
  });
}
