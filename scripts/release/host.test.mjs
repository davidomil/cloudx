import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { withStartupChild } from "./fixtures/host-startup-process.mjs";
import { ReleaseJournal } from "./journal.mjs";

const unusedTraces = {
  prepare: [],
  promote: [],
  observe: [],
  reconcile: [],
  collect: [],
  resolve: [],
};

async function controlClientRequest(socketPath, method, url, headers, body) {
  let client;
  const response = new Promise((resolve, reject) => {
    client = http.request(
      { socketPath, method, path: url, headers, agent: false },
      (reply) => {
        const chunks = [];
        reply.on("data", (chunk) => chunks.push(chunk));
        reply.once("error", reject);
        reply.once("end", () => {
          try {
            resolve({
              statusCode: reply.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    client.once("error", reject);
  });
  const closed = once(client, "close");
  client.setTimeout(10_000, () =>
    client.destroy(new Error("Control client timed out.")),
  );
  client.end(body === undefined ? undefined : JSON.stringify(body));
  const [result] = await Promise.all([response, closed]);
  return result;
}

it("admits a durable preparation independently of the requesting client and keeps one operation owner", async () => {
  await withStartupChild(
    "protocol",
    async ({ root, socketPath, request, command }) => {
      const preparation = {
        operationId: "update-1",
        selection: { digest: "sha256:" + "a".repeat(64) },
        expectedGeneration: 0,
      };
      expect(
        await controlClientRequest(
          socketPath,
          "POST",
          "/v1/prepare",
          {},
          preparation,
        ),
      ).toEqual({
        statusCode: 202,
        body: { operationId: "update-1", stage: "preparing" },
      });
      const journal = new ReleaseJournal(root);
      expect(
        journal.readExisting((state) => state.operations["update-1"].stage),
      ).toBe("preparing");
      expect(
        (await request("GET", "/v1/status")).body.operations,
      ).toMatchObject([{ id: "update-1", stage: "preparing" }]);
      expect(await request("POST", "/v1/prepare", preparation)).toEqual({
        statusCode: 202,
        body: { operationId: "update-1", stage: "preparing" },
      });
      expect(
        (
          await request("POST", "/v1/prepare", {
            ...preparation,
            expectedGeneration: 1,
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (
          await request("POST", "/v1/prepare", {
            operationId: "other",
            selection: { channel: "stable" },
            expectedGeneration: 0,
          })
        ).statusCode,
      ).toBe(409);
      const finished = await command("finish");
      expect(finished.traces.prepare).toHaveLength(1);
      expect(
        journal.readExisting((state) => state.operations["update-1"].stage),
      ).toBe("ready");
      expect(
        (await request("GET", "/v1/status")).body.operations[0].stage,
      ).toBe("ready");
      expect(
        await request("POST", "/v1/prepare", {
          ...preparation,
          operationId: "stop-finishes-mocked-work",
        }),
      ).toMatchObject({ statusCode: 202, body: { stage: "preparing" } });
    },
  );
});

it("uses a private control socket and rejects a second host without replacing the endpoint", async () => {
  await withStartupChild(
    "protocol",
    async ({ root, socketPath, request, command }) => {
      const endpoint = await fs.lstat(socketPath);
      expect(endpoint.isSocket()).toBe(true);
      expect(endpoint.mode & 0o777).toBe(0o600);
      const receipt = await fs.readFile(path.join(root, "host-endpoint.json"));
      const journal = new ReleaseJournal(root);
      const revision = journal.readExisting((state) => state.revision);
      await command("second-host");
      const after = await fs.lstat(socketPath);
      expect({ device: after.dev, inode: after.ino }).toEqual({
        device: endpoint.dev,
        inode: endpoint.ino,
      });
      expect(await fs.readFile(path.join(root, "host-endpoint.json"))).toEqual(
        receipt,
      );
      expect(journal.readExisting((state) => state.revision)).toBe(revision);
      expect((await request("GET", "/v1/status")).statusCode).toBe(200);
      expect((await command("trace")).traces).toEqual(unusedTraces);
    },
  );
});

it.each([
  [
    "/v1/prepare",
    {
      operationId: "bad/id",
      selection: { channel: "stable" },
      expectedGeneration: 0,
    },
    "Invalid operation identity.",
  ],
  [
    "/v1/prepare",
    {
      operationId: "id",
      selection: { channel: "stable" },
      expectedGeneration: -1,
    },
    "Invalid expected generation.",
  ],
  [
    "/v1/promote",
    { operationId: "id", expectedGeneration: 0, command: "/bin/sh" },
    "Invalid installation request.",
  ],
  [
    "/v1/observe",
    { operationId: "id", extra: true },
    "Invalid installation request.",
  ],
  ["/v1/collect", { deleteHistory: true }, "Invalid installation request."],
])(
  "rejects invalid control input before invoking an owner: %s",
  async (url, body, error) => {
    await withStartupChild("protocol", async ({ request, command }) => {
      expect(await request("POST", url, body)).toEqual({
        statusCode: 400,
        body: { error },
      });
      expect((await command("trace")).traces).toEqual(unusedTraces);
    });
  },
);

it("rejects unknown routes and host commands", async () => {
  await withStartupChild(
    "protocol",
    async ({ socketPath, request, command }) => {
      for (const [method, url, body] of [
        ["POST", "/v1/exec", { command: "/bin/sh" }],
        ["GET", "/v1/collect"],
      ])
        expect(await request(method, url, body)).toEqual({
          statusCode: 404,
          body: { error: "Unknown installation operation." },
        });
      for (const headers of [
        { origin: "https://untrusted.invalid" },
        { authorization: "Bearer untrusted" },
      ])
        expect(
          await controlClientRequest(
            socketPath,
            "POST",
            "/v1/observe",
            headers,
            { operationId: "id" },
          ),
        ).toEqual({
          statusCode: 403,
          body: { error: "Use the private installation client." },
        });
      expect((await command("trace")).traces).toEqual(unusedTraces);
      expect(
        await request("POST", "/v1/observe", { operationId: "id" }),
      ).toEqual({
        statusCode: 200,
        body: { operationId: "id" },
      });
      expect(
        await request("POST", "/v1/reconcile", { operationId: "id" }),
      ).toEqual({
        statusCode: 200,
        body: { operationId: "id" },
      });
      expect(await request("POST", "/v1/collect", {})).toEqual({
        statusCode: 200,
        body: [],
      });
      expect((await command("trace")).traces).toEqual({
        ...unusedTraces,
        observe: [{ operationId: "id" }],
        reconcile: [{ operationId: "id" }],
        collect: [{}],
      });
    },
  );
});

it("resolves a channel once and retries the same operation after the channel changes", async () => {
  await withStartupChild("protocol", async ({ root, request, command }) => {
    const preparation = {
      operationId: "channel-once",
      selection: { channel: "stable" },
      expectedGeneration: 0,
    };
    expect((await request("POST", "/v1/prepare", preparation)).statusCode).toBe(
      202,
    );
    await command("finish");
    const journal = new ReleaseJournal(root);
    expect(
      journal.readExisting((state) => state.operations["channel-once"].stage),
    ).toBe("ready");
    await command("move-channel");
    expect(await request("POST", "/v1/prepare", preparation)).toEqual({
      statusCode: 202,
      body: { operationId: "channel-once", stage: "ready" },
    });
    expect((await command("trace")).traces.resolve).toEqual([
      { channel: "stable" },
    ]);
    expect(
      (
        await request("POST", "/v1/prepare", {
          ...preparation,
          selection: { channel: "other" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      await request("POST", "/v1/prepare", {
        ...preparation,
        operationId: "after-channel-moved",
      }),
    ).toEqual({ statusCode: 400, body: { error: "Channel moved" } });
    const { traces } = await command("trace");
    expect(traces.resolve).toEqual([
      { channel: "stable" },
      { channel: "stable" },
    ]);
    expect(traces.prepare).toHaveLength(2);
  });
});
