import fs from "node:fs/promises";
import { assert } from "./manifest.mjs";

const bootPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const isProcessIdentity = (value) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:\d+$/.test(
    value,
  );

export async function processIdentity(pid) {
  assert(
    process.platform === "linux" && Number.isSafeInteger(pid) && pid > 0,
    "A supported Linux process identity is required.",
  );
  const bootId = (
    await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")
  ).trim();
  assert(
    bootPattern.test(bootId),
    "The host boot identity is unavailable or invalid.",
  );
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    assert(/^\d+$/.test(startTime), "The process start identity is invalid.");
    return `${bootId}:${startTime}`;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes(error.code)) return null;
    throw error;
  }
}
