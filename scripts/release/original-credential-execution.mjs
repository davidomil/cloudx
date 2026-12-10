import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { readCredentialEvidence } from "./original-credential-program.mjs";
import { readCredentialEnvironmentFile } from "./credential-mutations.mjs";
import { mutationLimits } from "./mutation-allocation-ledger.mjs";

const original = Symbol("original credential execution");
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join() === [...keys].sort().join();
const fileIdentity = info => [info.dev, info.ino, info.uid, info.mode, info.nlink, info.size, info.mtimeNs, info.ctimeNs].map(String).join(":");

function launchEnvironment(bytes) {
  let payload;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("The original private launch-environment file is invalid."); }
  assert(closed(payload, ["schema", "environment"]) && payload.schema === 1 && payload.environment &&
    Object.getPrototypeOf(payload.environment) === Object.prototype &&
    Object.entries(payload.environment).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string" && !value.includes("\0")),
  "The original private launch environment must be a bounded string-valued map.");
  return payload.environment;
}

export class OriginalCredentialExecution {
  #binding;
  #directory;
  #identity;
  #completed = false;
  #environmentAttempted = false;
  #environment;

  constructor(token, binding, directory, identity) {
    assert(token === original && Object.getPrototypeOf(this) === OriginalCredentialExecution.prototype, "Use the original parent credential execution allocation.");
    this.#binding = binding;
    this.#directory = directory;
    this.#identity = identity;
  }

