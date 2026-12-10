export const terminalOutputProtocol = 2;

export interface TerminalOutputBinding {
  tabId: string;
  sessionAllocationId: string;
  attachmentId: string;
  connectionId: string;
}

export interface TerminalResumeIdentity {
  readonly brokerInstanceId: string;
  readonly allocationId: string;
}

export type TerminalOutputMessage = TerminalOutputBinding & (
  | { type: "attached"; sequence: 0; resumeIdentity: TerminalResumeIdentity | null }
  | { type: "screen"; sequence: number; data: string; cols: number; rows: number }
  | { type: "data"; sequence: number; data: string }
);

export function parseTerminalOutputMessage(data: unknown): TerminalOutputMessage | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const value = JSON.parse(data) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const message = value as Record<string, unknown>;
    if (typeof message.tabId !== "string" || !message.tabId ||
      typeof message.sessionAllocationId !== "string" || !message.sessionAllocationId ||
      typeof message.attachmentId !== "string" || !message.attachmentId ||
      typeof message.connectionId !== "string" || !message.connectionId ||
      typeof message.sequence !== "number" || !Number.isSafeInteger(message.sequence)) return undefined;
    const binding = { tabId: message.tabId, sessionAllocationId: message.sessionAllocationId, attachmentId: message.attachmentId, connectionId: message.connectionId };
    if (message.type === "attached" && message.sequence === 0) {
      const resumeIdentity = readTerminalResumeIdentity(message.resumeIdentity);
      return resumeIdentity === undefined ? undefined : { ...binding, type: "attached", sequence: 0, resumeIdentity };
    }
    if (message.sequence <= 0 || typeof message.data !== "string") return undefined;
    if (message.type === "data") return { ...binding, type: "data", sequence: message.sequence, data: message.data };
    if (message.type === "screen" && terminalDimension(message.cols) && terminalDimension(message.rows))
      return { ...binding, type: "screen", sequence: message.sequence, data: message.data, cols: message.cols, rows: message.rows };
    return undefined;
  } catch {
    return undefined;
  }
}

function readTerminalResumeIdentity(value: unknown): TerminalResumeIdentity | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join() !== "allocationId,brokerInstanceId") return undefined;
  const identity = value as Record<string, unknown>;
  if (![identity.brokerInstanceId, identity.allocationId].every(field => typeof field === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(field))) return undefined;
  return Object.freeze({ brokerInstanceId: identity.brokerInstanceId as string, allocationId: identity.allocationId as string });
}

function terminalDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 10_000;
}
