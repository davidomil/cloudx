import { beforeEach, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants } from "node:fs";

const model = vi.hoisted(() => ({ actor: { argv: [] }, context: null }));
vi.mock("node:process", () => ({ default: model.actor }));
vi.mock("node:fs/promises", () => ({ default: {
  copyFile: vi.fn(async (...args) => { model.context.step("copy signed approval"); model.context.copyArgs = args; }),
  chmod: vi.fn(async (...args) => { model.context.step("seal installed approval"); model.context.chmodArgs = args; }),
  open: vi.fn(async () => ({ sync: async () => model.context.step("fsync approval bytes"), close: async () => model.context.step("close approval handle") })),
} }));
vi.mock("./artifact-file.mjs", () => ({ hashFile: async (file, expected, options) => {
  model.context.step(expected ? "verify approval copy" : "hash original approval");
  if (expected) expect(options).toEqual({ immutable: true });
  else expect(options).toEqual({ maxBytes: 8 * 1024 * 1024 });
  return model.context.approval;
} }));
vi.mock("./journal.mjs", () => ({
  ReleaseJournal: class {
    constructor(root) { this.root = root; model.context.journal = this; }
    bindOriginalMutator(custody, epoch) {
      expect(custody).toBe(model.context.allocation.custody); expect(epoch).toEqual({ epoch: 0 });
      model.context.step("bind original epoch");
    }
  },
  trustedDirectory: async directory => { model.context.step("create installed catalog"); expect(directory).toBe(model.context.configuration.host.approvalDirectory); },
  syncDirectory: async directory => { model.context.syncedDirectories.push(directory); },
}));
vi.mock("./artifact-store.mjs", () => ({ ArtifactStore: class { constructor({ root }) { this.root = root; model.context.store = this; } } }));
vi.mock("./managed-startup-config.mjs", () => ({ ManagedStartupConfig: { read: async file => {
  model.context.step("read retained startup"); expect(file).toBe(model.context.startup.file); return model.context.startup;
} } }));
vi.mock("./managed-distribution-trust.mjs", () => ({ ManagedDistributionTrust: { read: async () => {
  model.context.step("read root trust"); return model.context.trust;
} } }));
vi.mock("./managed-startup-seed.mjs", () => ({ ManagedStartupSeed: { open: async input => {
  model.context.step("open authenticated seed");
  expect(input).toEqual({ catalog: model.context.seedCatalog, seedDirectory: model.context.configuration.seedDirectory,
    selection: model.context.configuration.firstInstall.selection });
  return model.context.seed;
} } }));
vi.mock("./managed-host-runtime.mjs", () => ({
  ManagedHostRuntime: class { bridge() { return model.context.bridge; } },
  managedBootstrapComponents: manifest => manifest.components,
}));
vi.mock("./systemd-managed-host-placement.mjs", () => ({ SystemdManagedHostPlacement: class {
  constructor({ bridge }) { expect(bridge).toBe(model.context.bridge); model.context.placement = this; }
  async captureCoordinator() { model.context.step("capture original coordinator"); return model.context.invocation; }
} }));
vi.mock("./managed-host-installer.mjs", () => ({
  ManagedHostInstaller: { allocate: async input => {
    model.context.step("allocate fresh installation"); model.context.allocationInput = input; return model.context.allocation;
  } },
  assertManagedInstallerCustody: async (grant, source) => {
    expect(grant).toBe(model.context.allocation.grant);
    expect(source).toEqual({ root: model.context.configuration.host.root, custody: model.context.allocation.custody });
    model.context.hooks.get("custody current")?.();
  },
}));
vi.mock("./systemd-candidate-manager.mjs", () => ({ SystemdCandidateManager: class {} }));
vi.mock("./candidate-supervisor.mjs", () => ({ CandidateSupervisor: class {
  constructor(input) { model.context.supervisor = this; model.context.supervisorInput = input; }
} }));
vi.mock("./validation.mjs", () => ({ ContainedCandidateValidator: class {
  constructor(input) { model.context.validatorInput = input; }
  async validate() { throw Error("The installer recipe must not dispatch validation outside its actual owner."); }
} }));
vi.mock("./release-owner.mjs", () => ({ InstallationOwner: class {
  constructor(input) { model.context.owner = this; model.context.ownerInput = input; }
  bindBootstrapCustody(custody) { expect(custody).toBe(model.context.allocation.custody); model.context.step("bind original custody"); }
  async initializeManagedBootstrapInstaller(grant) { expect(grant).toBe(model.context.allocation.grant); model.context.step("initialize managed installer"); }
  async prepareManagedFirstInstall(input) {
    expect(input).toEqual({ startup: model.context.startup, seed: model.context.seed });
    model.context.step("prepare offline release through owner"); return model.context.operation;
  }
  async reserveFirstManagedBootstrap(input, source) {
    expect(input).toEqual({ operationId: model.context.operation.id, expectedGeneration: 0 });
    expect(source).toEqual({ startup: model.context.startup, placement: model.context.placement, invocation: model.context.invocation });
    model.context.step("reserve original managed child"); return model.context.reference;
  }
} }));
vi.mock("./managed-bootstrap-transfer.mjs", () => ({ ManagedBootstrapTransfer: class {
  constructor(source) { model.context.transferInput = source; }
  async start(reference, { signal }) {
    expect(reference).toBe(model.context.reference); expect(signal).toBeInstanceOf(AbortSignal); expect(signal.aborted).toBe(false);
    model.context.step("dispatch original managed child");
  }
  async delegate(reference) {
    expect(reference).toBe(model.context.reference); model.context.step("join prepared ownership");
    return model.context.prepared;
  }
} }));

