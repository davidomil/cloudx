export interface InstallationUpdateRequest {
  operationId: string;
  expectedGeneration: number;
  selection: { channel: string } | { digest: string };
}

export interface InstallationUpdateAcceptance {
  protocolVersion: 2;
  operationId: string;
  stage: InstallationOperation["stage"];
}

export interface InstallationUpdateStatus {
  protocolVersion: 2;
  available: boolean;
  active: null | {
    generation: number;
    operationId: string;
    release: string;
    manifestDigest: string;
    components: Array<{
      id: string;
      version: string;
      digest: string;
      installedBytes: number;
    }>;
    capabilities: { models: string[]; settings: string[] };
  };
  pendingOperationId: string | null;
  operations: Array<{
    id: string;
    stage:
      "preparing" | "verifying" | "ready" | "committed" | "active" | "failed";
    release: string;
    manifestDigest: string;
    diagnostic: string | null;
  }>;
  unavailableReason?: string;
}

type ActiveInstallation = NonNullable<InstallationUpdateStatus["active"]>;
type InstallationOperation = InstallationUpdateStatus["operations"][number];

export function parseInstallationUpdateAcceptance(
  value: unknown,
): InstallationUpdateAcceptance {
  if (
    !closedRecord(value, ["protocolVersion", "operationId", "stage"]) ||
    value.protocolVersion !== 2 ||
    !identifier(value.operationId) ||
    !operationStage(value.stage)
  ) {
    throw new Error("Invalid installation update acceptance.");
  }
  const result: InstallationUpdateAcceptance = {
    protocolVersion: 2,
    operationId: value.operationId,
    stage: value.stage,
  };
  assertJsonBudget(result);
  return result;
}

export function parseInstallationUpdateRequest(
  value: unknown,
): InstallationUpdateRequest {
  if (
    !closedRecord(value, ["operationId", "expectedGeneration", "selection"]) ||
    !identifier(value.operationId) ||
    !integer(value.expectedGeneration)
  ) {
    throw new Error("Invalid installation update request.");
  }
  const selection = value.selection;
  let capturedSelection: InstallationUpdateRequest["selection"];
  if (closedRecord(selection, ["channel"]) && channel(selection.channel)) {
    capturedSelection = { channel: selection.channel };
  } else if (closedRecord(selection, ["digest"]) && digest(selection.digest)) {
    capturedSelection = { digest: selection.digest };
  } else {
    throw new Error(
      "Select exactly one installation channel or manifest digest.",
    );
  }
  const result = {
    operationId: value.operationId,
    expectedGeneration: value.expectedGeneration,
    selection: capturedSelection,
  };
  assertJsonBudget(result);
  return result;
}

export function parseInstallationUpdateStatus(
  value: unknown,
): InstallationUpdateStatus {
  if (
    !closedRecord(
      value,
      [
        "protocolVersion",
        "available",
        "active",
        "pendingOperationId",
        "operations",
      ],
      ["unavailableReason"],
    ) ||
    value.protocolVersion !== 2 ||
    typeof value.available !== "boolean" ||
    !(
      value.pendingOperationId === null || identifier(value.pendingOperationId)
    ) ||
    !boundedArray(value.operations, 202)
  ) {
    throw new Error("Invalid installation update status.");
  }
  if (!value.available) {
    if (
      value.active !== null ||
      value.pendingOperationId !== null ||
      value.operations.length !== 0 ||
      !text(value.unavailableReason, 4096) ||
      !value.unavailableReason.trim()
    ) {
      throw new Error(
        "An unavailable installation host must give a reason and cannot claim installation state.",
      );
    }
  } else if (Object.hasOwn(value, "unavailableReason")) {
    throw new Error(
      "An available installation host cannot give an unavailable reason.",
    );
  }
  const active =
    value.active === null ? null : parseActiveInstallation(value.active);
  const operations = Array.from(value.operations, parseInstallationOperation);
  assertUniqueIds(operations, "Installation operation");
  if (value.pendingOperationId !== null) {
    const pending = operations.find(
      (operation) => operation.id === value.pendingOperationId,
    );
    if (!pending || pending.stage === "active" || pending.stage === "failed") {
      throw new Error(
        "The pending installation operation must exist and be nonterminal.",
      );
    }
  }
  const result: InstallationUpdateStatus = {
    protocolVersion: 2,
    available: value.available,
    active,
    pendingOperationId: value.pendingOperationId,
    operations,
    ...(value.available
      ? {}
      : { unavailableReason: value.unavailableReason as string }),
  };
  assertJsonBudget(result);
  return result;
}

