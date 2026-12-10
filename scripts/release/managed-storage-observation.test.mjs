import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readManagedMountInfo } from "./managed-storage-observation.mjs";

const roots = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true });
});

async function fixture(bytes, { shortRead, readFailure, closeFailure } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-mount-metadata-"));
  roots.push(root);
  const file = path.join(root, "inert-mountinfo");
  await fs.writeFile(file, bytes, { mode: 0o600 });
  const handle = await fs.open(file, constants.O_RDONLY);
  const state = { closed: false, readSizes: [] };
  const opening = vi.spyOn(fs, "open").mockImplementation(async (file, flags) => {
    expect(file).toBe("/proc/self/mountinfo");
    expect(flags).toBe(constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return {
      read: async (buffer, offset, length, position) => {
        state.readSizes.push({ buffer: buffer.length, length });
        if (readFailure) throw readFailure;
        return handle.read(buffer, offset, Math.min(shortRead ?? length, length), position);
      },
      close: async () => {
        await handle.close();
        state.closed = true;
        if (closeFailure) throw closeFailure;
      },
    };
  });
  return { state, opening };
}

it.each([0, 41, 1024 * 1024])("reads %i inert mount bytes within the fixed allocation and closes before returning", async size => {
  const bytes = Buffer.alloc(size, 32);
  const { state, opening } = await fixture(bytes);
  expect(await readManagedMountInfo()).toEqual(bytes);
  expect(opening).toHaveBeenCalledTimes(1);
  expect(state.closed).toBe(true);
  expect(state.readSizes.length).toBeGreaterThan(0);
  expect(state.readSizes.every(read => read.buffer === 1024 * 1024 + 1 && read.length <= read.buffer)).toBe(true);
});

it("refuses the first overflowing byte without unlimited malformed metadata allocation", async () => {
  const { state } = await fixture(Buffer.alloc(1024 * 1024 + 19));
  await expect(readManagedMountInfo()).rejects.toThrow("Storage mount observations exceed their bound.");
  expect(state.closed).toBe(true);
  expect(state.readSizes.reduce((sum, read) => sum + read.length, 0)).toBe(1024 * 1024 + 1);
});

it("consumes short reads without inventing EOF or reopening", async () => {
  const bytes = Buffer.from("18 1 8:1 / /fixture rw - ext4 /dev/fixture rw\n");
  const { state, opening } = await fixture(bytes, { shortRead: 3 });
  expect(await readManagedMountInfo()).toEqual(bytes);
  expect(state.readSizes.length).toBeGreaterThan(2);
  expect(opening).toHaveBeenCalledTimes(1);
  expect(state.closed).toBe(true);
});

it("closes the original descriptor on read failure without reopening", async () => {
  const failure = new Error("inert read failure");
  const { state, opening } = await fixture(Buffer.from("inert"), { readFailure: failure });
  await expect(readManagedMountInfo()).rejects.toBe(failure);
  expect(state.closed).toBe(true);
  expect(opening).toHaveBeenCalledTimes(1);
});

it("does not report bytes when the original descriptor close fails", async () => {
  const failure = new Error("inert close failure");
  const { state } = await fixture(Buffer.from("inert"), { closeFailure: failure });
  await expect(readManagedMountInfo()).rejects.toBe(failure);
  expect(state.closed).toBe(true);
});

it("propagates an original open failure without retry or an unlimited alternate reader", async () => {
  const failure = new Error("inert open failure");
  const opening = vi.spyOn(fs, "open").mockRejectedValue(failure);
  const alternate = vi.spyOn(fs, "readFile");
  await expect(readManagedMountInfo()).rejects.toBe(failure);
  expect(opening).toHaveBeenCalledTimes(1);
  expect(alternate).not.toHaveBeenCalled();
});
