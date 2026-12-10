import fs from "node:fs/promises";
import net from "node:net";
import process from "node:process";
import path from "node:path";
import * as url from "node:url";
import { SourceTextModule, SyntheticModule } from "node:vm";
import * as manifest from "../manifest.mjs";

const entry = url.fileURLToPath(new URL("../managed-bootstrap-entry.mjs", import.meta.url));
const socket = process.argv[2];
process.argv = [process.execPath, entry, socket];
const reference = { operationId: "inert-entry", attempt: "inert-attempt", transferId: "inert-transfer" };
const identity = { hostInstanceId: "inert-C" };
const transfer = { schema: 1, kind: "original-bootstrap", ...reference, stage: "helper-custody", deadlineMs: 2000,
  bootstrap: { topology: "managed-service-child" }, mutator: { epoch: 1, identity } };
const journal = { readExisting: read => read({ handoffs: { "original-bootstrap": transfer } }), assertOriginalMutator() {} };
const original = { custody: { identity }, reference, journal };
const listener = net.createServer();
let ready = false;
const host = {
  listen: () => new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(socket, resolve); }),
  async prepareManagedBootstrap() { transfer.stage = "ownership-committed"; },
  async completeManagedBootstrap() {
    throw Error(`INERT_FINAL_CHECKPOINT_FAILURE ready=${ready} listening=${listener.listening}`);
  },
};
const runtime = { bridge: () => ({
  async claimMain() {}, async restrictNotifications() {}, async waitParentRetirement() {}, async ready() { ready = true; },
}) };
const imports = new Map([
  ["node:process", { default: process }], ["node:path", { default: path }], ["node:url", url], ["./manifest.mjs", manifest],
  ["./bootstrap-entry.mjs", { runBootstrapHelper: async () => original }],
  ["./installation-lock.mjs", { takeReceivedInstallationJournal: () => journal }],
  ["./managed-startup-config.mjs", { ManagedStartupConfig: { read: async () => ({}) } }],
  ["./host.mjs", { createManagedReleaseHost: async () => ({ host, runtime }) }],
]);
const entryModule = new SourceTextModule(await fs.readFile(entry, "utf8"), {
  identifier: url.pathToFileURL(entry).href,
  initializeImportMeta: meta => { meta.url = url.pathToFileURL(entry).href; },
});
await entryModule.link(specifier => {
  const values = imports.get(specifier);
  if (!values) throw Error("Unexpected inert entry import: " + specifier);
  return new SyntheticModule(Object.keys(values), function () {
    for (const [name, value] of Object.entries(values)) this.setExport(name, value);
  });
});
await entryModule.evaluate();
