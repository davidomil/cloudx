import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import type { AgentCliRunner } from "../agentCli.js";
import type { ClaudeLaunchMode } from "@cloudx/shared";

const run = promisify(execFile);

// Settings sources must match the flags used for the actual native launch.
export async function claudeLoadedSettingsFiles(
  providerHome: string,
  cwd?: string,
  mode: ClaudeLaunchMode = "native-project",
  runCli?: AgentCliRunner,
): Promise<string[]> {
  const files = [path.join(providerHome, "settings.json")];
  if (cwd && mode === "native-project") {
    const directories: string[] = [];
    for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
      directories.unshift(current);
      if (path.dirname(current) === current) break;
    }
    for (const directory of directories) {
      files.push(
        path.join(directory, ".claude", "settings.json"),
        path.join(directory, ".claude", "settings.local.json"),
      );
      const canonicalLocal = await worktreeLocalSettings(directory, runCli);
      if (canonicalLocal) files.push(canonicalLocal);
    }
  }
  return [...new Set(files)];
}

export async function worktreeLocalSettings(
  directory: string,
  runCli?: AgentCliRunner,
): Promise<string | undefined> {
  const gitEntry = path.join(directory, ".git");
  try {
    if (!(await fs.stat(gitEntry)).isFile()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(
      `Cannot verify Claude claudeMdExcludes sources through ${gitEntry}. Make the project metadata readable before launching.`,
    );
  }
  try {
    const args = ["-C", directory, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"];
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_OPTIONAL_LOCKS: "0",
    };
    let stdout: string;
    if (runCli) {
      const result = await runCli("git", args, { timeoutMs: 5_000, maxOutputBytes: 64 * 1024, env });
      if (result.code !== 0) throw new Error("Git did not verify the linked project metadata.");
      stdout = result.stdout;
    } else {
      stdout = (await run("git", args, { timeout: 5_000, maxBuffer: 64 * 1024, encoding: "utf8", windowsHide: true, env })).stdout;
    }
    const [gitDir, commonDir] = stdout.trimEnd().split("\n");
    if (
      !gitDir ||
      !commonDir ||
      path.dirname(gitDir) !== path.join(commonDir, "worktrees")
    )
      return;
    const main =
      path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    return path.join(main, ".claude", "settings.local.json");
  } catch (error) {
    if (runCli || error instanceof PluginSessionOwnershipError) throw error;
    throw new Error(
      `Cannot verify Claude claudeMdExcludes sources through ${gitEntry}. Repair the linked project metadata before launching; CloudX has not changed it.`,
    );
  }
}
