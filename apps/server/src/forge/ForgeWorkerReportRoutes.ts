import type { FastifyInstance } from "fastify";
import type { ForgeWorkerReports } from "./ForgeWorkflowStore.js";
import type { ForgeWorkflowService } from "./ForgeWorkflowService.js";

export function registerForgeWorkerReportRoutes(app: FastifyInstance, reports: ForgeWorkerReports, workflow: ForgeWorkflowService, trustedOrigins: string[]): void {
  app.post<{ Params: { workerId: string } }>("/api/forge/workers/:workerId/report", { bodyLimit: 1_000_000 }, async (request, reply) => {
    if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin))
      return reply.code(403).send({ error: "Submit reports from a trusted CloudX origin." });
    const input = request.body;
    if (!input || typeof input !== "object" || Array.isArray(input))
      return reply.code(400).send({ error: "A current attempt and candidate report are required." });
    const { attemptId, report } = input as Record<string, unknown>;
    if (typeof attemptId !== "string" || !/^[a-f0-9-]{36}$/u.test(attemptId) || report === undefined || Object.keys(input).some(key => !["attemptId", "report"].includes(key)))
      return reply.code(400).send({ error: "A current attempt and candidate report are required." });
    try {
      return await workflow.withRunningWorkerResources(request.params.workerId, attemptId, async worker => {
        try { await reports.submit(worker, report); }
        catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
        return { submitted: true, attemptId };
      });
    } catch (error) { return reply.code(409).send({ error: (error as Error).message }); }
  });
}
