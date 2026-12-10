import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { AgentAccountStore } from "../AgentAccountStore.js";
import { LifecycleAccountCredentialMutations } from "../LifecycleAccountCredentialMutations.js";
import { LifecycleRuntime } from "../../lifecycle/LifecycleRuntime.js";
import { OriginalApplicationDependencyClient } from "../../../../../scripts/release/application-dependency-channel.mjs";
import type { RoleAllocation } from "../../../../../scripts/release/role-launches.mjs";
import { JsonStateFile } from "../../jsonStateFile.js";
import { LifecyclePlannerExecutions, PlannerPreparation } from "../LifecyclePlannerExecutions.js";
import { VoiceController } from "../../voice/VoiceController.js";
import { SessionStore } from "../../sessionStore.js";
import { PluginRegistry } from "../../pluginRegistry.js";
import { PathPolicy } from "../../pathPolicy.js";
import { TabContextService } from "../../context/TabContextService.js";
import type { PlannerRequest } from "../PlannerExecution.js";

process.once("message", async (message: { allocation: RoleAllocation; execution: { identity: string } }) => {
  try {
    const { allocation } = message;
    const client = OriginalApplicationDependencyClient.receive(allocation);
    const binding = { generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7) };
    const runtime = new LifecycleRuntime({ ...binding, readSelection: () => ({ lifecycle: binding, web: binding }),
      settle: async () => { throw new Error("No lifecycle handoff is provided by this source fixture."); },
      assertOwnership: () => client.assertCurrent(), applicationDependencies: client });
    const dataDir = process.env.CLOUDX_DATA_DIR!;
    const accountEnvironment: NodeJS.ProcessEnv = { HOME: dataDir };
    const accounts = new AgentAccountStore(dataDir, accountEnvironment, { credentialWriterRuntime: runtime });
    let forgedClientRefused = false;
    try { new LifecycleAccountCredentialMutations(accounts, runtime, Object.create(OriginalApplicationDependencyClient.prototype)); }
    catch { forgedClientRefused = true; }
    const dataAbsentBeforeBinding = await fs.stat(dataDir).then(() => false, error => error.code === "ENOENT");
    let forgedOwnerRefused = false;
    try { accounts.bindCredentialMutations(Object.create(LifecycleAccountCredentialMutations.prototype)); } catch { forgedOwnerRefused = true; }
    runtime.ownAccountCredentialMutations(accounts);
    runtime.ownPlannerExecutions(accounts);
    const plannerPassiveNoIO = await fs.stat(dataDir).then(() => false, error => error.code === "ENOENT");
    let plannerRepeatedBindingRefused = false;
    try { runtime.ownPlannerExecutions(accounts); } catch { plannerRepeatedBindingRefused = true; }
    let forgedPlannerOwnerRefused = false;
    try { accounts.bindPlannerExecutions(Object.create(LifecyclePlannerExecutions.prototype)); } catch { forgedPlannerOwnerRefused = true; }
    let hiddenUntilRetirement = false;
    let pendingHomeRefused = false;
    process.on("message", (message: { type: string }) => {
      if (message.type !== "fixture-check-hidden") return;
      void accounts.list().then(async visible => {
        hiddenUntilRetirement = visible.length === 0;
        const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
        try { accounts.home(document.credentialWriters[0].pendingAccount); }
        catch { pendingHomeRefused = true; }
        process.send!({ type: "fixture-hidden-checked" });
      });
    });
    let repeatedBindingRefused = false;
    try { runtime.ownAccountCredentialMutations(accounts); } catch { repeatedBindingRefused = true; }
    const server = http.createServer(async (request, response) => {
      if (request.url === "/internal/lifecycle") {
        response.end(JSON.stringify(runtime.identity()));
        return;
      }
      if (request.url === "/fixture-stop") {
        response.end("stopped");
        server.close(() => process.disconnect!());
        return;
      }
      if (!request.url?.startsWith("/fixture-run")) { response.writeHead(404).end(); return; }
      try {
        await runtime.openAdmission();
        const mode = new URL(request.url, "http://fixture").searchParams.get("mode");
        if (mode?.startsWith("create-")) {
          let account: Awaited<ReturnType<AgentAccountStore["create"]>> | undefined;
          let failure: string | undefined;
          const originalCheckpoint = JsonStateFile.prototype.readAndSync;
          if (mode === "create-checkpoint") JsonStateFile.prototype.readAndSync = async () => { throw new Error("Original pending checkpoint failed."); };
          if (mode === "create-effect-checkpoint") JsonStateFile.prototype.readAndSync = async function<T>(maximum: number, parse: (value: unknown) => T): Promise<T> {
            const readOriginalCheckpoint = originalCheckpoint.bind(this);
            const value = await readOriginalCheckpoint<T>(maximum, parse);
            if (value && typeof value === "object" && "credentialWriters" in value && Array.isArray(value.credentialWriters) &&
                value.credentialWriters.some(writer => writer?.pendingAccount?.loggedIn))
              throw new Error("Original post-effect credential checkpoint failed.");
            return value;
          };
          if (mode === "create-policy-conflict") accountEnvironment.ANTHROPIC_CUSTOM_HEADERS = "Authorization: synthetic-source-conflict";
          try { account = await accounts.create({ providerId: "claude", kind: "api-key", label: "Original Claude key", apiKey: "fixture-private-api-key" }); }
          catch (error) { failure = error instanceof Error ? error.message : "Original creation failed."; }
          JsonStateFile.prototype.readAndSync = originalCheckpoint;
          const documentExists = await fs.stat(path.join(dataDir, "agent-accounts.json")).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; });
          const document = documentExists ? JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8")) : undefined;
          let nextWriterJoined = false;
          let checkpointSucceeded = false;
          let secretInPolicy = false;
          const visible = documentExists ? await accounts.list() : undefined;
          let source;
          let preparation;
          let plannerFailure;
          let replayedRequestRefused = false;
          let forgedPreparationRefused = false;
          let forgedRequestOwnerRefused = false;
          if (account && mode?.startsWith("create-planner")) {
            try { accounts.bindPlannerRequests({ assertPlannerRequest: () => {} }); } catch { forgedRequestOwnerRefused = true; }
            const model = "claude-sonnet-4-5";
            const view = await accounts.configuredPlannerAccounts(model);
            if (mode === "create-planner-drift") await fs.appendFile(path.join(dataDir, "agent-accounts", "claude", account.id, ".cloudx-api-key"), "changed");
            let request: PlannerRequest | undefined;
            const sessions = new SessionStore(new PluginRegistry(), new PathPolicy([dataDir]), new TabContextService(dataDir));
            const voice = new VoiceController(sessions, { plan: async input => {
              request = input.plannerRequest;
              if (!request) throw new Error("The actual voice request is unavailable.");
              const operation = { kind: "voice-plan" as const, model, promptDigest: `sha256:${"a".repeat(64)}`, schemaDigest: `sha256:${"b".repeat(64)}` };
              const original = await accounts.preparePlannerExecution(mode === "create-planner-forged" ? { ...request } : request, operation);
              const observation = original.describe();
              source = observation.source;
              preparation = observation;
              try { PlannerPreparation.assertOriginal(Object.create(PlannerPreparation.prototype)); } catch { forgedPreparationRefused = true; }
              throw new Error("Original native policy qualification is not available; no final plan was admitted.");
            } }, { context: async () => ({}) }, undefined, {}, { accounts, model: () => model, runtime });
            try { await voice.handleTranscript("fixture planner source", undefined, undefined, { plannerAccountId: account.id, plannerAccountRevision: view.revision }); }
            catch (error) { plannerFailure = error instanceof Error ? error.message : "Original planner preparation failed."; }
            if (request) { try { accounts.assertPlannerRequest(request, request.execution); } catch { replayedRequestRefused = true; } }
            await voice.dispose();
            await sessions.dispose();
          }
          if (account && mode === "create-success") {
            secretInPolicy = (await fs.readFile(path.join(dataDir, "agent-accounts", "claude", account.id, ".cloudx-account-policy", "settings.json"), "utf8")).includes("fixture-private-api-key");
            await accounts.withCredentialWriter(account.id, undefined, async () => { nextWriterJoined = true; });
            const checkpoint = await accounts.closeAccountPersistence();
            checkpointSucceeded = accounts.readAccountDocumentCheckpoint(checkpoint).credentialWriters?.length === 0;
          }
          const accountId = account?.id ?? document?.credentialWriters[0]?.accountId;
          const homeExists = await fs.stat(path.join(dataDir, "agent-accounts", "claude", ...(accountId ? [accountId] : []))).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; });
          response.end(JSON.stringify({ accountId, account, failure, document, homeExists,
            source, preparation, plannerFailure, replayedRequestRefused, forgedPreparationRefused, forgedPlannerOwnerRefused, forgedRequestOwnerRefused,
            plannerPassiveNoIO, plannerRepeatedBindingRefused,
            hiddenUntilRetirement, pendingHomeRefused, nextWriterJoined, checkpointSucceeded, secretInPolicy, visible,
            pid: process.pid, parentPid: process.ppid, nativeIpc: process.connected === true }));
          return;
        }
        const account = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original unlaunched account" });
        const home = path.join(dataDir, "agent-accounts", "codex", account.id);
        if (mode === "exposed") accounts.home(account);
        if (mode === "contents") await fs.writeFile(path.join(home, "untracked"), "untracked");
        if (mode === "replacement") { await fs.rename(home, `${home}.original`); await fs.mkdir(home, { mode: 0o700 }); }
        if (mode === "legacy") {
          const stored = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
          delete stored.credentialWriters;
          await fs.writeFile(path.join(dataDir, "agent-accounts.json"), JSON.stringify(stored));
        }
        if (mode === "old-hold") {
          await new Promise<void>(resolve => {
            process.once("message", () => resolve());
            process.send!({ type: "fixture-old-hold", accountId: account.id });
          });
        }
        const originalCheckpoint = JsonStateFile.prototype.readAndSync;
        if (mode === "checkpoint") JsonStateFile.prototype.readAndSync = async () => { throw new Error("Original account checkpoint failed."); };
        if (mode === "effect-checkpoint") {
          let checkpoints = 0;
          JsonStateFile.prototype.readAndSync = async function(...args) {
            if (++checkpoints === 5) throw new Error("Original post-effect account checkpoint failed.");
            return Reflect.apply(originalCheckpoint, this, args);
          };
        }
        let failure: string | undefined;
        try { await accounts.delete(account.id); } catch (error) { failure = error instanceof Error ? error.message : String(error); }
        JsonStateFile.prototype.readAndSync = originalCheckpoint;
        const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
        const homeExists = await fs.stat(home).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; });
        let checkpointSucceeded = false;
        if (!failure) {
          const checkpoint = await accounts.closeAccountPersistence();
          checkpointSucceeded = accounts.readAccountDocumentCheckpoint(checkpoint).credentialWriters?.length === 0;
        }
        response.end(JSON.stringify({ accountId: account.id, failure, document, homeExists, checkpointSucceeded,
          forgedClientRefused, repeatedBindingRefused, forgedOwnerRefused, dataAbsentBeforeBinding,
          pid: process.pid, parentPid: process.ppid, nativeIpc: process.connected === true }));
      } catch (error) { response.writeHead(500).end(String(error instanceof Error ? error.stack : error)); }
    });
    process.once("disconnect", () => server.close());
    await new Promise<void>(resolve => server.listen(allocation.endpoint, resolve));
    await fs.chmod(allocation.endpoint, 0o600);
    process.on("message", (command: { type: string; allocationDigest: string }) => {
      if (command.type === "cloudx-role-admit") process.send!({ type: "cloudx-role-admitted", allocationDigest: allocation.allocationDigest, instanceId: runtime.identity().instanceId });
    });
    process.send!({ type: "cloudx-role-ready", allocationDigest: allocation.allocationDigest, endpoint: allocation.endpoint,
      instanceId: runtime.identity().instanceId, pid: process.pid, processIdentity: message.execution.identity });
  } catch (error) { process.stderr.write(String(error instanceof Error ? error.stack : error)); process.exitCode = 1; process.disconnect!(); }
});
