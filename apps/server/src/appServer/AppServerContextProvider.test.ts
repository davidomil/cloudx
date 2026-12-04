import { describe, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError } from "@cloudx/plugin-api";
import { TabContextService } from "../context/TabContextService.js";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore } from "../sessionStore.js";
import { AppServerClient, type AppServerTransport } from "./AppServerClient.js";
import { AppServerContextProvider } from "./AppServerContextProvider.js";

function fixture() {
  const sessions = new SessionStore(
    new PluginRegistry(),
    new PathPolicy(["/synthetic"]),
    new TabContextService("/synthetic/context"),
  );
  const domain = new LifecycleDomainAdmission({
    domainId: "sessions",
    ownerInstanceId: "context-owner",
    generation: "test",
  });
  sessions.setLifecycleAdmission(domain);
  let listener: ((message: Record<string, unknown>) => void) | undefined;
  const transport: AppServerTransport = {
    send: vi.fn((message) => {
      if (typeof message.id === "number")
        listener?.({ id: message.id, result: { data: [] } });
    }),
    onMessage: (callback) => {
      listener = callback;
    },
    close: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  return { sessions, domain, transport };
}

describe("AppServerContextProvider", () => {
  it("creates and cleans a real client inside each original child without retaining an expired client", async () => {
    const f = fixture();
    const clients: AppServerClient[] = [];
    const factory = vi.fn(async (owner) => {
      const client = new AppServerClient(owner, () => f.transport);
      clients.push(client);
      return client;
    });
    const provider = new AppServerContextProvider(f.sessions, factory);
    await expect(provider.context()).resolves.toMatchObject({
      appServer: { enabled: true, threads: { data: [] } },
    });
    await expect(clients[0]!.initialize()).rejects.toThrow();
    await expect(provider.context()).resolves.toMatchObject({
      appServer: { enabled: true },
    });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(f.transport.dispose).toHaveBeenCalledTimes(2);
    await provider.dispose();
    await f.sessions.dispose();
  });

  it("refuses closed admission before an asynchronous factory and preserves pre-abort reason", async () => {
    const f = fixture();
    const factory = vi.fn(
      async (owner) => new AppServerClient(owner, () => f.transport),
    );
    const provider = new AppServerContextProvider(f.sessions, factory);
    const controller = new AbortController(),
      reason = new Error("cancel original factory");
    controller.abort(reason);
    await expect(provider.context(undefined, controller.signal)).rejects.toBe(
      reason,
    );
    f.domain.close();
    await expect(provider.context()).rejects.toMatchObject({ statusCode: 503 });
    expect(factory).not.toHaveBeenCalled();
    await provider.dispose();
    await f.sessions.dispose();
  });

  it("awaits original asynchronous client cleanup after admission closes and disposal cancels the waiter", async () => {
    const f = fixture();
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.dispose = vi.fn(() => cleanup);
    const provider = new AppServerContextProvider(
      f.sessions,
      async (owner) => new AppServerClient(owner, () => f.transport),
    );
    const reading = provider.context();
    const outcome = reading.catch((error) => error);
    await vi.waitFor(() => expect(f.transport.dispose).toHaveBeenCalledOnce());
    f.domain.close();
    let done = false;
    const disposal = provider.dispose().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(f.domain.snapshot().pending).toBeGreaterThan(0);
    release();
    await outcome;
    await disposal;
    expect(f.domain.snapshot().pending).toBe(0);
    expect(f.transport.dispose).toHaveBeenCalledOnce();
    await f.sessions.dispose();
  });
});

it("does not query or clean a foreign child returned by the asynchronous factory", async () => {
  const first = fixture(),
    second = fixture();
  let foreign!: AppServerClient;
  let release!: () => void;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = first.sessions.withAppServerContext(
    undefined,
    async (owner) => {
      foreign = new AppServerClient(owner, () => first.transport);
      ready();
      await wait;
      await foreign.dispose();
    },
  );
  await started;
  const provider = new AppServerContextProvider(
    second.sessions,
    async () => foreign,
  );
  await expect(provider.context()).rejects.toThrow("owner");
  expect(first.transport.send).not.toHaveBeenCalled();
  expect(first.transport.close).not.toHaveBeenCalled();
  expect(first.transport.dispose).not.toHaveBeenCalled();
  release();
  await original;
  await provider.dispose();
  await Promise.all([first.sessions.dispose(), second.sessions.dispose()]);
});

it("reports the original cleanup failure during disposal without replacing or retrying the owner", async () => {
  const f = fixture(),
    failure = new Error("original cleanup is unresolved");
  f.transport.dispose = vi.fn(async () => {
    throw failure;
  });
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(f.sessions, factory);
  await expect(provider.context()).rejects.toBe(failure);
  await expect(provider.context()).rejects.toBe(failure);
  await expect(provider.dispose()).rejects.toBe(failure);
  expect(factory).toHaveBeenCalledOnce();
  expect(f.transport.dispose).toHaveBeenCalledOnce();
  await f.sessions.dispose();
});

it.each([
  "cancellation",
  "transport failure",
  "cancellation during cleanup",
] as const)(
  "retains original %s and cleanup failures without retrying either phase",
  async (failureKind) => {
    const f = fixture(),
      controller = new AbortController();
    const operationError = new Error("Original request failure.");
    const cleanupError = new Error("Original transport cleanup failure.");
    let started!: () => void, release!: () => void;
    const initialized = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failTransport!: (error: Error) => void;
    let originalSignal: AbortSignal | undefined;
    f.transport.onError = (listener) => {
      failTransport = listener;
    };
    const send = f.transport.send;
    f.transport.send = vi.fn((message) => {
      if (failureKind === "cancellation during cleanup") send(message);
      else expect(message.method).toBe("initialize");
      if (message.method === "initialize") started();
    });
    f.transport.dispose = vi.fn(async () => {
      await cleanup;
      throw cleanupError;
    });
    const factory = vi.fn(async (owner) => {
      originalSignal = owner.signal;
      return new AppServerClient(owner, () => f.transport);
    });
    const provider = new AppServerContextProvider(f.sessions, factory);
    const reading = provider.context(undefined, controller.signal);
    const outcome = reading.catch((error) => error);
    try {
      await initialized;
      if (failureKind === "cancellation during cleanup")
        await vi.waitFor(() =>
          expect(f.transport.dispose).toHaveBeenCalledOnce(),
        );
      f.domain.close();
      if (failureKind === "transport failure") failTransport(operationError);
      else controller.abort(operationError);
      await vi.waitFor(() =>
        expect(f.transport.dispose).toHaveBeenCalledOnce(),
      );
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(f.domain.snapshot().pending).toBeGreaterThan(0);
      if (failureKind !== "transport failure")
        expect(originalSignal?.reason).toBe(operationError);
      release();
      const error = await outcome;
      expect(error).toBeInstanceOf(PluginSessionLaunchCleanupError);
      expect(error.launchError).toBe(operationError);
      expect(error.cleanupError).toBe(cleanupError);
      expect(error.cleanupErrors).toEqual([cleanupError]);
      expect(error.cause.errors).toEqual([operationError, cleanupError]);
      await expect(provider.context()).rejects.toBe(error);
      const disposal = provider.dispose();
      expect(provider.dispose()).toBe(disposal);
      await expect(disposal).rejects.toBe(error);
      expect(factory).toHaveBeenCalledOnce();
      expect(f.transport.close).toHaveBeenCalledOnce();
      expect(f.transport.dispose).toHaveBeenCalledOnce();
    } finally {
      release();
      await outcome;
      await provider.dispose().catch(() => {});
      await f.sessions.dispose();
    }
  },
);

it("keeps the identical original cancellation reason when cleanup succeeds", async () => {
  const f = fixture(),
    controller = new AbortController(),
    reason = { request: "original cancellation" };
  let started!: () => void;
  const initialized = new Promise<void>((resolve) => {
    started = resolve;
  });
  let originalSignal: AbortSignal | undefined;
  f.transport.send = vi.fn(() => {
    started();
  });
  const provider = new AppServerContextProvider(f.sessions, async (owner) => {
    originalSignal = owner.signal;
    return new AppServerClient(owner, () => f.transport);
  });
  const reading = provider.context(undefined, controller.signal);
  const outcome = reading.catch((error) => error);
  try {
    await initialized;
    controller.abort(reason);
    expect(await outcome).toBe(reason);
    expect(originalSignal?.reason).toBe(reason);
    expect(f.transport.close).toHaveBeenCalledOnce();
    expect(f.transport.dispose).toHaveBeenCalledOnce();
    await provider.dispose();
  } finally {
    await outcome;
    await provider.dispose();
    await f.sessions.dispose();
  }
});
