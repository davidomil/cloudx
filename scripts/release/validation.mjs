import { assert } from "./manifest.mjs";

const notDispatched = new WeakSet();

/** No candidate can run until a contained, tree-supervised validator is installed. */
export async function runCandidateChecks(manifest, context) {
  try {
    assert(
      manifest.checks.length > 0,
      "A release requires bounded candidate contract checks.",
    );
    assert(
      typeof context.attempt === "string" &&
        /^[a-f0-9-]{36}$/.test(context.attempt),
      "Candidate fixture requires an owned operation attempt.",
    );
    throw Object.assign(
      new Error(
        "Candidate containment is unavailable. Validation requires filesystem and network isolation, aggregate resource limits and supervised descendant completion.",
      ),
      { code: "CANDIDATE_CONTAINMENT_UNAVAILABLE" },
    );
  } catch (error) {
    notDispatched.add(error);
    throw error;
  }
}

export const candidateWasNotDispatched = (error) => notDispatched.has(error);
