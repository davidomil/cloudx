import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type {
  AgentOwner,
  HardwareItem,
  HardwareMutationResult,
} from "@cloudx/shared";
import {
  LifecycleRuntime,
  registerLifecycleAdmission,
} from "../lifecycle/LifecycleRuntime.js";
import { AgentHardwareContext } from "./AgentHardwareContext.js";
import { registerHardwareRoutes } from "./HardwareRoutes.js";
import { HardwareService } from "./HardwareService.js";
import { HardwareWriterLease } from "./HardwareWriterLease.js";

const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  // Private state is real. No writer helper or physical Hardware process runs.
  vi.spyOn(HardwareWriterLease.prototype, "acquire").mockResolvedValue(true);
  vi.spyOn(HardwareWriterLease.prototype, "assertHeld").mockImplementation(
    () => undefined,
  );
  vi.spyOn(HardwareWriterLease.prototype, "release").mockResolvedValue();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(earlyAdmission = false) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "hardware-admission-http-"),
  );
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const binding = { generation: "fixture-1", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({
    ...binding,
    readSelection: () => ({ web: binding, lifecycle: binding }),
    settle: async () => {},
  });
  const admission = runtime.domain("hardware");
  await runtime.openAdmission();
  const provider: HardwareTypeProvider<unknown> = {
    descriptor: {
      id: "fixture.device",
      ownerPluginId: "fixture",
      apiVersion: 1,
      configVersion: 1,
      displayName: "Fixture",
      description: "Synthetic provider",
      configSchema: { type: "object" },
      operations: [],
    },
    parseConfig: (value) => value,
    inspectEndpoint: vi.fn(async () => ({
      resourceKeys: ["fixture:endpoint"],
      ready: true,
      blockers: [],
    })),
    describeAccess: vi.fn(() => ({ summary: "Synthetic device", details: {} })),
    connect: vi.fn(async (_config, context) => {
      const close = async () => ({ state: "completed" as const, value: null });
      context.registerCleanup(close);
      return {
        state: "completed" as const,
        value: {
          close,
          invoke: async () => ({ state: "completed" as const, value: {} }),
        },
      };
    }),
  };
  const hardware = new HardwareService({
    dataDir: root,
    registry: { values: () => [provider], get: () => provider },
    ownerState: () => "active",
  });
  hardware.setLifecycleAdmission(admission);
  cleanups.push(() => hardware.dispose());
  await hardware.init();
  const owner: AgentOwner = {
    kind: "agent",
    tabId: "fixture-agent",
    executionId: "fixture-execution",
    providerId: "codex",
  };
  const contexts = new AgentHardwareContext({
    dataDir: root,
    endpoint: () => "http://127.0.0.1/api/hardware/agent",
    binding: (tabId) => (tabId === owner.tabId ? owner : undefined),
  });
  const locator = (await contexts.prepare(owner.tabId))!;
  const app = Fastify();
  cleanups.push(() => app.close());
  if (earlyAdmission) registerLifecycleAdmission(app, runtime);
  const passedEarlyAdmission = vi.fn();
  app.addHook("onRequest", async () => {
    passedEarlyAdmission();
  });
  const parsing = vi.fn(async () => {});
  app.addHook("preParsing", async (_request, _reply, payload) => {
    await parsing();
    return payload;
  });
  await registerHardwareRoutes(app, hardware, contexts);
  await app.ready();
  let sequence = 0;
  const request = (
    agent: boolean,
    action: string,
    input: Record<string, unknown>,
    capability = locator.capability,
  ) =>
    app.inject({
      method: "POST",
      url: agent ? "/api/hardware/agent" : "/api/hardware/actions",
      headers: {
        "x-cloudx-web-generation": binding.generation,
        "x-cloudx-web-manifest": binding.manifestDigest,
        ...(agent ? { authorization: `Bearer ${capability}` } : {}),
      },
      payload: {
        action,
        input: { requestId: `fixture-${++sequence}`, ...input },
        ...(agent
          ? { tabId: owner.tabId, executionId: owner.executionId }
          : {}),
      },
    });
  const created = await request(false, "hardware.items.create", {
    newGroupName: "Synthetic lab",
    item: {
      name: "Synthetic target",
      description: "No physical device",
      enabled: true,
      typeId: "fixture.device",
      configVersion: 1,
      config: {},
      tagIds: [],
      notes: "Synthetic fixture",
      statuses: [],
      hooks: {},
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  const item = created.json<{ result: HardwareMutationResult }>().result.receipt
    .result!.item as unknown as HardwareItem;
  const reserved = await request(true, "hardware.reserve", {
    hardwareId: item.id,
    expectedItemRevision: item.revision,
    purpose: "Synthetic owner",
  });
  expect(reserved.statusCode, reserved.body).toBe(200);
  await admission.drain();
  const claim = hardware.ownerClaims()[0]!;
  const ref = {
    reservationId: claim.reservationId,
    generation: claim.generation,
  };
  vi.mocked(provider.inspectEndpoint).mockClear();
  passedEarlyAdmission.mockClear();
  parsing.mockClear();
  const observe = async () => ({
    state: await fs.readFile(path.join(root, "hardware/state.json")),
    claims: hardware.ownerClaims(),
  });
  const unchanged = async (before: Awaited<ReturnType<typeof observe>>) => {
    expect(await observe()).toEqual(before);
    expect(provider.inspectEndpoint).not.toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    expect(HardwareWriterLease.prototype.release).not.toHaveBeenCalled();
    expect(admission.snapshot().pending).toBe(0);
  };
  const action = (agent: boolean, capability?: string) =>
    agent
      ? request(true, "hardware.access.open", ref, capability)
      : request(false, "hardware.groups.create", {
          name: "New operator group",
        });
  return {
    app,
    hardware,
    runtime,
    admission,
    contexts,
    provider,
    item,
    request,
    action,
    observe,
    unchanged,
    parsing,
    passedEarlyAdmission,
  };
}

it("keeps ordinary operator and authenticated agent actions usable", async () => {
  const f = await fixture(true);
  expect((await f.action(false)).statusCode).toBe(200);
  expect((await f.action(true)).statusCode).toBe(200);
  await f.admission.drain();
  expect(f.provider.connect).toHaveBeenCalledOnce();
  expect(f.hardware.ownerClaims()[0]).toMatchObject({
    state: "active",
    accessState: "open",
    owner: { executionId: "fixture-execution" },
  });
});

it.each([false, true])(
  "returns SERVICE_UNAVAILABLE for closed admission before an agent=%s action without effects",
  async (agent) => {
    const f = await fixture();
    const before = await f.observe();
    f.admission.close();
    const response = await f.action(agent);
    await f.unchanged(before);
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toEqual({
      code: "SERVICE_UNAVAILABLE",
      error: "Lifecycle hardware admission is closed.",
      message: "Lifecycle hardware admission is closed.",
    });
  },
);

it.each(["body parsing", "agent authentication"])(
  "returns 503 when the idle lifecycle closes during %s after early admission",
  async (delay) => {
    const f = await fixture(true);
    const before = await f.observe();
    const entered = deferred(),
      resume = deferred();
    if (delay === "body parsing")
      f.parsing.mockImplementation(async () => {
        entered.resolve();
        await resume.promise;
      });
    else {
      const authenticate = f.contexts.authenticate.bind(f.contexts);
      vi.spyOn(f.contexts, "authenticate").mockImplementation(
        async (request) => {
          entered.resolve();
          await resume.promise;
          return authenticate(request);
        },
      );
    }
    const response = f
      .action(delay === "agent authentication")
      .then((value) => value);
    try {
      await entered.promise;
      expect(f.passedEarlyAdmission).toHaveBeenCalledOnce();
      expect(f.admission.snapshot().pending).toBe(0);
      await expect(f.runtime.fence()).rejects.toThrow(
        "writer settlement authority is unavailable",
      );
    } finally {
      resume.resolve();
      await response;
    }
    const refused = await response;
    await f.unchanged(before);
    expect(refused.statusCode, refused.body).toBe(503);
    expect(refused.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  },
);

it.each([false, true])(
  "keeps the early closed-runtime 503 path before parsing or authentication for agent=%s",
  async (agent) => {
    const f = await fixture(true);
    const before = await f.observe();
    const authenticate = vi.spyOn(f.contexts, "authenticate");
    await expect(f.runtime.fence()).rejects.toThrow(
      "writer settlement authority is unavailable",
    );
    const response = await f.action(agent);
    await f.unchanged(before);
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toEqual({
      code: "SERVICE_UNAVAILABLE",
      error: "Lifecycle runtime admission is closed.",
      message: "Lifecycle runtime admission is closed.",
    });
    expect(f.parsing).not.toHaveBeenCalled();
    expect(f.passedEarlyAdmission).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  },
);

it("keeps unexpected admission failures private before parsing or authentication", async () => {
  const request = await fixture(true);
  const before = await request.observe();
  const authenticate = vi.spyOn(request.contexts, "authenticate");
  vi.spyOn(request.runtime, "admit").mockRejectedValue(
    new Error("private runtime selection failure"),
  );
  const response = await request.action(true);
  await request.unchanged(before);
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json()).toEqual({
    code: "SERVICE_UNAVAILABLE",
    error: "Lifecycle runtime admission is closed.",
    message: "Lifecycle runtime admission is closed.",
  });
  expect(request.parsing).not.toHaveBeenCalled();
  expect(request.passedEarlyAdmission).not.toHaveBeenCalled();
  expect(authenticate).not.toHaveBeenCalled();
});

it("authenticates capabilities before reaching the closed service", async () => {
  const f = await fixture();
  const before = await f.observe();
  f.admission.close();
  const execute = vi.spyOn(f.hardware, "execute");
  const response = await f.action(true, "invalid-capability");
  await f.unchanged(before);
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ code: "FORBIDDEN" });
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  new Error("private provider failure"),
  Object.assign(new Error("Lifecycle hardware admission is closed."), {
    name: "LifecycleAdmissionClosedError",
    statusCode: 503,
  }),
])(
  "keeps an unknown provider error as a private HTTP 500: %s",
  async (failure) => {
    const f = await fixture(true);
    const before = await f.observe();
    vi.mocked(f.provider.describeAccess).mockImplementation(() => {
      throw failure;
    });
    const response = await f.request(true, "hardware.items.get", {
      hardwareId: f.item.id,
    });
    expect(f.provider.describeAccess).toHaveBeenCalledOnce();
    expect(await f.observe()).toEqual(before);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      code: "REQUEST_FAILED",
      error: "The Hardware request failed.",
      message: "The Hardware request failed.",
    });
  },
);
