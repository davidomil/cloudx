import { createHash, randomUUID } from "node:crypto";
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
import { ContainedCandidateValidator } from "./validation.mjs";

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

/** Composition for an explicitly launched installation host; never starts or adopts live services. */
export function createReleaseHost({
  root,
  socketPath,
  approvalDirectory,
  trustedKeys,
  executionProfile,
  managerIO,
  allowLocalSources = false,
  accountStore,
  serviceRuntime,
  accountAuthorityCheckpointSource,
  approvedTargetSource,
}) {
  const journal = new ReleaseJournal(root);
  const store = new ArtifactStore({
    root: path.join(root, "artifacts"),
    allowLocalSources,
  });
  const catalog = new ApprovedReleaseCatalog({
    directory: approvalDirectory,
    trustedKeys,
  });
  const supervisor = new CandidateSupervisor({
    root: path.join(root, "preparations"),
    hostInstanceId: randomUUID(),
    manager: new SystemdCandidateManager({ io: managerIO }),
  });
  const validator = new ContainedCandidateValidator({
    supervisor,
    profile: executionProfile,
  });
  const owner = new InstallationOwner({
    journal,
    store,
    serviceRuntime,
    accountAuthorityCheckpointSource,
    approvedTargetSource,
    serviceAccountAuthority: accountStore
      ? {
          assertCurrent: (grant, scope) =>
            accountStore.assertConversationContextServiceGrant(grant, scope),
        }
      : undefined,
    preparationAuthority: supervisor,
    settlementAuthority: supervisor,
    validateCandidate: (manifest, context) =>
      validator.validate(manifest, context),
  });
  accountStore?.bindInstallationOwner(owner);
  return new ReleaseHost({ root, socketPath, journal, owner, catalog });
}

/** This operation owner survives web generations; clients submit fixed protocol actions. */
export class ReleaseHost {
  constructor({ root, socketPath, journal, owner, catalog }) {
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
  }

  async listen() {
    await trustedDirectory(this.root);
    await trustedDirectory(path.dirname(this.socketPath));
    await privateSocketDirectory(this.socketPath);
    const identity = createHash("sha256")
      .update(`${process.getuid()}:${await fs.realpath(this.root)}`)
      .digest("hex");
    this.authority = net.createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        this.authority.once("error", () =>
          reject(
            conflict(
              "The installation authority is already owned by another host.",
            ),
          ),
        );
        this.authority.listen(`\0cloudx-install-host-${identity}`, resolve);
      });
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
      return this;
    } catch (error) {
      await this.close();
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
      body;
    try {
      if (request.headers.origin || request.headers.authorization)
        throw Object.assign(new Error("Use the private installation client."), {
          statusCode: 403,
        });
      if (request.method === "GET" && request.url === "/v1/status")
        body = await this.status();
      else if (request.method === "POST") {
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
        if (request.url === "/v1/prepare") {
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
        } else if (request.url === "/v1/promote")
          body = await this.owner.promote(
            input(value, ["operationId", "expectedGeneration"]),
          );
        else if (request.url === "/v1/observe")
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
      body = { error: error.message };
    }
    response.writeHead(code, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(body ?? {}));
  }

  async prepare(value) {
    const existing = (await this.journal.read()).operations[value.operationId];
    let release;
    if (existing) {
      if (
        existing.expectedGeneration !== value.expectedGeneration ||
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
      (this.job.id !== value.operationId ||
        this.job.digest !== release.approvedDigest ||
        this.job.expectedGeneration !== value.expectedGeneration)
    )
      throw conflict("Another release operation is preparing.");
    if (!this.job) {
      let admitted, failed;
      const admission = new Promise((resolve, reject) => {
        admitted = resolve;
        failed = reject;
      });
      const job = {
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
          failed(error);
        })
        .finally(() => {
          if (this.job === job) this.job = undefined;
        });
    }
    await this.job?.admission;
    return {
      operationId: value.operationId,
      stage: (await this.journal.read()).operations[value.operationId].stage,
    };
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
        diagnostic: operation.diagnostic ?? null,
      })),
    };
  }

  async close() {
    if (this.server?.listening)
      await new Promise((resolve, reject) =>
        this.server.close((error) => (error ? reject(error) : resolve())),
      );
    await this.job?.finished;
    if (this.authority?.listening)
      await new Promise((resolve, reject) =>
        this.authority.close((error) => (error ? reject(error) : resolve())),
      );
  }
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