async function fixture(failAt) {
  vi.resetModules();
  model.actor.argv = [];
  const entry = await import("./managed-install-entry.mjs");
  const { ManagedHostRuntime } = await import("./managed-host-runtime.mjs");
  const script = fileURLToPath(new URL("./managed-install-entry.mjs", import.meta.url));
  const digest = "sha256:" + "a".repeat(64);
  const root = "/source/installation";
  const configuration = { seedDirectory: "/source/seeds/" + "a".repeat(64),
    host: { root, approvalDirectory: root + "/approvals" },
    firstInstall: { operationId: "first-install", domains: ["sessions"], selection: { digest } } };
  const context = { entry, configuration, trace: [], hooks: new Map(), syncedDirectories: [], bridge: Object.freeze({}), invocation: Object.freeze({}),
    failure: Error("The original installer fixture failed."), approval: { digest: "sha256:" + "b".repeat(64), size: 123 },
    step(name) { this.trace.push(name); this.hooks.get(name)?.(); if (name === failAt) throw this.failure; },
    reference: { operationId: "first-install", attempt: "attempt", transferId: "transfer" },
    operation: { id: "first-install", stage: "ready", manifestDigest: digest } };
  model.context = context;
  context.prepared = Object.freeze({ transfer: context.reference, phase: "prepared" });
  const manifest = { entrypoints: { node: { componentId: "core", path: "node" }, installer: { componentId: "core", path: path.basename(script) } },
    components: [{ id: "core", digest, files: [{ path: "node", mode: 0o555 }, { path: path.basename(script), mode: 0o555 }] }] };
  context.manifest = manifest;
  context.seedCatalog = { directory: configuration.seedDirectory + "/approvals", resolve: async () => {
    context.step("resolve original seed approval"); return { manifest, approvedDigest: digest };
  } };
  context.startup = { file: "/source/startup.json", configuration, assertCurrent: async () => context.hooks.get("startup current")?.() };
  context.seed = { directory: configuration.seedDirectory, approvedDigest: digest, catalog: context.seedCatalog,
    store: { componentPath: () => path.dirname(script) }, runtime: Object.freeze(new ManagedHostRuntime()),
    assertCurrent: async () => context.hooks.get("seed current")?.(),
    executionProfile: async allocation => { expect(allocation).toBe(context.allocation); context.step("observe signed finite profile"); return context.profile; } };
  context.profile = Object.freeze({ id: "source-profile" });
  context.trust = { assertCurrent: async () => context.hooks.get("trust current")?.(),
    catalogAt: directory => directory === context.seedCatalog.directory ? context.seedCatalog : { resolve: async () => {
      context.step("verify installed signed approval"); expect(directory).toBe(configuration.host.approvalDirectory);
      return { manifest, approvedDigest: digest };
    } } };
  context.allocation = { grant: Object.freeze({}), custody: { root } };
  Object.assign(model.actor, { pid: 701, ppid: 42, getuid: () => 1002, geteuid: () => 1002,
    execPath: path.join(path.dirname(script), "node"),
    argv: [path.join(path.dirname(script), "node"), script, context.startup.file],
    env: { NOTIFY_SOCKET: "@source/notify" }, exit: vi.fn() });
  return context;
}

