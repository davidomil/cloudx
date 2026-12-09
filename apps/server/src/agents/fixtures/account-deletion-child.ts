import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { AgentAccountStore } from "../AgentAccountStore.js";
import { LifecycleAccountCredentialMutations } from "../LifecycleAccountCredentialMutations.js";
import { LifecycleRuntime } from "../../lifecycle/LifecycleRuntime.js";
import { OriginalApplicationDependencyClient } from "../../../../../scripts/release/application-dependency-channel.mjs";
import type { RoleAllocation } from "../../../../../scripts/release/role-launches.mjs";
import { JsonStateFile } from "../../jsonStateFile.js";

process.once("message", async (message: { allocation: RoleAllocation; execution: { identity: string } }) => {
  try {
    const { allocation } = message;
    const client = OriginalApplicationDependencyClient.receive(allocation);
    const binding = { generation: String(allocation.generation), manifestDigest: allocation.manifestDigest.slice(7) };
    const runtime = new LifecycleRuntime({ ...binding, readSelection: () => ({ lifecycle: binding, web: binding }),
      settle: async () => { throw new Error("No lifecycle handoff is provided by this source fixture."); },
      assertOwnership: () => client.assertCurrent(), applicationDependencies: client });
    const dataDir = process.env.CLOUDX_DATA_DIR!;
    const accounts = new AgentAccountStore(dataDir, { HOME: dataDir }, { credentialWriterRuntime: runtime });
    let forgedClientRefused = false;
    try { new LifecycleAccountCredentialMutations(accounts, runtime, Object.create(OriginalApplicationDependencyClient.prototype)); }
    catch { forgedClientRefused = true; }
    const dataAbsentBeforeBinding = await fs.stat(dataDir).then(() => false, error => error.code === "ENOENT");
    let forgedOwnerRefused = false;
    try { accounts.bindCredentialMutations(Object.create(LifecycleAccountCredentialMutations.prototype)); } catch { forgedOwnerRefused = true; }
    runtime.ownAccountCredentialMutations(accounts);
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
        const account = await accounts.create({ providerId: "codex", kind: "subscription", label: "Original unlaunched account" });
        const home = path.join(dataDir, "agent-accounts", "codex", account.id);
        const mode = new URL(request.url, "http://fixture").searchParams.get("mode");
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
