import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { terminalOutputProtocol } from "@cloudx/shared";
import {
  LifecycleAdmissionClosedError,
  LifecycleDomainAdmission,
} from "./LifecycleDomainAdmission.js";
import { ApplicationRequests } from "./ApplicationRequests.js";
import { readApplicationCompletion } from "../../../../scripts/release/application-request.mjs";
import type { ReleaseJournal } from "../../../../scripts/release/journal.mjs";
import type { SessionStore } from "../sessionStore.js";
import type { DurableTerminalProcessFactory } from "../terminal/DurableTerminalProcess.js";

export interface RuntimeBinding {
  generation: string;
  manifestDigest: string;
}

export interface RuntimeSelection {
  web: RuntimeBinding;
  lifecycle: RuntimeBinding;
}

export type SelectionReader = () =>
  RuntimeSelection | null | Promise<RuntimeSelection | null>;
export type LifecycleAdmission = "passive" | "active" | "draining" | "fenced";
export interface RuntimeIdentity extends RuntimeBinding {
  protocolVersion: 1;
  terminalOutputProtocol: typeof terminalOutputProtocol;
  component: "web" | "lifecycle" | "broker";
  pid: number;
  processStarted: string | null;
  bootId: string | null;
  pidNamespace: string | null;
  instanceId: string;
}

export function runtimeIdentity(
  component: RuntimeIdentity["component"],
  binding: RuntimeBinding,
): RuntimeIdentity {
  assertRuntimeBinding(binding);
  return Object.freeze({
    protocolVersion: 1,
    terminalOutputProtocol,
    component,
    generation: binding.generation,
    manifestDigest: binding.manifestDigest,
    pid: process.pid,
    instanceId: randomUUID(),
    pidNamespace: process.platform === "linux" ? fs.readlinkSync("/proc/self/ns/pid") : null,
    processStarted:
      process.platform === "linux"
        ? fs
            .readFileSync(`/proc/${process.pid}/stat`, "utf8")
            .split(") ")
            .at(-1)!
            .split(" ")[19]!
        : null,
    bootId:
      process.platform === "linux"
        ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
        : null,
  });
}

export function sameRuntime(
  left: RuntimeBinding,
  right: RuntimeBinding,
): boolean {
  return (
    left.generation === right.generation &&
    left.manifestDigest === right.manifestDigest
  );
}

export function assertRuntimeBinding(
  value: unknown,
): asserts value is RuntimeBinding {
  const binding = value as RuntimeBinding | null;
  if (
    !binding ||
    typeof binding !== "object" ||
    Array.isArray(binding) ||
    typeof binding.generation !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(binding.generation) ||
    typeof binding.manifestDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(binding.manifestDigest)
  )
    throw new Error("Invalid runtime generation identity.");
}

export function assertRuntimeSelection(
  value: unknown,
): asserts value is RuntimeSelection {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw unavailable("No active runtime selection is available.");
  assertRuntimeBinding((value as RuntimeSelection).web);
  assertRuntimeBinding((value as RuntimeSelection).lifecycle);
}

export class LifecycleRuntime {
  readonly applicationRequests?: ApplicationRequests;
  private readonly processIdentity: RuntimeIdentity;
  private admission: LifecycleAdmission = "passive";
  private fencing?: Promise<void>;
  private readonly domains = new Map<string, LifecycleDomainAdmission>();

  constructor(
    private readonly options: RuntimeBinding & {
      readSelection: SelectionReader;
      settle: () => Promise<void>;
      assertOwnership?: () => void | Promise<void>;
      applicationJournal?: ReleaseJournal;
    },
  ) {
    this.processIdentity = runtimeIdentity("lifecycle", options);
    if (options.applicationJournal)
      this.applicationRequests = new ApplicationRequests(options.applicationJournal);
  }

  identity(): RuntimeIdentity & { admission: LifecycleAdmission } {
    return { ...this.processIdentity, admission: this.admission };
  }

  domain(domainId: string): LifecycleDomainAdmission {
    const existing = this.domains.get(domainId);
    if (existing) return existing;
    if (
      this.fencing ||
      this.admission === "draining" ||
      this.admission === "fenced"
    )
      throw unavailable(
        "Cannot register a new producer after lifecycle admission closes.",
      );
    const domain = new LifecycleDomainAdmission({
      domainId,
      ownerInstanceId: this.processIdentity.instanceId,
      generation: this.processIdentity.generation,
    });
    this.domains.set(domainId, domain);
    return domain;
  }

