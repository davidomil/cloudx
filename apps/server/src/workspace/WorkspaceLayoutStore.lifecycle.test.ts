import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { WorkspaceTab } from "@cloudx/shared";
import { afterEach, expect, it, vi } from "vitest";

import { LifecycleDomainAdmission } from "../lifecycle/LifecycleDomainAdmission.js";
import { PathPolicy } from "../pathPolicy.js";
import { WorkspaceLayoutStore } from "./WorkspaceLayoutStore.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

function admission(
  domainId = "workspace",
  ownerInstanceId: string = randomUUID(),
) {
  return new LifecycleDomainAdmission({
    domainId,
    ownerInstanceId,
    generation: "workspace-fixture",
  });
}

async function fixture() {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-workspace-admission-"),
  );
  directories.push(root);
  const dataDir = path.join(root, "data");
  const policy = new PathPolicy([root]);
  const seed = new WorkspaceLayoutStore(dataDir, policy);
  const main = seed.getActiveWindow();
  const retainedTab: WorkspaceTab = {
    id: "retained-tab",
    pluginId: "synthetic",
    title: "Retained",
    cwd: root,
    status: "running",
    contextPath: "",
    pluginMetadata: {},
    indicator: {
      color: "green",
      label: "Ready",
      updatedAt: new Date(0).toISOString(),
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  await seed.updateWindow(main.id, {
    layout: {
      ...main.layout,
      root: {
        type: "pane",
        pane: {
          id: main.layout.activePaneId,
          tabIds: [retainedTab.id],
          activeTabId: retainedTab.id,
        },
      },
    },
  });
  const other = await seed.createWindow({ name: "Other", defaultCwd: root });
  const template = await seed.createTemplate(
    { name: "Saved", basePath: root, windowId: main.id },
    [{ tab: retainedTab }],
  );
  const store = new WorkspaceLayoutStore(dataDir, policy);
  const domain = admission();
  store.setLifecycleAdmission(domain);
  const prepared = await store.prepareTemplateApplication(template.id, {
    projectPath: root,
    windowId: main.id,
  });
  return {
    root,
    dataDir,
    policy,
    store,
    domain,
    main: store.getWindow(main.id),
    other,
    template,
    prepared,
    retainedTab,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const mutations: Array<{
  name: string;
  run: (f: Fixture) => Promise<unknown>;
}> = [
  {
    name: "create a window directory",
    run: (f) =>
      f.store.createWindow({
        defaultCwd: path.join(f.root, "refused-project"),
        createDirectory: true,
      }),
  },
  {
    name: "update a window",
    run: (f) => f.store.updateWindow(f.main.id, { name: "Refused" }),
  },
  { name: "select a window", run: (f) => f.store.selectWindow(f.main.id) },
  { name: "delete a window", run: (f) => f.store.deleteWindow(f.main.id) },
  {
    name: "apply a layout instruction",
    run: (f) =>
      f.store.applyLayoutInstruction({
        type: "split_pane",
        windowId: f.main.id,
        paneId: f.main.layout.activePaneId,
        splitDirection: "row",
      }),
  },
  {
    name: "place and publish a tab",
    run: (f) =>
      f.store.placeTabAndPublish(
        {
          tabId: "new-tab",
          windowId: f.main.id,
          paneId: f.main.layout.activePaneId,
        },
        () => {
          throw new Error("Refused publication ran.");
        },
      ),
  },
  {
    name: "create a template",
    run: (f) =>
      f.store.createTemplate({ name: "Refused", basePath: f.root }, []),
  },
  {
    name: "update a template",
    run: (f) => f.store.updateTemplate(f.template.id, { name: "Refused" }),
  },
  {
    name: "delete a template",
    run: (f) => f.store.deleteTemplate(f.template.id),
  },
  {
    name: "prepare a template application",
    run: (f) =>
      f.store.prepareTemplateApplication(f.template.id, {
        projectPath: f.root,
      }),
  },
  {
    name: "commit and publish a template",
    run: (f) =>
      f.store.commitTemplateAndPublish(
        f.prepared,
        f.main.layout,
        "Refused",
        () => {
          throw new Error("Refused publication ran.");
        },
      ),
  },
  { name: "persist workspace state", run: (f) => f.store.persistDurably() },
  {
    name: "reconcile workspace state",
    run: (f) =>
      f.store.state(() => {
        throw new Error("Refused reconciliation ran.");
      }),
  },
];

it.each(mutations)(
  "refuses to $name before changing private workspace files",
  async ({ run }) => {
    const f = await fixture();
    const before = structuredClone(f.store.snapshot());
    const bytes = await fs.readFile(f.store.workspacePath);
    const writes = vi.spyOn(fs, "rename");
    const changed = vi.fn();
    f.store.onChange(changed);
    f.domain.close();

    await expect(run(f)).rejects.toMatchObject({
      name: "LifecycleAdmissionClosedError",
      statusCode: 503,
      message: "Lifecycle workspace admission is closed.",
    });

    expect(f.store.snapshot()).toEqual(before);
    expect(await fs.readFile(f.store.workspacePath)).toEqual(bytes);
    await expect(
      fs.stat(path.join(f.root, "refused-project")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(writes).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(f.domain.snapshot().pending).toBe(0);
  },
);

it("binds workspace admission once before the first mutating call", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "cloudx-workspace-binding-"),
  );
  directories.push(root);
  const policy = new PathPolicy([root]);
  const bound = new WorkspaceLayoutStore(path.join(root, "bound"), policy);
  const domain = admission();
  expect(() => bound.setLifecycleAdmission(admission("sessions"))).toThrow(
    "workspace domain",
  );
  bound.snapshot();
  bound.getActiveWindow();
  await bound.search("", [], new Map());
  bound.setLifecycleAdmission(domain);
  expect(() => bound.setLifecycleAdmission(domain)).toThrow("once before");

  const used = new WorkspaceLayoutStore(path.join(root, "used"), policy);
  await expect(
    used.createWindow({ defaultCwd: path.join(root, "missing") }),
  ).rejects.toThrow("Directory does not exist");
  expect(() => used.setLifecycleAdmission(admission())).toThrow("once before");
  const notified = new WorkspaceLayoutStore(
    path.join(root, "notified"),
    policy,
  );
  notified.notifyChange();
  expect(() => notified.setLifecycleAdmission(admission())).toThrow(
    "once before",
  );
});

it("retains readonly lookups and unrelated admission after workspace closure", async () => {
  const f = await fixture();
  const unrelated = admission(
    "documentation",
    f.domain.snapshot().ownerInstanceId,
  );
  const bytes = await fs.readFile(f.store.workspacePath);
  f.domain.close();

  expect(f.store.getActiveWindow().id).toBe(f.other.id);
  expect(f.store.findWindow(f.main.id)).toBe(f.store.getWindow(f.main.id));
  expect(
    f.store.requireTabPlacementTarget(f.main.id, f.main.layout.activePaneId),
  ).toBe(f.store.getWindow(f.main.id));
  expect(f.store.tabIdsForWindow(f.main.id)).toEqual([f.retainedTab.id]);
  expect(f.store.findWindowForTab(f.retainedTab.id)?.id).toBe(f.main.id);
  expect(f.store.getTemplate(f.template.id).name).toBe("Saved");
  expect(
    f.store.tabInputForTemplate(f.template.tabs[0]!, f.root),
  ).toMatchObject({ pluginId: "synthetic", cwd: f.root });
  expect(
    f.store.remapTemplateLayout(
      f.template,
      new Map([[f.retainedTab.id, "remapped"]]),
    ).root,
  ).toMatchObject({ type: "pane", pane: { tabIds: ["remapped"] } });
  expect(
    (await f.store.search("Retained", [f.retainedTab], new Map())).matches.map(
      (match) => match.window.id,
    ),
  ).toContain(f.main.id);
  expect(f.store.persistenceStatus()).toEqual(
    f.store.snapshot().persistence?.[0],
  );
  await expect(unrelated.run(async () => "available")).resolves.toBe(
    "available",
  );
  expect(unrelated.snapshot()).toMatchObject({ admission: "open", pending: 0 });
  expect(await fs.readFile(f.store.workspacePath)).toEqual(bytes);
});

it("refuses new embedded registrations and notifications while allowing derived removal cleanup", async () => {
  const f = await fixture();
  f.store.registerEmbeddedTab("existing-embedded");
  const changed = vi.fn();
  f.store.onChange(changed);
  f.domain.close();

  expect(() => f.store.registerEmbeddedTab("new-embedded")).toThrow(
    "admission is closed",
  );
  expect(() => f.store.notifyChange()).toThrow("admission is closed");
  expect(() =>
    f.store.unregisterEmbeddedTab("existing-embedded"),
  ).not.toThrow();
  expect(changed).not.toHaveBeenCalled();
  expect(f.domain.snapshot().pending).toBe(0);
});

it("finishes both accepted queued mutations after closure and refuses a later directory", async () => {
  const f = await fixture();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.policy.ensureDirectory.bind(f.policy);
  const firstPath = path.join(f.root, "accepted-first");
  vi.spyOn(f.policy, "ensureDirectory").mockImplementation(
    async (candidate, createDirectory) => {
      if (candidate === firstPath) {
        enter();
        await waiting;
      }
      return original(candidate, createDirectory);
    },
  );
  const changes = vi.fn();
  f.store.onChange(changes);
  const first = f.store.createWindow({
    name: "Accepted first",
    defaultCwd: firstPath,
    createDirectory: true,
  });
  await entered;
  const secondPath = path.join(f.root, "accepted-second");
  const second = f.store.createWindow({
    name: "Accepted second",
    defaultCwd: secondPath,
    createDirectory: true,
  });
  try {
    expect(f.domain.snapshot().pending).toBe(2);
    f.domain.close();
    await expect(
      f.store.createWindow({
        defaultCwd: path.join(f.root, "refused-project"),
        createDirectory: true,
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
  } finally {
    release();
    await Promise.allSettled([first, second]);
  }

  await expect(first).resolves.toMatchObject({ name: "Accepted first" });
  await expect(second).resolves.toMatchObject({ name: "Accepted second" });
  await f.domain.drain();
  expect(f.domain.snapshot()).toMatchObject({
    admission: "closed",
    pending: 0,
  });
  expect(changes).toHaveBeenCalledTimes(2);
  expect((await fs.stat(firstPath)).isDirectory()).toBe(true);
  expect((await fs.stat(secondPath)).isDirectory()).toBe(true);
  await expect(
    fs.stat(path.join(f.root, "refused-project")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const reloaded = new WorkspaceLayoutStore(f.dataDir, f.policy);
  expect(reloaded.snapshot().windows.map((window) => window.name)).toEqual(
    expect.arrayContaining(["Accepted first", "Accepted second"]),
  );
});

it("allows registration and notification derived from an accepted scope after closure", async () => {
  const f = await fixture();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const changed = vi.fn();
  f.store.onChange(changed);
  const accepted = f.domain.run(async () => {
    await waiting;
    f.store.registerEmbeddedTab("accepted-embedded");
    f.store.unregisterEmbeddedTab("accepted-embedded");
    f.store.notifyChange();
  });
  f.domain.close();
  release();
  await accepted;
  expect(changed).toHaveBeenCalledTimes(1);
});
