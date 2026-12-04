import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { create } from "tar";
import { afterEach, expect, it, vi } from "vitest";
import { LifecycleRuntime } from "../../apps/server/src/lifecycle/LifecycleRuntime.ts";
import { ArtifactStore } from "./artifact-store.mjs";
import { ReleaseJournal, dependencyRoots } from "./journal.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { manifestDigest } from "./manifest.mjs";
import * as providerState from "./provider-state.mjs";
import {
  registerStateDomain,
  registerCoexistenceApproval,
  admitDomainWriters,
  setProviderDefault,
} from "./provider-state.mjs";

const roots = [];
const digest = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
afterEach(async () => {
  for (const root of roots.splice(0)) {
    async function writable(directory) {
      await fs.chmod(directory, 0o700);
      for (const entry of await fs.readdir(directory, { withFileTypes: true }))
        if (entry.isDirectory())
          await writable(path.join(directory, entry.name));
    }
    await writable(root);
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-service-query-"),
  );
  roots.push(root);
  const journalRoot = path.join(root, "installation");
  const journal = new ReleaseJournal(journalRoot);
  const store = new ArtifactStore({
    root: path.join(journalRoot, "artifacts"),
    allowLocalSources: true,
  });
  const components = [];
  for (const [id, dependencies] of [
    ["node", []],
    ["adapter", ["node"]],
    ["helper", []],
    ["native", ["adapter", "helper"]],
  ]) {
    const source = path.join(root, id);
    await fs.mkdir(source);
    const bytes = `${id} source fixture; never executed\n`;
    await fs.writeFile(path.join(source, "entry"), bytes);
    const archive = `${source}.tar`;
    await create(
      { file: archive, cwd: source, portable: true, noMtime: true },
      ["entry"],
    );
    const packed = await fs.readFile(archive);
    const component = {
      id,
      version: "fixture",
      digest: digest(packed),
      size: packed.length,
      installedBytes: Buffer.byteLength(bytes),
      inodes: 2,
      source: {
        url: pathToFileURL(archive).href,
        provenance: "fixture:explicit-approval",
      },
      dependencies,
      files: [
        {
          path: "entry",
          digest: digest(bytes),
          size: Buffer.byteLength(bytes),
          mode: 0o444,
        },
      ],
    };
    components.push(component);
    await store.install(component, { attempt: randomUUID() });
  }
  const manifest = {
    schema: 1,
    release: "fixture",
    platform: `${process.platform}-${process.arch}`,
    components,
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 1024,
      fixtureInodes: 8,
      headroomBytes: 4096,
      headroomInodes: 8,
    },
    checks: [],
  };
  const runtime = {
    id: "approved-native",
    provider: "codex",
    manifestDigest: manifestDigest(manifest),
    entryComponentIds: ["native"],
    components: components.map((c) => c.digest).sort(),
  };
  const policyDigest = digest("fixture account policy; not a production grant");
  const configurationDigest = digest("fixture effective native settings");
  const domainRoot = path.join(root, "native-state");
  await fs.mkdir(domainRoot);
  await journal.withTransaction((state) => {
    state.operations.approved = {
      id: "approved",
      stage: "ready",
      manifestDigest: runtime.manifestDigest,
      manifest,
    };
    registerStateDomain(state, {
      id: "source-domain",
      provider: "codex",
      roots: [{ purpose: "home", path: domainRoot }],
      origin: "new",
      ownership: {
        status: "exclusive",
        receiptDigest: digest("fixture owner"),
      },
      configurationDigest,
      accountPolicyDigest: policyDigest,
    });
    registerCoexistenceApproval(state, {
      id: "approved-writers",
      provider: "codex",
      runtimes: [runtime],
      configurationDigest,
      accountPolicyDigest: policyDigest,
      resumePairs: [],
      evidenceDigest: digest("fixture approval"),
    });
    admitDomainWriters(state, {
      domainId: "source-domain",
      approvalId: "approved-writers",
    });
    setProviderDefault(state, {
      provider: "codex",
      domainId: "source-domain",
      runtimeId: runtime.id,
    });
  });
  const binding = {
    generation: "fixture-generation",
    manifestDigest: "a".repeat(64),
  };
  let selection = { web: binding, lifecycle: binding };
  const lifecycle = new LifecycleRuntime({
    ...binding,
    readSelection: () => selection,
    settle: async () => {},
  });
  await lifecycle.openAdmission();
  const receipts = new Map();
  const serviceLaunchAuthority = {
    readLaunchReceipt: vi.fn(async (ref) => receipts.get(ref)),
  };
  const settlementAuthority = {
    verifySettlement: vi.fn(async ({ receiptRef }) => {
      const receipt = receipts.get(receiptRef);
      if (!receipt)
        throw new Error("Original fixture authority has no receipt.");
      return receipt;
    }),
  };
  const options = {
    journal,
    store,
    serviceRuntime: lifecycle,
    serviceLaunchAuthority,
    settlementAuthority,
  };
  const owner = new InstallationOwner(options);
  const identity = lifecycle.identity();
  const input = {
    leaseId: `voice-${randomUUID()}`,
    execution: {
      executionId: randomUUID(),
      bootId: randomUUID(),
      pidNamespace: "pid:[1234]",
      owner: {
        kind: "service",
        serviceId: "voice-context",
        lifecycleInstanceId: identity.instanceId,
        lifecycleGeneration: identity.generation,
        taskId: randomUUID(),
        voiceRequestId: randomUUID(),
      },
    },
    provider: "codex",
    domainId: "source-domain",
    runtimeId: runtime.id,
    accountId: "explicit-account",
    sourceId: "explicit-source",
    policyDigest,
    configurationDigest,
    query: { method: "thread/list", cwd: await fs.realpath(root), limit: 10 },
  };
  function launchReceipt(scope, ref = `launch-${randomUUID()}`) {
    receipts.set(ref, {
      receiptId: ref,
      outcome: "started",
      scope,
      processReceiptDigest: digest("original process fixture"),
      identityReceiptDigest: digest("original identity fixture"),
    });
    return ref;
  }
  function settlement(
    scope,
    ref = `settlement-${randomUUID()}`,
    outcome = "completed",
  ) {
    receipts.set(ref, {
      receiptId: ref,
      outcome,
      admissionClosed: true,
      effectsSettled: true,
      writerLeaseReleased: true,
      scope: {
        purpose: "execution",
        resourceId: scope.resourceId,
        revision: scope.revision,
        execution: scope.execution,
      },
    });
    return ref;
  }
  const restart = () =>
    new InstallationOwner({
      ...options,
      journal: new ReleaseJournal(journalRoot),
    });
  return {
    root,
    journal,
    store,
    owner,
    input,
    runtime,
    components,
    lifecycle,
    receipts,
    launchReceipt,
    settlement,
    restart,
    serviceLaunchAuthority,
    settlementAuthority,
    expire: () => {
      selection = {
        web: binding,
        lifecycle: { ...binding, generation: "next-generation" },
      };
    },
  };
}

