import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { create } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import {
  manifestDigest,
  validateManifest,
  resolveComponentClosure,
} from "./manifest.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { ArtifactStore } from "./artifact-store.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { processIdentity } from "./process-identity.mjs";
import { packComponent } from "./pack.mjs";
import { writeRuntimeRoleFixture } from "./fixtures/runtime-compatibility-source.mjs";

const roots = [];
const leaseProcesses = [];
async function writable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory()) await writable(path.join(directory, entry.name));
}
afterEach(async () => {
  for (const { child, exited } of leaseProcesses.splice(0)) {
    child.kill("SIGKILL");
    await exited;
  }
  for (const root of roots.splice(0)) {
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});
const hash = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
function execution() {
  return {
    executionId: randomUUID(),
    bootId: "11111111-1111-1111-1111-111111111111",
    pidNamespace: "pid:[1234]",
    owner: {
      kind: "forge",
      workerId: "test-worker",
      attemptId: randomUUID(),
      tabId: "test-tab",
    },
  };
}
function authorityFor(scope, receiptId, outcome = "completed") {
  return {
    verifySettlement: vi.fn(async () => ({
      receiptId,
      scope,
      outcome,
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
    })),
  };
}
async function identity(pid = process.pid) {
  return { pid, identity: await processIdentity(pid) };
}
async function liveOwner() {
  const child = spawn(
    process.execPath,
    ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  leaseProcesses.push({ child, exited });
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("error", reject);
  });
  return {
    owner: await identity(child.pid),
    execution: execution(),
    exit: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-release-"));
  roots.push(root);
  const journal = new ReleaseJournal(path.join(root, "installation"));
  const store = new ArtifactStore({
    root: path.join(root, "installation/artifacts"),
    allowLocalSources: true,
  });
  const observeCandidate = vi.fn(async (active) => ({
    generation: active.generation,
    manifestDigest: active.manifestDigest,
    runtimeReady: true,
    attachmentsReady: true,
    writerGeneration: active.runtimes?.web?.generation ?? active.generation,
    runtimes: Object.fromEntries(
      await Promise.all(
        Object.entries(active.runtimes ?? {}).map(async ([role, selected]) => [
          role,
          await sourceRoleObservation(active, role, selected, await identity()),
        ]),
      ),
    ),
  }));
  // These injected source observations exercise policy only. They do not certify real launch ancestry.
  async function sourceRoleObservation(active, role, selected, processOwner) {
    const state = await journal.read();
    const origin = Object.values(state.operations).find(
      (operation) => operation.manifestDigest === selected.manifestDigest,
    );
    return {
      ...selected,
      hostInstanceId: "source-host",
      allocationDigest: hash(
        `source-allocation:${selected.launchRef?.allocationId}`,
      ),
      components: resolveComponentClosure(origin.manifest, [
        origin.manifest.entrypoints[role].componentId,
      ]),
      instanceId: `source-instance:${role}:${selected.generation}`,
      executionId: `source-execution:${role}:${selected.generation}`,
      endpoint: `/source-only/${role}-${selected.generation}.sock`,
      owner: processOwner,
    };
  }
  async function observe(input) {
    await journal.withTransaction((state) => {
      for (const [role, selected] of Object.entries(
        state.active?.runtimes ?? {},
      ))
        selected.launchRef ??= {
          operationId: state.active.operationId,
          role,
          allocationId: `source-allocation:${role}:${selected.generation}`,
        };
    });
    return owner.observe(input);
  }
  const validationReceipts = new Map();
  const validateCandidate = vi.fn(async (manifest, context) => {
    const receiptRef = `validation-${context.attempt}`;
    validationReceipts.set(receiptRef, {
      receiptId: receiptRef,
      outcome: "completed",
      scope: {
        purpose: "preparation",
        resourceId: context.operationId,
        revision: 0,
        execution: context.preparationExecution,
        attempt: context.attempt,
        manifestDigest: manifestDigest(manifest),
      },
    });
    return {
      checks: [],
      passed: true,
      operationId: context.operationId,
      attempt: context.attempt,
      manifestDigest: manifestDigest(manifest),
      receiptRef,
    };
  });
  const owner = new InstallationOwner({
    journal,
    store,
    validateCandidate,
    observeCandidate,
    settlementAuthority: {
      verifySettlement: async ({ receiptRef }) => {
        const proof = validationReceipts.get(receiptRef);
        if (!proof)
          throw new Error(
            "A trusted completion authority has no settled execution receipt.",
          );
        return proof;
      },
    },
  });
  owner.preparationAuthority = {
    allocate: async (op) => ({
      execution: {
        ...execution(),
        owner: {
          kind: "installation",
          hostInstanceId: "11111111-1111-4111-8111-111111111111",
          operationId: op.id,
          attemptId: op.attempt,
        },
      },
      allocationDigest: hash("allocation"),
    }),
    settlementFor: async () => {
      throw new Error(
        "A trusted completion authority has no settled execution receipt.",
      );
    },
  };
  async function release(version, ids = ["cloudx", "codex", "claude"]) {
    const components = [];
    for (const id of ids) {
      const source = path.join(root, `${id}-${version}`);
      await fs.mkdir(source);
      const body = `#!/bin/sh\nprintf '${id} ${version}\\n'\n`;
      await fs.writeFile(path.join(source, "runtime"), body, { mode: 0o755 });
      if (["cloudx", "codex"].includes(id)) for (const role of ["web", "lifecycle"]) await writeRuntimeRoleFixture({ directory: source, role, marker: `${id}-${version}` });
      components.push(await packComponent({ id, version, directory: source, outputDirectory: root, sourceBaseUrl: pathToFileURL(root + "/").href, provenance: "controlled source model, not native runtime qualification" }));
    }
    return {
      schema: 3,
      release: version,
      platform: `${process.platform}-${process.arch}`,
      components,
      contracts: { lifecycle: 1, broker: 1, state: "fixture-v1" },
      capabilities: { models: ["fixture"], settings: ["sandbox"] },
      budgets: {
        fixtureBytes: 1024,
        fixtureInodes: 8,
        headroomBytes: 4096,
        headroomInodes: 8,
      },
      checks: [],
    };
  }
  const prepare = async (id, manifest, expectedGeneration = 0) =>
    owner.prepare({
      operationId: id,
      manifest,
      approvedDigest: manifestDigest(manifest),
      expectedGeneration,
    });
  return {
    root,
    journal,
    store,
    owner,
    release,
    prepare,
    validateCandidate,
    observeCandidate,
    observe,
    sourceRoleObservation,
  };
}

it.each(["prepare", "prepareUpdate"])("%s preserves an occupied new preparation ID before installing or validating", async action => {
  const source = await fixture();
  const manifest = await source.release("held-lease");
  const lease = { id: "prepared:held-operation", kind: "unknown-hold", components: ["sha256:" + "e".repeat(64)],
    consumer: { retain: "unrecognized original work" } };
  await source.journal.withTransaction(state => { state.leases[lease.id] = lease; });
  expect(dependencyRoots(await source.journal.read()).has(lease.components[0])).toBe(true);
  await expect(source.owner[action]({ operationId: "held-operation", manifest, approvedDigest: manifestDigest(manifest), expectedGeneration: 0 }))
    .rejects.toThrow(/existing.*lease|occupied|replac/i);
  const state = await source.journal.read();
  expect(state.leases[lease.id]).toEqual(lease);
  expect(state.operations["held-operation"]).toBeUndefined();
  expect(dependencyRoots(state).has(lease.components[0])).toBe(true);
  expect(source.validateCandidate).not.toHaveBeenCalled();
  await expect(fs.lstat(source.store.root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires the exact approved manifest and runtime platform before installation", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  expect(() =>
    validateManifest(manifest, { approvedDigest: hash("other") }),
  ).toThrow("approved");
  const wrong = { ...manifest, platform: "other-platform" };
  expect(() =>
    validateManifest(wrong, { approvedDigest: manifestDigest(wrong) }),
  ).toThrow("platform");
  manifest.components[0].source.provenance = "";
  expect(() =>
    validateManifest(manifest, { approvedDigest: manifestDigest(manifest) }),
  ).toThrow("provenance");
  expect((await f.journal.read()).active).toBeNull();
});

it("prepares only missing components and keeps the active release until an observed commit", async () => {
  const f = await fixture(),
    first = await f.release("1");
  await f.prepare("first", first);
  expect((await f.journal.read()).active).toBeNull();
  await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
  expect((await f.journal.read()).operations.first.stage).toBe("committed");
  await f.observe({ operationId: "first" });
  const second = await f.release("2", ["cloudx"]);
  second.components.push(...first.components.slice(1));
  const install = vi.spyOn(f.store, "install");
  await f.prepare("second", second, 1);
  expect(install).toHaveBeenCalledTimes(1);
  expect((await f.journal.read()).active.manifestDigest).toBe(
    manifestDigest(first),
  );
  await f.owner.promote({ operationId: "second", expectedGeneration: 1 });
  await f.owner.collect();
  expect(await f.store.has(first.components[0])).toBe(true);
  f.observeCandidate.mockResolvedValueOnce({
    generation: 2,
    manifestDigest: manifestDigest(second),
    runtimeReady: true,
    attachmentsReady: false,
    writerGeneration: 2,
  });
  await expect(f.observe({ operationId: "second" })).rejects.toThrow(
    "observation",
  );
  await f.owner.collect();
  expect(await f.store.has(first.components[0])).toBe(true);
  await f.observe({ operationId: "second" });
  await f.owner.collect();
  expect(await f.store.has(first.components[0])).toBe(false);
  expect((await f.journal.read()).active.generation).toBe(2);
});

it("reserves missing download plus extraction overlap on the actual filesystem before copying", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  const capacity = vi.spyOn(f.store, "capacity").mockResolvedValue({
    device: "fixture",
    availableBytes: 1,
    availableInodes: 1,
  });
  const install = vi.spyOn(f.store, "install");
  await expect(f.prepare("full", manifest)).rejects.toThrow("capacity");
  expect(capacity).toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect((await f.journal.read()).active).toBeNull();
  expect((await f.journal.read()).operations.full.diagnostic).toContain(
    "capacity",
  );
});

it("rejects corrupt downloads without making an artifact selectable", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  const component = manifest.components[0];
  await fs.writeFile(
    new URL(component.source.url),
    Buffer.alloc(component.size, 5),
  );
  await expect(f.prepare("corrupt", manifest)).rejects.toThrow("digest");
  expect(await f.store.has(component)).toBe(false);
  expect((await f.journal.read()).active).toBeNull();
});

