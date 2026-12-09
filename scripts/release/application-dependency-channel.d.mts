import type { RoleAllocation } from "./role-launches.mjs";
import type { ApplicationDependencyCommand, ApplicationDependencyReservation, ApplicationDependencyResult } from "./application-dependencies.mjs";

export class OriginalApplicationDependencyClient {
  #private;
  private constructor();
  static receive(allocation: RoleAllocation): OriginalApplicationDependencyClient;
  assertCurrent(): void;
  apply(command: Extract<ApplicationDependencyCommand, { kind: "reserve-session" }>): Promise<ApplicationDependencyReservation>;
  apply(command: ApplicationDependencyCommand): Promise<ApplicationDependencyResult>;
}
