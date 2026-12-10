import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";

const fake = vi.hoisted(() => ({
  create: vi.fn(),
  fresh: vi.fn(),
  receive: vi.fn(),
  listen: vi.fn(),
}));
vi.mock("./host.mjs", () => ({
  createReleaseHost: fake.create,
  createFreshReleaseHost: fake.fresh,
}));
vi.mock("./bootstrap-entry.mjs", () => ({ runBootstrapHelper: fake.receive }));
import { startReleaseHost, startReleaseHostCommand } from "./host-entry.mjs";
import { StableIngress } from "./stable-ingress.mjs";

const roots = [];
let fixtureRoot;
let key;
let cert;
beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "host-tls-material-"));
  const keyFile = path.join(fixtureRoot, "key.pem");
  const certFile = path.join(fixtureRoot, "cert.pem");
  await promisify(execFile)(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-subj",
      "/CN=localhost",
      "-days",
      "1",
    ],
    { timeout: 5000, maxBuffer: 16384 },
  );
  key = await fs.readFile(keyFile);
  cert = await fs.readFile(certFile);
});
afterAll(async () => {
  if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
});
beforeEach(() => {
  fake.create.mockReset();
  fake.fresh.mockReset();
  fake.receive.mockReset();
  fake.listen.mockReset();
  fake.create.mockReturnValue({ listen: fake.listen });
  fake.fresh.mockResolvedValue({ listen: fake.listen });
  fake.receive.mockResolvedValue({ custody: {} });
  fake.listen.mockResolvedValue({ sourceHost: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "host-tls-config-"));
  roots.push(root);
  const file = path.join(root, "host.json");
  const keyFile = path.join(root, "key.pem");
  const certFile = path.join(root, "cert.pem");
  await fs.writeFile(keyFile, key, { mode: 0o600 });
  await fs.writeFile(certFile, cert, { mode: 0o644 });
  const config = {
    root: path.join(root, "installation"),
    socketPath: path.join(root, "host.sock"),
    approvalDirectory: path.join(root, "approved"),
    trustedKeys: {},
    executionProfile: {},
    roleConfigurations: {},
    ingress: {
      host: "127.0.0.1",
      port: 3001,
      trustedOrigins: ["https://localhost:3001"],
      tls: { keyFile, certFile },
    },
  };
  const save = () =>
    fs.writeFile(file, JSON.stringify(config), { mode: 0o600 });
  await save();
  return { root, file, config, keyFile, certFile, save };
}

async function expectRefusal(startup) {
  for (const command of [
    ["fresh", startup.file, "session"],
    ["received", startup.file],
  ]) {
    const failure = await startReleaseHostCommand(command).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toBe(
      "Host TLS requires valid bounded owned certificate and private key files.",
    );
    expect(failure.cause).toBeUndefined();
  }
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.fresh).not.toHaveBeenCalled();
  expect(fake.receive).not.toHaveBeenCalled();
  expect(fake.listen).not.toHaveBeenCalled();
}

it.each(["fresh", "received"])(
  "resolves TLS file references to private in-process Buffers before %s startup",
  async (command) => {
    const startup = await fixture();
    const args =
      command === "fresh"
        ? [command, startup.file, "session"]
        : [command, startup.file];
    expect(await startReleaseHostCommand(args)).toEqual({ sourceHost: true });
    const options = (command === "fresh" ? fake.fresh : fake.create).mock
      .calls[0][0];
    expect(options.ingress).toEqual({
      ...startup.config.ingress,
      tls: { key, cert },
    });
    expect(Buffer.isBuffer(options.ingress.tls.key)).toBe(true);
    expect(Buffer.isBuffer(options.ingress.tls.cert)).toBe(true);
    expect(options.bootstrapConfigurationFile).toBe(startup.file);
    expect(JSON.parse(await fs.readFile(startup.file, "utf8"))).toEqual(
      startup.config,
    );
    expect(await fs.readFile(startup.file, "utf8")).not.toContain(
      "PRIVATE KEY",
    );
    expect(options.ingress.tls).not.toHaveProperty("keyFile");
    expect(options.ingress.tls).not.toHaveProperty("certFile");
  },
);

