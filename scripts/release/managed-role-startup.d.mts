import type { RoleAllocation } from "./role-launches.mjs";
import type { SettlementExecution } from "./completion-proof.mjs";
import type { OriginalBrokerCredentialPrograms, PendingBrokerCredentialPrograms } from "./original-broker-credential-programs.mjs";
import type { ManagedRoleScopeRecord } from "./managed-role-placement.mjs";

export class ManagedRoleStartup {
  #private;
  private constructor();
  static capture(): ManagedRoleStartup;
  receive(): Promise<Readonly<{ allocation: RoleAllocation & { placement: ManagedRoleScopeRecord }; execution: SettlementExecution & { pid: number; identity: string } }>>;
  assertOriginal(): void;
  assertCurrent(): Promise<void>;
  assertBrokerReception(reception: PendingBrokerCredentialPrograms, frame: unknown): void;
  originalBrokerPrograms(): OriginalBrokerCredentialPrograms;
  close(): void;
}
