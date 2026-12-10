import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ReleaseHost } from "./host.mjs";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { approveRelease, packComponent } from "./pack.mjs";

let directory, catalog, approvedDigest;
beforeAll(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "cx-install-source-"));
  const source = path.join(directory, "source");
  const approvals = path.join(directory, "approved");
  await fs.mkdir(source);
  await fs.mkdir(approvals);
  await fs.writeFile(path.join(source, "inert.txt"), "source-only fixture\n");
  const component = await packComponent({
    id: "inert-source", version: "1", directory: source,
    outputDirectory: approvals, sourceBaseUrl: pathToFileURL(approvals + "/").href,
    provenance: "Signed inert first-install orchestration fixture; no installed runtime qualification",
  });
  const keys = generateKeyPairSync("ed25519");
  const approval = await approveRelease({
    manifest: {
      schema: 3, release: "inert-first-install", platform: `${process.platform}-${process.arch}`,
      components: [component], contracts: { lifecycle: 1, broker: 1, state: "inert" },
      capabilities: { models: [], settings: [] },
      budgets: { fixtureBytes: 0, fixtureInodes: 0, headroomBytes: 0, headroomInodes: 0 },
      checks: [],
    },
    artifactDirectory: approvals, outputDirectory: approvals, keyId: "inert-test", privateKey: keys.privateKey,
  });
  approvedDigest = approval.digest;
  catalog = new ApprovedReleaseCatalog({
    directory: approvals,
    trustedKeys: { "inert-test": keys.publicKey.export({ type: "spki", format: "pem" }) },
  });
});
afterAll(async () => fs.rm(directory, { recursive: true, force: true }));

function deferred() {
  let resolve, reject;
  const promise = new Promise((accepted, refused) => { resolve = accepted; reject = refused; });
  return { promise, resolve, reject };
}

function fixture() {
  const preparation = deferred();
  const admitted = deferred();
  const bootstrapStarted = deferred();
  const readiness = deferred();
  const reference = { operationId: "first", attempt: "original-attempt", transferId: "original-transfer" };
  const state = { active: null, operations: {}, handoffs: { "original-bootstrap": { stage: "installer-custody" } } };
  const custody = { closeDelegatedCopy: vi.fn(async () => {}) };
  const owner = {
    prepare: vi.fn(async ({ operationId, manifest, approvedDigest: digest, expectedGeneration, requestSelection, onAdmitted }) => {
      const operation = state.operations[operationId] = {
        id: operationId, attempt: reference.attempt, manifest, manifestDigest: digest,
        expectedGeneration, requestSelection, intent: "prepare", stage: "preparing", diagnostic: null,
      };
      await onAdmitted(structuredClone(operation));
      admitted.resolve();
      await preparation.promise;
      operation.stage = "ready";
      return structuredClone(operation);
    }),
    reserveFirstBootstrap: vi.fn(async () => reference),
  };
  const host = new ReleaseHost({
    root: "/source/installation", socketPath: "/source/control.sock", catalog, owner,
    journal: {
      read: async () => structuredClone(state),
      withTransaction: async (change) => change(state),
    },
    originalAllocation: { grant: { sourceUnitDouble: true }, custody },
    placement: { captureOriginalScope: vi.fn(async () => ({ sourceUnitScope: true })) },
  });
  host.custody = custody;
  host.bootstrap = {
    start: vi.fn(async () => { bootstrapStarted.resolve(); }),
    delegate: vi.fn(async () => {
      await readiness.promise;
      const operation = state.operations.first;
      operation.stage = "active";
      state.active = {
        generation: 1, operationId: "first", manifestDigest: approvedDigest,
        components: operation.manifest.components.map(component => component.digest),
        contracts: operation.manifest.contracts, runtimes: {},
      };
      state.handoffs["original-bootstrap"] = {
        ...reference, previous: null, stage: "complete", selected: structuredClone(state.active),
      };
      return structuredClone(state.handoffs["original-bootstrap"]);
    }),
  };
  const request = { operationId: "first", selection: { digest: approvedDigest } };
  const run = () => host.install(request).then(value => ({ value }), reason => ({ reason }));
  return { host, owner, state, custody, reference, request, preparation, admitted, bootstrapStarted, readiness, run };
}

