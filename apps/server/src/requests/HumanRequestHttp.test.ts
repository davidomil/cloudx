import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HumanRequest, HumanRequestCreate, HumanRequestDelivery } from "@cloudx/shared";
import { loadConfig } from "../config.js";
import { buildServer, buildServices } from "../server.js";
import { HumanRequestService } from "./HumanRequestService.js";

const observedId = "0c814802-3590-47d5-b77d-b4b53fadcb77:39770014-5204-44cb-9256-820c0df2ba82:ci-validation-ed2486f4-a844-412a-8ccb-f5ee8e9b6a0e";
const validIds = [
  ["UUID", "0c814802-3590-47d5-b77d-b4b53fadcb77"],
  ["observed Forge ID", observedId],
  ["512 ASCII characters", "a".repeat(512)],
  ["512 reserved characters", ":/?#% ".repeat(85) + ":?"],
  ["512 UTF-16 code units", "🚀".repeat(256)],
] as const;
const headers = { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001" };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Action = "answer" | "continue" | "recover";

function requestInput(id: string, action: Action): HumanRequestCreate {
  return {
    id, owner: { kind: "forge", id: "worker", label: "Image setup" },
    scope: { key: "exact-scope", attemptId: "attempt", executionId: "execution", tabId: "tab", issueNumbers: [339],
      headSha: "a".repeat(40), action: "Make the pinned verifier image available." },
    kind: "setup", title: "Verifier image unavailable", question: "Is the pinned image available?",
    reason: "The worker needs its verifier image.", questions: [{ id: "ready", header: "Image", question: "Is the image available?" }],
    ...(action === "recover" ? { native: { providerId: "codex", requestId: 1, method: "item/tool/requestUserInput",
      requiresSecureInput: true, resolution: "cleared" } as const } : {}),
  };
}

function submission(request: HumanRequest, action: Action) {
  const scope = { revision: request.revision, scopeKey: request.scope.key };
  return action === "continue" ? scope : { ...scope, submissionId: "submission-339", ...(action === "answer" ? { answers: { ready: "Ready" } } : {}) };
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-request-http-"));
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
  const config = loadConfig({ CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
    CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web") });
  const continued = vi.fn(async (_request: HumanRequest): Promise<HumanRequestDelivery> => ({ state: "delivered", continuationId: "successor" }));
  const validateScope = vi.fn(async (_request: HumanRequest) => true);
  const service = new HumanRequestService({ dataDir: config.dataDir, continueRequest: continued, validateScope });
  const services = buildServices(config);
  services.humanRequests = service;
  const app = await buildServer(config, services);
  cleanups.push(() => app.close());
  async function prepare(id: string, action: Action) {
    let request = await service.create(requestInput(id, action));
    if (action === "continue") {
      continued.mockResolvedValueOnce({ state: "unavailable", reason: "The image is still unavailable." });
      request = await service.answer(id, { revision: request.revision, scopeKey: request.scope.key, submissionId: "submission-339", answers: { ready: "Ready" } });
      expect(request.delivery.state).toBe("unavailable");
      continued.mockClear();
    }
    return request;
  }
  const post = (id: string, action: Action, payload: Record<string, unknown>, requestHeaders: Record<string, string> = headers) =>
    app.inject({ method: "POST", url: `/api/requests/${encodeURIComponent(id)}/${action}`, headers: requestHeaders, payload });
  return { app, service, continued, validateScope, prepare, post, root };
}

describe.each(["answer", "continue", "recover"] as const)("production request %s routing", action => {
  it.each(validIds)("delivers the exact persisted %s without changing its scope or identity", async (_label, id) => {
    const { service, continued, prepare, post, root } = await fixture();
    const request = await prepare(id, action);
    const restarted = new HumanRequestService({ dataDir: path.join(root, "data") });
    await restarted.initialize();
    expect(restarted.list()[0]).toEqual(request);
    restarted.close();
    const payload = submission(request, action);
    const response = await post(id, action, payload);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().request).toMatchObject({ id, scope: request.scope, delivery: { state: "delivered", continuationId: "successor" } });
    expect(continued).toHaveBeenCalledOnce();
    expect(continued.mock.calls[0]![0]).toMatchObject({ id, scope: request.scope });
    expect(service.list()[0]!.transitions.filter(transition => transition.action === "requested")).toHaveLength(1);
    const replay = await post(id, action, payload);
    expect(replay.statusCode).toBe(action === "continue" ? 409 : 200);
    expect(continued).toHaveBeenCalledOnce();
  });

  it("preserves origin, revision and scope checks for the observed composite ID", async () => {
    const { service, continued, prepare, post } = await fixture();
    const request = await prepare(observedId, action);
    const payload = submission(request, action);
    for (const denied of [{ host: headers.host }, { ...headers, origin: "https://untrusted.example" }, { ...headers, host: "untrusted.example" }])
      expect((await post(request.id, action, payload, denied)).statusCode).toBe(403);
    for (const stale of [{ ...payload, revision: request.revision + 1 }, { ...payload, scopeKey: "old-scope" }])
      expect((await post(request.id, action, stale)).statusCode).toBe(409);
    expect(continued).not.toHaveBeenCalled();
    expect(service.list()[0]).toEqual(request);
  });

  it("does not deliver to a stale owning attempt", async () => {
    const { service, continued, validateScope, prepare, post } = await fixture();
    const request = await prepare(observedId, action);
    validateScope.mockResolvedValue(false);
    const response = await post(request.id, action, submission(request, action));
    expect(response.statusCode).toBe(action === "continue" ? 200 : 409);
    expect(service.list()[0]!.status).toBe("superseded");
    expect(continued).not.toHaveBeenCalled();
  });

  it("rejects oversized and malformed URLs before any action handler runs", async () => {
    const { app, service, continued, prepare } = await fixture();
    const request = await prepare(observedId, action);
    const handlers = [vi.spyOn(service, "answer"), vi.spyOn(service, "retryDelivery"), vi.spyOn(service, "recoverSecureInput")];
    const before = service.list();
    for (const [segment, status, code] of [
      ["a".repeat(513), 414, "FST_ERR_MAX_PARAM_LENGTH"],
      [encodeURIComponent("🚀".repeat(256) + "a"), 414, "FST_ERR_MAX_PARAM_LENGTH"],
      ["%", 400, "FST_ERR_BAD_URL"],
      ["%C3%28", 400, "FST_ERR_BAD_URL"],
    ] as const) {
      const response = await app.inject({ method: "POST", url: `/api/requests/${segment}/${action}`, headers, payload: submission(request, action) });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.json().code).toBe(code);
    }
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
    expect(continued).not.toHaveBeenCalled();
    expect(service.list()).toEqual(before);
  });
});

it("rejects invalid IDs at creation and while loading persisted requests", async () => {
  const { service, root } = await fixture();
  for (const id of ["", " ", "a".repeat(513), "🚀".repeat(256) + "a"])
    await expect(service.create(requestInput(id, "answer"))).rejects.toMatchObject({ statusCode: 400 });
  expect(service.list()).toEqual([]);
  const request = await service.create(requestInput(observedId, "answer"));
  const file = path.join(root, "data", "human-requests.json");
  for (const id of ["", " ", "a".repeat(513)]) {
    await fs.writeFile(file, JSON.stringify({ version: 1, requests: [{ ...request, id }] }));
    await expect(new HumanRequestService({ dataDir: path.dirname(file) }).initialize()).rejects.toMatchObject({ statusCode: 400 });
  }
});
