import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { ApprovedReleaseCatalog } from "./catalog.mjs";
import { canonicalJson } from "./manifest.mjs";
import { ManagedDistributionTrust, sourceForCatalog } from "./managed-distribution-trust.mjs";

const trustFile = "/etc/cloudx/release-trust.json";
const parents = ["/", "/etc", "/etc/cloudx"];
const fixtureKeys = generateKeyPairSync("ed25519");
const fixturePublic = fixtureKeys.publicKey.export({ type: "spki", format: "pem" });
const fixtureDocument = () => ({ schema: 1, keys: { "inert-fixture-only": fixturePublic } });
const encoded = document => Buffer.from(canonicalJson(document) + "\n");
const identity = (mode, ino = 1n) => ({ dev: 1n, ino, uid: 0n, gid: 0n, mode, nlink: 1n,
  size: 0n, mtimeNs: 1n, ctimeNs: 1n,
  isDirectory() { return (this.mode & 0o170000n) === 0o040000n; },
  isFile() { return (this.mode & 0o170000n) === 0o100000n; } });
let model;

function rootModel() {
  const value = { bytes: encoded(fixtureDocument()), opened: 0, closed: 0, reads: [],
    directories: new Map(parents.map((directory, index) => [directory, identity(0o040755n, BigInt(index + 1))])),
    file: identity(0o100444n, 9n), names: new Map(), chunk: 19 };
  value.file.size = BigInt(value.bytes.length);
  value.setBytes = bytes => { value.bytes = Buffer.from(bytes); value.file.size = BigInt(value.bytes.length); };
  value.lstat = async (file, options) => {
    expect(options).toEqual({ bigint: true });
    if (value.missing === file) throw Object.assign(new Error("modeled missing trust path"), { code: "ENOENT" });
    const info = file === trustFile ? value.file : value.directories.get(file);
    if (!info) throw new Error("Unexpected fixed-path IO: " + file);
    return { ...info };
  };
  value.realpath = async file => {
    if (file !== trustFile && !value.directories.has(file)) throw new Error("Unexpected fixed-path IO: " + file);
    return value.names.get(file) ?? file;
  };
  value.open = async (file, flags) => {
    expect(file).toBe(trustFile);
    expect(flags).toBe(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    value.opened++;
    if (value.openError) throw value.openError;
    const original = { ...value.file };
    const bytes = Buffer.from(value.bytes);
    let stats = 0;
    return {
      stat: async options => {
        expect(options).toEqual({ bigint: true });
        return { ...original, ...value.descriptor?.(++stats) };
      },
      read: async (buffer, offset, length, position) => {
        value.reads.push({ length, position });
        if (value.readError) throw value.readError;
        const count = Math.min(length, value.chunk, Math.max(0, bytes.length - position));
        bytes.copy(buffer, offset, position, position + count);
        await value.onRead?.();
        return { bytesRead: count, buffer };
      },
      close: async () => {
        value.closed++;
        await value.onClose?.();
        if (value.closeError) throw value.closeError;
      },
    };
  };
  return value;
}

beforeEach(() => {
  model = rootModel();
  vi.spyOn(fs, "lstat").mockImplementation((...args) => model.lstat(...args));
  vi.spyOn(fs, "realpath").mockImplementation((...args) => model.realpath(...args));
  vi.spyOn(fs, "open").mockImplementation((...args) => model.open(...args));
  vi.spyOn(fs, "readFile").mockImplementation(() => { throw new Error("Unbounded trust read is forbidden in this fixture."); });
});
afterEach(() => vi.restoreAllMocks());

it("reads only the modeled fixed root-owned source and privately associates actual catalogs", async () => {
  const trust = await ManagedDistributionTrust.read();
  expect(Object.isFrozen(trust)).toBe(true);
  expect(Reflect.ownKeys(trust)).toEqual([]);
  const catalog = trust.catalogAt("/inert-fixture/approvals");
  expect(Object.getPrototypeOf(catalog)).toBe(ApprovedReleaseCatalog.prototype);
  expect(sourceForCatalog(catalog)).toBe(trust);
  expect(sourceForCatalog(new ApprovedReleaseCatalog({ directory: catalog.directory,
    trustedKeys: { "inert-fixture-only": fixturePublic } }))).toBeUndefined();
  expect(sourceForCatalog({ ...catalog, rootTrust: trust, approved: true })).toBeUndefined();
  expect(sourceForCatalog(Object.create(catalog))).toBeUndefined();
  expect(sourceForCatalog(null)).toBeUndefined();
  expect(model.opened).toBe(1);
  expect(model.closed).toBe(1);
  expect(model.reads.every(({ length, position }) => length > 0 && position + length <= model.bytes.length + 1)).toBe(true);
  await trust.assertCurrent();
  expect(model.closed).toBe(2);
});

it("has no constructor, registration, caller-path, key, platform or callback authority", async () => {
  expect(() => new ManagedDistributionTrust()).toThrow();
  await expect(ManagedDistributionTrust.read({ path: trustFile, keys: fixtureDocument().keys })).rejects.toThrow();
  expect(model.opened).toBe(0);
  const trust = await ManagedDistributionTrust.read();
  expect(() => trust.catalogAt("/inert-fixture/approvals", { approved: true })).toThrow();
  expect(() => trust.catalogAt.call(Object.create(ManagedDistributionTrust.prototype), "/inert-fixture/approvals")).toThrow();
  await expect(trust.assertCurrent.call({ keys: fixtureDocument().keys })).rejects.toThrow();
  expect(Object.getOwnPropertyNames(ManagedDistributionTrust.prototype).sort()).toEqual(["assertCurrent", "catalogAt", "constructor"]);
  const exports = await import("./managed-distribution-trust.mjs");
  expect(Object.keys(exports).sort()).toEqual(["ManagedDistributionTrust", "sourceForCatalog"]);
});

it.each(["relative", "/inert/../approvals", "/inert/approvals/", "/inert/\0bad", "", undefined])(
  "rejects non-exact catalog directory %s without alternate trust paths", async directory => {
    const trust = await ManagedDistributionTrust.read();
    expect(() => trust.catalogAt(directory)).toThrow();
    expect(model.opened).toBe(1);
  });

it.each(parents)("rejects a missing parent %s before opening a file", async directory => {
  model.missing = directory;
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/missing/);
  expect(model.opened).toBe(0);
});

