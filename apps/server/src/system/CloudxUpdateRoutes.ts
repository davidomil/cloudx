import type { FastifyInstance } from "fastify";
import { parseInstallationUpdateRequest } from "@cloudx/shared";
import type { CloudxUpdateService } from "./CloudxUpdateService.js";

export type CloudxUpdateApi = Pick<CloudxUpdateService, "status" | "start">;

export function registerCloudxUpdateRoutes(app: FastifyInstance, updates: CloudxUpdateApi, trustedOrigins: string[]): void {
  app.get("/api/system/update", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return updates.status();
  });

  app.post("/api/system/update", {
    bodyLimit: 1024,
    onRequest: async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!request.headers.origin || !trustedOrigins.includes(request.headers.origin)) {
        return reply.code(403).send({ error: "Start updates from a trusted CloudX browser origin." });
      }
    },
  }, async (request, reply) => {
    let selection;
    try { selection = parseInstallationUpdateRequest(request.body); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
    const acceptance = await updates.start(selection);
    return reply.code(202).send(acceptance);
  });
}
