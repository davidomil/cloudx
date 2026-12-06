import { expect, it } from "vitest";
import { clientFrame as frame } from "./CodexWebSocket.fixture.js";

const { CodexWebSocketInput } = await import(new URL("../../helpers/codex-websocket-input.mjs", import.meta.url).href);

const request = (data = "image") => JSON.stringify({ id: "tui-fs-🙂", method: "fs/writeFile", params: { dataBase64: data } });
const wire = (events: any[]) => Buffer.concat(events.filter(event => event.type === "wire").map(event => event.data));

it.each([1, 2, 7, 64, 65536])("preserves a valid masked JSON request across %i-byte socket reads", size => {
  const decoder = new CodexWebSocketInput();
  const text = request();
  const bytes = frame(text);
  const events = [];
  for (let offset = 0; offset < bytes.length; offset += size) events.push(...decoder.receive(bytes.subarray(offset, offset + size)));
  decoder.finish();
  expect(wire(events)).toEqual(frame(text, { mask: Buffer.alloc(4) }));
});

it.each([125, 126, 65535, 65536])("accepts the canonical frame length for %i bytes", length => {
  const text = request(""), padded = text + " ".repeat(length - Buffer.byteLength(text));
  const decoder = new CodexWebSocketInput();
  expect(wire([...decoder.receive(frame(padded))])).toEqual(frame(padded, { mask: Buffer.alloc(4) }));
});

it.each([-1, 0, 1])("enforces the complete encoded message boundary %+i", offset => {
  const text = request("A".repeat(100));
  const limit = Buffer.byteLength(text) - offset;
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: limit });
  const events = [...decoder.receive(frame(text))];
  if (offset <= 0) expect(wire(events)).toEqual(frame(text, { mask: Buffer.alloc(4) }));
  else {
    expect(wire(events)).toHaveLength(0);
    expect(events).toEqual([{ type: "oversize", request: { id: "tui-fs-🙂", method: "fs/writeFile" }, encodedBytes: limit + 1 }]);
  }
  expect(decoder.retainedBytes).toBe(0);
});

it("streams an oversized fragmented request, including UTF-8 and escaped late identity, with interleaved ping", () => {
  const text = Buffer.from('{"params":{"dataBase64":"' + "A".repeat(9000) + '"},"method":"fs/writeFile","\\u0069d":"late-🙂"}');
  const cut = text.indexOf(Buffer.from("🙂")) + 1;
  const frames = Buffer.concat([
    frame(text.subarray(0, 50), { fin: false }), frame("ping", { opcode: 9 }),
    frame(text.subarray(50, cut), { opcode: 0, fin: false }), frame(text.subarray(cut), { opcode: 0 })
  ]);
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 128 });
  const events = [];
  for (let index = 0; index < frames.length; index++) events.push(...decoder.receive(frames.subarray(index, index + 1)));
  expect(wire(events)).toEqual(frame("ping", { opcode: 9, mask: Buffer.alloc(4) }));
  expect(events.at(-1)).toEqual({ type: "oversize", request: { id: "late-🙂", method: "fs/writeFile" }, encodedBytes: text.length });
  expect(decoder.retainedBytes).toBe(0);
});

it("retains bounded slabs for tiny socket reads and frees the prefix at the oversize header", () => {
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 200_000 });
  const prefix = frame('{"padding":"' + "A".repeat(100_000), { fin: false });
  for (const byte of prefix) [...decoder.receive(Buffer.from([byte]))];
  expect(decoder.retainedBytes).toBe(100_012);
  expect(decoder.retainedChunks).toBeLessThanOrEqual(2);
  const suffix = frame('A'.repeat(110_000) + '","id":0,"method":"fs/writeFile"}', { opcode: 0 });
  const events = [...decoder.receive(suffix.subarray(0, 14))];
  expect(decoder.retainedBytes).toBe(0);
  events.push(...decoder.receive(suffix.subarray(14)));
  expect(events).toMatchObject([{ type: "oversize", request: { id: 0 } }]);
});