  static async reserve(dataDir, execution) {
    assert(path.isAbsolute(dataDir) && path.normalize(dataDir) === dataDir && await fs.realpath(dataDir) === dataDir,
      "The original lifecycle credential data directory is required.");
    const root = path.join(dataDir, "account-credential-executions");
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    assert(await fs.realpath(root) === root, "Credential execution roots cannot contain links.");
    const parent = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const parentIdentity = await parent.stat({ bigint: true });
      assert(parentIdentity.uid === BigInt(process.getuid()) && !(parentIdentity.mode & 0o077n), "Credential execution roots must be private and owned.");
      const executionId = randomUUID();
      const anchored = `/proc/self/fd/${parent.fd}/${executionId}`;
      await fs.mkdir(anchored, { mode: 0o700 });
      const directory = await fs.open(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
        await parent.sync();
        return new OriginalCredentialExecution(original, {
          executionId, directory: path.join(root, executionId), bootId: execution.bootId, pidNamespace: execution.pidNamespace,
        }, directory, await directory.stat({ bigint: true }));
      } catch (error) { await directory.close(); throw error; }
    } finally { await parent.close(); }
  }

  binding() { return structuredClone(this.#binding); }

  async describeDirectory() {
    assert(!this.#completed, "The original completed credential execution cannot issue another directory observation.");
    assert(await fs.realpath(this.#binding.directory) === this.#binding.directory,
      "The original credential execution directory contains a link.");
    const retained = await this.#directory.stat({ bigint: true });
    const named = await fs.lstat(this.#binding.directory, { bigint: true });
    assert(retained.isDirectory() && named.isDirectory() && retained.nlink > 0n &&
      ["dev", "ino", "uid", "mode", "birthtimeNs"].every(key => retained[key] === this.#identity[key] && named[key] === retained[key]),
    "The original retained credential execution directory changed.");
    return Object.freeze({ device: String(retained.dev), inode: String(retained.ino), uid: Number(retained.uid), mode: Number(retained.mode & 0o7777n) });
  }

  async captureLaunchEnvironment() {
    assert(!this.#completed && !this.#environmentAttempted, "The original launch environment can be captured exactly once.");
    this.#environmentAttempted = true;
    await this.describeDirectory();
    const name = `/proc/self/fd/${this.#directory.fd}/launch-environment.json`;
    const handle = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat({ bigint: true });
      assert(info.isFile() && info.nlink === 1n && info.uid === this.#identity.uid && (info.mode & 0o7777n) === 0o600n,
        "The original launch-environment file must remain singly-linked, private and owned.");
      const evidence = await readCredentialEvidence(name, mutationLimits.allocationBytes);
      launchEnvironment(evidence.bytes);
      assert(fileIdentity(info) === evidence.identity, "The original launch-environment file changed before capture.");
      await handle.sync();
      await this.#directory.sync();
      const description = readCredentialEnvironmentFile({ kind: "owned-launch-environment-v1", basename: "launch-environment.json",
        identity: { device: String(info.dev), inode: String(info.ino), uid: Number(info.uid), mode: 0o600, size: String(info.size), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs) } });
      this.#environment = { handle, identity: evidence.identity, description };
      await this.assertLaunchEnvironmentCurrent();
      return structuredClone(description);
    } catch (error) {
      this.#environment = undefined;
      await handle.close();
      throw error;
    }
  }

  async assertLaunchEnvironmentCurrent() {
    assert(!this.#completed && this.#environment, "The original retained launch-environment observation is required.");
    await this.describeDirectory();
    const retained = await this.#environment.handle.stat({ bigint: true });
    const named = await fs.lstat(`/proc/self/fd/${this.#directory.fd}/launch-environment.json`, { bigint: true });
    assert(fileIdentity(retained) === this.#environment.identity && fileIdentity(named) === this.#environment.identity,
      "The original launch-environment file changed; retain execution custody.");
  }

  async readLaunchEnvironment() {
    await this.assertLaunchEnvironmentCurrent();
    const evidence = await readCredentialEvidence(`/proc/self/fd/${this.#directory.fd}/launch-environment.json`, mutationLimits.allocationBytes);
    assert(evidence.identity === this.#environment.identity, "The original launch-environment file changed during its private read.");
    const environment = launchEnvironment(evidence.bytes);
    await this.assertLaunchEnvironmentCurrent();
    return environment;
  }

  async observe() {
    assert(!this.#completed, "Original credential completion cannot be replayed.");
    if (this.#environment) await this.assertLaunchEnvironmentCurrent();
    const current = await fs.lstat(this.#binding.directory, { bigint: true });
    assert(current.isDirectory() && current.dev === this.#identity.dev && current.ino === this.#identity.ino &&
      current.uid === this.#identity.uid && current.mode === this.#identity.mode, "The original credential execution directory changed.");
    let ready, complete;
    try {
      ready = JSON.parse((await readCredentialEvidence(`/proc/self/fd/${this.#directory.fd}/ready.json`)).bytes.toString("utf8"));
      complete = JSON.parse((await readCredentialEvidence(`/proc/self/fd/${this.#directory.fd}/complete.json`)).bytes.toString("utf8"));
    } catch { throw new Error("Original credential helper receipts are unavailable or invalid; retain execution custody."); }
    const fields = ["pid", "executionId", "bootId", "pidNamespace", "started"];
    assert(closed(ready, fields) && closed(complete, [...fields, "exitCode", ...(complete.signal === undefined ? [] : ["signal"])]) &&
      Number.isSafeInteger(ready.pid) && ready.pid > 1 &&
      ready.executionId === this.#binding.executionId && ready.bootId === this.#binding.bootId && ready.pidNamespace === this.#binding.pidNamespace &&
      typeof ready.started === "string" && /^\d+$/.test(ready.started) && fields.every(field => ready[field] === complete[field]) &&
      Number.isInteger(complete.exitCode) && complete.exitCode >= 0 && complete.exitCode <= 255 &&
      (complete.signal === undefined || complete.exitCode === 0 && Number.isInteger(complete.signal) && complete.signal > 0 && complete.signal <= 64),
    "Original credential helper receipts do not prove this enrolled child completed.");
    try {
      const fields = (await fs.readFile(`/proc/${ready.pid}/stat`, "utf8")).split(") ").at(-1).split(" ");
      assert(fields[19] !== ready.started, "The enrolled credential supervisor has not exited.");
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    await this.#directory.sync();
    const named = await fs.lstat(this.#binding.directory, { bigint: true });
    assert(named.dev === current.dev && named.ino === current.ino, "Credential completion directory was replaced.");
    if (this.#environment) await this.#environment.handle.close();
    await this.#directory.close();
    this.#completed = true;
    return { ready, complete, receiptDigest: `sha256:${createHash("sha256").update(canonicalJson({ ready, complete })).digest("hex")}` };
  }
}
