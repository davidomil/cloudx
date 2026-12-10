import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";

const probe = () => import("./managed-bridge-smoke.mjs");
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-bridge-ci-"));
afterAll(() => fs.rm(temporary, { recursive: true, force: true }));
const processFacts = { pid: 431, parentPID: 420, uid: 1001 };
const proc = {
  stat: "431 (node (self)) S 420 " + "0 ".repeat(17) + "98765 0\n",
  bootId: "12345678-1234-1234-1234-123456789abc\n",
  cgroup: "0::/actions/smoke\n",
  executable: "/sdk/bin/node",
  pidNamespace: "pid:[4026531836]",
  mountNamespace: "mnt:[4026531840]",
  networkNamespace: "net:[4026531992]",
};
const expectedSelf = {
  ...processFacts,
  bootId: proc.bootId.trim(),
  startTime: "98765",
  controlGroup: "/actions/smoke",
  executable: proc.executable,
  pidNamespace: proc.pidNamespace,
  mountNamespace: proc.mountNamespace,
  networkNamespace: proc.networkNamespace,
};

function inertAddon() {
  const forbidden = () => {
    throw new Error("Manager operations must not run in this smoke.");
  };
  return {
    contract: "cloudx-managed-host-bridge-v2",
    observeSelf: vi.fn(() => ({ ...expectedSelf })),
    runtimeDependencies: vi.fn(() => ({
      "libsystemd.so.0": "/usr/lib/libsystemd.so.0",
      "libc.so.6": "/usr/lib/libc.so.6",
    })),
    observeService: vi.fn(forbidden),
    claimMain: vi.fn(forbidden),
    restrictNotifications: vi.fn(forbidden),
    waitParentRetirement: vi.fn(forbidden),
    ready: vi.fn(forbidden),
    placeSelfScope: vi.fn(forbidden),
    observeSelfScope: vi.fn(forbidden),
    observeRoleScope: vi.fn(forbidden),
  };
}

it("parses bounded self facts including a command name containing parentheses", async () => {
  const { parseSelfFacts } = await probe();
  expect(parseSelfFacts(proc, processFacts)).toEqual(expectedSelf);
});

it.each([
  ["pid", { stat: proc.stat.replace(/^431/, "432") }],
  ["parent", { stat: proc.stat.replace("S 420 ", "S 419 ") }],
  ["boot", { bootId: "not-a-boot-id\n" }],
  ["start time", { stat: proc.stat.replace("98765", "unknown") }],
  ["legacy cgroup", { cgroup: "7:memory:/actions/smoke\n" }],
  ["extra cgroup", { cgroup: proc.cgroup + "0::/other\n" }],
  ["executable", { executable: "node" }],
  ["namespace", { pidNamespace: "mnt:[4026531836]" }],
])("rejects malformed or mismatched %s facts", async (_name, change) => {
  const { parseSelfFacts } = await probe();
  expect(() => parseSelfFacts({ ...proc, ...change }, processFacts)).toThrow();
});

it("validates inert self/dladdr-shaped results without invoking any manager method", async () => {
  const { verifyAddonSelf } = await probe();
  const addon = inertAddon();
  const observation = verifyAddonSelf(addon, expectedSelf);
  expect(observation).toEqual({
    self: expectedSelf,
    libraries: addon.runtimeDependencies.mock.results[0].value,
  });
  expect(addon.observeSelf).toHaveBeenCalledExactlyOnceWith();
  expect(addon.runtimeDependencies).toHaveBeenCalledExactlyOnceWith();
  for (const name of [
    "observeService",
    "claimMain",
    "restrictNotifications",
    "waitParentRetirement",
    "ready",
    "placeSelfScope",
    "observeSelfScope",
    "observeRoleScope",
  ])
    expect(addon[name]).not.toHaveBeenCalled();
});

