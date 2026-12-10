import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  candidateWasNotDispatched,
  runCandidateChecks,
} from "./validation.mjs";

const attempt = "11111111-1111-4111-8111-111111111111";
const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-validation-"));
  roots.push(root);
  const outsideFixture = path.join(root, "production-state");
  await fs.mkdir(path.join(root, "scratch"));
  await fs.writeFile(
    path.join(root, "check"),
    `#!/bin/sh\nprintf mutated > '${outsideFixture}'\n`,
    { mode: 0o755 },
  );
  return {
    root,
    outsideFixture,
    manifest: {
      components: [{ id: "fixture", digest: "fixture" }],
      entrypoints: { contract: { componentId: "fixture", path: "check" } },
      checks: [
        {
          entrypoint: "contract",
          args: [],
          timeoutMs: 1000,
          memoryMiB: 64,
          maxOutputBytes: 4096,
        },
      ],
    },
    store: {
      staging: path.join(root, "scratch"),
      componentPath: () => root,
    },
  };
}

it("refuses a candidate that could write an absolute production path", async () => {
  const f = await fixture();
  await expect(
    runCandidateChecks(f.manifest, {
      store: f.store,
      operationId: "contained",
      attempt,
    }),
  ).rejects.toMatchObject({ code: "CANDIDATE_CONTAINMENT_UNAVAILABLE" });
  await expect(fs.stat(f.outsideFixture)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await fs.readdir(f.store.staging)).toEqual([]);
});

it("rejects before resolving executable paths or creating a validation fixture", async () => {
  const f = await fixture();
  const store = {
    get staging() {
      throw new Error("must not create a fixture");
    },
    componentPath() {
      throw new Error("must not resolve an executable");
    },
  };
  await expect(
    runCandidateChecks(f.manifest, {
      store,
      operationId: "contained",
      attempt,
    }),
  ).rejects.toThrow("Candidate containment is unavailable");
});

it("distinguishes its own pre-dispatch rejection from forged or unknown cleanup claims", async () => {
  const f = await fixture();
  let failure;
  try {
    await runCandidateChecks(f.manifest, {
      store: f.store,
      operationId: "contained",
      attempt,
    });
  } catch (error) {
    failure = error;
  }
  expect(candidateWasNotDispatched(failure)).toBe(true);
  expect(
    candidateWasNotDispatched({ code: failure.code, message: failure.message }),
  ).toBe(false);
  expect(candidateWasNotDispatched(new Error("parent exited"))).toBe(false);
});

it("requires bounded checks and owned attempt identity before reporting readiness", async () => {
  const f = await fixture();
  await expect(
    runCandidateChecks(
      { ...f.manifest, checks: [] },
      { store: f.store, operationId: "empty", attempt },
    ),
  ).rejects.toThrow("bounded candidate contract checks");
  await expect(
    runCandidateChecks(f.manifest, {
      store: f.store,
      operationId: "unowned",
      attempt: "unknown",
    }),
  ).rejects.toThrow("owned operation attempt");
  for (const [manifest, context] of [
    [{ ...f.manifest, checks: [] }, { attempt }],
    [f.manifest, { attempt: "unknown" }],
    [null, null],
  ]) {
    let failure;
    try {
      await runCandidateChecks(manifest, context);
    } catch (error) {
      failure = error;
    }
    expect(candidateWasNotDispatched(failure)).toBe(true);
  }
});
