import { useId, useRef } from "react";
import type { HardwareReservation, HardwareStateView } from "@cloudx/shared";
import { ReceiptView } from "./HardwareControls.js";
import { HardwareOwnerView, type HardwareOwnerProps } from "./HardwareOwner.js";
import { reservationStateLabel } from "./hardwareModel.js";

export function HardwareNodeRecovery({
  reservation,
  state,
  tabs,
  windows,
  onOpenOwner,
}: {
  reservation: HardwareReservation;
  state: HardwareStateView;
} & HardwareOwnerProps) {
  const receiptId = useId();
  const blockedReceiptId = useId();
  const originalDetails = useRef<HTMLDetailsElement>(null);
  const blockedDetails = useRef<HTMLDetailsElement>(null);
  const recovery = reservation.recovery;
  if (!recovery) return null;
  const original = state.receipts.find(
    (receipt) => receipt.runId === recovery.originalRunId,
  );
  const blocked = state.receipts.find(
    (receipt) => receipt.runId === recovery.blockedRunId,
  );
  const node = state.items.find(
    (summary) => summary.item.id === reservation.hardwareId,
  )?.item;
  return (
    <section
      className="hardware-card hardware-node-recovery"
      aria-label="Node recovery"
    >
      <h3 role="status" aria-atomic="true">
        {reservationStateLabel(reservation)}
      </h3>
      {recovery.phase === "checking" ? (
        <p>Checking authenticated managed readiness.</p>
      ) : null}
      <dl className="hardware-recovery-facts">
        <div>
          <dt>Node</dt>
          <dd>{node?.name ?? reservation.hardwareId}</dd>
        </div>
        <div>
          <dt>Reason</dt>
          <dd>{recovery.reason}</dd>
        </div>
        <div>
          <dt>Original operation</dt>
          <dd>
            {original ? (
              <a
                href={`#${receiptId}`}
                onClick={() => {
                  if (originalDetails.current)
                    originalDetails.current.open = true;
                }}
              >
                {original.requestId}
              </a>
            ) : (
              <code>{recovery.originalRunId}</code>
            )}
          </dd>
        </div>
        <div>
          <dt>Original failure</dt>
          <dd>
            {original?.error
              ? `${original.error.code}: ${original.error.message}`
              : original
                ? `The original operation is ${original.state}.`
                : "The original failure receipt is unavailable in this snapshot."}
          </dd>
        </div>
        {recovery.blockedRunId ? (
          <div>
            <dt>Blocked operation</dt>
            <dd>
              {blocked ? (
                <a
                  href={`#${blocked.runId === original?.runId ? receiptId : blockedReceiptId}`}
                  onClick={() => {
                    const details =
                      blocked.runId === original?.runId
                        ? originalDetails.current
                        : blockedDetails.current;
                    if (details) details.open = true;
                  }}
                >
                  {blocked.requestId}
                </a>
              ) : (
                <code>{recovery.blockedRunId}</code>
              )}
              {blocked?.error ? (
                <p>
                  {blocked.error.code}: {blocked.error.message}
                </p>
              ) : null}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Last successful contact</dt>
          <dd>
            {recovery.lastContactAt ? (
              <time dateTime={recovery.lastContactAt}>
                {new Date(recovery.lastContactAt).toLocaleString()}
              </time>
            ) : (
              "No successful contact recorded"
            )}
          </dd>
        </div>
        <div>
          <dt>Next bounded check</dt>
          <dd>
            {recovery.nextCheckAt ? (
              <time dateTime={recovery.nextCheckAt}>
                {new Date(recovery.nextCheckAt).toLocaleString()}
              </time>
            ) : (
              "No automatic check scheduled"
            )}
          </dd>
        </div>
        <div>
          <dt>Current owner</dt>
          <dd>
            <HardwareOwnerView
              owner={reservation.owner}
              tabs={tabs}
              windows={windows}
              onOpenOwner={onOpenOwner}
            />
          </dd>
        </div>
      </dl>
      {recovery.phase === "decision" ? (
        <p>
          Open Requests in the top bar to answer the scoped recovery request.
          Hardware remains held until the decision is applied.
        </p>
      ) : null}
      {original ? (
        <details id={receiptId} ref={originalDetails}>
          <summary>Original operation receipt</summary>
          <ReceiptView receipt={original} />
        </details>
      ) : (
        <p>
          The original operation receipt is unavailable in this snapshot. Its
          outcome is not inferred from node availability.
        </p>
      )}
      {blocked && blocked.runId !== original?.runId ? (
        <details id={blockedReceiptId} ref={blockedDetails}>
          <summary>Blocked operation receipt</summary>
          <ReceiptView receipt={blocked} />
        </details>
      ) : null}
    </section>
  );
}
