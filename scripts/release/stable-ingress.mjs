import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { assert, canonicalJson } from "./manifest.mjs";
import { applicationRequestHeader } from "./application-request.mjs";

const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const ingressBudgetKey = "original-ingress-allocations";
function ingressBudget(state) {
  const budget = state.handoffs[ingressBudgetKey] ?? {
    kind: "ingress-allocations",
    count: 0,
    revision: 0,
  };
  assert(
    budget.kind === "ingress-allocations" &&
      Number.isSafeInteger(budget.count) &&
      budget.count >= 0 &&
      budget.count <= 1024 &&
      Number.isSafeInteger(budget.revision) &&
      budget.revision >= 0 &&
      budget.revision < Number.MAX_SAFE_INTEGER,
    "Original ingress allocation budget is unavailable or invalid.",
  );
  return budget;
}

/** Public transport belongs to the original host, never to a replaceable domain owner. */
export class StableIngress {
  #selection;
  #accepted = new Map();
  #fault;
  #closing;
  #admissions = new Set();
  #checkpoints = new Set();
  constructor({ journal, hostInstanceId, host, port, trustedOrigins, tls }) {
    assert(
      ["127.0.0.1", "::1", "0.0.0.0"].includes(host) &&
        Number.isSafeInteger(port) &&
        port > 0 &&
        port <= 65535,
      "An explicit ingress bind address and port are required.",
    );
    assert(
      Array.isArray(trustedOrigins) &&
        trustedOrigins.length > 0 &&
        trustedOrigins.length <= 32 &&
        trustedOrigins.every((origin) => {
          const url = new URL(origin);
          return (
            ["http:", "https:"].includes(url.protocol) && url.origin === origin
          );
        }),
      "Use exact browser origins for stable ingress.",
    );
    assert(
      !tls || (Buffer.isBuffer(tls.key) && Buffer.isBuffer(tls.cert)),
      "Ingress TLS needs explicit key and certificate bytes.",
    );
    this.journal = journal;
    this.hostInstanceId = hostInstanceId;
    this.binding = {
      host,
      port,
      trustedOrigins: [...trustedOrigins],
      tls: Boolean(tls),
    };
    this.instanceId = randomUUID();
    const handler = (request, reply) => {
      void this.handle(request, reply);
    };
    this.server = tls
      ? https.createServer(tls, handler)
      : http.createServer(handler);
    this.server.on("upgrade", (request, socket, head) => {
      void this.upgrade(request, socket, head);
    });
    this.server.on("error", (error) => {
      this.#fault ??= { reason: error };
    });
  }
  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.binding.port, this.binding.host, resolve);
    });
    this.endpoint = structuredClone(this.server.address());
    return this;
  }
  #assertEndpoint() {
    assert(
      !this.#fault &&
        this.server.listening &&
        same(this.server.address(), this.endpoint),
      "Original public ingress endpoint is unavailable or changed.",
    );
  }
  async select(active, web) {
    this.#assertEndpoint();
    assert(
      web?.launchRef &&
        web.endpoint &&
        Number.isSafeInteger(web.generation) && web.generation > 0 &&
        typeof web.manifestDigest === "string" &&
        same(web.launchRef, active.runtimes?.web?.launchRef),
      "Ingress selection requires the original proven web launch.",
    );
    const selection = {
      hostInstanceId: this.hostInstanceId,
      instanceId: this.instanceId,
      endpoint: this.endpoint,
      generation: active.generation,
      manifestDigest: active.manifestDigest,
      operationId: active.operationId,
      web: structuredClone(web),
    };
    await this.journal.withTransaction((state) => {
      assert(
        same(state.active, active),
        "Selection changed before ingress routing.",
      );
      state.operations[active.operationId].ingressSelection = selection;
    });
    this.#assertEndpoint();
    this.#selection = selection;
    return structuredClone(selection);
  }
  async observe(active) {
    this.#assertEndpoint();
    const selection = this.#selection;
    assert(
      selection &&
        selection.generation === active.generation &&
        selection.manifestDigest === active.manifestDigest &&
        same(selection.web.launchRef, active.runtimes?.web?.launchRef),
      "The public ingress has no original matching selection.",
    );
    const state = await this.journal.read();
    assert(
      same(state.active, active) &&
        same(state.operations[active.operationId]?.ingressSelection, selection),
      "Ingress selection changed during observation.",
    );
    this.#assertEndpoint();
    assert(
      selection === this.#selection,
      "Original ingress invocation changed during observation.",
    );
    return structuredClone(selection);
  }
  #admit(request, kind) {
    assert(!this.#closing, "Original ingress admission is closed.");
    assert(this.#admissions.size < 1024, "Original ingress reservation budget is exhausted.");
    const work = this.#reserveRequest(request, kind);
    this.#admissions.add(work);
    void work.then(() => this.#admissions.delete(work), () => this.#admissions.delete(work));
    return work;
  }
  async #reserveRequest(request, kind) {
    assert(
      publicTarget(request.url) &&
        trustedRequest(request.rawHeaders, this.binding.trustedOrigins),
      "Public route or browser origin is forbidden.",
    );
    this.#assertEndpoint();
    const selection = this.#selection;
    assert(
      selection && this.#accepted.size < 1024,
      "Stable ingress is unavailable or at its admission limit.",
    );
    const id = randomUUID();
    const application = {
      requestId: id, nonce: randomUUID(), hostInstanceId: this.hostInstanceId,
      ingressInstanceId: this.instanceId, operationId: selection.operationId,
      generation: selection.generation, manifestDigest: selection.manifestDigest,
      webGeneration: selection.web.generation, webManifestDigest: selection.web.manifestDigest,
      launchRef: structuredClone(selection.web.launchRef),
      method: request.method, target: request.url, kind,
    };
    assert(typeof request.url === "string" && request.url.length <= 4096 &&
      typeof request.method === "string" && /^[A-Z]{1,20}$/.test(request.method),
    "A bounded original application method and target are required.");
    await this.journal.withTransaction((state) => {
      assert(
        state.active?.operationId === selection.operationId &&
          state.active.generation === selection.generation &&
          same(
            state.active.runtimes?.web?.launchRef,
            selection.web.launchRef,
          ) &&
          same(
            state.operations[selection.operationId]?.ingressSelection,
            selection,
          ),
        "Ingress selection changed before request admission.",
      );
      state.leases[`ingress:${id}`] = {
        id: `ingress:${id}`,
        kind: "ingress",
        components: [...state.active.components],
        consumer: {
          hostInstanceId: this.hostInstanceId,
          ingressInstanceId: this.instanceId,
          requestId: id,
          operationId: selection.operationId,
          kind,
          launchRef: selection.web.launchRef,
          application,
        },
      };
      const budget = ingressBudget(state);
      assert(
        budget.count < 1024,
        "Original ingress allocation budget is exhausted; uncertain requests remain protected.",
      );
      budget.count++;
      budget.revision++;
      state.handoffs[ingressBudgetKey] = budget;
    });
    this.#assertEndpoint();
    assert(
      !this.#closing && selection === this.#selection,
      "Ingress selection changed after dependency reservation; preserve it.",
    );
    const accepted = { id, selection, kind, application };
    this.#accepted.set(id, accepted);
    return accepted;
  }
  async #settleHttp(accepted) {
    await this.journal.withTransaction((state) => {
      const lease = state.leases[`ingress:${accepted.id}`];
      assert(
        this.#accepted.get(accepted.id) === accepted &&
          lease?.consumer.hostInstanceId === this.hostInstanceId &&
          lease.consumer.ingressInstanceId === this.instanceId &&
          lease.consumer.requestId === accepted.id,
        "Original ingress request settlement changed; retain dependencies.",
      );
      assert(same(lease.consumer.application, accepted.application),
        "Original application allocation changed during transport checkpoint.");
      if (accepted.application.target.startsWith("/api/") || accepted.application.target.startsWith("/ws/")) {
        lease.transport = "complete";
        return;
      }
      delete state.leases[`ingress:${accepted.id}`];
      const budget = ingressBudget(state);
      assert(
        budget.count > 0,
        "Original ingress allocation count cannot be settled twice.",
      );
      budget.count--;
      budget.revision++;
      state.handoffs[ingressBudgetKey] = budget;
    });
    if (!accepted.application.target.startsWith("/api/") && !accepted.application.target.startsWith("/ws/"))
      this.#accepted.delete(accepted.id);
  }
  async handle(request, reply) {
    let accepted;
    try {
      accepted = await this.#admit(request, "http");
      let uploadFinished = false,
        upstreamComplete = false,
        responseFinished = false,
        closed = false;
      const settle = () => {
        if (
          closed ||
          !request.complete ||
          request.aborted ||
          !uploadFinished ||
          !upstreamComplete ||
          !responseFinished
        )
          return;
        closed = true;
        const work = this.#settleHttp(accepted);
        this.#checkpoints.add(work);
        void work.then(() => this.#checkpoints.delete(work), error => {
          this.#fault ??= { reason: error };
          this.#checkpoints.delete(work);
        });
      };
      const upstream = http.request(
        {
          socketPath: accepted.selection.web.endpoint,
          path: request.url,
          method: request.method,
          agent: false,
          headers: [...publicHeaders(request.rawHeaders), applicationRequestHeader,
            Buffer.from(canonicalJson(accepted.application)).toString("base64url")],
        },
        (response) => {
          reply.writeHead(
            response.statusCode ?? 502,
            publicHeaders(response.rawHeaders),
          );
          response.once("end", () => {
            upstreamComplete = response.complete && !response.aborted;
            settle();
          });
          response.on("error", () => {
            closed = true;
            reply.destroy();
          });
          response.once("aborted", () => {
            closed = true;
            reply.destroy();
          });
          response.pipe(reply);
        },
      );
      upstream.once("finish", () => {
        uploadFinished = upstream.writableFinished;
        settle();
      });
      upstream.once("close", () => {
        if (!upstream.writableFinished) closed = true;
      });
      reply.once("finish", () => {
        responseFinished = true;
        settle();
      });
      upstream.on("error", () => {
        closed = true;
        if (!reply.headersSent) {
          reply.writeHead(502);
          reply.end();
        } else reply.destroy();
      });
      const abandon = () => {
        closed = true;
        upstream.destroy();
      };
      request.once("aborted", abandon);
      request.on("error", abandon);
      request.once("close", () => {
        if (!request.complete) abandon();
      });
      reply.on("error", abandon);
      reply.once("close", () => {
        if (!reply.writableFinished) abandon();
      });
      request.pipe(upstream);
    } catch {
      request.resume();
      if (!reply.headersSent) {
        reply.writeHead(publicTarget(request.url) ? 503 : 404, {
          "cache-control": "no-store",
        });
        reply.end();
      } else reply.destroy();
      // Any admitted but unfinished transport keeps its original lease. No request replay occurs.
    }
  }
  async upgrade(request, socket, head) {
    socket.pause();
    try {
      assert(
        request.method === "GET" &&
          (request.url?.startsWith("/ws/") ||
            request.url?.startsWith("/api/")) &&
          webSocketHandshake(request.rawHeaders),
        "Only fixed browser upgrade routes are allowed.",
      );
      const accepted = await this.#admit(request, "websocket");
      if (socket.destroyed) return;
      const upstream = http.request({
        socketPath: accepted.selection.web.endpoint,
        path: request.url,
        method: request.method,
        agent: false,
        headers: [...publicHeaders(request.rawHeaders, true), applicationRequestHeader,
          Buffer.from(canonicalJson(accepted.application)).toString("base64url")],
      });
      upstream.on("error", () => socket.destroy());
      upstream.on("response", (response) => {
        response.resume();
        socket.destroy();
      });
      upstream.on("upgrade", (response, target, targetHead) => {
        if (socket.destroyed) {
          target.destroy();
          return;
        }
        const raw = publicHeaders(response.rawHeaders, true);
        let headers = "";
        for (let index = 0; index < raw.length; index += 2)
          headers += `${raw[index]}: ${raw[index + 1]}\r\n`;
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`);
        if (targetHead.length) socket.write(targetHead);
        if (head.length) target.write(head);
        for (const peer of [socket, target]) {
          peer.on("error", () => {
            socket.destroy();
            target.destroy();
          });
          peer.once("close", () => {
            socket.destroy();
            target.destroy();
          });
        }
        socket.pipe(target).pipe(socket);
        socket.resume();
        // A raw socket close does not prove the original application/remote reconnect lifetime settled.
        // Its dependency lease stays protected until that original settlement producer exists.
      });
      socket.once("close", () => upstream.destroy());
      upstream.end();
    } catch {
      socket.end(
        "HTTP/1.1 503 Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      socket.resume();
    }
  }
  close() {
    if (this.#closing) return this.#closing;
    // Set closure synchronously before any admission or journal await can continue.
    let finish, fail;
    this.#closing = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    void (async () => {
      await new Promise((resolve, reject) => this.server.close(error => error == null ? resolve() : reject(error)));
      await Promise.allSettled([...this.#admissions]);
      while (this.#checkpoints.size) await Promise.allSettled([...this.#checkpoints]);
      if (this.#fault) throw this.#fault.reason;
      const retained = await this.journal.readExisting(state => ingressBudget(state).count);
      assert(retained === 0 && this.#accepted.size === 0,
        "Original application or WebSocket custody is unsettled; retain its dependencies and journal writer.");
    })().then(finish, fail);
    return this.#closing;
  }
}

export function publicTarget(target) {
  if (
    typeof target !== "string" ||
    !target.startsWith("/") ||
    target.startsWith("//")
  )
    return false;
  try {
    let value = target.split("?", 1)[0];
    for (let count = 0; count < 3; count++) {
      value = decodeURIComponent(value).replaceAll("\\", "/");
      if (value.startsWith("//")) return false;
      const pathname = new URL(
        value
          .split("/")
          .map((part) => part.split(";", 1)[0])
          .join("/"),
        "http://ingress",
      ).pathname;
      if (
        ["/internal", "/v1", "/_cloudx"].some(
          (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
        )
      )
        return false;
    }
    return !value.includes("%");
  } catch {
    return false;
  }
}
export function publicHeaders(raw, upgrade = false) {
  const omitted = new Set([
    ...hopHeaders,
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-cloudx-web-generation",
    "x-cloudx-web-manifest",
    applicationRequestHeader,
  ]);
  for (let index = 0; index < raw.length; index += 2)
    if (raw[index].toLowerCase() === "connection")
      for (const name of raw[index + 1].split(","))
        omitted.add(name.trim().toLowerCase());
  if (upgrade) {
    omitted.delete("connection");
    omitted.delete("upgrade");
  }
  return raw.filter(
    (_value, index) => !omitted.has(raw[index - (index % 2)].toLowerCase()),
  );
}
function trustedRequest(raw, origins) {
  const values = (name) =>
    raw.filter(
      (_value, index) =>
        index % 2 === 1 && raw[index - 1].toLowerCase() === name,
    );
  const hosts = values("host"),
    incoming = values("origin");
  return (
    hosts.length === 1 &&
    origins.some((origin) => new URL(origin).host === hosts[0]) &&
    incoming.length <= 1 &&
    (!incoming.length || origins.includes(incoming[0]))
  );
}
function webSocketHandshake(raw) {
  const values = (name) =>
    raw.filter(
      (_value, index) =>
        index % 2 === 1 && raw[index - 1].toLowerCase() === name,
    );
  const upgrade = values("upgrade"),
    connection = values("connection"),
    version = values("sec-websocket-version"),
    keys = values("sec-websocket-key");
  return (
    upgrade.length === 1 &&
    upgrade[0].toLowerCase() === "websocket" &&
    connection.length === 1 &&
    connection[0]
      .toLowerCase()
      .split(",")
      .map((name) => name.trim())
      .includes("upgrade") &&
    version.length === 1 &&
    version[0] === "13" &&
    keys.length === 1 &&
    /^[A-Za-z0-9+/]{22}==$/.test(keys[0]) &&
    Buffer.from(keys[0], "base64").length === 16
  );
}
