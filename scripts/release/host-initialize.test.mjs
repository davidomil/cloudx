import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";

function initialization() {
  const reference = { operationId: "first", attempt: "attempt", transferId: "transfer" };
  const state = { operations: { first: { diagnostic: null } } };
  let started, finish;
  const dispatched = new Promise((resolve) => { started = resolve; });
  const ready = new Promise((resolve) => { finish = resolve; });
  const host = new ReleaseHost({
    root: "/source/installation", socketPath: "/source/host.sock", catalog: {},
    journal: { read: async () => structuredClone(state), withTransaction: async (change) => change(state) },
    owner: { reserveFirstBootstrap: vi.fn(async () => reference) },
    placement: { captureOriginalScope: vi.fn(async () => ({ original: "unit scope" })) },
    originalAllocation: { grant: { unit: "installer" }, custody: {} },
  });
  host.bootstrap = {};
  host.dispatchBootstrap = vi.fn(async () => { started(); await ready; return "ready"; });
  return { host, reference, state, dispatched, finish };
}

it("returns durable first-startup admission while the original activation continues independently", async () => {
  const context = initialization();
  const request = { operationId: "first", expectedGeneration: 0 };
  const accepted = await context.host.initialize(request);
  const job = context.host.job;
  expect(accepted).toEqual({ operationId: "first", stage: "ready", bootstrapStage: "reserved", transferId: "transfer" });
  expect(await context.host.initialize(request)).toEqual(accepted);
  await context.dispatched;
  expect(context.host.owner.reserveFirstBootstrap).toHaveBeenCalledExactlyOnceWith(request);
  expect(context.host.dispatchBootstrap).toHaveBeenCalledExactlyOnceWith(context.reference, {
    stopScopes: [{ original: "unit scope" }], signal: expect.any(AbortSignal),
  });
  expect(context.host.job).toBe(job);
  context.finish();
  await job.finished;
  expect(context.host.job).toBeUndefined();
});

it.each(["foreign operation", "ordinary preparation", "wrong generation", "unstarted host"])(
  "refuses %s without another reservation or dispatch", async (problem) => {
    const context = initialization();
    const request = { operationId: "first", expectedGeneration: 0 };
    if (problem === "foreign operation") context.host.job = { kind: "initialize", id: "other" };
    if (problem === "ordinary preparation") context.host.job = { kind: "prepare", id: "first" };
    if (problem === "wrong generation") request.expectedGeneration = 1;
    if (problem === "unstarted host") context.host.bootstrap = undefined;
    await expect(context.host.initialize(request)).rejects.toThrow(/original installer|already running/);
    expect(context.host.owner.reserveFirstBootstrap).not.toHaveBeenCalled();
    expect(context.host.dispatchBootstrap).not.toHaveBeenCalled();
  },
);

it("reports a rejected reservation without dispatching an original child", async () => {
  const context = initialization();
  const failure = new Error("The approved operation is not ready");
  context.host.owner.reserveFirstBootstrap.mockRejectedValue(failure);
  const running = context.host.initialize({ operationId: "first", expectedGeneration: 0 });
  const job = context.host.job;
  await expect(running).rejects.toBe(failure);
  await job.finished;
  expect(context.host.dispatchBootstrap).not.toHaveBeenCalled();
  expect(context.state.operations.first.diagnostic).toBe(failure.message);
});

it("preserves a placement refusal after admission without trying another startup path", async () => {
  const context = initialization();
  const failure = new Error("Original manager scope is unavailable");
  context.host.placement.captureOriginalScope.mockRejectedValue(failure);
  await context.host.initialize({ operationId: "first", expectedGeneration: 0 });
  await context.host.job?.finished;
  expect(context.host.dispatchBootstrap).not.toHaveBeenCalled();
  expect(context.host.bootstrapFailure).toEqual({ operationId: "first", diagnostic: failure.message });
  expect(context.state.operations.first.diagnostic).toBe(failure.message);
});

it("admits initialization over the real control socket without waiting for its own HTTP shutdown", async () => {
  const context = initialization();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cx-initialize-"));
  const socket = path.join(directory, "control.sock");
  context.host.socketPath = socket;
  context.host.server = http.createServer((request, response) => { void context.host.handle(request, response); });
  context.host.dispatchBootstrap.mockImplementation(async () => {
    await context.host.drainEndpoints();
    context.finish();
  });
  try {
    await new Promise((resolve) => context.host.server.listen(socket, resolve));
    await fs.chmod(socket, 0o600);
    const result = await requestReleaseHost(socket, "POST", "/v1/initialize", { operationId: "first", expectedGeneration: 0 });
    expect(result.statusCode).toBe(202);
    expect(result.body).toEqual({ operationId: "first", stage: "ready", bootstrapStage: "reserved", transferId: "transfer" });
    await context.host.close();
    expect(context.host.dispatchBootstrap).toHaveBeenCalledOnce();
    expect(context.host.server.listening).toBe(false);
  } finally {
    context.finish();
    await context.host.close();
    await fs.rm(directory, { recursive: true });
  }
});