it("accepts only the coordinated v2 scope export inventory without invoking scope operations", async () => {
  const { verifyAddonSelf } = await probe();
  const addon = inertAddon();
  addon.contract = "cloudx-managed-host-bridge-v2";
  addon.placeSelfScope = vi.fn(() => { throw Error("Scope creation must not run in self smoke."); });
  addon.observeSelfScope = vi.fn(() => { throw Error("Scope observation must not run in self smoke."); });
  expect(verifyAddonSelf(addon, expectedSelf).self).toEqual(expectedSelf);
  expect(addon.placeSelfScope).not.toHaveBeenCalled();
  expect(addon.observeSelfScope).not.toHaveBeenCalled();
});

it.each(Object.keys(expectedSelf))(
  "rejects a foreign observed self %s",
  async (name) => {
    const { verifyAddonSelf } = await probe();
    const addon = inertAddon();
    addon.observeSelf.mockReturnValue({ ...expectedSelf, [name]: "foreign" });
    expect(() => verifyAddonSelf(addon, expectedSelf)).toThrow();
  },
);

it.each(["contract", "v1", "missing", "missing scope placement", "missing scope observation", "missing parent observer", "missing retirement join", "extra", "symbol", "nonfunction"])(
  "rejects a %s native export contract",
  async (change) => {
    const { verifyAddonSelf } = await probe();
    const addon = inertAddon();
    if (change === "contract") addon.contract = "another-contract";
    if (change === "v1") addon.contract = "cloudx-managed-host-bridge-v1";
    if (change === "missing") delete addon.ready;
    if (change === "missing scope placement") delete addon.placeSelfScope;
    if (change === "missing scope observation") delete addon.observeSelfScope;
    if (change === "missing parent observer") delete addon.observeRoleScope;
    if (change === "missing retirement join") delete addon.waitParentRetirement;
    if (change === "extra") addon.StartTransientUnit = () => {};
    if (change === "symbol") addon[Symbol("extra")] = true;
    if (change === "nonfunction") addon.observeService = true;
    expect(() => verifyAddonSelf(addon, expectedSelf)).toThrow(
      /export|contract/,
    );
    expect(addon.observeSelf).not.toHaveBeenCalled();
  },
);

it.each([
  {},
  { "libsystemd.so.0": "/usr/lib/libsystemd.so.0", "libc.so.6": "libc.so.6" },
  {
    "libsystemd.so.0": "/usr/lib/libsystemd.so.0",
    "libc.so.6": "/usr/lib/libc.so.6",
    unknown: "/tmp/foreign",
  },
  true,
])(
  "rejects incomplete or foreign dladdr dependency metadata %j",
  async (libraries) => {
    const { verifyAddonSelf } = await probe();
    const addon = inertAddon();
    addon.runtimeDependencies.mockReturnValue(libraries);
    expect(() => verifyAddonSelf(addon, expectedSelf)).toThrow(/dependenc/);
  },
);

async function sdk(name, version = "22.23.1") {
  const directory = path.join(temporary, name);
  await fs.mkdir(path.join(directory, "bin"), { recursive: true });
  await fs.mkdir(path.join(directory, "include", "node"), { recursive: true });
  const executable = path.join(directory, "bin", "node");
  await fs.writeFile(executable, "Inert metadata fixture; never executed.\n");
  await fs.writeFile(
    path.join(directory, "include", "node", "node_version.h"),
    version
      .split(".")
      .map(
        (part, index) =>
          `#define NODE_${["MAJOR", "MINOR", "PATCH"][index]}_VERSION ${part}`,
      )
      .join("\n") + "\n",
  );
  await fs.writeFile(
    path.join(directory, "include", "node", "node_api.h"),
    "Inert parser fixture; never compiled.\n",
  );
  return {
    directory,
    executable,
    headers: path.join(directory, "include", "node"),
  };
}

it("selects headers only beside the exact interpreter's SDK, not global Node headers", async () => {
  const { nodeSdkHeaders } = await probe();
  const fixture = await sdk("pinned-sdk");
  expect(await nodeSdkHeaders(fixture.executable, "22.23.1")).toBe(
    fixture.headers,
  );
});