it("joins the exact signed preparation and existing bootstrap dispatch before reporting first installation", async () => {
  const context = fixture();
  let completed = false;
  const result = context.run().finally(() => { completed = true; });
  await context.admitted.promise;
  expect(context.owner.prepare).toHaveBeenCalledWith(expect.objectContaining({
    operationId: "first", approvedDigest, expectedGeneration: 0,
    requestSelection: context.request.selection,
    manifest: expect.objectContaining({ release: "inert-first-install" }),
  }));
  expect(context.owner.reserveFirstBootstrap).not.toHaveBeenCalled();
  context.preparation.resolve();
  await context.bootstrapStarted.promise;
  expect(context.owner.reserveFirstBootstrap).toHaveBeenCalledExactlyOnceWith({ operationId: "first", expectedGeneration: 0 });
  expect(context.host.bootstrap.start).toHaveBeenCalledWith(context.reference, {
    stopScopes: [{ sourceUnitScope: true }], signal: expect.any(AbortSignal),
  });
  expect(completed).toBe(false);
  expect(context.custody.closeDelegatedCopy).not.toHaveBeenCalled();
  context.readiness.resolve();
  expect(await result).toEqual({ value: context.state.active });
  expect(context.host.bootstrap.delegate).toHaveBeenCalledExactlyOnceWith(context.reference);
  expect(context.custody.closeDelegatedCopy).toHaveBeenCalledOnce();
});

it("captures the request before asynchronous approval resolution", async () => {
  const context = fixture();
  const result = context.run();
  context.request.operationId = "substituted";
  context.request.selection.digest = `sha256:${"0".repeat(64)}`;
  await context.admitted.promise;
  context.preparation.resolve();
  await context.bootstrapStarted.promise;
  context.readiness.resolve();
  expect((await result).value.operationId).toBe("first");
});

it.each([undefined, null, false, 0, "", new Error("preparation failed")])(
  "preserves a post-admission preparation failure %s without initializing", async reason => {
    const context = fixture();
    const result = context.run();
    await context.admitted.promise;
    context.preparation.reject(reason);
    expect(await result).toEqual({ reason });
    expect(context.owner.reserveFirstBootstrap).not.toHaveBeenCalled();
    expect(context.custody.closeDelegatedCopy).not.toHaveBeenCalled();
  },
);

it("joins reservation failure checkpointing before rejecting installation", async () => {
  const context = fixture();
  const checkpoint = deferred();
  const started = deferred();
  const reason = new Error("original reservation refused");
  context.host.journal.withTransaction = vi.fn(async change => { started.resolve(); await checkpoint.promise; return change(context.state); });
  context.owner.reserveFirstBootstrap.mockRejectedValueOnce(reason);
  let completed = false;
  const result = context.run().finally(() => { completed = true; });
  await context.admitted.promise;
  context.preparation.resolve();
  await started.promise;
  expect(completed).toBe(false);
  checkpoint.resolve();
  expect(await result).toEqual({ reason });
  expect(context.state.operations.first.diagnostic).toBe(reason.message);
  expect(context.host.bootstrap.start).not.toHaveBeenCalled();
});

it.each([undefined, null, false, 0, "", new Error("received host readiness failed")])(
  "preserves a post-admission bootstrap failure %s without releasing original custody", async reason => {
    const context = fixture();
    const result = context.run();
    await context.admitted.promise;
    context.preparation.resolve();
    await context.bootstrapStarted.promise;
    context.readiness.reject(reason);
    expect(await result).toEqual({ reason });
    expect(context.custody.closeDelegatedCopy).not.toHaveBeenCalled();
  },
);

it("waits for the original delegated lock-copy retirement even after the selected transfer completes", async () => {
  const context = fixture();
  const retirement = deferred();
  const started = deferred();
  context.custody.closeDelegatedCopy.mockImplementationOnce(async () => { started.resolve(); await retirement.promise; });
  let completed = false;
  const result = context.run().finally(() => { completed = true; });
  await context.admitted.promise;
  context.preparation.resolve();
  await context.bootstrapStarted.promise;
  context.readiness.resolve();
  await started.promise;
  expect(completed).toBe(false);
  retirement.resolve();
  expect((await result).value).toEqual(context.state.active);
});