it("accepts one service intent and protects its complete installed closure in the real journal", async () => {
  const f = await fixture();
  const accepted = await f.owner.acceptServiceQuery(f.input);
  const state = await new ReleaseJournal(f.journal.root).read();
  expect(state.leases[f.input.leaseId]).toMatchObject({
    kind: "pending",
    components: f.runtime.components,
  });
  expect([...dependencyRoots(state)]).toEqual(
    expect.arrayContaining(f.runtime.components),
  );
  expect(Object.keys(state.bindings)).toEqual([]);
  expect(accepted.launchScope).toMatchObject({
    execution: f.input.execution,
    accountId: f.input.accountId,
    query: f.input.query,
  });
});

it.each([
  "missing-owner",
  "foreign-owner",
  "wrong-generation",
  "expired-generation",
  "closed-owner",
  "missing-runtime",
  "pre-abort",
  "missing-policy",
])(
  "refuses %s before dependency inspection or durable service intent",
  async (reason) => {
    const f = await fixture();
    const input = structuredClone(f.input);
    let signal;
    if (reason === "missing-owner") delete input.execution.owner;
    if (reason === "foreign-owner")
      input.execution.owner.lifecycleInstanceId = randomUUID();
    if (reason === "wrong-generation")
      input.execution.owner.lifecycleGeneration = "other";
    if (reason === "expired-generation") f.expire();
    if (reason === "closed-owner")
      await expect(f.lifecycle.fence()).rejects.toThrow("settlement authority");
    if (reason === "missing-runtime") f.owner.serviceRuntime = undefined;
    if (reason === "pre-abort")
      signal = AbortSignal.abort(new Error("original caller cancellation"));
    if (reason === "missing-policy") delete input.policyDigest;
    const before = (await f.journal.read()).revision;
    const inspection = vi.spyOn(f.store, "has");
    await expect(
      f.owner.acceptServiceQuery(input, { signal }),
    ).rejects.toThrow();
    expect(inspection).not.toHaveBeenCalled();
    const state = await f.journal.read();
    expect(state.revision).toBe(before);
    expect(state.leases[input.leaseId]).toBeUndefined();
  },
);

