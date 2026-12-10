// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlannerAccountsView } from "@cloudx/shared";
import { VoicePlannerAccountChoice } from "./VoicePlannerAccountChoice.js";

const original: PlannerAccountsView = {
  revision: "a".repeat(64),
  provider: "codex",
  model: "gpt-5.6-luna",
  accounts: [
    {
      id: "account-a",
      provider: "codex",
      label: "Account A",
      sourceSummary: "Original managed source",
      policySummary: "Original reviewed policy",
    },
    {
      id: "account-b",
      provider: "codex",
      label: "Account B",
      sourceSummary: "Other source",
      policySummary: "Other policy",
    },
  ],
};
let root: Root | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function fixture(loadAccounts = vi.fn(async () => original)) {
  const onConfirm = vi.fn(),
    onCancel = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      createElement(VoicePlannerAccountChoice, {
        action: "record",
        loadAccounts,
        onConfirm,
        onCancel,
      }),
    ),
  );
  const button = (text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) =>
      item.textContent?.includes(text),
    )!;
  return { container, onConfirm, onCancel, loadAccounts, button };
}

describe("per-request planner account confirmation", () => {
  it("starts unselected, shows the source/policy, and confirms A without choosing a default or private purpose", async () => {
    const { container, button, onConfirm, loadAccounts } = await fixture();
    expect(button("Run this request").disabled).toBe(true);
    expect(container.textContent).toContain("gpt-5.6-luna");
    expect(container.textContent).toContain("Original managed source");
    expect(container.textContent).toContain("Original reviewed policy");
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => button("Account A").click());
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => button("Run this request").click());
    expect(loadAccounts).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      plannerAccountId: "account-a",
      plannerAccountRevision: original.revision,
    });
    expect(Object.isFrozen(onConfirm.mock.calls[0]![0])).toBe(true);
  });
  it.each(["model", "removed", "revision"])(
    "refuses a %s change before confirmation can start capture",
    async (change) => {
      const changed =
        change === "model"
          ? {
              ...original,
              model: "claude-sonnet-4",
              provider: "claude" as const,
              accounts: [],
            }
          : change === "removed"
            ? { ...original, accounts: [] }
            : { ...original, revision: "b".repeat(64) };
      const load = vi
        .fn()
        .mockResolvedValueOnce(original)
        .mockResolvedValueOnce(changed);
      const { container, button, onConfirm } = await fixture(load);
      await act(async () => button("Account A").click());
      await act(async () => button("Run this request").click());
      expect(onConfirm).not.toHaveBeenCalled();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "changed",
      );
      expect(button("Run this request").disabled).toBe(true);
    },
  );
  it("cancels without dispatching and ignores an outstanding confirmation after unmount", async () => {
    let finish!: (view: PlannerAccountsView) => void;
    const load = vi
      .fn()
      .mockResolvedValueOnce(original)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const { button, onConfirm, onCancel } = await fixture(load);
    await act(async () => button("Account A").click());
    await act(async () => button("Run this request").click());
    await act(async () => button("Cancel").click());
    expect(onCancel).toHaveBeenCalledOnce();
    await act(async () => root!.unmount());
    root = undefined;
    await act(async () => finish(original));
    expect(onConfirm).not.toHaveBeenCalled();
  });
  it("uses the latest request admission check after the awaited view read without retargeting the chosen account", async () => {
    let finish!: (view: PlannerAccountsView) => void;
    const loadAccounts = vi
      .fn()
      .mockResolvedValueOnce(original)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const { button, onConfirm, onCancel } = await fixture(loadAccounts);
    await act(async () => button("Account A").click());
    await act(async () => button("Run this request").click());
    const latestAdmission = vi.fn();
    await act(async () =>
      root!.render(
        createElement(VoicePlannerAccountChoice, {
          action: "record",
          loadAccounts,
          onConfirm: latestAdmission,
          onCancel,
        }),
      ),
    );
    await act(async () => finish(original));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(latestAdmission).toHaveBeenCalledExactlyOnceWith({
      plannerAccountId: "account-a",
      plannerAccountRevision: original.revision,
    });
  });
  it("shows view errors and never confirms an unavailable account", async () => {
    const { container, button, onConfirm } = await fixture(
      vi.fn().mockRejectedValue(new Error("Account view unavailable")),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Account view unavailable",
    );
    expect(button("Run this request").disabled).toBe(true);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
