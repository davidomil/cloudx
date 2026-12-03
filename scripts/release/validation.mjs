import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assert,
  manifestDigest,
  relativePath,
  resolveComponentClosure,
} from "./manifest.mjs";
import { preparationScope } from "./candidate-supervisor.mjs";

const notDispatched = new WeakSet();

/** No candidate can run until a contained, tree-supervised validator is installed. */
export async function runCandidateChecks(manifest, context) {
  try {
    assert(
      manifest.checks.length > 0,
      "A release requires bounded candidate contract checks.",
    );
    assert(
      typeof context.attempt === "string" &&
        /^[a-f0-9-]{36}$/.test(context.attempt),
      "Candidate fixture requires an owned operation attempt.",
    );
    throw Object.assign(
      new Error(
        "Candidate containment is unavailable. Validation requires filesystem and network isolation, aggregate resource limits and supervised descendant completion.",
      ),
      { code: "CANDIDATE_CONTAINMENT_UNAVAILABLE" },
    );
  } catch (error) {
    notDispatched.add(error);
    throw error;
  }
}

export const candidateWasNotDispatched = (error) => notDispatched.has(error);

const numericLimits = {
  memoryBytes: [16 * 1024 * 1024, 4 * 1024 ** 3],
  maxProcesses: [2, 1024],
  cpuQuotaPercent: [1, 100],
  cpuTimeMs: [1, 300000],
  wallTimeMs: [1, 300000],
  stopTimeoutMs: [1, 30000],
  fixtureBytes: [4096, 1024 ** 3],
  fixtureInodes: [8, 65536],
  maxOutputBytes: [1, 1024 ** 2],
  ioReadBytes: [1, 1024 ** 3],
  ioWriteBytes: [1, 1024 ** 3],
  ioBytesPerSecond: [1, 1024 ** 3],
  ioOperationsPerSecond: [1, 100000],
  pollIntervalMs: [1, 1000],
};
const safePath = (value) =>
  typeof value === "string" &&
  /^\/[A-Za-z0-9/_.-]+$/.test(value) &&
  !value.split("/").includes("..");
export function validateExecutionProfile(profile) {
  const otherKeys = [
    "id",
    "rootfsComponentId",
    "rootfsDigest",
    "pythonPath",
    "runnerPath",
    "ioDevices",
  ];
  assert(
    profile &&
      Object.keys(profile).length ===
        Object.keys(numericLimits).length + otherKeys.length &&
      Object.keys(profile).every(
        (key) => Object.hasOwn(numericLimits, key) || otherKeys.includes(key),
      ),
    "An explicit finite execution profile is required.",
  );
  for (const [key, [minimum, maximum]] of Object.entries(numericLimits))
    assert(
      Number.isSafeInteger(profile[key]) &&
        profile[key] >= minimum &&
        profile[key] <= maximum,
      `Invalid finite ${key} execution budget.`,
    );
  assert(
    [profile.id, profile.rootfsComponentId].every(
      (id) =>
        typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id),
    ) &&
      /^sha256:[a-f0-9]{64}$/.test(profile.rootfsDigest) &&
      safePath(profile.pythonPath) &&
      safePath(profile.runnerPath) &&
      profile.pythonPath !== profile.runnerPath,
    "The execution profile must name exact approved runtime and supervisor paths.",
  );
  assert(
    Array.isArray(profile.ioDevices) &&
      profile.ioDevices.length > 0 &&
      profile.ioDevices.length <= 16 &&
      profile.ioDevices.every(
        (device) =>
          Object.keys(device).sort().join() === "id,path" &&
          safePath(device.path) &&
          device.path.startsWith("/dev/") &&
          /^\d+:\d+$/.test(device.id),
      ) &&
      new Set(profile.ioDevices.map((d) => d.id)).size ===
        profile.ioDevices.length,
    "Explicit unique I/O devices are required.",
  );
  return structuredClone(profile);
}

