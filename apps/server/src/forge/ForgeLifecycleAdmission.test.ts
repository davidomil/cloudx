import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { ForgeRepository, ForgeWorker } from "@cloudx/shared";
import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import {
  ForgeWorkflowService,
  type ForgeWorkflowDependencies,
} from "./ForgeWorkflowService.js";

const services: ForgeWorkflowService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture({ bind = true, mergePending = false } = {}) {
  const repository: ForgeRepository = {
    provider: "github",
    apiUrl: "https://api.github.com",
    projectPath: "synthetic/forge",
  };
  const worker: ForgeWorker = {
    id: randomUUID(),
    kind: "issue",
    number: 7,
    title: "Completed synthetic work",
    repository,
    baseBranch: "main",
    templateId: "worker",
    status: "completed",
    autoPost: false,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    worktreePath: "/synthetic/checkout",
    repositoryPath: "/synthetic/checkout",
    branch: "cloudx/forge/completed",
    changeNumber: 12,
    headSha: "a".repeat(40),
    ...(mergePending ? { mergeAttempted: true } : {}),
  };
  let workers = [worker];
  const store = {
    claimWriter: vi.fn(async () => {}),
    releaseWriter: vi.fn(async () => {}),
    read: vi.fn(async () => structuredClone(workers)),
    write: vi.fn(async (next: ForgeWorker[]) => {
      workers = structuredClone(next);
    }),
  };
  const provider = {
    getIssue: vi.fn(async (number: number) => ({
      number,
      title: "Synthetic issue",
      body: "Task",
      state: "open",
      comments: [],
    })),
    getChangeRequestStatus: vi.fn(async () => ({
      number: 12,
      merged: true,
      headSha: worker.headSha,
      headBranch: worker.branch,
      baseBranch: "main",
    })),
    getChangeRequest: vi.fn(async () => ({
      number: 12,
      state: "open",
      merged: false,
      headSha: worker.headSha,
    })),
    postReview: vi.fn(async () => ({ commentIds: [] })),
  };
  const runtime = {
    isActive: vi.fn(() => false),
    recover: vi.fn(async () => ({ tabIds: [] })),
    prepareWorkspace: vi.fn(async () => ({
      worktreePath: "/synthetic/new",
      repositoryPath: "/synthetic/new",
      branch: "cloudx/forge/new",
    })),
    launch: vi.fn<ForgeWorkflowDependencies["runtime"]["launch"]>(
      async () => "new-tab",
    ),
    readTurnCompletion: vi.fn(async () => undefined),
    confirmCompletedMerge: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    discardWorkspace: vi.fn<
      NonNullable<ForgeWorkflowDependencies["runtime"]["discardWorkspace"]>
    >(async (_id, remove) => {
      await remove("/synthetic/checkout", async () => {});
    }),
  };
  const notify = vi.fn();
  const dependencies = {
    settings: () => ({
      repository,
      baseBranch: "main",
      workerTemplateId: "worker",
      reviewTemplateId: "review",
      workerModel: "fixture",
      workerReasoningEffort: "medium",
      reviewModel: "fixture",
      reviewReasoningEffort: "medium",
      maxRunMinutes: 60,
    }),
    refreshPublicationCredentials: vi.fn(async () => {}),
    provider: () => provider,
    runtime,
    store,
    reports: {
      prepare: vi.fn(async () => ({
        reportPath: "/synthetic/report.json",
        contextPath: "/synthetic/context.json",
      })),
      read: vi.fn(async () => undefined),
      remove: vi.fn(async () => {}),
    },
    notify,
  } as unknown as ForgeWorkflowDependencies;
  const service = new ForgeWorkflowService(dependencies);
  services.push(service);
  const admission = new LifecycleDomainAdmission({
    domainId: "forge",
    ownerInstanceId: randomUUID(),
    generation: "synthetic-owner",
  });
  if (bind) service.setLifecycleAdmission(admission);
  return {
    service,
    admission,
    repository,
    worker,
    store,
    provider,
    runtime,
    notify,
    workers: () => workers,
  };
}

const placement = { windowId: "window", paneId: "pane" };

it("rejects direct producers after closure while keeping the loaded dashboard readable", async () => {
  const f = fixture();
  await f.service.dashboard();
  const writes = f.store.write.mock.calls.length;
  f.admission.close();
  const externalEffect = vi.fn(async () => {});
  for (const action of [
    () => f.service.startIssue(f.repository, 8, placement),
    () => f.service.saveBatch(f.repository, "New batch", [8]),
    () =>
      f.service.markReview(
        f.repository,
        12,
        "a".repeat(40),
        "approve",
        "Reviewed",
      ),
    () => f.service.setAutoReview(f.worker.id, true, placement),
    () => f.service.reconcileCompletedMerges(),
    () => f.service.withCompletedWorkerResources([f.worker.id], externalEffect),
    () => f.service.reconcileOwnership(f.worker.id, {} as never),
    () =>
      f.service.recoverCiAdmission(f.worker.id, {
        action: "reconcile",
        headSha: "a".repeat(40),
        targetHeadSha: "b".repeat(40),
      }),
    () => f.service.recoverDiagnosticSnapshot(f.worker.id, "synthetic-source"),
    () => f.service.reconcileResourceCleanup(),
  ])
    await expect(action()).rejects.toMatchObject({ statusCode: 503 });
  expect(() => f.service.start()).toThrow(/admission is closed/);
  expect((await f.service.dashboard()).workers).toHaveLength(1);
  expect(f.store.write).toHaveBeenCalledTimes(writes);
  expect(f.provider.getIssue).not.toHaveBeenCalled();
  expect(f.provider.postReview).not.toHaveBeenCalled();
  expect(f.runtime.launch).not.toHaveBeenCalled();
  expect(externalEffect).not.toHaveBeenCalled();
});

