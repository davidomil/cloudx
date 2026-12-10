import type { ManagedCandidateProfile } from "./managed-candidate-profile.mjs";
import type { CandidateExecutionProfile } from "./validation.mjs";

export function observeManagedCandidateStorage(root: string, template: ManagedCandidateProfile): Promise<CandidateExecutionProfile>;
