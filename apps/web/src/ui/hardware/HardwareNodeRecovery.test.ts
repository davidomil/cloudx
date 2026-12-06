// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  HardwareReservation,
  HardwareStateView,
  HardwareSummary,
} from "@cloudx/shared";
import { HardwareAccess } from "./HardwareAccess.js";
import { HardwareInventory } from "./HardwareInventory.js";
import { HardwareReservations } from "./HardwareReservations.js";
import { HardwareNodeRecovery } from "./HardwareNodeRecovery.js";
import { reservationStateLabel } from "./hardwareModel.js";
import { SshConnectionStatus } from "./HardwareControls.js";

const reservation: HardwareReservation = {
  reservationId: "original-reservation",
  generation: 7,
  revision: 4,
  hardwareId: "gpu",
  owner: {
    kind: "agent",
    tabId: "owner-tab",
    providerId: "codex",
    executionId: "original-execution",
    workerId: "image-worker",
    attemptId: "original-attempt",
  },
  state: "recovery_required",
  resourceKeys: ["gpu-node"],
  purpose: "Render the image",
  acquiredItemRevision: 1,
  acquiredNotesRevision: 1,
  acquiredAt: "2026-11-27T21:00:00Z",
  updatedAt: "2026-11-27T21:14:46Z",
  lastOwnerObservation: "active",
  activeOperationIds: [],
  accessState: "unknown",
  recovery: {
    phase: "waiting",
    originalRunId: "original-run",
    reason: "SSH connection failed before dispatch.",
    attempts: 2,
    lastContactAt: "2026-11-27T21:10:00Z",
    nextCheckAt: "2026-11-27T21:15:46Z",
    updatedAt: "2026-11-27T21:14:46Z",
  },
};
const summary: HardwareSummary = {
  item: {
    id: "gpu",
    revision: 1,
    notesRevision: 1,
    name: "NVIDIA GPU",
    description: "",
    notes: "Do not reboot.",
    enabled: true,
    physicalResourceId: "gpu-node",
    typeId: "hardware.ssh",
    configVersion: 1,
    config: { auth: { kind: "key", credentialRefId: "gpu-key" } },
    tagIds: [],
    statuses: [],
    hooks: {},
  },
  observations: [],
  reservation,
  blockers: [],
  availability: "held",
};
const state: HardwareStateView = {
  revision: 8,
  items: [summary],
  reservations: [reservation],
  checkHolds: [],
  tags: [],
  groups: [],
  types: [],
  statusDefinitions: [],
  history: [],
  receipts: [
    {
      runId: "original-run",
      requestId: "original-request",
      state: "unknown",
      startedAt: "2026-11-27T21:10:00Z",
      error: {
        code: "SSH_CONNECT_UNKNOWN",
        message: "Original connection result is uncertain.",
      },
    },
  ],
  currentOwner: { kind: "user", userId: "local" },
  readiness: { state: "ready" },
};
const render = (value = reservation, snapshot = state) =>
  renderToStaticMarkup(
    createElement(HardwareNodeRecovery, {
      reservation: value,
      state: snapshot,
    }),
  );

