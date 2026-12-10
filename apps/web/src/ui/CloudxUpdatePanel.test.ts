// @vitest-environment jsdom

import { act, createElement, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InstallationUpdateRequest,
  InstallationUpdateStatus,
} from "@cloudx/shared";
import {
  CloudxUpdatePanel,
  useCloudxUpdate,
  type CloudxUpdateController,
} from "./CloudxUpdatePanel.js";
import { WorkspaceWriteCoordinator } from "./workspaceWriteCoordinator.js";
import { defaultLayout } from "./layout.js";

const digest = `sha256:${"a".repeat(64)}`;
const available: InstallationUpdateStatus = {
  protocolVersion: 2,
  available: true,
  pendingOperationId: null,
  operations: [],
  active: {
    generation: 7,
    operationId: "original",
    release: "cloudx-7",
    manifestDigest: digest,
    components: [
      { id: "cloudx-web", version: "7.0", digest, installedBytes: 4096 },
    ],
    capabilities: {
      models: ["supported-model"],
      settings: ["reasoning-effort"],
    },
  },
};
const operationKey = "cloudx.update.operation";
let root: Root | undefined;
let update: CloudxUpdateController;
let current: InstallationUpdateStatus;
let requests: InstallationUpdateRequest[];
let post: (
  request: InstallationUpdateRequest,
  init: RequestInit,
) => Promise<Response>;
let fetch: ReturnType<typeof vi.fn>;
const reload = vi.fn();
const saveWorkspace = vi.fn<() => Promise<void>>(async () => undefined);

function progress(
  stage: InstallationUpdateStatus["operations"][number]["stage"],
  id = requests[0]?.operationId ?? "other-operation",
): InstallationUpdateStatus {
  return {
    ...available,
    pendingOperationId: stage === "active" || stage === "failed" ? null : id,
    operations: [
      {
        id,
        stage,
        release: "cloudx-8",
        manifestDigest: digest,
        diagnostic:
          stage === "failed"
            ? "Digest mismatch: expected sha256:abc; received sha256:def."
            : null,
      },
    ],
  };
}

