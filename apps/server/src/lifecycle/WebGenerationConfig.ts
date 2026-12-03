import path from "node:path";
import {
  assertRuntimeBinding,
  type RuntimeBinding,
  type RuntimeSelection,
} from "./LifecycleRuntime.js";

export interface WebGenerationConfig extends RuntimeBinding {
  root: string;
  socketPath: string;
  lifecycleSocketPath: string;
  webDistDir: string;
  trustedOrigins: string[];
}

export function loadWebGenerationConfig(
  env: NodeJS.ProcessEnv = process.env,
): WebGenerationConfig {
  const required = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`${key} is required for a web generation.`);
    return value;
  };
  const absolute = (key: string): string => {
    const value = required(key);
    if (!path.isAbsolute(value)) throw new Error(`${key} must be absolute.`);
    return value;
  };
  const binding = runtimeBinding({
    generation: required("CLOUDX_RELEASE_GENERATION"),
    manifestDigest: required("CLOUDX_RELEASE_MANIFEST_DIGEST"),
  });
  const trustedOrigins = required("CLOUDX_TRUSTED_ORIGINS")
    .split(",")
    .map((origin) => {
      const parsed = new URL(origin);
      if (
        !["http:", "https:"].includes(parsed.protocol) ||
        parsed.origin !== origin
      )
        throw new Error("Use exact canonical HTTP(S) browser origins.");
      return origin;
    });
  if (new Set(trustedOrigins).size !== trustedOrigins.length)
    throw new Error("Browser origins must not repeat.");
  const result = {
    ...binding,
    root: absolute("CLOUDX_RELEASE_ROOT"),
    socketPath: absolute("CLOUDX_WEB_SOCKET"),
    lifecycleSocketPath: absolute("CLOUDX_LIFECYCLE_SOCKET"),
    webDistDir: absolute("CLOUDX_WEB_DIST_DIR"),
    trustedOrigins,
  };
  for (const socket of [result.socketPath, result.lifecycleSocketPath])
    if (Buffer.byteLength(socket) > 100)
      throw new Error(
        "Private generation socket paths must be below 101 bytes.",
      );
  return result;
}

export async function readRuntimeSelection(journal: {
  readActive(): Promise<unknown>;
}): Promise<RuntimeSelection | null> {
  const active = await journal.readActive();
  if (active === null) return null;
  if (
    !active ||
    typeof active !== "object" ||
    !("runtimes" in active) ||
    !active.runtimes ||
    typeof active.runtimes !== "object"
  )
    throw new Error(
      "The active release has no explicit component runtime references.",
    );
  const runtimes = active.runtimes as Record<string, unknown>;
  return {
    web: runtimeBinding(runtimes.web),
    lifecycle: runtimeBinding(runtimes.lifecycle),
  };
}

function runtimeBinding(value: unknown): RuntimeBinding {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Missing component runtime reference.");
  const raw = value as Record<string, unknown>;
  if (
    !(
      typeof raw.generation === "string" ||
      (typeof raw.generation === "number" &&
        Number.isSafeInteger(raw.generation) &&
        raw.generation > 0)
    ) ||
    typeof raw.manifestDigest !== "string"
  )
    throw new Error("Invalid component runtime reference.");
  const binding = {
    generation: String(raw.generation),
    manifestDigest: raw.manifestDigest.replace(/^sha256:/u, ""),
  };
  assertRuntimeBinding(binding);
  return binding;
}