  run<T>(
    domains: readonly LifecycleDomainAdmission[],
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      if (
        !Array.isArray(domains) ||
        !domains.length ||
        new Set(domains).size !== domains.length
      )
        throw new Error(
          "A nonempty unique set of registered lifecycle domains is required.",
        );
      const participants = [...domains];
      const registered = new Set(this.domains.values());
      for (const domain of participants) {
        if (!registered.has(domain))
          throw new Error(
            "Lifecycle domains must be the exact instances registered by this runtime.",
          );
        const binding = domain.snapshot();
        if (
          binding.ownerInstanceId !== this.processIdentity.instanceId ||
          binding.generation !== this.processIdentity.generation ||
          this.domains.get(binding.domainId) !== domain
        )
          throw new Error(
            "Lifecycle domains must belong to this runtime owner and generation.",
          );
      }
      return LifecycleDomainAdmission.runAll(participants, operation);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async openAdmission(): Promise<void> {
    this.assertCanOpen();
    await this.options.assertOwnership?.();
    this.assertCanOpen();
    await this.selected();
    this.assertCanOpen();
    await this.options.assertOwnership?.();
    this.assertCanOpen();
    this.admission = "active";
  }

  async admit(web?: RuntimeBinding): Promise<void> {
    this.assertAdmission();
    if (web) assertRuntimeBinding(web);
    const selection = await this.selected();
    this.assertAdmission();
    if (web && !sameRuntime(selection.web, web))
      throw conflict("The web generation is no longer selected.");
  }

  async admitApplicationCompletion(): Promise<void> {
    if (!this.options.assertOwnership) throw unavailable("Original role ownership is required for application completion.");
    await this.admit();
    await this.options.assertOwnership();
    await this.admit();
    await this.options.assertOwnership();
    this.assertAdmission();
  }

  fence(): Promise<void> {
    try {
      LifecycleDomainAdmission.assertControlAllowed();
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.fencing) return this.fencing;
    const domains = [...this.domains.values()]
      .map((domain) => domain.snapshot())
      .filter((domain) => domain.pending > 0);
    if (domains.length)
      return Promise.reject(
        Object.assign(
          conflict(
            "Lifecycle admission remains open while accepted producers are active.",
          ),
          { domains },
        ),
      );
    this.admission = "draining";
    for (const domain of this.domains.values()) domain.close();
    this.fencing = (async () => {
      await Promise.all(
        [...this.domains.values()].map((domain) => domain.drain()),
      );
      await this.options.settle();
      // The existing callback has no original domain/tree/effect/writer receipts.
      // A successful local drain cannot authorize an exclusive writer handoff.
      throw unavailable(
        "Lifecycle writer settlement authority is unavailable.",
      );
    })();
    return this.fencing;
  }

  private assertAdmission(): void {
    if (this.admission !== "active")
      throw unavailable("Lifecycle admission is closed.");
  }

  private assertCanOpen(): void {
    if (this.admission === "fenced" || this.admission === "draining")
      throw unavailable("This lifecycle owner is fenced or draining.");
  }

  private async selected(): Promise<RuntimeSelection> {
    const selection = await this.options.readSelection();
    assertRuntimeSelection(selection);
    if (!sameRuntime(selection.lifecycle, this.processIdentity))
      throw conflict("The lifecycle generation is no longer selected.");
    return selection;
  }
}

/** Register only on the private lifecycle listener, never the browser gateway. */
export function registerLifecycleControl(
  app: FastifyInstance,
  runtime: LifecycleRuntime,
): void {
  app.get("/internal/lifecycle", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return runtime.identity();
  });
  app.get("/internal/lifecycle/requests", async (request, reply) => {
    if (Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Application observation takes no options." });
    if (!runtime.applicationRequests) throw unavailable("Original application request observation is unavailable.");
    reply.header("cache-control", "no-store");
    return { runtime: runtime.identity(), requests: runtime.applicationRequests.observe() };
  });
  for (const action of ["prepare", "ack"] as const) {
    app.post(`/internal/lifecycle/requests/${action}`, { bodyLimit: 32768 }, async (request, reply) => {
      if (Object.keys(request.query as object).length) return reply.code(400).send({ error: "Completion takes no query options." });
      if (!runtime.applicationRequests) throw unavailable("Original application completion is unavailable.");
      const input = readApplicationCompletion(request.body, action);
      await runtime.admitApplicationCompletion();
      const completion = action === "prepare"
        ? await runtime.applicationRequests.prepareCompletion(input.binding, input.challenge)
        : runtime.applicationRequests.acknowledgeCompletion(input);
      await runtime.admitApplicationCompletion();
      reply.header("cache-control", "no-store");
      return { runtime: runtime.identity(), completion };
    });
  }
  for (const [action, execute] of [
    ["admission", () => runtime.openAdmission()],
    ["fence", () => runtime.fence()],
  ] as const) {
    app.post(
      `/internal/lifecycle/${action}`,
      { bodyLimit: 1024 },
      async (request, reply) => {
        const body = request.body;
        if (
          body !== undefined &&
          (!body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            Object.keys(body).length)
        )
          return reply
            .code(400)
            .send({ error: "Lifecycle control requests take no options." });
        await execute();
        reply.header("cache-control", "no-store");
        return runtime.identity();
      },
    );
  }
}

/** Original private attachment facts only; artifact, ingress and writer proofs remain separate. */
export function registerLifecycleAttachments(
  app: FastifyInstance,
  runtime: LifecycleRuntime,
  sessions: SessionStore,
  terminals?: DurableTerminalProcessFactory,
): void {
  app.get("/internal/lifecycle/attachments", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (Object.keys(request.query as object).length)
      return reply.code(400).send({ error: "Attachment observation takes no options." });
    if (!terminals) throw unavailable("The original terminal broker observer is unavailable.");
    await runtime.admit();
    const identity = runtime.identity();
    const before = sessions.observeTerminalAttachments();
    if (before.lifecycle?.ownerInstanceId !== identity.instanceId || before.lifecycle.generation !== identity.generation)
      throw unavailable("Session attachments do not belong to this lifecycle owner.");
    let broker;
    try { broker = await terminals.observe(); }
    catch (cause) { throw Object.assign(unavailable("The original broker attachment observation failed."), { cause }); }
    await runtime.admit();
    const after = sessions.observeTerminalAttachments();
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw conflict("Original session attachments changed during observation.");
    return { runtime: identity, sessions: after, broker };
  });
}

