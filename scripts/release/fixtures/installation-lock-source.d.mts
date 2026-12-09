export function lockActor(): {
  source(name: "journal.mjs"): Promise<typeof import("../journal.mjs")>;
};
