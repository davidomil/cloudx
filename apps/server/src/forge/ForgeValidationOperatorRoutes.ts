import type { FastifyInstance } from "fastify";
import { isAgentTab, isRecord, type AgentOwner } from "@cloudx/shared";

import { ownerIdentity, type AgentHardwareContext } from "../hardware/AgentHardwareContext.js";
import type { SessionStore } from "../sessionStore.js";

type OperatorSessions = Pick<SessionStore, "getTab" | "getSession" | "acceptsInput" | "agentProvider" | "agentLineage">;

/** Admission observes the original live execution. It creates no transferable grant. */
export function registerForgeValidationOperatorRoutes(app: FastifyInstance, contexts: AgentHardwareContext, sessions: OperatorSessions): void {
  app.post("/api/forge/validation/operator-admission", {
    bodyLimit: 4096,
    onSend: async (_request, reply, payload) => {
      reply.header("cache-control", "no-store");
      return payload;
    },
  }, async (request, reply) => {
    const body = request.body;
    if (!isRecord(body) || Object.keys(body).length !== 3 ||
        Object.keys(body).some(key => !["tabId", "executionId", "manifestSha256"].includes(key)) ||
        !identity(body.tabId) || !identity(body.executionId) || typeof body.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(body.manifestSha256))
      return reply.code(400).send({ error: "Use the exact execution and manifest SHA-256." });
    try {
      const session = sessions.getSession(body.tabId);
      const owner = await contexts.authenticate({ tabId: body.tabId, executionId: body.executionId,
        capability: request.headers.authorization?.replace(/^Bearer /u, "") ?? "" });
      assertInteractive(owner, session);
      const current = await contexts.owner(body.tabId);
      if (!current || ownerIdentity(current) !== ownerIdentity(owner)) throw new Error("The operator execution changed.");
      assertInteractive(owner, session);
      return { owner, manifestSha256: body.manifestSha256 };
    } catch {
      return reply.code(403).send({ error: "Operator validation requires the current live interactive execution." });
    }
  });

  function assertInteractive(owner: AgentOwner, session: ReturnType<OperatorSessions["getSession"]>): void {
    const tab = sessions.getTab(owner.tabId);
    const lineage = sessions.agentLineage(owner.tabId);
    if ([owner.ownerPluginId, owner.logicalRunId, owner.workerId, owner.attemptId, tab.ownerPluginId, lineage.logicalRunId, lineage.attemptId].some(value => value !== undefined) ||
        !isAgentTab(tab) || tab.status !== "running" || !sessions.acceptsInput(owner.tabId) ||
        sessions.agentProvider(owner.tabId) !== owner.providerId || lineage.executionId !== owner.executionId ||
        sessions.getSession(owner.tabId) !== session || session.hasExited?.() !== false)
      throw new Error("The original interactive execution is unavailable.");
  }
}

function identity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\0\r\n]/u.test(value);
}
