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
        if (mode === "capacity-return") {
          const originalBegin = LifecycleAccountCredentialMutations.prototype.begin;
          const held: { proceed(): void; withhold(): void }[] = [];
          let began: () => void;
          LifecycleAccountCredentialMutations.prototype.begin = async function(...args) {
            if (held.length < 7) await new Promise<void>((resolve, reject) => {
              held.push({ proceed: resolve, withhold: () => reject(new Error("Original pending begin remains withheld.")) });
              began();
            });
            return Reflect.apply(originalBegin, this, args);
          };
          const pending: Promise<{ complete: boolean; failure?: string }>[] = [];
          for (let iteration = 0; iteration < 7; iteration++) {
            const account = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original concurrent allocation" });
            const observed = new Promise<void>(resolve => { began = resolve; });
            pending.push(accounts.delete(account.id).then(() => ({ complete: true }), error => ({ complete: false, failure: error.message })));
            await observed;
          }
          let refusal;
          const refused = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original refused intent" });
          try { await accounts.delete(refused.id); }
          catch (error) { refusal = error instanceof Error ? error.message : "Original new intent was refused."; }
          held[0].proceed();
          const originalResult = await pending[0];
          let completedNew = false;
          const next = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original different new intent" });
          try { await accounts.delete(next.id); completedNew = true; } catch {}
          for (const waiting of held.slice(1)) waiting.withhold();
          await Promise.all(pending);
          LifecycleAccountCredentialMutations.prototype.begin = originalBegin;
          const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
          response.end(JSON.stringify({ refusal, completedOriginal: originalResult.complete, originalFailure: originalResult.failure, completedNew, document, pid: process.pid,
            parentPid: process.ppid, nativeIpc: process.connected === true }));
          return;
        }
        if (mode?.startsWith("capacity-")) {
          let completed = 0;
          let retained = 0;
          let failure: string | undefined;
          const originalRetire = LifecycleAccountCredentialMutations.prototype.retire;
          const originalBegin = LifecycleAccountCredentialMutations.prototype.begin;
          if (mode === "capacity-oldest") LifecycleAccountCredentialMutations.prototype.retire = async function(...args) {
            if (!retained) { retained++; throw new Error("Original retirement dispatch was withheld."); }
            return Reflect.apply(originalRetire, this, args);
          };
          if (mode === "capacity-concurrent") LifecycleAccountCredentialMutations.prototype.begin = async () => {
            retained++;
            throw new Error("Original pre-effect begin dispatch was withheld.");
          };
          if (mode === "capacity-count") LifecycleAccountCredentialMutations.prototype.retire = async () => {
            retained++;
            throw new Error("Original completed retirement remains withheld.");
          };
          try {
            const count = mode === "capacity-count" ? 1025 : mode === "capacity-concurrent" ? 8 : mode === "capacity-oldest" ? 2051 : 2050;
            for (let iteration = 0; iteration < count; iteration++) {
              const account = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original capacity account" });
              try { await accounts.delete(account.id); completed++; }
              catch (error) {
                if ((mode === "capacity-oldest" && iteration === 0) || (mode === "capacity-concurrent" && iteration < 7) ||
                  (mode === "capacity-count" && iteration < 1024)) continue;
                throw error;
              }
            }
          } catch (error) { failure = error instanceof Error ? error.message : "Original capacity operation failed."; }
          LifecycleAccountCredentialMutations.prototype.retire = originalRetire;
          LifecycleAccountCredentialMutations.prototype.begin = originalBegin;
          let checkpointSucceeded = false;
          if (!failure && mode === "capacity-sequential") {
            const checkpoint = await accounts.closeAccountPersistence();
            checkpointSucceeded = accounts.readAccountDocumentCheckpoint(checkpoint).credentialWriters?.length === 0;
          }
          const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
          response.end(JSON.stringify({ completed, retained, failure, document, checkpointSucceeded, pid: process.pid,
            parentPid: process.ppid, nativeIpc: process.connected === true }));
          return;
        }
        if (mode === "create-source-capacity") {
          const failures: string[] = [];
          const originalCheckpoint = JsonStateFile.prototype.readAndSync;
          const originalDiscard = AgentAccountStore.prototype.discardUnadmittedCredentialMutation;
          let discarded = 0;
          let discardReplaysRefused = 0;
          let forgedOwnersRefused = 0;
          AgentAccountStore.prototype.discardUnadmittedCredentialMutation = function(...args) {
            try { originalDiscard.call(this, args[0], Object.create(LifecycleAccountCredentialMutations.prototype)); }
            catch { forgedOwnersRefused++; }
            const result = Reflect.apply(originalDiscard, this, args);
            discarded++;
            try { Reflect.apply(originalDiscard, this, args); }
            catch { discardReplaysRefused++; }
            return result;
          };
          JsonStateFile.prototype.readAndSync = async () => { throw new Error("Original pending checkpoint was withheld."); };
          for (let iteration = 0; iteration < 75; iteration++) {
            try { await accounts.create({ providerId: "claude", kind: "api-key", label: "Original capacity source", apiKey: "fixture-private-api-key" }); }
            catch (error) { failures.push(error instanceof Error ? error.message : "Original source reservation failed."); }
          }
          JsonStateFile.prototype.readAndSync = originalCheckpoint;
          AgentAccountStore.prototype.discardUnadmittedCredentialMutation = originalDiscard;
          const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
          const homesExist = await fs.stat(path.join(dataDir, "agent-accounts", "claude")).then(() => true, error => {
            if (error.code !== "ENOENT") throw error;
            return false;
          });
          const localCredentialGates = [...Reflect.get(accounts, "contextGates").values()].filter(gate => gate.credentialMutation).length;
          response.end(JSON.stringify({ failures, document, homesExist, localCredentialGates, discarded, discardReplaysRefused, forgedOwnersRefused,
            pid: process.pid, parentPid: process.ppid, nativeIpc: process.connected === true }));
          return;
        }
        if (mode === "create-local-intent-capacity") {
          await accounts.create({ providerId: "codex", kind: "subscription", label: "Original unchanged account" });
          const failures: string[] = [];
          const originalRead = JsonStateFile.prototype.read;
          JsonStateFile.prototype.read = async () => { throw new Error("Original pre-effect account read was withheld."); };
          for (let iteration = 0; iteration < 75; iteration++) {
            try { await accounts.create({ providerId: "claude", kind: "api-key", label: "Original unknown intent", apiKey: "fixture-private-api-key" }); }
            catch (error) { failures.push(error instanceof Error ? error.message : "Original account intent failed."); }
          }
          JsonStateFile.prototype.read = originalRead;
          const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
          const localCredentialGates = [...Reflect.get(accounts, "contextGates").values()].filter(gate => gate.credentialMutation).length;
          const homesExist = await fs.stat(path.join(dataDir, "agent-accounts", "claude")).then(() => true, error => {
            if (error.code !== "ENOENT") throw error;
            return false;
          });
          response.end(JSON.stringify({ failures, document, homesExist, localCredentialGates, pid: process.pid, parentPid: process.ppid, nativeIpc: process.connected === true }));
          return;
        }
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
        if (mode === "retire-checkpoint") JsonStateFile.prototype.readAndSync = async function<T>(maximum: number, parse: (value: unknown) => T): Promise<T> {
          const readOriginalCheckpoint = originalCheckpoint.bind(this);
          const value = await readOriginalCheckpoint<T>(maximum, parse);
          if (value && typeof value === "object" && "credentialRetirements" in value && Array.isArray(value.credentialRetirements) && value.credentialRetirements.length)
            throw new Error("Original durable retirement checkpoint failed.");
          return value;
        };
        let failure: string | undefined;
        try { await accounts.delete(account.id); } catch (error) { failure = error instanceof Error ? error.message : String(error); }
        JsonStateFile.prototype.readAndSync = originalCheckpoint;
        let changedDocumentRefused = false;
        if (mode === "retire-missing-marker") {
          try { await accounts.create({ providerId: "codex", kind: "subscription", label: "Must not escape missing pending capacity" }); }
          catch { changedDocumentRefused = true; }
        }
        const document = JSON.parse(await fs.readFile(path.join(dataDir, "agent-accounts.json"), "utf8"));
        const homeExists = await fs.stat(home).then(() => true, error => { if (error.code !== "ENOENT") throw error; return false; });
        let checkpointSucceeded = false;
        if (!failure) {
          const checkpoint = await accounts.closeAccountPersistence();
          checkpointSucceeded = accounts.readAccountDocumentCheckpoint(checkpoint).credentialWriters?.length === 0;
        }
        response.end(JSON.stringify({ accountId: account.id, failure, document, homeExists, checkpointSucceeded, changedDocumentRefused,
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
