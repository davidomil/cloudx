import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { assertMutationLedger, mutationLimits, mutationMetadataBytes, MutationCapacityError, reserveMutationAllocation, updateMutationAllocation, removeMutationAllocation } from "./mutation-allocation-ledger.mjs";
import { InstallationOwner } from "./release-owner.mjs";
import { OriginalMutationAllocations, OriginalMutationAllocation } from "./original-mutation-allocations.mjs";

const ledger = () => ({ schema: 1, kind: "original-mutation-allocations", custodyId: "original-custody", issuedThrough: "0", outstanding: [] });
const reserve = state => reserveMutationAllocation(state, "credential-mutation", {}, randomUUID());
const finish = (state, allocation) => {
  updateMutationAllocation(state, allocation, "effect-settled", {}, true);
  removeMutationAllocation(state, allocation);
};

it("models more than2048 ended allocations with one scalar and no retained completed history", () => {
  const state = ledger();
  for (let iteration = 0; iteration < 2050; iteration++) finish(state, reserve(state));
  expect(state.issuedThrough).toBe("2050");
  expect(state.outstanding).toEqual([]);
  expect(Buffer.byteLength(JSON.stringify(state))).toBeLessThan(256);
});

it("keeps an unknown oldest allocation while returning capacity for the completed tail", () => {
  const state = ledger();
  const oldest = reserve(state);
  const retained = structuredClone(state.outstanding[0]);
  for (let iteration = 0; iteration < 2050; iteration++) finish(state, reserve(state));
  expect(state.issuedThrough).toBe("2051");
  expect(state.outstanding).toEqual([retained]);
  expect(state.outstanding[0].allocation).toEqual(oldest);
});

it("bounds1024 outstanding records rather than1024 issued allocations", () => {
  const state = ledger();
  for (let iteration = 0; iteration < 1024; iteration++) {
    const allocation = reserve(state);
    updateMutationAllocation(state, allocation, "effect-settled", {}, true);
  }
  const before = structuredClone(state);
  expect(() => reserve(state)).toThrow(/capacity/);
  expect(state).toEqual(before);
  removeMutationAllocation(state, state.outstanding[511].allocation);
  expect(reserve(state).sequence).toBe("1025");
}, 60000);

it("refuses ended, future, copied-nonce and foreign-custody correlation descriptors", () => {
  const state = ledger();
  const ended = reserve(state);
  finish(state, ended);
  const active = reserve(state);
  for (const invalid of [ended, { ...active, nonce: randomUUID() }, { ...active, sequence: "3" }, { ...active, custodyId: "foreign" }]) {
    expect(() => updateMutationAllocation(state, invalid, "effect-settled", {}, true)).toThrow();
    expect(() => removeMutationAllocation(state, invalid)).toThrow();
  }
  expect(state.outstanding).toHaveLength(1);
});

it("uses exact decimal sequence arithmetic beyond Number safe integer precision", () => {
  const state = { ...ledger(), issuedThrough: "9007199254740991" };
  expect(reserve(state).sequence).toBe("9007199254740992");
  expect(reserve(state).sequence).toBe("9007199254740993");
  expect(() => assertMutationLedger({ ...state, issuedThrough: "09007199254740993" }, state.custodyId)).toThrow();
});

it("reserves proof bytes before effects and does not spend source charges through credential retirement", () => {
  const state = ledger();
  for (let iteration = 0; iteration < 7; iteration++) reserve(state);
  expect(() => reserve(state)).toThrow(MutationCapacityError);
  const source = state.outstanding[0];
  source.purpose = "planner-source";
  updateMutationAllocation(state, source.allocation, "source-retained", { original: "retained" }, true);
  expect(() => removeMutationAllocation(state, source.allocation)).toThrow(/credential|retire/);
  expect(state.outstanding[0].proof).toEqual({ original: "retained" });
});

it("charges the exact canonical envelope and commas as well as every outstanding proof reservation", () => {
  const state = { ...ledger(), issuedThrough: "8", outstanding: Array.from({ length: 8 }, (_entry, index) => ({
    allocation: { custodyId: "original-custody", sequence: String(index + 1), nonce: randomUUID() },
    purpose: "credential-mutation", stage: "effect-settled", proof: {}, reservedBytes: mutationLimits.allocationBytes,
  })) };
  state.outstanding[7].reservedBytes -= mutationMetadataBytes({ ...state, outstanding: [] }) + 7;
  expect(() => assertMutationLedger(state, state.custodyId)).not.toThrow();
  state.outstanding[7].reservedBytes++;
  expect(() => assertMutationLedger(state, state.custodyId)).toThrow(/capacity/);
});

it("refuses overstated proof or understated UTF-8 charges without changing retained evidence", () => {
  const state = ledger();
  const allocation = reserve(state);
  const before = structuredClone(state);
  expect(() => updateMutationAllocation(state, allocation, "effect-settled", { oversized: "λ".repeat(mutationLimits.allocationBytes / 2) }, true)).toThrow(/capacity/);
  expect(state).toEqual(before);
  const torn = structuredClone(state);
  torn.outstanding[0].reservedBytes = 1;
  expect(() => assertMutationLedger(torn, torn.custodyId)).toThrow();
});

it("refuses forged original owners and private allocation prototypes before any account effects", () => {
  expect(() => new OriginalMutationAllocations({})).toThrow(/actual original/);
  expect(() => new OriginalMutationAllocations(Object.create(InstallationOwner.prototype))).toThrow();
  expect(() => new OriginalMutationAllocation(Symbol("copied"), {}, {})).toThrow(/private/);
  const copied = Object.create(OriginalMutationAllocation.prototype);
  expect(() => copied.describe()).toThrow(/authority/);
  expect(() => copied.assertRegistry({})).toThrow(/original/);
});

it("does not replace an originally sealed proof through the same still-outstanding descriptor", () => {
  const state = ledger();
  const allocation = reserve(state);
  updateMutationAllocation(state, allocation, "effect-settled", { original: "retained" }, true);
  const before = structuredClone(state);
  expect(() => updateMutationAllocation(state, allocation, "effect-settled", {}, true)).toThrow(/sealed/);
  expect(state).toEqual(before);
});