describe("Hardware node recovery", () => {
  it.each([
    ["waiting", "Offline; waiting"],
    ["checking", "Offline; waiting"],
    ["reconciling", "Online; reconciling"],
    ["continued", "Recovered; continued"],
    ["decision", "Needs your decision"],
  ] as const)("shows %s with its exact recovery status", (phase, label) => {
    const value = {
      ...reservation,
      recovery: { ...reservation.recovery!, phase },
    };
    expect(reservationStateLabel(value)).toBe(label);
    expect(render(value)).toContain(
      `role="status" aria-atomic="true">${label}`,
    );
  });

  it("shows the reserved node, exact owner, bounded check times and linked original receipt", () => {
    const html = render();
    expect(html).toContain("NVIDIA GPU");
    expect(html).toContain("SSH connection failed before dispatch.");
    expect(html).toContain('dateTime="2026-11-27T21:10:00Z"');
    expect(html).toContain('dateTime="2026-11-27T21:15:46Z"');
    expect(html).toContain("worker image-worker · attempt original-attempt");
    const anchor = html.match(/href="#([^"]+)"/)!;
    expect(anchor).not.toBeNull();
    expect(html).toContain(`id="${anchor[1]}"`);
    expect(html).toContain("original-request");
    expect(html).toContain("SSH_CONNECT_UNKNOWN");
    expect(html).toContain("Original connection result is uncertain.");
  });

  it("keeps missing evidence explicit and directs terminal recovery to the scoped human request", () => {
    const value = {
      ...reservation,
      recovery: {
        ...reservation.recovery!,
        phase: "decision" as const,
        lastContactAt: undefined,
        nextCheckAt: undefined,
      },
    };
    const html = render(value, { ...state, receipts: [] });
    expect(html).toContain("original-run");
    expect(html).toContain("No successful contact recorded");
    expect(html).toContain("No automatic check scheduled");
    expect(html).toContain("outcome is not inferred from node availability");
    expect(html).toContain("Open Requests in the top bar");
    expect(html).not.toContain("Force release");
  });

  it("shows the original failure outside collapsed receipts and links the exact blocked operation", () => {
    const value = {
      ...reservation,
      recovery: {
        ...reservation.recovery!,
        phase: "decision" as const,
        blockedRunId: "blocked-run",
        waitingRunIds: ["queued-run"],
      },
    };
    const html = render(value, {
      ...state,
      receipts: [
        ...state.receipts,
        {
          runId: "blocked-run",
          requestId: "blocked-request",
          state: "unknown",
          startedAt: "2026-11-27T21:12:00Z",
          error: {
            code: "UNPROVED_EFFECTS",
            message: "The experiment may have written its report.",
          },
        },
      ],
    });
    const facts = html.slice(0, html.indexOf("<details"));
    expect(facts).toContain("Original failure");
    expect(facts).toContain(
      "SSH_CONNECT_UNKNOWN: Original connection result is uncertain.",
    );
    expect(facts).toContain("Blocked operation");
    expect(facts).toContain("blocked-request");
    expect(facts).toContain("The experiment may have written its report.");
    const anchors = [...html.matchAll(/href="#([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(anchors).toHaveLength(2);
    for (const anchor of anchors) expect(html).toContain(`id="${anchor}"`);
    expect(html).toContain("Blocked operation receipt");
  });

  it("opens the selected receipt when its original or blocked operation link is activated", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const value = {
        ...reservation,
        recovery: { ...reservation.recovery!, blockedRunId: "blocked-run" },
      };
      const snapshot: HardwareStateView = {
        ...state,
        receipts: [
          ...state.receipts,
          {
            runId: "blocked-run",
            requestId: "blocked-request",
            state: "unknown",
            startedAt: "2026-11-27T21:12:00Z",
          },
        ],
      };
      await act(async () => {
        root.render(
          createElement(HardwareNodeRecovery, {
            reservation: value,
            state: snapshot,
          }),
        );
      });
      const [original, blocked] =
        container.querySelectorAll<HTMLDetailsElement>("details");
      const [originalLink, blockedLink] =
        container.querySelectorAll<HTMLAnchorElement>('a[href^="#"]');
      expect(original.open).toBe(false);
      expect(blocked.open).toBe(false);
      await act(async () => {
        originalLink.click();
      });
      expect(original.open).toBe(true);
      expect(blocked.open).toBe(false);
      await act(async () => {
        blockedLink.click();
      });
      expect(blocked.open).toBe(true);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("preserves ordinary reservation status when node recovery is absent", () => {
    const value = { ...reservation, recovery: undefined };
    expect(render(value)).toBe("");
    expect(reservationStateLabel(value)).toBe("recovery required");
  });

  it.each([
    "waiting",
    "checking",
    "reconciling",
    "continued",
    "decision",
  ] as const)(
    "keeps owner-scoped %s checks distinct from independent status checks",
    (phase) => {
      const value = {
        ...summary,
        reservation: {
          ...reservation,
          recovery: { ...reservation.recovery!, phase },
        },
      };
      const html = renderToStaticMarkup(
        createElement(SshConnectionStatus, { summary: value, detailed: true }),
      );
      expect(html).toContain("Owner-scoped recovery");
      expect(html).not.toContain("paused while group is held");
      expect(html).toContain(reservationStateLabel(value.reservation));
    },
  );

  it("projects recovery into Inventory, Reservations and Access without enabling held access", () => {
    const run = vi.fn(async () => undefined);
    const noop = () => {};
    const inventory = renderToStaticMarkup(
      createElement(HardwareInventory, {
        state,
        selectedId: "gpu",
        onSelect: noop,
        onEdit: noop,
        onAccess: noop,
        onStatuses: noop,
        busy: false,
        run,
      }),
    );
    const reservations = renderToStaticMarkup(
      createElement(HardwareReservations, {
        state,
        initialSelectedId: reservation.reservationId,
        busy: false,
        run,
      }),
    );
    const access = renderToStaticMarkup(
      createElement(HardwareAccess, {
        state,
        summary,
        busy: false,
        run,
        onBack: noop,
        onEdit: noop,
      }),
    );
    for (const html of [inventory, reservations, access]) {
      expect(html).toContain("Offline; waiting");
      expect(html).toContain("original-request");
    }
    expect(access).toMatch(
      /<button[^>]*disabled=""[^>]*>Open access<\/button>/,
    );
    expect(run).not.toHaveBeenCalled();
  });
});