it("preserves the original in-process allocation when ordinary startup resolves file-based TLS", async () => {
  const startup = await fixture();
  const allocation = Object.freeze({ custody: Object.freeze({}) });
  await startReleaseHost(startup.file, allocation);
  expect(fake.create.mock.calls[0][0]).toEqual({
    ...startup.config,
    ingress: { ...startup.config.ingress, tls: { key, cert } },
    originalAllocation: allocation,
    bootstrapConfigurationFile: startup.file,
  });
  expect(fake.create.mock.calls[0][0].originalAllocation).toBe(allocation);
  expect(fake.receive).not.toHaveBeenCalled();
  expect(fake.fresh).not.toHaveBeenCalled();
});

it("retains the resolved configuration and TLS snapshot across received-custody acknowledgment", async () => {
  const startup = await fixture();
  fake.receive.mockImplementation(async () => {
    startup.config.ingress.trustedOrigins.push("https://changed.example");
    startup.config.ingress.tls = {
      keyFile: "/changed/key",
      certFile: "/changed/cert",
    };
    await startup.save();
    await fs.writeFile(startup.keyFile, "changed-private-material");
    return { custody: {} };
  });
  await startReleaseHostCommand(["received", startup.file]);
  expect(fake.create.mock.calls[0][0].ingress).toEqual({
    host: "127.0.0.1",
    port: 3001,
    trustedOrigins: ["https://localhost:3001"],
    tls: { key, cert },
  });
});

it.each([0o400, 0o440, 0o444, 0o600, 0o640, 0o644])(
  "accepts owned owner-readable public certificate mode %i without changing it",
  async (mode) => {
    const startup = await fixture();
    await fs.chmod(startup.certFile, mode);
    await startReleaseHostCommand(["fresh", startup.file, "session"]);
    expect((await fs.stat(startup.certFile)).mode & 0o7777).toBe(mode);
  },
);

it.each([0o400, 0o640, 0o644, 0o700, 0o4600])(
  "refuses private key mode %i before allocation or custody acknowledgment",
  async (mode) => {
    const startup = await fixture();
    await fs.chmod(startup.keyFile, mode);
    await expectRefusal(startup);
  },
);

it.each([0o200, 0o602, 0o620, 0o666, 0o700, 0o4644])(
  "refuses certificate mode %i before allocation or custody acknowledgment",
  async (mode) => {
    const startup = await fixture();
    await fs.chmod(startup.certFile, mode);
    await expectRefusal(startup);
  },
);

it.each([
  null,
  false,
  true,
  [],
  {},
  { keyFile: "/missing" },
  { certFile: "/missing" },
  { keyFile: "/missing", certFile: "/missing", key: "inline-private-sentinel" },
  { keyFile: "/missing", certFile: "/missing", cert: "inline-public-sentinel" },
  {
    keyFile: "/missing",
    certFile: "/missing",
    passphrase: "secret-passphrase",
  },
  { keyFile: 123, certFile: "/missing" },
  { keyFile: "/missing", certFile: [] },
  { keyFile: "key.pem", certFile: "cert.pem" },
  { keyFile: "", certFile: "/missing" },
])(
  "refuses an explicit invalid TLS descriptor %# instead of treating it as plain HTTP",
  async (descriptor) => {
    const startup = await fixture();
    startup.config.ingress.tls = descriptor;
    await startup.save();
    await expectRefusal(startup);
  },
);

it.each([
  { field: "keyFile", size: 65536, material: () => key },
  { field: "certFile", size: 262144, material: () => cert },
])(
  "accepts a valid $field at the exact $size byte bound",
  async ({ field, size, material }) => {
    const startup = await fixture();
    const contents = material();
    await fs.writeFile(
      startup[field],
      Buffer.concat([contents, Buffer.alloc(size - contents.length, "\n")]),
    );
    await startReleaseHostCommand(["fresh", startup.file, "session"]);
    const tls = fake.fresh.mock.calls[0][0].ingress.tls;
    expect(tls[field === "keyFile" ? "key" : "cert"].length).toBe(size);
  },
);

it.each(["keyFile", "certFile"])(
  "refuses a symbolic link for %s",
  async (field) => {
    const startup = await fixture();
    const link = path.join(startup.root, "link.pem");
    await fs.symlink(startup[field], link);
    startup.config.ingress.tls[field] = link;
    await startup.save();
    await expectRefusal(startup);
  },
);

it.each(["keyFile", "certFile"])("refuses a hard-linked %s", async (field) => {
  const startup = await fixture();
  await fs.link(startup[field], path.join(startup.root, "other.pem"));
  await expectRefusal(startup);
});

