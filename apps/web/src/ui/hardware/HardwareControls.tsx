import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { ControlButton } from "../Control.js";
import { DEFAULT_SSH_ONLINE_CHECK_INTERVAL_MS } from "@cloudx/shared";
import type {
  BashScript,
  HardwareHistoryEntry,
  HardwareSummary,
  OperationReceipt,
  StatusDefinition,
  StatusValue,
} from "@cloudx/shared";
import { reservationStateLabel } from "./hardwareModel.js";

export type HardwareRun = (
  action: string,
  input: Record<string, unknown>,
) => Promise<OperationReceipt | undefined>;

export function HardwareDialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const element = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = element.current!;
    const controls = () =>
      [
        ...dialog.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]',
        ),
      ].filter((control) => !control.closest("[hidden]"));
    (
      dialog.querySelector<HTMLElement>("input,select,textarea") ??
      controls()[0]
    )?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      }
      if (event.key === "Tab") {
        const targets = controls();
        const index = targets.indexOf(document.activeElement as HTMLElement);
        if (!targets.length) event.preventDefault();
        else if (
          index < 0 ||
          (!event.shiftKey && index === targets.length - 1)
        ) {
          event.preventDefault();
          targets[0]?.focus();
        } else if (event.shiftKey && index === 0) {
          event.preventDefault();
          targets.at(-1)?.focus();
        }
      }
    };
    dialog.addEventListener("keydown", keyboard);
    return () => {
      dialog.removeEventListener("keydown", keyboard);
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  return (
    <div className="hardware-modal-backdrop">
      <section
        ref={element}
        className="hardware-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>
          <h2>{title}</h2>
          <ControlButton
            iconOnly
            size="compact"
            aria-label="Close dialog"
            onClick={onClose}
          >
            <X size={16} />
          </ControlButton>
        </header>
        {children}
      </section>
    </div>
  );
}