it("rolls back acceptance when a transitive artifact is missing and never substitutes a shorter closure", async () => {
  const f = await fixture();
  const node = f.components.find((c) => c.id === "node");
  await fs.chmod(f.store.componentPath(node.digest), 0o700);
  await fs.rename(
    f.store.componentPath(node.digest),
    path.join(f.root, "held-node"),
  );
  await expect(f.owner.acceptServiceQuery(f.input)).rejects.toThrow(
    "dependency",
  );
  const state = await f.journal.read();
  expect(state.leases[f.input.leaseId]).toBeUndefined();
  expect(state.domains["source-domain"].runtimeExecutionCounts).toEqual({});
});

it("records dispatch before accepting only the original launch proof, then releases and reconciles exactly once", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input);
  const launch = f.launchReceipt(scope);
  await expect(
    f.owner.recordServiceQueryLaunch({ scope, receiptRef: launch }),
  ).rejects.toThrow();
  await f.owner.dispatchServiceQuery({ scope });
  await f.owner.recordServiceQueryLaunch({ scope, receiptRef: launch });
  expect((await f.journal.read()).leases[scope.resourceId].kind).toBe("live");
  const receiptRef = f.settlement(scope);
  await f.owner.completeServiceQuery({ scope, receiptRef });
  const restarted = f.restart();
  expect(await restarted.reconcileServiceQuery({ scope, receiptRef })).toEqual({
    status: "released",
    receiptRef,
  });
  expect((await f.journal.read()).leases[scope.resourceId]).toBeUndefined();
  await expect(
    restarted.completeServiceQuery({ scope, receiptRef }),
  ).rejects.toThrow();
  for (const wrong of [
    { scope, receiptRef: "different-ref" },
    { scope: { ...scope, revision: scope.revision + 1 }, receiptRef },
    {
      scope: { ...scope, query: { ...scope.query, cwd: "/different" } },
      receiptRef,
    },
  ])
    await expect(restarted.reconcileServiceQuery(wrong)).rejects.toThrow();
});

it.each(["before admission", "during the second admission"])(
  "preserves accepted ownership when dispatch is cancelled %s",
  async (timing) => {
    const f = await fixture();
    const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input);
    const before = await f.journal.read();
    const accepted = structuredClone(before.leases[scope.resourceId]);
    const counts = structuredClone(
      before.domains[f.input.domainId].runtimeExecutionCounts,
    );
    const caller = new AbortController();
    const reason = new Error(
      "Original cancellation during lifecycle selection.",
    );
    let resume, entered;
    const waiting = new Promise((resolve) => {
      entered = resolve;
    });
    const deferred = new Promise((resolve) => {
      resume = resolve;
    });
    const admit = f.lifecycle.admit.bind(f.lifecycle);
    let calls = 0;
    const admission = vi
      .spyOn(f.lifecycle, "admit")
      .mockImplementation(async () => {
        if (++calls === 2) {
          entered();
          await deferred;
        }
        await admit();
      });
    const dispatch = vi.spyOn(providerState, "recordServiceQueryDispatch");
    try {
      if (timing === "before admission") caller.abort(reason);
      const pending = f.owner.dispatchServiceQuery({
        scope,
        signal: caller.signal,
      });
      if (timing === "during the second admission") {
        await waiting;
        caller.abort(reason);
        resume();
      }
      await expect(pending).rejects.toBe(reason);
      expect(admission).toHaveBeenCalledTimes(
        timing === "before admission" ? 0 : 2,
      );
      expect(dispatch).not.toHaveBeenCalled();
      const state = await new ReleaseJournal(f.journal.root).read();
      expect(state.revision).toBe(before.revision);
      expect(state.leases[scope.resourceId]).toEqual(accepted);
      expect(state.domains[f.input.domainId].runtimeExecutionCounts).toEqual(
        counts,
      );
      expect([...dependencyRoots(state)]).toEqual(
        expect.arrayContaining(f.runtime.components),
      );
      expect(f.settlementAuthority.verifySettlement).not.toHaveBeenCalled();
      const receiptRef = f.settlement(scope, undefined, "not-dispatched");
      await f.owner.completeServiceQuery({ scope, receiptRef });
      expect((await f.journal.read()).leases[scope.resourceId]).toBeUndefined();
      expect(
        await f.restart().reconcileServiceQuery({ scope, receiptRef }),
      ).toEqual({ status: "released", receiptRef });
    } finally {
      admission.mockRestore();
      dispatch.mockRestore();
    }
  },
);

