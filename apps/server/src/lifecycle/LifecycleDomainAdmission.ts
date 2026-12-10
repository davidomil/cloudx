import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { ApplicationRequests } from "./ApplicationRequests.js";

interface DomainBinding {
  domainId: string;
  ownerInstanceId: string;
  generation: string;
}

interface AcceptedCall {
  active: boolean;
  parent?: AcceptedCall;
}

export class LifecycleAdmissionClosedError extends Error {
  readonly statusCode = 503;

  constructor(domainId: string) {
    super(`Lifecycle ${domainId} admission is closed.`);
    this.name = "LifecycleAdmissionClosedError";
  }
}

/** Tracks local call lifetime only. This is never an exclusive writer receipt. */
export class LifecycleDomainAdmission {
  private static readonly acceptedContext =
    new AsyncLocalStorage<AcceptedCall>();
  private readonly binding: Readonly<DomainBinding>;
  private readonly context = new AsyncLocalStorage<AcceptedCall>();
  private readonly pending = new Set<Promise<unknown>>();
  private closureAttemptId?: string;

  constructor(binding: DomainBinding) {
    const { domainId, ownerInstanceId, generation } = binding;
    for (const value of [domainId, ownerInstanceId, generation]) {
      if (
        typeof value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value)
      )
        throw new Error(
          "A bounded lifecycle domain and owner binding is required.",
        );
    }
    this.binding = Object.freeze({ domainId, ownerInstanceId, generation });
  }

  assertOpen(): void {
    if (!this.closureAttemptId) return;
    const domainCall = this.context.getStore();
    // An expired inner scope cannot reuse an outer domain reservation.
    for (
      let call = LifecycleDomainAdmission.acceptedContext.getStore();
      call?.active;
      call = call.parent
    ) {
      if (call === domainCall) return;
    }
    throw new LifecycleAdmissionClosedError(this.binding.domainId);
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    return LifecycleDomainAdmission.runAll([this], operation);
  }

  static runAll<T>(
    domains: readonly LifecycleDomainAdmission[],
    operation: () => Promise<T>,
  ): Promise<T> {
    let participants: LifecycleDomainAdmission[];
    try {
      if (
        !Array.isArray(domains) ||
        !domains.length ||
        domains.some((domain) => !(domain instanceof LifecycleDomainAdmission))
      )
        throw new Error("A nonempty set of lifecycle domains is required.");
      participants = [...domains];
      const binding = participants[0]!.binding;
      const ids = new Set<string>();
      for (const domain of participants) {
        if (
          ids.has(domain.binding.domainId) ||
          domain.binding.ownerInstanceId !== binding.ownerInstanceId ||
          domain.binding.generation !== binding.generation
        )
          throw new Error(
            "Lifecycle domains must be unique and have the same owner and generation.",
          );
        ids.add(domain.binding.domainId);
      }
      for (const domain of participants) domain.assertOpen();
    } catch (error) {
      return Promise.reject(error);
    }
    const call = {
      active: true,
      parent: LifecycleDomainAdmission.acceptedContext.getStore(),
    };
    const enter = (index: number): Promise<T> =>
      index === participants.length
        ? LifecycleDomainAdmission.acceptedContext.run(call, () =>
            Promise.resolve().then(operation),
          )
        : participants[index]!.context.run(call, () => enter(index + 1));
    const result = ApplicationRequests.trackDomains(participants, () => enter(0));
    for (const domain of participants) domain.pending.add(result);
    const settled = () => {
      call.active = false;
      for (const domain of participants) domain.pending.delete(result);
    };
    void result.then(settled, settled);
    return result;
  }

  static assertControlAllowed(): void {
    for (
      let call = LifecycleDomainAdmission.acceptedContext.getStore();
      call;
      call = call.parent
    ) {
      if (call.active)
        throw Object.assign(
          new Error(
            "Cannot close or drain lifecycle admission from accepted work.",
          ),
          { statusCode: 409 },
        );
    }
  }

  close(): void {
    LifecycleDomainAdmission.assertControlAllowed();
    this.closureAttemptId ??= randomUUID();
  }

  async drain(): Promise<void> {
    LifecycleDomainAdmission.assertControlAllowed();
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  snapshot() {
    return Object.freeze({
      ...this.binding,
      admission: this.closureAttemptId
        ? ("closed" as const)
        : ("open" as const),
      closureAttemptId: this.closureAttemptId,
      pending: this.pending.size,
    });
  }
}
