import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import staticPlugin from "@fastify/static";
import type { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import { assertApplicationRequest } from "../../../../scripts/release/application-request.mjs";
import {
  assertRuntimeBinding,
  assertRuntimeSelection,
  runtimeIdentity,
  sameRuntime,
  type RuntimeBinding,
  type RuntimeIdentity,
  type SelectionReader,
} from "./LifecycleRuntime.js";

export interface WebGenerationOptions extends RuntimeBinding {
  lifecycleSocketPath: string;
  webDistDir: string;
  trustedOrigins: string[];
  readSelection: SelectionReader;
  https?: { key: Buffer; cert: Buffer };
  applicationJournal?: ReleaseJournal;
}

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const GENERATION_HEADER = "x-cloudx-web-generation";
const MANIFEST_HEADER = "x-cloudx-web-manifest";

/** This module imports no domain services and never owns or disposes the lifecycle backend. */
export async function buildWebGeneration(
  options: WebGenerationOptions,
): Promise<FastifyInstance> {
  const identity = runtimeIdentity("web", options);
  if (
    !path.isAbsolute(options.webDistDir) ||
    !path.isAbsolute(options.lifecycleSocketPath)
  )
    throw new Error(
      "Web artifacts and lifecycle socket require absolute paths.",
    );
  const app = Fastify({
    logger: false,
    requestTimeout: 0,
    ...(options.https ? { https: options.https } : {}),
  });
  Object.defineProperty(app, "releaseIdentity", { value: identity });
  const tunnels = new Set<Duplex>();
  const requests = new Set<http.ClientRequest>();
  let closing = false;

  const observeLifecycle = async (): Promise<RuntimeIdentity> => {
    const selection = await options.readSelection();
    assertRuntimeSelection(selection);
    const observed = await readLifecycleIdentity(options, requests);
    if (!sameRuntime(observed, selection.lifecycle))
      throw new Error(
        "Lifecycle runtime identity does not match the active selection.",
      );
    return observed;
  };
  const admit = async (): Promise<void> => {
    if (closing) throw new Error("Web generation is closing.");
    const selection = await options.readSelection();
    assertRuntimeSelection(selection);
    if (!sameRuntime(selection.web, identity))
      throw new Error("This web generation is passive or no longer selected.");
    await observeLifecycle();
    const current = await options.readSelection();
    assertRuntimeSelection(current);
    if (
      closing ||
      !sameRuntime(current.web, identity) ||
      !sameRuntime(current.lifecycle, selection.lifecycle)
    )
      throw new Error("Runtime selection changed during web admission.");
  };

  app.addHook("onRequest", async (request, reply) => {
    if (!trustedRequest(request.raw.rawHeaders, options.trustedOrigins))
      return reply.code(403).send({ error: "Forbidden" });
    const pathname = request.raw.url?.split("?", 1)[0] ?? "/";
    if (internalTarget(request.raw.url ?? "/"))
      return reply.code(404).send({ error: "Not found" });
    if (
      request.method === "GET" &&
      (pathname === "/api/runtime" || pathname === "/api/ready")
    )
      return;
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/ws/")) return;
    try {
      if (options.applicationJournal) assertApplicationRequest(options.applicationJournal, request.raw, identity);
      await admit();
    } catch {
      request.raw.resume();
      if (closing) reply.header("connection", "close");
      return reply.code(503).send({
        error: "This web generation cannot admit lifecycle requests.",
      });
    }
    reply.hijack();
    proxyHttp(request.raw, reply.raw, options, requests);
  });
  app.get("/api/runtime", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return identity;
  });
  app.get("/api/ready", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      return {
        status: "ready",
        runtime: identity,
        lifecycle: await observeLifecycle(),
      };
    } catch {
      return reply.code(503).send({ status: "not-ready", runtime: identity });
    }
  });
  await app.register(staticPlugin, { root: options.webDistDir, prefix: "/" });
  app.setNotFoundHandler((request, reply) => {
    if (
      request.raw.url?.startsWith("/api/") ||
      request.raw.url?.startsWith("/ws/")
    )
      return reply.code(404).send({ error: "Not found" });
    return reply.sendFile("index.html");
  });

  app.server.on("upgrade", (request, socket, head) => {
    tunnels.add(socket);
    socket.once("close", () => tunnels.delete(socket));
    socket.on("error", () => socket.destroy());
    if (!trustedRequest(request.rawHeaders, options.trustedOrigins)) {
      rejectUpgrade(socket, 403);
      return;
    }
    if (internalTarget(request.url ?? "/")) {
      rejectUpgrade(socket, 404);
      return;
    }
    if (!request.url?.startsWith("/ws/") && !request.url?.startsWith("/api/")) {
      rejectUpgrade(socket, 404);
      return;
    }
    socket.pause();
    if (options.applicationJournal) {
      try { assertApplicationRequest(options.applicationJournal, request, identity); }
      catch { rejectUpgrade(socket, 503); return; }
    }
    void admit().then(
      () => {
        if (socket.destroyed) return;
        proxyUpgrade(request, socket, head, options, tunnels, requests);
      },
      () => rejectUpgrade(socket, 503),
    );
  });
  app.addHook("preClose", async () => {
    closing = true;
    for (const socket of tunnels) socket.destroy();
    for (const request of requests) request.destroy();
  });
  return app;
}

