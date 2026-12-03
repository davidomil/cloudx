import type { ForgeBatchIssueResult } from "./forgeWorkers.js";

export interface ForgeBatchRecoveryHistory {
  headSha: string;
  baseSha: string;
  commits: Array<{ sha: string; parents: string[]; paths: string[] }>;
}
export interface ForgeBatchRecoveryPreview {
  token: string;
  attemptId: string;
  headSha: string;
  baseSha: string;
  selectedHeadSha?: string;
  selectedNumbers: number[];
  deferredNumbers: number[];
  selectedPaths: string[];
  deferredPaths: string[];
  commits: ForgeBatchRecoveryHistory["commits"];
  results: ForgeBatchIssueResult[];
  retainedPaths: string[];
  retainedEvidencePaths: string[];
  blockers: string[];
}
