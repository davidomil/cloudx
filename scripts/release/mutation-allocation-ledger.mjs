import { assert, canonicalJson } from "./manifest.mjs";

export const mutationLimits = Object.freeze({ children: 128, allocationBytes: 2 * 1024 * 1024, custodyBytes: 16 * 1024 * 1024, allocations: 1024 });
export const mutationMetadataBytes = value => Buffer.byteLength(canonicalJson(value));
const closed = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join() === [...keys].sort().join();
const decimal = value => typeof value === "string" && /^(?:0|[1-9]\d*)$/.test(value);
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const reservedBytes = ledger => mutationMetadataBytes({ ...ledger, outstanding: [] }) +
  Math.max(0, ledger.outstanding.length - 1) + ledger.outstanding.reduce((total, entry) => total + entry.reservedBytes, 0);

export class MutationCapacityError extends Error {
  constructor(reason) {
    assert(["outstanding-capacity", "proof-capacity"].includes(reason), "An exact pre-effect capacity refusal is required.");
    super(reason === "outstanding-capacity" ? "Original outstanding mutation capacity is exhausted; no effect is permitted."
      : "Original retained mutation proof capacity is exhausted; no effect is permitted.");
    this.reason = reason;
  }
}

export function readMutationAllocation(value) {
  assert(closed(value, ["custodyId", "sequence", "nonce"]) && typeof value.custodyId === "string" && value.custodyId.length > 0 &&
    value.custodyId.length <= 256 && decimal(value.sequence) && value.sequence !== "0" &&
    typeof value.nonce === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.nonce),
  "The exact original issued mutation allocation is required.");
  return structuredClone(value);
}

export function assertMutationLedger(value, custodyId) {
  assert(closed(value, ["schema", "kind", "custodyId", "issuedThrough", "outstanding"]) && value.schema === 1 &&
    value.kind === "original-mutation-allocations" && value.custodyId === custodyId && decimal(value.issuedThrough) &&
    Array.isArray(value.outstanding) && value.outstanding.length <= mutationLimits.allocations,
  "Original outstanding mutation capacity or custody is invalid.");
  const sequences = new Set();
  for (const entry of value.outstanding) {
    assert(closed(entry, ["allocation", "purpose", "stage", "proof", "reservedBytes"]), "Original mutation allocation evidence is invalid.");
    const allocation = readMutationAllocation(entry.allocation);
    assert(allocation.custodyId === custodyId && BigInt(allocation.sequence) <= BigInt(value.issuedThrough) && !sequences.has(allocation.sequence) &&
      ["credential-mutation", "planner-source", "planner-preparation"].includes(entry.purpose) &&
      ["reserved", "active", "effect-settled", "source-retained", "preparation-begun"].includes(entry.stage) &&
      (entry.purpose === "credential-mutation" ? ["reserved", "active", "effect-settled"].includes(entry.stage) :
        entry.purpose === "planner-source" ? ["reserved", "source-retained"].includes(entry.stage) : ["reserved", "preparation-begun"].includes(entry.stage)) &&
      entry.proof && Object.getPrototypeOf(entry.proof) === Object.prototype && Number.isSafeInteger(entry.reservedBytes) &&
      mutationMetadataBytes(entry) <= entry.reservedBytes && entry.reservedBytes <= mutationLimits.allocationBytes,
    "Original mutation proof capacity or allocation identity is invalid.");
    sequences.add(allocation.sequence);
  }
  assert(reservedBytes(value) <= mutationLimits.custodyBytes,
    "Original retained mutation proof capacity is exhausted; no effect is permitted.");
}

export function reserveMutationAllocation(ledger, purpose, proof, nonce) {
  assertMutationLedger(ledger, ledger.custodyId);
  if (ledger.outstanding.length >= mutationLimits.allocations) throw new MutationCapacityError("outstanding-capacity");
  const next = structuredClone(ledger);
  next.issuedThrough = (BigInt(next.issuedThrough) + 1n).toString();
  const allocation = readMutationAllocation({ custodyId: ledger.custodyId, sequence: next.issuedThrough, nonce });
  next.outstanding.push({ allocation, purpose, stage: "reserved", proof: structuredClone(proof), reservedBytes: mutationLimits.allocationBytes });
  if (reservedBytes(next) > mutationLimits.custodyBytes) throw new MutationCapacityError("proof-capacity");
  assertMutationLedger(next, ledger.custodyId);
  Object.assign(ledger, next);
  return structuredClone(allocation);
}

export function updateMutationAllocation(ledger, allocation, stage, proof, seal = false, externalBytes = 0) {
  assertMutationLedger(ledger, ledger.custodyId);
  readMutationAllocation(allocation);
  const next = structuredClone(ledger);
  const record = next.outstanding.find(entry => same(entry.allocation, allocation));
  assert(record, "Only an exact outstanding original allocation can retain proof; replay is refused.");
  assert(["reserved", "active"].includes(record.stage), "The original sealed mutation proof cannot be replayed or replaced.");
  assert(Number.isSafeInteger(externalBytes) && externalBytes >= 0, "An exact external proof charge is required.");
  Object.assign(record, { stage, proof: structuredClone(proof) });
  if (seal) {
    record.reservedBytes = 0;
    record.reservedBytes = mutationMetadataBytes(record) * 2 + externalBytes + 32;
  }
  assertMutationLedger(next, ledger.custodyId);
  Object.assign(ledger, next);
}

export function removeMutationAllocation(ledger, allocation) {
  assertMutationLedger(ledger, ledger.custodyId);
  readMutationAllocation(allocation);
  const entry = ledger.outstanding.find(entry => same(entry.allocation, allocation));
  assert(entry?.purpose === "credential-mutation" && entry.stage === "effect-settled", "Only an originally completed credential allocation can retire.");
  ledger.outstanding = ledger.outstanding.filter(record => record !== entry);
  assertMutationLedger(ledger, ledger.custodyId);
}
