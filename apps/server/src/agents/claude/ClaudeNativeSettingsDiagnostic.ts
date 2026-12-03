import fs from "node:fs/promises";
import path from "node:path";

export const claudeInspectionRequests = ["initialize", "get_settings", "get_hooks_listing"] as const;
export type ClaudeInspectionRequest = typeof claudeInspectionRequests[number];
export type ClaudeInspectionFailure = "timeout" | "spawn" | "execution" | "cancelled" | "process-exit" | "output-limit" | "framing" | "response-envelope"
  | "response-identity" | "duplicate-response" | "response-error" | "missing-response"
  | "initialize-schema" | "settings-schema" | "sources-schema" | "hooks-schema";

/** Only fixed vocabulary and bounded counters can cross the native privacy boundary. */
export class ClaudeNativeSettingsDiagnostic {
  exitCode: number | null = null;
  processCompleted = false;
  stdoutBytes: number | null = null;
  stderrBytes: number | null = null;
  lines = 0;
  readonly received: ClaudeInspectionRequest[] = [];

  async fail(failure: ClaudeInspectionFailure, directory?: string, request?: ClaudeInspectionRequest): Promise<never> {
    const diagnostic = {
      schemaVersion: 1, failure, ...(request ? { request } : {}),
      processCompleted: this.processCompleted, exitCode: this.exitCode,
      stdoutBytes: this.stdoutBytes, stderrBytes: this.stderrBytes, lines: this.lines,
      received: [...this.received], missing: claudeInspectionRequests.filter(id => !this.received.includes(id))
    };
    let capture: "disabled" | "written" | "first-failure-preserved" | "failed" = "disabled";
    if (directory) {
      try {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(directory, "claude-settings-inspection.json"), JSON.stringify(diagnostic, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        capture = "written";
      } catch (error) {
        capture = (error as NodeJS.ErrnoException).code === "EEXIST" ? "first-failure-preserved" : "failed";
      }
    }
    // Never retain the native error as a cause: it can contain credentials and paths.
    throw new Error(`Claude Code did not provide the supported native settings inspection contract. ${JSON.stringify({ ...diagnostic, capture })} No native output or configuration values were included in this diagnostic.`);
  }
}
