import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { text as responseText } from "node:stream/consumers";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { ForgeWorker, HumanRequest } from "@cloudx/shared";
import { loadConfig } from "../config.js";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import { buildServer, buildServices } from "../server.js";
import { ForgeRuntime } from "./ForgeRuntime.js";
import { ForgeWorkflowStore } from "./ForgeWorkflowStore.js";
import { GitHubProvider } from "./providers/GitHubProvider.js";

const execute = promisify(execFile);

async function git(directory: string, ...args: string[]): Promise<string> {
  return (await execute("git", args, { cwd: directory, timeout: 10_000 })).stdout.trim();
}

describe("Forge setup requests over HTTP", () => {
  it("answers a generated composite ID once while preserving the owned checkout, source and conversation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "forge-setup-answer-http-"));
    const config = loadConfig({
      CLOUDX_DATA_DIR: path.join(root, "data"), CLOUDX_ALLOWED_ROOTS: root, CLOUDX_LOG_LEVEL: "silent",
      CLOUDX_APP_SERVER_ENABLED: "false", CLOUDX_AUTOMATION_START_DISABLED: "true", CLOUDX_WEB_DIST_DIR: path.join(root, "web"),
    });
    const workerId = "0c814802-3590-47d5-b77d-b4b53fadcb77";
    const attemptId = "39770014-5204-44cb-9256-820c0df2ba82";
    const candidateId = "ci-validation-ed2486f4-a844-412a-8ccb-f5ee8e9b6a0e";
    const checkout = path.join(config.dataDir, "forge-workers", "checkouts", workerId);
    const branch = `cloudx/forge/${workerId}`;
    const repository = { provider: "github" as const, apiUrl: "https://api.github.com", projectPath: "fixture/project" };
    const threadId = "original-worker-conversation";
    let app: Awaited<ReturnType<typeof buildServer>> | undefined;
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      await fs.mkdir(checkout, { recursive: true });
      await git(checkout, "init", `--initial-branch=${branch}`);
      await git(checkout, "remote", "add", "origin", "https://github.com/fixture/project.git");
      const sourcePath = path.join(checkout, "validation-source.txt");
      await fs.writeFile(sourcePath, "Validate this exact source after the verifier image is available.\n");
      await git(checkout, "add", "validation-source.txt");
      await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Fixture source");
      const headSha = await git(checkout, "rev-parse", "HEAD");
      const source = await fs.readFile(sourcePath);
      const sourceHash = createHash("sha256").update(source).digest("hex");
      const workspace = { id: workerId, repositoryPath: checkout, worktreePath: checkout, branch };
      const directory = await readDirectoryIdentity(checkout);
      const manifestPath = path.join(config.dataDir, "forge-workers", "workspaces", `${workerId}.json`);
      await fs.mkdir(path.dirname(manifestPath), { recursive: true });
      await fs.writeFile(manifestPath, JSON.stringify({
        ...workspace, repository: directory, worktree: directory, expectedRepository: repository,
        origin: "https://github.com/fixture/project.git", role: "worker", branchOwned: true,
        gitDirectory: await readDirectoryIdentity(path.join(checkout, ".git")),
        gitConfigHash: createHash("sha256").update(await fs.readFile(path.join(checkout, ".git", "config"))).digest("hex"),
        gitPending: false, cleaned: false, prepared: true, launchPending: false, baseCommit: headSha,
      }));
      const originalManifest = await fs.readFile(manifestPath);
      const worker: ForgeWorker = {
        id: workerId, attemptId, kind: "issue", number: 339, title: "Validate the saved source", repository,
        repositoryPath: checkout, worktreePath: checkout, branch, headSha, baseBranch: "main", templateId: "worker",
        status: "running", autoPost: false, tabId: "original-worker-tab", placement: { windowId: "window", paneId: "pane" },
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        completion: { attemptId, deadlineAt: new Date(Date.now() + 60_000).toISOString() },
      };
      const launch = vi.spyOn(ForgeRuntime.prototype, "launch").mockResolvedValue("continued-worker-tab");
      const prepareWorkspace = vi.spyOn(ForgeRuntime.prototype, "prepareWorkspace").mockRejectedValue(new Error("The saved checkout must be reused."));
      const cleanup = vi.spyOn(ForgeRuntime.prototype, "cleanup").mockRejectedValue(new Error("The saved checkout must be retained."));
      const publish = vi.spyOn(ForgeRuntime.prototype, "publishBranch").mockRejectedValue(new Error("Answering setup must not publish."));
      spies.push(launch, prepareWorkspace, cleanup, publish,
        vi.spyOn(ForgeRuntime.prototype, "isActive").mockReturnValue(true),
        vi.spyOn(ForgeRuntime.prototype, "recover").mockResolvedValue({ workspace, tabIds: [] }),
        vi.spyOn(ForgeRuntime.prototype, "close").mockResolvedValue(),
        vi.spyOn(ForgeRuntime.prototype, "beginCooperationContinuation").mockResolvedValue(false),
        vi.spyOn(ForgeRuntime.prototype, "readTurnCompletion").mockImplementation(async (id, attempt) =>
          attempt === attemptId || launch.mock.calls.some(([input]) => input.attemptId === attempt)
            ? { workerId: id, attemptId: attempt, threadId, turnId: `turn-${attempt}`, status: "running" }
            : undefined),
        vi.spyOn(GitHubProvider.prototype, "getIssue").mockResolvedValue({
          number: worker.number, title: worker.title, url: "https://github.com/fixture/project/issues/339", body: "Validate the saved source.",
          state: "open", labels: [], author: "fixture", updatedAt: "", comments: [],
        }),
      );
      const services = buildServices(config);
      await services.pluginContributionsReady;
      spies.push(vi.spyOn(services.forgeConnections!, "credential").mockReturnValue({ kind: "token", token: "fixture-token" }));
      await services.config!.update({ plugins: { forge: {
        projectPath: repository.projectPath, workerTemplateId: "worker", reviewTemplateId: "review",
      } } });
      const store = new ForgeWorkflowStore(services.pluginData!);
      await store.write([worker]);
      app = await buildServer(config, services);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const request = await services.forge!.requestHumanInput(workerId, attemptId, {
        id: candidateId, kind: "setup", title: "Verifier image unavailable",
        question: "Can validation continue when the immutable verifier image is available?",
        reason: "The required immutable verifier image is unavailable.",
        action: "Continue validation of the existing checkout and exact saved source only.",
        artifact: { path: "validation-source.txt", revision: headSha },
        questions: [{ id: "setup", header: "Setup", question: "Make the pinned image available?", options: [{ label: "Ready", description: "Continue the original validation." }] }],
      });
      expect(request.id).toBe(`${workerId}:${attemptId}:${candidateId}`);
      expect(request.id).toHaveLength(124);
      expect(request.scope).toMatchObject({ attemptId, tabId: worker.tabId, headSha, issueNumbers: [339], artifact: { path: "validation-source.txt", revision: headSha } });
      const scope = structuredClone(request.scope);
      // The socket uses a free port; the request retains the configured trusted authority.
      const headers = { host: new URL(config.trustedOrigins[0]!).host, origin: config.trustedOrigins[0]!, "content-type": "application/json" };
      const url = `${address}/api/requests/${encodeURIComponent(request.id)}`;
      const answer = { revision: request.revision, scopeKey: scope.key, submissionId: "setup-ready", answers: { setup: "Ready" } };
      const post = (action: string, body: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = httpRequest(`${url}/${action}`, { method: "POST", headers }, response => {
          responseText(response).then(body => resolve({ status: response.statusCode!, body }), reject);
        });
        outgoing.on("error", reject);
        outgoing.end(JSON.stringify(body));
      });
      const response = await post("answer", answer);
      expect(response.status, response.body).toBe(200);
      const answered = (JSON.parse(response.body) as { request: HumanRequest }).request;
      expect(answered).toMatchObject({ id: request.id, scope, status: "answered", answer: { ...answer, provenance: "cloudx" }, delivery: { state: "delivered" } });
      const successor = (await store.read())[0]!;
      expect(successor).toMatchObject({ ...workspace, repository, headSha, status: "running", humanContinuation: {
        requestId: request.id, submissionId: answer.submissionId, originAttemptId: attemptId, deliveryAttemptId: successor.attemptId, state: "delivered",
      } });
      expect(successor.attemptId).not.toBe(attemptId);
      expect(successor.completion!.turn).toMatchObject({ workerId, attemptId: successor.attemptId, threadId });
      expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        id: workerId, attemptId: successor.attemptId, worktreePath: checkout, preserveConversation: true,
      }), expect.any(AbortSignal));
      const contextPath = path.join(config.dataDir, "forge-reports", `${successor.attemptId}.context.json`);
      const context = JSON.parse(await fs.readFile(contextPath, "utf8"));
      expect(JSON.parse(context.manualContinuation.message).humanRequestAnswer).toMatchObject({ requestId: request.id, scope, answer: { submissionId: answer.submissionId, answers: answer.answers } });
      const replay = await post("answer", answer);
      expect(replay.status, replay.body).toBe(200);
      expect((JSON.parse(replay.body) as { request: HumanRequest }).request.delivery).toEqual(answered.delivery);
      const retry = await post("continue", { revision: answered.revision, scopeKey: scope.key });
      expect(retry.status, retry.body).toBe(409);
      await services.humanRequests!.resumePending();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(prepareWorkspace).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(services.humanRequests!.list()[0]!.scope).toEqual(scope);
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(headSha);
      expect(await git(checkout, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
      expect(createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex")).toBe(sourceHash);
      expect(await fs.readFile(manifestPath)).toEqual(originalManifest);
    } finally {
      try { await app?.close(); }
      finally {
        for (const spy of spies.reverse()) spy.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  });
});