it.each(["active operation", "active digest", "generation", "operation attempt", "operation stage", "transfer operation", "transfer attempt", "transfer identity", "transfer stage", "previous generation", "selected runtime"])(
  "refuses changed %s after dispatch instead of reporting another installation", async changed => {
    const context = fixture();
    context.custody.closeDelegatedCopy.mockImplementationOnce(async () => {
      const transfer = context.state.handoffs["original-bootstrap"];
      if (changed === "active operation") context.state.active.operationId = "another";
      if (changed === "active digest") context.state.active.manifestDigest = `sha256:${"0".repeat(64)}`;
      if (changed === "generation") context.state.active.generation = 2;
      if (changed === "operation attempt") context.state.operations.first.attempt = "another";
      if (changed === "operation stage") context.state.operations.first.stage = "committed";
      if (changed === "transfer operation") transfer.operationId = "another";
      if (changed === "transfer attempt") transfer.attempt = "another";
      if (changed === "transfer identity") transfer.transferId = "another";
      if (changed === "transfer stage") transfer.stage = "ownership-committed";
      if (changed === "previous generation") transfer.previous = { generation: 1 };
      if (changed === "selected runtime") transfer.selected.runtimes = { web: { substituted: true } };
    });
    const result = context.run();
    await context.admitted.promise;
    context.preparation.resolve();
    await context.bootstrapStarted.promise;
    context.readiness.resolve();
    expect((await result).reason.message).toMatch(/exact completed bootstrap/i);
  },
);

it.each(["missing grant", "unlistened custody", "missing bootstrap", "existing selection", "competing job"])(
  "refuses %s before preparing a first installation", async changed => {
    const context = fixture();
    if (changed === "missing grant") delete context.host.originalAllocation.grant;
    if (changed === "unlistened custody") context.host.custody = {};
    if (changed === "missing bootstrap") context.host.bootstrap = undefined;
    if (changed === "existing selection") context.state.active = { generation: 1 };
    if (changed === "competing job") context.host.job = { kind: "update", id: "another" };
    expect((await context.run()).reason).toBeInstanceOf(Error);
    expect(context.owner.prepare).not.toHaveBeenCalled();
  },
);

it("does not retry a failed first installation on the same original host", async () => {
  const context = fixture();
  const reason = new Error("approved artifact is unavailable");
  context.owner.prepare.mockRejectedValueOnce(reason);
  expect(await context.run()).toEqual({ reason });
  expect((await context.run()).reason.message).toMatch(/cannot be replayed/i);
  expect(context.owner.prepare).toHaveBeenCalledOnce();
});

it("does not turn an unsigned or unavailable digest into a locally approved release", async () => {
  const context = fixture();
  context.request.selection.digest = `sha256:${"0".repeat(64)}`;
  expect((await context.run()).reason).toMatchObject({ code: "ENOENT" });
  expect(context.owner.prepare).not.toHaveBeenCalled();
});

it.each([{ operationId: "bad/id", selection: { digest: "unavailable" } }, { operationId: "first", selection: {}, expectedGeneration: 1 }])(
  "refuses invalid first-install request %j", async request => {
    const context = fixture();
    await expect(context.host.install(request)).rejects.toThrow(/Invalid/);
    expect(context.owner.prepare).not.toHaveBeenCalled();
  },
);

