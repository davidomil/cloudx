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
import { findOperationByDigest } from "./journal.mjs";
import { processIdentity } from "./process-identity.mjs";
import { RoleCustodyChannel, assertCustodyOffer } from "./role-custody.mjs";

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

/** Original parent allocations; the existing journal protects every launch before effects. */
export class OriginalRoleLaunches {
  #live = new Map();
  #launching = new Map();
  #receivedCustody = new Map();
  #acceptedCustody = new WeakMap();
  #custodyObservations = new WeakMap();
  constructor({
    journal,
    store,
    hostInstanceId,
    configurations = {},
    parent = process,
  }) {
    this.journal = journal;
    this.store = store;
    this.hostInstanceId = hostInstanceId;
    this.configurations = structuredClone(configurations);
    // Only public sendHandle delivery on this host's original parent channel can populate custody.
    parent.on("message", (message, handle) => {
      if (message?.type !== "cloudx-role-custody-receive") return;
      const key = `${message.transferId}:${message.allocationId}`;
      if (this.#receivedCustody.has(key)) {
        this.#receivedCustody.get(key).fault ??= new Error(
          "Duplicate original role custody delivery.",
        );
        return;
      }
      this.#receivedCustody.set(key, {
        handle,
        parent,
        message: structuredClone(message),
      });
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
        args: [...(node.args ?? []), file(bootstrap)],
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
      const state = await this.journal.read();
      const origin = findOperationByDigest(state, allocation.manifestDigest);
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
      const live = { child, allocation, fault: null, receipt: null };
      this.#live.set(allocation.allocationId, live);
      child.once("exit", () => {
        live.fault ??= new Error(
          "The original role process exited; writer settlement remains unknown.",
        );
      });
      child.on("error", (error) => {
        live.fault ??= error;
      });
      const ready = new Promise((resolve, reject) => {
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
      ready.catch(() => undefined);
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
        executionId: randomUUID(),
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
      await this.#record(allocation, (stored) => {
        stored.stage = "dispatched";
        stored.execution = live.execution;
      });
      await this.#current(allocation);
      assert(!live.fault, "Original role invocation changed before bootstrap.");
      child.send(
        { type: "cloudx-role-start", allocation, execution: live.execution },
        (error) => {
          if (error) live.fault ??= error;
        },
      );
      const receipt = await ready;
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
      return this.observe(allocation);
    } catch (error) {
      try {
        await this.#record(allocation, (stored) => {
          stored.stage = "unknown";
          stored.diagnostic = String(error.message).slice(0, 4096);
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

  #configuration(allocation) {
    return {
      endpoint: allocation.endpoint,
      env: {
        ...this.configurations[allocation.role].env,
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
  async #current(allocation) {
    const state = await this.journal.read();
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
    const state = await this.journal.read();
    const allocation = this.#requireOriginal(state, ref);
    assertRoleOwnership(state, allocation, this.hostInstanceId);
    const live = this.#live.get(allocation.allocationId);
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
      assert(
        acknowledgement.allocationDigest === allocation.allocationDigest &&
          acknowledgement.instanceId === live.receipt.instanceId &&
          !live.fault,
        "Original writer admission did not acknowledge this allocation.",
      );
      assertRoleOwnership(
        await this.journal.read(),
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

  async offerCustody(ref, transferId, handle) {
    const state = await this.journal.read();
    const allocation = this.#requireOriginal(state, ref);
    const live = this.#live.get(allocation.allocationId);
    assert(
      live?.child && !live.fault && live.child.connected,
      "Only the original role parent can offer retained custody.",
    );
    const offer = assertCustodyOffer(state, allocation, transferId, "offered");
    assert(
      !live.custodyOfferAttempt,
      "Original role custody was already offered; reconcile the exact attempt.",
    );
    live.custodyOfferAttempt = transferId;
    assert(
      offer.fromHostInstanceId === this.hostInstanceId,
      "Custody offer belongs to another original host.",
    );
    RoleCustodyChannel.assertHandle(handle);
    await this.observe(ref);
    const acknowledged = waitForRoleMessage(
      live.child,
      "cloudx-role-custody-offered",
      (failed) =>
        live.child.send(
          {
            type: "cloudx-role-custody-offer",
            transferId,
            allocationDigest: allocation.allocationDigest,
            nonce: offer.nonce,
          },
          handle,
          { keepOpen: true },
          (error) => {
            if (error) {
              live.fault ??= error;
              failed(error);
            }
          },
        ),
    );
    const receipt = await acknowledged;
    assert(
      receipt.transferId === transferId &&
        receipt.nonce === offer.nonce &&
        receipt.allocationDigest === allocation.allocationDigest &&
        !live.fault,
      "The role did not acknowledge original custody handle receipt.",
    );
    assertCustodyOffer(
      await this.journal.read(),
      allocation,
      transferId,
      "offered",
    );
    return structuredClone(receipt);
  }

  async acceptCustody(ref, transferId) {
    const state = await this.journal.read();
    const allocation =
      state.operations[ref.operationId]?.roleLaunches?.[ref.role];
    assert(
      allocation && same(reference(allocation), ref),
      "Original retained role allocation is missing.",
    );
    const offer = assertCustodyOffer(state, allocation, transferId, "offered");
    assert(
      offer.toHostInstanceId === this.hostInstanceId &&
        !this.#live.has(ref.allocationId),
      "Original role custody cannot be replayed or assigned to another host.",
    );
    const key = `${transferId}:${ref.allocationId}`;
    const received = this.#receivedCustody.get(key);
    assert(
      received &&
        !received.fault &&
        !received.consumed &&
        received.parent.connected,
      "Retained role custody requires original parent sendHandle delivery.",
    );
    received.consumed = true;
    const custody = new RoleCustodyChannel(received.handle);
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
      await this.journal.read(),
      allocation,
      transferId,
      "offered",
    );
    assert(
      !received.fault && received.parent.connected,
      "Original parent custody delivery changed during ACK.",
    );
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
    this.#acceptedCustody.set(accepted, { ref, custody, allocation, offer });
    return accepted;
  }

  async assertCustodyAccepted(receipt) {
    const accepted = this.#acceptedCustody.get(receipt);
    assert(
      accepted && !accepted.custody.fault,
      "Custody acknowledgement is not an original received-channel receipt.",
    );
    assertCustodyOffer(
      await this.journal.read(),
      accepted.allocation,
      receipt.transferId,
      "offered",
    );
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
    return true;
  }

  observe(allocationOrReference) {
    return this.#observe(allocationOrReference, false);
  }
  observeForOwnership(ref) {
    return this.#observe(ref, true);
  }
  commitCustody(state, ref, observation) {
    const original = this.#custodyObservations.get(observation);
    assert(
      original &&
        same(original.ref, ref) &&
        original.live === this.#live.get(ref.allocationId) &&
        !original.live.fault &&
        digest(observation) === original.observationDigest,
      "Role custody commit requires its exact original live observation.",
    );
    const stored = state.operations[ref.operationId]?.roleLaunches?.[ref.role];
    assert(
      stored?.allocationDigest === original.allocation.allocationDigest &&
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
      !original.live.delivery.fault && original.live.delivery.parent.connected,
      "Original recipient parent custody changed before commit.",
    );
    stored.custody = {
      hostInstanceId: this.hostInstanceId,
      transferId: original.live.transferId,
    };
    lease.hostInstanceId = this.hostInstanceId;
    offer.stage = "committed";
  }
  async #observe(allocationOrReference, forOwnership) {
    const state = await this.journal.read();
    const ref = allocationOrReference.allocationDigest
      ? reference(allocationOrReference)
      : allocationOrReference;
    let allocation;
    if (forOwnership) {
      allocation = state.operations[ref.operationId]?.roleLaunches?.[ref.role];
      assert(
        allocation && same(reference(allocation), ref),
        "Original retained role selection is unavailable.",
      );
      const received = this.#live.get(ref.allocationId);
      if (!received?.custody) return this.observe(ref);
      const offer = assertCustodyOffer(
        state,
        allocation,
        received.transferId,
        "offered",
      );
      assert(
        offer.toHostInstanceId === this.hostInstanceId &&
          !received.custody.fault &&
          !received.delivery.fault &&
          received.delivery.parent.connected,
        "Original retained role custody is not offered to this host.",
      );
      allocation = structuredClone(allocation);
    } else allocation = this.#requireOriginal(state, ref);
    const live = this.#live.get(allocation.allocationId);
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
        : await observeRoleEndpoint(allocation, live, forOwnership);
    if (live.endpointIdentity && endpointIdentity)
      assert(
        same(endpointIdentity, live.endpointIdentity),
        "Original role endpoint ownership changed.",
      );
    else if (endpointIdentity) live.endpointIdentity = endpointIdentity;
    if (forOwnership && live.custody) {
      const current = await this.journal.read();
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
    } else await this.#current(allocation);
    assert(
      !live.fault &&
        (await processIdentity(live.execution.pid)) ===
          live.execution.identity &&
        (await fs.readlink(`/proc/${live.execution.pid}/ns/pid`)) ===
          live.execution.pidNamespace,
      "Original role changed during observation.",
    );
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
                await this.journal.read(),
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
async function observeRoleEndpoint(allocation, live, forOwnership = false) {
  const before = await privateSocketIdentity(allocation.endpoint);
  // The pathname alone is not ownership. Correlate the kernel Unix socket with the original child descriptor.
  const inode = await originalSocketInode(
    allocation.endpoint,
    live.execution.pid,
  );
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
    .filter((fields) => fields[7] === endpoint);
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