it("holds an interrupted original execution through caller cancellation, shutdown and delayed settlement", async () => {
  const f = await fixture();
  const caller = new AbortController();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input, {
    signal: caller.signal,
  });
  await f.owner.dispatchServiceQuery({ scope, signal: caller.signal });
  caller.abort(new Error("Original caller stopped waiting."));
  f.expire();
  await expect(f.owner.dispatchServiceQuery({ scope })).rejects.toThrow();
  await expect(f.lifecycle.fence()).rejects.toThrow("settlement authority");
  await f.owner.quarantineServiceQuery({
    scope,
    reason: "Caller cancelled; original finish is unresolved.",
  });
  const receiptRef = f.settlement(scope);
  let release;
  const original =
    f.settlementAuthority.verifySettlement.getMockImplementation();
  f.settlementAuthority.verifySettlement.mockImplementation(async (request) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return original(request);
  });
  const completion = f.owner.completeServiceQuery({ scope, receiptRef });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect([
    ...dependencyRoots(await new ReleaseJournal(f.journal.root).read()),
  ]).toEqual(expect.arrayContaining(f.runtime.components));
  release();
  await completion;
  expect(
    await f.restart().reconcileServiceQuery({ scope, receiptRef }),
  ).toMatchObject({ status: "released" });
});

it("requires service admission and completion instead of the generic lease path", async () => {
  const f = await fixture();
  await expect(
    f.owner.acquireLease({
      id: f.input.leaseId,
      kind: "pending",
      components: f.runtime.components,
      runtime: f.runtime,
      consumer: { execution: f.input.execution },
    }),
  ).rejects.toThrow("service");
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input);
  await f.owner.dispatchServiceQuery({ scope });
  await f.owner.recordServiceQueryLaunch({
    scope,
    receiptRef: f.launchReceipt(scope),
  });
  await expect(
    f.owner.releaseLease({
      leaseId: scope.resourceId,
      receiptRef: f.settlement(scope),
    }),
  ).rejects.toThrow("service");
  expect((await f.journal.read()).leases[scope.resourceId].kind).toBe("live");
});

it("cannot retarget a generic pending lease to a service owner during dependency inspection", async () => {
  const f = await fixture();
  const lease = {
    id: "ordinary-pending",
    kind: "pending",
    components: f.runtime.components,
    runtime: f.runtime,
    consumer: { type: "ordinary-fixture" },
  };
  let resume;
  const inspect = f.store.has.bind(f.store);
  vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    return inspect(component);
  });
  const pending = f.owner.acquireLease(lease);
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  lease.consumer.type = "service-query";
  lease.consumer.execution = f.input.execution;
  resume();
  const admitted = await pending;
  expect(admitted.consumer).toEqual({ type: "ordinary-fixture" });
  expect((await f.journal.read()).leases[lease.id].consumer).toEqual(
    admitted.consumer,
  );
});

it("keeps unknown dispatch and missing writer receipts protected across restart without reissuing work", async () => {
  const f = await fixture();
  const { launchScope: scope } = await f.owner.acceptServiceQuery(f.input);
  await f.owner.dispatchServiceQuery({ scope });
  await f.owner.quarantineServiceQuery({
    scope,
    reason: "Pipe closed; requested kill is not settlement.",
  });
  const restarted = f.restart();
  await expect(
    restarted.completeServiceQuery({ scope, receiptRef: "missing-original" }),
  ).rejects.toThrow("no receipt");
  const state = await new ReleaseJournal(f.journal.root).read();
  expect(state.leases[scope.resourceId]).toBeDefined();
  expect([...dependencyRoots(state)]).toEqual(
    expect.arrayContaining(f.runtime.components),
  );
  expect(f.serviceLaunchAuthority.readLaunchReceipt).not.toHaveBeenCalled();
  expect(Object.keys(state.bindings)).toEqual([]);
});

it("freezes accepted selection before awaiting the lifecycle owner", async () => {
  const f = await fixture();
  const original = structuredClone(f.input);
  let resume;
  const admit = f.lifecycle.admit.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "admit").mockImplementationOnce(async () => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    await admit();
  });
  const accepted = f.owner.acceptServiceQuery(f.input);
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  f.input.accountId = "substituted-account";
  f.input.execution.owner.taskId = randomUUID();
  resume();
  const { launchScope } = await accepted;
  expect(launchScope.accountId).toBe(original.accountId);
  expect(launchScope.execution).toEqual(original.execution);
});

