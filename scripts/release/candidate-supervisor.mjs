import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { assert, canonicalJson, digestPattern } from "./manifest.mjs";
import { validateExecutionIdentity } from "./completion-proof.mjs";
import {
  syncDirectory,
  trustedDirectory,
  writeDurableJson,
} from "./journal.mjs";

const hash = (value) =>
  `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
const uuid = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const anchor = (info) => ({ device: info.dev, inode: info.ino });
const maximumEvidenceBytes = 2 * 1024 * 1024;

async function privateRecord(file) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    assert(
      info.isFile() &&
        info.nlink === 1 &&
        info.uid === process.getuid() &&
        !(info.mode & 0o077) &&
        info.size <= maximumEvidenceBytes,
      "Preparation evidence is missing, substituted or outside its private metadata budget.",
    );
    const buffer = Buffer.alloc(maximumEvidenceBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    assert(
      bytesRead <= maximumEvidenceBytes,
      "Preparation evidence exceeds its metadata budget.",
    );
    return JSON.parse(buffer.subarray(0, bytesRead).toString());
  } finally {
    await handle.close();
  }
}

export function preparationScope(operation) {
  const execution = validateExecutionIdentity(operation.preparationExecution);
  assert(
    execution.owner.kind === "installation" &&
      execution.owner.operationId === operation.id &&
      execution.owner.attemptId === operation.attempt &&
      uuid(operation.attempt) &&
      digestPattern.test(operation.manifestDigest) &&
      Number.isSafeInteger(operation.settlementRevision) &&
      operation.settlementRevision >= 0,
    "Preparation requires its exact installation owner and journal revision.",
  );
  return {
    purpose: "preparation",
    resourceId: operation.id,
    revision: operation.settlementRevision,
    execution,
    attempt: operation.attempt,
    manifestDigest: operation.manifestDigest,
  };
}

/** Owns preparation evidence. It has no authority over provider leases or domain writers. */
export class CandidateSupervisor {
  constructor({ root, hostInstanceId, manager }) {
    assert(
      path.isAbsolute(root) && uuid(hostInstanceId),
      "A private evidence root and actual host instance are required.",
    );
    this.root = root;
    this.hostInstanceId = hostInstanceId;
    this.manager = manager;
  }

  async locked(attempt, action) {
    assert(uuid(attempt), "An exact preparation attempt is required.");
    await trustedDirectory(this.root);
    const info = await fs.lstat(this.root);
    assert(
      !(info.mode & 0o077),
      "Preparation evidence requires a private directory.",
    );
    const key = createHash("sha256")
      .update(`${process.getuid()}:${this.root}:${attempt}`)
      .digest("hex");
    const lock = net.createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        lock.once("error", reject);
        lock.listen(`\0cloudx-preparation-${key}`, resolve);
      });
      return await action(path.join(this.root, attempt));
    } finally {
      if (lock.listening) await new Promise((resolve) => lock.close(resolve));
    }
  }

  async allocate(operation) {
    return this.locked(operation.attempt, async (directory) => {
      let exists = true;
      try {
        await fs.lstat(directory);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        exists = false;
      }
      if (!exists) {
        await fs.mkdir(directory, { mode: 0o700 });
        const identity = await this.manager.identity();
        const execution = validateExecutionIdentity({
          executionId: randomUUID(),
          ...identity,
          owner: {
            kind: "installation",
            hostInstanceId: this.hostInstanceId,
            operationId: operation.id,
            attemptId: operation.attempt,
          },
        });
        const allocation = {
          schema: 1,
          directory: anchor(await fs.lstat(directory)),
          scope: preparationScope({
            ...operation,
            preparationExecution: execution,
          }),
        };
        await writeDurableJson(
          path.join(directory, "allocation.json"),
          allocation,
        );
        await writeDurableJson(path.join(directory, "state.json"), {
          stage: "allocated",
        });
        await syncDirectory(this.root);
      }
      const allocation = await this.readAllocation(directory, operation, false);
      return {
        execution: allocation.scope.execution,
        allocationDigest: hash(allocation),
      };
    });
  }

  async readAllocation(directory, operation, requireBinding = true) {
    assert(
      (await fs.realpath(directory)) === directory,
      "Preparation evidence directory was substituted.",
    );
    const info = await fs.lstat(directory);
    assert(
      info.isDirectory() &&
        info.uid === process.getuid() &&
        !(info.mode & 0o077),
      "Preparation evidence directory is not private.",
    );
    const allocation = await privateRecord(
      path.join(directory, "allocation.json"),
    );
    assert(
      allocation.schema === 1 && same(allocation.directory, anchor(info)),
      "Preparation evidence directory was substituted.",
    );
    const expected = preparationScope({
      ...operation,
      preparationExecution:
        operation.preparationExecution ?? allocation.scope.execution,
    });
    assert(
      same(allocation.scope, expected),
      "Preparation allocation belongs to a different request.",
    );
    if (requireBinding)
      assert(
        operation.preparationAllocationDigest === hash(allocation),
        "The journal does not bind the original preparation allocation.",
      );
    return allocation;
  }

  async execute(operation, plan) {
    return this.locked(operation.attempt, async (directory) => {
      const allocation = await this.readAllocation(directory, operation);
      let state = await privateRecord(path.join(directory, "state.json"));
      assert(
        state.stage === "allocated",
        "Preparation admission is closed; candidate dispatch cannot be replayed.",
      );
      assert(
        Buffer.byteLength(canonicalJson(plan)) <= maximumEvidenceBytes / 2,
        "Expanded candidate plan exceeds its durable evidence budget.",
      );
      // Preflight can reject without opening candidate admission. Applied isolation is checked by the gate.
      await this.manager.preflight(plan);
      const control = path.join(directory, "control");
      await fs.mkdir(control, { mode: 0o755 });
      await fs.chmod(control, 0o755);
      const nonce = randomUUID();
      await writeDurableJson(path.join(control, "plan.json"), {
        ...plan,
        execution: allocation.scope.execution,
        bootId: allocation.scope.execution.bootId,
        nonce,
      });
      await fs.chmod(path.join(control, "plan.json"), 0o444);
      for (const name of ["permit.json", "cancel.json", "finish.json"]) {
        const file = path.join(control, name);
        await writeDurableJson(file, {});
        const handle = await fs.open(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          await handle.chmod(0o644);
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      await syncDirectory(control);
      const events = path.join(directory, "events.jsonl");
      await fs.writeFile(events, "", { mode: 0o600, flag: "wx" });
      state = {
        stage: "dispatch-intent",
        nonce,
        plan,
        unit: `cloudx-candidate-${allocation.scope.execution.executionId}.service`,
        dispatchedAt: Date.now(),
      };
      await writeDurableJson(path.join(directory, "state.json"), state);
      // From this point even a lost manager reply is uncertain dispatch, never no-dispatch.
      await this.manager.start({ ...state, control, events });
      return this.finish(directory, allocation, state);
    });
  }

  async finish(directory, allocation, state) {
    const scope = allocation.scope;
    const result = await this.manager.wait(
      {
        ...state,
        execution: scope.execution,
        control: path.join(directory, "control"),
        events: path.join(directory, "events.jsonl"),
      },
      async (binding) => {
        assert(
          !state.binding || same(state.binding, binding),
          "Original manager invocation was replaced.",
        );
        state = { ...state, binding, stage: "supervised" };
        await writeDurableJson(path.join(directory, "state.json"), state);
      },
      async (snapshot) => {
        assert(
          state.binding && (!state.snapshot || same(state.snapshot, snapshot)),
          "Original pre-exit supervision evidence was replaced.",
        );
        state = { ...state, snapshot };
        await writeDurableJson(path.join(directory, "state.json"), state);
      },
    );
    assert(
      result.settled === true &&
        state.binding &&
        same(result.binding, state.binding),
      "Whole candidate tree settlement is unproven.",
    );
    const receiptId = randomUUID();
    const receipt = {
      operationId: scope.resourceId,
      attempt: scope.attempt,
      manifestDigest: scope.manifestDigest,
      receiptRef: receiptId,
      checks: result.checks,
      passed: result.passed,
    };
    const final = {
      receiptId,
      scope,
      outcome: "completed",
      receipt,
      supervision: result,
    };
    await writeDurableJson(path.join(directory, "final.json"), final);
    await writeDurableJson(path.join(directory, "state.json"), {
      ...state,
      stage: "settled",
      finalDigest: hash(final),
    });
    return receipt;
  }

  async settlementFor(operation) {
    return this.locked(operation.attempt, async (directory) => {
      const allocation = await this.readAllocation(directory, operation);
      let state = await privateRecord(path.join(directory, "state.json"));
      if (state.stage === "allocated") {
        const final = {
          receiptId: randomUUID(),
          scope: allocation.scope,
          outcome: "not-dispatched",
        };
        await writeDurableJson(path.join(directory, "final.json"), final);
        await writeDurableJson(path.join(directory, "state.json"), {
          stage: "settled",
          finalDigest: hash(final),
        });
      } else if (["dispatch-intent", "supervised"].includes(state.stage)) {
        await this.finish(directory, allocation, state);
      }
      state = await privateRecord(path.join(directory, "state.json"));
      const final = await this.readFinal(directory, allocation, state);
      return {
        scope: final.scope,
        receiptRef: final.receiptId,
        receipt: final.receipt,
      };
    });
  }

  async readFinal(directory, allocation, state) {
    assert(state.stage === "settled", "Preparation has no durable settlement.");
    const final = await privateRecord(path.join(directory, "final.json"));
    assert(
      hash(final) === state.finalDigest &&
        same(final.scope, allocation.scope) &&
        uuid(final.receiptId) &&
        ["completed", "not-dispatched"].includes(final.outcome),
      "Original preparation settlement is missing or substituted.",
    );
    return final;
  }

  async verifySettlement({ scope, receiptRef }) {
    assert(
      scope?.purpose === "preparation" &&
        scope.execution?.owner?.kind === "installation",
      "Candidate authority only settles installation preparations.",
    );
    const operation = {
      id: scope.resourceId,
      attempt: scope.attempt,
      manifestDigest: scope.manifestDigest,
      settlementRevision: scope.revision,
      preparationExecution: scope.execution,
    };
    return this.locked(operation.attempt, async (directory) => {
      const allocation = await this.readAllocation(directory, operation, false);
      const final = await this.readFinal(
        directory,
        allocation,
        await privateRecord(path.join(directory, "state.json")),
      );
      assert(
        final.receiptId === receiptRef && same(final.scope, scope),
        "Preparation receipt does not match the original scope.",
      );
      return {
        receiptId: final.receiptId,
        scope: final.scope,
        outcome: final.outcome,
      };
    });
  }
}
