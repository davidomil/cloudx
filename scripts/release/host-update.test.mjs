import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { parseInstallationUpdateStatus } from "@cloudx/shared";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { approveRelease, packComponent } from "./pack.mjs";
import { manifestDigest } from "./manifest.mjs";
import { runReleaseClient } from "./cli.mjs";

const roots = [];
const digest = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-host-update-"));
  roots.push(root);
  const approvals = path.join(root, "approvals");
  await fs.mkdir(approvals);
  const keys = generateKeyPairSync("ed25519");
  const catalog = new ApprovedReleaseCatalog({
    directory: approvals,
    trustedKeys: {
      fixture: keys.publicKey.export({ type: "spki", format: "pem" }),
    },
  });
  const journal = new ReleaseJournal(path.join(root, "installation"));
  await journal.initialize();
  const store = new ArtifactStore({
    root: path.join(root, "artifacts"),
    allowLocalSources: true,
  });
  const preparationGate = deferred();
  const receipts = new Map();
  const validateCandidate = vi.fn(async (manifest, context) => {
    if (context.operationId === "next") await preparationGate.promise;
    const receiptRef = `modeled-validation:${context.attempt}`;
    receipts.set(receiptRef, {
      receiptId: receiptRef,
      outcome: "completed",
      scope: {
        purpose: "preparation",
        resourceId: context.operationId,
        revision: 0,
        execution: context.preparationExecution,
        attempt: context.attempt,
        manifestDigest: manifestDigest(manifest),
      },
    });
    return {
      checks: [],
      passed: true,
      operationId: context.operationId,
      attempt: context.attempt,
      manifestDigest: manifestDigest(manifest),
      receiptRef,
    };
  });
  const observeCandidate = vi.fn(async (active) => ({
    generation: active.generation,
    manifestDigest: active.manifestDigest,
    writerGeneration: active.generation,
    runtimeReady: true,
    attachmentsReady: true,
    runtimes: {},
  }));
  const owner = new InstallationOwner({
    journal,
    store,
    validateCandidate,
    observeCandidate,
    preparationAuthority: {
      allocate: async (operation) => ({
        execution: {
          executionId: randomUUID(),
          bootId: "11111111-1111-1111-1111-111111111111",
          pidNamespace: "pid:[304]",
          owner: {
            kind: "installation",
            hostInstanceId: "11111111-1111-4111-8111-111111111111",
            operationId: operation.id,
            attemptId: operation.attempt,
          },
        },
        allocationDigest: digest(operation.attempt),
      }),
    },
    settlementAuthority: {
      verifySettlement: async ({ receiptRef }) => {
        const receipt = receipts.get(receiptRef);
        if (!receipt)
          throw new Error("Modeled validation has no completion receipt.");
        return receipt;
      },
    },
  });
  const host = new ReleaseHost({
    root: journal.root,
    socketPath: path.join(root, "control.sock"),
    journal,
    owner,
    store,
    catalog,
  });
  const publish = async (version) => {
    const directory = path.join(root, `source-${version}`);
    await fs.mkdir(directory);
    await fs.writeFile(
      path.join(directory, "version.json"),
      JSON.stringify({ version }),
    );
    const component = await packComponent({
      id: "source-model",
      version,
      directory,
      outputDirectory: approvals,
      sourceBaseUrl: pathToFileURL(approvals + "/").href,
      provenance:
        "Controlled source-only update model; no Native or installed role qualification",
    });
    const manifest = {
      schema: 3,
      release: `modeled-${version}`,
      platform: `${process.platform}-${process.arch}`,
      components: [component],
      contracts: { lifecycle: 1, broker: 1, state: "source-model" },
      capabilities: { models: [], settings: [] },
      budgets: {
        fixtureBytes: 0,
        fixtureInodes: 0,
        headroomBytes: 0,
        headroomInodes: 0,
      },
      checks: [],
    };
    const approval = await approveRelease({
      manifest,
      artifactDirectory: approvals,
      keyId: "fixture",
      privateKey: keys.privateKey,
      outputDirectory: approvals,
    });
    return { manifest, approvedDigest: approval.digest, component };
  };
  const original = await publish("1");
  await owner.prepare({
    ...original,
    operationId: "original",
    expectedGeneration: 0,
  });
  await owner.promote({ operationId: "original", expectedGeneration: 0 });
  await owner.observe({ operationId: "original" });
  const next = await publish("2");
  const select = (target) =>
    fs.writeFile(
      path.join(approvals, "channels.json"),
      JSON.stringify({ schema: 1, channels: { main: target.approvedDigest } }),
    );
  await select(next);
  const request = {
    operationId: "next",
    expectedGeneration: 1,
    selection: { channel: "main" },
  };
  const snapshot = () =>
    journal.readExisting((state) =>
      JSON.parse(
        JSON.stringify({
          active: state.active,
          operations: state.operations,
          leases: state.leases,
        }),
      ),
    );
  return {
    root,
    approvals,
    catalog,
    journal,
    store,
    owner,
    host,
    original,
    next,
    request,
    publish,
    select,
    snapshot,
    preparationGate,
    validateCandidate,
    observeCandidate,
  };
}

