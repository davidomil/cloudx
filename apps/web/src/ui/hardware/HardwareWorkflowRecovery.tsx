import { useEffect, useState } from "react";
import type { HardwareStateView } from "@cloudx/shared";
import { getHardwareState } from "../../hardwareApi.js";
import { HardwareNodeRecovery } from "./HardwareNodeRecovery.js";
import { reservationStateLabel } from "./hardwareModel.js";
import "./hardware-workflow-recovery.css";

interface RecoveryObservation {
  scope: string;
  state?: HardwareStateView;
  error?: string;
}

/** Project Hardware authority into the exact owning execution without changing tab state. */
export function HardwareWorkflowRecovery({
  tabId,
  executionId,
  active,
}: {
  tabId: string;
  executionId?: string;
  active: boolean;
}) {
  const scope = JSON.stringify([tabId, executionId]);
  const [observation, setObservation] = useState<RecoveryObservation>();

  useEffect(() => {
    if (!active || !executionId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout>;
    let request: AbortController;
    const unavailable = (error: string, state?: HardwareStateView) => {
      if (!disposed)
        setObservation((current) => ({
          scope,
          state:
            (current?.scope === scope ? current.state : undefined) ?? state,
          error,
        }));
    };
    const read = async () => {
      request = new AbortController();
      let timedOut = false;
      deadline = setTimeout(() => {
        timedOut = true;
        request.abort();
        unavailable(
          "Hardware recovery observation exceeded its 10-second deadline. The last confirmed recovery remains shown.",
        );
      }, 10_000);
      try {
        const state = await getHardwareState(request.signal);
        if (!disposed && !request.signal.aborted) {
          if (state.readiness.state === "unavailable")
            unavailable(
              state.readiness.reason ?? "Hardware state cannot be read.",
              state,
            );
          else setObservation({ scope, state });
        }
      } catch (cause) {
        if (!timedOut)
          unavailable(cause instanceof Error ? cause.message : String(cause));
      } finally {
        clearTimeout(deadline);
        if (!disposed) timer = setTimeout(() => void read(), 5000);
      }
    };
    void read();
    return () => {
      disposed = true;
      request.abort();
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [tabId, executionId, active, scope]);

  const state = observation?.scope === scope ? observation.state : undefined;
  const reservations =
    state?.reservations.filter(
      (reservation) =>
        reservation.recovery &&
        reservation.owner.kind === "agent" &&
        reservation.owner.tabId === tabId &&
        reservation.owner.executionId === executionId,
    ) ?? [];
  const error = observation?.scope === scope ? observation.error : undefined;
  if (!active || !executionId || (!reservations.length && !error)) return null;
  return (
    <aside
      className="hardware-workflow-recovery"
      aria-label="Workflow hardware recovery"
      tabIndex={0}
    >
      {error ? (
        <p role="alert">Hardware recovery state is unavailable: {error}</p>
      ) : null}
      {error && reservations.length ? (
        <p>Last confirmed recovery; may be stale.</p>
      ) : null}
      {state &&
        reservations.map((reservation) => {
          const node =
            state.items.find(
              (summary) => summary.item.id === reservation.hardwareId,
            )?.item.name ?? reservation.hardwareId;
          return (
            <details
              className="hardware-workflow-node"
              key={`${reservation.reservationId}:${reservation.generation}`}
            >
              <summary>
                {reservationStateLabel(reservation)} · {node} ·{" "}
                {reservation.recovery!.reason}
              </summary>
              <HardwareNodeRecovery reservation={reservation} state={state} />
            </details>
          );
        })}
    </aside>
  );
}