it("rejects links and undeclared entries before extracting them", async () => {
  const f = await fixture(),
    manifest = await f.release("1", ["cloudx"]);
  const component = manifest.components[0];
  const directory = path.join(f.root, "cloudx-1");
  await fs.symlink("/etc/passwd", path.join(directory, "link"));
  const archive = new URL(component.source.url);
  await create({ file: archive.pathname, cwd: directory, portable: true }, [
    "runtime",
    "link",
  ]);
  const bytes = await fs.readFile(archive);
  component.digest = hash(bytes);
  component.size = bytes.length;
  await expect(f.prepare("link", manifest)).rejects.toThrow("entry");
  expect(await f.store.has(component)).toBe(false);
});

it("admits one operation and commits the expected generation exactly once", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  await f.prepare("one", manifest);
  await expect(f.prepare("two", manifest)).rejects.toThrow("operation");
  await f.prepare("one", manifest);
  expect(f.validateCandidate).toHaveBeenCalledTimes(1);
  await expect(
    f.owner.promote({ operationId: "one", expectedGeneration: 1 }),
  ).rejects.toThrow("generation");
  await f.owner.promote({ operationId: "one", expectedGeneration: 0 });
  await f.owner.promote({ operationId: "one", expectedGeneration: 0 });
  expect((await f.journal.read()).active.generation).toBe(1);
});

