import type {
  TerminalBrokerAttachment,
  TerminalExecutionBinding,
} from "@cloudx/plugin-api";
export function isOriginalTerminalExecution(
  value: unknown,
): value is TerminalExecutionBinding;
export function isOriginalTerminalAttachment(
  value: unknown,
): value is TerminalBrokerAttachment;
export function sameOriginalTerminalExecution(
  left: unknown,
  right: unknown,
): boolean;
export function sameOriginalTerminalAttachment(
  left: unknown,
  right: unknown,
): boolean;
export function assertOriginalAttachmentJoins(
  sessions: unknown,
  broker: unknown,
): void;