it("rejects a missing trust file without another source or empty keys", async () => {
  model.missing = trustFile;
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/missing/);
  expect(model.opened).toBe(0);
});

it.each(parents.flatMap(directory => ["owner", "group-write", "other-write", "link", "canonical"].map(kind => [directory, kind])))(
  "rejects parent %s with %s", async (directory, kind) => {
    const info = model.directories.get(directory);
    if (kind === "owner") info.uid = 1000n;
    if (kind === "group-write") info.mode |= 0o020n;
    if (kind === "other-write") info.mode |= 0o002n;
    if (kind === "link") info.mode = 0o120777n;
    if (kind === "canonical") model.names.set(directory, "/elsewhere");
    await expect(ManagedDistributionTrust.read()).rejects.toThrow(/root|canonical|directory/i);
    expect(model.opened).toBe(0);
  });

it.each(["owner", "links", "writable", "special-mode", "directory", "fifo", "link", "empty", "oversize", "canonical"])(
  "rejects a trust file with %s", async kind => {
    if (kind === "owner") model.file.uid = 1000n;
    if (kind === "links") model.file.nlink = 2n;
    if (kind === "writable") model.file.mode = 0o100644n;
    if (kind === "special-mode") model.file.mode |= 0o4000n;
    if (kind === "directory") model.file.mode = 0o040444n;
    if (kind === "fifo") model.file.mode = 0o010444n;
    if (kind === "link") model.file.mode = 0o120444n;
    if (kind === "empty") model.file.size = 0n;
    if (kind === "oversize") model.file.size = 65537n;
    if (kind === "canonical") model.names.set(trustFile, "/elsewhere/release-trust.json");
    await expect(ManagedDistributionTrust.read()).rejects.toThrow(/trust|canonical|bound/i);
    expect(model.closed).toBe(model.opened);
  });

it.each(["ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs", "dev"])(
  "rejects descriptor versus name drift in %s and closes once", async field => {
    model.descriptor = () => ({ [field]: model.file[field] + 1n });
    await expect(ManagedDistributionTrust.read()).rejects.toThrow();
    expect(model.closed).toBe(1);
    expect(model.reads).toEqual([]);
  });

