import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ArtifactStore } from "../artifact-store.mjs";
import { packComponent } from "../pack.mjs";
import { manifestDigest } from "../manifest.mjs";

const execute = promisify(execFile);
const digest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export async function writable(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory()) return fs.chmod(directory, 0o600);
  await fs.chmod(directory, 0o700);
  for (const name of await fs.readdir(directory)) await writable(path.join(directory, name));
}

export async function credentialRuntimeFixture(root) {
  const output = path.join(root, "payloads");
  await fs.mkdir(output, { recursive: true });
  const store = new ArtifactStore({ root: path.join(root, "artifacts"), allowLocalSources: true });
  const components = [];
  const sources = new Map();
  const install = async (id, directory, dependencies = []) => {
    const component = await packComponent({ id, version: "source-fixture", directory, outputDirectory: output,
      sourceBaseUrl: pathToFileURL(output + path.sep).href, provenance: "Inert source fixture, not native platform qualification", dependencies });
    await store.install(component, { attempt: randomUUID() });
    components.push(component);
    sources.set(id, directory);
    return component;
  };
  const provider = path.join(root, "build-provider");
  await fs.mkdir(provider);
  await execute("cc", ["-fPIE", "-pie", new URL("./credential-cli.c", import.meta.url).pathname, "-o", path.join(provider, "claude")], { timeout: 30000 });
  await install("fixture-provider", provider);
  const helper = path.join(root, "build-helper");
  await fs.mkdir(helper);
  await fs.copyFile(new URL("../../../apps/server/helpers/terminal-supervisor.py", import.meta.url), path.join(helper, "terminal-supervisor.py"));
  await install("fixture-helper", helper);
  const python = path.join(root, "build-python");
  await fs.mkdir(path.join(python, "bin"), { recursive: true });
  await fs.mkdir(path.join(python, "lib"));
  await fs.copyFile("/usr/bin/python3.12", path.join(python, "bin/python3.12"));
  await fs.cp("/usr/lib/python3.12", path.join(python, "lib/python3.12"), { recursive: true, dereference: true });
  const observedPython = JSON.parse((await execute(path.join(python, "bin/python3.12"), ["-I", "-S", "-B", "-c",
    "import sys, sysconfig, json; print(json.dumps({'version':sys.version.split()[0], 'abi':sysconfig.get_config_var('SOABI')}))"], { timeout: 10000 })).stdout);
  await fs.writeFile(path.join(python, "runtime.json"), JSON.stringify({
    schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: process.arch },
    build: observedPython, prefix: ".", executable: "bin/python3.12",
    stdlib: "lib/python3.12", extensions: "lib/python3.12/lib-dynload", flags: ["-I", "-S", "-B"],
    importSearch: ["lib/python3.12", "lib/python3.12/lib-dynload"], absentSearch: ["lib/python312.zip"],
  }));
  const pythonComponent = await install("fixture-python", python);
  const pythonCommand = path.join(store.componentPath(pythonComponent.digest), "bin/python3.12");
  await execute(pythonCommand, ["-I", "-S", "-B", "-c", "import sys, ctypes, json; assert sys.prefix == sys.argv[1]; assert all(not value.startswith('/usr/lib/python') for value in sys.path)",
    store.componentPath(pythonComponent.digest)], { timeout: 10000 });
  const files = new Map(), links = new Map(), elf = [], seen = new Set();
  const hostFile = async file => {
    const canonical = await fs.realpath(file);
    let cursor = file;
    while (cursor !== "/") {
      const info = await fs.lstat(cursor);
      if (info.isSymbolicLink()) links.set(cursor, { path: cursor, target: await fs.readlink(cursor) });
      cursor = path.dirname(cursor);
    }
    if (!files.has(canonical)) {
      const info = await fs.stat(canonical);
      files.set(canonical, { path: canonical, size: info.size, digest: digest(await fs.readFile(canonical)), mode: info.mode & 0o7777, uid: info.uid });
      await inspect(canonical, { hostPath: canonical });
    }
    return { hostPath: canonical };
  };
  const inspect = async (file, reference) => {
    const key = JSON.stringify(reference);
    if (seen.has(key)) return;
    seen.add(key);
    const handle = await fs.open(file);
    const header = Buffer.alloc(4);
    try { await handle.read(header, 0, 4, 0); } finally { await handle.close(); }
    if (!header.equals(Buffer.from([127, 69, 76, 70]))) return;
    const { stdout } = await execute("readelf", ["--wide", "--program-headers", "--dynamic", file], { timeout: 10000, maxBuffer: 1024 * 1024 });
    const interpreter = /Requesting program interpreter: (.+)\]/.exec(stdout)?.[1] ?? null;
    if (interpreter) await hostFile(interpreter);
    const needed = [];
    for (const match of stdout.matchAll(/\(NEEDED\).*?\[(.+?)\]/g))
      needed.push({ name: match[1], file: await hostFile(`/usr/lib/x86_64-linux-gnu/${match[1]}`) });
    elf.push({ file: reference, interpreter, needed, rpath: /\(RPATH\).*?\[(.*?)\]/.exec(stdout)?.[1] ?? null,
      runpath: /\(RUNPATH\).*?\[(.*?)\]/.exec(stdout)?.[1] ?? null });
  };
  for (const component of components) for (const file of component.files)
    await inspect(path.join(sources.get(component.id), file.path), { componentId: component.id, path: file.path });
  await hostFile("/etc/ld.so.cache");
  const search = await fs.realpath("/usr/lib/x86_64-linux-gnu");
  const host = { schema: 1, kind: "external-host-abi-v1", ownership: "external-no-gc",
    platform: { os: "linux", arch: process.arch, kernelRelease: os.release(), cpuFeatures: [] },
    facilities: ["procfs", "subreaper", "parent-death-signal"], files: [...files.values()], links: [...links.values()],
    directories: [{ path: search, entries: (await fs.readdir(search)).sort() }], elf,
    runtimeLoads: [{ consumer: { componentId: "fixture-python", path: "bin/python3.12" }, files: [] }],
    resolver: { cache: "/etc/ld.so.cache", searchDirectories: [search], environment: "clean-loader-python-v1" } };
  const contracts = path.join(root, "build-contracts");
  await fs.mkdir(contracts);
  await fs.writeFile(path.join(contracts, "host-abi.json"), JSON.stringify(host));
  await install("fixture-contracts", contracts);
  const manifest = { schema: 3, release: "inert-credential-source-fixture", platform: `linux-${process.arch}`, components,
    contracts: { lifecycle: 1, broker: 1, state: "fixture" }, capabilities: { models: [], settings: [] },
    budgets: { fixtureBytes: 0, fixtureInodes: 0, headroomBytes: 0, headroomInodes: 0 }, checks: [],
    entrypoints: { "credential-claude": { componentId: "fixture-provider", path: "claude", contract: "credential-provider-cli-v1" },
      "credential-supervisor": { componentId: "fixture-helper", path: "terminal-supervisor.py", contract: "execution-json-v3" } },
    runtime: { python: { componentId: "fixture-python", path: "runtime.json" }, hostAbi: { componentId: "fixture-contracts", path: "host-abi.json" } } };
  return { manifest, digest: manifestDigest(manifest), store, host, pythonCommand };
}
