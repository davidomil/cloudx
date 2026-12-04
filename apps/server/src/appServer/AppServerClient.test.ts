import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginSessionLaunchCleanupError } from "@cloudx/plugin-api";

import { TabContextService } from "../context/TabContextService.js";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { PluginRegistry } from "../pluginRegistry.js";
import { SessionStore, type AppServerContext } from "../sessionStore.js";
import {
  AppServerClient,
  buildCodexAppServerLaunch,
  parseAppServerMessageLine,
  StdioAppServerTransport,
  type AppServerTransport,
} from "./AppServerClient.js";
import { createAppServerTestClient } from "./AppServerTestContext.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(() => {
    throw new Error("Unexpected native spawn in client fixture.");
  }),
}));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

class ControlledTransport implements AppServerTransport {
  private listener?: (message: Record<string, unknown>) => void;
  private errorListener?: (error: Error) => void;
  readonly sent: Record<string, unknown>[] = [];
  readonly close = vi.fn();
  readonly onMessage = vi.fn(
    (listener: (message: Record<string, unknown>) => void) => {
      this.listener = listener;
    },
  );
  readonly onError = vi.fn((listener: (error: Error) => void) => {
    this.errorListener = listener;
  });
  readonly send = vi.fn((message: Record<string, unknown>) => {
    this.sent.push(message);
    if (this.automatic && typeof message.id === "number") {
      this.listener?.({
        id: message.id,
        result:
          message.method === "thread/list"
            ? { data: [{ id: "thread-1" }] }
            : {},
      });
    }
  });
  dispose: () => Promise<void> = vi.fn(async () => {});

  constructor(private readonly automatic = false) {}

  respondTo(index: number, result: unknown): void {
    const id = this.sent[index]?.id;
    if (typeof id !== "number")
      throw new Error(`No request at index ${index}.`);
    this.listener?.({ id, result });
  }

  fail(error: Error): void {
    this.errorListener?.(error);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-app-server-client-"),
  );
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const store = new SessionStore(
    new PluginRegistry(),
    new PathPolicy([root]),
    new TabContextService(path.join(root, "context")),
  );
  cleanups.push(() => store.dispose());
  const domain = new LifecycleDomainAdmission({
    domainId: "sessions",
    ownerInstanceId: randomUUID(),
    generation: "client-fixture",
  });
  store.setLifecycleAdmission(domain);
  return { store, domain };
}

function nativeFixture() {
  const native = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    pid: 1234,
    kill: vi.fn(() => true),
  });
  return {
    native: native as unknown as ChildProcessByStdio<Writable, Readable, null>,
    stdin: native.stdin,
    stdout: native.stdout,
    stop: vi.fn(),
    emitClose: () => native.emit("close", 0, null),
    emitExit: () => native.emit("exit", 0, null),
  };
}

const flushAsyncWork = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