it.each([
  ["lifecycle", 2],
  ["broker", 2],
  ["state", "fixture-v2"],
])(
  "rejects an unsupported %s contract before the generation commit",
  async (contract, value) => {
    const f = await fixture(),
      first = await f.release("1");
    await f.prepare("first", first);
    await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
    await f.observe({ operationId: "first" });
    const previous = (await f.journal.read()).active;
    const candidate = await f.release("2");
    candidate.contracts[contract] = value;
    await f.prepare("unsupported", candidate, 1);
    await expect(
      f.owner.promote({ operationId: "unsupported", expectedGeneration: 1 }),
    ).rejects.toThrow(/unsupported.*maintenance/i);
    const state = await f.journal.read();
    expect(state.active).toEqual(previous);
    expect(state.operations.unsupported.stage).toBe("ready");
    expect(state.leases["prepared:unsupported"]).toBeDefined();
    expect(state.leases["previous:unsupported"]).toBeUndefined();
  },
);

it.each(["preparing", "verifying", "ready", "committed"])(
  "reconciles termination at %s without inventing activation or replaying checks",
  async (stage) => {
    const f = await fixture(),
      manifest = await f.release("1");
    await f.prepare("crash", manifest);
    await f.journal.withTransaction((state) => {
      state.operations.crash.stage = stage;
      state.operations.crash.preparer = {
        pid: process.pid,
        identity: "00000000-0000-0000-0000-000000000000:1",
      };
    });
    if (stage === "committed")
      await f.journal.withTransaction((state) => {
        state.active = {
          generation: 1,
          manifestDigest: manifestDigest(manifest),
          components: manifest.components.map((c) => c.digest),
          contracts: manifest.contracts,
          operationId: "crash",
        };
      });
    if (["preparing", "verifying"].includes(stage)) {
      await expect(f.owner.reconcile({ operationId: "crash" })).rejects.toThrow(
        /settlement receipt|trusted completion authority/,
      );
    } else await f.owner.reconcile({ operationId: "crash" });
    const state = await f.journal.read();
    expect(state.operations.crash.stage).toBe(
      stage === "committed" ? "active" : stage,
    );
    expect(f.validateCandidate).toHaveBeenCalledTimes(1);
    expect(state.active?.generation ?? 0).toBe(stage === "committed" ? 1 : 0);
  },
);

