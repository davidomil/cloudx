import type { ForgeRepository, ForgeCiAdmissionRun } from "./forge.js";

export interface ForgeCiAdmissionLease {
  repository: ForgeRepository;
  changeNumber: number;
  headSha: string;
  targetHeadSha: string;
  headBranch: string;
  baseBranch: string;
}

export interface ForgeCiAdmissionSnapshot extends ForgeCiAdmissionLease {
  state: "open" | "closed";
  merged: boolean;
  reviewsDigest: string;
}

export interface ForgeCiAdmissionRecovery {
  id: string;
  requestedAt: string;
  quiescentAt: string;
  lease: ForgeCiAdmissionLease;
  bindingsDigest: string;
  reviewsDigest: string;
  baselineRunIds: string[];
  phase: "closing" | "closed" | "reopening" | "waiting" | "observed" | "superseded" | "blocked";
  close: { outcome: "requesting" | "confirmed" | "unknown" | "rejected"; completedAt?: string };
  reopen?: { outcome: "requesting" | "confirmed" | "unknown" | "rejected"; completedAt?: string };
  runs: ForgeCiAdmissionRun[];
  supersededBy?: { headSha: string; targetHeadSha: string; observedAt: string };
  reason?: string;
}

export function isSettledCiAdmissionRecovery(recovery: ForgeCiAdmissionRecovery): boolean {
  return recovery.phase === "observed" || recovery.phase === "superseded";
}
