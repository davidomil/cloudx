import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type {
  HardwareItem,
  HardwareMutationResult,
  HardwareOwner,
  OperationReceipt,
} from "@cloudx/shared";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { HardwareService } from "./HardwareService.js";
import {
  HardwareScriptRunner,
  type HardwareScriptResult,
} from "./HardwareScriptRunner.js";
import { HardwareStore } from "./HardwareStore.js";
import { HardwareWriterLease } from "./HardwareWriterLease.js";

const user: HardwareOwner = { kind: "user", userId: "local" };
const roots: string[] = [];
const services: HardwareService[] = [];
const completed: HardwareScriptResult = {
  state: "completed",
  exitCode: 0,
  stdout: "",
  stderr: "",
  timedOut: false,
  cancelled: false,
  cleanupConfirmed: true,
};

beforeEach(() => {
  // Private state files are real. No flock helper, shell, SSH or UART process runs.
  vi.spyOn(HardwareWriterLease.prototype, "acquire").mockResolvedValue(true);
  vi.spyOn(HardwareWriterLease.prototype, "assertHeld").mockImplementation(
    () => undefined,
  );
  vi.spyOn(HardwareWriterLease.prototype, "release").mockResolvedValue();
  vi.spyOn(HardwareScriptRunner.prototype, "run").mockResolvedValue(completed);
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "hardware-lifecycle-admission-"),
  );
  roots.push(root);
  const provider: HardwareTypeProvider<{ endpoint: string }> = {
    descriptor: {
      id: "fixture.device",
      ownerPluginId: "fixture",
      apiVersion: 1,
      configVersion: 1,
      displayName: "Fixture",
      description: "Synthetic provider",
      configSchema: { type: "object" },
      operations: [
        {
          id: "device.observe",
          description: "Synthetic observation",
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
    },
    parseConfig: (value) => value as { endpoint: string },
    inspectEndpoint: vi.fn(async (config) => ({
      resourceKeys: [`fixture:${config.endpoint}`],
      ready: true,
      blockers: [],
    })),
    describeAccess: () => ({ summary: "Synthetic device", details: {} }),
    connect: async (_config, context) => {
      const close = async () => ({ state: "completed" as const, value: null });
      context.registerCleanup(close);
      return {
        state: "completed",
        value: {
          close,
          invoke: async () => ({ state: "completed", value: {} }),
        },
      };
    },
  };
  const admission = new LifecycleDomainAdmission({
    domainId: "hardware",
    ownerInstanceId: randomUUID(),
    generation: "owner-1",
  });
  const service = new HardwareService({
    dataDir: root,
    pathPolicy: new PathPolicy([root]),
    registry: { values: () => [provider], get: () => provider },
  });
  services.push(service);
  service.setLifecycleAdmission(admission);
  await service.init();
  return { root, service, provider, admission };
}

function mutate(
  service: HardwareService,
  action: string,
  input: Record<string, unknown>,
): Promise<HardwareMutationResult> {
  return service.execute(
    action,
    { requestId: randomUUID(), ...input },
    user,
  ) as Promise<HardwareMutationResult>;
}

async function addItem(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  preparation = false,
) {
  const result = await mutate(f.service, "hardware.items.create", {
    newGroupName: name,
    item: {
      name,
      description: "Synthetic lifecycle fixture",
      enabled: true,
      typeId: "fixture.device",
      configVersion: 1,
      config: { endpoint: name },
      tagIds: [],
      notes: "No physical device.",
      statuses: [],
      hooks: preparation
        ? {
            beforeReserve: {
              source: "synthetic preparation",
              cwd: f.root,
              timeoutMs: 1000,
              maxOutputBytes: 100,
              credentialRefIds: [],
            },
          }
        : {},
    },
  });
  return result.receipt.result!.item as unknown as HardwareItem;
}

function reserve(
  service: HardwareService,
  item: HardwareItem,
  purpose: string,
) {
  return mutate(service, "hardware.reserve", {
    hardwareId: item.id,
    expectedItemRevision: item.revision,
    purpose,
  });
}

async function receipt(service: HardwareService, original: OperationReceipt) {
  return (await service.snapshot(user)).receipts.find(
    (candidate) => candidate.runId === original.runId,
  )!;
}

it("rejects a direct producer after closure without writing Hardware state", async () => {
  const f = await fixture();
  const before = await fs.readFile(path.join(f.root, "hardware/state.json"));
  const release = vi.mocked(HardwareWriterLease.prototype.release);
  f.admission.close();
  await expect(
    mutate(f.service, "hardware.groups.create", { name: "Closed domain" }),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(await fs.readFile(path.join(f.root, "hardware/state.json"))).toEqual(
    before,
  );
  expect((await f.service.snapshot(user)).readiness.state).toBe("ready");
  expect(release).not.toHaveBeenCalled();
});

it("rejects a new scheduler tick before inspecting endpoints or dispatching checks", async () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  const f = await fixture();
  await addItem(f, "scheduled target");
  const tick = interval.mock.calls.find(
    ([, delay]) => delay === 1000,
  )![0] as () => void;
  const run = vi.spyOn(f.admission, "run");
  vi.mocked(f.provider.inspectEndpoint).mockClear();
  f.admission.close();
  tick();
  expect(run).toHaveBeenCalledOnce();
  await Promise.allSettled([run.mock.results[0]!.value]);
  expect(f.provider.inspectEndpoint).not.toHaveBeenCalled();
  expect(HardwareScriptRunner.prototype.run).not.toHaveBeenCalled();
  expect((await f.service.snapshot(user)).checkHolds).toEqual([]);
});

it("keeps an accepted reservation through persistence and delayed preparation dispatch exactly once", async () => {
  const f = await fixture();
  const item = await addItem(f, "preparing target", true);
  const saved = deferred<void>(),
    continueAdmission = deferred<void>(),
    started = deferred<void>(),
    finish = deferred<HardwareScriptResult>();
  const write = HardwareStore.prototype.write;
  let paused = false,
    signal: AbortSignal | undefined;
  vi.spyOn(HardwareStore.prototype, "write").mockImplementation(async function (
    this: HardwareStore,
    state,
  ) {
    await write.call(this, state);
    if (
      !paused &&
      state.reservations.some(
        (claim) => claim.purpose === "accepted before close",
      )
    ) {
      paused = true;
      saved.resolve();
      await continueAdmission.promise;
    }
  });
  const preparation = vi
    .mocked(HardwareScriptRunner.prototype.run)
    .mockImplementation(async (_script, _context, currentSignal) => {
      signal = currentSignal;
      started.resolve();
      return finish.promise;
    });
  const pending = reserve(f.service, item, "accepted before close");
  try {
    await saved.promise;
    f.admission.close();
    let drained = false;
    const drain = f.admission.drain().then(() => {
      drained = true;
    });
    continueAdmission.resolve();
    const accepted = await pending;
    await started.promise;
    expect(signal?.aborted).toBe(false);
    expect(preparation).toHaveBeenCalledOnce();
    expect(drained).toBe(false);
    expect(f.admission.snapshot().pending).toBeGreaterThan(0);
    expect((await receipt(f.service, accepted.receipt)).state).toBe("running");
    finish.resolve(completed);
    await drain;
    expect((await receipt(f.service, accepted.receipt)).state).toBe(
      "succeeded",
    );
    expect(f.service.ownerClaims()).toMatchObject([
      {
        reservationId: accepted.reservation!.reservationId,
        generation: accepted.reservation!.generation,
        state: "active",
      },
    ]);
    expect(HardwareWriterLease.prototype.release).not.toHaveBeenCalled();
    await expect(
      reserve(f.service, item, "new producer after close"),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(preparation).toHaveBeenCalledOnce();
  } finally {
    continueAdmission.resolve();
    finish.resolve(completed);
    await pending.catch(() => undefined);
  }
});

it("lets two previously accepted lanes finish independently while new work stays closed", async () => {
  const f = await fixture();
  const first = deferred<void>(),
    second = deferred<void>(),
    firstStarted = deferred<void>(),
    secondStarted = deferred<void>();
  const signals: AbortSignal[] = [];
  const invoke = vi.fn(async (endpoint: string, signal: AbortSignal) => {
    signals.push(signal);
    (endpoint === "first lane" ? firstStarted : secondStarted).resolve();
    await (endpoint === "first lane" ? first : second).promise;
    return { state: "completed" as const, value: {} };
  });
  f.provider.connect = async (config, context) => {
    const close = async () => ({ state: "completed" as const, value: null });
    context.registerCleanup(close);
    return {
      state: "completed",
      value: {
        close,
        invoke: (_operation, _input, signal) => invoke(config.endpoint, signal),
      },
    };
  };
  const items = [
    await addItem(f, "first lane"),
    await addItem(f, "second lane"),
  ];
  const claims = await Promise.all(
    items.map((item) => reserve(f.service, item, "accepted lane")),
  );
  for (const claim of claims)
    await mutate(f.service, "hardware.access.open", {
      reservationId: claim.reservation!.reservationId,
      generation: claim.reservation!.generation,
    });
  await f.admission.drain();
  const operations = await Promise.all(
    claims.map((claim) =>
      mutate(f.service, "hardware.access.invoke", {
        reservationId: claim.reservation!.reservationId,
        generation: claim.reservation!.generation,
        operationId: "device.observe",
        input: {},
      }),
    ),
  );
  try {
    await Promise.all([firstStarted.promise, secondStarted.promise]);
    f.admission.close();
    second.resolve();
    await vi.waitFor(async () =>
      expect((await receipt(f.service, operations[1]!.receipt)).state).toBe(
        "succeeded",
      ),
    );
    expect((await receipt(f.service, operations[0]!.receipt)).state).toBe(
      "running",
    );
    expect(f.admission.snapshot().pending).toBeGreaterThan(0);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    first.resolve();
    await f.admission.drain();
    expect((await receipt(f.service, operations[0]!.receipt)).state).toBe(
      "succeeded",
    );
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(HardwareWriterLease.prototype.release).not.toHaveBeenCalled();
  } finally {
    first.resolve();
    second.resolve();
  }
});

it("requires binding admission before initialization and does not replace an existing binding", async () => {
  const f = await fixture();
  const other = new LifecycleDomainAdmission({
    domainId: "hardware",
    ownerInstanceId: randomUUID(),
    generation: "owner-2",
  });
  expect(() => f.service.setLifecycleAdmission(other)).toThrow();
  const unstarted = new HardwareService({
    dataDir: f.root,
    registry: { values: () => [f.provider], get: () => f.provider },
  });
  services.push(unstarted);
  expect(() =>
    unstarted.setLifecycleAdmission(
      new LifecycleDomainAdmission({
        domainId: "forge",
        ownerInstanceId: randomUUID(),
        generation: "owner-2",
      }),
    ),
  ).toThrow("hardware domain");
  unstarted.setLifecycleAdmission(other);
  expect(() => unstarted.setLifecycleAdmission(f.admission)).toThrow();
});
