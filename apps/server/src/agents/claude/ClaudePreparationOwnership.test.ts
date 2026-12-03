import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PluginSessionOwnershipError } from "@cloudx/plugin-api";
import { afterEach, expect, it, vi } from "vitest";

import type { AgentCliRunner } from "../agentCli.js";
import { assertClaudeConversationNavigationCompatibility } from "./ClaudeConversationPolicies.js";
import { materializeClaudeHomeOverlay } from "./ClaudeHomeOverlay.js";
import { assertClaudeHookCompatibility } from "./ClaudeHookPolicy.js";
import { assertClaudeInstructionSourceCompatibility } from "./ClaudeInstructionPolicy.js";
import { assertClaudeCatalogOwnership, assertClaudeManagedCompatibility } from "./ClaudeManagedPolicy.js";
import { claudeSkillPolicy } from "./claudeSkillPolicy.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-policy-owner-"));
  roots.push(root);
  const providerHome = path.join(root, "personal");
  const accountHome = path.join(root, "account");
  const cwd = path.join(root, "linked-project");
  await Promise.all([providerHome, accountHome, cwd].map(directory => fs.mkdir(directory)));
  await fs.writeFile(path.join(providerHome, "CLAUDE.md"), "Personal instructions.\n");
  await fs.writeFile(path.join(cwd, ".git"), "gitdir: owned-test-metadata\n");
  return { root, providerHome, accountHome, cwd, dataDir: path.join(root, "data"), tabId: "owned-tab", executionId: "11111111-1111-4111-8111-111111111111" };
}

const policyChecks: Array<[string, (input: Awaited<ReturnType<typeof fixture>>, runCli: AgentCliRunner) => Promise<unknown>]> = [
  ["instruction sources", (f, runCli) => assertClaudeInstructionSourceCompatibility(f.providerHome, f.cwd, [], runCli)],
  ["receipt hooks", (f, runCli) => assertClaudeHookCompatibility(f.providerHome, f.cwd, [], "native-project", runCli)],
  ["catalog ownership", (f, runCli) => assertClaudeCatalogOwnership(f.providerHome, [], [], { cwd: f.cwd, mode: "native-project", runCli })],
  ["conversation navigation", (f, runCli) => assertClaudeConversationNavigationCompatibility({ ...f, mode: "native-project", runCli }, [])],
  ["managed sources", (f, runCli) => assertClaudeManagedCompatibility({ ...f, nativeVersion: "2.1.316", skillNames: [], runCli }, [])],
  ["project skills", (f, runCli) => claudeSkillPolicy({ ...f, allowedSkills: [], cloudxSkillNames: [], runCli })],
];

it.each(policyChecks)("keeps uncertain %s preparation protected", async (_name, check) => {
  const f = await fixture();
  const failure = new PluginSessionOwnershipError("Policy preparation supervisor has no matching completion.");
  const run = vi.fn(async () => { throw failure; });
  await expect(check(f, run)).rejects.toBe(failure);
  expect(run).toHaveBeenCalledOnce();
});

it.each(["native-project", "cloudx-managed"] as const)("routes every %s overlay Git probe through its preparation owner", async launchMode => {
  const f = await fixture();
  const common = path.join(f.root, "main-project", ".git");
  const run = vi.fn<AgentCliRunner>(async (command, args) => {
    expect(command).toBe("git");
    const stdout = args.includes("--git-dir") ? `${path.join(common, "worktrees", "linked-project")}\n${common}\n`
      : args.includes("--show-toplevel") ? `${f.cwd}\n` : args.includes("--git-common-dir") ? `${common}\n` : "";
    return { code: 0, stdout, stderr: "" };
  });
  await materializeClaudeHomeOverlay({
    ...f, launchMode, nativeVersion: "2.1.316", runCli: run, conversationPolicy: { accountId: "selected-account" },
  });
  expect(run).toHaveBeenCalledTimes(launchMode === "native-project" ? 8 : 2);
});
