import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assert, canonicalJson } from "./manifest.mjs";
import { readCredentialEvidence } from "./original-credential-program.mjs";

const original = Symbol("original credential execution");
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join() === [...keys].sort().join();

export class OriginalCredentialExecution {
  #binding;
  #directory;
  #identity;
  #completed = false;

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

  async observe() {
    assert(!this.#completed, "Original credential completion cannot be replayed.");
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
    await this.#directory.close();
    this.#completed = true;
    return { ready, complete, receiptDigest: `sha256:${createHash("sha256").update(canonicalJson({ ready, complete })).digest("hex")}` };
  }
}