it("rejects duplicate SDK version definitions instead of trusting the first macro", async () => {
  const { nodeSdkHeaders } = await probe();
  const fixture = await sdk("duplicate-version");
  await fs.appendFile(
    path.join(fixture.headers, "node_version.h"),
    "#define NODE_MAJOR_VERSION 25\n",
  );
  await expect(nodeSdkHeaders(fixture.executable, "22.23.1")).rejects.toThrow(
    /malformed/,
  );
});

it("rejects non-enumerable extra dladdr metadata instead of ignoring it", async () => {
  const { verifyAddonSelf } = await probe();
  const addon = inertAddon();
  const libraries = addon.runtimeDependencies();
  Object.defineProperty(libraries, "unexpected", { value: "/tmp/unexpected" });
  addon.runtimeDependencies.mockReturnValue(libraries);
  expect(() => verifyAddonSelf(addon, expectedSelf)).toThrow(/dependenc/);
});

it.each(["missing", "different", "symlink", "oversized"])(
  "refuses %s SDK metadata without searching elsewhere",
  async (kind) => {
    const { nodeSdkHeaders } = await probe();
    const fixture = await sdk(
      `sdk-${kind}`,
      kind === "different" ? "25.9.0" : "22.23.1",
    );
    const header = path.join(fixture.headers, "node_version.h");
    if (kind === "missing") await fs.rm(header);
    if (kind === "symlink") {
      await fs.rename(header, header + ".real");
      await fs.symlink(header + ".real", header);
    }
    if (kind === "oversized") await fs.writeFile(header, "x".repeat(65537));
    await expect(
      nodeSdkHeaders(fixture.executable, "22.23.1"),
    ).rejects.toThrow();
  },
);

it("rejects a different interpreter even with matching SDK metadata", async () => {
  const { nodeSdkHeaders } = await probe();
  const fixture = await sdk("wrong-interpreter");
  await expect(nodeSdkHeaders(fixture.executable, "25.9.0")).rejects.toThrow(
    /22\.23\.1/,
  );
});

it("hashes inert ELF-format fixtures against supplied map entries without claiming HostABI approval", async () => {
  const { observeLoadedLibraries } = await probe();
  const file = path.join(temporary, "inert-library");
  const bytes = Buffer.from([127, 69, 76, 70, 1]);
  await fs.writeFile(file, bytes, { mode: 0o444 });
  const observation = await observeLoadedLibraries(
    { "libc.so.6": file },
    new Set([file]),
  );
  expect(observation["libc.so.6"]).toMatchObject({
    path: file,
    size: bytes.length,
    digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  expect(observation["libc.so.6"]).not.toHaveProperty("approved");
  await expect(
    observeLoadedLibraries({ "libc.so.6": file }, new Set()),
  ).rejects.toThrow(/mapped/);
});

it.each(["not-elf", "writable", "empty"])(
  "refuses %s observed library bytes",
  async (kind) => {
    const { observeLoadedLibraries } = await probe();
    const file = path.join(temporary, `library-${kind}`);
    const bytes =
      kind === "empty"
        ? Buffer.alloc(0)
        : kind === "not-elf"
          ? Buffer.from("no ELF")
          : Buffer.from([127, 69, 76, 70, 1]);
    await fs.writeFile(file, bytes, {
      mode: kind === "writable" ? 0o666 : 0o444,
    });
    if (kind === "writable") await fs.chmod(file, 0o666);
    await expect(
      observeLoadedLibraries({ "libc.so.6": file }, new Set([file])),
    ).rejects.toThrow();
  },
);

it("reads the Ubuntu release through its explicit canonical metadata target", async () => {
  const { readUbuntuRelease } = await probe();
  const file = path.join(temporary, "os-release");
  await fs.writeFile(file + ".real", 'ID=ubuntu\nVERSION_ID="26.04"\n');
  await fs.symlink(file + ".real", file);
  expect(await readUbuntuRelease(file)).toEqual({
    id: "ubuntu",
    versionId: "26.04",
  });
});

it.each([
  'ID=ubuntu\nVERSION_ID="24.04"\n',
  'ID=debian\nVERSION_ID="26.04"\n',
  "x".repeat(16385),
])("refuses another or oversized OS metadata input %#", async (text) => {
  const { readUbuntuRelease } = await probe();
  const file = path.join(temporary, `wrong-os-${text.length}`);
  await fs.writeFile(file, text);
  await expect(readUbuntuRelease(file)).rejects.toThrow();
});

it("runs the real CLI and refuses missing arguments instead of silently skipping the smoke", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./managed-bridge-smoke.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Usage: managed-bridge-smoke/);
  expect(result.stdout).toBe("");
});

