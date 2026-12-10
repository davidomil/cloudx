import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { terminalOutputProtocol } from "@cloudx/shared/terminal-output";

export interface RuntimeBinding {
  generation: string;
  manifestDigest: string;
}

export interface RuntimeSelection {
  web: RuntimeBinding;
  lifecycle: RuntimeBinding;
}

export type SelectionReader = () =>
  RuntimeSelection | null | Promise<RuntimeSelection | null>;
export interface RuntimeIdentity extends RuntimeBinding {
  protocolVersion: 1;
  terminalOutputProtocol: typeof terminalOutputProtocol;
  component: "web" | "lifecycle" | "broker";
  pid: number;
  processStarted: string | null;
  bootId: string | null;
  pidNamespace: string | null;
  instanceId: string;
}

export function runtimeIdentity(
  component: RuntimeIdentity["component"],
  binding: RuntimeBinding,
): RuntimeIdentity {
  assertRuntimeBinding(binding);
  return Object.freeze({
    protocolVersion: 1,
    terminalOutputProtocol,
    component,
    generation: binding.generation,
    manifestDigest: binding.manifestDigest,
    pid: process.pid,
    instanceId: randomUUID(),
    pidNamespace: process.platform === "linux" ? fs.readlinkSync("/proc/self/ns/pid") : null,
    processStarted:
      process.platform === "linux"
        ? fs
            .readFileSync(`/proc/${process.pid}/stat`, "utf8")
            .split(") ")
            .at(-1)!
            .split(" ")[19]!
        : null,
    bootId:
      process.platform === "linux"
        ? fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
        : null,
  });
}

export function sameRuntime(
  left: RuntimeBinding,
  right: RuntimeBinding,
): boolean {
  return (
    left.generation === right.generation &&
    left.manifestDigest === right.manifestDigest
  );
}

export function assertRuntimeBinding(
  value: unknown,
): asserts value is RuntimeBinding {
  const binding = value as RuntimeBinding | null;
  if (
    !binding ||
    typeof binding !== "object" ||
    Array.isArray(binding) ||
    typeof binding.generation !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(binding.generation) ||
    typeof binding.manifestDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(binding.manifestDigest)
  )
    throw new Error("Invalid runtime generation identity.");
}

export function assertRuntimeSelection(
  value: unknown,
): asserts value is RuntimeSelection {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Object.assign(new Error("No active runtime selection is available."), { statusCode: 503 });
  assertRuntimeBinding((value as RuntimeSelection).web);
  assertRuntimeBinding((value as RuntimeSelection).lifecycle);
}