describe("AppServerClient", () => {
  it("launches Codex app-server with the configured assistant binary", () => {
    expect(
      buildCodexAppServerLaunch({
        CLOUDX_ASSISTANT_BIN: "/usr/bin/codex",
        SHELL: "/bin/bash",
      }),
    ).toEqual({
      command: "/usr/bin/codex",
      args: ["app-server", "--listen", "stdio://"],
    });
  });

  it("parses app-server stdio messages defensively", () => {
    expect(parseAppServerMessageLine('{"id":1,"result":{"ok":true}}')).toEqual({
      id: 1,
      result: { ok: true },
    });
    expect(parseAppServerMessageLine("{not-json")).toBeUndefined();
    expect(parseAppServerMessageLine('"not-an-object"')).toBeUndefined();
  });

  it.each([
    undefined,
    { signal: new AbortController().signal, assertActive: vi.fn() },
  ])(
    "refuses missing or forged owners before factories, listeners, timers, or default spawn",
    (owner) => {
      const transport = new ControlledTransport();
      const factory = vi.fn(() => transport);
      const timer = vi.spyOn(globalThis, "setTimeout");
      expect(() => new AppServerClient(owner as never, factory)).toThrow(
        /original|SessionStore|owner/u,
      );
      expect(() => new AppServerClient(owner as never)).toThrow(
        /original|SessionStore|owner/u,
      );
      expect(factory).not.toHaveBeenCalled();
      expect(transport.onMessage).not.toHaveBeenCalled();
      expect(transport.onError).not.toHaveBeenCalled();
      expect(timer).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("refuses closed admission before client construction", async () => {
    const { store, domain } = await fixture();
    const factory = vi.fn(() => new ControlledTransport());
    domain.close();
    await expect(
      store.withAppServerContext(
        undefined,
        async (owner) => new AppServerClient(owner, factory),
      ),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(factory).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses an expired owner's factory before listener effects", async () => {
    const { store } = await fixture();
    const owner = await store.withAppServerContext(
      undefined,
      async (owner) => owner,
    );
    const transport = new ControlledTransport();
    const factory = vi.fn(() => transport);
    expect(() => new AppServerClient(owner, factory)).toThrow(
      /original active|admission has ended/u,
    );
    expect(factory).not.toHaveBeenCalled();
    expect(transport.onMessage).not.toHaveBeenCalled();
  });

  it("refuses another SessionStore's live owner", async () => {
    const original = await fixture(),
      foreign = await fixture();
    const entered = deferred<AppServerContext>(),
      release = deferred();
    const active = original.store.withAppServerContext(
      undefined,
      async (owner) => {
        entered.resolve(owner);
        await release.promise;
      },
    );
    const owner = await entered.promise;
    const factory = vi.fn(() => new ControlledTransport());
    try {
      await foreign.store.withAppServerContext(undefined, async () => {
        expect(() => new AppServerClient(owner, factory)).toThrow(
          /original active|admission has ended/u,
        );
      });
      expect(factory).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await active;
    }
  });

  it("initializes and reads thread context within its original owner", async () => {
    const { store } = await fixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new ControlledTransport(true),
        client = new AppServerClient(owner, () => transport);
      expect(await client.readVoiceContext("/tmp/project")).toEqual({
        threads: { data: [{ id: "thread-1" }] },
      });
      expect(transport.sent.map((message) => message.method)).toEqual([
        "initialize",
        "initialized",
        "thread/list",
      ]);
      await client.dispose();
    });
  });

  it("refuses a second client before its transport factory has effects", async () => {
    const { store } = await fixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const original = new AppServerClient(
        owner,
        () => new ControlledTransport(),
      );
      const factory = vi.fn(() => new ControlledTransport());
      expect(() => new AppServerClient(owner, factory)).toThrow(
        /one original client/u,
      );
      expect(factory).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      await original.dispose();
    });
  });

  it("serializes concurrent initialization within the same owner", async () => {
    const { store } = await fixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new ControlledTransport(),
        client = new AppServerClient(owner, () => transport);
      const first = client.readVoiceContext("/tmp/project-a"),
        second = client.readVoiceContext("/tmp/project-b");
      expect(transport.sent.map((message) => message.method)).toEqual([
        "initialize",
      ]);
      transport.respondTo(0, {});
      await flushAsyncWork();
      expect(transport.sent.map((message) => message.method)).toEqual([
        "initialize",
        "initialized",
        "thread/list",
        "thread/list",
      ]);
      expect(transport.sent[2]).toMatchObject({
        params: { cwd: ["/tmp/project-a"] },
      });
      expect(transport.sent[3]).toMatchObject({
        params: { cwd: ["/tmp/project-b"] },
      });
      transport.respondTo(2, { data: [{ id: "thread-a" }] });
      transport.respondTo(3, { data: [{ id: "thread-b" }] });
      await expect(first).resolves.toEqual({
        threads: { data: [{ id: "thread-a" }] },
      });
      await expect(second).resolves.toEqual({
        threads: { data: [{ id: "thread-b" }] },
      });
      await client.dispose();
    });
  });

  it("refuses cached initialize and requests after the original child ends without allocating IDs, timers, or writes", async () => {
    const { store } = await fixture();
    const transport = new ControlledTransport(true);
    const client = await store.withAppServerContext(
      undefined,
      async (owner) => {
        const client = new AppServerClient(owner, () => transport);
        await client.initialize();
        return client;
      },
    );
    const timer = vi.spyOn(globalThis, "setTimeout"),
      nextId = Reflect.get(client, "nextId");
    await store.withAppServerContext(undefined, async () => {
      await expect(client.initialize()).rejects.toThrow(
        /original active|admission has ended/u,
      );
      await expect(client.request("thread/list")).rejects.toThrow(
        /original active|admission has ended/u,
      );
    });
    expect(Reflect.get(client, "nextId")).toBe(nextId);
    expect(Reflect.get(client, "pending").size).toBe(0);
    expect(transport.sent.map((message) => message.method)).toEqual([
      "initialize",
      "initialized",
    ]);
    expect(timer).not.toHaveBeenCalled();
    await client.dispose();
  });

  it("refuses the initialized notification when the original caller aborts after its initialize response", async () => {
    const { store } = await fixture();
    const transport = new ControlledTransport(),
      abort = new AbortController(),
      reason = new Error("Stop before initialized notification.");
    await store.withAppServerContext(abort.signal, async (owner) => {
      const client = new AppServerClient(owner, () => transport);
      const initialize = client.initialize();
      transport.respondTo(0, {});
      abort.abort(reason);
      await expect(initialize).rejects.toBe(reason);
      expect(transport.sent.map((message) => message.method)).toEqual([
        "initialize",
      ]);
      await client.dispose();
    });
  });

  it("preserves the original abort reason for pending and future RPCs", async () => {
    const { store } = await fixture();
    const abort = new AbortController(),
      reason = { original: "cancel app-server context" };
    await store.withAppServerContext(abort.signal, async (owner) => {
      const transport = new ControlledTransport(),
        client = new AppServerClient(owner, () => transport);
      const request = client.request("thread/list");
      abort.abort(reason);
      await expect(request).rejects.toBe(reason);
      await expect(client.request("thread/list")).rejects.toBe(reason);
      await expect(client.initialize()).rejects.toBe(reason);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(Reflect.get(client, "pending").size).toBe(0);
      await client.dispose();
    });
  });

  it("rejects pending and future requests when the client closes", async () => {
    const { store } = await fixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new ControlledTransport(),
        client = new AppServerClient(owner, () => transport);
      const request = client.request("thread/list");
      client.close();
      await expect(request).rejects.toThrow("codex app-server client closed.");
      await expect(client.request("thread/list")).rejects.toThrow(
        "codex app-server client closed.",
      );
      expect(transport.close).toHaveBeenCalledOnce();
      await client.dispose();
    });
  });

  it("rejects pending requests when send or the original transport fails", async () => {
    const { store } = await fixture();
    for (const failure of ["send", "transport"]) {
      await store.withAppServerContext(undefined, async (owner) => {
        const transport = new ControlledTransport(),
          error = new Error(`${failure} failed`);
        if (failure === "send")
          transport.send.mockImplementation(() => {
            throw error;
          });
        const client = new AppServerClient(owner, () => transport),
          request = client.request("thread/list");
        if (failure === "transport") transport.fail(error);
        await expect(request).rejects.toBe(error);
        expect(transport.close).toHaveBeenCalledOnce();
        await client.dispose();
      });
    }
  });

  it("awaits the original transport cleanup after admission closes", async () => {
    const { store, domain } = await fixture();
    const cleanup = deferred(),
      transport = new ControlledTransport();
    transport.dispose = vi.fn(() => cleanup.promise);
    const entered = deferred<AppServerClient>(),
      returned = deferred();
    const child = store.withAppServerContext(undefined, async (owner) => {
      entered.resolve(new AppServerClient(owner, () => transport));
      await returned.promise;
    });
    const client = await entered.promise;
    domain.close();
    returned.resolve();
    let settled = false;
    const disposal = client.dispose().then(() => {
      settled = true;
    });
    await flushAsyncWork();
    expect(settled).toBe(false);
    expect(transport.close).toHaveBeenCalledOnce();
    cleanup.resolve();
    await disposal;
    await child;
    expect(transport.dispose).toHaveBeenCalledOnce();
  });

  it("rejects unawaited RPCs and clears their timers before its original child returns", async () => {
    const { store } = await fixture();
    let request!: Promise<unknown>;
    const client = await store.withAppServerContext(
      undefined,
      async (owner) => {
        const client = new AppServerClient(
          owner,
          () => new ControlledTransport(),
        );
        request = client.request("thread/list");
        void request.catch(() => {});
        return client;
      },
    );
    try {
      expect(Reflect.get(client, "pending").size).toBe(0);
      await expect(request).rejects.toThrow("codex app-server client closed.");
    } finally {
      client.close();
      await request.catch(() => {});
      await client.dispose();
    }
  });

  it("checks original client identity after expiry without admitting new work", async () => {
    const { store } = await fixture(),
      foreign = await fixture();
    const original = await store.withAppServerContext(
      undefined,
      async (owner) => ({
        owner,
        client: new AppServerClient(owner, () => new ControlledTransport()),
      }),
    );
    const other = await foreign.store.withAppServerContext(
      undefined,
      async (owner) => owner,
    );
    expect(() => original.client.assertOwnedBy(original.owner)).not.toThrow();
    expect(() => original.client.assertOwnedBy(other)).toThrow(
      /original SessionStore owner/u,
    );
    expect(() => original.client.assertOwnedBy({} as never)).toThrow(
      /original SessionStore owner/u,
    );
  });
});

