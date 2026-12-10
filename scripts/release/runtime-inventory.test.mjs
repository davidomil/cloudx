import { expect, it } from "vitest";
import { runtimeInventoryLimits } from "./manifest.mjs";
import { readHostAbi, readPythonRuntime, readRuntimeJson } from "./runtime-inventory.mjs";

const python = () => ({ schema: 1, kind: "managed-python-prefix-v1", platform: { os: "linux", arch: "x64" },
  build: { version: "3.13.1", abi: "cpython-313-x86_64-linux-gnu" }, prefix: ".", executable: "bin/python3.13",
  stdlib: "lib/python3.13", extensions: "lib/python3.13/lib-dynload", importSearch: ["lib/python3.13", "lib/python3.13/lib-dynload"],
  absentSearch: ["lib/python313.zip"], flags: ["-I", "-S", "-B"] });
const host = () => ({ schema: 1, kind: "external-host-abi-v1", ownership: "external-no-gc",
  platform: { os: "linux", arch: "x64", kernelRelease: "source-fixture", cpuFeatures: [] },
  facilities: ["procfs", "subreaper", "parent-death-signal"], files: [], links: [], directories: [], elf: [], runtimeLoads: [],
  resolver: { cache: null, searchDirectories: [], environment: "clean-loader-python-v1" } });

it("uses the single manifest limits without putting the Python file inventory in its prefix descriptor", () => {
  expect(runtimeInventoryLimits).toEqual({ python: 65536, hostAbi: 4194304 });
  const bytes = Buffer.from(JSON.stringify(python()));
  expect(readPythonRuntime(readRuntimeJson(bytes, runtimeInventoryLimits.python))).toEqual(python());
  expect(() => readRuntimeJson(Buffer.alloc(runtimeInventoryLimits.python + 1, 32), runtimeInventoryLimits.python)).toThrow(/budget/);
  expect(() => readRuntimeJson(Buffer.alloc(runtimeInventoryLimits.hostAbi + 1, 32), runtimeInventoryLimits.hostAbi)).toThrow(/budget/);
});

it("does not expose malformed JSON contents in runtime diagnostics", () => {
  expect(() => readRuntimeJson(Buffer.from('{"private":"sensitive-fixture"'), runtimeInventoryLimits.python)).toThrow("Runtime inventory is not valid bounded JSON.");
});

it.each([
  { flags: ["-I", "-S"] }, { approved: true }, { prefix: "missing-prefix" },
  { executable: "/usr/bin/python3" }, { importSearch: ["lib/python3.13", "../foreign"] },
  { absentSearch: ["lib/python3.13"] },
])("rejects incomplete, ambient or invented Python authority: %j", changes => {
  expect(() => readPythonRuntime({ ...python(), ...changes })).toThrow();
});

it("keeps external ABI ownership explicit instead of adopting host files for GC", () => {
  expect(readHostAbi(host()).ownership).toBe("external-no-gc");
  expect(() => readHostAbi({ ...host(), ownership: "managed" })).toThrow();
  expect(() => readHostAbi({ ...host(), approved: true })).toThrow();
});

it.each([
  { files: [{ path: "/usr/lib/foreign", size: 1, digest: "sha256:" + "a".repeat(64), mode: 0o644, uid: 1000 }] },
  { files: [{ path: "/usr/lib/writable", size: 1, digest: "sha256:" + "a".repeat(64), mode: 0o666, uid: 0 }] },
  { resolver: { cache: "/etc/undeclared", searchDirectories: [], environment: "clean-loader-python-v1" } },
  { resolver: { cache: null, searchDirectories: ["/usr/lib"], environment: "clean-loader-python-v1" } },
  { links: [{ path: "relative-link", target: "target" }] },
])("rejects untrusted or uninventoried external resolution inputs: %j", changes => {
  expect(() => readHostAbi({ ...host(), ...changes })).toThrow();
});
