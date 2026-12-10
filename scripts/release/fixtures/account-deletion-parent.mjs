import fs, { constants } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { ReleaseJournal } from "../journal.mjs";
import { ArtifactStore } from "../artifact-store.mjs";
import { InstallationOwner } from "../release-owner.mjs";
import { OriginalRoleLaunches } from "../role-launches.mjs";
import { SystemdOriginalPlacement } from "../systemd-original-placement.mjs";
import { originalRolePlacementSource } from "./original-role-placement-source.mjs";
import { credentialRuntimeFixture } from "./credential-runtime.mjs";
import { manifestDigest } from "../manifest.mjs";

const [root, mode] = process.argv.slice(2);
const checkout = new URL("../../../", import.meta.url).pathname;
const digest = letter => `sha256:${letter.repeat(64)}`;
let child;
let childClosed;
let childOutput = "";
const commands = [];
let owner;
let originalDispatch;
let originalRole;
let originalLaunches;
let retirementWriter;
let retirementAccount;
let lastRetirement;
let lastSettlement;
let retirementCommitFailed = false;
let sourceReservedBeforeData = false;
const originalSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  if (!args[2]?.stdio?.includes("ipc")) return originalSpawn(...args);
  const options = { ...args[2], stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...args[2].env, NODE_OPTIONS: "--max-old-space-size=1536" } };
  child = originalSpawn(args[0], args[1], options);
  childClosed = once(child, "close");
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => { childOutput = (childOutput + bytes).slice(-65536); });
  const send = child.send.bind(child);
  child.send = (message, done) => {
    if (message.type === "cloudx-application-dependency-result" && message.result?.stage === "reserved" && mode.startsWith("create-"))
      sourceReservedBeforeData = !existsSync(path.join(root, "data"));
    if (message.type === "cloudx-application-dependency-result" && message.result?.stage === "reserved" && mode === "reserve-foreign-custody-reply")
      message.result.allocation.custodyId = "foreign-custody";
    if (message.type === "cloudx-application-dependency-result" && mode === "create-planner-dropped" && message.result?.stage === "source-retained") { done(null); return true; }
    if (message.type === "cloudx-application-dependency-result" && ["dropped-reply", "create-dropped-reply"].includes(mode) && message.result?.stage === "settled") { done(null); return true; }
    if (message.type === "cloudx-application-dependency-result" && ["retire-dropped-reply", "create-retire-dropped-reply"].includes(mode) && message.result?.stage === "retired") { done(null); return true; }
    if (message.type === "cloudx-application-dependency-result" && mode.startsWith("create-") && message.result?.stage === "begun") {
      void (async () => {
        if (mode === "create-foreign-program-reply") message.result.program.manifestDigest = digest("f");
        if (mode === "create-foreign-document-owner") {
          const file = path.join(root, "data", "agent-accounts.json");
          const document = JSON.parse(await fs.readFile(file, "utf8"));
          document.credentialWriterOwner.storeId = randomUUID();
          await fs.writeFile(file, JSON.stringify(document));
        }
        if (mode === "create-tampered-program") {
          const file = message.result.program.command;
          await fs.chmod(file, 0o755);
          await fs.appendFile(file, "changed");
          await fs.chmod(file, 0o555);
        }
        const proceed = message => {
          if (message.type !== "fixture-hidden-checked") return;
          child.off("message", proceed);
          send(messageReply, done);
        };
        const messageReply = message;
        child.on("message", proceed);
        send({ type: "fixture-check-hidden" }, () => {});
      })().catch(error => { process.stderr.write(error.message); child.disconnect(); });
      return true;
    }
    return send(message, done);
  };
  child.on("message", message => {
    if (message.type === "cloudx-application-dependencies" && ["begin-credential-mutation", "settle-credential-mutation"].includes(message.command.kind)) {
      const document = JSON.parse(readFileSync(path.join(root, "data", "agent-accounts.json"), "utf8"));
      retirementWriter = document.credentialWriters.find(writer => writer.id === message.command.mutation.mutationId);
      retirementAccount ??= document.accounts.find(account => account.id === message.command.mutation.accountId);
      if (message.command.kind === "settle-credential-mutation") lastSettlement = structuredClone(message.command);
    }
    if (message.type === "cloudx-application-dependencies" && message.command.kind === "retire-credential-mutation") {
      lastRetirement = structuredClone(message.command);
      if (["retire-missing-marker", "retire-changed-marker", "retire-foreign-owner", "retire-active-writer", "retire-visible-account"].includes(mode)) {
        const file = path.join(root, "data", "agent-accounts.json");
        const document = JSON.parse(readFileSync(file, "utf8"));
        if (mode === "retire-missing-marker") document.credentialRetirements = [];
        if (mode === "retire-changed-marker") document.credentialRetirements[0].allocation.nonce = randomUUID();
        if (mode === "retire-foreign-owner") document.credentialWriterOwner.storeId = randomUUID();
        if (mode === "retire-active-writer") document.credentialWriters.push(retirementWriter);
        if (mode === "retire-visible-account") document.accounts.push(retirementAccount);
        writeFileSync(file, JSON.stringify(document));
        message.command.documentDigest = `sha256:${createHash("sha256").update(JSON.stringify(document)).digest("hex")}`;
      }
    }
    if (mode === "create-foreign-settlement-owner" && message.type === "cloudx-application-dependencies" && message.command.kind === "settle-credential-mutation") {
      const file = path.join(root, "data", "agent-accounts.json");
      const document = JSON.parse(readFileSync(file, "utf8"));
      document.credentialWriterOwner.storeId = randomUUID();
      writeFileSync(file, JSON.stringify(document));
      message.command.checkpoint.documentDigest = `sha256:${createHash("sha256").update(JSON.stringify(document)).digest("hex")}`;
    }
    if (mode === "create-foreign-receipt" && message.type === "cloudx-application-dependencies" && message.command.kind === "complete-credential-execution") {
      const file = path.join(root, "data", "account-credential-executions", message.command.executionId, "complete.json");
      const receipt = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...receipt, executionId: randomUUID() }));
    }
    if (message.type === "cloudx-application-dependencies") commands.push(structuredClone(message.command));
    if (message.type === "fixture-old-hold") void owner.fenceAccountCredentialMutation(message.accountId, "login").then(() => child.send({ type: "fixture-continue" }));
  });
  return child;
};
syncBuiltinESMExports();
process.once("disconnect", () => { if (child?.connected) child.disconnect(); });