it("serializes collection with live and resume leases and never releases on a timeout", async () => {
  const f = await fixture(),
    first = await f.release("1");
  await f.prepare("first", first);
  await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
  await f.observe({ operationId: "first" });
  const component = first.components[0];
  const runtime = {
    manifestDigest: manifestDigest(first),
    entryComponentIds: ["cloudx"],
  };
  const processOwner = await liveOwner();
  await f.owner.acquireLease({
    id: "conversation",
    kind: "resume",
    components: [component.digest],
    runtime,
    consumer: { conversationId: "native-id" },
  });
  await f.owner.acquireLease({
    id: "process",
    kind: "live",
    components: [component.digest],
    runtime,
    consumer: {
      executionId: "running",
      owner: processOwner.owner,
      execution: processOwner.execution,
    },
  });
  const second = await f.release("2");
  await f.prepare("second", second, 1);
  await f.owner.promote({ operationId: "second", expectedGeneration: 1 });
  await f.observe({ operationId: "second" });
  await expect(
    f.owner.releaseLease({
      leaseId: "process",
      completion: { reason: "timeout" },
    }),
  ).rejects.toThrow(/settlement receipt|completion/);
  await f.owner.collect();
  expect(await f.store.has(component)).toBe(true);
  await expect(
    f.owner.releaseLease({
      leaseId: "process",
      completion: { executionId: "running", exited: true },
    }),
  ).rejects.toThrow(/settlement receipt|trusted completion authority/);
  await processOwner.exit();
  await expect(
    f.owner.releaseLease({
      leaseId: "process",
      completion: { executionId: "running", exited: true },
    }),
  ).rejects.toThrow(/settlement receipt|trusted completion authority/);
  f.owner.settlementAuthority = authorityFor(
    {
      purpose: "execution",
      resourceId: "process",
      revision: (await f.journal.read()).leases.process.settlementRevision,
      execution: processOwner.execution,
    },
    "tree-complete",
  );
  await f.owner.releaseLease({
    leaseId: "process",
    receiptRef: "tree-complete",
  });
  await f.owner.collect();
  expect(await f.store.has(component)).toBe(true);
  await expect(
    f.owner.releaseLease({
      leaseId: "conversation",
      completion: { exited: true },
    }),
  ).rejects.toThrow("binding");
});

