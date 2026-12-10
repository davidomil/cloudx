import type { WebSocketRoute } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type {
  TerminalOutputBinding,
  TerminalOutputMessage,
  TerminalResumeIdentity,
} from "../../../packages/shared/src/terminalOutput.js";

interface TerminalFixtureAttachment {
  sessionAllocationId: string;
  attachmentId: string;
  resumeIdentity: TerminalResumeIdentity | null;
}

export class TerminalOutputFixture {
  private readonly binding: TerminalOutputBinding;
  private sequence = 0;

  constructor(
    private readonly socket: Pick<WebSocketRoute, "send">,
    tabId: string,
    attachment: TerminalFixtureAttachment = {
      sessionAllocationId: `fixture-session:${tabId}`,
      attachmentId: randomUUID(),
      resumeIdentity: null,
    },
  ) {
    this.binding = {
      tabId,
      sessionAllocationId: attachment.sessionAllocationId,
      attachmentId: attachment.attachmentId,
      connectionId: randomUUID(),
    };
    this.send({
      ...this.binding,
      type: "attached",
      sequence: 0,
      resumeIdentity: attachment.resumeIdentity,
    });
  }

  static attach(
    socket: Pick<WebSocketRoute, "url" | "send">,
    attachment?: TerminalFixtureAttachment,
  ): TerminalOutputFixture {
    const tabId = decodeURIComponent(
      new URL(socket.url()).pathname.split("/").at(-1)!,
    );
    return new TerminalOutputFixture(socket, tabId, attachment);
  }

  data(data: string): void {
    this.send({
      ...this.binding,
      type: "data",
      sequence: ++this.sequence,
      data,
    });
  }

  screen(screen: { data: string; cols: number; rows: number }): void {
    this.send({
      ...this.binding,
      ...screen,
      type: "screen",
      sequence: ++this.sequence,
    });
  }

  private send(message: TerminalOutputMessage): void {
    this.socket.send(JSON.stringify(message));
  }
}