async function request(endpoint, target) {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath: endpoint, path: target }, response => {
      let text = "";
      response.on("data", bytes => { text += bytes; });
      response.on("end", () => response.statusCode === 200 ? resolve(text) : reject(new Error(text)));
    });
    request.on("error", reject);
  });
}

try {
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const runtimeFixture = mode.startsWith("create-") ? await credentialRuntimeFixture(root) : undefined;
  const store = runtimeFixture?.store ?? new ArtifactStore({ root: path.join(root, "artifacts") });
  const components = ["lifecycle", "node", "bootstrap"].map((id, index) => ({ id, digest: digest("abc"[index]),
    dependencies: id === "lifecycle" ? ["node", "bootstrap"] : [], files: [] }));
  for (const component of components) await fs.mkdir(store.componentPath(component.digest), { recursive: true });
  await fs.copyFile(process.execPath, path.join(store.componentPath(digest("b")), "node"), constants.COPYFILE_FICLONE);
  await fs.writeFile(path.join(store.componentPath(digest("c")), "bootstrap.mjs"),
    `import { register } from ${JSON.stringify(pathToFileURL(path.join(checkout, "node_modules/tsx/dist/esm/api/index.mjs")).href)};\n` +
    `const unregister = register({ tsconfig: ${JSON.stringify(path.join(checkout, "tsconfig.base.json"))} });\n` +
    `process.once("disconnect", () => { void unregister(); });\n` +
    `await import(${JSON.stringify(pathToFileURL(path.join(checkout, "apps/server/src/agents/fixtures/account-deletion-child.ts")).href)});\n`);
  const manifest = { ...(runtimeFixture?.manifest ?? {}), components: [...components, ...(runtimeFixture?.manifest.components ?? [])],
    entrypoints: { ...(runtimeFixture?.manifest.entrypoints ?? {}), lifecycle: { componentId: "lifecycle", path: "entry.mjs" }, node: { componentId: "node", path: "node" },
    "role-bootstrap": { componentId: "bootstrap", path: "bootstrap.mjs" } } };
  const selectedDigest = runtimeFixture ? manifestDigest(manifest) : digest("d");
  const endpoint = path.join(root, "lifecycle.sock");
  await journal.withTransaction(state => {
    state.active = { operationId: "update", generation: 2, manifestDigest: selectedDigest, components: manifest.components.map(component => component.digest),
      runtimes: { lifecycle: { generation: 2, manifestDigest: selectedDigest, componentDigest: digest("a") } } };
    state.operations.update = { id: "update", attempt: "original-attempt", stage: "committed", manifestDigest: selectedDigest, manifest };
    state.handoffs["original-bootstrap"] = { schema: 1, kind: "original-bootstrap", stage: "selection-committed", operationId: "update",
      attempt: "original-attempt", ownerHostInstanceId: "original-host", selected: structuredClone(state.active) };
  });
  if (mode === "capacity") await journal.withTransaction(state => {
    const allocations = Array.from({ length: 1024 }, (_value, index) => ({ mutationId: randomUUID(), accountId: `codex-capacity-${index}` }));
    state.handoffs["account-credential-mutations"] = { schema: 1, kind: "account-credential-mutations", allocations };
    for (const mutation of allocations) state.consumedSettlements[mutation.mutationId] = { purpose: "owned-credential-mutation", writer: { mutation } };
  });
  const bootId = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  const started = (await fs.readFile(`/proc/${process.pid}/stat`, "utf8")).split(") ").at(-1).split(" ")[19];
  const placementSource = originalRolePlacementSource({ bootId, processStarted: started });
  const originalRead = placementSource.io.readFile;
  placementSource.io.readFile = async file => {
    const actor = /^\/proc\/(\d+)\/stat$/.exec(file);
    if (actor && !placementSource.groups.has(Number(actor[1]))) {
      const pid = Number(actor[1]);
      const stat = await fs.readFile(file, "utf8");
      placementSource.groups.set(pid, "/system.slice/old.service");
      placementSource.starts.set(pid, stat.split(") ").at(-1).split(" ")[19]);
      placementSource.namespaces.set(pid, await fs.readlink(`/proc/${pid}/ns/pid`));
    }
    return originalRead(file);
  };
  placementSource.namespaces.set(process.pid, await fs.readlink("/proc/self/ns/pid"));
  const placement = new SystemdOriginalPlacement({ io: placementSource.io });
  store.has = async () => true;
  const launches = new OriginalRoleLaunches({ journal, store, placement, hostInstanceId: "original-host",
    configurations: { lifecycle: { endpoint, env: { CLOUDX_DATA_DIR: path.join(root, "data"), HOME: root } } } });
  owner = new InstallationOwner({ journal, store });
  owner.bindRoleLaunches(launches);
  originalDispatch = owner.dispatchAccountCredentialMutation.bind(owner);
  owner.dispatchAccountCredentialMutation = async (role, command, actualLaunches) => {
    originalRole = role;
    originalLaunches = actualLaunches;
    if (command.kind === "retire-credential-mutation" && ["create-retire-foreign-service", "create-retire-foreign-source"].includes(mode)) await journal.withTransaction(state => {
      if (mode === "create-retire-foreign-service") state.leases["foreign-account-writer"] = {
        kind: "unknown-account-writer", components: [...role.components], consumer: { accountId: command.mutation.accountId },
      };
      else state.leases[`planner-source:${command.mutation.mutationId}`].consumer.sourceRevision = digest("f");
    });
    if (command.kind === "retire-credential-mutation" && mode === "retire-tampered-ledger") await journal.withTransaction(state => {
      state.handoffs["original-mutation-allocations"].issuedThrough = "2";
    });
    if (command.kind === "retire-credential-mutation" && mode === "retire-commit-failure" && !retirementCommitFailed) {
      retirementCommitFailed = true;
      const originalTransaction = journal.withTransaction.bind(journal);
      journal.withTransaction = change => originalTransaction(async state => {
        await change(state);
        throw new Error("Original retirement commit was withheld.");
      });
      try { return await originalDispatch(role, command, actualLaunches); }
      finally { journal.withTransaction = originalTransaction; }
    }
    return originalDispatch(role, command, actualLaunches);
  };
  const ready = await launches.launch("update", "lifecycle");
  await journal.withTransaction(state => { state.handoffs["original-bootstrap"].stage = "ownership-committed"; });
  await launches.admit(ready.launchRef);
  if (mode === "inherited-ledger") await journal.withTransaction(state => {
    state.handoffs["original-mutation-allocations"] = { schema: 1, kind: "original-mutation-allocations",
      custodyId: "original-host", issuedThrough: "0", outstanding: [] };
  });
  if (mode.startsWith("capacity-")) {
    let controlledState = JSON.parse(JSON.stringify(await journal.read()));
    journal.read = async () => structuredClone(controlledState);
    journal.withTransaction = async change => {
      const next = structuredClone(controlledState);
      const result = await change(next);
      next.revision++;
      controlledState = next;
      return result;
    };
  }
  const result = JSON.parse(await request(endpoint, `/fixture-run?mode=${mode}`));
  let replayRefused = false;
  let changedAllocationRefused = false;
  let invalidOutstandingRefused = 0;
  let rollbackProofRefused;
  if (mode === "retire-replay") {
    try { await originalDispatch(originalRole, lastRetirement, originalLaunches); } catch { replayRefused = true; }
    try { await originalDispatch(originalRole, { ...lastRetirement, allocation: { ...lastRetirement.allocation, nonce: randomUUID() } }, originalLaunches); }
    catch { changedAllocationRefused = true; }
  }
  if (mode === "retire-commit-failure") {
    try { await originalDispatch(originalRole, { ...lastRetirement, documentDigest: digest("f") }, originalLaunches); }
    catch (error) { rollbackProofRefused = error.message; }
  }
  if (mode === "retire-checkpoint") {
    const document = JSON.parse(await fs.readFile(path.join(root, "data", "agent-accounts.json"), "utf8"));
    const { checkpoint: _checkpoint, ...scope } = lastSettlement;
    const command = { ...scope, kind: "retire-credential-mutation",
      documentDigest: `sha256:${createHash("sha256").update(JSON.stringify(document)).digest("hex")}` };
    for (const allocation of [{ ...command.allocation, nonce: randomUUID() }, { ...command.allocation, sequence: "2" },
      { ...command.allocation, custodyId: "foreign-custody" }]) {
      try { await originalDispatch(originalRole, { ...command, allocation }, originalLaunches); }
      catch { invalidOutstandingRefused++; }
    }
  }
  const state = await journal.read();
  let roleCurrent = false;
  try { launches.assertAccountCredentialWriter(state, originalRole); roleCurrent = true; } catch {}
  const remainingHomes = mode.startsWith("capacity-") ? await fs.readdir(path.join(root, "data", "agent-accounts", "codex")) : undefined;
  await request(endpoint, "/fixture-stop");
  await childClosed;
  const report = { type: "result", result, commands, handoff: state.handoffs[`account-authority:${result.accountId}`],
    sourceReservedBeforeData, replayRefused, changedAllocationRefused, invalidOutstandingRefused, remainingHomes, rollbackProofRefused, roleCurrent,
    plannerLedger: state.handoffs["planner-enrollments"],
    mutationLedger: state.handoffs["original-mutation-allocations"],
    credentialAuthorityCount: Object.keys(state.handoffs).filter(key => key.startsWith("account-authority:")).length,
    leases: Object.keys(state.leases), consumed: mode === "capacity" ? [] : Object.values(state.consumedSettlements),
    consumedCount: Object.keys(state.consumedSettlements).length, parentPid: process.pid };
  await new Promise((resolve, reject) => process.send(report, error => error ? reject(error) : resolve()));
} catch (error) {
  await new Promise((resolve, reject) => process.send({ type: "failure", message: `${error?.stack ?? error}\n${childOutput}` }, error => error ? reject(error) : resolve()));
  if (child?.connected) child.disconnect();
  await childClosed;
  process.exitCode = 1;
} finally {
  childProcess.spawn = originalSpawn;
  syncBuiltinESMExports();
  process.disconnect();
}
