import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ReleaseHost, requestReleaseHost } from "./host.mjs";
import { ReleaseJournal } from "./journal.mjs";

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-host-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const journal = new ReleaseJournal(path.join(root, "store"));
  const catalog = {
    resolve: vi.fn(async (selection) => ({
      manifest: { release: selection.digest ?? "stable", components: [] },
      approvedDigest: selection.digest ?? `sha256:${"a".repeat(64)}`,
    })),
  };
  let finish;
  const owner = {
    prepare: vi.fn(
      async ({
        operationId,
        onAdmitted,
        requestSelection,
        expectedGeneration,
        manifest,
        approvedDigest,
      }) => {
        const existing = (await journal.read()).operations[operationId];
        if (existing) {
          onAdmitted();
          return existing;
        }
        await journal.withTransaction((state) => {
          state.operations[operationId] = {
            id: operationId,
            stage: "preparing",
            manifestDigest: approvedDigest,
            manifest,
            requestSelection,
            expectedGeneration,
          };
        });
        onAdmitted();
        await new Promise((resolve) => {
          finish = resolve;
        });
        await journal.withTransaction((state) => {
          state.operations[operationId].stage = "ready";
        });
      },
    ),
    promote: vi.fn(async (input) => input),
    observe: vi.fn(async (input) => input),
    reconcile: vi.fn(async (input) => input),
    collect: vi.fn(async () => []),
  };
  const host = new ReleaseHost({
    root: path.join(root, "store"),
    socketPath: path.join(root, "host.sock"),
    journal,
    owner,
    catalog,
  });
  await host.listen();
  cleanups.push(() => host.close());
  return {
    root,
    host,
    journal,
    owner,
    catalog,
    finish: () => finish(),
    request: (method, url, body) =>
      requestReleaseHost(path.join(root, "host.sock"), method, url, body),
  };
}
it("admits a durable preparation independently of the requesting client and keeps one operation owner", async () => {
  const f = await fixture();
  const response = await f.request("POST", "/v1/prepare", {
    operationId: "update-1",
    selection: { digest: "sha256:" + "a".repeat(64) },
    expectedGeneration: 0,
  });
  expect(response).toMatchObject({
    statusCode: 202,
    body: { operationId: "update-1", stage: "preparing" },
  });
  expect((await f.request("GET", "/v1/status")).body.operations).toMatchObject([
    { id: "update-1", stage: "preparing" },
  ]);
  expect(
    (
      await f.request("POST", "/v1/prepare", {
        operationId: "other",
        selection: { channel: "stable" },
        expectedGeneration: 0,
      })
    ).statusCode,
  ).toBe(409);
  f.finish();
  await vi.waitFor(async () =>
    expect(
      (await f.request("GET", "/v1/status")).body.operations[0].stage,
    ).toBe("ready"),
  );
  expect(f.owner.prepare).toHaveBeenCalledTimes(1);
});
it("uses a private control socket and rejects a second host without replacing the endpoint", async () => {
  const f = await fixture();
  expect((await fs.stat(path.join(f.root, "host.sock"))).mode & 0o777).toBe(
    0o600,
  );
  const second = new ReleaseHost({
    root: path.join(f.root, "store"),
    socketPath: path.join(f.root, "host.sock"),
    journal: f.journal,
    owner: f.owner,
    catalog: f.catalog,
  });
  await expect(second.listen()).rejects.toThrow(/owner|authority|busy/i);
  expect((await f.request("GET", "/v1/status")).statusCode).toBe(200);
});
it.each([
  [
    "/v1/prepare",
    {
      operationId: "bad/id",
      selection: { channel: "stable" },
      expectedGeneration: 0,
    },
  ],
  [
    "/v1/prepare",
    {
      operationId: "id",
      selection: { channel: "stable" },
      expectedGeneration: -1,
    },
  ],
  [
    "/v1/promote",
    { operationId: "id", expectedGeneration: 0, command: "/bin/sh" },
  ],
  ["/v1/observe", { operationId: "id", extra: true }],
  ["/v1/collect", { deleteHistory: true }],
])(
  "rejects invalid control input before invoking an owner: %s",
  async (url, body) => {
    const f = await fixture();
    expect((await f.request("POST", url, body)).statusCode).toBe(400);
    expect(f.owner.prepare).not.toHaveBeenCalled();
    expect(f.owner.promote).not.toHaveBeenCalled();
    expect(f.owner.collect).not.toHaveBeenCalled();
  },
);
it("rejects unknown routes and host commands", async () => {
  const f = await fixture();
  expect(
    (await f.request("POST", "/v1/exec", { command: "/bin/sh" })).statusCode,
  ).toBe(404);
  expect((await f.request("GET", "/v1/collect")).statusCode).toBe(404);
});
it("resolves a channel once and retries the same operation after the channel changes", async () => {
  const f = await fixture(),
    request = {
      operationId: "channel-once",
      selection: { channel: "stable" },
      expectedGeneration: 0,
    };
  await f.request("POST", "/v1/prepare", request);
  f.finish();
  await vi.waitFor(async () =>
    expect((await f.journal.read()).operations["channel-once"].stage).toBe(
      "ready",
    ),
  );
  f.catalog.resolve.mockRejectedValue(new Error("Channel moved"));
  expect((await f.request("POST", "/v1/prepare", request)).statusCode).toBe(
    202,
  );
  expect(f.catalog.resolve).toHaveBeenCalledTimes(1);
  expect(
    (
      await f.request("POST", "/v1/prepare", {
        ...request,
        selection: { channel: "other" },
      })
    ).statusCode,
  ).toBe(409);
});
