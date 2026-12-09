export function lockActor(): {
  placement(): Promise<import("../systemd-original-placement.mjs").SystemdOriginalPlacement>;
  source(name: "journal.mjs"): Promise<typeof import("../journal.mjs")>;
};
