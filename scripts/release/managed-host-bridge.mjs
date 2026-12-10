import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { assert } from "./manifest.mjs";

const methods = ["observeSelf", "observeService", "claimMain", "restrictNotifications", "waitParentRetirement", "ready", "runtimeDependencies", "placeSelfScope", "observeSelfScope", "observeRoleScope"];
const identity = value => [value.dev, value.ino, value.mode, value.uid, value.size, value.mtimeNs, value.ctimeNs].map(String).join(":");
const require = createRequire(import.meta.url);

export class ManagedHostNativeBridge {
  #configuration;
  #loading;
  #failure;

  constructor(configuration) {
    this.#configuration = configuration && { ...configuration };
  }

  async #load() {
    this.#loading ??= this.#open();
    const loaded = await this.#loading;
    await loaded.abi.assertCurrent();
    assert(loaded.identity === identity(await fs.lstat(loaded.file, { bigint: true })),
      "Loaded native artifact changed; admission is revoked.");
    return loaded.native;
  }

  async #open() {
    const configuration = this.#configuration;
    assert(configuration && typeof configuration.verifyHostABI === "function",
      "Managed host native loading requires an explicit verified runtime dependency/HostABI boundary.");
    assert(Object.keys(configuration).sort().join() === "digest,file,verifyHostABI" &&
      typeof configuration.file === "string" && path.isAbsolute(configuration.file) && /^sha256:[a-f0-9]{64}$/.test(configuration.digest) && process.platform === "linux" &&
      Number(process.versions.napi) >= 8 && !["LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT"].some(name => process.env[name]),
    "Managed host native artifact, Node-API or loader environment is unsupported.");
    const { file, digest } = configuration;
    assert(await fs.realpath(file) === file, "Managed host native artifact path must be canonical.");
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat({ bigint: true });
      assert(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid()) && before.size > 0n && before.size <= 16n * 1024n ** 2n &&
        (before.mode & 0o222n) === 0n, "Managed host native artifact must be a bounded owned immutable file.");
      const bytes = await handle.readFile();
      assert(bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) &&
        `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest,
      "Managed host native artifact bytes differ from approval.");
      const abi = await configuration.verifyHostABI({ file, digest, platform: process.platform,
        architecture: process.arch, nodeApi: 8, dependencies: ["libsystemd.so.0", "libc.so.6"] });
      assert(abi && typeof abi.verifyLoaded === "function" && typeof abi.assertCurrent === "function",
        "HostABI verification must retain actual loaded-library verification and currentness authority.");
      await abi.assertCurrent();
      assert(identity(before) === identity(await handle.stat({ bigint: true })) &&
        identity(before) === identity(await fs.lstat(file, { bigint: true })), "Native artifact changed before load.");
      const native = require(file);
      assert(native.contract === "cloudx-managed-host-bridge-v2" && methods.every(name => typeof native[name] === "function") &&
        Reflect.ownKeys(native).every(name => name === "contract" || methods.includes(name)),
      "Managed host native export contract is foreign.");
      await abi.verifyLoaded(native.runtimeDependencies());
      await abi.assertCurrent();
      assert(identity(before) === identity(await handle.stat({ bigint: true })) &&
        identity(before) === identity(await fs.lstat(file, { bigint: true })), "Native artifact changed during load.");
      return { native, abi, file, identity: identity(before) };
    } finally { await handle.close(); }
  }

  async #call(method, args) {
    assert(args.length === 0, "Managed host bridge operations are self-only and take no arguments.");
    return this.#invoke(method, []);
  }

  async #invoke(method, args) {
    if (this.#failure) throw this.#failure.reason;
    try {
      const native = await this.#load();
      return await native[method](...args);
    } catch (reason) {
      this.#failure ??= { reason };
      throw this.#failure.reason;
    }
  }

  observeSelf(...args) { return this.#call("observeSelf", args); }
  observeService(...args) { return this.#call("observeService", args); }
  claimMain(...args) { return this.#call("claimMain", args); }
  restrictNotifications(...args) { return this.#call("restrictNotifications", args); }
  waitParentRetirement(...args) { return this.#call("waitParentRetirement", args); }
  ready(...args) { return this.#call("ready", args); }
  async #scopeRequest(method, args) {
    const input = args[0];
    assert(args.length === 1 && input && Reflect.ownKeys(input).sort().join() === "allocationId,role" &&
      typeof input.allocationId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.allocationId) &&
      ["web", "lifecycle", "broker"].includes(input.role), "Self scope placement requires its closed allocation identity and role, never caller PIDs or properties.");
    return this.#invoke(method, [{ allocationId: input.allocationId, role: input.role }]);
  }
  placeSelfScope(...args) { return this.#scopeRequest("placeSelfScope", args); }
  observeRoleScope(...args) { return this.#scopeRequest("observeRoleScope", args); }
  observeSelfScope(...args) { return this.#call("observeSelfScope", args); }
}