it("joins its admitted background update before closing the original host", async () => {
  const context = await fixture();
  await context.host.update(context.request);
  let closed = false;
  const closing = context.host.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  context.preparationGate.resolve();
  await closing;
  expect(closed).toBe(true);
  expect(context.snapshot().operations.next.stage).toBe("active");
});

it("owns the background update through observed activation and automatic code collection", async () => {
  const context = await fixture();
  const before = context.snapshot().active;
  const acceptance = await context.host.update(context.request);
  expect(acceptance).toMatchObject({
    operationId: "next",
    stage: expect.any(String),
  });
  const completion = context.host.job.finished;
  expect(context.snapshot().active).toEqual(before);
  expect(context.snapshot().operations.next.intent).toBe("update");
  context.preparationGate.resolve();
  await completion;
  expect(context.snapshot().operations.next.stage).toBe("active");
  expect(context.snapshot().active.manifestDigest).toBe(
    context.next.approvedDigest,
  );
  expect(context.snapshot().active.generation).toBe(2);
  await expect(
    fs.lstat(context.store.componentPath(context.original.component.digest)),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await context.store.has(context.next.component)).toBe(true);
});

it("resolves a moving channel once and never replays a completed duplicate request", async () => {
  const context = await fixture();
  const resolve = vi.spyOn(context.catalog, "resolve");
  const promote = vi.spyOn(context.owner, "promote");
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  const third = await context.publish("3");
  await context.select(third);
  await context.host.update(context.request);
  context.preparationGate.resolve();
  await completion;
  await context.host.update(context.request);
  expect(resolve).toHaveBeenCalledOnce();
  expect(promote).toHaveBeenCalledOnce();
  expect(context.snapshot().active.manifestDigest).toBe(
    context.next.approvedDigest,
  );
});

