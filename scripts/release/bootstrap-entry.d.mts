export function runBootstrapHelper(parent?: NodeJS.Process): Promise<{
  custody: import("./installation-lock.mjs").OriginalInstallationLock;
  journal: import("./journal.mjs").ReleaseJournal;
  reference: import("./installation-lock.mjs").BootstrapReference;
}>;