describe("native protocol fixture ownership", () => {
  it("preserves a failed original factory and removes its fixture directory", async () => {
    const created = vi.spyOn(fs, "mkdtemp"),
      reason = new Error("Original fixture creation failed.");
    await expect(
      createAppServerTestClient(async () => {
        throw reason;
      }),
    ).rejects.toBe(reason);
    const root = await created.mock.results[0]!.value;
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("awaits fixture cleanup and preserves original transport cleanup failure", async () => {
    const created = vi.spyOn(fs, "mkdtemp"),
      reason = new Error("Original fixture cleanup failed.");
    const transport = new ControlledTransport();
    transport.dispose = vi.fn(async () => {
      throw reason;
    });
    const { client } = await createAppServerTestClient(async (owner) => ({
      client: new AppServerClient(owner, () => transport),
    }));
    await expect(client.dispose()).rejects.toBe(reason);
    const root = await created.mock.results[0]!.value;
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    expect(transport.dispose).toHaveBeenCalledOnce();
  });

  it("keeps parallel real clients inside distinct original SessionStore children", async () => {
    const create = () =>
      createAppServerTestClient(async (owner) => ({
        client: new AppServerClient(owner, () => new ControlledTransport(true)),
      }));
    const first = await create(),
      second = await create();
    expect(first.client).toBeInstanceOf(AppServerClient);
    try {
      await expect(first.client.readVoiceContext()).resolves.toMatchObject({
        threads: { data: [{ id: "thread-1" }] },
      });
      await expect(second.client.readVoiceContext()).resolves.toMatchObject({
        threads: { data: [{ id: "thread-1" }] },
      });
      await first.client.dispose();
      await expect(second.client.request("thread/list")).resolves.toEqual({
        data: [{ id: "thread-1" }],
      });
      await expect(first.client.request("thread/list")).rejects.toThrow(
        /original active|admission has ended/u,
      );
    } finally {
      await first.client.dispose();
      await second.client.dispose();
    }
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("StdioAppServerTransport", () => {
  it("creates the default stdio transport only within an admitted original child", async () => {
    const { store } = await fixture(),
      f = nativeFixture();
    vi.mocked(spawn).mockReturnValueOnce(f.native);
    await store.withAppServerContext(undefined, async (owner) => {
      const client = new AppServerClient(owner);
      const request = client.request("thread/list");
      expect(f.stdin.read()?.toString()).toContain('"method":"thread/list"');
      f.stdout.write('{"id":1,"result":{"data":[]}}\n');
      await expect(request).resolves.toEqual({ data: [] });
      const disposal = client.dispose();
      try {
        await flushAsyncWork();
        expect(f.native.kill).toHaveBeenCalledOnce();
      } finally {
        f.emitClose();
        await disposal;
      }
    });
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("refuses a second native transport before process listeners or spawn", async () => {
    const { store } = await fixture(),
      first = nativeFixture(),
      second = nativeFixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new StdioAppServerTransport(owner, {
        process: first.native,
        stop: first.stop,
      });
      const listen = vi.spyOn(second.native, "on");
      expect(
        () =>
          new StdioAppServerTransport(owner, {
            process: second.native,
            stop: second.stop,
          }),
      ).toThrow(/one original transport/u);
      expect(() => new StdioAppServerTransport(owner)).toThrow(
        /one original transport/u,
      );
      expect(listen).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      first.emitClose();
      await transport.dispose();
    });
  });

  it("refuses expired ownership before process setup or default spawn", async () => {
    const { store } = await fixture();
    const owner = await store.withAppServerContext(
        undefined,
        async (owner) => owner,
      ),
      f = nativeFixture();
    const listen = vi.spyOn(f.native, "on");
    expect(
      () =>
        new StdioAppServerTransport(owner, { process: f.native, stop: f.stop }),
    ).toThrow(/original active|admission has ended/u);
    expect(() => new StdioAppServerTransport(owner)).toThrow(
      /original active|admission has ended/u,
    );
    expect(listen).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("refuses retained stdio sends after its original child expires", async () => {
    const { store } = await fixture(),
      f = nativeFixture();
    f.stop.mockImplementation(() => {
      f.emitClose();
    });
    const transport = await store.withAppServerContext(
      undefined,
      async (owner) =>
        new StdioAppServerTransport(owner, { process: f.native, stop: f.stop }),
    );
    const write = vi.spyOn(f.stdin, "write");
    expect(() => transport.send({ method: "thread/list" })).toThrow(
      /original active|admission has ended/u,
    );
    expect(write).not.toHaveBeenCalled();
    transport.close();
    f.emitClose();
    await transport.dispose();
  });

  it("closes on an oversized line without launching a native process", async () => {
    const { store } = await fixture(),
      f = nativeFixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new StdioAppServerTransport(owner, {
        process: f.native,
        stop: f.stop,
      });
      const error = new Promise<Error>((resolve) => transport.onError(resolve));
      f.stdout.write("x".repeat(1_100_000));
      await expect(error).resolves.toMatchObject({
        message: expect.stringContaining("stdout line limit"),
      });
      expect(() =>
        transport.send({ method: "thread/list", params: {} }),
      ).toThrow("closed");
      expect(f.stop).toHaveBeenCalledOnce();
      f.emitClose();
      await transport.dispose();
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("awaits process close instead of treating kill or exit as cleanup", async () => {
    const { store } = await fixture(),
      f = nativeFixture();
    await store.withAppServerContext(undefined, async (owner) => {
      const transport = new StdioAppServerTransport(owner, {
        process: f.native,
        stop: f.stop,
      });
      const client = new AppServerClient(owner, () => transport);
      let settled = false;
      const disposal = client.dispose().then(() => {
        settled = true;
      });
      try {
        await flushAsyncWork();
        expect(f.stop).toHaveBeenCalledOnce();
        f.emitExit();
        await flushAsyncWork();
        expect(settled).toBe(false);
      } finally {
        f.emitClose();
        await disposal;
      }
      expect(settled).toBe(true);
    });
  });

  it("awaits original process close when stop fails", async () => {
    const { store } = await fixture(),
      f = nativeFixture(),
      reason = new Error("Original stop failed.");
    f.stop.mockImplementation(() => {
      throw reason;
    });
    await expect(
      store.withAppServerContext(undefined, async (owner) => {
        const transport = new StdioAppServerTransport(owner, {
          process: f.native,
          stop: f.stop,
        });
        const client = new AppServerClient(owner, () => transport);
        const disposal = client.dispose();
        let settled = false;
        void disposal.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        try {
          await flushAsyncWork();
          expect(settled).toBe(false);
        } finally {
          f.emitClose();
          await expect(disposal).rejects.toBe(reason);
        }
      }),
    ).rejects.toBe(reason);
  });
});

it("retains original close and cleanup failures in the memoized owner finalizer", async () => {
  const { store, domain } = await fixture();
  const closeError = new Error("Original physical close failed.");
  const cleanupError = new Error("Original asynchronous cleanup failed.");
  const transport = new ControlledTransport(),
    cleanup = deferred(),
    returned = deferred(),
    ready = deferred<AppServerClient>();
  transport.close.mockImplementation(() => {
    throw closeError;
  });
  transport.dispose = vi.fn(async () => {
    await cleanup.promise;
    throw cleanupError;
  });
  const child = store.withAppServerContext(undefined, async (owner) => {
    ready.resolve(new AppServerClient(owner, () => transport));
    await returned.promise;
  });
  const childOutcome = child.catch((error) => error);
  const client = await ready.promise;
  domain.close();
  const disposal = client.dispose(),
    outcome = disposal.catch((error) => error);
  try {
    expect(client.dispose()).toBe(disposal);
    await vi.waitFor(() => expect(transport.dispose).toHaveBeenCalledOnce());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(domain.snapshot().pending).toBeGreaterThan(0);
    cleanup.resolve();
    const error = await outcome;
    expect(error).toBeInstanceOf(PluginSessionLaunchCleanupError);
    expect(error.launchError).toBe(closeError);
    expect(error.cleanupError).toBe(cleanupError);
    expect(error.cleanupErrors).toEqual([cleanupError]);
    expect(error.cause.errors).toEqual([closeError, cleanupError]);
    expect(client.dispose()).toBe(disposal);
    await expect(client.dispose()).rejects.toBe(error);
    returned.resolve();
    expect(await childOutcome).toBe(error);
    expect(transport.close).toHaveBeenCalledOnce();
    expect(transport.dispose).toHaveBeenCalledOnce();
  } finally {
    cleanup.resolve();
    returned.resolve();
    await outcome;
    await childOutcome;
  }
});
