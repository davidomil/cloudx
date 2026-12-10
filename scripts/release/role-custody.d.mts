import type { Socket } from "node:net";
import type { InstallationState } from "./journal.mjs";
import type { RoleAllocation } from "./role-launches.mjs";
export class RoleCustodyChannel {
  constructor(socket: Socket);
  fault: Error | null;
  socket: Socket;
  static assertHandle(handle: unknown): asserts handle is Socket;
  listen(
    handler: (message: any) => unknown | Promise<unknown>,
    assertResponseCurrent?: () => void,
  ): void;
  request(message: Record<string, unknown>): Promise<any>;
}
export function assertCustodyOffer(
  state: InstallationState,
  allocation: RoleAllocation,
  transferId: string,
  stage: string,
): {
  transferId: string;
  stage: string;
  allocationDigest: string;
  nonce: string;
  fromHostInstanceId: string;
  toHostInstanceId: string;
};
