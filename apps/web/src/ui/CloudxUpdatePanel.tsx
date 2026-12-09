import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatCapacityBytes,
  parseInstallationUpdateRequest,
  type InstallationUpdateRequest,
  type InstallationUpdateStatus,
} from "@cloudx/shared";
import {
  getCloudxUpdateStatus,
  startCloudxUpdate,
} from "../cloudxUpdateApi.js";
import { HttpError } from "../api.js";
import { ControlButton } from "./Control.js";

const operationKey = "cloudx.update.operation";
const reloadedOperationKey = "cloudx.update.reloadedOperation";
const pollInterval = 2_000;
const requestTimeout = 10_000;
const reloadBrowser = () => window.location.reload();
const noPendingWorkspaceWrites = async () => undefined;

interface UpdateOperation {
  request: InstallationUpdateRequest;
  accepted: boolean;
}

export interface CloudxUpdateController {
  status?: InstallationUpdateStatus;
  channel: string;
  starting: boolean;
  checking: boolean;
  error?: string;
  start: () => Promise<void>;
  check: () => void;
  selectChannel: (channel: string) => void;
}

export function useCloudxUpdate(
  settingsOpen: boolean,
  saveWorkspace: () => Promise<void> = noPendingWorkspaceWrites,
  reload = reloadBrowser,
): CloudxUpdateController {
  const [status, setStatus] = useState<InstallationUpdateStatus>();
  const [channel, setChannel] = useState("main");
  const [starting, setStarting] = useState(false);
  const [checking, setChecking] = useState(true);
  const [commandError, setCommandError] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [storageError, setStorageError] = useState<string>();
  const [operation, setOperation] = useState<UpdateOperation>();
  const [refresh, setRefresh] = useState(0);
  const operationRef = useRef<UpdateOperation | undefined>(undefined);
  const reloadFailure = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const startRequest = useRef<
    | { controller: AbortController; timer?: ReturnType<typeof setTimeout> }
    | undefined
  >(undefined);

  const rememberOperation = useCallback((next: UpdateOperation) => {
    sessionStorage.setItem(operationKey, JSON.stringify(next));
    operationRef.current = next;
    setOperation(next);
  }, []);

  const forgetOperation = useCallback(() => {
    sessionStorage.removeItem(operationKey);
    operationRef.current = undefined;
    setOperation(undefined);
  }, []);

  useEffect(() => {
    mounted.current = true;
    try {
      const stored = sessionStorage.getItem(operationKey);
      if (stored !== null) {
        const value: unknown = JSON.parse(stored);
        if (
          !value ||
          typeof value !== "object" ||
          !("request" in value) ||
          !("accepted" in value) ||
          typeof value.accepted !== "boolean"
        ) {
          throw new Error("Invalid stored update operation.");
        }
        const next = {
          request: parseInstallationUpdateRequest(value.request),
          accepted: value.accepted,
        };
        if (next.accepted && sessionStorage.getItem(reloadedOperationKey) === next.request.operationId)
          forgetOperation();
        else {
          operationRef.current = next;
          setOperation(next);
        }
      }
    } catch (cause) {
      setStorageError(
        `Could not read the stored update operation: ${errorMessage(cause)}`,
      );
    }
    return () => {
      mounted.current = false;
      startRequest.current?.controller.abort();
      clearTimeout(startRequest.current?.timer);
      startRequest.current = undefined;
    };
  }, [forgetOperation]);

  useEffect(() => {
    if (starting) return;
    let disposed = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    let hostOperationPending = false;
    setChecking(true);

    async function readStatus() {
      const controller = new AbortController();
      request = controller;
      requestTimer = setTimeout(() => controller.abort(), requestTimeout);
      try {
        const next = await getCloudxUpdateStatus(controller.signal);
        if (disposed || controller.signal.aborted) return;
        clearTimeout(requestTimer);
        setStatus(next);
        hostOperationPending = next.pendingOperationId !== null;
        setReadError(reloadFailure.current);
        let tracked = operationRef.current;
        if (tracked?.accepted && sessionStorage.getItem(reloadedOperationKey) === tracked.request.operationId) {
          forgetOperation();
          tracked = undefined;
        }
        const observed = next.operations.find(
          (candidate) => candidate.id === tracked?.request.operationId,
        );
        if (
          tracked &&
          (observed || next.active?.operationId === tracked.request.operationId)
        ) {
          if (!tracked.accepted)
            rememberOperation({ ...tracked, accepted: true });
          setCommandError(undefined);
          if (
            !reloadFailure.current && isObservedActive(next, operationRef.current!) &&
            sessionStorage.getItem(reloadedOperationKey) !==
              tracked.request.operationId
          ) {
            try {
              await saveWorkspace();
              if (disposed || controller.signal.aborted ||
                operationRef.current?.request.operationId !== tracked.request.operationId) return;
              sessionStorage.setItem(reloadedOperationKey, tracked.request.operationId);
              reload();
            } catch (cause) {
              if (disposed || controller.signal.aborted) return;
              reloadFailure.current = `Could not reload CloudX safely: ${errorMessage(cause)}`;
              setReadError(reloadFailure.current);
            }
          }
        }
        if (
          settingsOpen ||
          next.pendingOperationId ||
          operationPending(next, operationRef.current)
        ) {
          pollTimer = setTimeout(() => void readStatus(), pollInterval);
        }
      } catch (cause) {
        if (disposed) return;
        setReadError(`Could not check update status: ${errorMessage(cause)}`);
        if (operationRef.current || hostOperationPending)
          pollTimer = setTimeout(() => void readStatus(), pollInterval);
      } finally {
        clearTimeout(requestTimer);
        if (!disposed) setChecking(false);
      }
    }

    void readStatus();
    return () => {
      disposed = true;
      request?.abort();
      clearTimeout(pollTimer);
      clearTimeout(requestTimer);
    };
  }, [settingsOpen, refresh, starting, reload, saveWorkspace, rememberOperation, forgetOperation]);

  const unresolved = operationPending(status, operation);
  const unknownOutcome =
    operation && !operation.accepted
      ? `Update outcome is unknown for operation ${operation.request.operationId}. Check update status; do not resubmit the command.`
      : undefined;
  const error = storageError ?? commandError ?? readError ?? unknownOutcome;

  async function start() {
    if (
      !mounted.current ||
      startRequest.current ||
      !status?.available ||
      !status.active ||
      status.pendingOperationId ||
      checking ||
      error ||
      unresolved
    )
      return;
    const pending = {
      controller: new AbortController(),
      timer: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    startRequest.current = pending;
    setStarting(true);
    setCommandError(undefined);
    let requested = false;
    try {
      const request = parseInstallationUpdateRequest({
        operationId: crypto.randomUUID(),
        expectedGeneration: status.active.generation,
        selection: { channel },
      });
      await saveWorkspace();
      if (pending.controller.signal.aborted) return;
      rememberOperation({ request, accepted: false });
      requested = true;
      pending.timer = setTimeout(
        () => pending.controller.abort(),
        requestTimeout,
      );
      await startCloudxUpdate(request, pending.controller.signal);
      if (pending.controller.signal.aborted || !mounted.current) return;
      rememberOperation({ request, accepted: true });
    } catch (cause) {
      if (!mounted.current || startRequest.current !== pending) return;
      if (
        requested &&
        !(
          cause instanceof HttpError &&
          cause.status >= 400 &&
          cause.status < 500 &&
          cause.status !== 408
        )
      ) {
        setCommandError(
          `Update outcome is unknown for operation ${operationRef.current!.request.operationId}: ${errorMessage(cause)} Check update status; do not resubmit the command.`,
        );
      } else {
        if (requested) {
          try {
            forgetOperation();
          } catch (storageCause) {
            setStorageError(
              `${errorMessage(cause)} Could not clear the stored update operation: ${errorMessage(storageCause)}`,
            );
          }
        }
        setCommandError(errorMessage(cause));
      }
    } finally {
      clearTimeout(pending.timer);
      if (startRequest.current === pending) {
        startRequest.current = undefined;
        if (mounted.current) setStarting(false);
      }
    }
  }

  return {
    status,
    channel,
    starting: starting || unresolved,
    checking,
    error,
    start,
    check: () => {
      reloadFailure.current = undefined;
      setCommandError(undefined);
      setRefresh((value) => value + 1);
    },
    selectChannel: (selected) => {
      if (!starting && !unresolved && !checking && !status?.pendingOperationId)
        setChannel(selected);
    },
  };
}

function isObservedActive(
  status: InstallationUpdateStatus,
  operation: UpdateOperation,
): boolean {
  const observed = status.operations.find(
    (candidate) => candidate.id === operation.request.operationId,
  );
  return (
    operation.accepted &&
    status.active?.operationId === operation.request.operationId &&
    observed?.stage === "active"
  );
}

function operationPending(
  status: InstallationUpdateStatus | undefined,
  operation: UpdateOperation | undefined,
): boolean {
  return Boolean(
    operation &&
    (!status ||
      (!isObservedActive(status, operation) &&
        !status.operations.some(
          (candidate) =>
            candidate.id === operation.request.operationId &&
            candidate.stage === "failed",
        ))),
  );
}

export function CloudxUpdatePanel({
  update,
}: {
  update: CloudxUpdateController;
  onOpenForge?: () => void;
}) {
  const { status, channel, starting, checking, error } = update;
  const active = status?.active;
  const busy = starting || Boolean(status?.pendingOperationId);
  return (
    <section
      className="settings-section browser-notification-settings cloudx-update-settings"
      aria-label="CloudX updates"
    >
      <h3>Update CloudX</h3>
      <p>
        The installation host prepares, verifies, and activates the selected
        release. Closing Settings does not stop the update.
      </p>
      <label>
        Update channel
        <input
          type="text"
          value={channel}
          pattern="[a-z][a-z0-9-]{0,31}"
          maxLength={32}
          spellCheck={false}
          disabled={busy || checking}
          onChange={(event) => update.selectChannel(event.target.value)}
        />
      </label>
      {checking && !status ? (
        <p role="status">Checking update availability…</p>
      ) : null}
      {status && !status.available ? (
        <p role="status">{status.unavailableReason}</p>
      ) : null}
      {active ? (
        <>
          <h4>Selected installation</h4>
          <p>
            Selected release: <code>{active.release}</code> · Generation:{" "}
            {active.generation}
          </p>
          <p>
            Manifest digest: <code>{active.manifestDigest}</code>
          </p>
          <h4>Declared component versions</h4>
          {active.components.length ? (
            <ul>
              {active.components.map((component) => (
                <li key={component.id}>
                  <strong>{component.id}</strong>: {component.version} ·
                  Declared installed size:{" "}
                  {formatCapacityBytes(component.installedBytes)}
                  <div>
                    Digest: <code>{component.digest}</code>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p>No component versions declared.</p>
          )}
          <small>
            These are declared installed sizes, not measured peak update usage.
          </small>
          <p>
            These declarations describe the selected release, not the versions
            of all running processes.
          </p>
          <h4>Declared supported capabilities</h4>
          <p>
            Models:{" "}
            {active.capabilities.models.join(", ") || "No models declared"}
          </p>
          <p>
            Settings:{" "}
            {active.capabilities.settings.join(", ") || "No settings declared"}
          </p>
          <small>Release support is not account-specific model access.</small>
        </>
      ) : status?.available ? (
        <p role="status">
          No active installation is declared. An active generation is required
          to update.
        </p>
      ) : null}
      {status?.operations.map((operation) => (
        <div key={operation.id}>
          <p role="status">
            Operation <code>{operation.id}</code>: {operation.stage} · Release:{" "}
            <code>{operation.release}</code>
          </p>
          <p>
            Manifest digest: <code>{operation.manifestDigest}</code>
          </p>
          {operation.diagnostic !== null ? (
            <p
              role={
                operation.stage === "failed" || operation.stage === "committed"
                  ? "alert"
                  : "status"
              }
              style={{ whiteSpace: "pre-wrap" }}
            >
              {operation.diagnostic}
            </p>
          ) : null}
          {operation.stage === "committed" ? (
            <p role="status">
              {operation.diagnostic !== null
                ? "Activation needs attention. The selected release is not confirmed active."
                : "Selection is committed. Activation is not yet observed."}
            </p>
          ) : null}
        </div>
      ))}
      {error ? <p role="alert">{error}</p> : null}
      <ControlButton
        tone="primary"
        onClick={() => void update.start()}
        disabled={
          !status?.available ||
          !active ||
          busy ||
          checking ||
          Boolean(error) ||
          !/^[a-z][a-z0-9-]{0,31}$/.test(channel)
        }
      >
        Update CloudX
      </ControlButton>
      <ControlButton size="compact" onClick={update.check} disabled={checking}>
        Check update status
      </ControlButton>
      {starting ? (
        <p role="status">
          Waiting for the requested update operation. No command will be
          resubmitted.
        </p>
      ) : null}
    </section>
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