it.each(["keyFile", "certFile"])(
  "refuses a directory instead of a regular %s",
  async (field) => {
    const startup = await fixture();
    startup.config.ingress.tls[field] = startup.root;
    await startup.save();
    await expectRefusal(startup);
  },
);

it("refuses a TLS path through a linked parent directory", async () => {
  const startup = await fixture();
  const alias = path.join(startup.root, "alias");
  await fs.symlink(startup.root, alias);
  startup.config.ingress.tls.keyFile = path.join(alias, "key.pem");
  await startup.save();
  await expectRefusal(startup);
});

it("refuses a noncanonical absolute TLS path", async () => {
  const startup = await fixture();
  startup.config.ingress.tls.keyFile = `${startup.root}/./key.pem`;
  await startup.save();
  await expectRefusal(startup);
});

it.each([
  { field: "keyFile", size: 65537 },
  { field: "certFile", size: 262145 },
  { field: "keyFile", size: 0 },
  { field: "certFile", size: 0 },
])(
  "refuses $field with $size bytes before allocation or custody acknowledgment",
  async ({ field, size }) => {
    const startup = await fixture();
    await fs.writeFile(startup[field], Buffer.alloc(size));
    await expectRefusal(startup);
  },
);

it.each(["keyFile", "certFile"])(
  "does not expose invalid %s material in an error, cause or log",
  async (field) => {
    const startup = await fixture();
    const secret = "private-material-do-not-log-75148";
    await fs.writeFile(startup[field], secret);
    const log = vi.spyOn(console, "error");
    await expectRefusal(startup);
    expect(log).not.toHaveBeenCalled();
  },
);

it("redacts an unreadable TLS path rather than attaching the filesystem error", async () => {
  const startup = await fixture();
  startup.config.ingress.tls.keyFile = path.join(
    startup.root,
    "private-path-do-not-log-82949",
  );
  await startup.save();
  await expectRefusal(startup);
});

it("refuses invalid TLS in the real startup command without creating an installation or printing private material", async () => {
  const startup = await fixture();
  const secret = "private-cli-material-do-not-log-39450";
  await fs.writeFile(startup.keyFile, secret);
  const failure = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL("./host-entry.mjs", import.meta.url)),
      "fresh",
      startup.file,
      "session",
    ],
    { timeout: 5000, maxBuffer: 16384 },
  ).catch((error) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.code).toBe(1);
  expect(failure.stdout).toBe("");
  expect(failure.stderr).toContain("Release host startup refused.");
  expect(failure.stderr).not.toContain(secret);
  expect(failure.stderr).not.toContain(startup.keyFile);
  await expect(fs.lstat(startup.config.root)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("refuses an encrypted key without a passphrase path or another allocation attempt", async () => {
  const startup = await fixture();
  const encrypted = createPrivateKey(key).export({
    type: "pkcs8",
    format: "pem",
    cipher: "aes-256-cbc",
    passphrase: "test-only-passphrase",
  });
  await fs.writeFile(startup.keyFile, encrypted);
  await expectRefusal(startup);
});

it("refuses a well-formed key that does not match its certificate before taking custody", async () => {
  const startup = await fixture();
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  await fs.writeFile(
    startup.keyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }),
  );
  await expectRefusal(startup);
});

it("uses non-following nonblocking descriptors and closes them after bounded TLS reads", async () => {
  const startup = await fixture();
  const open = fs.open.bind(fs);
  const reads = [];
  const closes = [];
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    const handle = await open(file, flags, ...rest);
    if ([startup.keyFile, startup.certFile].includes(file)) {
      expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
      expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
      reads.push(vi.spyOn(handle, "read"));
      closes.push(vi.spyOn(handle, "close"));
    }
    return handle;
  });
  await startReleaseHostCommand(["fresh", startup.file, "session"]);
  expect(reads).toHaveLength(2);
  expect(closes).toHaveLength(2);
  for (const read of reads) expect(read).toHaveBeenCalled();
  for (const close of closes) expect(close).toHaveBeenCalledOnce();
});

it("refuses a symbolic link introduced after canonical validation at the actual open", async () => {
  const startup = await fixture();
  const open = fs.open.bind(fs);
  let replaced = false;
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    if (file === startup.keyFile && !replaced) {
      replaced = true;
      const moved = path.join(startup.root, "moved-key.pem");
      await fs.rename(file, moved);
      await fs.symlink(moved, file);
    }
    return open(file, flags, ...rest);
  });
  await expectRefusal(startup);
  expect(replaced).toBe(true);
});

