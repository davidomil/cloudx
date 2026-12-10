import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { LifecyclePlannerExecutions, PlannerPreparation } from "../agents/LifecyclePlannerExecutions.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";
import { OriginalApplicationDependencyClient } from "../../../../scripts/release/application-dependency-channel.mjs";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-planner-composition-"));
  roots.push(root);
  const data = path.join(root, "not-created");
  const binding = { generation: "2", manifestDigest: "a".repeat(64) };
  const runtime = new LifecycleRuntime({ ...binding, readSelection: () => ({ lifecycle: binding, web: binding }), settle: async () => {} });
  return { runtime, data, accounts: new AgentAccountStore(data, { HOME: root }, { credentialWriterRuntime: runtime }) };
}

it("refuses missing original planner client before creating account state", async () => {
  const context = await fixture();
  expect(() => context.runtime.ownPlannerExecutions(context.accounts)).toThrow(/original receiving dependency client/);
  await expect(fs.stat(context.data)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses prototype copies of client, planner owner and preparation before filesystem effects", async () => {
  const context = await fixture();
  expect(() => new LifecyclePlannerExecutions(context.accounts, context.runtime, Object.create(OriginalApplicationDependencyClient.prototype))).toThrow();
  expect(() => context.accounts.bindPlannerExecutions(Object.create(LifecyclePlannerExecutions.prototype))).toThrow();
  expect(() => PlannerPreparation.assertOriginal(Object.create(PlannerPreparation.prototype))).toThrow();
  await expect(fs.stat(context.data)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not compose a new planner owner after fencing begins", async () => {
  const context = await fixture();
  await expect(context.runtime.fence()).rejects.toThrow(/settlement authority is unavailable/);
  expect(() => context.runtime.ownPlannerExecutions(context.accounts)).toThrow(/fenced or draining/);
  await expect(fs.stat(context.data)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses direct JavaScript preparation construction without the original private mint token", () => {
  expect(() => Reflect.construct(PlannerPreparation, [{}, {}, {}])).toThrow(/original.*preparation/);
  expect(() => Reflect.construct(PlannerPreparation, [Symbol("original lifecycle planner preparation"), {}, {}, {}])).toThrow(/original.*preparation/);
});
