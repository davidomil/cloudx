import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { buildWebGeneration } from "./WebGeneration.js";
import { runtimeIdentity, type RuntimeSelection } from "./LifecycleRuntime.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const lifecycle = { generation: "owner-1", manifestDigest: "a".repeat(64) };
const web = { generation: "web-1", manifestDigest: "b".repeat(64) };
const replacement = { generation: "web-2", manifestDigest: "c".repeat(64) };

describe("passive web generations", () => {
  it.each([
    "/assets/missing.js",
    "/assets/missing.css",
    "/assets/missing.woff2",
    "/manifest.webmanifest",
    "/favicon.svg",
    "/missing-public-file",
    "/assets/missing.js?generation=old",
    "/missing-public-file?download=1",
    "/unknown/panel",
    "/api",
    "/ws",
  ])(
    "does not replace missing resource %s with the document HTML",
    async (target) => {
      const fixture = await gatewayFixture();
      const candidate = await fixture.gateway(replacement);
      const response = await fetch(candidate + target, {
        headers: { accept: "text/html" },
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(await response.json()).toEqual({ error: "Not found" });
      expect(fixture.publicRequests).toHaveLength(0);
    },
  );

  it.each(["GET", "HEAD", "POST"])(
    "returns 404 for %s of a missing asset",
    async (method) => {
      const fixture = await gatewayFixture();
      const candidate = await fixture.gateway(replacement);
      const response = await fetch(candidate + "/assets/missing.js", {
        method,
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain(
        "application/json",
      );
      expect(await response.text()).toBe(
        method === "HEAD" ? "" : JSON.stringify({ error: "Not found" }),
      );
      expect(fixture.publicRequests).toHaveLength(0);
    },
  );

  it("serves document entries and real asset bytes without lifecycle forwarding", async () => {
    const fixture = await gatewayFixture();
    await fs.mkdir(path.join(fixture.webDistDir, "assets"));
    const assets = [
      {
        path: "assets/panel.js",
        body: "export const panel = 1;",
        mime: "javascript",
      },
      {
        path: "assets/panel.css",
        body: "body { color: red; }",
        mime: "text/css",
      },
      {
        path: "manifest.webmanifest",
        body: '{"name":"CloudX"}',
        mime: "application/manifest+json",
      },
    ];
    for (const asset of assets)
      await fs.writeFile(path.join(fixture.webDistDir, asset.path), asset.body);
    const candidate = await fixture.gateway(replacement);
    for (const target of ["/", "/index.html", "/?panel=settings"]) {
      const response = await fetch(candidate + target);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toBe("<h1>candidate</h1>");
      const head = await fetch(candidate + target, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe(
        response.headers.get("content-type"),
      );
      expect(await head.text()).toBe("");
    }
    for (const asset of assets) {
      for (const suffix of ["", "?generation=candidate"]) {
        const target = candidate + "/" + asset.path + suffix;
        const response = await fetch(target);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain(asset.mime);
        expect(await response.text()).toBe(asset.body);
        const head = await fetch(target, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("content-type")).toBe(
          response.headers.get("content-type"),
        );
        expect(await head.text()).toBe("");
      }
    }
    expect(fixture.publicRequests).toHaveLength(0);
    expect(fixture.identityRequests()).toBe(0);
  });

  it("serves candidate identity and assets without forwarding public API or WebSocket traffic", async () => {
    const fixture = await gatewayFixture();
    const candidate = await fixture.gateway(replacement);
    expect(await (await fetch(candidate + "/")).text()).toBe(
      "<h1>candidate</h1>",
    );
    const identity = await (await fetch(candidate + "/api/runtime")).json();
    expect(identity).toMatchObject({
      component: "web",
      ...replacement,
      pid: process.pid,
    });
    expect(Object.keys(identity).sort()).toEqual(
      [
        "protocolVersion",
        "terminalOutputProtocol",
        "component",
        "generation",
        "manifestDigest",
        "pid",
        "instanceId",
        "processStarted",
        "pidNamespace",
        "bootId",
      ].sort(),
    );
    expect((await fetch(candidate + "/api/ready")).status).toBe(200);
    expect(
      (
        await fetch(candidate + "/api/write", {
          method: "POST",
          body: "no side effects",
        })
      ).status,
    ).toBe(503);
    expect(
      (await fetch(candidate + "/internal/lifecycle/fence", { method: "POST" }))
        .status,
    ).toBe(404);
    await expect(connect(candidate, "/ws/terminal/shell")).rejects.toThrow(
      "503",
    );
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it("preserves trusted Host and Origin, streams opaque bodies and rejects a stale generation", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    const content = "streamed opaque bytes\0".repeat(150_000);
    const response = await fetch(selected + "/api/write?exact=1", {
      method: "POST",
      headers: {
        origin: "https://trusted.example",
        "content-type": "application/octet-stream",
        "x-cloudx-web-generation": "forged",
      },
      body: content,
    });
    expect(response.status).toBe(201);
    expect(await response.text()).toBe(content);
    expect(fixture.publicRequests).toMatchObject([
      {
        url: "/api/write?exact=1",
        host: new URL(selected).host,
        origin: "https://trusted.example",
        generation: web.generation,
      },
    ]);
    fixture.select({ lifecycle, web: replacement });
    expect(
      (await fetch(selected + "/api/write", { method: "POST", body: "stale" }))
        .status,
    ).toBe(503);
    expect(fixture.publicRequests).toHaveLength(1);
  });

  it("keeps an existing socket attached during selection and admits new sockets only through the replacement", async () => {
    const fixture = await gatewayFixture();
    const original = await fixture.gateway(web);
    const candidate = await fixture.gateway(replacement);
    const existing = await connect(original, "/ws/terminal/shell");
    cleanup.push(async () => {
      existing.terminate();
    });
    existing.send("before");
    expect((await once(existing, "message"))[0].toString()).toBe("before");
    fixture.select({ lifecycle, web: replacement });
    existing.send("after");
    expect((await once(existing, "message"))[0].toString()).toBe("after");
    await expect(connect(original, "/ws/terminal/shell")).rejects.toThrow(
      "503",
    );
    const attached = await connect(candidate, "/ws/terminal/shell");
    cleanup.push(async () => {
      attached.terminate();
    });
    attached.send("replacement");
    expect((await once(attached, "message"))[0].toString()).toBe("replacement");
  });

  it("fails before forwarding when the backend identity does not match the selected lifecycle", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    fixture.select({
      web,
      lifecycle: { generation: "other-owner", manifestDigest: "d".repeat(64) },
    });
    expect((await fetch(selected + "/api/ready")).status).toBe(503);
    expect(
      (await fetch(selected + "/api/write", { method: "POST", body: "unsafe" }))
        .status,
    ).toBe(503);
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it("rejects an untrusted browser origin before forwarding", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    expect(
      (
        await fetch(selected + "/api/write", {
          method: "POST",
          headers: { origin: "https://untrusted.example" },
          body: "unsafe",
        })
      ).status,
    ).toBe(403);
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it.each([undefined, null, 1, 3, "2"])(
    "refuses terminal traffic from a lifecycle with output protocol %s",
    async (protocol) => {
      const fixture = await gatewayFixture();
      const selected = await fixture.gateway(web);
      fixture.identify({ terminalOutputProtocol: protocol });
      expect((await fetch(selected + "/api/ready")).status).toBe(503);
      expect((await fetch(selected + "/api/tabs")).status).toBe(503);
      await expect(connect(selected, "/ws/terminal/shell")).rejects.toThrow("503");
      expect(fixture.publicRequests).toHaveLength(0);
    },
  );

  it("keeps encoded control paths private and rejects duplicate authority headers", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    for (const target of [
      "/api/%2e%2e/internal/lifecycle",
      "/internal%2flifecycle",
      "/api/%2e%2e%2finternal/lifecycle/fence",
      "/api/%252e%252e%252finternal/lifecycle/fence",
      "/api/..;/internal/lifecycle/fence",
      "/internal;lifecycle/fence",
    ]) {
      const status = await rawRequest(selected, target);
      expect(status).toBe(404);
    }
    expect(
      await rawRequest(selected, "/api/write", [
        "origin",
        "https://trusted.example",
        "origin",
        "https://trusted.example",
      ]),
    ).toBe(403);
    expect([400, 403]).toContain(
      await rawRequest(selected, "/api/write", ["Host", "forged.example"]),
    );
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it("rejects unsupported or draining lifecycle contracts without forwarding", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    for (const identity of [
      { protocolVersion: 2 },
      { component: "web" },
      { admission: "draining" },
      { pid: 0 },
    ]) {
      fixture.identify(identity);
      expect((await fetch(selected + "/api/ready")).status).toBe(503);
      expect(
        (
          await fetch(selected + "/api/write", {
            method: "POST",
            body: "unsafe",
          })
        ).status,
      ).toBe(503);
    }
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it("refuses a lifecycle socket whose permissions no longer establish private access", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    await fs.chmod(fixture.socketPath, 0o666);
    expect((await fetch(selected + "/api/ready")).status).toBe(503);
    expect(
      (await fetch(selected + "/api/write", { method: "POST", body: "unsafe" }))
        .status,
    ).toBe(503);
    expect(fixture.publicRequests).toHaveLength(0);
  });

  it("settles pending identity observations when the gateway closes", async () => {
    const fixture = await gatewayFixture();
    const selected = await fixture.gateway(web);
    fixture.stallIdentity();
    const pending = fetch(selected + "/api/write", {
      method: "POST",
      body: "never admitted",
    });
    await vi.waitFor(() => expect(fixture.identityRequests()).toBe(1));
    await fixture.closeGateway(selected);
    expect((await pending).status).toBe(503);
    expect(fixture.publicRequests).toHaveLength(0);
  });
});

async function gatewayFixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-web-generation-"),
  );
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "lifecycle.sock");
  let identity = {
    ...runtimeIdentity("lifecycle", lifecycle),
    admission: "active",
  };
  let stalled = false,
    identityRequests = 0;
  const gateways = new Map<string, () => Promise<void>>();
  const publicRequests: Array<{
    url?: string;
    host?: string;
    origin?: string;
    generation?: string;
  }> = [];
  const backend = http.createServer((request, reply) => {
    if (request.url === "/internal/lifecycle") {
      identityRequests++;
      if (stalled) return;
      reply.setHeader("content-type", "application/json");
      reply.end(JSON.stringify(identity));
      return;
    }
    publicRequests.push({
      url: request.url,
      host: request.headers.host,
      origin: request.headers.origin,
      generation: String(request.headers["x-cloudx-web-generation"]),
    });
    reply.writeHead(201, { "content-type": "application/octet-stream" });
    request.pipe(reply);
  });
  const sockets = new WebSocketServer({ server: backend });
  sockets.on("connection", (socket) =>
    socket.on("message", (data, binary) => socket.send(data, { binary })),
  );
  await new Promise<void>((resolve) => backend.listen(socketPath, resolve));
  await fs.chmod(socketPath, 0o600);
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  });
  const dist = path.join(root, "web");
  await fs.mkdir(dist);
  await fs.writeFile(path.join(dist, "index.html"), "<h1>candidate</h1>");
  let selection: RuntimeSelection = { lifecycle, web };
  return {
    publicRequests,
    socketPath,
    webDistDir: dist,
    identityRequests: () => identityRequests,
    stallIdentity() {
      stalled = true;
    },
    async closeGateway(origin: string) {
      await gateways.get(origin)!();
    },
    identify(patch: Record<string, unknown>) {
      identity = {
        ...runtimeIdentity("lifecycle", lifecycle),
        admission: "active",
        ...patch,
      };
    },
    select(value: RuntimeSelection) {
      selection = value;
    },
    async gateway(binding: typeof web) {
      const trustedOrigins = ["https://trusted.example"];
      const app = await buildWebGeneration({
        ...binding,
        lifecycleSocketPath: socketPath,
        webDistDir: dist,
        trustedOrigins,
        readSelection: () => selection,
      });
      cleanup.push(() => app.close());
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing gateway address.");
      const origin = `http://127.0.0.1:${address.port}`;
      gateways.set(origin, () => app.close());
      trustedOrigins.push(origin);
      return origin;
    },
  };
}

async function connect(base: string, suffix: string): Promise<WebSocket> {
  const socket = new WebSocket(base.replace(/^http/u, "ws") + suffix);
  await once(socket, "open");
  return socket;
}

function rawRequest(
  base: string,
  target: string,
  headers: string[] = [],
): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const request = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: target,
        headers: ["host", url.host, ...headers],
        agent: false,
      },
      (response) => {
        response.resume();
        resolve(response.statusCode!);
      },
    );
    request.on("error", reject);
    request.end();
  });
}
