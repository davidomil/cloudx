import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";
import { inspectClaudeNativeSettings } from "./ClaudeNativeSettings.js";

const claude = process.env.CLOUDX_NATIVE_CLAUDE;
const expectedVersion = process.env.CLOUDX_NATIVE_CLAUDE_VERSION ?? "2.1.331";

async function delayedPolicyProxy(root: string) {
  const key = path.join(root, "synthetic.key"), certificate = path.join(root, "synthetic.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", certificate,
    "-days", "1", "-subj", "/CN=api.anthropic.com", "-addext", "subjectAltName=DNS:api.anthropic.com"], { stdio: "ignore", timeout: 5_000 });
  const sockets = new Set<Socket>(), timers = new Set<NodeJS.Timeout>();
  const requests = { policy: 0, model: 0 };
  const tls = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(certificate) }, (request, response) => {
    const route = request.url?.split("?")[0];
    const refuseSyntheticKey = () => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"type":"error","error":{"type":"authentication_error","message":"synthetic fixture"}}');
    };
    if (route === "/api/claude_code/policy_limits") {
      requests.policy++;
      const timer = setTimeout(() => { timers.delete(timer); refuseSyntheticKey(); }, 5_500);
      timers.add(timer);
    } else {
      if (route?.startsWith("/v1/messages")) requests.model++;
      refuseSyntheticKey();
    }
  });
  const proxy = http.createServer((_request, response) => { response.writeHead(401); response.end(); });
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
  };
  tls.on("tlsClientError", () => undefined);
  tls.on("connection", track);
  proxy.on("connection", track);
  proxy.on("connect", (_request, socket, head) => {
    // Every destination terminates in this fixture. No connection reaches an external service.
    const upstream = net.connect((tls.address() as { port: number }).port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    track(upstream);
  });
  await new Promise<void>(resolve => tls.listen(0, "127.0.0.1", resolve));
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  return {
    certificate, requests, url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}`,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      await Promise.all([proxy, tls].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    }
  };
}

it.skipIf(!claude)("waits for native settings while default-endpoint policy is pending without executing hooks or a model request", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-native-pending-policy-"));
  let proxy: Awaited<ReturnType<typeof delayedPolicyProxy>> | undefined;
  try {
    proxy = await delayedPolicyProxy(root);
    const marker = path.join(root, "hook-ran"), settingsPath = path.join(root, "launch.json"), config = path.join(root, "config");
    await fs.mkdir(config);
    await fs.writeFile(settingsPath, JSON.stringify({ disableAllHooks: true,
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch ${marker}` }] }] } }));
    const observed = await inspectClaudeNativeSettings({ command: claude!, cwd: root, settingsPath,
      diagnosticsDirectory: process.env.CLOUDX_CLAUDE_SETTINGS_DIAGNOSTICS_DIR,
      env: { PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "fake-no-model",
        HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, NODE_EXTRA_CA_CERTS: proxy.certificate,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }
    });
    expect(observed.version).toBe(expectedVersion);
    expect(observed.effective.disableAllHooks).toBe(true);
    expect(observed.sources.map(source => source.source)).toContain("flagSettings");
    expect(observed.hooks.policy).toMatchObject({ allDisabled: true });
    await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(proxy.requests.policy).toBeGreaterThan(0);
    expect(proxy.requests.model).toBe(0);
  } finally {
    await proxy?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 40_000);
