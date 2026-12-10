import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { afterEach, expect, it } from "vitest";
import { runReleaseClient } from "./cli.mjs";

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-cli-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const socket = path.join(root, "host.sock"),
    requests = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method: request.method,
      path: request.url,
      body: body ? JSON.parse(body) : undefined,
    });
    response.writeHead(request.url === "/v1/observe" ? 409 : 200, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify(
        request.url === "/v1/observe"
          ? { error: "Actual runtime observation failed." }
          : { protocolVersion: 1 },
      ),
    );
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  await fs.chmod(socket, 0o600);
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  return { socket, requests };
}
it("submits fixed installation actions to the same private endpoint", async () => {
  const f = await fixture(),
    out = [];
  const body = {
    operationId: "selected",
    selection: { channel: "stable" },
    expectedGeneration: 1,
  };
  expect(
    await runReleaseClient(
      [f.socket, "prepare", JSON.stringify(body)],
      (text) => out.push(text),
    ),
  ).toBe(0);
  await runReleaseClient([f.socket, "status"], (text) => out.push(text));
  expect(f.requests).toEqual([
    { method: "POST", path: "/v1/prepare", body },
    { method: "GET", path: "/v1/status", body: undefined },
  ]);
  expect(out.map((value) => JSON.parse(value))).toEqual([
    { protocolVersion: 1 },
    { protocolVersion: 1 },
  ]);
});
it("reports a host conflict without claiming successful activation", async () => {
  const f = await fixture(),
    out = [];
  expect(
    await runReleaseClient(
      [f.socket, "observe", '{"operationId":"selected"}'],
      (text) => out.push(text),
    ),
  ).toBe(1);
  expect(JSON.parse(out[0])).toEqual({
    error: "Actual runtime observation failed.",
  });
});

it("sends first initialization as an explicit action without serialized custody or selection", async () => {
  const context = await fixture();
  const request = { operationId: "first", expectedGeneration: 0 };
  expect(await runReleaseClient([context.socket, "initialize", JSON.stringify(request)], () => {})).toBe(0);
  expect(context.requests).toEqual([{ method: "POST", path: "/v1/initialize", body: request }]);
});
it.each([
  ["relative.sock", "status"],
  ["/tmp/host.sock", "exec", "{}"],
  ["/tmp/host.sock", "status", "{}"],
  ["/tmp/host.sock", "updates", "{}"],
  ["/tmp/host.sock", "update"],
  ["/tmp/host.sock", "prepare", "not-json"],
])(
  "rejects invalid CLI arguments before opening a socket: %j",
  async (...args) => {
    await expect(runReleaseClient(args, () => {})).rejects.toThrow(
      /Usage|JSON/,
    );
  },
);
