import type { DependencyLease, InstallationState, ReleaseJournal } from "./journal.mjs";
import type { ApplicationConsumerReference, ApplicationRequestBinding } from "./application-request.mjs";

export interface ApplicationDependencyRequest {
  binding: Readonly<ApplicationRequestBinding>;
  components: readonly string[];
}
export type ApplicationSessionConsumer = Extract<ApplicationConsumerReference, { kind: "session" }>;
export interface ApplicationSessionDependency {
  consumer: ApplicationSessionConsumer;
  components: readonly string[];
}
export interface AccountDeletionMutation {
  mutationId: string;
  accountId: string;
  storeId: string;
  lifecycleInstanceId: string;
}
export type AccountDeletionCommand =
  | { kind: "begin-account-deletion"; mutation: AccountDeletionMutation; before: string }
  | { kind: "settle-account-deletion"; mutation: AccountDeletionMutation; before: string; checkpoint: { documentDigest: string; effectDigest: string } };
export interface AccountDeletionResult {
  mutationId: string;
  stage: "begun" | "settled";
}
export type ApplicationDependencyCommand =
  | { kind: "reserve-session"; request: ApplicationDependencyRequest; receiver: ApplicationSessionConsumer }
  | { kind: "cancel-unstarted-session"; request: ApplicationDependencyRequest; receiver: ApplicationSessionDependency }
  | { kind: "receive-socket"; receiver: ApplicationDependencyRequest;
      consumer: Extract<ApplicationConsumerReference, { kind: "socket" }>;
      sender: ApplicationDependencyRequest | null; session: ApplicationSessionDependency | null };
export interface ApplicationDependencyReservation {
  leaseId: string;
  components: string[];
}
export type OriginalApplicationDependencyCommand = ApplicationDependencyCommand | AccountDeletionCommand;
export type ApplicationDependencyResult = ApplicationDependencyReservation | undefined;
export function readApplicationDependencyCommand(value: unknown): OriginalApplicationDependencyCommand;
export function assertApplicationDependencyRequest(state: InstallationState, validatedRequest: ApplicationDependencyRequest): DependencyLease;
export function assertApplicationSessionDependency(state: InstallationState, receiver: ApplicationSessionDependency): DependencyLease;
export class ApplicationDependencies {
  #private;
  constructor(journal: Pick<ReleaseJournal, "withTransaction">);
  assertJournal(journal: Pick<ReleaseJournal, "withTransaction">): void;
  apply(command: Extract<ApplicationDependencyCommand, { kind: "reserve-session" }>): Promise<ApplicationDependencyReservation>;
  apply(command: Extract<ApplicationDependencyCommand, { kind: "cancel-unstarted-session" }>): Promise<never>;
  apply(command: ApplicationDependencyCommand): Promise<ApplicationDependencyResult>;
}
