const attachmentKeys = [
  "brokerInstanceId",
  "sessionId",
  "allocationId",
  "attachmentId",
  "revision",
  "clientId",
  "requestId",
  "nonce",
  "execution",
];
const token = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const text = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 4096 &&
  !value.includes("\0");
const revision = (value) => Number.isSafeInteger(value) && value >= 0;
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const closed = (value, keys, optional = []) =>
  record(value) &&
  keys.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every(
    (key) => keys.includes(key) || optional.includes(key),
  );
const requireFact = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function isOriginalTerminalExecution(value) {
  if (
    !closed(
      value,
      ["executionId", "directory", "bootId", "pidNamespace"],
      ["owner"],
    ) ||
    ![
      value.executionId,
      value.directory,
      value.bootId,
      value.pidNamespace,
    ].every(text)
  )
    return false;
  if (!Object.hasOwn(value, "owner")) return true;
  const owner = value.owner;
  if (!record(owner)) return false;
  if (owner.kind !== "service")
    return (
      closed(owner, ["workerId", "attemptId", "tabId"]) &&
      [owner.workerId, owner.attemptId, owner.tabId].every(text)
    );
  return (
    (owner.serviceId === "voice-context" ||
      owner.serviceId === "voice-planner") &&
    closed(owner, [
      "kind",
      "serviceId",
      "lifecycleInstanceId",
      "lifecycleGeneration",
      "taskId",
      "voiceRequestId",
      ...(owner.serviceId === "voice-planner" ? ["attemptId"] : []),
    ]) &&
    [
      owner.lifecycleInstanceId,
      owner.lifecycleGeneration,
      owner.taskId,
      owner.voiceRequestId,
    ].every(text) &&
    (owner.serviceId !== "voice-planner" ||
      (typeof owner.attemptId === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(owner.attemptId)))
  );
}

export function isOriginalTerminalAttachment(value) {
  return (
    closed(value, attachmentKeys) &&
    attachmentKeys
      .filter((key) => key !== "revision" && key !== "execution")
      .every((key) => token(value[key])) &&
    revision(value.revision) &&
    value.revision > 0 &&
    (value.execution === null || isOriginalTerminalExecution(value.execution))
  );
}

function canonical(value) {
  return value !== null && typeof value === "object"
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      )
    : value;
}