it("imports the actual cold probe and builder without npm installation or node_modules ancestry", async () => {
  const checkout = path.join(temporary, "cold-source");
  await fs.mkdir(path.join(checkout, "scripts", "ci"), { recursive: true });
  await fs.mkdir(path.join(checkout, "scripts", "release"));
  let ancestor = checkout;
  while (true) {
    await expect(
      fs.lstat(path.join(ancestor, "node_modules")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  for (const file of [
    "scripts/ci/managed-bridge-smoke.mjs",
    "scripts/release/build-managed-host-bridge.mjs",
    "scripts/release/manifest.mjs",
  ])
    await fs.copyFile(file, path.join(checkout, file));
  const result = spawnSync(
    process.execPath,
    [path.join(checkout, "scripts/ci/managed-bridge-smoke.mjs")],
    {
      cwd: checkout,
      env: { ...process.env, NODE_PATH: "" },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Usage: managed-bridge-smoke/);
  expect(result.stderr).not.toMatch(/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/);
  expect(result.stdout).toBe("");
});

it("refuses local smoke execution before compiling or loading any addon", async () => {
  const { runManagedBridgeSmoke } = await probe();
  vi.stubEnv("GITHUB_ACTIONS", "false");
  try {
    await expect(
      runManagedBridgeSmoke(path.join(temporary, "not-created")),
    ).rejects.toThrow(/disposable|GitHub/);
    await expect(
      fs.stat(path.join(temporary, "not-created")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("executes the real builder's missing prerequisite refusal without compiling native code", async () => {
  const { buildManagedHostBridge } =
    await import("../release/build-managed-host-bridge.mjs");
  const outputDirectory = path.join(temporary, "missing-libsystemd");
  await expect(
    buildManagedHostBridge({
      compiler: "/usr/bin/cc",
      nodeIncludeDirectory: "/not-selected/headers",
      pkgConfig: "/usr/bin/false",
      outputDirectory,
    }),
  ).rejects.toThrow(/libsystemd.*development/);
  await expect(fs.stat(outputDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("adds an unconditional Ubuntu26 smoke without changing existing Ubuntu24 lifecycle runners or protected aggregate identities", async () => {
  const workflow = parseDocument(
    await fs.readFile(".github/workflows/ci.yml", "utf8"),
  ).toJS();
  const { jobs } = workflow;
  const job = jobs["managed-bridge-smoke"];
  expect(job).toBeDefined();
  expect(job["runs-on"]).toBe("ubuntu-26.04");
  expect(job.permissions ?? workflow.permissions).toEqual({ contents: "read" });
  expect(job).not.toHaveProperty("if");
  expect(job).not.toHaveProperty("continue-on-error");
  expect(jobs.typescript.needs).toEqual([
    "managed-bridge-smoke",
    "managed-bridge-manager",
  ]);
  for (const name of [
    "typescript",
    "clean-install",
    "installed-upgrade",
    "lifecycle-revisions",
    "release-assembly",
  ])
    expect(jobs[name]["runs-on"]).toBe("ubuntu-24.04");
  expect(jobs.aggregate.needs).toContain("typescript");
  expect(jobs.aggregate.if).toBe("always()");
  const node = job.steps.find((step) =>
    step.uses?.startsWith("actions/setup-node@"),
  );
  expect(node.with["node-version"]).toBe("22.23.1");
  const checkout = job.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  expect(checkout.with).toEqual({
    ref: "${{ github.sha }}",
    "persist-credentials": false,
  });
  const runs = job.steps.filter((step) => step.run);
  expect(runs.map((step) => step.run).join("\n")).toContain(
    "sudo apt-get install --yes --no-install-recommends libsystemd-dev",
  );
  const compile = runs.find(
    (step) =>
      step.name === "Compile, load and observe only the native bridge self",
  );
  expect(compile.run).toBe(
    'node scripts/ci/managed-bridge-smoke.mjs "$RUNNER_TEMP/managed-bridge-smoke"',
  );
  expect(compile).not.toHaveProperty("if");
  expect(compile).not.toHaveProperty("continue-on-error");
  const upload = job.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  expect(upload.if).toBe("always()");
  expect(upload.with.path).toBe(
    "${{ runner.temp }}/managed-bridge-smoke/*.json",
  );
  expect(upload.with["if-no-files-found"]).toBe("error");
  expect(
    runs.some((step) =>
      /npm (?:ci|install)|systemctl|systemd-run|approveRelease/.test(step.run),
    ),
  ).toBe(false);
});

it("executes the actual workflow probe command once and refuses local native execution, not a no-op success", async () => {
  const { jobs } = parseDocument(
    await fs.readFile(".github/workflows/ci.yml", "utf8"),
  ).toJS();
  const job = jobs["managed-bridge-smoke"];
  const command = job.steps.find(
    (step) =>
      step.name === "Compile, load and observe only the native bridge self",
  ).run;
  expect(
    job.steps.filter((step) =>
      step.run?.includes("node scripts/ci/managed-bridge-smoke.mjs"),
    ),
  ).toHaveLength(1);
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-euo", "pipefail", "-c", command],
    {
      env: { ...process.env, GITHUB_ACTIONS: "false", RUNNER_TEMP: temporary },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/disposable GitHub-hosted/);
  expect(result.stdout).toBe("");
  await expect(
    fs.stat(path.join(temporary, "managed-bridge-smoke", "build")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("the actual aggregate rejects the skipped TypeScript result caused by a failed bridge prerequisite", async () => {
  const { jobs } = parseDocument(
    await fs.readFile(".github/workflows/ci.yml", "utf8"),
  ).toJS();
  expect(jobs.typescript.needs).toEqual([
    "managed-bridge-smoke",
    "managed-bridge-manager",
  ]);
  expect(jobs.typescript).not.toHaveProperty("if");
  const gate = jobs.aggregate.steps.find(
    (step) => step.name === "Require every merge gate",
  );
  const env = Object.fromEntries(
    Object.keys(gate.env).map((name) => [
      name,
      name === "TYPESCRIPT_RESULT" ? "skipped" : "success",
    ]),
  );
  env.WORKFLOW_EVENT = "pull_request";
  env.IDENTITY_STATE = "current";
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-euo", "pipefail", "-c", gate.run],
    {
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    "TYPESCRIPT_RESULT was skipped; expected success",
  );
});

it("initializes failure evidence without claiming a completed compile/load", async () => {
  const { jobs } = parseDocument(
    await fs.readFile(".github/workflows/ci.yml", "utf8"),
  ).toJS();
  const runnerTemp = path.join(temporary, "workflow-evidence");
  await fs.mkdir(runnerTemp);
  const result = spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-euo",
      "pipefail",
      "-c",
      jobs["managed-bridge-smoke"].steps[0].run,
    ],
    {
      env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const evidence = path.join(runnerTemp, "managed-bridge-smoke");
  expect((await fs.stat(evidence)).mode & 0o777).toBe(0o700);
  expect(
    JSON.parse(await fs.readFile(path.join(evidence, "setup.json"), "utf8")),
  ).toEqual({ kind: "managed-bridge-self-smoke", result: "setup-started" });
});
