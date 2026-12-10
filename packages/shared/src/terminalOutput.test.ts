import { describe, expect, it } from "vitest";
import { parseTerminalOutputMessage } from "./terminalOutput.js";

const binding = { tabId: "shell", sessionAllocationId: "session", attachmentId: "attachment", connectionId: "connection" };
const attached = { ...binding, type: "attached", sequence: 0, resumeIdentity: null };

describe("terminal output contract", () => {
  it.each([
    attached,
    { ...attached, resumeIdentity: { brokerInstanceId: "original-broker", allocationId: "original-native-allocation" } },
    { ...binding, type: "screen", sequence: 1, data: "", cols: 120, rows: 40 },
    { ...binding, type: "data", sequence: 2, data: "live output" },
    { ...binding, type: "data", sequence: 3, data: "" }
  ])("reads the complete original attachment envelope for $type", message => {
    expect(parseTerminalOutputMessage(JSON.stringify(message))).toEqual(message);
  });

  it.each([
    null,
    "invalid JSON",
    "[]",
    JSON.stringify({ type: "data", data: "legacy output" }),
    JSON.stringify({ ...binding, type: "attached", sequence: 0 }),
    ...["tabId", "sessionAllocationId", "attachmentId", "connectionId"].map(field => JSON.stringify({ ...attached, [field]: "" })),
    ...[{}, { brokerInstanceId: "broker" }, { allocationId: "allocation" }, { brokerInstanceId: "", allocationId: "allocation" },
      { brokerInstanceId: "broker", allocationId: "" }, { brokerInstanceId: "broker", allocationId: "allocation", nonce: "not-a-resume-identity" },
      { brokerInstanceId: "b".repeat(129), allocationId: "allocation" }, "broker", []]
      .map(resumeIdentity => JSON.stringify({ ...attached, resumeIdentity })),
    JSON.stringify({ ...attached, sequence: 1 }),
    JSON.stringify({ ...binding, type: "data", sequence: 0, data: "live output" }),
    JSON.stringify({ ...binding, type: "data", sequence: 1.5, data: "live output" }),
    JSON.stringify({ ...binding, type: "data", sequence: Number.MAX_SAFE_INTEGER + 1, data: "live output" }),
    JSON.stringify({ ...binding, type: "data", sequence: 1, data: 7 }),
    JSON.stringify({ ...binding, type: "screen", sequence: 1, data: "", cols: 0, rows: 24 }),
    JSON.stringify({ ...binding, type: "screen", sequence: 1, data: "", cols: 80, rows: 10_001 }),
    JSON.stringify({ ...binding, type: "unknown", sequence: 1, data: "live output" })
  ])("rejects a malformed or incomplete output contract: %j", message => {
    expect(parseTerminalOutputMessage(message)).toBeUndefined();
  });
});