async function validateLifecycleSocket(socketPath: string): Promise<void> {
  const parent = path.dirname(socketPath);
  const [directory, socket, canonical] = await Promise.all([
    fs.lstat(parent),
    fs.lstat(socketPath),
    fs.realpath(parent),
  ]);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid!() ||
    (directory.mode & 0o777) !== 0o700 ||
    canonical !== parent ||
    !socket.isSocket() ||
    socket.uid !== process.getuid!() ||
    (socket.mode & 0o777) !== 0o600
  )
    throw new Error(
      "Lifecycle socket must have a private owned directory and socket.",
    );
}

async function readLifecycleIdentity(
  options: WebGenerationOptions,
  requests: Set<http.ClientRequest>,
): Promise<RuntimeIdentity> {
  await validateLifecycleSocket(options.lifecycleSocketPath);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath: options.lifecycleSocketPath,
        path: "/internal/lifecycle",
        method: "GET",
        agent: false,
        headers: { host: new URL(options.trustedOrigins[0]!).host },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 64 * 1024)
            request.destroy(
              new Error("Lifecycle identity exceeds its control budget."),
            );
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const value = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as RuntimeIdentity & { admission: string };
            assertRuntimeBinding(value);
            if (
              response.statusCode !== 200 ||
              value.protocolVersion !== 1 ||
              value.component !== "lifecycle" ||
              value.admission !== "active" ||
              !Number.isSafeInteger(value.pid) ||
              value.pid <= 0 ||
              typeof value.instanceId !== "string" ||
              !value.instanceId ||
              !(
                value.processStarted === null ||
                typeof value.processStarted === "string"
              ) ||
              !(value.bootId === null || typeof value.bootId === "string")
            )
              throw new Error("Unsupported or inactive lifecycle runtime.");
            resolve(value);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    const deadline = setTimeout(
      () =>
        request.destroy(new Error("Lifecycle identity observation timed out.")),
      2000,
    );
    request.once("close", () => clearTimeout(deadline));
    trackRequest(request, requests);
    request.on("error", reject);
    request.end();
  });
}

function proxyHttp(
  request: IncomingMessage,
  reply: ServerResponse,
  options: WebGenerationOptions,
  requests: Set<http.ClientRequest>,
): void {
  const upstream = http.request(
    {
      socketPath: options.lifecycleSocketPath,
      path: request.url,
      method: request.method,
      agent: false,
      headers: forwardWebHeaders(request.rawHeaders, options),
    },
    (response) => {
      reply.writeHead(
        response.statusCode ?? 502,
        filteredHeaders(response.rawHeaders),
      );
      response.on("error", () => reply.destroy());
      response.pipe(reply);
    },
  );
  trackRequest(upstream, requests);
  upstream.on("error", () => {
    if (reply.destroyed) return;
    if (reply.headersSent) reply.destroy();
    else {
      reply.writeHead(502, { "content-type": "application/json" });
      reply.end('{"error":"Lifecycle connection failed."}');
    }
  });
  request.on("aborted", () => upstream.destroy());
  request.on("error", () => upstream.destroy());
  reply.on("close", () => {
    if (!reply.writableFinished) upstream.destroy();
  });
  request.pipe(upstream);
}

function proxyUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  options: WebGenerationOptions,
  tunnels: Set<Duplex>,
  requests: Set<http.ClientRequest>,
): void {
  const upstream = http.request({
    socketPath: options.lifecycleSocketPath,
    path: request.url,
    method: request.method,
    agent: false,
    headers: forwardWebHeaders(request.rawHeaders, options, true),
  });
  trackRequest(upstream, requests);
  upstream.on("error", () => {
    if (!socket.destroyed) rejectUpgrade(socket, 502);
  });
  upstream.on("response", (response) => {
    response.resume();
    rejectUpgrade(socket, response.statusCode ?? 502);
  });
  upstream.on("upgrade", (response, target, upstreamHead) => {
    if (socket.destroyed) {
      target.destroy();
      return;
    }
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n${headerText(response.rawHeaders)}\r\n`,
    );
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) target.write(head);
    for (const peer of [socket, target]) {
      tunnels.add(peer);
      peer.on("close", () => {
        tunnels.delete(peer);
        socket.destroy();
        target.destroy();
      });
      peer.on("error", () => {
        socket.destroy();
        target.destroy();
      });
    }
    socket.pipe(target).pipe(socket);
    socket.resume();
  });
  socket.on("close", () => upstream.destroy());
  upstream.end();
}

function trackRequest(
  request: http.ClientRequest,
  requests: Set<http.ClientRequest>,
): void {
  requests.add(request);
  request.on("close", () => requests.delete(request));
}

export function forwardWebHeaders(
  raw: string[],
  binding: RuntimeBinding,
  upgrade = false,
): string[] {
  const filtered = filteredHeaders(raw, upgrade);
  const headers: string[] = [];
  for (let index = 0; index < filtered.length; index += 2)
    if (
      ![GENERATION_HEADER, MANIFEST_HEADER].includes(
        filtered[index]!.toLowerCase(),
      )
    )
      headers.push(filtered[index]!, filtered[index + 1]!);
  return [
    ...headers,
    GENERATION_HEADER,
    binding.generation,
    MANIFEST_HEADER,
    binding.manifestDigest,
  ];
}

function filteredHeaders(raw: string[], upgrade = false): string[] {
  const omitted = new Set(HOP_HEADERS);
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() === "connection")
      for (const name of raw[index + 1]!.split(","))
        omitted.add(name.trim().toLowerCase());
  }
  if (upgrade) {
    omitted.delete("connection");
    omitted.delete("upgrade");
  }
  const result: string[] = [];
  for (let index = 0; index < raw.length; index += 2)
    if (!omitted.has(raw[index]!.toLowerCase()))
      result.push(raw[index]!, raw[index + 1]!);
  return result;
}

function trustedRequest(raw: string[], origins: string[]): boolean {
  const hosts: string[] = [],
    incomingOrigins: string[] = [];
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() === "host") hosts.push(raw[index + 1]!);
    if (raw[index]!.toLowerCase() === "origin")
      incomingOrigins.push(raw[index + 1]!);
  }
  const authorities = origins.flatMap((origin) => {
    const parsed = new URL(origin);
    return parsed.port
      ? [parsed.host]
      : [
          parsed.host,
          `${parsed.hostname}:${parsed.protocol === "https:" ? "443" : "80"}`,
        ];
  });
  return (
    hosts.length === 1 &&
    authorities.includes(hosts[0]!) &&
    incomingOrigins.length <= 1 &&
    (!incomingOrigins.length || origins.includes(incomingOrigins[0]!))
  );
}

function rejectUpgrade(socket: Duplex, status: number): void {
  socket.end(
    `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.resume();
}

function internalTarget(target: string): boolean {
  try {
    let pathname = new URL(target, "http://gateway").pathname;
    for (let decoding = 0; decoding < 2; decoding++) {
      pathname = decodeURIComponent(pathname).replaceAll("\\", "/");
      const normalized = new URL(
        pathname
          .split("/")
          .map((segment) => segment.split(";", 1)[0])
          .join("/"),
        "http://gateway",
      ).pathname;
      if (normalized === "/internal" || normalized.startsWith("/internal/"))
        return true;
    }
    return false;
  } catch {
    return true;
  }
}

function headerText(raw: string[]): string {
  const lines: string[] = [];
  for (let index = 0; index < raw.length; index += 2)
    lines.push(`${raw[index]}: ${raw[index + 1]}\r\n`);
  return lines.join("");
}