it.each(["prepare", "initialize", "update", "/v1/prepare", "/v1/initialize", "/v1/update", "/v1/promote", "/v1/observe", "/v1/reconcile", "/v1/collect"])(
  "excludes competing %s while the exact ready job has finished but initialization has not started", async action => {
    const context = fixture();
    const gap = deferred();
    const continued = deferred();
    let captured = false;
    context.host.journal.read = async () => {
      if (!captured && !context.host.job && context.state.operations.first?.stage === "ready") {
        captured = true;
        gap.resolve();
        await continued.promise;
      }
      return structuredClone(context.state);
    };
    const result = context.run();
    await context.admitted.promise;
    context.preparation.resolve();
    await gap.promise;
    try {
      const request = { operationId: "competing", selection: context.request.selection, expectedGeneration: 0 };
      if (action.startsWith("/")) {
        const response = { writeHead: vi.fn(), end: vi.fn() };
        await context.host.handle({ headers: {}, method: "POST", url: action,
          async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(request)); },
        }, response);
        expect(response.writeHead).toHaveBeenCalledWith(409, expect.any(Object));
        expect(JSON.parse(response.end.mock.calls[0][0]).error).toMatch(/first installation.*control/i);
      } else {
        await expect(context.host[action](request)).rejects.toThrow(/first installation.*control/i);
      }
      expect(context.owner.prepare).toHaveBeenCalledOnce();
      expect(context.owner.reserveFirstBootstrap).not.toHaveBeenCalled();
    } finally {
      continued.resolve();
      await context.bootstrapStarted.promise;
      context.readiness.resolve();
      await result;
    }
    expect((await result).value).toEqual(context.state.active);
  },
);

it("captures a fast preparation's exact job even after its current-job slot clears", async () => {
  const context = fixture();
  context.preparation.resolve();
  context.readiness.resolve();
  expect((await context.run()).value).toEqual(context.state.active);
  expect(context.owner.prepare).toHaveBeenCalledOnce();
  expect(context.owner.reserveFirstBootstrap).toHaveBeenCalledOnce();
});

it("refuses installation while a control preparation is still reading its admission state", async () => {
  const context = fixture();
  const entered = deferred();
  const continued = deferred();
  let firstRead = true;
  context.host.journal.read = async () => {
    if (firstRead) {
      firstRead = false;
      entered.resolve();
      await continued.promise;
    }
    return structuredClone(context.state);
  };
  const preparing = context.host.prepare({ ...context.request, expectedGeneration: 0 });
  await entered.promise;
  expect((await context.run()).reason.message).toMatch(/competing operation/i);
  expect(context.owner.prepare).not.toHaveBeenCalled();
  continued.resolve();
  await preparing;
  const finished = context.host.job.finished;
  context.preparation.resolve();
  await finished;
});

it("refuses installation while an incoming control body is still being read", async () => {
  const context = fixture();
  const entered = deferred();
  const continued = deferred();
  const response = { writeHead: vi.fn(), end: vi.fn() };
  const receiving = context.host.handle({ headers: {}, method: "POST", url: "/v1/collect",
    async *[Symbol.asyncIterator]() { entered.resolve(); await continued.promise; yield Buffer.from("invalid JSON"); },
  }, response);
  await entered.promise;
  expect((await context.run()).reason.message).toMatch(/competing operation/i);
  expect(context.owner.prepare).not.toHaveBeenCalled();
  continued.resolve();
  await receiving;
  expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
});

it("keeps read-only control status available while first installation holds its mutation exclusion", async () => {
  const context = fixture();
  const result = context.run();
  await context.admitted.promise;
  const response = { writeHead: vi.fn(), end: vi.fn() };
  await context.host.handle({ headers: {}, method: "GET", url: "/v1/status" }, response);
  expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
  expect(JSON.parse(response.end.mock.calls[0][0]).operations).toMatchObject([{ id: "first", stage: "preparing" }]);
  context.preparation.resolve();
  await context.bootstrapStarted.promise;
  context.readiness.resolve();
  expect((await result).value).toEqual(context.state.active);
});

it("does not initialize when the exact preparation completes without a ready result", async () => {
  const context = fixture();
  context.owner.prepare.mockImplementationOnce(async ({ onAdmitted }) => {
    const operation = { id: "first", attempt: "original-attempt", stage: "verifying", expectedGeneration: 0 };
    context.state.operations.first = operation;
    await onAdmitted(operation);
    return operation;
  });
  expect((await context.run()).reason.message).toMatch(/completed ready preparation/i);
  expect(context.owner.reserveFirstBootstrap).not.toHaveBeenCalled();
});