function activate(id = requests[0].operationId): InstallationUpdateStatus {
  return {
    ...progress("active", id),
    active: {
      ...available.active!,
      generation: 8,
      operationId: id,
      release: "cloudx-8",
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  sessionStorage.clear();
  reload.mockReset();
  saveWorkspace.mockReset().mockResolvedValue(undefined);
  current = structuredClone(available);
  requests = [];
  post = async (request) => {
    current = progress("preparing", request.operationId);
    return Response.json(
      {
        protocolVersion: 2,
        operationId: request.operationId,
        stage: "preparing",
      },
      { status: 202 },
    );
  };
  fetch = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("/api/system/update");
    if (init?.method === "POST") {
      const request = JSON.parse(
        init.body as string,
      ) as InstallationUpdateRequest;
      requests.push(request);
      return post(request, init);
    }
    expect(init?.method ?? "GET").toBe("GET");
    return Response.json(current);
  });
  vi.stubGlobal("fetch", fetch);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(initiallyOpen = true, strict = false) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  function Harness() {
    const [open, setOpen] = useState(initiallyOpen);
    update = useCloudxUpdate(open, saveWorkspace, reload);
    return createElement(
      "div",
      {},
      createElement(
        "button",
        { onClick: () => setOpen((value) => !value) },
        "Toggle settings",
      ),
      open ? createElement(CloudxUpdatePanel, { update }) : null,
    );
  }
  await act(async () =>
    root!.render(
      strict
        ? createElement(StrictMode, {}, createElement(Harness))
        : createElement(Harness),
    ),
  );
  return container;
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(label: string) {
  await act(async () => button(label).click());
}
async function poll() {
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
}
async function unmount() {
  await act(async () => root!.unmount());
  root = undefined;
}
function storedOperation() {
  return JSON.parse(sessionStorage.getItem(operationKey)!);
}

describe("Installation update Settings", () => {
  it("shows selected release declarations without claiming all running native versions or account access", async () => {
    const container = await mount();
    for (const text of [
      "cloudx-7",
      "Generation: 7",
      "cloudx-web",
      "7.0",
      "supported-model",
      "not account-specific model access",
    ])
      expect(container.textContent).toContain(text);
    expect(container.textContent).not.toMatch(
      /snapshot|backup|trash|resume update|recheck update capacity|Forge recovery/i,
    );
    expect(button("Update CloudX").disabled).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Selected release:");
    expect(container.textContent).toContain(
      "not the versions of all running processes",
    );
  });

  it("shows the exact unavailable reason without manufacturing an active generation", async () => {
    current = {
      protocolVersion: 2,
      available: false,
      unavailableReason: "The installation host is not configured.",
      active: null,
      pendingOperationId: null,
      operations: [],
    };
    const container = await mount();
    expect(container.textContent).toContain(current.unavailableReason);
    expect(button("Update CloudX").disabled).toBe(true);
    await act(async () => update.start());
    expect(requests).toHaveLength(0);
  });

  it("requires a real active generation before accepting an update", async () => {
    current = { ...available, active: null };
    const container = await mount();
    expect(container.textContent).toContain("No active installation");
    expect(button("Update CloudX").disabled).toBe(true);
    await act(async () => update.start());
    expect(requests).toHaveLength(0);
  });

  it("changes channel locally and sends one stored UUID-fenced command only after workspace writes finish", async () => {
    let finishSaving!: () => void;
    saveWorkspace.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSaving = resolve;
        }),
    );
    await mount();
    await act(async () => update.selectChannel("stable"));
    expect(fetch).toHaveBeenCalledOnce();
    await click("Update CloudX");
    await act(async () => {
      void update.start();
      update.selectChannel("main");
    });
    expect(saveWorkspace).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(0);
    post = async (request) => {
      expect(storedOperation()).toEqual({ request, accepted: false });
      current = progress("preparing", request.operationId);
      return Response.json(
        {
          protocolVersion: 2,
          operationId: request.operationId,
          stage: "preparing",
        },
        { status: 202 },
      );
    };
    await act(async () => finishSaving());
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual({
      operationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      expectedGeneration: 7,
      selection: { channel: "stable" },
    });
    expect(storedOperation().accepted).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not submit when workspace saving fails", async () => {
    saveWorkspace.mockRejectedValue(new Error("Workspace write failed."));
    const container = await mount();
    await click("Update CloudX");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Workspace write failed.",
    );
    expect(requests).toHaveLength(0);
    expect(sessionStorage.getItem(operationKey)).toBeNull();
  });

  it("does not submit or reload after unmount while saving the workspace", async () => {
    let finishSaving!: () => void;
    saveWorkspace.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSaving = resolve;
        }),
    );
    await mount();
    await click("Update CloudX");
    await unmount();
    await act(async () => finishSaving());
    expect(requests).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    "preparing",
    "verifying",
    "ready",
    "committed",
    "active",
    "failed",
  ] as const)(
    "does not reload merely because an operation reaches %s",
    async (stage) => {
      const container = await mount();
      await click("Update CloudX");
      current = progress(stage);
      await poll();
      expect(container.textContent).toContain(stage);
      expect(reload).not.toHaveBeenCalled();
      expect(requests).toHaveLength(1);
      if (stage === "failed")
        expect(
          container.querySelector('[role="alert"]')?.textContent,
        ).toContain(current.operations[0].diagnostic);
    },
  );

  it("reloads once only after the accepted operation is actually active, including closed Settings and remounts", async () => {
    await mount();
    await click("Update CloudX");
    await click("Toggle settings");
    current = activate();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    expect(saveWorkspace).toHaveBeenCalledTimes(2);
    await click("Toggle settings");
    await click("Check update status");
    await poll();
    await unmount();
    await mount(true, true);
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("flushes an actual layout queued during the update before recording completion or reloading", async () => {
    await mount();
    await click("Update CloudX");
    let finishWrite!: () => void;
    const persistLayout = vi.fn(() => new Promise<void>(resolve => { finishWrite = resolve; }));
    const persistWorkspace = vi.fn(async () => undefined);
    const writes = new WorkspaceWriteCoordinator(persistLayout, 200);
    try {
      saveWorkspace.mockImplementation(() => writes.flushDurably(persistWorkspace));
      writes.scheduleLayout("window-1", defaultLayout());
      current = activate();
      await poll();
      expect(persistLayout).toHaveBeenCalledOnce();
      expect(writes.hasUnsettledLayoutWrite()).toBe(true);
      expect(sessionStorage.getItem("cloudx.update.reloadedOperation")).toBeNull();
      expect(reload).not.toHaveBeenCalled();
      await act(async () => finishWrite());
      expect(persistWorkspace).toHaveBeenCalledOnce();
      expect(writes.hasUnsettledLayoutWrite()).toBe(false);
      expect(reload).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(1);
    } finally { writes.dispose(); }
  });

  it("retains a reload workspace failure through polling until an explicit check", async () => {
    const container = await mount();
    await click("Update CloudX");
    saveWorkspace.mockRejectedValueOnce(new Error("The latest split layout could not be saved."));
    current = activate();
    await poll();
    expect(container.textContent).toContain("latest split layout could not be saved");
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("cloudx.update.reloadedOperation")).toBeNull();
    await poll();
    expect(container.textContent).toContain("latest split layout could not be saved");
    expect(saveWorkspace).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    await click("Check update status");
    expect(saveWorkspace).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("does not record or reload a disposed observer after its pending workspace flush finishes", async () => {
    await mount();
    await click("Update CloudX");
    let finishSaving!: () => void;
    saveWorkspace.mockImplementation(() => new Promise<void>(resolve => { finishSaving = resolve; }));
    current = activate();
    await poll();
    expect(saveWorkspace).toHaveBeenCalledTimes(2);
    await unmount();
    await act(async () => finishSaving());
    expect(sessionStorage.getItem("cloudx.update.reloadedOperation")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reopen an observed completed request after another update or history compaction", async () => {
    await mount();
    await click("Update CloudX");
    current = activate();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    current = activate("later-cli-update");
    await poll();
    expect(button("Update CloudX").disabled).toBe(false);
    expect(sessionStorage.getItem(operationKey)).toBeNull();
    await unmount();
    await mount(true, true);
    expect(button("Update CloudX").disabled).toBe(false);
    await act(async () => update.selectChannel("stable"));
    expect(update.channel).toBe("stable");
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("does not follow a higher generation or another operation's success", async () => {
    await mount();
    await click("Update CloudX");
    current = activate("another-operation");
    await poll();
    expect(reload).not.toHaveBeenCalled();
    expect(button("Update CloudX").disabled).toBe(true);
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
  });

  it("does not adopt another browser's pending command or historical activation", async () => {
    current = progress("preparing", "other-browser");
    await mount();
    expect(button("Update CloudX").disabled).toBe(true);
    current = activate("other-browser");
    await poll();
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(operationKey)).toBeNull();
  });

  it("keeps unknown acceptance visible through unrelated reads, checks, and remounts without replay", async () => {
    post = async () => {
      throw new TypeError("Connection closed");
    };
    let container = await mount();
    await click("Update CloudX");
    expect(container.textContent).toContain("outcome is unknown");
    expect(container.textContent).toContain(requests[0].operationId);
    await click("Check update status");
    await poll();
    await unmount();
    container = await mount();
    expect(container.textContent).toContain("outcome is unknown");
    expect(button("Update CloudX").disabled).toBe(true);
    await act(async () => update.start());
    expect(requests).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
    current = activate();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("reconciles an ambiguous 503 through GET without submitting again", async () => {
    post = async () => {
      current = activate();
      return Response.json(
        { error: "Host connection interrupted." },
        { status: 503 },
      );
    };
    await mount();
    await click("Update CloudX");
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("never treats a mismatched acceptance as authority for another activation", async () => {
    post = async () => {
      current = activate("wrong-operation");
      return Response.json(
        { protocolVersion: 2, operationId: "wrong-operation", stage: "active" },
        { status: 202 },
      );
    };
    const container = await mount();
    await click("Update CloudX");
    expect(container.textContent).toContain("outcome is unknown");
    expect(container.textContent).toContain("does not match");
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
    expect(storedOperation().accepted).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("retains a definite rejection until a read-only check, then uses a fresh UUID only on explicit start", async () => {
    post = async () =>
      Response.json(
        { error: "Generation changed; inspect the active installation." },
        { status: 409 },
      );
    const container = await mount();
    await click("Update CloudX");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Generation changed; inspect the active installation.",
    );
    expect(sessionStorage.getItem(operationKey)).toBeNull();
    expect(button("Update CloudX").disabled).toBe(true);
    current = { ...available, active: { ...available.active!, generation: 9 } };
    await click("Check update status");
    await click("Update CloudX");
    expect(requests).toHaveLength(2);
    expect(requests[1].operationId).not.toBe(requests[0].operationId);
    expect(requests[1].expectedGeneration).toBe(9);
    expect(reload).not.toHaveBeenCalled();
  });

  it("shows the exact failure and permits a new explicit command, not an automatic resume", async () => {
    const container = await mount();
    await click("Update CloudX");
    current = progress("failed");
    await poll();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      current.operations[0].diagnostic,
    );
    expect(button("Update CloudX").disabled).toBe(false);
    await poll();
    expect(requests).toHaveLength(1);
    await click("Update CloudX");
    expect(requests).toHaveLength(2);
    expect(requests[1].operationId).not.toBe(requests[0].operationId);
    expect(reload).not.toHaveBeenCalled();
  });

  it("polls GET through disconnection without repeating the accepted command", async () => {
    const container = await mount();
    await click("Update CloudX");
    fetch.mockRejectedValueOnce(new TypeError("Offline"));
    await poll();
    expect(container.textContent).toContain("Offline");
    expect(button("Update CloudX").disabled).toBe(true);
    current = activate();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("aborts an in-flight POST on unmount and ignores late acceptance without losing identity", async () => {
    let finishPost!: (response: Response) => void;
    let signal!: AbortSignal;
    post = (_request, init) => {
      signal = init.signal!;
      return new Promise((resolve) => {
        finishPost = resolve;
      });
    };
    await mount();
    await click("Update CloudX");
    await unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () =>
      finishPost(
        Response.json(
          {
            protocolVersion: 2,
            operationId: requests[0].operationId,
            stage: "active",
          },
          { status: 202 },
        ),
      ),
    );
    expect(storedOperation().accepted).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    const container = await mount();
    expect(container.textContent).toContain("outcome is unknown");
    expect(requests).toHaveLength(1);
  });

  it("bounds a POST timeout, preserves the unknown outcome, and never replays it", async () => {
    post = (_request, init) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(new Error("Command timed out.")),
        ),
      );
    const container = await mount();
    await click("Update CloudX");
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(container.textContent).toContain("outcome is unknown");
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
    await poll();
    expect(requests).toHaveLength(1);
  });

  it("aborts pending reads, clears timers, and ignores a late activation after unmount", async () => {
    await mount();
    await click("Update CloudX");
    let finishRead!: (response: Response) => void;
    let signal!: AbortSignal;
    fetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      signal = init!.signal!;
      return new Promise((resolve) => {
        finishRead = resolve;
      });
    });
    await poll();
    await unmount();
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => finishRead(Response.json(activate())));
    expect(reload).not.toHaveBeenCalled();
  });

  it("ignores an aborted older GET after an explicit check obtains a newer generation", async () => {
    let finishRead!: (response: Response) => void;
    let signal!: AbortSignal;
    fetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
      signal = init!.signal!;
      return new Promise((resolve) => {
        finishRead = resolve;
      });
    });
    await mount();
    current = {
      ...available,
      active: { ...available.active!, generation: 10 },
    };
    await act(async () => update.check());
    expect(signal.aborted).toBe(true);
    await act(async () => finishRead(Response.json(available)));
    await click("Update CloudX");
    expect(requests[0].expectedGeneration).toBe(10);
  });

  it("bounds an idle status request and permits an explicit read-only check", async () => {
    fetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener("abort", () =>
            reject(new Error("Status request timed out.")),
          ),
        ),
    );
    const container = await mount();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(container.textContent).toContain("Status request timed out.");
    expect(button("Update CloudX").disabled).toBe(true);
    expect(button("Check update status").disabled).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("fails closed for malformed status and stored request identity", async () => {
    fetch.mockResolvedValueOnce(Response.json({ available: "yes" }));
    let container = await mount();
    expect(container.textContent).toContain(
      "Invalid installation update status",
    );
    expect(button("Update CloudX").disabled).toBe(true);
    await unmount();
    sessionStorage.setItem(operationKey, "not-json");
    container = await mount();
    expect(container.textContent).toContain("stored update operation");
    expect(requests).toHaveLength(0);
  });

  it("does not POST if durable request identity cannot be stored", async () => {
    await mount();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Session storage is blocked.");
    });
    await click("Update CloudX");
    expect(update.error).toContain("Session storage is blocked.");
    expect(requests).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
  });

  it("reports storage removal failure without losing identity or rejecting the UI action promise", async () => {
    post = async () =>
      Response.json({ error: "Admission rejected." }, { status: 409 });
    await mount();
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("Session storage removal is blocked.");
    });
    await act(async () => {
      await expect(update.start()).resolves.toBeUndefined();
    });
    expect(update.error).toContain("Session storage removal is blocked.");
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
    expect(button("Update CloudX").disabled).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(["preparing", "verifying", "ready", "committed", "failed"] as const)(
    "does not reload a contradictory active pointer while the requested operation is %s",
    async (stage) => {
      await mount();
      await click("Update CloudX");
      current = { ...progress(stage), active: activate().active };
      await poll();
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it("does not reload from an active acceptance until GET confirms the same actual installation", async () => {
    post = async (request) =>
      Response.json(
        {
          protocolVersion: 2,
          operationId: request.operationId,
          stage: "active",
        },
        { status: 202 },
      );
    await mount();
    await click("Update CloudX");
    expect(reload).not.toHaveBeenCalled();
    current = activate();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps malformed acceptance unknown rather than silently permitting another command", async () => {
    post = async () => Response.json({ available: true }, { status: 202 });
    const container = await mount();
    await click("Update CloudX");
    expect(container.textContent).toContain("outcome is unknown");
    expect(container.textContent).toContain(
      "Invalid installation update acceptance",
    );
    expect(button("Update CloudX").disabled).toBe(true);
    expect(requests).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not treat HTTP 408 as a definite rejection of the command", async () => {
    post = async () =>
      Response.json({ error: "Request timed out." }, { status: 408 });
    const container = await mount();
    await click("Update CloudX");
    expect(container.textContent).toContain("outcome is unknown");
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
    expect(requests).toHaveLength(1);
  });

  it("rejects an invalid channel before saving or submitting", async () => {
    const container = await mount();
    await act(async () => update.selectChannel("../MAIN"));
    expect(button("Update CloudX").disabled).toBe(true);
    await act(async () => update.start());
    expect(container.textContent).toContain(
      "Select exactly one installation channel",
    );
    expect(saveWorkspace).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it("does not reload if its once-only reload marker cannot be persisted", async () => {
    await mount();
    await click("Update CloudX");
    current = activate();
    const originalSetItem = Storage.prototype.setItem;
    const store = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, key, value) {
        if (key === "cloudx.update.reloadedOperation")
          throw new Error("Reload marker could not be saved.");
        originalSetItem.call(this, key, value);
      });
    await poll();
    expect(update.error).toContain("Reload marker could not be saved.");
    expect(reload).not.toHaveBeenCalled();
    store.mockRestore();
    await act(async () => update.check());
    expect(reload).toHaveBeenCalledOnce();
  });

  it("continues observing another host-owned pending operation through a disconnect with Settings closed", async () => {
    current = progress("verifying", "other-browser");
    await mount();
    await click("Toggle settings");
    fetch.mockRejectedValueOnce(new TypeError("Host restarting"));
    await poll();
    current = activate("other-browser");
    const count = fetch.mock.calls.length;
    await poll();
    expect(fetch).toHaveBeenCalledTimes(count + 1);
    expect(update.status?.active?.operationId).toBe("other-browser");
    expect(requests).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload a matching selected pointer when the matching operation observation is missing", async () => {
    await mount();
    await click("Update CloudX");
    current = { ...activate(), operations: [] };
    await poll();
    expect(reload).not.toHaveBeenCalled();
    expect(button("Update CloudX").disabled).toBe(true);
    expect(storedOperation().request.operationId).toBe(requests[0].operationId);
  });

  it("keeps committed diagnostics visible as attention, not proof that the old selection is usable", async () => {
    const container = await mount();
    await click("Update CloudX");
    current = { ...progress("committed"), active: activate().active };
    current.operations[0].diagnostic =
      "Candidate observation failed after selection. Inspect the installation host.";
    await poll();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      current.operations[0].diagnostic,
    );
    expect(container.textContent).toContain("Activation needs attention");
    expect(container.textContent).toContain("Selected release: cloudx-8");
    expect(button("Update CloudX").disabled).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads after matching active observation even when collection leaves a diagnostic", async () => {
    await mount();
    await click("Update CloudX");
    current = activate();
    current.operations[0].diagnostic =
      "Active observation succeeded; collection retained an uncertain old artifact.";
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    await poll();
    expect(reload).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });
});