it("locks transactions across journal instances and keeps a failed transaction invisible", async () => {
  const f = await fixture(),
    another = new ReleaseJournal(f.journal.root);
  let release;
  const held = f.journal.withTransaction(async (state) => {
    state.domains.secret = {};
    await new Promise((resolve) => {
      release = resolve;
    });
    throw new Error("crash before commit");
  });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const queued = another
    .withTransaction((state) => {
      expect(state.domains.secret).toBeUndefined();
      state.domains.other = {};
    })
    .then(
      () => ({ committed: true }),
      (error) => ({ error }),
    );
  release();
  await expect(held).rejects.toThrow("crash before commit");
  expect(await queued).toEqual({ committed: true });
  expect((await another.read()).domains).toEqual({ other: {} });
});

it("releases kernel authority after SIGKILL without publishing the killed transaction", async () => {
  const f = await fixture();
  await f.journal.withTransaction((state) => {
    state.domains.original = { state: "retained" };
  });
  const journalUrl = new URL("./journal.mjs", import.meta.url).href;
  const script = `import { ReleaseJournal } from ${JSON.stringify(journalUrl)}; const journal=new ReleaseJournal(process.argv[1]); await journal.withTransaction(async state=>{state.domains.original={state:'uncommitted'}; process.stdout.write('locked\\n'); await new Promise(()=>{});});`;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, f.journal.root],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`Child exited ${code} before lock acquisition.`)),
      );
    });
    await expect(f.journal.withTransaction(() => {})).rejects.toThrow(
      "authority",
    );
    child.kill("SIGKILL");
    await exited;
    await f.journal.withTransaction((state) => {
      state.domains.afterCrash = {};
    });
    expect((await f.journal.read()).domains.original).toEqual({
      state: "retained",
    });
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

it.each(["preparing", "verifying", "ready", "committed"])(
  "recovers a real killed preparation process at %s without replay",
  async (stage) => {
    const f = await fixture(),
      manifest = await f.release("1");
    const requestFile = path.join(f.root, "request.json");
    await fs.writeFile(
      requestFile,
      JSON.stringify({
        operationId: "killed",
        manifest,
        approvedDigest: manifestDigest(manifest),
        expectedGeneration: 0,
      }),
    );
    const modules = Object.fromEntries(
      ["journal", "artifact-store", "release-owner"].map((name) => [
        name,
        new URL(`./${name}.mjs`, import.meta.url).href,
      ]),
    );
    const script = `
    import fs from 'node:fs/promises';
    import {ReleaseJournal} from ${JSON.stringify(modules.journal)};
    import {ArtifactStore} from ${JSON.stringify(modules["artifact-store"])};
    import {InstallationOwner} from ${JSON.stringify(modules["release-owner"])};
    const [root,requestFile,stage]=process.argv.slice(1);
    const pause=async()=>{setInterval(()=>{},1000);process.stdout.write('durable\\n');await new Promise(()=>{});};
    const journal=new ReleaseJournal(root);
    const store=new ArtifactStore({root:root+'/artifacts',allowLocalSources:true});
    const owner=new InstallationOwner({journal,store,
      preparationAuthority:{allocate:async(op)=>({execution:{...${JSON.stringify(execution())},owner:{kind:'installation',hostInstanceId:'11111111-1111-4111-8111-111111111111',operationId:op.id,attemptId:op.attempt}},allocationDigest:'sha256:'+'a'.repeat(64)})},
      settlementAuthority:{verifySettlement:async({scope,receiptRef})=>({scope,receiptId:receiptRef,outcome:'completed'})},
      validateCandidate:async(manifest,context)=>{if(stage==='verifying')await pause();return {checks:[],passed:true,operationId:context.operationId,attempt:context.attempt,manifestDigest:request.approvedDigest,receiptRef:'validation-complete'};}});
    const request=JSON.parse(await fs.readFile(requestFile,'utf8'));
    await owner.prepare({...request,onAdmitted:stage==='preparing'?pause:undefined});
    if(stage==='committed')await owner.promote({operationId:request.operationId,expectedGeneration:0});
    await pause();
  `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, f.journal.root, requestFile, stage],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const exited = new Promise((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    let stderr = "";
    child.stderr.on("data", (bytes) => {
      stderr += bytes;
    });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.once("data", resolve);
        child.once("error", reject);
        child.once("exit", (code) =>
          reject(new Error(`Child exited ${code}: ${stderr}`)),
        );
      });
      expect((await f.journal.read()).operations.killed.stage).toBe(stage);
      child.kill("SIGKILL");
      expect((await exited).signal).toBe("SIGKILL");
      if (["preparing", "verifying"].includes(stage)) {
        await expect(
          f.owner.reconcile({ operationId: "killed" }),
        ).rejects.toThrow(/settlement receipt|trusted completion authority/);
      } else await f.owner.reconcile({ operationId: "killed" });
      const state = await f.journal.read();
      expect(state.operations.killed.stage).toBe(
        stage === "committed" ? "active" : stage,
      );
      expect(state.active?.generation ?? 0).toBe(stage === "committed" ? 1 : 0);
      expect(f.validateCandidate).not.toHaveBeenCalled();
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
  },
);