export function sameOriginalTerminalExecution(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export function sameOriginalTerminalAttachment(left, right) {
  return (
    isOriginalTerminalAttachment(left) &&
    isOriginalTerminalAttachment(right) &&
    attachmentKeys.every((key) =>
      key === "execution"
        ? sameOriginalTerminalExecution(left.execution, right.execution)
        : left[key] === right[key],
    )
  );
}

/** Joins facts obtained from the original owners. This does not grant ownership or settle writers. */
export function assertOriginalAttachmentJoins(sessions, broker) {
  requireFact(
    closed(sessions, [
      "instanceId",
      "revision",
      "lifecycle",
      "sessions",
      "attachments",
    ]) &&
      token(sessions.instanceId) &&
      revision(sessions.revision) &&
      closed(sessions.lifecycle, [
        "domainId",
        "ownerInstanceId",
        "generation",
      ]) &&
      [
        sessions.lifecycle.domainId,
        sessions.lifecycle.ownerInstanceId,
        sessions.lifecycle.generation,
      ].every(text) &&
      Array.isArray(sessions.sessions) &&
      sessions.sessions.length <= 512 &&
      Array.isArray(sessions.attachments) &&
      sessions.attachments.length <= 2048,
    "Original session attachment observation is unavailable, invalid or excessive.",
  );
  requireFact(
    closed(broker, [
      "brokerInstanceId",
      "revision",
      "stopping",
      "allocations",
    ]) &&
      token(broker.brokerInstanceId) &&
      revision(broker.revision) &&
      broker.stopping === false &&
      Array.isArray(broker.allocations) &&
      broker.allocations.length <= 256,
    "Original broker attachment observation is unavailable, stopping or excessive.",
  );
  requireFact(
    Buffer.byteLength(JSON.stringify(sessions)) <= 1024 * 1024 &&
      Buffer.byteLength(JSON.stringify(broker)) <= 1024 * 1024,
    "Original attachment joins exceed their metadata byte budget.",
  );
  const byAttachment = new Map(),
    allocations = new Set(),
    brokerSessions = new Set(),
    clients = new Set(),
    requests = new Set(),
    nonces = new Set();
  for (const allocation of broker.allocations) {
    requireFact(
      closed(allocation, [
        "sessionId",
        "allocationId",
        "revision",
        "state",
        "execution",
        "attachments",
      ]) &&
        token(allocation.sessionId) &&
        token(allocation.allocationId) &&
        !brokerSessions.has(allocation.sessionId) &&
        !allocations.has(allocation.allocationId) &&
        revision(allocation.revision) &&
        allocation.revision <= broker.revision &&
        ["open", "exited"].includes(allocation.state) &&
        isOriginalTerminalExecution(allocation.execution) &&
        Array.isArray(allocation.attachments) &&
        allocation.attachments.length > 0 &&
        allocation.attachments.length <= 512,
      "An original broker allocation is missing its complete current execution or attachment producers.",
    );
    allocations.add(allocation.allocationId);
    brokerSessions.add(allocation.sessionId);
    for (const row of allocation.attachments) {
      const { acknowledged, ...attachment } = record(row) ? row : {};
      requireFact(
        closed(row, [...attachmentKeys, "acknowledged"]) &&
          acknowledged === true &&
          isOriginalTerminalAttachment(attachment) &&
          attachment.brokerInstanceId === broker.brokerInstanceId &&
          attachment.sessionId === allocation.sessionId &&
          attachment.allocationId === allocation.allocationId &&
          attachment.revision <= allocation.revision &&
          sameOriginalTerminalExecution(
            attachment.execution,
            allocation.execution,
          ) &&
          !byAttachment.has(attachment.attachmentId) &&
          !clients.has(attachment.clientId) &&
          !requests.has(`${attachment.clientId}:${attachment.requestId}`) &&
          !nonces.has(attachment.nonce),
        "An original broker/client attachment is unacknowledged, foreign, duplicate or drifting.",
      );
      byAttachment.set(attachment.attachmentId, attachment);
      clients.add(attachment.clientId);
      requests.add(`${attachment.clientId}:${attachment.requestId}`);
      nonces.add(attachment.nonce);
      requireFact(
        byAttachment.size <= 512,
        "Original broker attachments exceed their metadata budget.",
      );
    }
  }
  const byTab = new Map(),
    originalSessions = new Set(),
    joined = new Set();
  for (const session of sessions.sessions) {
    requireFact(
      closed(session, ["tabId", "sessionId", "terminal"]) &&
        token(session.tabId) &&
        token(session.sessionId) &&
        !byTab.has(session.tabId) &&
        !originalSessions.has(session.sessionId) &&
        isOriginalTerminalAttachment(session.terminal) &&
        session.terminal.sessionId === session.tabId &&
        !joined.has(session.terminal.attachmentId) &&
        sameOriginalTerminalAttachment(
          session.terminal,
          byAttachment.get(session.terminal.attachmentId),
        ),
      "An original lifecycle/session/client attachment is missing, foreign, duplicate or drifting.",
    );
    const owner = session.terminal.execution?.owner;
    requireFact(
      !owner ||
        (owner.kind === "service"
          ? owner.lifecycleInstanceId === sessions.lifecycle.ownerInstanceId &&
            owner.lifecycleGeneration === sessions.lifecycle.generation
          : owner.tabId === session.tabId),
      "An original terminal execution belongs to another lifecycle or session.",
    );
    byTab.set(session.tabId, session);
    originalSessions.add(session.sessionId);
    joined.add(session.terminal.attachmentId);
  }
  requireFact(
    joined.size === byAttachment.size,
    "Original broker attachments are not all retained by their exact lifecycle sessions.",
  );
  const localAttachments = new Set();
  for (const attachment of sessions.attachments) {
    const session = byTab.get(attachment?.tabId);
    requireFact(
      closed(attachment, ["attachmentId", "tabId", "sessionId", "terminal"]) &&
        token(attachment.attachmentId) &&
        !localAttachments.has(attachment.attachmentId) &&
        session?.sessionId === attachment.sessionId &&
        sameOriginalTerminalAttachment(attachment.terminal, session.terminal),
      "An original browser attachment does not join its exact lifecycle/session/client producer.",
    );
    localAttachments.add(attachment.attachmentId);
  }
}
