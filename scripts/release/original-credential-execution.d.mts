import type { CredentialExecution, CredentialEnvironmentFile } from "./credential-mutations.mjs";
import type { SettlementExecution } from "./completion-proof.mjs";
export interface CredentialExecutionDirectory {
  device: string;
  inode: string;
  uid: number;
  mode: number;
}
export interface CredentialExecutionReceipt {
  pid: number;
  executionId: string;
  bootId: string;
  pidNamespace: string;
  started: string;
}
export interface CredentialExecutionProof {
  ready: CredentialExecutionReceipt;
  complete: CredentialExecutionReceipt & { exitCode: number; signal?: number };
  receiptDigest: string;
}
export class OriginalCredentialExecution {
  #private;
  private constructor();
  static reserve(dataDir: string, execution: Pick<SettlementExecution, "bootId" | "pidNamespace">): Promise<OriginalCredentialExecution>;
  binding(): CredentialExecution;
  describeDirectory(): Promise<Readonly<CredentialExecutionDirectory>>;
  captureLaunchEnvironment(): Promise<Readonly<CredentialEnvironmentFile>>;
  assertLaunchEnvironmentCurrent(): Promise<void>;
  readLaunchEnvironment(): Promise<Record<string, string>>;
  observe(): Promise<CredentialExecutionProof>;
}