it("returns admission only after its journal and prepared lease are durable", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  let admitted = false;
  await f.owner.prepare({
    operationId: "admission",
    manifest,
    approvedDigest: manifestDigest(manifest),
    expectedGeneration: 0,
    onAdmitted: async (operation) => {
      const state = await new ReleaseJournal(f.journal.root).read();
      expect(state.operations.admission.stage).toBe("preparing");
      expect(state.leases["prepared:admission"].components).toEqual(
        manifest.components.map((component) => component.digest),
      );
      expect(operation.id).toBe("admission");
      admitted = true;
    },
  });
  expect(admitted).toBe(true);
});

it("pins the original channel request as well as its resolved approved digest", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  const request = {
    operationId: "channel",
    manifest,
    approvedDigest: manifestDigest(manifest),
    expectedGeneration: 0,
    requestSelection: { channel: "stable" },
  };
  await f.owner.prepare(request);
  expect((await f.journal.read()).operations.channel.requestSelection).toEqual({
    channel: "stable",
  });
  await expect(
    f.owner.prepare({ ...request, requestSelection: { channel: "review" } }),
  ).rejects.toThrow("different request");
  await expect(
    f.owner.prepare({
      ...request,
      requestSelection: { channel: "stable", digest: manifestDigest(manifest) },
    }),
  ).rejects.toThrow("exactly one");
});

it("refuses nested ownership and oversized metadata before replacing its readable journal", async () => {
  const f = await fixture();
  await f.journal.withTransaction((state) => {
    state.domains.original = {};
  });
  await expect(
    f.journal.withTransaction(() => f.journal.withTransaction(() => {})),
  ).rejects.toThrow("Nested");
  await expect(
    f.journal.withTransaction((state) => {
      state.domains.oversized = "x".repeat(16 * 1024 * 1024);
    }),
  ).rejects.toThrow("record exceeds its metadata budget");
  expect((await f.journal.read()).domains).toEqual({ original: {} });
});

it("rejects inode exhaustion independently of available bytes", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  vi.spyOn(f.store, "capacity").mockResolvedValue({
    device: "fixture",
    availableBytes: Number.MAX_SAFE_INTEGER,
    availableInodes: 1,
  });
  await expect(f.prepare("inodes", manifest)).rejects.toThrow("inodes");
  expect((await f.journal.read()).operations.inodes.stage).toBe("preparing");
  expect((await f.journal.read()).leases["prepared:inodes"]).toBeDefined();
});

it("serializes lease admission after collection under the same journal authority", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  await f.prepare("first", manifest);
  await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
  await f.observe({ operationId: "first" });
  let finish;
  const original = f.store.collect.bind(f.store);
  vi.spyOn(f.store, "collect").mockImplementation(async (roots) => {
    await new Promise((resolve) => {
      finish = resolve;
    });
    return original(roots);
  });
  const collection = f.owner.collect();
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  const processOwner = await liveOwner();
  const lease = f.owner
    .acquireLease({
      id: "racing",
      kind: "live",
      components: [manifest.components[0].digest],
      runtime: {
        manifestDigest: manifestDigest(manifest),
        entryComponentIds: ["cloudx"],
      },
      consumer: {
        executionId: "race",
        owner: processOwner.owner,
        execution: processOwner.execution,
      },
    })
    .then(
      () => ({ admitted: true }),
      (error) => ({ error }),
    );
  finish();
  await collection;
  expect(await lease).toEqual({ admitted: true });
  expect((await f.journal.read()).leases.racing.consumer.executionId).toBe(
    "race",
  );
});

