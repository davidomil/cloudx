import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { fileURLToPath } from "node:url";
import { createInertNet } from "./connected-channel-source.mjs";

/** Separate fixed-component module graphs. Process/net/manager I/O and import hooks are inert. */
export function retainedRoleActors({
  identity = (pid) => `11111111-1111-1111-1111-111111111111:${pid === 999 ? 10 : pid}`,
  pidNamespace = "pid:[304]",
} = {}) {
  const network = { sockets: [], servers: [], writes: [], options: {} };
  const tcp = createInertNet(network).default;
  const locks = [];
  class Server extends EventEmitter {
    listening = false;
    address() { return this.bound ?? null; }
    listen(address, ready) {
      this.bound = address;
      this.listening = true;
      if (address.startsWith("\0cloudx-install-host-")) locks.push(this);
      queueMicrotask(() => { this.emit("listening"); ready?.(); });
    }
    close(done) {
      this.listening = false;
      this.emit("close");
      done?.();
    }
  }
  const net = {
    ...tcp, Server,
    createServer: (options, connection) => {
      if (typeof options !== "function") return tcp.createServer(options, connection);
      const server = new Server();
      server.on("connection", options);
      return server;
    },
  };
  const sourceFs = {
    ...fs,
    readlink: async (file, ...args) => /^\/proc\/\d+\/ns\/pid$/.test(String(file))
      ? pidNamespace : fs.readlink(file, ...args),
  };
  const base = new URL("../", import.meta.url);
  const environments = new Map();
  const files = new Set([
    "manifest.mjs", "indexed-records.mjs", "journal.mjs", "installation-lock.mjs",
    "original-installer.mjs", "original-child.mjs", "original-channel.mjs",
    "role-launches.mjs", "role-custody.mjs", "role-bootstrap.mjs",
    "application-dependencies.mjs", "application-request.mjs",
    "application-dependency-channel.mjs",
    "credential-mutations.mjs", "original-credential-program.mjs", "original-credential-execution.mjs",
    "runtime-inventory.mjs", "credential-file-effect.mjs",
    "planner-executions.mjs", "original-planner-enrollments.mjs",
    "original-mutation-allocations.mjs", "mutation-allocation-ledger.mjs",
    "release-owner.mjs", "installation-host.mjs", "candidate-supervisor.mjs",
    "validation.mjs", "completion-proof.mjs", "provider-state.mjs",
    "systemd-candidate-manager.mjs", "artifact-store.mjs", "artifact-file.mjs", "runtime-compatibility.mjs",
    "attachment-custody.mjs", "catalog.mjs", "credential-login-publication.mjs",
    "managed-distribution-trust.mjs", "managed-host-bridge.mjs", "managed-host-installer.mjs",
    "managed-host-kernel-io.mjs", "managed-host-runtime.mjs", "managed-installation-directories.mjs",
    "managed-installation-host.mjs", "managed-program-environment.mjs", "managed-role-placement.mjs",
    "managed-role-startup-exchange.mjs", "managed-role-startup.mjs", "managed-startup-config.mjs", "managed-startup-seed.mjs",
    "native-self-scope.mjs", "original-broker-credential-programs.mjs", "original-placement-io.mjs",
    "systemd-managed-host-placement.mjs", "systemd-manager-io.mjs", "systemd-original-placement.mjs",
    "terminal-broker-observation.mjs",
    "managed-candidate-storage.mjs", "managed-candidate-profile.mjs", "managed-storage-observation.mjs",
  ]);
  const builtins = new Set([
    "node:crypto", "node:fs", "node:path", "node:sqlite", "node:url", "node:os",
    "node:util", "node:http", "node:https", "node:stream", "node:stream/promises", "node:async_hooks", "node:tls",
  ]);
  function actor(pid, ppid) {
    const parent = Object.assign(new EventEmitter(), {
      pid, ppid, connected: true, argv: [], platform: "linux", env: {}, channel: Object.freeze({}),
      getuid: () => process.getuid(),
      send: (_message, done) => done?.(),
    });
    environments.set(pid, parent.env);
    const dispatches = [];
    const modules = new Map();
    const entryFiles = new Set();
    async function moduleFor(specifier, from = base.href) {
      const identifier = specifier.startsWith("node:") || specifier === "tar"
        ? specifier : new URL(specifier, from).href;
      if (modules.has(identifier)) return modules.get(identifier);
      const pending = (async () => {
        let values;
        if (identifier === "node:process") values = { default: parent };
        else if (identifier === "node:net") values = { default: net, ...net };
        else if (identifier === "node:fs/promises") values = { default: sourceFs, ...sourceFs };
        else if (identifier === "node:module") values = {
          createRequire: () => () => { throw Error("Native and executable module loads are forbidden in this source fixture."); },
        };
        else if (identifier === "node:child_process") values = {
          spawn: (...args) => {
            const child = dispatches.shift();
            if (!child) throw Error("Unplanned inert original child dispatch.");
            child.command = args;
            const environment = environments.get(child.pid);
            if (!environment) throw Error("Unplanned inert original child environment.");
            Object.assign(environment, args[2]?.env);
            queueMicrotask(() => child.emit("spawn"));
            return child;
          },
          execFile: () => { throw Error("No process execution in this source fixture."); },
        };
        else if (identifier.endsWith("/process-identity.mjs")) values = {
          processIdentity: async (pid) => identity(pid),
          isProcessIdentity: (value) => typeof value === "string" && value.includes(":"),
        };
        else if (identifier.endsWith("/role-imports.mjs")) values = {
          installRoleImportBoundary: () => {},
        };
        else if (builtins.has(identifier) || identifier === "tar") values = await import(identifier);
        if (values) return new SyntheticModule(Object.keys(values), function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        }, { identifier });
        if (!(identifier.startsWith(base.href) && files.has(identifier.slice(base.href.length))) &&
            !entryFiles.has(identifier)) throw Error(`Unreviewed source import: ${identifier}`);
        return new SourceTextModule(readFileSync(fileURLToPath(identifier), "utf8"), {
          identifier,
          initializeImportMeta: (meta) => { meta.url = identifier; },
          importModuleDynamically: async (name, referencing) => {
            const imported = await moduleFor(name, referencing.identifier);
            if (imported.status === "unlinked") await imported.link(linker);
            if (imported.status === "linked") await imported.evaluate();
            return imported;
          },
        });
      })();
      modules.set(identifier, pending);
      return pending;
    }
    const linker = (name, referencing) => moduleFor(name, referencing.identifier);
    async function source(name) {
      const module = await moduleFor(`./${name}`);
      if (module.status === "unlinked") await module.link(linker);
      if (module.status === "linked") await module.evaluate();
      return module.namespace;
    }
    return { parent, dispatches, entryFiles, source };
  }
  function child(recipient) {
    const original = Object.assign(new EventEmitter(), {
      pid: recipient.parent.pid, connected: true, exitCode: null, signalCode: null, sends: [],
    });
    original.send = (message, handle, _options, done) => {
      if (typeof handle === "function") { done = handle; handle = undefined; }
      else if (typeof _options === "function") done = _options;
      original.sends.push({ message: structuredClone(message), handle });
      queueMicrotask(() => {
        recipient.parent.emit("message", structuredClone(message), handle);
        done?.();
      });
      return true;
    };
    recipient.parent.send = (message, done) => {
      queueMicrotask(() => { original.emit("message", structuredClone(message)); done?.(); });
      return true;
    };
    return original;
  }
  return { actor, child, identity, locks, network };
}