it.each([
  ["0", 0], ["-9007199254740991", -9007199254740991], ["1e1", 10],
  ["9007199254740992", undefined], ["1.5", undefined], ["1e999", undefined],
  ['"🙂"', "🙂"], [JSON.stringify("i".repeat(256)), "i".repeat(256)],
  [JSON.stringify("i".repeat(257)), undefined], ["null", undefined],
  ["true", undefined], ["[]", undefined], ['{"id":1}', undefined]
])("retains only a bounded, unambiguous RPC identity for id %s", (id, expected) => {
  const text = '{"params":{"id":"nested","method":"other"},"method":"fs/writeFile","id":' + id + '}';
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 1 });
  const events = [];
  const bytes = frame(text);
  for (const byte of bytes) events.push(...decoder.receive(Buffer.from([byte])));
  expect(events).toEqual([{ type: "oversize", request: { method: "fs/writeFile", id: expected }, encodedBytes: Buffer.byteLength(text) }]);
});

it("accepts fragmented binary JSON while preserving interleaved controls", () => {
  const text = Buffer.from(request());
  const bytes = Buffer.concat([
    frame(text.subarray(0, 10), { opcode: 2, fin: false }),
    frame("ping", { opcode: 9 }), frame(text.subarray(10), { opcode: 0 })
  ]);
  const decoder = new CodexWebSocketInput();
  expect(wire([...decoder.receive(bytes)])).toEqual(Buffer.concat([
    frame("ping", { opcode: 9, mask: Buffer.alloc(4) }),
    frame(text, { opcode: 2, mask: Buffer.alloc(4) })
  ]));
  decoder.finish();
});

it.each([
  '{"id":1,"method":"fs/writeFile","padding":"' + 'A'.repeat(150) + '"',
  '{"id":1,"method":"fs/writeFile"} garbage',
  '{"id":1,"method":"fs/writeFile"}{}',
  '{"id":1,"id":2,"method":"fs/writeFile"}',
  '{"id":1,"method":"fs/writeFile","method":"fs/writeFile"}',
  '{"id":"\\x00","method":"fs/writeFile"}',
  '{"id":01,"method":"fs/writeFile"}',
  '{"params":' + '['.repeat(65) + '0' + ']'.repeat(65) + ',"id":1,"method":"fs/writeFile"}',
  '\ufeff{"id":1,"method":"fs/writeFile"}',
  '[]'
])("rejects malformed or ambiguous JSON before returning an upload error: %s", text => {
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 10 });
  expect(() => [...decoder.receive(frame(text))]).toThrow();
});

it.each([
  Buffer.from([0xc1, 0x80, 0, 0, 0, 0]), // reserved bit
  Buffer.from([0x83, 0x80, 0, 0, 0, 0]), // reserved opcode
  Buffer.from([0x81, 0]), // unmasked
  Buffer.from([0x09, 0x80, 0, 0, 0, 0]), // fragmented ping
  Buffer.from([0x89, 0xfe, 0, 126, 0, 0, 0, 0]), // oversized control
  Buffer.from([0x81, 0xfe, 0, 5, 0, 0, 0, 0]), // noncanonical 16-bit length
  Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]), // noncanonical 64-bit
  Buffer.from([0x81, 0xff, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // illegal length
  frame("{}", { opcode: 0 }), // orphan continuation
  Buffer.concat([frame("{", { fin: false }), frame("{}")]), // interleaved data
  frame(Buffer.concat([Buffer.from('{"padding":"'), Buffer.from([0xc0, 0xaf]), Buffer.from('"}')])),
])("rejects invalid wire input instead of laundering it during reframing (%j)", bytes => {
  expect(() => [...new CodexWebSocketInput().receive(bytes)]).toThrow();
});

