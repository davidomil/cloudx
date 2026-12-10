import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { AgentAccountStore } from "../agents/AgentAccountStore.js";
import { LifecycleRuntime } from "./LifecycleRuntime.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-account-composition-"));
  roots.push(root);
  const data = path.join(root, "unallocated-data");
  const accounts = new AgentAccountStore(data, { HOME: root });
  const lifecycle = { generation: "1", manifestDigest: "a".repeat(64) };
  const web = { generation: "1", manifestDigest: "b".repeat(64) };
  const runtime = new LifecycleRuntime({ ...lifecycle, readSelection: () => ({ lifecycle, web }), settle: async () => {} });
  return { accounts, runtime, data };
}

it("refuses missing original account composition before creating account state", async () => {
  const context = await fixture();
  expect(() => context.runtime.ownAccountCredentialMutations(context.accounts)).toThrow("original receiving dependency client");
  await expect(fs.stat(context.data)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses new account composition after lifecycle fencing begins", async () => {
  const context = await fixture();
  await expect(context.runtime.fence()).rejects.toThrow("settlement authority is unavailable");
  expect(() => context.runtime.ownAccountCredentialMutations(context.accounts)).toThrow("fenced or draining");
  await expect(fs.stat(context.data)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["ownAccountCredentialMutations", "ownPlannerExecutions"])("composes %s on the one actual service account store before publishing consumers", async method => {
  const source = ts.createSourceFile("server.ts", await fs.readFile(new URL("../server.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const services = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "buildServices");
  if (!services || !ts.isFunctionDeclaration(services) || !services.body) throw new Error("The actual buildServices declaration is required.");
  const constructors: ts.NewExpression[] = [];
  const bindings: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "AgentAccountStore") constructors.push(node);
    if (ts.isCallExpression(node) && node.expression.getText(source) === `lifecycle?.${method}`) bindings.push(node);
    ts.forEachChild(node, visit);
  };
  visit(services.body);
  expect(constructors).toHaveLength(1);
  expect(bindings).toHaveLength(1);
  const binding = bindings[0]!;
  expect(binding.arguments.map(argument => argument.getText(source))).toEqual(["agentAccounts"]);
  expect(ts.isVariableDeclaration(constructors[0]!.parent) && constructors[0]!.parent.name.getText(source)).toBe("agentAccounts");
  expect(binding.pos).toBeGreaterThan(constructors[0]!.end);
  const plugins = services.body.statements.find(statement => statement.getText(source).startsWith("const plugins ="));
  expect(plugins).toBeDefined();
  expect(binding.end).toBeLessThan(plugins!.pos);
});
