import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createPrivateKey, X509Certificate } from "node:crypto";
import path from "node:path";
import { createSecureContext } from "node:tls";
import { pathToFileURL } from "node:url";
import { createReleaseHost, createFreshReleaseHost } from "./host.mjs";
import { assert } from "./manifest.mjs";

const STARTUP_USAGE =
  "Usage: host-entry.mjs fresh <private host configuration> <domain>... | received <private host configuration>";
const TLS_CONFIGURATION_REFUSAL =
  "Host TLS requires valid bounded owned certificate and private key files.";

async function readTlsFile(fileName, maximumBytes, privateKey) {
  assert(
    typeof fileName === "string" &&
      path.isAbsolute(fileName) &&
      (await fs.realpath(fileName)) === fileName,
    TLS_CONFIGURATION_REFUSAL,
  );
  const file = await fs.open(
    fileName,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat({ bigint: true });
    const mode = Number(before.mode & 0o7777n);
    assert(
      before.isFile() &&
        before.uid === BigInt(process.getuid()) &&
        before.nlink === 1n &&
        before.size > 0n &&
        before.size <= BigInt(maximumBytes) &&
        (privateKey
          ? mode === 0o600
          : (mode & 0o400) !== 0 && (mode & ~0o644) === 0),
      TLS_CONFIGURATION_REFUSAL,
    );
    const bytes = Buffer.alloc(maximumBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const named = await fs.lstat(fileName, { bigint: true });
    assert(
      length <= maximumBytes &&
        before.size === BigInt(length) &&
        [
          "dev",
          "ino",
          "uid",
          "nlink",
          "mode",
          "size",
          "mtimeNs",
          "ctimeNs",
        ].every(
          (field) =>
            before[field] === after[field] && after[field] === named[field],
        ) &&
        (await fs.realpath(fileName)) === fileName,
      TLS_CONFIGURATION_REFUSAL,
    );
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function readIngressTls(descriptor) {
  try {
    assert(
      descriptor &&
        Object.getPrototypeOf(descriptor) === Object.prototype &&
        Object.keys(descriptor).length === 2 &&
        Object.hasOwn(descriptor, "keyFile") &&
        Object.hasOwn(descriptor, "certFile"),
      TLS_CONFIGURATION_REFUSAL,
    );
    const { keyFile, certFile } = descriptor;
    const tls = {
      key: await readTlsFile(keyFile, 65536, true),
      cert: await readTlsFile(certFile, 262144, false),
    };
    assert(
      new X509Certificate(tls.cert).checkPrivateKey(createPrivateKey(tls.key)),
      TLS_CONFIGURATION_REFUSAL,
    );
    createSecureContext(tls);
    return tls;
  } catch {
    throw new Error(TLS_CONFIGURATION_REFUSAL);
  }
}

/** Explicit installation startup. It neither discovers nor adopts an existing role process. */
async function readHostConfiguration(configurationFile) {
  assert(
    typeof configurationFile === "string" &&
      path.isAbsolute(configurationFile) &&
      (await fs.realpath(configurationFile)) === configurationFile,
    "Use an exact absolute host configuration path without symbolic links.",
  );
  const file = await fs.open(
    configurationFile,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let config;
  try {
    const info = await file.stat();
    assert(
      info.isFile() &&
        info.uid === process.getuid() &&
        info.nlink === 1 &&
        (info.mode & 0o777) === 0o600 &&
        info.size <= 65536,
      "Host configuration must be a bounded private owned regular file.",
    );
    try {
      config = JSON.parse(await file.readFile("utf8"));
    } catch {
      throw new Error("Host configuration must be valid JSON.");
    }
  } finally {
    await file.close();
  }
  const fields = [
    "root",
    "socketPath",
    "approvalDirectory",
    "trustedKeys",
    "executionProfile",
    "roleConfigurations",
    "ingress",
  ];
  assert(
    config &&
      Object.getPrototypeOf(config) === Object.prototype &&
      Object.keys(config).every((name) => fields.includes(name)) &&
      fields.every((name) => Object.hasOwn(config, name)),
    "The original host requires its explicit closed installation configuration.",
  );
  assert(
    config.ingress &&
      Object.getPrototypeOf(config.ingress) === Object.prototype,
    "An explicit ingress configuration is required.",
  );
  const ingress = { ...config.ingress };
  if (Object.hasOwn(ingress, "tls")) {
    ingress.tls = await readIngressTls(ingress.tls);
  }
  return { ...config, ingress };
}

export async function startReleaseHost(configurationFile, originalAllocation) {
  return createReleaseHost({
    ...(await readHostConfiguration(configurationFile)),
    originalAllocation,
    bootstrapConfigurationFile: configurationFile,
  }).listen();
}

/** A caller must supply explicit new domain identities; existing roots refuse allocation. */
export async function startFreshReleaseHost(configurationFile, { domains }) {
  const host = await createFreshReleaseHost(
    {
      ...(await readHostConfiguration(configurationFile)),
      bootstrapConfigurationFile: configurationFile,
    },
    { domains },
  );
  return host.listen();
}

export async function installRelease(configurationFile, value) {
  value = structuredClone(value);
  assert(
    value && Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).sort().join() === "domains,operationId,selection" &&
      typeof value.operationId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.operationId) &&
      !["__proto__", "constructor", "prototype"].includes(value.operationId) &&
      Array.isArray(value.domains) && value.domains.length > 0 && value.domains.length <= 64 &&
      new Set(value.domains).size === value.domains.length &&
      value.domains.every(domain => typeof domain === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(domain)) &&
      value.selection && Object.getPrototypeOf(value.selection) === Object.prototype &&
      Object.keys(value.selection).length === 1 &&
      ((Object.hasOwn(value.selection, "channel") && typeof value.selection.channel === "string" &&
        /^[a-z][a-z0-9-]{0,31}$/.test(value.selection.channel)) ||
       (Object.hasOwn(value.selection, "digest") && typeof value.selection.digest === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(value.selection.digest))),
    "First installation requires only explicit domains, operationId and approved selection.",
  );
  const { domains, ...request } = value;
  const host = await startFreshReleaseHost(configurationFile, { domains });
  return host.install(request);
}

export async function startReceivedReleaseHost(configurationFile) {
  const configuration = await readHostConfiguration(configurationFile);
  const { runBootstrapHelper } = await import("./bootstrap-entry.mjs");
  const originalAllocation = await runBootstrapHelper();
  return createReleaseHost({
    ...configuration,
    originalAllocation,
    bootstrapConfigurationFile: configurationFile,
  }).listen();
}

export async function startReleaseHostCommand(args) {
  assert(
    Array.isArray(args) &&
      args.every((argument) => typeof argument === "string") &&
      ((args[0] === "fresh" && args.length >= 3) ||
        (args[0] === "received" && args.length === 2)),
    STARTUP_USAGE,
  );
  if (args[0] === "received") return startReceivedReleaseHost(args[1]);
  const [, configurationFile, ...domains] = args;
  return startFreshReleaseHost(configurationFile, { domains });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const host = await startReleaseHostCommand(process.argv.slice(2));
    let closing;
    const close = () => {
      closing ??= host.close().catch((error) => {
        console.error("Release host shutdown failed.", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  } catch {
    console.error(
      "Release host startup refused. Check the private installation configuration and original ownership.",
    );
    console.error(STARTUP_USAGE);
    process.exitCode = 1;
  }
}
