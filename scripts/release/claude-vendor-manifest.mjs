import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { hashFile } from "./artifact-file.mjs";
import { assert, canonicalJson } from "./manifest.mjs";

const execute = promisify(execFile);
const primaryFingerprint = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE";
const repository = "https://downloads.claude.ai/claude-code-releases";
const platforms = new Set(["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl"]);
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).sort().join() === [...keys].sort().join();
const absolute = value => typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value;

async function requireTool(command) {
  assert(absolute(command) && await fs.realpath(command) === command, "Use an explicit canonical publisher verification tool.");
  const info = await fs.stat(command);
  assert(info.isFile() && [0, process.getuid()].includes(info.uid) && (info.mode & 0o022) === 0,
    "Publisher verification tools must be trusted, non-writable executables.");
  await fs.access(command, fs.constants.X_OK);
}

async function privateDirectory(directory) {
  assert(absolute(directory) && await fs.realpath(directory) === directory, "Verification scratch must be a canonical private directory.");
  const info = await fs.lstat(directory);
  assert(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o7777) === 0o700,
    "Verification scratch must be an owned mode0700 directory.");
  return info;
}

async function run(command, args) {
  return execute(command, args, { encoding: "utf8", timeout: 10000, maxBuffer: 64 * 1024, killSignal: "SIGKILL", windowsHide: true,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
}

export class ClaudeVendorManifest {
  #configuration;

  constructor(configuration) {
    assert(closed(configuration, ["gpgCommand", "gpgvCommand", "scratchDirectory"]) &&
      Object.values(configuration).every(absolute), "Explicit publisher tools and private verification scratch are required.");
    this.#configuration = Object.freeze({ ...configuration });
  }

  async verify(input) {
    assert(closed(input, ["manifestFile", "signatureFile", "keyFile", "version", "platform"]) &&
      [input.manifestFile, input.signatureFile, input.keyFile].every(absolute) &&
      typeof input.version === "string" && input.version.length <= 64 && /^\d+\.\d+\.\d+$/.test(input.version) &&
      platforms.has(input.platform), "Verify an exact supported vendor version/platform and three explicit metadata files.");
    const { manifestFile, signatureFile, keyFile, version, platform } = input;
    const { gpgCommand, gpgvCommand, scratchDirectory } = this.#configuration;
    await Promise.all([requireTool(gpgCommand), requireTool(gpgvCommand), privateDirectory(scratchDirectory)]);
    const snapshots = await Promise.all([manifestFile, signatureFile, keyFile].map(file =>
      hashFile(file, undefined, { capture: true, maxBytes: 256 * 1024 })));
    const working = await fs.mkdtemp(path.join(scratchDirectory, "claude-manifest-"));
    await fs.chmod(working, 0o700);
    const original = await privateDirectory(working);
    let failure;
    try {
      const files = ["manifest.json", "manifest.json.asc", "release-key.asc"].map(name => path.join(working, name));
      for (const [index, file] of files.entries())
        await fs.writeFile(file, snapshots[index].bytes, { flag: "wx", mode: 0o600 });
      const keyring = path.join(working, "vendor-keyring.gpg");
      await run(gpgCommand, ["--batch", "--no-options", "--homedir", working, "--no-autostart", "--no-auto-key-retrieve",
        "--dearmor", "--output", keyring, files[2]]);
      const { stdout } = await run(gpgvCommand, ["--homedir", working, "--keyring", keyring, "--status-fd", "1", files[1], files[0]]);
      const statuses = stdout.split(/\r?\n/).filter(line => line.startsWith("[GNUPG:] ")).map(line => line.split(" "));
      const signatures = statuses.filter(fields => fields[1] === "VALIDSIG");
      assert(signatures.length === 1 && signatures[0].length === 12 && signatures[0].at(-1) === primaryFingerprint &&
        !statuses.some(fields => ["BADSIG", "ERRSIG", "EXPKEYSIG", "EXPSIG", "REVKEYSIG", "NO_PUBKEY", "NODATA", "FAILURE", "ERROR"].includes(fields[1])),
      "The manifest must verify against the pinned Anthropic primary key.");
      const manifest = JSON.parse(snapshots[0].bytes.toString("utf8"));
      assert(manifest?.version === version && manifest.platforms && Object.hasOwn(manifest.platforms, platform),
        "The signed vendor manifest does not contain the exact requested version/platform.");
      const payload = manifest.platforms[platform];
      assert(closed(payload, ["binary", "checksum", "size"]) && payload.binary === "claude" &&
        typeof payload.checksum === "string" && /^[a-f0-9]{64}$/.test(payload.checksum) &&
        Number.isSafeInteger(payload.size) && payload.size > 0, "The signed vendor payload descriptor is invalid.");
      return Object.freeze({
        digest: `sha256:${payload.checksum}`, size: payload.size,
        url: `${repository}/${version}/${platform}/claude`,
        provenance: canonicalJson({ provider: "claude", version, platform,
          manifestUrl: `${repository}/${version}/manifest.json`, manifestDigest: snapshots[0].digest,
          signatureDigest: snapshots[1].digest, primaryFingerprint, qualification: "transport-provenance-only" }),
      });
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      try {
        const current = await privateDirectory(working);
        assert(current.dev === original.dev && current.ino === original.ino, "Original verification scratch changed; do not delete its replacement.");
        await fs.rm(working, { recursive: true });
      } catch (error) {
        if (failure) throw new AggregateError([failure.error, error], "Vendor verification failed and its original scratch cleanup is unresolved.");
        throw error;
      }
    }
  }
}