it("uses the actual private control handler for durable acceptance and read-only status", async () => {
  const context = await fixture();
  const socketPath = path.join(context.root, "control.sock");
  const server = http.createServer((request, response) => {
    void context.host.handle(request, response);
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  await fs.chmod(socketPath, 0o600);
  try {
    const accepted = await requestReleaseHost(
      socketPath,
      "POST",
      "/v1/update",
      context.request,
    );
    expect(accepted).toMatchObject({
      statusCode: 202,
      body: { operationId: "next" },
    });
    const completion = context.host.job.finished;
    const blocked = await requestReleaseHost(
      socketPath,
      "POST",
      "/v1/promote",
      { operationId: "next", expectedGeneration: 1 },
    );
    expect(blocked.statusCode).toBe(409);
    const output = [];
    expect(
      await runReleaseClient(
        [socketPath, "update", JSON.stringify(context.request)],
        (text) => output.push(text),
      ),
    ).toBe(0);
    expect(JSON.parse(output[0])).toMatchObject({ operationId: "next" });
    expect(
      await runReleaseClient([socketPath, "updates"], (text) =>
        output.push(text),
      ),
    ).toBe(0);
    expect(parseInstallationUpdateStatus(JSON.parse(output[1]))).toMatchObject({
      pendingOperationId: "next",
      active: { generation: 1 },
    });
    const pending = await requestReleaseHost(
      socketPath,
      "GET",
      "/v1/update/status",
    );
    expect(pending.body).toMatchObject({
      protocolVersion: 2,
      pendingOperationId: "next",
      active: { generation: 1 },
    });
    context.preparationGate.resolve();
    await completion;
    const status = await requestReleaseHost(
      socketPath,
      "GET",
      "/v1/update/status",
    );
    expect(status.body).toMatchObject({
      protocolVersion: 2,
      pendingOperationId: null,
      active: { generation: 2, operationId: "next" },
    });
  } finally {
    context.preparationGate.resolve();
    await context.host.job?.finished;
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("collects only obsolete code while a real dependency lease retains its artifact", async () => {
  const context = await fixture();
  await context.journal.withTransaction((state) => {
    state.leases["original-consumer"] = {
      id: "original-consumer",
      kind: "resume",
      components: [context.original.component.digest],
      consumer: { type: "controlled-source-consumer" },
    };
  });
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  context.preparationGate.resolve();
  await completion;
  expect(context.snapshot().operations.next.stage).toBe("active");
  expect(await context.store.has(context.original.component)).toBe(true);
  expect(await context.store.has(context.next.component)).toBe(true);
});

it("refuses conflicting or stale requests before changing the usable generation", async () => {
  const context = await fixture();
  const before = context.snapshot().active;
  await expect(
    context.host.update({ ...context.request, expectedGeneration: 9 }),
  ).rejects.toThrow(/generation/i);
  expect(context.snapshot().active).toEqual(before);
  expect(context.snapshot().operations.next).toBeUndefined();
});

it("reports definite stale-generation non-admission through the actual private control handler", async () => {
  const context = await fixture();
  const endpoint = path.join(context.root, "refusal.sock");
  const server = http.createServer((request, response) => { void context.host.handle(request, response); });
  await new Promise(resolve => server.listen(endpoint, resolve));
  await fs.chmod(endpoint, 0o600);
  try {
    const response = await requestReleaseHost(endpoint, "POST", "/v1/update", { ...context.request, expectedGeneration: 9 });
    expect(response).toEqual({ statusCode: 409,
      body: { protocolVersion: 2, operationId: "next", outcome: "not-admitted", error: "Active generation changed before update admission." } });
    expect(context.snapshot().operations.next).toBeUndefined();
    expect(context.host.job).toBeUndefined();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it("does not report a same-ID in-flight admission as a definite refusal", async () => {
  const context = await fixture();
  const entered = deferred();
  const finish = deferred();
  vi.spyOn(context.owner, "prepareUpdate").mockImplementation(async () => {
    entered.resolve();
    await finish.promise;
    throw new Error("Controlled admission outcome remains unknown.");
  });
  const first = context.host.update(context.request).catch(error => error);
  await entered.promise;
  const job = context.host.job;
  const endpoint = path.join(context.root, "inflight.sock");
  const server = http.createServer((request, response) => { void context.host.handle(request, response); });
  await new Promise(resolve => server.listen(endpoint, resolve));
  await fs.chmod(endpoint, 0o600);
  try {
    const same = await requestReleaseHost(endpoint, "POST", "/v1/update", context.request);
    expect(same.statusCode).toBe(409);
    expect(same.body).toEqual({ error: "Another installation operation is still running." });
    const other = await requestReleaseHost(endpoint, "POST", "/v1/update", { ...context.request, operationId: "different-request" });
    expect(other).toEqual({ statusCode: 409,
      body: { protocolVersion: 2, operationId: "different-request", outcome: "not-admitted", error: "Another installation operation is still running." } });
  } finally {
    finish.resolve();
    await first;
    await job.finished;
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

it("keeps failed post-commit observation unresolved without collecting protected code", async () => {
  const context = await fixture();
  context.observeCandidate.mockRejectedValueOnce(
    new Error("Original runtime observation is unavailable."),
  );
  const collect = vi.spyOn(context.owner, "collect");
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  context.preparationGate.resolve();
  await completion;
  expect(context.snapshot().operations.next).toMatchObject({
    stage: "committed",
    diagnostic: expect.stringContaining("Original runtime observation"),
  });
  expect(context.snapshot().leases["previous:next"]).toBeDefined();
  expect(collect).not.toHaveBeenCalled();
  expect(await context.store.has(context.original.component)).toBe(true);
  expect(await context.store.has(context.next.component)).toBe(true);
});

it("shows the current durable diagnostic after an explicit original-owner observation resolves the update", async () => {
  const context = await fixture();
  context.observeCandidate.mockRejectedValueOnce(
    new Error("Controlled observation was unavailable."),
  );
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  context.preparationGate.resolve();
  await completion;
  expect((await context.host.updateStatus()).operations).toContainEqual(
    expect.objectContaining({
      id: "next",
      diagnostic: expect.stringContaining("observation was unavailable"),
    }),
  );
  await context.owner.observe({ operationId: "next" });
  expect((await context.host.updateStatus()).operations).toContainEqual(
    expect.objectContaining({ id: "next", stage: "active", diagnostic: null }),
  );
});

it("keeps an uncheckpointed background failure visible without changing its durable activation", async () => {
  const context = await fixture();
  const checkpointError = new Error("Controlled diagnostic checkpoint failed.");
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(context.owner, "collect").mockImplementationOnce(async () => {
    vi.spyOn(context.journal, "withTransaction").mockRejectedValueOnce(
      checkpointError,
    );
    throw new Error("Controlled obsolete-code collection failed.");
  });
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  context.preparationGate.resolve();
  await completion;
  expect(context.snapshot().operations.next).toMatchObject({
    stage: "active",
    diagnostic: null,
  });
  expect((await context.host.updateStatus()).operations).toContainEqual(
    expect.objectContaining({
      id: "next",
      stage: "active",
      diagnostic: expect.stringContaining("collection failed"),
    }),
  );
  expect(reported).toHaveBeenCalledOnce();
  expect(reported.mock.calls[0][1]).toBeInstanceOf(AggregateError);
  expect(reported.mock.calls[0][1].errors).toContain(checkpointError);
});

it("rejects a competing operation and changed duplicate without resolving or dispatching them", async () => {
  const context = await fixture();
  const resolve = vi.spyOn(context.catalog, "resolve");
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  try {
    await expect(
      context.host.update({ ...context.request, operationId: "competing" }),
    ).rejects.toThrow(/another installation operation/i);
    await expect(
      context.host.update({
        ...context.request,
        selection: { digest: context.next.approvedDigest },
      }),
    ).rejects.toThrow(/different request/i);
    expect(resolve).toHaveBeenCalledOnce();
    expect(context.snapshot().operations.competing).toBeUndefined();
    expect(context.snapshot().active.generation).toBe(1);
  } finally {
    context.preparationGate.resolve();
    await completion;
  }
});

it("keeps unverifiable candidate settlement held without changing the usable generation or replaying its request", async () => {
  const context = await fixture();
  const before = context.snapshot().active;
  const promote = vi.spyOn(context.owner, "promote");
  const collect = vi.spyOn(context.owner, "collect");
  context.validateCandidate.mockRejectedValueOnce(
    new Error("Controlled verification refused the candidate."),
  );
  await context.host.update(context.request);
  await context.host.job?.finished;
  expect(context.snapshot().active).toEqual(before);
  expect(context.snapshot().operations.next).toMatchObject({
    stage: "verifying",
    diagnostic: expect.stringContaining("verification refused"),
  });
  expect(context.snapshot().leases["prepared:next"]).toBeDefined();
  expect(promote).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  const validationCount = context.validateCandidate.mock.calls.length;
  expect(await context.host.update(context.request)).toEqual({
    operationId: "next",
    stage: "verifying",
  });
  expect(await context.host.updateStatus()).toMatchObject({
    pendingOperationId: "next",
  });
  expect(context.validateCandidate).toHaveBeenCalledTimes(validationCount);
  expect(await context.store.has(context.original.component)).toBe(true);
});

it("retains an observed activation with its cleanup diagnostic without automatically repeating collection", async () => {
  const context = await fixture();
  const collect = vi
    .spyOn(context.owner, "collect")
    .mockRejectedValueOnce(
      new Error("Controlled obsolete-code collection failed."),
    );
  await context.host.update(context.request);
  const completion = context.host.job.finished;
  context.preparationGate.resolve();
  await completion;
  const status = parseInstallationUpdateStatus(
    await context.host.updateStatus(),
  );
  expect(status).toMatchObject({
    active: { generation: 2, operationId: "next" },
    pendingOperationId: null,
  });
  expect(status.operations).toContainEqual(
    expect.objectContaining({
      id: "next",
      stage: "active",
      diagnostic: expect.stringContaining("collection failed"),
    }),
  );
  expect(await context.host.update(context.request)).toEqual({
    operationId: "next",
    stage: "active",
  });
  expect(collect).toHaveBeenCalledOnce();
  expect(await context.store.has(context.original.component)).toBe(true);
});

it("does not reinterpret an already prepared manual operation as automatic activation", async () => {
  const context = await fixture();
  const request = {
    operationId: "manual",
    expectedGeneration: 1,
    selection: { channel: "main" },
  };
  await context.owner.prepare({
    ...context.next,
    operationId: request.operationId,
    expectedGeneration: request.expectedGeneration,
    requestSelection: request.selection,
  });
  const before = context.snapshot();
  await expect(context.host.update(request)).rejects.toThrow(
    /intent|automatic|manual|different/i,
  );
  expect(context.snapshot()).toEqual(before);
});

it("shows the declared selected release and durable stage without exposing private owner paths", async () => {
  const context = await fixture();
  const status = await context.host.updateStatus();
  expect(parseInstallationUpdateStatus(status)).toEqual(status);
  expect(status).toEqual({
    protocolVersion: 2,
    available: true,
    active: {
      generation: 1,
      operationId: "original",
      release: "modeled-1",
      manifestDigest: context.original.approvedDigest,
      components: [
        {
          id: context.original.component.id,
          version: "1",
          digest: context.original.component.digest,
          installedBytes: context.original.component.installedBytes,
        },
      ],
      capabilities: { models: [], settings: [] },
    },
    operations: [expect.objectContaining({ id: "original", stage: "active" })],
    pendingOperationId: null,
  });
});