beforeEach(() => { vi.clearAllMocks(); });

it("exports the fixed original managed installer entry", async () => {
  const entry = await import("./managed-install-entry.mjs");
  expect(entry.runManagedFirstInstall).toBeTypeOf("function");
});

it("joins original offline preparation and exact managed child ownership before allowing A to retire", async () => {
  const context = await fixture();
  expect(await context.entry.runManagedFirstInstall()).toBe(context.prepared);
  expect(context.trace).toEqual(["read retained startup", "read root trust", "open authenticated seed", "resolve original seed approval",
    "capture original coordinator", "allocate fresh installation", "observe signed finite profile", "bind original epoch", "bind original custody",
    "initialize managed installer", "hash original approval", "create installed catalog", "copy signed approval", "seal installed approval",
    "verify approval copy", "fsync approval bytes", "close approval handle", "verify installed signed approval",
    "prepare offline release through owner", "reserve original managed child", "dispatch original managed child", "join prepared ownership"]);
  expect(context.copyArgs).toEqual([context.seedCatalog.directory + "/" + "a".repeat(64) + ".json",
    context.configuration.host.approvalDirectory + "/" + "a".repeat(64) + ".json", constants.COPYFILE_EXCL]);
  expect(context.chmodArgs[1]).toBe(0o444);
  expect(context.syncedDirectories).toEqual(["/source/installation/approvals", "/source/installation", "/source"]);
  expect(context.ownerInput.preparationAuthority).toBe(context.supervisor);
  expect(context.ownerInput.settlementAuthority).toBe(context.supervisor);
  expect(context.transferInput).toMatchObject({ journal: context.journal, owner: context.owner, store: context.store,
    placement: context.placement, custody: context.allocation.custody, startup: context.startup, coordinator: context.invocation });
  expect(model.actor.exit).not.toHaveBeenCalled();
});

it.each(["read retained startup", "read root trust", "open authenticated seed", "resolve original seed approval", "capture original coordinator",
  "allocate fresh installation", "observe signed finite profile", "bind original epoch", "bind original custody", "initialize managed installer",
  "hash original approval", "create installed catalog", "copy signed approval", "seal installed approval", "verify approval copy",
  "fsync approval bytes", "close approval handle", "verify installed signed approval", "prepare offline release through owner",
  "reserve original managed child", "dispatch original managed child", "join prepared ownership"])("preserves %s failure without retiring A or replaying the recipe", async step => {
  const context = await fixture(step);
  await expect(context.entry.runManagedFirstInstall()).rejects.toBe(context.failure);
  expect(context.trace.at(-1)).toBe(step === "fsync approval bytes" ? "close approval handle" : step);
  expect(model.actor.exit).not.toHaveBeenCalled();
  const effects = [...context.trace];
  await expect(context.entry.runManagedFirstInstall()).rejects.toThrow(/replay/);
  expect(context.trace).toEqual(effects);
});