it("rejects an uninitialized dashboard before acquiring or writing domain state", async () => {
  const f = fixture();
  f.admission.close();
  await expect(f.service.dashboard()).rejects.toMatchObject({
    statusCode: 503,
  });
  expect(f.store.claimWriter).not.toHaveBeenCalled();
  expect(f.store.read).not.toHaveBeenCalled();
  expect(f.store.write).not.toHaveBeenCalled();
});

it("closes direct and timer polling before another merge observation or state write", async () => {
  vi.useFakeTimers();
  const f = fixture({ mergePending: true });
  await f.service.dashboard();
  f.service.start();
  const writes = f.store.write.mock.calls.length;
  f.admission.close();
  await expect(f.service.poll()).rejects.toMatchObject({ statusCode: 503 });
  await vi.advanceTimersByTimeAsync(4000);
  await f.admission.drain();
  expect(f.provider.getChangeRequestStatus).not.toHaveBeenCalled();
  expect(f.runtime.confirmCompletedMerge).not.toHaveBeenCalled();
  expect(f.store.write).toHaveBeenCalledTimes(writes);
  expect(f.notify).not.toHaveBeenCalled();
});

it("rejects workspace discard before its runtime or removal callback runs", async () => {
  const f = fixture();
  await f.service.dashboard();
  f.admission.close();
  const remove = vi.fn(async () => {});
  await expect(
    f.service.discardCompletedWorkspace(f.worker.id, remove),
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(f.runtime.discardWorkspace).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each(["pause", "stop"] as const)(
  "rejects %s before interrupting accepted native work",
  async (action) => {
    const f = fixture();
    const worker = await f.service.startIssue(f.repository, 8, placement);
    const signal = f.runtime.launch.mock.calls[0][1];
    f.admission.close();
    await expect(f.service[action](worker.id)).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(signal?.aborted).toBe(false);
    expect(f.runtime.pause).not.toHaveBeenCalled();
    expect(
      f.workers().find((current) => current.id === worker.id)?.status,
    ).toBe("running");
  },
);

it("lets an accepted yielded launch finish once and keeps drain waiting for it", async () => {
  const f = fixture();
  const entered = deferred<void>(),
    finish = deferred<string>();
  f.runtime.launch.mockImplementationOnce(async () => {
    entered.resolve();
    return finish.promise;
  });
  const starting = f.service.startIssue(f.repository, 8, placement);
  await entered.promise;
  f.admission.close();
  let drained = false;
  const draining = f.admission.drain().then(() => {
    drained = true;
  });
  try {
    await expect(
      f.service.startIssue(f.repository, 9, placement),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(drained).toBe(false);
    expect(f.admission.snapshot().pending).toBeGreaterThan(0);
  } finally {
    finish.resolve("accepted-tab");
  }
  expect((await starting).status).toBe("running");
  await draining;
  expect(drained).toBe(true);
  expect(f.runtime.launch).toHaveBeenCalledTimes(1);
  expect(f.workers().filter((worker) => worker.number === 8)).toHaveLength(1);
});

it("lets accepted discard finish its nested persistence after closure", async () => {
  const f = fixture();
  await f.service.dashboard();
  const entered = deferred<void>(),
    finish = deferred<void>();
  const remove = vi.fn(async () => {
    entered.resolve();
    await finish.promise;
  });
  const discarding = f.service.discardCompletedWorkspace(f.worker.id, remove);
  await entered.promise;
  f.admission.close();
  finish.resolve();
  await discarding;
  await f.admission.drain();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(f.runtime.discardWorkspace).toHaveBeenCalledTimes(1);
  expect(f.workers()[0].worktreePath).toBeUndefined();
});

it("binds the Forge domain once before any startup or queued state load", async () => {
  const f = fixture({ bind: false });
  const foreign = new LifecycleDomainAdmission({
    domainId: "hardware",
    ownerInstanceId: randomUUID(),
    generation: "synthetic-owner",
  });
  expect(() => f.service.setLifecycleAdmission(foreign)).toThrow(
    /own lifecycle admission domain/,
  );
  f.service.setLifecycleAdmission(f.admission);
  expect(() => f.service.setLifecycleAdmission(f.admission)).toThrow(
    /before startup|already bound/i,
  );
  const late = fixture({ bind: false });
  const loading = late.service.dashboard();
  expect(() => late.service.setLifecycleAdmission(late.admission)).toThrow(
    /before startup/i,
  );
  await loading;
});
