import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

interface DomainBinding {
  domainId: string;
  ownerInstanceId: string;
  generation: string;
}

interface AcceptedCall {
  active: boolean;
}

/** Tracks local call lifetime only. This is never an exclusive writer receipt. */
export class LifecycleDomainAdmission {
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
    if (this.closureAttemptId && !this.context.getStore()?.active)
      throw Object.assign(
        new Error(`Lifecycle ${this.binding.domainId} admission is closed.`),
        { statusCode: 503 },
      );
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.assertOpen();
    } catch (error) {
      return Promise.reject(error);
    }
    const call = { active: true };
    const result = this.context.run(call, () =>
      Promise.resolve().then(operation),
    );
    this.pending.add(result);
    const settled = () => {
      call.active = false;
      this.pending.delete(result);
    };
    void result.then(settled, settled);
    return result;
  }

  close(): void {
    this.closureAttemptId ??= randomUUID();
  }

  async drain(): Promise<void> {
    if (this.context.getStore()?.active)
      throw new Error(
        "Cannot drain a lifecycle domain from its accepted work.",
      );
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
