import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ManagedStartupConfig, parseManagedStartupConfiguration } from "./managed-startup-config.mjs";
import { manifestDigest } from "./manifest.mjs";
import { managedStartupTlsFixture } from "./fixtures/managed-startup-tls.mjs";

const roots = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true }); });
const configuration = root => ({ schema: 2, seedDirectory: path.join(root, "seeds", "a".repeat(64)),
  host: { root: path.join(root, "installation"), socketPath: path.join(root, "installation/control.sock"),
    approvalDirectory: path.join(root, "installation/approvals"),
    roleConfigurations: { broker: { endpoint: path.join(root, "installation/broker.sock"), env: { CLOUDX_DATA_DIR: path.join(root, "installation/data") } },
      lifecycle: { endpoint: path.join(root, "installation/lifecycle.sock"), env: { CLOUDX_DATA_DIR: path.join(root, "installation/data") } },
      web: { endpoint: path.join(root, "installation/web.sock"), env: {}, assets: { componentId: "assets", path: "dist" } } },
    ingress: { host: "127.0.0.1", port: 8484, trustedOrigins: ["http://127.0.0.1:8484"] } },
  firstInstall: { operationId: "first-install", domains: ["main"], selection: { digest: "sha256:" + "a".repeat(64) } } });

it("parses only the closed schema2 non-secret startup descriptor and hashes its complete canonical value", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-startup-config-"));
  roots.push(root);
  const value = configuration(root);
  const file = path.join(root, "startup.json");
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const read = await ManagedStartupConfig.read(file);
  expect(read.configuration).toEqual(value);
  expect(read.bootTargetDigest).toBe(manifestDigest(value));
  expect(Object.isFrozen(read.configuration.host)).toBe(true);
  await read.assertCurrent();
  await fs.unlink(file);
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await expect(read.assertCurrent()).rejects.toThrow();
});

it("exposes only the retained descriptor path and cannot mint it from JSON or a prototype clone", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-startup-file-"));
  roots.push(root);
  const file = path.join(root, "startup.json");
  const value = configuration(root);
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const descriptor = await ManagedStartupConfig.read(file);
  expect(descriptor.file).toBe(file);
  expect(Object.getOwnPropertyDescriptor(ManagedStartupConfig.prototype, "file").set).toBeUndefined();
  expect(() => { descriptor.file = "/caller/override.json"; }).toThrow();
  expect(() => new ManagedStartupConfig()).toThrow();
  const clone = Object.create(ManagedStartupConfig.prototype);
  expect(() => clone.file).toThrow();
  await expect(clone.assertCurrent()).rejects.toThrow();
  expect(() => parseManagedStartupConfiguration({ ...value, file: "/caller/override.json" })).toThrow();
  expect(structuredClone(descriptor)).toEqual({});
  await descriptor.assertCurrent();
});

it.each([
  value => { value.schema = 1; },
  value => { value.host.trustedKeys = { invented: "key" }; },
  value => { value.host.executionProfile = {}; },
  value => { value.firstInstall.selection = { channel: "stable" }; },
  value => { value.seedDirectory = value.host.root + "/seed"; },
  value => { value.host.roleConfigurations.lifecycle.env.CLOUDX_DATA_DIR = "/home/old-profile"; },
  value => { value.host.roleConfigurations.lifecycle.env.OPENAI_API_KEY = "private"; },
  value => { value.host.roleConfigurations.lifecycle.env.NODE_OPTIONS = "--import=foreign"; },
  value => { value.host.ingress.tls = { key: "caller bytes", cert: "caller bytes" }; },
  value => { value.firstInstall.pid = 1; },
  value => { value.firstInstall.domains = ["main", "main"]; },
  value => { value.host.ingress.trustedOrigins = ["http://localhost/"]; },
  value => { value.host.roleConfigurations.broker.endpoint = value.host.socketPath; },
  value => { value.host.roleConfigurations.lifecycle.env.CLOUDX_DOCUMENTATION_URL = "https://user:secret@example.invalid"; },
  value => { value.host.roleConfigurations.lifecycle.env.CLOUDX_DOCUMENTATION_URL = "https://example.invalid/?token=secret"; },
  value => { value.host.roleConfigurations.broker.env.HOME = "/home/old-profile"; },
  value => { value.host.roleConfigurations.web.env.PYTHONPATH = "/ambient/python"; },
])("rejects caller trust, old schemas, ambient profile and authority overrides", change => {
  const value = configuration("/fixture");
  change(value);
  expect(() => parseManagedStartupConfiguration(value)).toThrow();
});

