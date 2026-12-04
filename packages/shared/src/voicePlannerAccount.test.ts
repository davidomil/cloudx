import { describe, expect, it } from "vitest";
import {
  parsePlannerAccountSelection,
  parsePlannerAccountsView,
} from "./voicePlannerAccount.js";

const selection = {
  plannerAccountId: "account-a",
  plannerAccountRevision: "a".repeat(64),
};
const view = {
  revision: selection.plannerAccountRevision,
  provider: "codex",
  model: "gpt-5.6-luna",
  accounts: [
    {
      id: "account-a",
      provider: "codex",
      label: "Account A",
      sourceSummary: "Managed account",
      policySummary: "Reviewed policy",
    },
  ],
};

describe("ordinary planner account transport", () => {
  it("retains only the explicit account and stale-view revision, without private purpose or runtime authority", () => {
    expect(
      parsePlannerAccountSelection({
        ...selection,
        contextAccountId: "private",
        domain: "untrusted",
        allowed: true,
      }),
    ).toEqual(selection);
  });
  it.each([
    undefined,
    {},
    { ...selection, plannerAccountId: "" },
    { ...selection, plannerAccountRevision: "" },
    { ...selection, plannerAccountRevision: "A".repeat(64) },
    { ...selection, plannerAccountRevision: true },
  ])("refuses missing or malformed request choice %j", (value) => {
    expect(() => parsePlannerAccountSelection(value)).toThrow(
      "Choose and confirm",
    );
  });
  it("parses a bounded provider-compatible view without selecting the first account", () => {
    expect(parsePlannerAccountsView(view)).toEqual(view);
    expect(
      parsePlannerAccountsView({ ...view, accounts: [] }).accounts,
    ).toEqual([]);
  });
  it.each([
    { ...view, accounts: [...view.accounts, ...view.accounts] },
    { ...view, accounts: [{ ...view.accounts[0], provider: "claude" }] },
    { ...view, revision: "" },
    { ...view, model: "bad model" },
    { ...view, accounts: [{ ...view.accounts[0], sourceSummary: "" }] },
  ])("refuses an invalid account view %j", (value) => {
    expect(() => parsePlannerAccountsView(value)).toThrow(
      "Invalid planner accounts view",
    );
  });
});
