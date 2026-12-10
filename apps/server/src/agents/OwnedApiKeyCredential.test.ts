import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { OwnedApiKeyCredential } from "./OwnedApiKeyCredential.js";

const roots: string[] = [];
const effects: OwnedApiKeyCredential[] = [];
afterEach(async () => {
  for (const effect of effects.splice(0)) await effect.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cx-owned-key-"));
  roots.push(root);
  const home = path.join(root, "account");
  const effect = await OwnedApiKeyCredential.create(home, "synthetic-private-input", '{"env":{}}\n');
  effects.push(effect);
  return { root, home, effect };
}

it("checkpoints exact original private file effects without hashing the credential into a public receipt", async () => {
  const { home, effect } = await fixture();
  expect(await effect.checkpoint()).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(await effect.checkpoint()).toBe(await effect.checkpoint());
  expect((await fs.stat(path.join(home, ".cloudx-api-key"))).mode & 0o777).toBe(0o600);
});

it.each(["key", "policy", "home", "extra"])("retains original ownership after %s tampering", async target => {
  const { home, effect } = await fixture();
  if (target === "key") await fs.writeFile(path.join(home, ".cloudx-api-key"), "changed-private-input");
  if (target === "policy") await fs.writeFile(path.join(home, ".cloudx-account-policy", "settings.json"), "{}");
  if (target === "home") { await fs.rename(home, `${home}.original`); await fs.mkdir(home, { mode: 0o700 }); }
  if (target === "extra") await fs.writeFile(path.join(home, "untracked"), "untracked");
  await expect(effect.checkpoint()).rejects.toThrow(/original|untracked/i);
});

it("cannot revive the private credential effect from a prototype", async () => {
  await expect(Object.create(OwnedApiKeyCredential.prototype).checkpoint()).rejects.toThrow();
});
