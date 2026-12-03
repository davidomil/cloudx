import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";

const { CodexBridgeInput, attachmentSizeError, MAX_ENCODED_INPUT_BYTES, MAX_PENDING_INPUT_BYTES } = await import(new URL("../../helpers/codex-bridge-input.mjs", import.meta.url).href);

it.each([4_873_877, 9_460_174])("accepts a measured %i-byte original including base64 and JSON", bytes => {
  const request = { id: "tui-fs-1", method: "fs/writeFile", params: { path: "/tmp/goal.png", dataBase64: Buffer.alloc(bytes).toString("base64") } };
  const encodedBytes = Buffer.byteLength(JSON.stringify(request));
  expect(encodedBytes).toBe(4 * Math.ceil(bytes / 3) + 91);
  expect(attachmentSizeError(request, encodedBytes)).toBeUndefined();
});

it.each([-1, 0, 1])("counts exact UTF-8 JSON boundaries at the encoded budget %+i", offset => {
  const request = { id: 0, method: "fs/writeFile", params: { path: "/tmp/🙂.png", dataBase64: "YQ==" }, padding: "" };
  request.padding = " ".repeat(MAX_ENCODED_INPUT_BYTES + offset - Buffer.byteLength(JSON.stringify(request)));
  const bytes = Buffer.byteLength(JSON.stringify(request));
  expect(bytes).toBe(MAX_ENCODED_INPUT_BYTES + offset);
  const error = attachmentSizeError(request, bytes);
  if (offset <= 0) expect(error).toBeUndefined();
  else {
    expect(error).toMatchObject({ code: -32602, data: { encodedBytes: bytes, maxEncodedBytes: MAX_ENCODED_INPUT_BYTES } });
    expect(error.message).toContain("press Up");
    expect(JSON.stringify(error)).not.toContain("🙂");
  }
});

it.each([{ method: "turn/start", id: 1 }, { method: "fs/writeFile" }, { method: "fs/writeFile", id: "x".repeat(257) }])("fails closed on oversized non-upload or invalid request identity: %j", message => {
  expect(() => attachmentSizeError(message, MAX_ENCODED_INPUT_BYTES + 1)).toThrow("32 MiB");
});

function connection() {
  const socket = { pause: vi.fn(), resume: vi.fn() };
  const stdin = Object.assign(new EventEmitter(), { writableLength: 0, write: vi.fn().mockReturnValue(true) });
  return { socket, stdin, input: new CodexBridgeInput(socket) };
}

it("queues handoff input and drains slow native stdin in order before resuming the socket", () => {
  const { socket, stdin, input } = connection();
  input.write("first\n");
  input.write("second\n");
  expect(socket.pause).toHaveBeenCalled();
  stdin.write.mockReturnValueOnce(false);
  input.attach(stdin);
  expect(stdin.write.mock.calls).toEqual([["first\n"]]);
  expect(socket.resume).not.toHaveBeenCalled();
  input.write("third\n");
  stdin.emit("drain");
  expect(stdin.write.mock.calls).toEqual([["first\n"], ["second\n"], ["third\n"]]);
  expect(socket.resume).toHaveBeenCalledOnce();
  expect(input.pendingBytes).toBe(0);
});

it("bounds combined stdin pressure and handoff bytes without dropping accepted input", () => {
  const { stdin, input } = connection();
  const line = "x".repeat(MAX_ENCODED_INPUT_BYTES) + "\n";
  input.write(line);
  expect(() => input.write(line)).toThrow("64 MiB");
  stdin.writableLength = MAX_PENDING_INPUT_BYTES - line.length + 1;
  stdin.write.mockReturnValue(false);
  input.attach(stdin);
  expect(() => input.write(line)).toThrow("64 MiB");
  expect(stdin.write).toHaveBeenCalledExactlyOnceWith(line);
});

it("admits the exact pending byte budget and rejects one extra byte", () => {
  const { input } = connection();
  input.write("x".repeat(MAX_ENCODED_INPUT_BYTES));
  input.write("x".repeat(MAX_ENCODED_INPUT_BYTES));
  expect(input.pendingBytes).toBe(MAX_PENDING_INPUT_BYTES);
  expect(() => input.write("\n")).toThrow("64 MiB");
});

it("bounds tiny queued requests and transformed request sizes", () => {
  const { input } = connection();
  for (let index = 0; index < 64; index++) input.write("\n");
  expect(() => input.write("\n")).toThrow("64 message");
  expect(() => connection().input.write("x".repeat(MAX_ENCODED_INPUT_BYTES + 2))).toThrow("32 MiB");
});

it("releases queued input and drain listeners on close without resuming a retired connection", () => {
  const { socket, stdin, input } = connection();
  stdin.write.mockReturnValue(false);
  input.attach(stdin);
  socket.resume.mockClear();
  input.write("first\n");
  input.write("second\n");
  input.close();
  stdin.emit("drain");
  input.write("closed\n");
  expect(stdin.listenerCount("drain")).toBe(0);
  expect(stdin.write).toHaveBeenCalledExactlyOnceWith("first\n");
  expect(socket.resume).not.toHaveBeenCalled();
  expect(input.pendingBytes).toBe(0);
});