it.each(["caller-abort", "owner-expiry"])(
  "rolls back admission after %s during dependency inspection",
  async (reason) => {
    const f = await fixture();
    const controller = new AbortController();
    const originalReason = new Error("Original caller stopped this request.");
    const inspect = f.store.has.bind(f.store);
    vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
      if (reason === "caller-abort") controller.abort(originalReason);
      else f.expire();
      return inspect(component);
    });
    const acceptance = f.owner.acceptServiceQuery(f.input, {
      signal: controller.signal,
    });
    if (reason === "caller-abort")
      await expect(acceptance).rejects.toBe(originalReason);
    else await expect(acceptance).rejects.toThrow("generation");
    expect((await f.journal.read()).leases[f.input.leaseId]).toBeUndefined();
  },
);

it("serializes installed dependency inspection and collection with service intent admission", async () => {
  const f = await fixture();
  let resume;
  const inspect = f.store.has.bind(f.store);
  vi.spyOn(f.store, "has").mockImplementationOnce(async (component) => {
    await new Promise((resolve) => {
      resume = resolve;
    });
    return inspect(component);
  });
  const acceptance = f.owner.acceptServiceQuery(f.input);
  await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  const collect = vi.spyOn(f.store, "collect");
  const collection = f.owner.collect();
  expect(collect).not.toHaveBeenCalled();
  resume();
  await acceptance;
  expect(await collection).toEqual([]);
  expect(collect).toHaveBeenCalledWith(expect.any(Set), expect.any(Object));
  expect((await f.journal.read()).leases[f.input.leaseId].kind).toBe("pending");
});

for (const boundary of [
  "accept",
  "dispatch",
  "launch",
  "quarantine",
  "settlement",
]) {
  it.each(["before-commit", "after-commit"])(
    `recovers original ${boundary} state after %s failure without replay`,
    async (timing) => {
      const f = await fixture();
      let scope;
      if (boundary !== "accept")
        ({ launchScope: scope } = await f.owner.acceptServiceQuery(f.input));
      if (["launch", "quarantine", "settlement"].includes(boundary))
        await f.owner.dispatchServiceQuery({ scope });
      if (boundary === "settlement")
        await f.owner.recordServiceQueryLaunch({
          scope,
          receiptRef: f.launchReceipt(scope),
        });
      const before = await f.journal.read();
      const previousLease = JSON.parse(
        JSON.stringify(before.leases[f.input.leaseId] ?? null),
      );
      const previousCounts = JSON.parse(
        JSON.stringify(before.domains["source-domain"].runtimeExecutionCounts),
      );
      const transaction = f.journal.withTransaction.bind(f.journal);
      const failure = new Error(`${timing} fixture interruption`);
      vi.spyOn(f.journal, "withTransaction").mockImplementationOnce(
        async (change) => {
          if (timing === "before-commit")
            return transaction(async (state) => {
              await change(state);
              throw failure;
            });
          await transaction(change);
          throw failure;
        },
      );
      const receiptRef =
        boundary === "settlement" ? f.settlement(scope) : undefined;
      const perform = {
        accept: () => f.owner.acceptServiceQuery(f.input),
        dispatch: () => f.owner.dispatchServiceQuery({ scope }),
        launch: () =>
          f.owner.recordServiceQueryLaunch({
            scope,
            receiptRef: f.launchReceipt(scope),
          }),
        quarantine: () =>
          f.owner.quarantineServiceQuery({
            scope,
            reason: "Original outcome unknown.",
          }),
        settlement: () => f.owner.completeServiceQuery({ scope, receiptRef }),
      }[boundary];
      await expect(perform()).rejects.toBe(failure);
      const state = await new ReleaseJournal(f.journal.root).read();
      if (timing === "before-commit") {
        expect(state.leases[f.input.leaseId] ?? null).toEqual(previousLease);
        expect(state.domains["source-domain"].runtimeExecutionCounts).toEqual(
          previousCounts,
        );
        if (receiptRef)
          expect(state.consumedSettlements[receiptRef]).toBeUndefined();
      } else if (boundary === "settlement") {
        expect(state.leases[f.input.leaseId]).toBeUndefined();
        expect(
          await f.restart().reconcileServiceQuery({ scope, receiptRef }),
        ).toEqual({ status: "released", receiptRef });
      } else {
        expect(state.leases[f.input.leaseId].stage).toBe(
          {
            accept: "accepted",
            dispatch: "dispatched",
            launch: "live",
            quarantine: "quarantined",
          }[boundary],
        );
        expect([...dependencyRoots(state)]).toEqual(
          expect.arrayContaining(f.runtime.components),
        );
      }
      expect(Object.keys(state.bindings)).toEqual([]);
    },
  );
}
