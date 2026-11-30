import type { FastifyInstance } from "fastify";
import type { HumanRequestService } from "../requests/HumanRequestService.js";
import type { ForgeWorkflowService } from "./ForgeWorkflowService.js";

export function registerForgeHumanRequestRoutes(app: FastifyInstance, workflow: ForgeWorkflowService, requests: HumanRequestService, trustedOrigins: string[]): void {
  app.post<{ Params: { workerId: string } }>("/api/forge/workers/:workerId/requests", { bodyLimit: 100_000 }, async (request, reply) => {
    if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin)) return reply.code(403).send({ error: "Request decisions from a trusted CloudX origin." });
    if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) return reply.code(400).send({ error: "A current attempt and structured request are required." });
    const { attemptId, ...input } = request.body as Record<string, unknown>;
    if (typeof attemptId !== "string") return reply.code(400).send({ error: "A current attempt is required." });
    try { return { request: await workflow.requestHumanInput(request.params.workerId, attemptId, input) }; }
    catch (error) { return reply.code(409).send({ error: (error as Error).message }); }
  });
  app.get<{ Params: { requestId: string } }>("/api/requests/:requestId/artifact", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const item = requests.list().find(item => item.id === request.params.requestId);
    if (!item) return reply.code(404).send({ error: "The request does not exist." });
    try { return { content: await workflow.humanRequestArtifact(item) }; }
    catch (error) { return reply.code(409).send({ error: (error as Error).message }); }
  });
}
