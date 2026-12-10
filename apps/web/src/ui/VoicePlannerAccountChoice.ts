import { createElement as h, useEffect, useRef, useState } from "react";
import {
  agentProviderLabel,
  type PlannerAccountSelection,
  type PlannerAccountsView,
} from "@cloudx/shared";
import { getVoicePlannerAccounts } from "../api.js";
import { useCooperationDialogFocus } from "./cooperation/cooperationFocus.js";

export function VoicePlannerAccountChoice({
  action,
  onConfirm,
  onCancel,
  loadAccounts = getVoicePlannerAccounts,
}: {
  action: "send" | "record";
  onConfirm: (selection: PlannerAccountSelection) => void;
  onCancel: () => void;
  loadAccounts?: () => Promise<PlannerAccountsView>;
}) {
  const [view, setView] = useState<PlannerAccountsView>();
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const active = useRef(true),
    confirming = useRef(false),
    dialog = useRef<HTMLDivElement>(null);
  const confirmCurrentRequest = useRef(onConfirm);
  confirmCurrentRequest.current = onConfirm;
  const cancel = () => {
    active.current = false;
    onCancel();
  };
  useCooperationDialogFocus(dialog, cancel);
  useEffect(() => {
    active.current = true;
    loadAccounts()
      .then((result) => {
        if (active.current) setView(result);
      })
      .catch((cause) => {
        if (active.current) setError(message(cause));
      });
    return () => {
      active.current = false;
    };
  }, [loadAccounts]);

  async function confirm() {
    if (!view || !accountId || confirming.current || !active.current) return;
    confirming.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const current = await loadAccounts();
      if (!active.current) return;
      if (
        current.revision !== view.revision ||
        current.provider !== view.provider ||
        current.model !== view.model ||
        !current.accounts.some(
          (account) =>
            account.id === accountId && account.provider === view.provider,
        )
      ) {
        setView(current);
        setAccountId("");
        throw new Error(
          "Planner accounts or model changed. Choose and confirm again.",
        );
      }
      const selection = Object.freeze({
        plannerAccountId: accountId,
        plannerAccountRevision: view.revision,
      });
      active.current = false;
      confirmCurrentRequest.current(selection);
    } catch (cause) {
      if (active.current) setError(message(cause));
    } finally {
      confirming.current = false;
      if (active.current) setBusy(false);
    }
  }

  const selectedAccount = view?.accounts.find(
    (account) => account.id === accountId,
  );
  return h(
    "div",
    { className: "dialog-backdrop" },
    h(
      "div",
      {
        ref: dialog,
        className: "dialog claude-launch-dialog",
        role: "dialog",
        "aria-modal": true,
        "aria-label": "Choose planner account",
        "aria-busy": busy,
      },
      h("h2", null, "Planner account"),
      h(
        "p",
        null,
        action === "record"
          ? "Choose and confirm before microphone capture."
          : "Choose and confirm for this request.",
      ),
      view
        ? h("p", null, `${agentProviderLabel(view.provider)} · ${view.model}`)
        : h("p", null, "Loading configured accounts…"),
      view?.accounts.length === 0
        ? h("p", null, "No compatible configured accounts.")
        : null,
      h(
        "div",
        { role: "group", "aria-label": "Configured planner accounts" },
        view?.accounts.map((account) =>
          h(
            "button",
            {
              key: account.id,
              type: "button",
              disabled: busy,
              "aria-pressed": accountId === account.id,
              onClick: () => setAccountId(account.id),
            },
            h(
              "span",
              null,
              `${agentProviderLabel(account.provider)} · ${account.label}`,
            ),
            h("br"),
            h(
              "small",
              { className: "agent-switch-hint" },
              account.sourceSummary,
            ),
            h("br"),
            h(
              "small",
              { className: "agent-switch-hint" },
              account.policySummary,
            ),
          ),
        ),
      ),
      h(
        "p",
        { className: "agent-switch-hint" },
        "This choice applies to one request. Private conversation context has separate permission.",
      ),
      error ? h("p", { role: "alert", className: "agent-error" }, error) : null,
      h(
        "div",
        { className: "dialog-actions" },
        h("button", { type: "button", onClick: cancel }, "Cancel"),
        h(
          "button",
          {
            type: "button",
            className: "primary-button",
            disabled: !selectedAccount || busy,
            onClick: () => void confirm(),
          },
          selectedAccount
            ? `Run this request with ${selectedAccount.label}`
            : "Run this request",
        ),
      ),
    ),
  );
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