/** Requests reach this boundary only through the owner's private listener. */
export function registerLifecycleAdmission(
  app: FastifyInstance,
  runtime: LifecycleRuntime,
): void {
  const applications = runtime.applicationRequests;
  if (applications) {
    app.addHook("onSend", async (request, _reply, payload) => {
      if (applications.has(request.raw) && !request.headers.upgrade) {
        const completion = applications.finish(request.raw);
        // A progress stream must start while its original producer is still running.
        if (payload instanceof Readable || payload instanceof ReadableStream)
          void completion.catch(error => applications.cancel(request.raw, error));
        else await completion;
      }
      return payload;
    });
    app.addHook("onResponse", async request => {
      if (applications.has(request.raw) && !request.headers.upgrade) await applications.finish(request.raw);
    });
    app.addHook("onError", async (request, _reply, error) => applications.cancel(request.raw, error));
  }
  app.addHook("onRequest", (request, reply, done) => {
    const pathname = request.url.split("?", 1)[0];
    if (
      pathname === "/internal/lifecycle" ||
      pathname === "/internal/lifecycle/attachments" ||
      pathname === "/internal/lifecycle/requests" ||
      pathname === "/internal/lifecycle/requests/prepare" ||
      pathname === "/internal/lifecycle/requests/ack" ||
      pathname === "/internal/lifecycle/admission" ||
      pathname === "/internal/lifecycle/fence"
    )
      return done();
    void (async () => {
      const binding = {
        generation: request.headers["x-cloudx-web-generation"],
        manifestDigest: request.headers["x-cloudx-web-manifest"],
      };
      assertRuntimeBinding(binding);
      let cancellation: { reason: Error } | undefined;
      const cancel = (reason: Error) => {
        cancellation ??= { reason };
        applications?.cancel(request.raw, cancellation.reason);
      };
      const abort = () => cancel(new Error("Original application request aborted."));
      let responseFinished = reply.raw.writableFinished;
      const close = () => {
        if (!responseFinished) cancel(new Error("Original application response aborted."));
      };
      const checkTransport = () => {
        if (request.raw.aborted || request.raw.destroyed && !request.raw.complete) abort();
        if (!request.headers.upgrade && reply.raw.destroyed) close();
      };
      if (applications) {
        request.raw.once("aborted", abort);
        if (!request.headers.upgrade) {
          reply.raw.once("finish", () => { responseFinished = true; });
          reply.raw.once("close", close);
        }
        checkTransport();
      }
      await runtime.admit(binding);
      if (applications) {
        applications.accept(request.raw, binding);
        checkTransport();
        if (cancellation) {
          applications.cancel(request.raw, cancellation.reason);
          throw cancellation.reason;
        }
        applications.enter(request.raw, () => {
          if (request.headers.upgrade) ApplicationRequests.retain("websocket");
          done();
        });
      } else done();
    })().catch(error => done(Object.assign(new LifecycleAdmissionClosedError("runtime"), { cause: error })));
  });
}

function unavailable(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 503 });
}
function conflict(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 409 });
}