function parseActiveInstallation(value: unknown): ActiveInstallation {
  if (
    !closedRecord(value, [
      "generation",
      "operationId",
      "release",
      "manifestDigest",
      "components",
      "capabilities",
    ]) ||
    !integer(value.generation) ||
    value.generation === 0 ||
    !identifier(value.operationId) ||
    !text(value.release, 256) ||
    !digest(value.manifestDigest) ||
    !boundedArray(value.components, 256) ||
    !closedRecord(value.capabilities, ["models", "settings"])
  ) {
    throw new Error("Invalid active installation.");
  }
  const components = Array.from(value.components, parseInstallationComponent);
  assertUniqueIds(components, "Installation component");
  return {
    generation: value.generation,
    operationId: value.operationId,
    release: value.release,
    manifestDigest: value.manifestDigest,
    components,
    capabilities: {
      models: parseCapabilities(value.capabilities.models),
      settings: parseCapabilities(value.capabilities.settings),
    },
  };
}

function parseInstallationComponent(
  value: unknown,
): ActiveInstallation["components"][number] {
  if (
    !closedRecord(value, ["id", "version", "digest", "installedBytes"]) ||
    !identifier(value.id) ||
    !text(value.version, 256) ||
    !digest(value.digest) ||
    !integer(value.installedBytes)
  ) {
    throw new Error("Invalid installation component.");
  }
  return {
    id: value.id,
    version: value.version,
    digest: value.digest,
    installedBytes: value.installedBytes,
  };
}

function parseInstallationOperation(value: unknown): InstallationOperation {
  if (
    !closedRecord(value, [
      "id",
      "stage",
      "release",
      "manifestDigest",
      "diagnostic",
    ]) ||
    !identifier(value.id) ||
    !operationStage(value.stage) ||
    !text(value.release, 256) ||
    !digest(value.manifestDigest) ||
    !(
      value.diagnostic === null ||
      (typeof value.diagnostic === "string" && value.diagnostic.length <= 4096)
    )
  ) {
    throw new Error("Invalid installation operation.");
  }
  return {
    id: value.id,
    stage: value.stage,
    release: value.release,
    manifestDigest: value.manifestDigest,
    diagnostic: value.diagnostic,
  };
}

function parseCapabilities(value: unknown): string[] {
  if (!boundedArray(value, 2048))
    throw new Error("Invalid installation capabilities.");
  return Array.from(value, (capability) => {
    if (typeof capability !== "string" || capability.length > 512) {
      throw new Error("Invalid installation capability.");
    }
    return capability;
  });
}

function closedRecord(
  value: unknown,
  requiredKeys: string[],
  optionalKeys: string[] = [],
): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return false;
  return (
    requiredKeys.every((key) => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every((key) => {
      const property = Object.getOwnPropertyDescriptor(value, key)!;
      return (
        typeof key === "string" &&
        (requiredKeys.includes(key) || optionalKeys.includes(key)) &&
        property.enumerable &&
        "value" in property
      );
    })
  );
}

function boundedArray(value: unknown, limit: number): value is unknown[] {
  return Array.isArray(value) && value.length <= limit;
}

function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.exec(value)?.[0] === value &&
    !["__proto__", "constructor", "prototype"].includes(value)
  );
}

function channel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z][a-z0-9-]{0,31}$/u.exec(value)?.[0] === value
  );
}

function digest(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 71 &&
    /^sha256:[a-f0-9]{64}$/u.test(value)
  );
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit;
}

function operationStage(
  value: unknown,
): value is InstallationOperation["stage"] {
  return (
    typeof value === "string" &&
    [
      "preparing",
      "verifying",
      "ready",
      "committed",
      "active",
      "failed",
    ].includes(value)
  );
}

function assertUniqueIds(entries: Array<{ id: string }>, label: string): void {
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error(`${label} IDs must be unique.`);
  }
}

function assertJsonBudget(
  value:
    | InstallationUpdateRequest
    | InstallationUpdateStatus
    | InstallationUpdateAcceptance,
): void {
  if (
    new TextEncoder().encode(JSON.stringify(value)).byteLength >
    1024 * 1024
  ) {
    throw new Error("Installation update JSON exceeds 1 MiB.");
  }
}
