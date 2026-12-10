import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, createPublicKey } from "node:crypto";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { sameFileIdentity } from "./artifact-file.mjs";
import { assert, canonicalJson } from "./manifest.mjs";

const construction = Symbol("administrator distribution trust");
const sources = new WeakMap();
const trustFile = "/etc/cloudx/release-trust.json";
const parents = ["/", "/etc", "/etc/cloudx"];
const maxBytes = 65536;
const parentFields = ["dev", "ino", "uid", "gid", "mode"];
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const sameParents = (before, after) => before.every((info, index) => parentFields.every(field => info[field] === after[index][field]));

async function parentIdentities() {
  const identities = [];
  for (const directory of parents) {
    const info = await fs.lstat(directory, { bigint: true });
    assert(info.isDirectory() && info.uid === 0n && !(info.mode & 0o022n) && await fs.realpath(directory) === directory,
      "Distribution trust requires canonical root-owned nonwritable parent directories.");
    identities.push(info);
  }
  return identities;
}

function assertTrustFile(info) {
  assert(info.isFile() && info.uid === 0n && info.nlink === 1n && (info.mode & 0o7777n) === 0o444n &&
    info.size >= 1n && info.size <= BigInt(maxBytes),
  "Distribution trust requires a bounded root-owned regular singly-linked mode0444 file.");
}

function publicKeys(bytes) {
  let document;
  const text = bytes.toString("utf8");
  try { document = JSON.parse(text); } catch { throw new Error("Invalid distribution trust JSON document."); }
  assert(Buffer.from(text, "utf8").equals(bytes) && canonicalJson(document) + "\n" === text &&
    plain(document) && Object.keys(document).sort().join() === "keys,schema" && document.schema === 1 && plain(document.keys),
  "Distribution trust requires an exact canonical schema1 key document plus LF.");
  const entries = Object.entries(document.keys);
  assert(entries.length >= 1 && entries.length <= 64, "Distribution trust requires 1..64 public keys.");
  const material = new Set();
  for (const [name, pem] of entries) {
    assert(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.exec(name)?.[0] === name &&
      !["__proto__", "constructor", "prototype"].includes(name), "Invalid distribution trust key identifier.");
    assert(typeof pem === "string" && pem.length <= 4096 &&
      /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n$/.exec(pem)?.[0] === pem,
    "Distribution trust accepts only one canonical public SPKI PEM block.");
    let key;
    try { key = createPublicKey(pem); } catch { throw new Error("Invalid distribution trust public SPKI key."); }
    assert(key.type === "public" && key.asymmetricKeyType === "ed25519" &&
      key.export({ type: "spki", format: "pem" }) === pem, "Distribution trust requires canonical public Ed25519 SPKI keys.");
    assert(!material.has(pem), "Distribution trust rejects duplicate public key material.");
    material.add(pem);
  }
  return Object.freeze(document.keys);
}

async function readSource() {
  const directories = await parentIdentities();
  const named = await fs.lstat(trustFile, { bigint: true });
  assertTrustFile(named);
  assert(await fs.realpath(trustFile) === trustFile, "Distribution trust file must stay canonical without links.");
  const handle = await fs.open(trustFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let source;
  let failure;
  try {
    const info = await handle.stat({ bigint: true });
    assertTrustFile(info);
    assert(sameFileIdentity(named, info), "Distribution trust descriptor and named identity changed.");
    const limit = Number(info.size);
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
      assert(size <= limit, "Distribution trust grew beyond its declared read size.");
    }
    assert(size === limit, "Distribution trust read size changed.");
    const bytes = buffer.subarray(0, size);
    const keys = publicKeys(bytes);
    assert(sameFileIdentity(info, await handle.stat({ bigint: true })) &&
      sameFileIdentity(info, await fs.lstat(trustFile, { bigint: true })) && await fs.realpath(trustFile) === trustFile &&
      sameParents(directories, await parentIdentities()), "Distribution trust file or parent identity changed while reading.");
    source = { directories, file: info, keys, digest: createHash("sha256").update(bytes).digest("hex") };
  } catch (reason) {
    failure = { reason };
  }
  try { await handle.close(); } catch (reason) {
    if (failure) throw new AggregateError([failure.reason, reason], "Distribution trust read and descriptor close failed.");
    throw reason;
  }
  if (failure) throw failure.reason;
  assert(sameFileIdentity(source.file, await fs.lstat(trustFile, { bigint: true })) &&
    await fs.realpath(trustFile) === trustFile && sameParents(source.directories, await parentIdentities()),
  "Distribution trust file or parent identity changed during descriptor close.");
  return source;
}

export class ManagedDistributionTrust {
  #source;
  #failure;
  #platform;

  constructor(token, source) {
    assert(token === construction, "Read the fixed administrator distribution trust source.");
    this.#source = source;
    this.#platform = `linux-${process.arch}`;
    Object.freeze(this);
  }

  static async read() {
    assert(arguments.length === 0 && process.platform === "linux", "Distribution trust requires the zero-argument fixed Linux source.");
    return new ManagedDistributionTrust(construction, await readSource());
  }

  catalogAt(directory) {
    if (this.#failure) throw this.#failure.reason;
    assert(arguments.length === 1 && typeof directory === "string" && !directory.includes("\0") &&
      path.isAbsolute(directory) && path.resolve(directory) === directory, "Distribution trust requires one exact absolute catalog directory.");
    const catalog = new ApprovedReleaseCatalog({ directory, platform: this.#platform, trustedKeys: this.#source.keys });
    sources.set(catalog, this);
    return catalog;
  }

  async assertCurrent() {
    if (this.#failure) throw this.#failure.reason;
    try {
      const current = await readSource();
      if (this.#failure) throw this.#failure.reason;
      assert(sameFileIdentity(this.#source.file, current.file) && sameParents(this.#source.directories, current.directories) &&
        this.#source.digest === current.digest, "The retained administrator distribution trust source changed.");
    } catch (reason) {
      this.#failure ??= { reason };
      throw this.#failure.reason;
    }
  }
}

export function sourceForCatalog(catalog) {
  return sources.get(catalog);
}
