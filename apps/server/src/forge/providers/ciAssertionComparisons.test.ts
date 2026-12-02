import { beforeAll, describe, expect, it } from "vitest";
import type { ForgeCiDiagnostic } from "@cloudx/shared";
import { classifyCiLog, classifyDiagnostic, readCiLog } from "./ciEvidence.js";
import { fixtureSetupTimeout, timestampCiLog } from "./vitestAssertion.fixture.js";
import { vitestComparisonKinds, vitestComparisonReports, type VitestComparisonKind } from "./vitestComparisonReports.fixture.js";

const source = "a".repeat(40);
const target = "b".repeat(40);
const checkout = `Syncing repository: owner/repo\n[command]/usr/bin/git log -1 --format=%H\n${source}\n`;
const noise = "successful build output\n".repeat(2_000);
const withoutAnsi = (value: string) => value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
const controls = [
  { classification: "credentials", message: "##[error]Authentication failed: couldn't authenticate" },
  { classification: "policy", message: "##[error]Approval required: can't run this workflow" },
  { classification: "infrastructure", message: "##[error]Failed to prepare runner: couldn't allocate environment" },
] as const;
let reports: Record<VitestComparisonKind, string>;

beforeAll(async () => { reports = await vitestComparisonReports(); }, (vitestComparisonKinds.length * 8 + 5) * 1_000);

async function diagnose(log: string, chunkSize: number) {
  const bytes = new TextEncoder().encode(log);
  let offset = 0;
  const evidence = await readCiLog(new Response(new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  })), [], "owner/repo");
  const diagnostic: ForgeCiDiagnostic = {
    repository: { provider: "github", apiUrl: "https://api.github.com", projectPath: "owner/repo" },
    changeNumber: 7, sourceHeadSha: source, targetHeadSha: target, testedSha: source, failureKey: "", state: "blocked",
    jobs: [{ runId: "100", runAttempt: 2, jobId: "501", name: "Isolated verifier (coverage-4)", conclusion: "failure",
      url: "https://github.com/owner/repo/actions/runs/100/job/501", testedSha: evidence.checkout.shas[0],
      log: evidence.log, classification: evidence.classification }],
  };
  classifyDiagnostic(diagnostic);
  expect(classifyCiLog(log)).toBe(evidence.classification);
  expect(evidence.checkout).toEqual({ shas: [source], invalid: false });
  return { evidence, diagnostic };
}

describe("real Vitest comparison reports", () => {
  it("generates complete ANSI reports with only the selected assertion failure", () => {
    for (const kind of vitestComparisonKinds) {
      const plain = withoutAnsi(reports[kind]);
      expect(reports[kind]).toContain("\x1b[");
      expect(plain).toMatch(/RUN\s+v4\.1\.11/);
      expect(plain).toContain(`comparisons.test.mjs > ${kind} comparison`);
      expect(plain).toMatch(/Test Files\s+1 failed/);
      expect(plain).toMatch(/Tests\s+1 failed \| 3 skipped/);
      expect(plain).toContain("❯ comparisons.test.mjs:");
    }
    expect(reports.scalar).not.toContain(fixtureSetupTimeout);
    expect(withoutAnsi(reports.scalar)).toContain("can't connect");
    for (const kind of ["Map", "Set", "Error"] as const)
      expect(reports[kind]).toContain(fixtureSetupTimeout);
    expect(withoutAnsi(reports.scalarRUN)).toContain("  RUN v4.1.11 /fixture");
    expect(withoutAnsi(reports.scalarLeadingRUN)).toContain("    RUN v4.1.11 /fixture");
    expect(withoutAnsi(reports.scalarTests)).toContain("  Tests 1 failed");
    for (const [kind, label] of [["scalarExpectedLabel", "Expected"], ["scalarReceivedLabel", "Received"], ["scalarStatusLabel", "Status"],
      ["scalarQuotedExpectedLabel", "Expected"], ["scalarQuotedReceivedLabel", "Received"]] as const) {
      const plain = withoutAnsi(reports[kind]);
      expect(plain).toContain(`- ${label}: old`);
      expect(plain).toContain(`+ ${label}: ${kind.startsWith("scalarQuoted") ? "'" : ""}ready`);
      expect(plain).toContain("  RUN v4.1.11 /fixture");
      expect(plain).toContain(fixtureSetupTimeout);
    }
    expect(withoutAnsi(reports.toMatchSlashClass)).toContain("/[/]/");
    for (const kind of ["toContain", "notToContain", "toMatch", "toMatchSlashClass", "toHaveLength", "toHaveProperty"] as const)
      expect(withoutAnsi(reports[kind])).toMatch(/→ expected .*runner offline/);
  });

  it.each(vitestComparisonKinds)("keeps a complete %s comparison actionable through the streaming diagnostic path", async kind => {
    for (const chunkSize of [1, 7, 1024]) {
      const log = checkout + timestampCiLog(reports[kind]);
      const { evidence, diagnostic } = await diagnose(log, chunkSize);
      expect(evidence.classification).toBe("code");
      expect(diagnostic.state).toBe("actionable");
      expect(evidence.log).toBe(withoutAnsi(log));
    }
  });

  it.each(vitestComparisonKinds.flatMap(kind => controls.map(control => ({ kind, ...control }))))(
    "keeps an independent $classification blocker after the complete $kind CLI report", async ({ kind, classification, message }) => {
    for (const chunkSize of [1, 7, 1024]) {
      const log = checkout + timestampCiLog(reports[kind] + "\n" + message + "\n");
      const { evidence, diagnostic } = await diagnose(log, chunkSize);
      expect(evidence.classification, message).toBe(classification);
      expect(diagnostic.state).toBe("blocked");
      expect(evidence.log).toContain(message);
    }
  });

  it.each(vitestComparisonKinds)("retains %s evidence and independent controls when the original log excerpt is truncated", async kind => {
    for (const control of [undefined, ...controls]) {
      const log = checkout + noise + timestampCiLog(reports[kind] + "\n" + (control?.message ?? "") + "\n") + noise;
      const { evidence, diagnostic } = await diagnose(log, 7);
      expect(evidence.classification).toBe(control?.classification ?? "code");
      expect(diagnostic.state).toBe(control ? "blocked" : "actionable");
      expect(evidence.log).toContain("full stream scanned");
      expect(evidence.log).toContain("AssertionError");
      expect(evidence.log.length).toBeLessThanOrEqual(32_000);
      if (control) expect(evidence.log).toContain(control.message);
    }
  });
});
