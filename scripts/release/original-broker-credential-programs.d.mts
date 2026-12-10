import type { RoleAllocation } from "./role-launches.mjs";
import type { CredentialExecution } from "./credential-mutations.mjs";
import type { CredentialProgramDescription, OriginalCredentialProgram } from "./original-credential-program.mjs";
import type { ManagedRoleStartup } from "./managed-role-startup.mjs";

export interface ManagedCredentialSpawnOptions {
  cwd: string;
  cols: number;
  rows: number;
  sessionId: string;
  execution: CredentialExecution;
  env?: never;
  managedCredential: { schema: 1; mutationId: string; program: CredentialProgramDescription };
}
export function isManagedCredentialSpawnOptions(value: unknown): value is ManagedCredentialSpawnOptions;

export class PendingBrokerCredentialPrograms {
  #private;
  private constructor();
  static capture(): PendingBrokerCredentialPrograms;
  receive(frame: unknown, startup: ManagedRoleStartup): Promise<OriginalBrokerCredentialPrograms>;
  close(): void;
}

export class OriginalBrokerCredentialPrograms {
  #private;
  private constructor();
  assertOriginal(): void;
  assertAllocation(allocation: RoleAllocation): void;
  assertUnmanaged(options: { cwd: string; execution?: unknown }): void;
  prepare(brokerInstanceId: string, command: string, args: readonly string[], options: ManagedCredentialSpawnOptions): Promise<OriginalCredentialProgram>;
  assertCurrent(program: OriginalCredentialProgram): Promise<void>;
  launchEnvironment(program: OriginalCredentialProgram): Promise<Record<string, string>>;
}