/** Resolves only immutable declared code. No client can supply an executable or fixture path. */
export class ContainedCandidateValidator {
  constructor({ supervisor, profile }) {
    this.supervisor = supervisor;
    this.profile = validateExecutionProfile(profile);
  }
  async validate(manifest, context) {
    assert(
      manifest.checks.length > 0,
      "A release requires bounded candidate contract checks.",
    );
    const operation = context.operation;
    const scope = preparationScope(operation);
    assert(
      scope.manifestDigest === manifestDigest(manifest),
      "Candidate manifest differs from its allocation.",
    );
    const profile = structuredClone(this.profile);
    assert(
      manifest.budgets.fixtureBytes >= 4096 &&
        manifest.budgets.fixtureInodes >= 8 &&
        manifest.budgets.fixtureBytes <= profile.fixtureBytes &&
        manifest.budgets.fixtureInodes <= profile.fixtureInodes &&
        manifest.checks.reduce((sum, check) => sum + check.maxOutputBytes, 0) <=
          profile.maxOutputBytes,
      "Candidate fixture or output budget exceeds the trusted profile.",
    );
    profile.fixtureBytes = manifest.budgets.fixtureBytes;
    profile.fixtureInodes = manifest.budgets.fixtureInodes;
    profile.memoryBytes = Math.min(
      profile.memoryBytes,
      ...manifest.checks.map((check) => check.memoryMiB * 1024 ** 2),
    );
    // The entire declared closure is verified before any manager invocation.
    const entryIds = manifest.checks.map(
      (check) => manifest.entrypoints[check.entrypoint]?.componentId,
    );
    const closure = resolveComponentClosure(manifest, [
      ...entryIds,
      profile.rootfsComponentId,
    ]);
    const components = [];
    for (const digest of closure) {
      const component = manifest.components.find(
        (item) => item.digest === digest,
      );
      assert(
        component && (await context.store.has(component)),
        "Candidate dependency closure is missing or corrupt.",
      );
      const directory = context.store.componentPath(digest);
      assert(
        safePath(directory) && (await fs.realpath(directory)) === directory,
        "Candidate artifact paths must be canonical and safe for manager properties.",
      );
      components.push({ id: component.id, directory });
    }
    const rootfsComponent = manifest.components.find(
      (c) => c.id === profile.rootfsComponentId,
    );
    assert(
      rootfsComponent?.digest === profile.rootfsDigest &&
        rootfsComponent.dependencies.length === 0,
      "The trusted root filesystem does not match the installed execution profile.",
    );
    const rootfs = context.store.componentPath(rootfsComponent.digest);
    const mountDirectories = [
      "control",
      "work",
      "proc",
      "dev",
      "sys",
      "home",
      "root",
      "run",
      "tmp",
      "var/tmp",
      "dev/shm",
      "dev/mqueue",
      "dev/hugepages",
      ...components.map((component) => `components/${component.id}`),
    ];
    for (const relative of mountDirectories) {
      const directory = path.join(rootfs, relative);
      assert(
        (await fs.lstat(directory)).isDirectory() &&
          (await fs.realpath(directory)) === directory,
        "The approved root filesystem must already contain every mount destination.",
      );
    }
    const runner = rootfsComponent.files.find(
      (file) => file.path === profile.runnerPath.slice(1),
    );
    const interpreter = rootfsComponent.files.find(
      (file) => file.path === profile.pythonPath.slice(1),
    );
    const trustedRunner = await fs.readFile(
      fileURLToPath(new URL("./candidate-runner.py", import.meta.url)),
    );
    assert(
      runner?.digest ===
        `sha256:${createHash("sha256").update(trustedRunner).digest("hex")}` &&
        interpreter?.mode === 0o555,
      "The approved root filesystem must contain this exact trusted supervisor and executable Python runtime.",
    );
    const checks = manifest.checks.map((check) => {
      const entry = manifest.entrypoints[check.entrypoint];
      assert(
        entry && relativePath(entry.path),
        "Candidate check must name an approved entrypoint.",
      );
      const component = manifest.components.find(
        (c) => c.id === entry.componentId,
      );
      assert(
        component.files.find((f) => f.path === entry.path)?.mode === 0o555,
        "Candidate entrypoint is not an approved executable.",
      );
      return {
        entrypoint: check.entrypoint,
        argv: [
          `/components/${entry.componentId}/${entry.path}`,
          ...(entry.args ?? []),
          ...check.args,
        ],
        timeoutMs: check.timeoutMs,
        maxOutputBytes: check.maxOutputBytes,
      };
    });
    const receipt = await this.supervisor.execute(operation, {
      rootfs,
      components,
      checks,
      profile,
    });
    assert(
      receipt.passed === true,
      "Candidate checks failed; verified reconciliation is required before releasing preparation roots.",
    );
    return receipt;
  }
}