it("retains lifecycle selection and its exact helpers when only the web role changes", async () => {
  const f = await fixture(),
    first = await f.release("1");
  first.components[1].dependencies = ["claude"];
  first.entrypoints = {
    web: { componentId: "cloudx", path: "web.mjs", runtimeMetadata: "runtime-compatibility/web.json" },
    lifecycle: { componentId: "codex", path: "lifecycle.mjs", runtimeMetadata: "runtime-compatibility/lifecycle.json" },
  };
  await f.prepare("first", first);
  await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
  await f.observe({ operationId: "first" });
  const second = await f.release("2");
  second.components[1] = first.components[1];
  second.components[2] = first.components[2];
  second.entrypoints = first.entrypoints;
  await f.prepare("second", second, 1);
  await f.owner.promote({ operationId: "second", expectedGeneration: 1 });
  await f.observe({ operationId: "second" });
  const active = (await f.journal.read()).active;
  expect(active.runtimes.web.generation).toBe(2);
  expect(active.runtimes.lifecycle).toEqual({
    generation: 1,
    manifestDigest: manifestDigest(first),
    componentDigest: first.components[1].digest,
    launchRef: {
      operationId: "first",
      role: "lifecycle",
      allocationId: "source-allocation:lifecycle:1",
    },
  });
  await f.owner.collect();
  expect(await f.store.has(first.components[2])).toBe(true);
});

it("requires the actual observed lifecycle owner to exit before consuming a handoff receipt", async () => {
  const f = await fixture(),
    first = await f.release("1", ["cloudx"]);
  first.entrypoints = { lifecycle: { componentId: "cloudx", path: "lifecycle.mjs", runtimeMetadata: "runtime-compatibility/lifecycle.json" } };
  const child = spawn(
    process.execPath,
    ["-e", "process.stdout.write('ready');setInterval(()=>{},1000)"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
    });
    const owner = { ...(await identity(child.pid)), execution: execution() };
    f.observeCandidate.mockImplementationOnce(async (active) => ({
      generation: active.generation,
      manifestDigest: active.manifestDigest,
      writerGeneration: active.generation,
      runtimeReady: true,
      attachmentsReady: true,
      runtimes: {
        lifecycle: await f.sourceRoleObservation(
          active,
          "lifecycle",
          active.runtimes.lifecycle,
          owner,
        ),
      },
    }));
    await f.prepare("first", first);
    await f.owner.promote({ operationId: "first", expectedGeneration: 0 });
    await f.observe({ operationId: "first" });
    const second = await f.release("2", ["cloudx"]);
    second.entrypoints = first.entrypoints;
    await f.prepare("second", second, 1);
    const handoff = {
      operationId: "second",
      role: "lifecycle",
      owner,
      receiptRef: "writer-released",
    };
    await expect(
      f.owner.promote({ operationId: "second", expectedGeneration: 1 }),
    ).rejects.toThrow("handoff");
    await expect(f.owner.recordHandoff(handoff)).rejects.toThrow(
      "has not exited",
    );
    child.kill("SIGKILL");
    await exited;
    await expect(
      f.owner.recordHandoff({
        ...handoff,
        owner: {
          pid: process.pid,
          identity: "00000000-0000-0000-0000-000000000000:1",
        },
      }),
    ).rejects.toThrow("actually observed");
    await expect(f.owner.recordHandoff(handoff)).rejects.toThrow(
      "trusted completion authority",
    );
    f.owner.settlementAuthority = authorityFor(
      {
        purpose: "writer-handoff",
        resourceId: "lifecycle:1",
        revision: 1,
        execution: owner.execution,
      },
      handoff.receiptRef,
      "tree-fenced",
    );
    const receipt = await f.owner.recordHandoff(handoff);
    await f.owner.promote({
      operationId: "second",
      expectedGeneration: 1,
      handoffs: { lifecycle: receipt.id },
    });
    await f.observe({ operationId: "second" });
    expect((await f.journal.read()).handoffs[receipt.id].consumedBy).toBe(
      "second",
    );
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
});

it("rejects a live lease that omits a declared helper dependency", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  manifest.components[0].dependencies = ["codex"];
  await f.prepare("first", manifest);
  const processOwner = await liveOwner();
  await expect(
    f.owner.acquireLease({
      id: "incomplete",
      kind: "live",
      components: [manifest.components[0].digest],
      runtime: {
        manifestDigest: manifestDigest(manifest),
        entryComponentIds: ["cloudx"],
      },
      consumer: {
        executionId: "execution",
        owner: processOwner.owner,
        execution: processOwner.execution,
      },
    }),
  ).rejects.toThrow("complete runtime dependency closure");
});

