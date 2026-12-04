// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  AGENT_ACCOUNT_HOOKS,
  type ConversationContextPermissionView,
} from "@cloudx/shared";
import { fetchJson } from "../api.js";
import { AgentAccountsPanel } from "./AgentAccountsPanel.js";
import type { UiContributionRenderContext } from "./uiContributions.js";

vi.mock("../api.js", () => ({ fetchJson: vi.fn() }));
(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.resetAllMocks();
});
const view: ConversationContextPermissionView = {
  accountId: "explicit-account",
  providerId: "codex",
  accountLabel: "Selected account",
  purpose: "conversation-context",
  decision: "unset",
  viewRevision: "owner-view",
  summary: ["Read recent conversation metadata from the selected source."],
};
async function mount(permission = view) {
  vi.mocked(fetchJson).mockResolvedValue(permission);
  const callHook = vi.fn(async () => ({
    state: {
      providers: [],
      accounts: [
        {
          id: "explicit-account",
          providerId: "codex",
          label: "Selected account",
          kind: "subscription",
          isDefault: true,
          createdAt: "synthetic",
        },
      ],
    },
  })) as NonNullable<UiContributionRenderContext["callHook"]>;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(createElement(AgentAccountsPanel, { callHook })),
  );
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === text,
    )!;
  const click = async (text: string) => {
    await act(async () => button(text).click());
  };
  return { container, button, click, callHook };
}

it("B1 confirms only the selected account purpose through its dedicated route", async () => {
  const f = await mount();
  expect(fetchJson).not.toHaveBeenCalled();
  await f.click("Conversation context");
  expect(fetchJson).toHaveBeenLastCalledWith(
    "/api/agent-accounts/explicit-account/conversation-context",
    { cache: "no-store" },
  );
  expect(f.container.textContent).toContain(view.summary[0]);
  expect(f.container.querySelectorAll("input")).toHaveLength(1);
  vi.mocked(fetchJson).mockResolvedValue({
    ...view,
    decision: "allow",
    viewRevision: "new-view",
  });
  await f.click("Allow conversation context");
  expect(fetchJson).toHaveBeenLastCalledWith(
    "/api/agent-accounts/explicit-account/conversation-context",
    {
      method: "PUT",
      body: JSON.stringify({
        accountId: view.accountId,
        purpose: view.purpose,
        decision: "allow",
        expectedView: view.viewRevision,
      }),
    },
  );
  expect(f.callHook).toHaveBeenCalledExactlyOnceWith(
    AGENT_ACCOUNT_HOOKS.read,
    {},
  );
  expect(f.container.textContent).toContain("Allowed");
});

it("B1 permits revocation while missing original authority prevents allowing the purpose", async () => {
  const f = await mount({
    ...view,
    decision: "allow",
    blockedReason: "Original policy authority is unavailable.",
  });
  await f.click("Conversation context");
  expect(f.container.textContent).toContain(
    "Original policy authority is unavailable.",
  );
  expect(f.button("Allow conversation context").disabled).toBe(true);
  vi.mocked(fetchJson).mockResolvedValue({ ...view, decision: "revoke" });
  await f.click("Revoke conversation context");
  const [, init] = vi.mocked(fetchJson).mock.calls.at(-1)!;
  expect(JSON.parse(String(init?.body))).toEqual({
    accountId: view.accountId,
    purpose: view.purpose,
    decision: "revoke",
    expectedView: view.viewRevision,
  });
  expect(f.callHook).toHaveBeenCalledTimes(1);
});

it("B1 shows a stale-view refusal and does not retry or choose another account", async () => {
  const f = await mount();
  await f.click("Conversation context");
  vi.mocked(fetchJson).mockRejectedValueOnce(
    new Error("Account purpose changed. Reload before confirming."),
  );
  await f.click("Allow conversation context");
  expect(f.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Reload before confirming",
  );
  expect(fetchJson).toHaveBeenCalledTimes(2);
});
