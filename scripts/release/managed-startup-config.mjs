import fs from "node:fs/promises";
import path from "node:path";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { hashFile, sameFileIdentity } from "./artifact-file.mjs";
import { assert, canonicalJson, digestPattern, manifestDigest, relativePath } from "./manifest.mjs";

const construction = Symbol("managed startup configuration");
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const closed = (value, fields) => plain(value) && Object.keys(value).sort().join() === [...fields].sort().join();
const absolute = value => typeof value === "string" && value.length <= 4096 && !value.includes("\0") &&
  path.isAbsolute(value) && path.resolve(value) === value && value !== "/";
const inside = (file, directory) => file === directory || file.startsWith(directory + path.sep);
const identifier = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) &&
  !["__proto__", "constructor", "prototype"].includes(value);
const commonEnvironment = ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "TZ"];
const roleEnvironment = {
  web: new Set([...commonEnvironment, "CLOUDX_TRUSTED_ORIGINS"]),
  broker: new Set([...commonEnvironment, "CLOUDX_DATA_DIR", "CLOUDX_TERMINAL_REPLAY_BYTES", "CLOUDX_LOG_LEVEL"]),
  lifecycle: new Set([...commonEnvironment, "CLOUDX_DATA_DIR", "CLOUDX_ALLOWED_ROOTS", "CLOUDX_TRUSTED_ORIGINS", "CLOUDX_LOG_LEVEL",
    "CLOUDX_ASR_URL", "CLOUDX_ASR_TIMEOUT_MS", "CLOUDX_VOICE_MODEL", "CLOUDX_APP_SERVER_ENABLED", "CLOUDX_AUTOMATION_START_DISABLED",
    "CLOUDX_TERMINAL_REPLAY_BYTES", "CLOUDX_VOICE_AUDIO_UPLOAD_MAX_BYTES", "CLOUDX_DOCUMENTATION_URL", "CLOUDX_DOCUMENTATION_TIMEOUT_MS",
    "CLOUDX_DOCUMENTATION_RESPONSE_MAX_BYTES", "CLOUDX_DOCUMENTATION_UPLOAD_MAX_BYTES", "CLOUDX_VOICE_DEBUG_TRANSCRIPTS"]),
};

function immutable(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
}

