import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { fileURLToPath } from "node:url";
import { originalInstallerPlacementSource } from "./original-installer-placement-source.mjs";

/** A fresh fixed-component module graph. It never dispatches IPC or opens a socket. */
export function lockActor() {
  const actor = Object.assign(new EventEmitter(), {
    pid: process.pid,
    ppid: process.pid,
    connected: true,
    platform: "linux",
    argv: [],
    getuid: () => process.getuid(),
    send: (_message, done) => done?.(),
  });
  const state = {
    namespace: "pid:[source]",
    identities: new Map(),
    servers: [],
  };
  class Server extends EventEmitter {
    listening = false;
    address() {
      return this.bound ?? null;
    }
    listen(address, ready) {
      this.bound = address;
      this.listening = true;
      queueMicrotask(() => {
        this.emit("listening");
        ready?.();
      });
    }
    close(done) {
      this.listening = false;
      this.emit("close");
      done?.();
    }
  }
  const net = {
    Server,
    createServer: () => {
      const server = new Server();
      state.servers.push(server);
      return server;
    },
  };
  const sourceFs = {
    ...fs,
    readlink: async (file, ...args) =>
      /^\/proc\/\d+\/ns\/pid$/.test(String(file))
        ? state.namespace
        : fs.readlink(file, ...args),
    realpath: async (...args) => {
      await state.beforeRealpath?.(...args);
      return fs.realpath(...args);
    },
  };
  const modules = new Map();
  const base = new URL("../", import.meta.url);
  const allowed = new Set([
    "manifest.mjs",
    "indexed-records.mjs",
    "journal.mjs",
    "installation-lock.mjs",
    "original-installer.mjs",
    "bootstrap-entry.mjs",
    "systemd-original-placement.mjs",
    "systemd-manager-io.mjs",
    "original-placement-io.mjs",
    "original-child.mjs",
  ]);
  async function moduleFor(specifier, parent = base.href) {
    const identifier = specifier.startsWith("node:")
      ? specifier
      : new URL(specifier, parent).href;
    if (modules.has(identifier)) return modules.get(identifier);
    // Cache the import promise too: two edges must share the same module instance.
    const pending = (async () => {
      let values;
      if (identifier === "node:process") values = { default: actor };
      else if (identifier === "node:net") values = { default: net, ...net };
      else if (identifier === "node:fs/promises")
        values = { default: sourceFs, ...sourceFs };
      else if (identifier.endsWith("/process-identity.mjs"))
        values = {
          processIdentity: async (pid) =>
            state.identities.get(pid) ??
            `11111111-1111-1111-1111-111111111111:${pid}`,
          isProcessIdentity: (value) =>
            typeof value === "string" && value.includes(":"),
        };
      else if (identifier.startsWith("node:"))
        values = await import(identifier);
      if (values)
        return new SyntheticModule(
          Object.keys(values),
          function () {
            for (const [key, value] of Object.entries(values))
              this.setExport(key, value);
          },
          { identifier },
        );
      const relative = identifier.slice(base.href.length);
      if (!identifier.startsWith(base.href) || !allowed.has(relative))
        throw Error(`Unreviewed source import: ${identifier}`);
      return new SourceTextModule(
        readFileSync(fileURLToPath(identifier), "utf8"),
        {
          identifier,
          initializeImportMeta: (meta) => {
            meta.url = identifier;
          },
          importModuleDynamically: async (name, referencing) => {
            const imported = await moduleFor(name, referencing.identifier);
            if (imported.status === "unlinked") await imported.link(linker);
            if (imported.status === "linked") await imported.evaluate();
            return imported;
          },
        },
      );
    })();
    modules.set(identifier, pending);
    return pending;
  }
  const linker = (specifier, referencing) =>
    moduleFor(specifier, referencing.identifier);
  async function source(name) {
    const module = await moduleFor(`./${name}`);
    if (module.status === "unlinked") await module.link(linker);
    if (module.status === "linked") await module.evaluate();
    return module.namespace;
  }
  async function placement() {
    const { SystemdOriginalPlacement } = await source("systemd-original-placement.mjs");
    const modeled = originalInstallerPlacementSource({
      pid: actor.pid, pidNamespace: state.namespace,
      identity: state.identities.get(actor.pid) ?? `11111111-1111-1111-1111-111111111111:${actor.pid}`,
    });
    return new SystemdOriginalPlacement({ io: modeled.io });
  }
  return { actor, state, Server, source, placement };
}