it.each(["descriptor", "name", "parent", "canonical"])("rejects %s drift during a read", async kind => {
  if (kind === "descriptor") model.descriptor = count => count > 1 ? { ctimeNs: 2n } : {};
  if (kind === "name") model.onRead = () => { model.file.ino = 77n; };
  if (kind === "parent") model.onRead = () => { model.directories.get("/etc/cloudx").ino = 88n; };
  if (kind === "canonical") model.onRead = () => { model.names.set(trustFile, "/elsewhere"); };
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/changed|canonical/i);
  expect(model.closed).toBe(1);
});

it.each(["short", "growth"])("rejects %s reads within the fixed byte bound", async kind => {
  model.file.size += kind === "short" ? 1n : -1n;
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/size|grew|read/i);
  expect(model.reads.every(({ position, length }) => position + length <= Number(model.file.size) + 1)).toBe(true);
  expect(model.closed).toBe(1);
});

it("never requests more than 65537 bytes even at the physical file-size boundary", async () => {
  model.setBytes(Buffer.alloc(65537, 32));
  model.file.size = 65536n;
  model.chunk = 65537;
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/grew/);
  expect(model.reads).toEqual([{ position: 0, length: 65537 }]);
  expect(model.closed).toBe(1);
});

it.each(["name", "parent", "canonical"])("rejects %s replacement during awaited descriptor close", async kind => {
  model.onClose = () => {
    if (kind === "name") model.file.ino++;
    if (kind === "parent") model.directories.get("/etc/cloudx").ino++;
    if (kind === "canonical") model.names.set(trustFile, "/elsewhere");
  };
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/trust|changed/i);
  expect(model.closed).toBe(1);
});

it("retains open failure and never closes an unacquired descriptor", async () => {
  const failure = model.openError = new Error("modeled open failed");
  await expect(ManagedDistributionTrust.read()).rejects.toBe(failure);
  expect(model.closed).toBe(0);
});

it.each(["read-only", "close-only", "both"])("preserves %s failures without masking or repeated close", async kind => {
  const primary = new Error("modeled primary");
  const cleanup = new Error("modeled close");
  if (kind !== "close-only") model.readError = primary;
  if (kind !== "read-only") model.closeError = cleanup;
  const failure = await ManagedDistributionTrust.read().catch(error => error);
  if (kind === "both") {
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([primary, cleanup]);
  } else expect(failure).toBe(kind === "close-only" ? cleanup : primary);
  expect(model.closed).toBe(1);
});

it("preserves a sanitized document validation failure beside a simultaneous close error", async () => {
  model.setBytes('{"private-marker"');
  const cleanup = model.closeError = new Error("modeled close failed");
  const failure = await ManagedDistributionTrust.read().catch(error => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors[0].message).toMatch(/trust JSON/);
  expect(failure.errors[0].message).not.toContain("private-marker");
  expect(failure.errors[1]).toBe(cleanup);
  expect(model.closed).toBe(1);
});

it.each([
  ["unknown field", value => ({ ...value, approved: true })],
  ["schema", value => ({ ...value, schema: 2 })],
  ["empty keys", value => ({ ...value, keys: {} })],
  ["array keys", value => ({ ...value, keys: [fixturePublic] })],
  ["null keys", value => ({ ...value, keys: null })],
  ["non-string PEM", value => ({ ...value, keys: { fixture: {} } })],
  ["too many keys", value => ({ ...value, keys: Object.fromEntries(Array.from({ length: 65 }, (_, index) => ["fixture-" + index, fixturePublic])) })],
  ["duplicate SPKI", value => ({ ...value, keys: { first: fixturePublic, second: fixturePublic } })],
  ...["", "a".repeat(129), "../key", "key\n", "é", "__proto__", "constructor", "prototype"].map(name =>
    ["invalid identifier " + name, value => ({ ...value, keys: Object.fromEntries([[name, fixturePublic]]) })]),
])("rejects %s", async (_name, change) => {
  model.setBytes(encoded(change(fixtureDocument())));
  await expect(ManagedDistributionTrust.read()).rejects.toThrow(/trust|key|schema|document|identifier|public/i);
  expect(model.closed).toBe(1);
});

