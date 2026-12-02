import path from "node:path";
import { defineConfig } from "@playwright/test";

const evidence = process.env.CLOUDX_TERMINAL_DEADLINE_EVIDENCE;
if (!evidence)
  throw new Error("The terminal deadline probe needs an evidence directory.");

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: "terminal-recovery-deadline.spec.ts",
  outputDir: path.join(evidence, "browser-output"),
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: [["json", { outputFile: path.join(evidence, "results.json") }]],
  use: { trace: "off" },
});
