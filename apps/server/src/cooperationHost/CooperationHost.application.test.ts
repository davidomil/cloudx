import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WorkspaceTab, WorkspaceTabsUpdate } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("sharp", () => ({ default: () => { throw new Error("No native image actor in this source queue fixture."); } }));

import type { BlackboardService } from "../cooperation/BlackboardService.js";
import type { AgentCooperationContext } from "../cooperationAgent/AgentCooperationContext.js";
import type { SessionStore } from "../sessionStore.js";
import { CooperationHost } from "./CooperationHost.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// These collaborators exercise the real host queue, not Blackboard authority or custody acceptance.
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cooperation-application-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const agent = { id: "source-agent", pluginId: "codex-terminal", title: "Source queue", status: "running" } as WorkspaceTab;
  const changeListeners = new Set<(update: WorkspaceTabsUpdate) => void | Promise<void>>();
  const boardPath = path.join(root, "board-members.json"), contextPath = path.join(root, "source-agent.json");
  let beforePrepare = async () => {}, writes = 0;
  const contexts = {
    prepare: async (tabId: string) => {
      if (tabId !== agent.id) throw new Error("Unexpected source context target.");
      await beforePrepare();
      await fs.writeFile(contextPath, JSON.stringify({ tabId, write: ++writes }));
    },
  } as unknown as AgentCooperationContext;
  const boards = {
    reconcileTabs: async (tabs: Array<{ tabId: string }>) => {
      await fs.writeFile(boardPath, JSON.stringify(tabs));
    },
    assignmentForTab: () => undefined,
    subscribe: () => () => {},
  } as unknown as BlackboardService;
  const sessions = {
    listTabs: () => [agent], getTab: () => agent, agentProvider: () => "codex",
    onTabsChange: (listener: (update: WorkspaceTabsUpdate) => void | Promise<void>) => {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    onTabRemoved: () => () => {},
  } as unknown as SessionStore;
  const reported: unknown[] = [];
  const host = new CooperationHost(boards, contexts, sessions, error => { reported.push(error); });
  const expectedFailure: { value?: { reason: unknown } } = {};
  cleanup.push(async () => {
    if (expectedFailure.value) await expect(host.dispose()).rejects.toBe(expectedFailure.value.reason);
    else await host.dispose();
  });
  await host.start();
  return {
    root, boardPath, contextPath, host, reported,
    prepare: (operation: () => Promise<void>) => { beforePrepare = operation; },
    changed: () => [...changeListeners].map(listener => listener({ tabs: [agent] } as WorkspaceTabsUpdate))[0],
    expectFailure: (reason: unknown) => { expectedFailure.value = { reason }; },
  };
}

it("returns the actual tab-change queue promise through a delayed nonempty file write", async () => {
  const f = await fixture(), started = deferred(), release = deferred();
  f.prepare(async () => { started.resolve(); await release.promise; });
  const work = f.changed();
  try {
    expect(work).toBeInstanceOf(Promise);
    if (!work) throw new Error("Tab-change consumer did not return its original work.");
    await started.promise;
    let joined = false;
    void work.then(() => { joined = true; });
    await new Promise(done => setImmediate(done));
    expect(joined).toBe(false);
    expect(JSON.parse(await fs.readFile(f.contextPath, "utf8"))).toMatchObject({ write: 1 });
  } finally { release.resolve(); }
  await work;
  expect(JSON.parse(await fs.readFile(f.contextPath, "utf8"))).toMatchObject({ tabId: "source-agent", write: 2 });
  expect(JSON.parse(await fs.readFile(f.boardPath, "utf8"))).toHaveLength(1);
});

it.each([undefined, false, 0])("retains raw queue failure %s after a later actual context write succeeds", async reason => {
  const f = await fixture();
  f.expectFailure(reason);
  f.prepare(async () => { throw reason; });
  const failed = f.changed();
  if (failed) void failed.catch(() => {});
  await expect(failed).rejects.toBe(reason);
  f.prepare(async () => {});
  await f.changed();
  expect(JSON.parse(await fs.readFile(f.contextPath, "utf8"))).toMatchObject({ tabId: "source-agent", write: 2 });
  expect(f.reported).toEqual([reason]);
  await expect(f.host.dispose()).rejects.toBe(reason);
});