it("refuses linked, nonprivate, oversized and malformed descriptors without echoing private input", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-startup-refusal-"));
  roots.push(root);
  const file = path.join(root, "startup.json");
  await fs.writeFile(file, '{"private":"sensitive-fixture"', { mode: 0o600 });
  await expect(ManagedStartupConfig.read(file)).rejects.toThrow("Managed startup configuration is not valid bounded JSON.");
  await fs.writeFile(file, JSON.stringify(configuration(root)));
  await fs.chmod(file, 0o644);
  await expect(ManagedStartupConfig.read(file)).rejects.toThrow();
  await fs.chmod(file, 0o600);
  const link = path.join(root, "link.json");
  await fs.symlink(file, link);
  await expect(ManagedStartupConfig.read(link)).rejects.toThrow();
  await fs.writeFile(file, Buffer.alloc(65537));
  await expect(ManagedStartupConfig.read(file)).rejects.toThrow();
});

it("keeps schema2 ingress as detached data and revokes access after a retained input changes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-startup-ingress-"));
  roots.push(root);
  const file = path.join(root, "startup.json");
  const value = configuration(root);
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const read = await ManagedStartupConfig.read(file);
  read.ingress.trustedOrigins.push("https://foreign.invalid");
  expect(read.configuration.host.ingress.trustedOrigins).toEqual(value.host.ingress.trustedOrigins);
  await fs.appendFile(file, " ");
  await expect(read.assertCurrent()).rejects.toThrow();
  expect(() => read.ingress).toThrow();
});

it("keeps TLS validation bounded and refuses invalid private material without copying it into the descriptor", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-startup-tls-"));
  roots.push(root);
  const value = configuration(root);
  const keyFile = path.join(root, "key.pem");
  const certFile = path.join(root, "cert.pem");
  value.host.ingress.tls = { keyFile, certFile };
  const file = path.join(root, "startup.json");
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await fs.writeFile(keyFile, "private-sentinel-invalid-key", { mode: 0o600 });
  await fs.writeFile(certFile, "invalid-certificate", { mode: 0o644 });
  await expect(ManagedStartupConfig.read(file)).rejects.toThrow("Host TLS requires valid bounded owned certificate and private key files.");
  await fs.chmod(keyFile, 0o644);
  await expect(ManagedStartupConfig.read(file)).rejects.toThrow("Host TLS requires valid bounded owned certificate and private key files.");
});

async function tlsFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-managed-tls-"));
  roots.push(root);
  const value = configuration(root);
  const material = managedStartupTlsFixture();
  const keyFile = path.join(root, "key.pem"), certFile = path.join(root, "cert.pem"), file = path.join(root, "startup.json");
  value.host.ingress.tls = { keyFile, certFile };
  await fs.writeFile(keyFile, material.key, { mode: 0o600 });
  await fs.writeFile(certFile, material.cert, { mode: 0o644 });
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  return { file, value, material, keyFile, certFile };
}

it("retains actual fixture TLS key/certificate bytes without putting private material in startup JSON", async () => {
  const source = await tlsFixture();
  const descriptor = await ManagedStartupConfig.read(source.file);
  expect(descriptor.bootTargetDigest).toBe(manifestDigest(source.value));
  expect(descriptor.configuration).toEqual(source.value);
  expect(descriptor.ingress.tls).toEqual({ key: Buffer.from(source.material.key), cert: Buffer.from(source.material.cert) });
  descriptor.ingress.tls.key.fill(0);
  descriptor.ingress.tls.cert.fill(0);
  expect(descriptor.ingress.tls.key).toEqual(Buffer.from(source.material.key));
  expect(descriptor.ingress.tls.cert).toEqual(Buffer.from(source.material.cert));
  await descriptor.assertCurrent();
  expect(await fs.readFile(source.file, "utf8")).not.toContain("PRIVATE KEY");
});

it.each(["keyFile", "certFile"])("revokes retained TLS after byte-identical %s inode replacement", async field => {
  const source = await tlsFixture();
  const descriptor = await ManagedStartupConfig.read(source.file);
  const bytes = await fs.readFile(source[field]);
  await fs.unlink(source[field]);
  await fs.writeFile(source[field], bytes, { mode: field === "keyFile" ? 0o600 : 0o644 });
  await expect(descriptor.assertCurrent()).rejects.toThrow(/identity/);
  expect(() => descriptor.ingress).toThrow();
});

it("refuses mismatched real fixture keys without echoing private material", async () => {
  const source = await tlsFixture();
  await fs.writeFile(source.keyFile, managedStartupTlsFixture().key);
  await expect(ManagedStartupConfig.read(source.file)).rejects.toThrow("Host TLS requires valid bounded owned certificate and private key files.");
});