it("refuses a TLS file reported as belonging to another user before reading its contents", async () => {
  const startup = await fixture();
  const open = fs.open.bind(fs);
  const reads = [];
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    const handle = await open(file, flags, ...rest);
    if (file === startup.keyFile) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, "stat").mockImplementation(async (...args) => {
        const info = await stat(...args);
        info.uid += 1n;
        return info;
      });
      reads.push(vi.spyOn(handle, "read"));
    }
    return handle;
  });
  await expectRefusal(startup);
  expect(reads).toHaveLength(2);
  for (const read of reads) expect(read).not.toHaveBeenCalled();
});

it.each([
  "growth",
  "same-size replacement",
  "permission change",
  "hard-link change",
  "named-file replacement",
])(
  "refuses %s during a pinned TLS read and closes the original descriptor",
  async (change) => {
    const startup = await fixture();
    const open = fs.open.bind(fs);
    const closes = [];
    vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
      const handle = await open(file, flags, ...rest);
      if (file === startup.keyFile) {
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementationOnce(async (...args) => {
          const result = await read(...args);
          if (change === "growth")
            await fs.appendFile(file, Buffer.alloc(65537, "x"));
          if (change === "same-size replacement")
            await fs.writeFile(file, Buffer.alloc(key.length, "x"));
          if (change === "permission change") await fs.chmod(file, 0o644);
          if (change === "hard-link change")
            await fs.link(file, path.join(startup.root, "race-link.pem"));
          if (change === "named-file replacement") {
            await fs.rename(file, path.join(startup.root, "original.pem"));
            await fs.writeFile(file, key, { mode: 0o600 });
          }
          return result;
        });
        closes.push(vi.spyOn(handle, "close"));
      }
      return handle;
    });
    await expectRefusal(startup);
    expect(closes.length).toBeGreaterThan(0);
    for (const close of closes) expect(close).toHaveBeenCalledOnce();
  },
);

it("handles short descriptor reads without treating them as end of file", async () => {
  const startup = await fixture();
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    const handle = await open(file, flags, ...rest);
    if (file === startup.keyFile) {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(
        (buffer, offset, length, position) =>
          read(buffer, offset, Math.min(length, 127), position),
      );
    }
    return handle;
  });
  await startReleaseHostCommand(["fresh", startup.file, "session"]);
  expect(fake.fresh.mock.calls[0][0].ingress.tls).toEqual({ key, cert });
});

it("uses the resolved Buffers in the real StableIngress HTTPS constructor with certificate verification", async () => {
  const startup = await fixture();
  let ingress;
  fake.fresh.mockImplementation(async (configuration) => {
    ingress = new StableIngress({
      ...configuration.ingress,
      hostInstanceId: "tls-source-fixture",
      journal: {},
    });
    return {
      listen: async () => {
        await new Promise((resolve, reject) => {
          ingress.server.once("error", reject);
          ingress.server.listen(0, "127.0.0.1", resolve);
        });
        return ingress;
      },
    };
  });
  try {
    const result = await startReleaseHostCommand([
      "fresh",
      startup.file,
      "session",
    ]);
    expect(result).toBe(ingress);
    const response = await new Promise((resolve, reject) => {
      const request = https.get(
        {
          host: "127.0.0.1",
          port: ingress.server.address().port,
          servername: "localhost",
          ca: cert,
          agent: false,
          timeout: 2000,
          path: "/",
          headers: { host: "localhost:3001", origin: "https://localhost:3001" },
        },
        (reply) => {
          const authorized = reply.socket.authorized;
          reply.resume();
          reply.once("end", () =>
            resolve({ authorized, status: reply.statusCode }),
          );
          reply.once("error", reject);
        },
      );
      request.once("timeout", () =>
        request.destroy(new Error("Source TLS exchange timed out.")),
      );
      request.once("error", reject);
    });
    expect(response).toEqual({ authorized: true, status: 503 });
    expect(ingress.binding.tls).toBe(true);
    expect(JSON.stringify(ingress.binding)).not.toContain("PRIVATE KEY");
  } finally {
    if (ingress)
      await new Promise((resolve, reject) =>
        ingress.server.close((error) => (error ? reject(error) : resolve())),
      );
  }
});
