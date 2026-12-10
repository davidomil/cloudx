import type { ManagedHostNativeBridge, ManagedSelfScopeObservation, SelfScopeRequest } from "./managed-host-bridge.mjs";
declare const scopeBrand: unique symbol;
export interface OriginalSelfScope extends Readonly<SelfScopeRequest> {
  readonly [scopeBrand]: true;
  readonly id: string;
}
export class NativeSelfScope {
  #private;
  constructor(options?: { bridge?: Pick<ManagedHostNativeBridge, "observeService" | "placeSelfScope" | "observeSelfScope"> });
  enter(request: SelfScopeRequest): Promise<OriginalSelfScope>;
  assertCurrent(grant: OriginalSelfScope): Promise<ManagedSelfScopeObservation>;
}
