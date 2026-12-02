import { JsonStateFile } from "../jsonStateFile.js";
import { writeEvidenceReceipt } from "../forge/ForgeEvidenceFiles.js";
import { isReviewConversationBinding, type ReviewConversationBinding } from "../forge/ForgeReviewConversation.js";
import { codexHistoryMaintenanceLimitation } from "./CodexStorageService.js";

// This is a capability decision, not a native version cache. No selected binary
// has a verified atomic retirement operation. Change this identity when the
// verified operation set changes, before reusing any retained decision.
const capabilityId = "no-verified-atomic-retirement-v1";

interface RetirementReceipt {
  binding: ReviewConversationBinding;
  result: NativeHistoryRetirement;
  capabilityId?: string;
}

export interface NativeHistoryRetirement {
  state: "retained" | "removing" | "removed";
  threadId: string;
  selectedVersion: string | null;
  reason: string;
  beforeAllocatedBytes?: number;
  afterAllocatedBytes?: number;
  reclaimedBytes?: number;
}

/** Only the terminal Forge lifecycle calls this owner. No interactive-tab deletion API exists. */
export class CodexHistoryMaintenance {
  constructor(private readonly dataDir: string) {}

  async retire(workerId: string, binding: ReviewConversationBinding, _assertDisposable: () => Promise<void>, _admit: <T>(task: () => Promise<T>) => Promise<T>): Promise<NativeHistoryRetirement> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/u.test(workerId) || !isReviewConversationBinding(binding) || binding.creating || !binding.threadId)
      throw new Error("Native history retirement requires a verified Forge conversation binding.");
    const threadId = binding.threadId;
    const file = new JsonStateFile(this.dataDir, `codex-history-retirement/${workerId}-${threadId}.json`, "Native history retirement", 0o600);
    const saved = await file.read<RetirementReceipt>();
    if (saved && (JSON.stringify(saved.binding) !== JSON.stringify(binding) || saved.result.threadId !== threadId || !["retained", "removing", "removed"].includes(saved.result.state)))
      throw new Error("Native history retirement ownership changed; history was preserved.");
    if (saved?.result.state === "removed") return saved.result;
    // A lost acknowledgement cannot become a fresh disposal decision after an upgrade or restart.
    if (saved?.result.state === "removing") return saved.result;
    if (saved?.capabilityId === capabilityId) return saved.result;

    // Unsupported retention needs neither native process discovery nor deletion
    // admission/profile scans. The exact binding above includes source and SQLite
    // directory identities; a changed owner must never inherit this receipt.
    // Any future mutation must run inside _admit and repeat _assertDisposable.
    const result: NativeHistoryRetirement = {
      state: "retained", threadId, selectedVersion: null,
      reason: binding.sqliteHomeVerified ? codexHistoryMaintenanceLimitation(null)
        : "The historical native SQLite home has no verified effective-configuration receipt. Its conversation and databases were preserved.",
    };
    await writeEvidenceReceipt(file, { binding, result, capabilityId });
    return result;
  }
}