it("collects abandoned scratch only for known retired attempts and leaves evidence ownership separate", async () => {
  const f = await fixture(),
    manifest = await f.release("1");
  await f.prepare("retired", manifest);
  await f.owner.promote({ operationId: "retired", expectedGeneration: 0 });
  await f.observe({ operationId: "retired" });
  const operation = (await f.journal.read()).operations.retired;
  const abandoned = path.join(
    f.store.staging,
    `component-${operation.attempt}-Ab1234`,
  );
  const evidence = path.join(f.store.staging, "retained-evidence");
  await fs.mkdir(abandoned);
  await fs.writeFile(path.join(abandoned, "partial"), "candidate code");
  await fs.mkdir(evidence);
  await fs.writeFile(path.join(evidence, "receipt"), "owned elsewhere");
  await f.owner.collect();
  await expect(fs.stat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(evidence, "receipt"), "utf8")).toBe(
    "owned elsewhere",
  );
});

it.each(["operationId", "attempt", "manifestDigest"])(
  "rejects candidate readiness with a foreign %s and retains uncertain validation dependencies",
  async (field) => {
    const f = await fixture();
    const manifest = await f.release("1");
    const validate = f.validateCandidate.getMockImplementation();
    f.validateCandidate.mockImplementationOnce(async (...args) => ({
      ...(await validate(...args)),
      [field]: "foreign",
    }));
    await expect(f.prepare("foreign-proof", manifest)).rejects.toThrow(
      "artifact-bound receipt",
    );
    const state = await f.journal.read();
    expect(state.operations["foreign-proof"].stage).toBe("verifying");
    expect(state.leases["prepared:foreign-proof"].components).toEqual(
      manifest.components.map((c) => c.digest),
    );
    expect(state.active).toBeNull();
  },
);

it("holds candidate dependencies when its validator lacks a trusted settlement authority", async () => {
  const f = await fixture();
  const manifest = await f.release("1");
  f.owner.settlementAuthority = undefined;
  await expect(f.prepare("unsettled", manifest)).rejects.toThrow(
    "trusted completion authority",
  );
  await f.owner.collect();
  expect((await f.journal.read()).operations.unsettled.stage).toBe("verifying");
  expect(await f.store.has(manifest.components[0])).toBe(true);
});

it("requires a handoff when an unchanged lifecycle executable gets different arguments or helper dependencies", async () => {
  const f = await fixture();
  const first = await f.release("1");
  first.components[1].dependencies = ["claude"];
  first.entrypoints = { lifecycle: { componentId: "codex", path: "lifecycle.mjs", runtimeMetadata: "runtime-compatibility/lifecycle.json" } };
  await f.prepare("original", first);
  await f.owner.promote({ operationId: "original", expectedGeneration: 0 });
  await f.observe({ operationId: "original" });
  const second = await f.release("2");
  second.components[1] = first.components[1];
  second.entrypoints = {
    lifecycle: { ...first.entrypoints.lifecycle, args: ["changed"] },
  };
  await f.prepare("different-closure", second, 1);
  await expect(
    f.owner.promote({
      operationId: "different-closure",
      expectedGeneration: 1,
    }),
  ).rejects.toThrow("handoff");
  expect((await f.journal.read()).active.generation).toBe(1);
});

it.each(["not-dispatched", "tree-fenced"])(
  "does not treat %s settlement as successful candidate checks",
  async (outcome) => {
    const f = await fixture();
    const manifest = await f.release("1");
    f.owner.settlementAuthority = {
      verifySettlement: async ({ scope, receiptRef }) => ({
        scope,
        receiptId: receiptRef,
        outcome,
      }),
    };
    await expect(f.prepare("not-completed", manifest)).rejects.toThrow(
      "completed descendant validation",
    );
    const state = await f.journal.read();
    expect(state.operations["not-completed"].stage).toBe("verifying");
    expect(state.leases["prepared:not-completed"]).toBeDefined();
    expect(state.active).toBeNull();
  },
);
