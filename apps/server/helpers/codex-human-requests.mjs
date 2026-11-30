/** Observes only typed native questions and single-action approvals. Never reads terminal prose. */
export class CodexHumanRequests {
  constructor(options) { this.options = options; this.requests = new Map(); this.fileChanges = new Map(); }

  fromServer(message) {
    if (message.method === "item/started" && message.params?.item?.type === "fileChange") {
      if (this.fileChanges.size >= 1024) throw new Error("The native file-change preview limit was reached.");
      this.fileChanges.set(message.params.item.id, message.params.item.changes);
    }
    if (message.id != null && ["item/tool/requestUserInput", "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(message.method)) {
      const params = message.method === "item/fileChange/requestApproval" ? { ...message.params, proposedChanges: this.fileChanges.get(message.params?.itemId) } : message.params;
      if (!params || typeof params.threadId !== "string" || typeof params.turnId !== "string") throw new Error("A native human request is missing its thread and turn scope.");
      if (this.requests.has(message.id)) throw new Error("A native human request identity was reused.");
      if (message.method === "item/tool/requestUserInput" && (!Array.isArray(params.questions) || !params.questions.length || params.questions.some(question =>
        typeof question.id !== "string" || !question.id || typeof question.question !== "string" || !question.question))) throw new Error("The native human question is invalid.");
      if (this.requests.size >= 1024) throw new Error("The native human request retention limit was reached.");
      this.requests.set(message.id, { requestId: message.id, method: message.method, requestedAt: new Date().toISOString(), ...(message.method === "item/tool/requestUserInput" && params.questions.some(question => question.isSecret === true) ? { requiresSecureInput: true } : {}), params, threadId: params.threadId, turnId: params.turnId, resolution: "pending" });
      this.publish(message.id);
    }
    if (message.method === "serverRequest/resolved") {
      const request = this.requests.get(message.params?.requestId);
      if (request?.threadId === message.params?.threadId && request.resolution === "pending") this.clear(request);
    }
    if (message.method === "item/completed") this.fileChanges.delete(message.params?.item?.id);
    if (message.method === "turn/completed") for (const request of this.requests.values())
      if (request.resolution === "pending" && request.threadId === message.params?.threadId && request.turnId === message.params?.turn?.id) this.clear(request);
  }

  fromClient(message) {
    if (message.method || message.id == null) return;
    const request = this.requests.get(message.id);
    if (!request) return;
    if (request.resolution !== "pending") return false;
    request.response = request.requiresSecureInput ? redactedResponse(request.params.questions) : message.result ?? { error: message.error };
    request.resolution = message.result?.decision === "cancel" ? "cancelled" : message.error || message.result?.decision === "decline" || request.method === "item/permissions/requestApproval" && !Object.keys(message.result?.permissions ?? {}).length ? "denied" : "answered";
    this.publish(request.requestId);
  }

  async answer(envelope) {
    const input = envelope.humanRequest;
    const request = this.requests.get(input?.requestId);
    if (!request || request.resolution !== "pending" || !this.options.connected()) return { state: "queued", reason: "ownerContinuationRequired" };
    if (request.requiresSecureInput) throw new Error("Use the native provider secure input interface. CloudX does not accept or store secret answers.");
    const response = input.response;
    if (!response || typeof response !== "object" || Array.isArray(response)) throw new Error("The native human response is invalid.");
    if (request.method === "item/tool/requestUserInput") {
      if (!response.answers || typeof response.answers !== "object" || Array.isArray(response.answers) ||
        request.params.questions.some(question => !Array.isArray(response.answers[question.id]?.answers) || !response.answers[question.id].answers.length ||
          response.answers[question.id].answers.some(answer => typeof answer !== "string" || !answer))) throw new Error("The native human answer must answer every question.");
    } else if (request.method === "item/permissions/requestApproval") {
      const requested = Object.fromEntries(Object.entries(request.params.permissions ?? {}).filter(([, value]) => value !== null));
      if (response.scope !== "turn" || !response.permissions || typeof response.permissions !== "object" ||
        Object.keys(response).some(key => !["scope", "permissions"].includes(key)) ||
        JSON.stringify(response.permissions) !== "{}" && JSON.stringify(response.permissions) !== JSON.stringify(requested)) throw new Error("Only the exact requested permissions for this turn can be granted.");
    } else if (!["accept", "decline"].includes(response.decision) || Object.keys(response).some(key => key !== "decision")) throw new Error("Only the requested single action can be approved or declined.");
    if (response.decision === "accept" && request.params.availableDecisions && !request.params.availableDecisions.includes("accept")) throw new Error("The native provider does not permit this approval decision.");
    if (response.decision === "accept" && request.params.grantRoot) throw new Error("This native root grant requires the provider's explicit session permission interface.");
    // This does not start or steer a turn; it replies to a currently live server RPC.
    this.options.send({ id: request.requestId, result: response });
    request.response = response;
    request.resolution = response.decision === "decline" || request.method === "item/permissions/requestApproval" && !Object.keys(response.permissions).length ? "denied" : "answered";
    await this.publish(request.requestId);
    return { state: "nativeAccepted", providerTurnId: request.turnId };
  }

  close() { for (const request of this.requests.values()) if (request.resolution === "pending") this.clear(request); }
  clear(request) { request.resolution = "cleared"; return this.publish(request.requestId); }
  publish(id) { return this.options.observe?.(structuredClone(this.requests.get(id))); }
}

function redactedResponse(questions) {
  return { answers: Object.fromEntries(questions.map(question => [question.id, { answers: ["[Secret answer redacted]"] }])) };
}
