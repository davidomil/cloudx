// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareReservation, HardwareStateView } from "@cloudx/shared";
import { getHardwareState } from "../../hardwareApi.js";
import { HardwareWorkflowRecovery } from "./HardwareWorkflowRecovery.js";

vi.mock("../../hardwareApi.js", () => ({ getHardwareState: vi.fn() }));

const claim: HardwareReservation = {
  reservationId: "original-claim",
  generation: 7,
  revision: 4,
  hardwareId: "gpu",
  owner: {
    kind: "agent",
    tabId: "owner-tab",
    executionId: "owner-execution",
    providerId: "codex",
  },
  state: "recovery_required",
  resourceKeys: ["gpu"],
  purpose: "Render the image",
  acquiredItemRevision: 1,
  acquiredNotesRevision: 1,
  acquiredAt: "2026-11-27T21:00:00Z",
  updatedAt: "2026-11-27T21:14:46Z",
  lastOwnerObservation: "active",
  activeOperationIds: [],
  recovery: {
    phase: "waiting",
    originalRunId: "original-run",
    blockedRunId: "blocked-run",
    reason: "The GPU node is offline.",
    attempts: 1,
    updatedAt: "2026-11-27T21:14:46Z",
    lastContactAt: "2026-11-27T21:10:00Z",
    nextCheckAt: "2026-11-27T21:15:46Z",
  },
};
function snapshot(
  reservations: HardwareReservation[] = [claim],
): HardwareStateView {
  return {
    revision: 1,
    reservations,
    checkHolds: [],
    tags: [],
    groups: [],
    types: [],
    statusDefinitions: [],
    history: [],
    currentOwner: { kind: "user", userId: "local" },
    readiness: { state: "ready" },
    items: [
      {
        item: {
          id: "gpu",
          name: "NVIDIA GPU",
          description: "",
          revision: 1,
          notesRevision: 1,
          notes: "",
          enabled: true,
          physicalResourceId: "gpu",
          typeId: "hardware.ssh",
          configVersion: 1,
          config: {},
          tagIds: [],
          statuses: [],
          hooks: {},
        },
        observations: [],
        reservation: reservations[0] ?? null,
        blockers: [],
        availability: "held",
      },
    ],
    receipts: [
      {
        runId: "original-run",
        requestId: "original-request",
        state: "unknown",
        startedAt: "2026-11-27T21:10:00Z",
        error: {
          code: "OUTCOME_UNKNOWN",
          message: "The original SSH client disconnected.",
        },
      },
      {
        runId: "blocked-run",
        requestId: "blocked-request",
        state: "unknown",
        startedAt: "2026-11-27T21:11:00Z",
      },
    ],
  };
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(getHardwareState).mockReset().mockResolvedValue(snapshot());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const show = async (
  props: { tabId: string; executionId?: string; active: boolean } = {
    tabId: "owner-tab",
    executionId: "owner-execution",
    active: true,
  },
) => {
  await act(async () => {
    root.render(createElement(HardwareWorkflowRecovery, props));
  });
};

describe("owning workflow Hardware recovery", () => {
  it("reads only while the terminal is active and its exact execution is known", async () => {
    await show({
      tabId: "owner-tab",
      executionId: "owner-execution",
      active: false,
    });
    await show({ tabId: "owner-tab", active: true });
    expect(getHardwareState).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
    await show();
    expect(getHardwareState).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("NVIDIA GPU");
  });

  it("shows only the exact tab and execution owner, without changing terminal state", async () => {
    const other = (owner: HardwareReservation["owner"], reason: string) => ({
      ...claim,
      reservationId: reason,
      owner,
      recovery: { ...claim.recovery!, reason },
    });
    vi.mocked(getHardwareState).mockResolvedValue(
      snapshot([
        other(
          {
            kind: "agent",
            tabId: "different-tab",
            executionId: "owner-execution",
            providerId: "codex",
          },
          "Other tab",
        ),
        other(
          {
            kind: "agent",
            tabId: "owner-tab",
            executionId: "old-execution",
            providerId: "codex",
          },
          "Old execution",
        ),
        other({ kind: "user", userId: "local" }, "Operator work"),
        claim,
      ]),
    );
    await show();
    expect(container.textContent).toContain("The GPU node is offline.");
    for (const unrelated of ["Other tab", "Old execution", "Operator work"])
      expect(container.textContent).not.toContain(unrelated);
    expect(
      container.querySelectorAll("details.hardware-workflow-node"),
    ).toHaveLength(1);
  });

  it.each([
    ["waiting", "Offline; waiting"],
    ["checking", "Offline; waiting"],
    ["reconciling", "Online; reconciling"],
    ["continued", "Recovered; continued"],
    ["decision", "Needs your decision"],
  ] as const)(
    "projects %s with operation links, contact and check times",
    async (phase, label) => {
      vi.mocked(getHardwareState).mockResolvedValue(
        snapshot([{ ...claim, recovery: { ...claim.recovery!, phase } }]),
      );
      await show();
      expect(container.querySelector("summary")?.textContent).toContain(
        `${label} · NVIDIA GPU`,
      );
      expect(container.textContent).toContain("original-request");
      expect(container.textContent).toContain("blocked-request");
      expect(
        container.querySelector('time[dateTime="2026-11-27T21:10:00Z"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('time[dateTime="2026-11-27T21:15:46Z"]'),
      ).not.toBeNull();
      const link = container.querySelector<HTMLAnchorElement>('a[href^="#"]')!;
      await act(async () => link.click());
      expect(
        container.querySelector<HTMLDetailsElement>(
          `[id="${link.hash.slice(1)}"]`,
        )?.open,
      ).toBe(true);
    },
  );

  it("hides the projection when the exact owner has no recovery", async () => {
    vi.mocked(getHardwareState).mockResolvedValue(
      snapshot([{ ...claim, recovery: undefined }]),
    );
    await show();
    expect(container.textContent).toBe("");
  });

  it("does not retarget a late response after the execution changes", async () => {
    let finish!: (value: HardwareStateView) => void;
    vi.mocked(getHardwareState).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await show();
    const oldSignal = vi.mocked(getHardwareState).mock.calls[0][0]!;
    const replacement = {
      ...claim,
      owner: {
        kind: "agent" as const,
        tabId: "owner-tab",
        providerId: "codex" as const,
        executionId: "replacement-execution",
      },
      recovery: { ...claim.recovery!, reason: "Replacement recovery" },
    };
    vi.mocked(getHardwareState).mockResolvedValue(snapshot([replacement]));
    await show({
      tabId: "owner-tab",
      executionId: "replacement-execution",
      active: true,
    });
    expect(oldSignal.aborted).toBe(true);
    expect(container.textContent).toContain("Replacement recovery");
    await act(async () => finish(snapshot()));
    expect(container.textContent).toContain("Replacement recovery");
    expect(container.textContent).not.toContain("The GPU node is offline.");
  });

  it("reports a lost observation after known recovery and resumes paced reads", async () => {
    await show();
    vi.mocked(getHardwareState).mockRejectedValueOnce(
      new Error("Hardware storage is unavailable: disk is full."),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Hardware storage is unavailable: disk is full.",
    );
    expect(container.textContent).toContain("The GPU node is offline.");
    vi.mocked(getHardwareState).mockResolvedValue(snapshot([]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(container.textContent).toBe("");
  });

  it("reports unavailable local admission without hiding the held recovery", async () => {
    vi.mocked(getHardwareState).mockResolvedValue({
      ...snapshot(),
      readiness: {
        state: "unavailable",
        reason: "The Hardware writer lease is unavailable.",
      },
    });
    await show();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The Hardware writer lease is unavailable.",
    );
    expect(container.textContent).toContain("NVIDIA GPU");
  });

  it("retains clearly stale recovery when an unavailable snapshot has no state", async () => {
    await show();
    vi.mocked(getHardwareState).mockResolvedValue({
      ...snapshot([]),
      items: [],
      receipts: [],
      readiness: {
        state: "unavailable",
        reason: "The Hardware writer lease is unavailable.",
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The Hardware writer lease is unavailable.",
    );
    expect(container.textContent).toContain(
      "Last confirmed recovery; may be stale.",
    );
    expect(container.textContent).toContain("Offline; waiting");
    expect(container.textContent).toContain("NVIDIA GPU");
    expect(container.textContent).toContain("original-request");
    vi.mocked(getHardwareState).mockResolvedValue(snapshot([]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(container.textContent).toBe("");
  });

  it.each(["request failure", "empty unavailable snapshot"])(
    "shows initial Hardware unavailability without a known reservation: %s",
    async (failure) => {
      if (failure === "request failure")
        vi.mocked(getHardwareState).mockRejectedValueOnce(
          new Error("Hardware state could not be read."),
        );
      else
        vi.mocked(getHardwareState).mockResolvedValueOnce({
          ...snapshot([]),
          readiness: {
            state: "unavailable",
            reason: "Hardware state could not be read.",
          },
        });
      await show();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Hardware state could not be read.",
      );
      expect(container.textContent).not.toContain("Offline; waiting");
      expect(container.textContent).not.toContain("Last confirmed recovery");
    },
  );

  it("never retains another execution's stale recovery after an unavailable read", async () => {
    await show();
    vi.mocked(getHardwareState).mockRejectedValueOnce(
      new Error("Writer unavailable."),
    );
    await show({
      tabId: "owner-tab",
      executionId: "replacement-execution",
      active: true,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Writer unavailable.",
    );
    expect(container.textContent).not.toContain("NVIDIA GPU");
    expect(container.textContent).not.toContain("The GPU node is offline.");
  });

  it("bounds a stalled read at ten seconds without starting a concurrent request", async () => {
    await show();
    let finish!: (value: HardwareStateView) => void;
    vi.mocked(getHardwareState).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    const signal = vi.mocked(getHardwareState).mock.calls[1][0]!;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(signal.aborted).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "10-second deadline",
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(getHardwareState).toHaveBeenCalledTimes(2);
    await act(async () => finish(snapshot([])));
    expect(container.textContent).toContain("NVIDIA GPU");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(getHardwareState).toHaveBeenCalledTimes(3);
  });

  it("aborts an in-flight observation and clears scheduled reads when hidden", async () => {
    vi.mocked(getHardwareState).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    await show();
    const signal = vi.mocked(getHardwareState).mock.calls[0][0]!;
    await show({
      tabId: "owner-tab",
      executionId: "owner-execution",
      active: false,
    });
    expect(signal.aborted).toBe(true);
    expect(container.textContent).toBe("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(getHardwareState).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
