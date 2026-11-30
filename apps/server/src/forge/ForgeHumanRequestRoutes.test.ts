import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { HumanRequest } from "@cloudx/shared";
import type { HumanRequestService } from "../requests/HumanRequestService.js";
import type { ForgeWorkflowService } from "./ForgeWorkflowService.js";
import { registerForgeHumanRequestRoutes } from "./ForgeHumanRequestRoutes.js";

const request = { id: "scoped-decision", owner: { kind: "forge", id: "worker", label: "Batch" }, scope: { headSha: "a".repeat(40), artifact: { path: "docs/adr.md" } } } as HumanRequest;

async function fixture() {
  const app = Fastify();
  const workflow = { requestHumanInput: vi.fn(async () => request), humanRequestArtifact: vi.fn(async () => "# Approved scope") };
  const requests = { list: () => [request] };
  registerForgeHumanRequestRoutes(app, workflow as unknown as ForgeWorkflowService, requests as HumanRequestService, ["http://localhost"]);
  await app.ready();
  return { app, workflow };
}

describe("Forge structured request boundary", () => {
  it("routes a trusted producer to the exact worker and originating attempt", async () => {
    const { app, workflow } = await fixture();
    try {
      const candidate = { id: "cutover", kind: "approval", action: "Perform the ADR cutover" };
      const result = await app.inject({ method: "POST", url: "/api/forge/workers/worker/requests", headers: { origin: "http://localhost" }, payload: { attemptId: "current-attempt", ...candidate } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ request });
      expect(workflow.requestHumanInput).toHaveBeenCalledExactlyOnceWith("worker", "current-attempt", candidate);
    } finally { await app.close(); }
  });

  it("rejects missing origins, malformed structures and stale producer scope", async () => {
    const { app, workflow } = await fixture();
    try {
      expect((await app.inject({ method: "POST", url: "/api/forge/workers/worker/requests", payload: { attemptId: "old" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/forge/workers/worker/requests", headers: { origin: "http://localhost" }, payload: {} })).statusCode).toBe(400);
      workflow.requestHumanInput.mockRejectedValueOnce(new Error("Only the current worker attempt can request a user decision."));
      const result = await app.inject({ method: "POST", url: "/api/forge/workers/worker/requests", headers: { origin: "http://localhost" }, payload: { attemptId: "old" } });
      expect(result.statusCode).toBe(409);
      expect(result.json().error).toContain("current worker attempt");
      expect(workflow.requestHumanInput).toHaveBeenCalledOnce();
    } finally { await app.close(); }
  });

  it("reads only the artifact pinned to the recorded request and disables caching", async () => {
    const { app, workflow } = await fixture();
    try {
      const result = await app.inject({ method: "GET", url: "/api/requests/scoped-decision/artifact" });
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json()).toEqual({ content: "# Approved scope" });
      expect(workflow.humanRequestArtifact).toHaveBeenCalledExactlyOnceWith(request);
      expect((await app.inject({ method: "GET", url: "/api/requests/unknown/artifact" })).statusCode).toBe(404);
      workflow.humanRequestArtifact.mockRejectedValueOnce(new Error("Artifact exceeds 100 KB."));
      expect((await app.inject({ method: "GET", url: "/api/requests/scoped-decision/artifact" })).statusCode).toBe(409);
    } finally { await app.close(); }
  });
});