it("forwards close promptly during a discarded message and releases its state", () => {
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 20 });
  [...decoder.receive(frame('{"padding":"' + 'A'.repeat(100), { fin: false }))];
  const events = [...decoder.receive(frame(Buffer.from([3, 232]), { opcode: 8 }))];
  expect(wire(events)).toEqual(frame(Buffer.from([3, 232]), { opcode: 8, mask: Buffer.alloc(4) }));
  decoder.finish();
  expect(decoder.retainedBytes).toBe(0);
});

it.each([frame("{}").subarray(0, 1), frame("{}").subarray(0, 6), frame("{", { fin: false })])("rejects truncated framing at EOF", bytes => {
  const decoder = new CodexWebSocketInput();
  [...decoder.receive(bytes)];
  expect(() => decoder.finish()).toThrow("incomplete");
  decoder.close();
  expect(decoder.retainedBytes).toBe(0);
});

it("bounds fragmented input even when its payload consists only of empty frames", () => {
  const decoder = new CodexWebSocketInput();
  [...decoder.receive(frame("", { fin: false }))];
  for (let index = 1; index < 16384; index++) [...decoder.receive(frame("", { opcode: 0, fin: false }))];
  expect(() => [...decoder.receive(frame("", { opcode: 0 }))]).toThrow("fragment limit");
  decoder.close();
  expect(decoder.retainedBytes).toBe(0);
});

it("does not retain long keys, values or numeric tokens when discarding a request", () => {
  const decoder = new CodexWebSocketInput({ maxEncodedBytes: 10 });
  const text = '{"' + 'k'.repeat(100_000) + '":"' + 'v'.repeat(100_000) + '","number":' + '1'.repeat(100_000) + ',"method":"fs/writeFile","id":"final"}';
  const events = [...decoder.receive(frame(text))];
  expect(events).toEqual([{ type: "oversize", request: { id: "final", method: "fs/writeFile" }, encodedBytes: text.length }]);
  expect(decoder.retainedBytes).toBe(0);
  expect(decoder.retainedChunks).toBe(0);
});

it("discards a valid upload above the former 128 MiB envelope with a 64 MiB JS heap and constant retained state", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const input = new URL("../../helpers/codex-websocket-input.mjs", import.meta.url).href;
  const script = `
    import { CodexWebSocketInput } from ${JSON.stringify(input)};
    const decoder = new CodexWebSocketInput();
    const prefix = Buffer.from('{"params":{"dataBase64":"');
    const suffix = Buffer.from('"},"method":"fs/writeFile","id":"late-identity"}');
    const base64Bytes = 4 * Math.ceil(100 * 1024 * 1024 / 3);
    const encodedBytes = prefix.length + base64Bytes + suffix.length;
    const header = Buffer.alloc(14);
    header[0] = 129; header[1] = 255; header.writeBigUInt64BE(BigInt(encodedBytes), 2);
    const events = [...decoder.receive(header), ...decoder.receive(prefix)];
    const chunk = Buffer.alloc(65536, 'A');
    let peakRetainedBytes = 0;
    for (let remaining = base64Bytes; remaining > 0; remaining -= chunk.length) {
      events.push(...decoder.receive(chunk.subarray(0, Math.min(remaining, chunk.length))));
      peakRetainedBytes = Math.max(peakRetainedBytes, decoder.retainedBytes);
    }
    events.push(...decoder.receive(suffix));
    decoder.finish();
    process.stdout.write(JSON.stringify({ events, peakRetainedBytes, maxRssKiB: process.resourceUsage().maxRSS }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--max-old-space-size=64", "--input-type=module", "-e", script], { timeout: 15_000, maxBuffer: 4096 });
  const result = JSON.parse(stdout);
  expect(result.peakRetainedBytes).toBe(0);
  expect(result.events).toEqual([{ type: "oversize", request: { method: "fs/writeFile", id: "late-identity" }, encodedBytes: 139810209 }]);
}, 20_000);
