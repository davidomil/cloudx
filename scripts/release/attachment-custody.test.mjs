import { describe, expect, it } from "vitest";
import {
  assertOriginalAttachmentJoins,
  isOriginalTerminalAttachment,
  sameOriginalTerminalAttachment,
} from "./attachment-custody.mjs";

function fixture() {
  const execution = {
    executionId: "execution",
    directory: "/owned/execution",
    bootId: "boot",
    pidNamespace: "namespace",
    owner: { workerId: "worker", attemptId: "attempt", tabId: "tab" },
  };
  const terminal = {
    brokerInstanceId: "broker",
    sessionId: "tab",
    allocationId: "allocation",
    attachmentId: "connection",
    revision: 2,
    clientId: "client",
    requestId: "request",
    nonce: "nonce",
    execution,
  };
  const broker = {
    brokerInstanceId: "broker",
    revision: 3,
    stopping: false,
    allocations: [
      {
        sessionId: "tab",
        allocationId: "allocation",
        revision: 3,
        state: "open",
        execution,
        attachments: [{ ...terminal, acknowledged: true }],
      },
    ],
  };
  const sessions = {
    instanceId: "sessions",
    revision: 4,
    lifecycle: {
      domainId: "session-domain",
      ownerInstanceId: "lifecycle",
      generation: "generation",
    },
    sessions: [{ tabId: "tab", sessionId: "original-session", terminal }],
    attachments: [
      {
        attachmentId: "browser-connection",
        tabId: "tab",
        sessionId: "original-session",
        terminal,
      },
    ],
  };
  return JSON.parse(JSON.stringify({ sessions, broker }));
}

it("joins a nonempty original broker, acknowledged client, lifecycle session and browser subscription", () => {
  const { sessions, broker } = fixture();
  const before = JSON.stringify({ sessions, broker });
  expect(() => assertOriginalAttachmentJoins(sessions, broker)).not.toThrow();
  expect(JSON.stringify({ sessions, broker })).toBe(before);
});

it("accepts original sessions retained without an active browser subscription", () => {
  const { sessions, broker } = fixture();
  sessions.attachments = [];
  expect(() => assertOriginalAttachmentJoins(sessions, broker)).not.toThrow();
});

it("accepts multiple original browser subscriptions to the same exact session/client", () => {
  const { sessions, broker } = fixture();
  sessions.attachments.push({
    ...sessions.attachments[0],
    attachmentId: "another-browser",
  });
  expect(() => assertOriginalAttachmentJoins(sessions, broker)).not.toThrow();
});

it("compares execution facts independently of serialization key order", () => {
  const { sessions } = fixture();
  const original = sessions.sessions[0].terminal;
  const reordered = {
    ...original,
    execution: Object.fromEntries(Object.entries(original.execution).reverse()),
  };
  expect(sameOriginalTerminalAttachment(original, reordered)).toBe(true);
});

describe("strict original joins", () => {
  it.each([
    [
      "unacknowledged ready",
      ({ broker }) => {
        broker.allocations[0].attachments[0].acknowledged = false;
      },
    ],
    [
      "missing broker tuple",
      ({ sessions }) => {
        sessions.sessions[0].terminal = null;
      },
    ],
    [
      "missing native execution",
      ({ broker }) => {
        broker.allocations[0].execution = null;
      },
    ],
    [
      "foreign execution",
      ({ broker }) => {
        broker.allocations[0].execution.executionId = "foreign";
      },
    ],
    [
      "same-count allocation replacement",
      ({ broker }) => {
        broker.allocations[0].allocationId = "replacement";
      },
    ],
    [
      "same-count original client replacement",
      ({ sessions }) => {
        sessions.sessions[0].terminal.clientId = "replacement";
      },
    ],
    [
      "nonce drift",
      ({ sessions }) => {
        sessions.sessions[0].terminal.nonce = "replacement";
      },
    ],
    [
      "request replay",
      ({ broker }) => {
        broker.allocations[0].attachments.push(
          structuredClone(broker.allocations[0].attachments[0]),
        );
      },
    ],
    [
      "duplicate session",
      ({ sessions }) => {
        sessions.sessions.push(structuredClone(sessions.sessions[0]));
      },
    ],
    [
      "foreign original session",
      ({ sessions }) => {
        sessions.attachments[0].sessionId = "replacement";
      },
    ],
    [
      "duplicate browser subscription",
      ({ sessions }) => {
        sessions.attachments.push(structuredClone(sessions.attachments[0]));
      },
    ],
    [
      "unjoined original broker client",
      ({ sessions }) => {
        sessions.sessions = [];
        sessions.attachments = [];
      },
    ],
    [
      "foreign execution owner",
      ({ sessions }) => {
        sessions.sessions[0].terminal.execution.owner.tabId = "foreign";
      },
    ],
    [
      "pending producer",
      ({ broker }) => {
        broker.allocations[0].state = "starting";
      },
    ],
    [
      "terminating producer",
      ({ broker }) => {
        broker.allocations[0].state = "terminating";
      },
    ],
    [
      "unknown broker state",
      ({ broker }) => {
        broker.stopping = true;
      },
    ],
    [
      "excess browser subscriptions",
      ({ sessions }) => {
        sessions.attachments = Array.from({ length: 2049 }, (_, n) => ({
          ...sessions.attachments[0],
          attachmentId: `browser-${n}`,
        }));
      },
    ],
    [
      "unbounded tuple",
      ({ sessions }) => {
        sessions.sessions[0].terminal.nonce = "x".repeat(129);
      },
    ],
    [
      "extra serialized authority",
      ({ sessions }) => {
        sessions.sessions[0].terminal.ready = true;
      },
    ],
  ])("refuses %s", (_name, change) => {
    const value = fixture();
    change(value);
    expect(() =>
      assertOriginalAttachmentJoins(value.sessions, value.broker),
    ).toThrow();
  });
});

it("checks complete exact attachment fields without accepting caller authority labels", () => {
  const { sessions } = fixture();
  const original = sessions.sessions[0].terminal;
  expect(isOriginalTerminalAttachment(original)).toBe(true);
  expect(
    isOriginalTerminalAttachment({ ...original, acknowledged: true }),
  ).toBe(false);
  expect(isOriginalTerminalAttachment({ ...original, revision: -1 })).toBe(
    false,
  );
  expect(
    isOriginalTerminalAttachment({
      ...original,
      execution: { ...original.execution, env: { TOKEN: "private" } },
    }),
  ).toBe(false);
});