export function StatusInput({
  label,
  definition,
  value,
  onChange,
  disabled,
}: {
  label: string;
  definition: StatusDefinition;
  value: StatusValue;
  onChange: (value: StatusValue) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      {label}
      {definition.valueType === "boolean" || definition.valueType === "enum" ? (
        <select
          aria-label={label}
          disabled={disabled}
          value={String(value)}
          onChange={(event) =>
            onChange(
              definition.valueType === "boolean"
                ? event.target.value === "true"
                : event.target.value,
            )
          }
        >
          {(definition.valueType === "boolean"
            ? ["true", "false"]
            : (definition.enumValues ?? [])
          ).map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      ) : (
        <input
          aria-label={label}
          disabled={disabled}
          value={String(value)}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </label>
  );
}

export const emptyScript = (): BashScript => ({
  source: "",
  cwd: "/",
  timeoutMs: 30000,
  maxOutputBytes: 65536,
  credentialRefIds: [],
});

export function ScriptFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: BashScript;
  onChange: (value: BashScript) => void;
}) {
  return (
    <div className="hardware-script-fields">
      <label>
        {label}
        <textarea
          aria-label={label}
          className="hardware-code"
          required
          value={value.source}
          onChange={(event) =>
            onChange({ ...value, source: event.target.value })
          }
          rows={3}
          spellCheck={false}
        />
      </label>
      <div className="hardware-form-grid">
        <label>
          Working directory
          <input
            aria-label={`${label} working directory`}
            required
            value={value.cwd}
            placeholder="/srv/lab-hooks"
            onChange={(event) =>
              onChange({ ...value, cwd: event.target.value })
            }
          />
        </label>
        <label>
          Deadline (ms)
          <input
            aria-label={`${label} deadline`}
            type="number"
            required
            min={1}
            max={3600000}
            value={value.timeoutMs}
            onChange={(event) =>
              onChange({ ...value, timeoutMs: Number(event.target.value) })
            }
          />
        </label>
      </div>
      <details className="hardware-script-advanced">
        <summary>{label} execution limits</summary>
        <div className="hardware-form-grid">
          <label>
            Output limit (bytes)
            <input
              aria-label={`${label} output limit`}
              type="number"
              min={1}
              max={1048576}
              required
              value={value.maxOutputBytes}
              onChange={(event) =>
                onChange({
                  ...value,
                  maxOutputBytes: Number(event.target.value),
                })
              }
            />
          </label>
          <label>
            Credential references
            <input
              aria-label={`${label} credential references`}
              value={value.credentialRefIds.join(", ")}
              onChange={(event) =>
                onChange({
                  ...value,
                  credentialRefIds: event.target.value
                    .split(",")
                    .map((value) => value.trim())
                    .filter(Boolean),
                })
              }
              placeholder="Comma-separated reference IDs"
            />
          </label>
        </div>
        <p className="hardware-muted">
          Credential references require a configured host credential resolver.
          Values never travel to this form.
        </p>
      </details>
    </div>
  );
}

export function ReceiptView({ receipt }: { receipt: OperationReceipt }) {
  return (
    <article
      className={`hardware-receipt outcome-${receipt.state}`}
      aria-label="Operation receipt"
    >
      <header>
        <strong>
          {receipt.state === "running" ? "Operation pending" : receipt.state}
        </strong>
        <code>{receipt.requestId}</code>
      </header>
      {receipt.error ? (
        <p role="alert">
          {receipt.error.code}: {receipt.error.message}
        </p>
      ) : null}
      {receipt.outputPruned ? (
        <p className="hardware-muted">
          Output pruned; the original operation will not run again. The{" "}
          {receipt.outputPruned.reason} retention limit removed output at{" "}
          {new Date(receipt.outputPruned.at).toLocaleString()}. The request
          receipt remains recorded.
        </p>
      ) : null}
      {receipt.result ? (
        <pre>{JSON.stringify(receipt.result, null, 2)}</pre>
      ) : null}
      {receipt.reconciliation ? (
        <section aria-label="Verified reconciliation">
          <h4>Verified reconciliation</h4>
          <p>
            Recorded at{" "}
            <time dateTime={receipt.reconciliation.at}>
              {new Date(receipt.reconciliation.at).toLocaleString()}
            </time>
            . The original operation outcome remains {receipt.state}.
          </p>
          <pre>{JSON.stringify(receipt.reconciliation.evidence, null, 2)}</pre>
          {receipt.reconciliation.result ? (
            <pre>{JSON.stringify(receipt.reconciliation.result, null, 2)}</pre>
          ) : null}
        </section>
      ) : null}
      {receipt.resolution ? (
        <section aria-label="Operator acknowledgement">
          <h4>Operator acknowledgement</h4>
          <p>
            The operator accepted possible effects and abandoned this operation.
            Its original outcome remains {receipt.state}.
          </p>
          <p>{receipt.resolution.reason}</p>
          <p>
            Recorded at{" "}
            <time dateTime={receipt.resolution.at}>
              {new Date(receipt.resolution.at).toLocaleString()}
            </time>{" "}
            under approval <code>{receipt.resolution.requestId}</code>.
          </p>
        </section>
      ) : null}
    </article>
  );
}

export function SshConnectionStatus({
  summary,
  detailed = false,
}: {
  summary: HardwareSummary;
  detailed?: boolean;
}) {
  if (summary.item.typeId !== "hardware.ssh") return null;
  const check =
    summary.connectionCheck?.itemRevision === summary.item.revision
      ? summary.connectionCheck
      : undefined;
  const ownCheck =
    summary.checkHold?.hardwareId === summary.item.id &&
    summary.checkHold.connectionCheck;
  const nodeRecovery = summary.reservation?.recovery;
  const checking = Boolean(
    (ownCheck && summary.checkHold?.state === "checking") ||
    nodeRecovery?.phase === "checking",
  );
  const recovery = Boolean(
    ownCheck && summary.checkHold?.state === "recovery_required",
  );
  const stale = Boolean(check && Date.parse(check.expiresAt) <= Date.now());
  const interval =
    summary.item.config.onlineCheckIntervalMs === null
      ? null
      : Number(
          summary.item.config.onlineCheckIntervalMs ??
            DEFAULT_SSH_ONLINE_CHECK_INTERVAL_MS,
        );
  const held = Boolean(summary.reservation || summary.checkHold);
  const next = nodeRecovery
    ? nodeRecovery.nextCheckAt
      ? new Date(nodeRecovery.nextCheckAt).toLocaleString()
      : "no automatic check scheduled"
    : held
      ? "paused while group is held"
      : check && interval !== null
        ? new Date(Date.parse(check.checkedAt) + interval).toLocaleString()
        : "due";
  return (
    <span
      className="hardware-observation-container hardware-ssh-status"
      aria-label="SSH login status"
      role="status"
      aria-busy={checking}
    >
      <span
        className={`hardware-observation ${check?.online && !stale && !checking && !recovery ? "positive" : "warning"}`}
        title={check?.error?.message}
      >
        {nodeRecovery
          ? `SSH recovery: ${reservationStateLabel(summary.reservation!)}`
          : checking
            ? "Checking SSH login…"
            : `SSH login: ${!check || recovery ? "Unknown" : check.online ? "Online" : "Failed"}`}
        {stale && !checking && !nodeRecovery ? " · stale" : ""}
      </span>
      {detailed ? (
        <small className="hardware-observation-details">
          Checked:{" "}
          {check ? new Date(check.checkedAt).toLocaleString() : "never"}
          {check
            ? ` · Expires: ${new Date(check.expiresAt).toLocaleString()}`
            : ""}
          {check?.error ? ` · ${check.error.code}: ${check.error.message}` : ""}
          {nodeRecovery ? ` · ${nodeRecovery.reason}` : ""}
          {recovery
            ? ` · ${summary.checkHold?.recoveryReason ?? "Inspect the connection check hold before trying again."}`
            : ""}
          {nodeRecovery
            ? ` · Owner-scoped recovery · Next check: ${next}`
            : interval === null
              ? " · Automatic checks disabled"
              : ` · Automatic checks every ${interval / 1000} seconds · Next check: ${next}`}
        </small>
      ) : null}
    </span>
  );
}

export function Observation({
  summary,
  definitionId,
  detailed = false,
  detailsOnly = false,
}: {
  summary: HardwareSummary;
  definitionId: string;
  detailed?: boolean;
  detailsOnly?: boolean;
}) {
  const observation = summary.observations.find(
    (value) => value.definitionId === definitionId,
  );
  const binding = summary.item.statuses.find(
    (value) => value.definitionId === definitionId,
  );
  const value =
    observation?.state === "known"
      ? observation.value
      : binding?.source === "manual"
        ? binding.value
        : undefined;
  const stale = Boolean(
    observation?.expiresAt && Date.parse(observation.expiresAt) <= Date.now(),
  );
  const nextCheck =
    binding?.source === "command" && binding.intervalMs !== null
      ? observation
        ? new Date(
            Date.parse(observation.observedAt) + binding.intervalMs,
          ).toLocaleString()
        : "Due"
      : "Manual refresh";
  return (
    <span className="hardware-observation-container">
      {detailsOnly ? null : (
        <span
          className={`hardware-observation ${stale || observation?.state === "error" ? "warning" : value === true ? "positive" : ""}`}
          title={
            observation?.errorCode ??
            (observation
              ? `Observed ${new Date(observation.observedAt).toLocaleString()}`
              : "No command observation")
          }
        >
          {value === undefined
            ? observation?.state === "error"
              ? "Error"
              : "Unknown"
            : String(value)}
          {stale
            ? " · stale"
            : binding?.source === "manual"
              ? " · manual"
              : observation?.state === "known"
                ? " · fresh"
                : ""}
        </span>
      )}
      {detailed ? (
        <small className="hardware-observation-details">
          Source: {binding?.source ?? "unbound"} · Observed:{" "}
          {observation
            ? new Date(observation.observedAt).toLocaleString()
            : "never"}
          {observation?.expiresAt
            ? ` · Expires: ${new Date(observation.expiresAt).toLocaleString()}`
            : ""}
          {observation?.errorCode ? ` · Error: ${observation.errorCode}` : ""}
          {binding?.source === "command"
            ? ` · Next check: ${summary.reservation || summary.checkHold ? "paused while group is held" : nextCheck}`
            : ""}
        </small>
      ) : null}
    </span>
  );
}

export function HardwareHistory({
  entries,
}: {
  entries: HardwareHistoryEntry[];
}) {
  return (
    <section className="hardware-card">
      <h3>Activity</h3>
      {entries.length ? (
        <ol className="hardware-history">
          {[...entries].reverse().map((entry) => (
            <li key={entry.id}>
              <time>{new Date(entry.at).toLocaleString()}</time>
              <strong>{entry.kind.replaceAll("_", " ")}</strong>
              <p>{entry.detail}</p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="hardware-muted">No activity recorded.</p>
      )}
    </section>
  );
}