it.each(["caller options", "extra argv", "relative path", "absent notification", "invalid notification"])("refuses %s before reading trust or startup", async scenario => {
  const context = await fixture();
  if (scenario === "extra argv") model.actor.argv.push("--profile");
  if (scenario === "relative path") model.actor.argv[2] = "startup.json";
  if (scenario === "absent notification") delete model.actor.env.NOTIFY_SOCKET;
  if (scenario === "invalid notification") model.actor.env.NOTIFY_SOCKET = "relative/socket";
  await expect(scenario === "caller options" ? context.entry.runManagedFirstInstall({}) : context.entry.runManagedFirstInstall()).rejects.toThrow(/fixed original/);
  expect(context.trace).toEqual([]);
});

it.each(["interpreter", "installer entry", "unsigned entry", "runtime copy", "digest"])("refuses %s before native coordinator capture or allocation", async changed => {
  const context = await fixture();
  if (changed === "interpreter") { model.actor.execPath = "/foreign/node"; model.actor.argv[0] = model.actor.execPath; }
  if (changed === "installer entry") context.manifest.entrypoints.installer.path = "foreign.mjs";
  if (changed === "unsigned entry") context.manifest.components[0].files[1].mode = 0o444;
  if (changed === "runtime copy") context.seed.runtime = { ...context.seed.runtime };
  if (changed === "digest") context.seed.approvedDigest = "sha256:" + "b".repeat(64);
  await expect(context.entry.runManagedFirstInstall()).rejects.toThrow(/original|exact|signed/);
  expect(context.trace).not.toContain("capture original coordinator");
  expect(context.trace).not.toContain("allocate fresh installation");
});

it.each(["parent", "uid", "argv", "notification"])("stops on original %s drift without dispatching a managed child", async changed => {
  const context = await fixture();
  context.hooks.set("prepare offline release through owner", () => {
    if (changed === "parent") model.actor.ppid++;
    if (changed === "uid") model.actor.getuid = () => 1003;
    if (changed === "argv") model.actor.argv[2] = "/source/foreign.json";
    if (changed === "notification") model.actor.env.NOTIFY_SOCKET = "@foreign/notify";
  });
  await expect(context.entry.runManagedFirstInstall()).rejects.toThrow(/original managed installer process/);
  expect(context.trace).not.toContain("reserve original managed child");
});

it.each(["wrong operation", "unready operation", "foreign digest", "false prepared"])("refuses %s rather than reporting a finished installation", async changed => {
  const context = await fixture();
  if (changed === "wrong operation") context.operation.id = "another";
  if (changed === "unready operation") context.operation.stage = "blocked";
  if (changed === "foreign digest") context.operation.manifestDigest = "sha256:" + "b".repeat(64);
  if (changed === "false prepared") context.prepared = { transfer: context.reference, phase: "complete" };
  await expect(context.entry.runManagedFirstInstall()).rejects.toThrow(/exact|original managed/);
  expect(model.actor.exit).not.toHaveBeenCalled();
  if (changed !== "false prepared") expect(context.trace).not.toContain("reserve original managed child");
});

it.each(["startup current", "trust current", "seed current"])("rechecks %s after coordinator capture before allocating any installation", async source => {
  const context = await fixture();
  let changed = false;
  context.hooks.set("capture original coordinator", () => { changed = true; });
  context.hooks.set(source, () => { if (changed) throw context.failure; });
  await expect(context.entry.runManagedFirstInstall()).rejects.toBe(context.failure);
  expect(context.trace).not.toContain("allocate fresh installation");
});

it("retains the approval fsync failure as primary when closing its descriptor also fails", async () => {
  const context = await fixture("fsync approval bytes");
  const closeFailure = Error("The inert approval descriptor close failed.");
  context.hooks.set("close approval handle", () => { throw closeFailure; });
  const rejected = await context.entry.runManagedFirstInstall().then(() => { throw Error("Both approval failures were lost."); }, error => error);
  expect(rejected).toBeInstanceOf(AggregateError);
  expect(rejected.errors).toEqual([context.failure, closeFailure]);
  expect(rejected.cause).toBe(context.failure);
  expect(context.trace).not.toContain("prepare offline release through owner");
});
