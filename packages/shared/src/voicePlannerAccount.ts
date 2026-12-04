import {
  AGENT_ACCOUNT_ID_PATTERN,
  isAgentProviderId,
  MODEL_ID_PATTERN,
  type AgentProviderId,
} from "./agents.js";

/** A request choice, never a credential or private-context grant. */
export interface PlannerAccountSelection {
  plannerAccountId: string;
  plannerAccountRevision: string;
}

export interface PlannerAccountsView {
  revision: string;
  provider: AgentProviderId;
  model: string;
  accounts: Array<{
    id: string;
    provider: AgentProviderId;
    label: string;
    sourceSummary: string;
    policySummary: string;
  }>;
}

export function parsePlannerAccountSelection(
  value: unknown,
): PlannerAccountSelection {
  if (
    !record(value) ||
    typeof value.plannerAccountId !== "string" ||
    !AGENT_ACCOUNT_ID_PATTERN.test(value.plannerAccountId) ||
    typeof value.plannerAccountRevision !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.plannerAccountRevision)
  )
    throw new Error(
      "Choose and confirm a current planner account for this request.",
    );
  return {
    plannerAccountId: value.plannerAccountId,
    plannerAccountRevision: value.plannerAccountRevision,
  };
}

export function parsePlannerAccountsView(value: unknown): PlannerAccountsView {
  if (
    !record(value) ||
    typeof value.revision !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.revision) ||
    !isAgentProviderId(value.provider) ||
    typeof value.model !== "string" ||
    !MODEL_ID_PATTERN.test(value.model) ||
    !Array.isArray(value.accounts) ||
    value.accounts.length > 64
  )
    throw new Error("Invalid planner accounts view.");
  const ids = new Set<string>();
  const accounts = value.accounts.map((account) => {
    if (
      !record(account) ||
      typeof account.id !== "string" ||
      !AGENT_ACCOUNT_ID_PATTERN.test(account.id) ||
      ids.has(account.id) ||
      account.provider !== value.provider ||
      !shortText(account.label, 80) ||
      !shortText(account.sourceSummary, 512) ||
      !shortText(account.policySummary, 512)
    )
      throw new Error("Invalid planner accounts view.");
    ids.add(account.id);
    return {
      id: account.id,
      provider: account.provider as AgentProviderId,
      label: account.label as string,
      sourceSummary: account.sourceSummary as string,
      policySummary: account.policySummary as string,
    };
  });
  return {
    revision: value.revision,
    provider: value.provider,
    model: value.model,
    accounts,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function shortText(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= limit
  );
}
