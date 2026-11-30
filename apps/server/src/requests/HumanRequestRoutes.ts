import type { FastifyInstance } from "fastify";
import type { HumanRequestAnswerInput, HumanRequestRecoveryInput } from "@cloudx/shared";
import type { HumanRequestService } from "./HumanRequestService.js";

export function registerHumanRequestRoutes(app: FastifyInstance, service: HumanRequestService, trustedOrigins: string[]): void {
  app.get("/api/requests", async (_request, reply) => { reply.header("cache-control", "no-store"); return { requests: service.list() }; });
  app.post<{ Params: { requestId: string }; Body: HumanRequestAnswerInput }>("/api/requests/:requestId/answer", async (request, reply) => {
    if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin)) return reply.code(403).send({ error: "Answer requests from a trusted CloudX origin." });
    return { request: await service.answer(request.params.requestId, request.body) };
  });
  app.post<{ Params: { requestId: string }; Body: { revision: number; scopeKey: string } }>("/api/requests/:requestId/continue", async (request, reply) => {
    if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin)) return reply.code(403).send({ error: "Continue requests from a trusted CloudX origin." });
    return { request: await service.retryDelivery(request.params.requestId, request.body) };
  });
  app.post<{ Params: { requestId: string }; Body: HumanRequestRecoveryInput }>("/api/requests/:requestId/recover", async (request, reply) => {
    if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin)) return reply.code(403).send({ error: "Recover requests from a trusted CloudX origin." });
    return { request: await service.recoverSecureInput(request.params.requestId, request.body) };
  });

}
