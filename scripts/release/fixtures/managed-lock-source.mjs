import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { fileURLToPath } from "node:url";
import { processFacts } from "./managed-placement-source.mjs";

export async function managedLockActor(facts, child) {
  const self = facts.get(process.pid);
  const actor = Object.assign(new EventEmitter(), {
    pid: self.pid,
    ppid: self.parentPID,
    connected: true,
    channel: Object.freeze({ kind: "modeled-original-ipc" }),
    platform: "linux",
    getuid: () => process.getuid(),
    send: (_message, done) => done?.(),
  });
  const servers = [];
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
  const modeledNet = {
    Server,
    createServer() {
      const server = new Server();
      servers.push(server);
      return server;
    },
  };
  const modeledFs = {
    ...fs,
    async readlink(file, ...args) {
      const match = String(file).match(/^\/proc\/(\d+)\/ns\/pid$/);
      return match && facts.has(Number(match[1]))
        ? facts.get(Number(match[1])).pidNamespace
        : fs.readlink(file, ...args);
    },
  };
  const kernel = await import("../managed-host-kernel-io.mjs");
  const observeProcess = async (pid) => {
    if (!facts.has(pid)) throw Error("Unknown modeled kernel process");
    return structuredClone(facts.get(pid));
  };
  const io = {
    ...kernel.managedHostKernelIO,
    observeProcess,
    commandLine: async () => [process.execPath, "fixture-child", ""].join("\0"),
  };
  const modules = new Map();
  const base = new URL("../", import.meta.url);
  const allowed = new Set([
    "manifest.mjs",
    "indexed-records.mjs",
    "journal.mjs",
    "installation-lock.mjs",
    "systemd-managed-host-placement.mjs",
    "managed-host-bridge.mjs",
    "original-child.mjs",
  ]);
  async function moduleFor(specifier, parent = base.href) {
    const identifier = specifier.startsWith("node:")
      ? specifier
      : new URL(specifier, parent).href;
    if (modules.has(identifier)) return modules.get(identifier);
    const pending = (async () => {
      let values;
      if (identifier === "node:process") values = { default: actor };
      else if (identifier === "node:net")
        values = { default: modeledNet, ...modeledNet };
      else if (identifier === "node:fs/promises")
        values = { default: modeledFs, ...modeledFs };
      else if (identifier === "node:child_process")
        values = { ...(await import(identifier)), spawn: () => child };
      else if (identifier.endsWith("/process-identity.mjs"))
        values = {
          processIdentity: async (pid) => {
            const value = facts.get(pid);
            return value ? `${value.bootId}:${value.startTime}` : null;
          },
          isProcessIdentity: (value) =>
            typeof value === "string" && /^[a-f0-9-]{36}:\d+$/.test(value),
        };
      else if (identifier.endsWith("/managed-host-kernel-io.mjs"))
        values = {
          ...kernel,
          managedHostKernelIO: io,
          observeManagedProcess: observeProcess,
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
      if (
        !identifier.startsWith(base.href) ||
        !allowed.has(identifier.slice(base.href.length))
      )
        throw Error(`Unreviewed managed lock source import: ${identifier}`);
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
  return { actor, Server, servers, source, io };
}

export async function managedLockFacts() {
  const source = await processFacts();
  const manager = await processFacts(process.ppid);
  const target = {
    ...source,
    pid: source.pid + 385,
    parentPID: source.pid,
    startTime: String(BigInt(source.startTime) + 1n),
  };
  return new Map([
    [source.pid, source],
    [manager.pid, manager],
    [target.pid, target],
  ]);
}