it.each([
  ["duplicate root member", value => value.replace('"schema":1', '"schema":0,"schema":1')],
  ["duplicate key member", value => value.replace('"keys":{', '"keys":{},"keys":{')],
  ["escaped duplicate identifier", value => value.replace('"keys":{', '"keys":{"inert-fixture-onl\\u0079":"discarded",')],
  ["no LF", value => value.trimEnd()],
  ["extra LF", value => value + "\n"],
  ["BOM", value => "\ufeff" + value],
  ["pretty JSON", value => JSON.stringify(JSON.parse(value), null, 2) + "\n"],
  ["second document", value => value + "{}\n"],
  ["bad JSON", () => '{"keys":"private-marker"'],
  ["non-UTF8", () => Buffer.from([0xff, 10])],
])("rejects %s before accepting keys without logging document bytes", async (_name, change) => {
  model.setBytes(change(model.bytes.toString("utf8")));
  const failure = await ManagedDistributionTrust.read().catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).not.toContain("private-marker");
  expect(failure.cause).toBeUndefined();
  expect(model.closed).toBe(1);
});

it.each([
  ["private PKCS8", () => fixtureKeys.privateKey.export({ type: "pkcs8", format: "pem" })],
  ["encrypted private", () => "-----BEGIN ENCRYPTED PRIVATE KEY-----\nprivate-marker\n-----END ENCRYPTED PRIVATE KEY-----\n"],
  ["certificate", () => "-----BEGIN CERTIFICATE-----\nprivate-marker\n-----END CERTIFICATE-----\n"],
  ["OpenSSH", () => "ssh-ed25519 fixture-only"],
  ["multiple blocks", () => fixturePublic + fixturePublic],
  ["leading bytes", () => " " + fixturePublic],
  ["missing PEM LF", () => fixturePublic.trimEnd()],
  ["noncanonical wrapping", () => fixturePublic.replace(/\n/g, "\r\n")],
  ["malformed base64", () => "-----BEGIN PUBLIC KEY-----\nprivate-marker\n-----END PUBLIC KEY-----\n"],
  ["other curve", () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" })],
])("rejects %s instead of deriving or converting public approval keys", async (_name, pem) => {
  const supplied = pem();
  model.setBytes(encoded({ schema: 1, keys: { fixture: supplied } }));
  const failure = await ManagedDistributionTrust.read().catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).not.toContain("private-marker");
  expect(failure.message).not.toContain(supplied);
  expect(failure.cause).toBeUndefined();
});

it("accepts 64 distinct inert public keys and the 128-character identifier boundary", async () => {
  const keys = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [
    "k".repeat(125) + String(index).padStart(3, "0"),
    generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }),
  ]));
  model.setBytes(encoded({ schema: 1, keys }));
  const trust = await ManagedDistributionTrust.read();
  expect(trust.catalogAt("/inert-fixture/approvals").keys.size).toBe(64);
});

it.each(["ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs", "dev", "bytes", "parent", "missing", "close"])(
  "fences every derived catalog after retained %s failure even if restored", async field => {
    const trust = await ManagedDistributionTrust.read();
    const catalog = trust.catalogAt("/inert-fixture/approvals");
    const original = { ...model.file };
    const originalBytes = Buffer.from(model.bytes);
    const directory = model.directories.get("/etc/cloudx");
    if (field === "bytes") model.bytes[model.bytes.length - 2] = 32;
    else if (field === "parent") directory.ino = 100n;
    else if (field === "missing") model.missing = trustFile;
    else if (field === "close") model.closeError = new Error("modeled current close failure");
    else model.file[field] += 1n;
    const failure = await trust.assertCurrent().catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    model.file = original;
    model.bytes = originalBytes;
    directory.ino = 3n;
    model.missing = undefined;
    model.closeError = undefined;
    const opened = model.opened;
    await expect(trust.assertCurrent()).rejects.toBe(failure);
    expect(() => trust.catalogAt(catalog.directory)).toThrow(failure);
    expect(model.opened).toBe(opened);
    expect(sourceForCatalog(catalog)).toBe(trust);
    const fresh = await ManagedDistributionTrust.read();
    expect(sourceForCatalog(fresh.catalogAt(catalog.directory))).toBe(fresh);
    expect(fresh).not.toBe(trust);
  });

it("ignores unrelated parent timestamps and sizes but never ignores permission or inode identity", async () => {
  const trust = await ManagedDistributionTrust.read();
  for (const directory of model.directories.values()) {
    directory.size += 999n;
    directory.mtimeNs++;
    directory.ctimeNs++;
    directory.nlink++;
  }
  await trust.assertCurrent();
  model.directories.get("/etc").mode = 0o040777n;
  await expect(trust.assertCurrent()).rejects.toThrow(/root|directory/i);
});
