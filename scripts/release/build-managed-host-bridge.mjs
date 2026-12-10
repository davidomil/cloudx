import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { assert } from "./manifest.mjs";

const directory = fileURLToPath(new URL("./native/", import.meta.url));
const execute = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 30_000, maxBuffer: 256 * 1024,
    env: { PATH: "/usr/bin:/bin", LANG: "C", SOURCE_DATE_EPOCH: "0" } },
  (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
});
const digest = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export async function buildManagedHostBridge(input) {
  assert(input && Object.keys(input).sort().join() === "compiler,nodeIncludeDirectory,outputDirectory,pkgConfig" &&
    Object.values(input).every(value => typeof value === "string" && path.isAbsolute(value)),
  "Explicit absolute compiler, Node headers, pkg-config and output inputs are required.");
  const { compiler, nodeIncludeDirectory, outputDirectory, pkgConfig } = input;
  let systemdVersion, flags;
  try {
    await execute(pkgConfig, ["--atleast-version=254", "libsystemd"]);
    systemdVersion = await execute(pkgConfig, ["--modversion", "libsystemd"]);
    flags = (await execute(pkgConfig, ["--cflags", "--libs", "libsystemd"])).split(/\s+/).filter(Boolean);
    assert(flags.every(flag => /^-(?:I|L|l|Wl,)[A-Za-z0-9_/.=,+:-]+$/.test(flag)), "Unsupported libsystemd build flags.");
  } catch (cause) {
    throw new Error("Managed host addon requires actual libsystemd development headers and pkg-config metadata (254+); no download or substitute declarations are used.", { cause });
  }
  const sources = ["managed-host-bridge.c", "managed-host-kernel.c", "managed-host-parent.c"].map(file => path.join(directory, file));
  const dependencies = await execute(compiler, ["-std=c11", "-DNAPI_VERSION=8", `-I${nodeIncludeDirectory}`,
    ...flags.filter(flag => flag.startsWith("-I")), "-M", "-MT", "cloudx-managed-host", ...sources]);
  const dependencyFiles = dependencies.replace(/\\\n/g, " ").split("\n").flatMap(line => {
    assert(line.startsWith("cloudx-managed-host:"), "The compiler must report its exact native header dependencies.");
    return (line.slice("cloudx-managed-host:".length).match(/(?:\\.|[^\s])+/g) ?? []).map(file => file.replace(/\\(.)/g, "$1"));
  });
  assert(dependencyFiles.length > 0 && dependencyFiles.length <= 1024, "Native build dependency inventory exceeds its bound.");
  const inputs = {};
  for (const file of new Set([compiler, pkgConfig, ...dependencyFiles]))
    inputs[file] = digest(await fs.readFile(file));
  const compilerVersion = await execute(compiler, ["--version"]);
  await fs.mkdir(outputDirectory, { mode: 0o700 });
  const output = path.join(outputDirectory, "managed-host-bridge.node");
  const arguments_ = ["-std=c11", "-O2", "-fPIC", "-shared", "-Wall", "-Wextra", "-Werror", "-DNAPI_VERSION=8",
    "-Wl,-z,relro,-z,now", "-Wl,--build-id=none", `-ffile-prefix-map=${directory}=cloudx-managed-host-native`,
    `-I${nodeIncludeDirectory}`, ...sources,
    ...flags, "-ldl", "-o", output];
  await execute(compiler, arguments_);
  for (const [file, expected] of Object.entries(inputs))
    assert(digest(await fs.readFile(file)) === expected, "Native source, compiler or header inputs changed during the build.");
  await fs.chmod(output, 0o555);
  return { file: output, digest: digest(await fs.readFile(output)), nodeApi: 8, nativeContract: "cloudx-managed-host-bridge-v2",
    nativeExports: ["observeSelf", "observeService", "claimMain", "restrictNotifications", "waitParentRetirement", "ready", "runtimeDependencies",
      "placeSelfScope", "observeSelfScope", "observeRoleScope"],
    platform: process.platform, architecture: process.arch, systemdVersion, compilerVersion, inputs,
    arguments: arguments_, runtimeDependencies: ["libsystemd.so.0", "libc.so.6"] };
}
