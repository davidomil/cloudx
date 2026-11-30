import type { HumanRequest, HumanRequestAnswerInput, HumanRequestRecoveryInput } from "@cloudx/shared";
import { fetchJson } from "./api.js";

export async function getHumanRequests(signal?: AbortSignal): Promise<HumanRequest[]> {
  const body = await fetchJson<{ requests: HumanRequest[] }>("/api/requests", { cache: "no-store", signal });
  if (!Array.isArray(body.requests)) throw new Error("Invalid human request response.");
  return body.requests;
}

export async function answerHumanRequest(id: string, answer: HumanRequestAnswerInput): Promise<HumanRequest> {
  return (await fetchJson<{ request: HumanRequest }>(`/api/requests/${encodeURIComponent(id)}/answer`, {
    method: "POST", body: JSON.stringify(answer),
  })).request;
}

export async function getHumanRequestArtifact(id: string, signal?: AbortSignal): Promise<string> {
  return (await fetchJson<{ content: string }>(`/api/requests/${encodeURIComponent(id)}/artifact`, { cache: "no-store", signal })).content;
}

export async function retryHumanRequestContinuation(id: string, scope: Pick<HumanRequestAnswerInput, "revision" | "scopeKey">): Promise<HumanRequest> {
  return (await fetchJson<{ request: HumanRequest }>(`/api/requests/${encodeURIComponent(id)}/continue`, {
    method: "POST", body: JSON.stringify(scope),
  })).request;
}

export async function recoverHumanRequestSecurePrompt(id: string, scope: HumanRequestRecoveryInput): Promise<HumanRequest> {
  return (await fetchJson<{ request: HumanRequest }>(`/api/requests/${encodeURIComponent(id)}/recover`, {
    method: "POST", body: JSON.stringify(scope),
  })).request;
}
