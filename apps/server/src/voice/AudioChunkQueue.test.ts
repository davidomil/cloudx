import { describe, expect, it } from "vitest";

import { AudioChunkQueue } from "./AudioChunkQueue.js";

describe("AudioChunkQueue", () => {
  it("streams pushed chunks and completes when ended", async () => {
    const queue = new AudioChunkQueue();
    const iterator = queue[Symbol.asyncIterator]();

    queue.push(Buffer.from("audio"));
    queue.end();

    await expect(iterator.next()).resolves.toEqual({ value: Buffer.from("audio"), done: false });
    await expect(iterator.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it("rejects pending and future reads when failed", async () => {
    const queue = new AudioChunkQueue();
    const iterator = queue[Symbol.asyncIterator]();
    const pending = iterator.next();
    const error = new Error("too small to decode");

    queue.fail(error);

    await expect(pending).rejects.toThrow("too small to decode");
    await expect(iterator.next()).rejects.toThrow("too small to decode");
  });

  it("bounds queued chunks even when every chunk has zero bytes", async () => {
    const queue = new AudioChunkQueue();
    for (let i = 0; i < 1024; i++) queue.push(Buffer.alloc(0));
    expect(() => queue.push(Buffer.alloc(0))).toThrow(/chunk budget/);
    await expect(queue[Symbol.asyncIterator]().next()).rejects.toThrow(/chunk budget/);
  });

  it("returns chunk capacity when the actual consumer reads it", async () => {
    const queue = new AudioChunkQueue(), iterator = queue[Symbol.asyncIterator]();
    for (let i = 0; i < 2048; i++) {
      queue.push(Buffer.alloc(0));
      await expect(iterator.next()).resolves.toMatchObject({ done: false });
    }
    queue.end();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it.each([undefined, false, 0])("keeps the first raw failure %s", async reason => {
    const queue = new AudioChunkQueue(), iterator = queue[Symbol.asyncIterator]();
    const waiting = iterator.next();
    queue.fail(reason); queue.fail(new Error("later"));
    await expect(waiting).rejects.toBe(reason);
    await expect(iterator.next()).rejects.toBe(reason);
  });
});
