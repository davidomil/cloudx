import { describe, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError } from "@cloudx/plugin-api";
import { AppServerClient } from "./AppServerClient.js";
import { AppServerContextProvider } from "./AppServerContextProvider.js";
import { createConversationContextFixture } from "./ConversationContextTestFixture.js";

describe("AppServerContextProvider", () => {
  it("creates and cleans a real client inside each original child without retaining an expired client", async () => {
    const f = await createConversationContextFixture();
    const clients: AppServerClient[] = [];
    const factory = vi.fn(async (owner) => {
      const client = new AppServerClient(owner, () => f.transport);
      clients.push(client);
      return client;
    });
    const provider = new AppServerContextProvider(
      f.sessions,
      factory,
      undefined,
      f.authorization,
    );
    await expect(
      provider.context(undefined, undefined, f.accountId),
    ).resolves.toMatchObject({
      appServer: { enabled: true, threads: { data: [] } },
    });
    await expect(clients[0]!.initialize()).rejects.toThrow();
    await expect(
      provider.context(undefined, undefined, f.accountId),
    ).resolves.toMatchObject({
      appServer: { enabled: true },
    });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(f.transport.dispose).toHaveBeenCalledTimes(2);
    await provider.dispose();
    await f.sessions.dispose();
  });

  it("refuses closed admission before an asynchronous factory and preserves pre-abort reason", async () => {
    const f = await createConversationContextFixture();
    const factory = vi.fn(
      async (owner) => new AppServerClient(owner, () => f.transport),
    );
    const provider = new AppServerContextProvider(
      f.sessions,
      factory,
      undefined,
      f.authorization,
    );
    const controller = new AbortController(),
      reason = new Error("cancel original factory");
    controller.abort(reason);
    await expect(
      provider.context(undefined, controller.signal, f.accountId),
    ).rejects.toBe(reason);
    f.domain.close();
    await expect(
      provider.context(undefined, undefined, f.accountId),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(factory).not.toHaveBeenCalled();
    await provider.dispose();
    await f.sessions.dispose();
  });

  it("awaits original asynchronous client cleanup after admission closes and disposal cancels the waiter", async () => {
    const f = await createConversationContextFixture();
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.dispose = vi.fn(() => cleanup);
    const provider = new AppServerContextProvider(
      f.sessions,
      async (owner) => new AppServerClient(owner, () => f.transport),
      undefined,
      f.authorization,
    );
    const reading = provider.context(undefined, undefined, f.accountId);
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
  const first = await createConversationContextFixture(),
    second = await createConversationContextFixture();
  let foreign!: AppServerClient;
  let release!: () => void;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = first.withGrant(async (owner) => {
    foreign = new AppServerClient(owner, () => first.transport);
    ready();
    await wait;
    await foreign.dispose();
  });
  await started;
  const provider = new AppServerContextProvider(
    second.sessions,
    async () => foreign,
    undefined,
    second.authorization,
  );
  await expect(
    provider.context(undefined, undefined, second.accountId),
  ).rejects.toThrow("owner");
  expect(first.transport.send).not.toHaveBeenCalled();
  expect(first.transport.close).not.toHaveBeenCalled();
  expect(first.transport.dispose).not.toHaveBeenCalled();
  release();
  await original;
  await provider.dispose();
  await Promise.all([first.sessions.dispose(), second.sessions.dispose()]);
});

it("reports the original cleanup failure during disposal without replacing or retrying the owner", async () => {
  const f = await createConversationContextFixture(),
    failure = new Error("original cleanup is unresolved");
  f.transport.dispose = vi.fn(async () => {
    throw failure;
  });
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(
    f.sessions,
    factory,
    undefined,
    f.authorization,
  );
  await expect(
    provider.context(undefined, undefined, f.accountId),
  ).rejects.toBe(failure);
  await expect(
    provider.context(undefined, undefined, f.accountId),
  ).rejects.toBe(failure);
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
    const f = await createConversationContextFixture(),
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
    const provider = new AppServerContextProvider(
      f.sessions,
      factory,
      undefined,
      f.authorization,
    );
    const reading = provider.context(undefined, controller.signal, f.accountId);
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
      await expect(
        provider.context(undefined, undefined, f.accountId),
      ).rejects.toBe(error);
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
  const f = await createConversationContextFixture(),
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
  const provider = new AppServerContextProvider(
    f.sessions,
    async (owner) => {
      originalSignal = owner.signal;
      return new AppServerClient(owner, () => f.transport);
    },
    undefined,
    f.authorization,
  );
  const reading = provider.context(undefined, controller.signal, f.accountId);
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

it("requires an explicit account before factory effects or account activation", async () => {
  const f = await createConversationContextFixture();
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(
    f.sessions,
    factory,
    undefined,
    f.authorization,
  );
  const before = await f.journal.read();
  await expect(provider.context()).rejects.toThrow(/explicit account/i);
  expect(factory).not.toHaveBeenCalled();
  expect(f.transport.send).not.toHaveBeenCalled();
  expect(await f.journal.read()).toEqual(before);
  await provider.dispose();
});

it("refuses saved purpose permission when original activation producers are unavailable", async () => {
  const f = await createConversationContextFixture();
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(
    f.sessions,
    factory,
    undefined,
    { accounts: f.accounts },
  );
  await expect(
    provider.context(undefined, undefined, f.accountId),
  ).rejects.toThrow(/B1|S4|S7|original/i);
  expect(factory).not.toHaveBeenCalled();
  expect(f.transport.send).not.toHaveBeenCalled();
  expect((await f.accounts.conversationContextView(f.accountId)).decision).toBe(
    "allow",
  );
  await provider.dispose();
});

it("refuses revoked permission before client effects and leaves journal ownership unchanged", async () => {
  const f = await createConversationContextFixture();
  await f.revoke();
  const before = await f.journal.read();
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(
    f.sessions,
    factory,
    undefined,
    f.authorization,
  );
  await expect(
    provider.context(undefined, undefined, f.accountId),
  ).rejects.toThrow(/revoke|permission/i);
  expect(factory).not.toHaveBeenCalled();
  expect(f.transport.send).not.toHaveBeenCalled();
  expect(await f.journal.read()).toEqual(before);
  await provider.dispose();
});

it("restricts a bound original child to its exact query before sending", async () => {
  const f = await createConversationContextFixture();
  await f.withGrant(async (owner) => {
    const client = new AppServerClient(owner, () => f.transport);
    await expect(client.initialize()).resolves.toBeUndefined();
    const query = {
      limit: 10,
      cwd: [f.cwd],
      sortKey: "updated_at",
      sortDirection: "desc",
    };
    await expect(client.request("thread/list", query)).resolves.toEqual({
      data: [],
    });
    const sent = vi.mocked(f.transport.send).mock.calls.length;
    for (const [method, params] of [
      ["thread/start", {}],
      ["thread/list", { ...query, cwd: [`${f.cwd}/foreign`] }],
      ["thread/list", { ...query, limit: 11 }],
      ["thread/list", { ...query, extra: true }],
      ["initialize", { capabilities: {} }],
      ["initialized", { extra: true }],
    ] as const)
      await expect(client.request(method, params)).rejects.toThrow(
        /exact.*query|initialization/i,
      );
    expect(f.transport.send).toHaveBeenCalledTimes(sent);
    await client.dispose();
  });
  expect(f.transport.close).toHaveBeenCalledOnce();
  expect(f.transport.dispose).toHaveBeenCalledOnce();
});

it("closes an admitted grant on revoke and waits for its original cleanup before releasing ownership", async () => {
  const f = await createConversationContextFixture();
  let initialized!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    initialized = resolve;
  });
  const cleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.transport.send = vi.fn((message) => {
    expect(message.method).toBe("initialize");
    initialized();
  });
  f.transport.dispose = vi.fn(() => cleanup);
  const factory = vi.fn(
    async (owner) => new AppServerClient(owner, () => f.transport),
  );
  const provider = new AppServerContextProvider(
    f.sessions,
    factory,
    undefined,
    f.authorization,
  );
  const reading = provider.context(undefined, undefined, f.accountId);
  const outcome = reading.catch((error) => error);
  let revocation: ReturnType<typeof f.revoke> | undefined;
  try {
    await started;
    revocation = f.revoke();
    await vi.waitFor(() => expect(f.transport.dispose).toHaveBeenCalledOnce());
    let completed = false;
    void revocation.then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(f.domain.snapshot().pending).toBeGreaterThan(0);
    expect(f.transport.send).toHaveBeenCalledOnce();
    release();
    expect(await outcome).toMatchObject({
      message: expect.stringMatching(/revoked/i),
    });
    await expect(revocation).resolves.toMatchObject({ decision: "revoke" });
    expect(f.domain.snapshot().pending).toBe(0);
    expect(factory).toHaveBeenCalledOnce();
    expect(f.transport.close).toHaveBeenCalledOnce();
    expect(f.transport.dispose).toHaveBeenCalledOnce();
  } finally {
    release();
    await outcome;
    await revocation;
    await provider.dispose();
  }
});

it.each(["credential", "caller"])(
  "F2 joins the composed original child after %s cancellation at the authorize/bind gap",
  async (cause) => {
    const f = await createConversationContextFixture();
    const caller = new AbortController();
    const reason = { originalProviderCancellation: cause };
    const authorize = f.accounts.authorizeConversationContext.bind(f.accounts);
    vi.spyOn(f.accounts, "authorizeConversationContext").mockImplementation(
      async (...args) => {
        const grant = await authorize(...args);
        (cause === "credential" ? f.source : caller).abort(reason);
        return grant;
      },
    );
    const finish = vi.spyOn(f.accounts, "finishConversationContextGrant");
    const factory = vi.fn(
      (child) => new AppServerClient(child, () => f.transport),
    );
    const dispatch = vi.spyOn(f.installation, "dispatchServiceQuery");
    const provider = new AppServerContextProvider(
      f.sessions,
      factory,
      undefined,
      f.authorization,
    );
    await expect(
      provider.context(undefined, caller.signal, f.accountId),
    ).rejects.toBe(reason);
    await provider.dispose();
    expect(f.domain.snapshot().pending).toBe(0);
    const allocated = (
      f.accounts as unknown as {
        activeContextGrants: Map<string, Set<unknown>>;
      }
    ).activeContextGrants;
    expect(allocated.get(f.accountId)?.size ?? 0).toBe(0);
    expect(finish).toHaveBeenCalledOnce();
    expect(factory).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.transport.dispose).not.toHaveBeenCalled();
  },
);