export function parseManagedStartupConfiguration(value) {
  assert(closed(value, ["schema", "seedDirectory", "host", "firstInstall"]) && value.schema === 2,
    "Only the closed managed startup schema 2 is supported; caller trust, profiles and old schemas are forbidden.");
  assert(Buffer.byteLength(canonicalJson(value)) <= 65536, "The managed startup descriptor exceeds its metadata budget.");
  const { host, firstInstall, seedDirectory } = value;
  assert(closed(host, ["root", "socketPath", "approvalDirectory", "roleConfigurations", "ingress"]) &&
    [host.root, host.socketPath, host.approvalDirectory, seedDirectory].every(absolute) &&
    !inside(seedDirectory, host.root) && !inside(host.root, seedDirectory) &&
    inside(host.socketPath, host.root) && host.socketPath !== host.root && Buffer.byteLength(host.socketPath) <= 100 &&
    !/\s/.test(host.socketPath) && inside(host.approvalDirectory, host.root) && host.approvalDirectory !== host.root,
  "Managed startup requires explicit fresh installation paths and a separate immutable seed directory.");
  assert(closed(firstInstall, ["operationId", "domains", "selection"]) && identifier(firstInstall.operationId) &&
    Array.isArray(firstInstall.domains) && firstInstall.domains.length > 0 && firstInstall.domains.length <= 64 &&
    new Set(firstInstall.domains).size === firstInstall.domains.length &&
    firstInstall.domains.every(domain => typeof domain === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(domain)) &&
    closed(firstInstall.selection, ["digest"]) && digestPattern.test(firstInstall.selection.digest) &&
    path.basename(seedDirectory) === firstInstall.selection.digest.slice(7),
  "First managed installation requires an exact seed digest, operation identity and unique domain identities.");
  assert(closed(host.roleConfigurations, ["web", "lifecycle", "broker"]), "Managed startup requires the three explicit original role configurations.");
  const endpoints = [host.socketPath];
  for (const role of ["web", "lifecycle", "broker"]) {
    const configuration = host.roleConfigurations[role];
    assert(closed(configuration, role === "web" ? ["endpoint", "env", "assets"] : ["endpoint", "env"]) &&
      absolute(configuration.endpoint) && inside(configuration.endpoint, host.root) && configuration.endpoint !== host.root &&
      !/\s/.test(configuration.endpoint) && Buffer.byteLength(configuration.endpoint) <= 100 && plain(configuration.env),
    "Roles require explicit fresh private endpoints and allowlisted non-secret site settings.");
    endpoints.push(configuration.endpoint);
    for (const [name, text] of Object.entries(configuration.env)) {
      assert(roleEnvironment[role].has(name) && typeof text === "string" && text.length <= 4096 && !text.includes("\0"),
        "Role settings cannot copy ambient credentials, interpreter flags or authority overrides.");
      if (["HOME", "TMPDIR", "CLOUDX_DATA_DIR"].includes(name))
        assert(absolute(text) && inside(text, host.root) && text !== host.root, "Role data and private process directories must be fresh installation paths.");
      if (name.endsWith("_URL")) {
        let url;
        try { url = new URL(text); } catch { throw new Error("Role service settings require explicit credential-free HTTP URLs."); }
        assert(["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search,
          "Role service settings require explicit credential-free HTTP URLs.");
      }
    }
    if (role !== "web") assert(absolute(configuration.env.CLOUDX_DATA_DIR), "Original writer roles require explicit new data paths.");
    if (role === "web")
      assert(closed(configuration.assets, ["componentId", "path"]) && identifier(configuration.assets.componentId) && relativePath(configuration.assets.path),
        "Web assets require an exact managed component directory reference.");
  }
  assert(new Set(endpoints).size === endpoints.length, "Original role and control endpoints must be distinct.");
  const ingress = host.ingress;
  assert(closed(ingress, Object.hasOwn(ingress ?? {}, "tls") ? ["host", "port", "trustedOrigins", "tls"] : ["host", "port", "trustedOrigins"]) &&
    ["127.0.0.1", "::1", "0.0.0.0"].includes(ingress.host) && Number.isSafeInteger(ingress.port) && ingress.port > 0 && ingress.port <= 65535 &&
    Array.isArray(ingress.trustedOrigins) && ingress.trustedOrigins.length > 0 && ingress.trustedOrigins.length <= 32 &&
    ingress.trustedOrigins.every(origin => {
      try { const url = new URL(origin); return ["http:", "https:"].includes(url.protocol) && url.origin === origin; }
      catch { return false; }
    }), "An explicit ingress address, port and exact trusted browser origins are required.");
  if (Object.hasOwn(ingress, "tls"))
    assert(closed(ingress.tls, ["keyFile", "certFile"]) && [ingress.tls.keyFile, ingress.tls.certFile].every(absolute),
      "Ingress TLS requires explicit certificate and private-key file references, not caller bytes.");
  return immutable(structuredClone(value));
}

async function retainedFile(file, maximumBytes, allowedMode) {
  assert(absolute(file), "Managed startup inputs require exact absolute paths without links.");
  const before = await fs.lstat(file, { bigint: true });
  assert(allowedMode(Number(before.mode & 0o7777n)) && before.size > 0n,
    "Managed startup inputs require their bounded private owned file modes.");
  const evidence = await hashFile(file, undefined, { capture: true, maxBytes: maximumBytes });
  assert(sameFileIdentity(before, await fs.lstat(file, { bigint: true })), "Managed startup input identity changed while reading.");
  return { file, identity: before, evidence };
}

export class ManagedStartupConfig {
  #configuration;
  #digest;
  #files;
  #tls;
  #failure;

  constructor(token) { assert(token === construction, "Read the original private managed startup descriptor."); }

  static async read(file) {
    const startup = new ManagedStartupConfig(construction);
    const descriptor = await retainedFile(file, 65536, mode => mode === 0o600);
    let value;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(descriptor.evidence.bytes)); }
    catch { throw new Error("Managed startup configuration is not valid bounded JSON."); }
    startup.#configuration = parseManagedStartupConfiguration(value);
    startup.#digest = manifestDigest(startup.#configuration);
    startup.#files = [descriptor];
    const tls = startup.#configuration.host.ingress.tls;
    if (tls) {
      try {
        const key = await retainedFile(tls.keyFile, 65536, mode => mode === 0o600);
        const cert = await retainedFile(tls.certFile, 262144, mode => (mode & 0o400) !== 0 && (mode & ~0o644) === 0);
        assert(new X509Certificate(cert.evidence.bytes).checkPrivateKey(createPrivateKey(key.evidence.bytes)), "TLS key/certificate mismatch.");
        startup.#tls = { key: key.evidence.bytes, cert: cert.evidence.bytes };
        createSecureContext(startup.#tls);
        startup.#files.push(key, cert);
      } catch { throw new Error("Host TLS requires valid bounded owned certificate and private key files."); }
    }
    await startup.assertCurrent();
    return Object.freeze(startup);
  }

  get file() { return this.#files[0].file; }
  get configuration() { return this.#configuration; }
  get bootTargetDigest() { return this.#digest; }
  get ingress() {
    if (this.#failure) throw this.#failure.reason;
    const ingress = structuredClone(this.#configuration.host.ingress);
    if (this.#tls) ingress.tls = { key: Buffer.from(this.#tls.key), cert: Buffer.from(this.#tls.cert) };
    return ingress;
  }

  async assertCurrent() {
    if (this.#failure) throw this.#failure.reason;
    try {
      for (const entry of this.#files) {
        assert(sameFileIdentity(entry.identity, await fs.lstat(entry.file, { bigint: true })), "The original managed startup file identity changed.");
        await hashFile(entry.file, entry.evidence);
        assert(sameFileIdentity(entry.identity, await fs.lstat(entry.file, { bigint: true })), "The retained managed startup file changed during verification.");
      }
    } catch (reason) {
      this.#failure = { reason };
      throw reason;
    }
  }
}
