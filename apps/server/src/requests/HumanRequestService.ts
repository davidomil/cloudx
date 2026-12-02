import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { HUMAN_REQUEST_ID_MAX_LENGTH } from "@cloudx/shared";
import type { HumanRequest, HumanRequestAnswerInput, HumanRequestCreate, HumanRequestDelivery, HumanRequestRecoveryInput, HumanRequestScope } from "@cloudx/shared";
import type { NativeAgentFeedbackPort, NativeHumanRequestObservation } from "../cooperationAgent/NativeAgentFeedbackPort.js";

interface Options {
  dataDir: string;
  native?: NativeAgentFeedbackPort;
  resolveOwner?: (request: NativeHumanRequestObservation) => Promise<HumanRequestCreate | undefined>;
  validateScope?: (request: HumanRequest) => Promise<boolean>;
  continueRequest?: (request: HumanRequest) => Promise<HumanRequestDelivery>;
}

/** Stores the accepted answer before handing control to the original execution owner. */
export class HumanRequestService {
  private requests: HumanRequest[] = [];
  private durableRequests: HumanRequest[] = [];
  private persistenceError?: unknown;
  private serial: Promise<unknown> = Promise.resolve();
  private observations: Promise<unknown> = Promise.resolve();
  private observationError?: unknown;
  private readonly dispatching = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly filePath: string;
  private disposeNative?: () => void;

  constructor(private readonly options: Options) { this.filePath = path.join(options.dataDir, "human-requests.json"); }

  async initialize(): Promise<void> {
    this.disposeNative?.();
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const value = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      if (value.version !== 1 || !Array.isArray(value.requests)) throw new Error("The human request store is invalid.");
      for (const request of value.requests) validateStored(request);
      this.requests = value.requests;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    this.durableRequests = structuredClone(this.requests);
    this.persistenceError = undefined;
    this.disposeNative = this.options.native?.onHumanRequest(value => {
      this.observations = this.observations.then(() => this.observeNative(value)).catch(error => { this.observationError = error; });
    });
  }

  close(): void { this.disposeNative?.(); this.listeners.clear(); }
  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  list(): HumanRequest[] { return structuredClone(this.requests); }
  pendingForOwner(kind: HumanRequest["owner"]["kind"], id: string): HumanRequest[] {
    return this.list().filter(request => request.owner.kind === kind && request.owner.id === id &&
      (request.status === "waiting" || request.status === "answered" && request.delivery.state !== "delivered"));
  }
  async refreshNative(tabId?: string): Promise<void> { await this.options.native?.refresh(tabId); await this.observations; if (this.observationError) { const error = this.observationError; this.observationError = undefined; throw error; } }
  async refresh(): Promise<void> { await this.refreshNative(); }

  create(input: HumanRequestCreate): Promise<HumanRequest> {
    return this.exclusive(async () => {
      validateCreate(input);
      if (requiresSecureInput(input.native)) input = { ...input, native: { ...input.native!, requiresSecureInput: true,
        ...(input.native?.response ? { response: redactedResponse(input.native.params ?? {}) } : {}) } };
      const id = input.id ?? randomUUID();
      const previous = this.requests.find(request => request.id === id);
      if (previous) {
        const original = { owner: previous.owner, scope: previous.scope, kind: previous.kind, title: previous.title, question: previous.question, reason: previous.reason, questions: previous.questions, native: nativeIdentity(previous.native) };
        const repeated = { owner: input.owner, scope: input.scope, kind: input.kind, title: input.title, question: input.question, reason: input.reason, questions: input.questions ?? [], native: nativeIdentity(input.native) };
        if (JSON.stringify(original) !== JSON.stringify(repeated)) conflict("The request identity belongs to a different scope or requested action.");
        return structuredClone(previous);
      }
      const now = new Date().toISOString();
      const request: HumanRequest = { ...input, id, revision: 1, questions: input.questions ?? [], status: "waiting", createdAt: now,
        updatedAt: now, delivery: { state: "pending" }, transitions: [{ at: now, action: "requested", attemptId: input.scope.attemptId, executionId: input.scope.executionId }] };
      this.requests.push(request);
      await this.save();
      return structuredClone(request);
    });
  }

  async answer(id: string, input: HumanRequestAnswerInput): Promise<HumanRequest> {
    const snapshot = structuredClone(this.find(id));
    if (requiresSecureInput(snapshot.native)) throw Object.assign(new Error("Use the native provider secure input interface. CloudX does not accept or store secret answers."), { statusCode: 403 });
    validateAnswer(input, snapshot);
    const valid = !this.options.validateScope || await this.options.validateScope(snapshot);
    const accepted = await this.exclusive(async () => {
      const request = this.find(id);
      if (request.answer) {
        if (request.answer.submissionId !== input.submissionId || JSON.stringify(answerContent(request.answer)) !== JSON.stringify(answerContent(input))) conflict("This request already has a different accepted answer.");
        return false;
      }
      if (request.status !== "waiting" || request.revision !== input.revision || request.scope.key !== input.scopeKey) conflict("This request changed. Refresh before answering.");
      if (!valid) {
        request.status = "superseded";
        this.transition(request, "superseded", "The owning execution or requested scope changed.");
        await this.save();
        conflict("This request no longer belongs to the current execution and scope.");
      }
      request.answer = { ...structuredClone(input), answeredAt: new Date().toISOString(), provenance: "cloudx" };
      request.status = "answered";
      this.transition(request, "answer_saved");
      await this.save();
      return true;
    });
    if (accepted) await this.dispatch(id);
    return structuredClone(this.find(id));
  }

  async resumePending(): Promise<void> {
    for (const request of this.list()) if (dispatchSubmission(request) && !["delivered", "unavailable"].includes(request.delivery.state)) await this.dispatch(request.id);
  }

  async recoverSecureInput(id: string, input: HumanRequestRecoveryInput): Promise<HumanRequest> {
    if (!record(input) || !Number.isSafeInteger(input.revision) || !bounded(input.scopeKey, 4096) || !validSubmissionId(input.submissionId) ||
        Object.keys(input).some(key => !["revision", "scopeKey", "submissionId"].includes(key)))
      invalid("The request revision, scope and recovery submission are required. Recovery does not accept answers or secrets.");
    const snapshot = structuredClone(this.find(id));
    const valid = !this.options.validateScope || await this.options.validateScope(snapshot);
    const accepted = await this.exclusive(async () => {
      const request = this.find(id);
      if (request.recovery) {
        if (request.recovery.submissionId !== input.submissionId || request.scope.key !== input.scopeKey)
          conflict("This request already has a different accepted recovery.");
        return false;
      }
      if (request.owner.kind !== "forge" || request.status !== "waiting" || request.answer || !requiresSecureInput(request.native) ||
          request.native?.resolution !== "cleared" || request.revision !== input.revision || request.scope.key !== input.scopeKey)
        conflict("Only the current cleared secure prompt can be recovered through its owning workflow.");
      if (!valid) {
        request.status = "superseded";
        this.transition(request, "superseded", "The owning execution or secure prompt scope changed before recovery.");
        await this.save();
        conflict("The secure prompt no longer belongs to the current execution and scope.");
      }
      request.recovery = { kind: "reissue_secure_input", submissionId: input.submissionId, requestedAt: new Date().toISOString() };
      request.delivery = { state: "pending" };
      this.transition(request, "secure_recovery_requested", "Reissue the secure prompt through the owning workflow. No secret answer or approval was supplied.");
      await this.save();
      return true;
    });
    if (accepted) await this.dispatch(id);
    return structuredClone(this.find(id));
  }

  async retryDelivery(id: string, input: { revision: number; scopeKey: string }): Promise<HumanRequest> {
    if (!record(input) || !Number.isSafeInteger(input.revision) || !bounded(input.scopeKey, 4096) || Object.keys(input).some(key => !["revision", "scopeKey"].includes(key)))
      invalid("Only the request revision and scope are accepted for continuation.");
    await this.exclusive(async () => {
      const request = this.find(id);
      if (!dispatchSubmission(request) || request.delivery.state !== "unavailable" || request.revision !== input.revision || request.scope.key !== input.scopeKey)
        conflict("Only a current saved answer or recovery with a known delivery failure can continue.");
      request.delivery = { state: "pending" };
      this.transition(request, "delivery_retry_requested");
      await this.save();
    });
    await this.dispatch(id);
    return structuredClone(this.find(id));
  }

  cancelOwner(kind: HumanRequest["owner"]["kind"], id: string, reason = "The owning workflow was cancelled."): Promise<void> {
    return this.exclusive(async () => {
      for (const request of this.requests) if (request.owner.kind === kind && request.owner.id === id && ["waiting", "answered"].includes(request.status)) {
        request.status = "cancelled";
        if (request.native) request.native.resolution = "cancelled";
        this.transition(request, "cancelled", reason);
      }
      await this.save();
    });
  }

  supersede(id: string, reason: string): Promise<void> {
    return this.exclusive(async () => {
      const request = this.find(id);
      if (request.status !== "waiting" && !(request.status === "answered" && request.delivery.state !== "delivered")) return;
      request.status = "superseded";
      this.transition(request, "superseded", reason);
      await this.save();
    });
  }

  /** A successor may receive only the same action and head through an explicit owner transition. */
  transfer(id: string, scope: HumanRequestScope): Promise<HumanRequest> {
    return this.exclusive(async () => {
      const request = this.find(id);
      if (request.status === "cancelled" || request.status === "superseded" || scope.headSha !== request.scope.headSha || scope.action !== request.scope.action || JSON.stringify(scope.issueNumbers) !== JSON.stringify(request.scope.issueNumbers)) conflict("A request cannot transfer to different work.");
      request.scope = structuredClone(scope);
      if (request.native) request.native.resolution = "cleared";
      this.transition(request, "owner_transferred");
      await this.save();
      return structuredClone(request);
    });
  }

  private async observeNative(value: NativeHumanRequestObservation): Promise<void> {
    if (requiresSecureInput(value)) value = { ...value, requiresSecureInput: true,
      ...(value.response ? { response: redactedResponse(value.params) } : {}) };
    const id = `native:${createHash("sha256").update(JSON.stringify([value.providerId, value.executionId, value.requestId])).digest("hex")}`;
    let existing = this.requests.find(request => request.id === id);
    if (!existing) {
      const input = await this.options.resolveOwner?.(value);
      if (!input) return;
      await this.create({ ...input, id, native: { providerId: value.providerId, requestId: value.requestId, method: value.method, params: value.params, ...(value.requiresSecureInput ? { requiresSecureInput: true } : {}),
        threadId: value.threadId, turnId: value.turnId, resolution: "pending" } });
      existing = this.requests.find(request => request.id === id);
    }
    if (!existing) return;
    await this.exclusive(async () => {
      const request = this.find(id);
      if (value.requestedAt && request.createdAt !== value.requestedAt && request.transitions[0]?.action === "requested") {
        request.createdAt = value.requestedAt;
        request.transitions[0].at = value.requestedAt;
        await this.save();
      }
      if (request.native?.resolution === value.resolution) return;
      // A resolution notification alone is not evidence that a human approved anything.
      const answer: HumanRequest["answer"] = value.response && !request.answer && !request.recovery && ["answered", "denied"].includes(value.resolution)
        ? { revision: request.revision, scopeKey: request.scope.key, submissionId: `native:${id}`,
          answers: value.resolution === "denied" ? Object.fromEntries(request.questions.map(question => [question.id, "Native request declined or cancelled"])) : nativeAnswers(value, request.questions),
          ...(value.resolution === "answered" && request.kind === "approval" ? { decision: "approve" as const } : ["decline", "cancel"].includes(String(value.response.decision)) || value.resolution === "denied" ? { decision: "decline" as const } : {}),
          answeredAt: new Date().toISOString(), provenance: "native" } : undefined;
      if (answer) validateAnswer(answer, request);
      if (request.native) { request.native.resolution = value.resolution; if (value.response) request.native.response = structuredClone(value.response); }
      if (value.resolution === "cancelled" && !request.answer) request.status = "cancelled";
      if (answer) {
        request.answer = answer;
        request.status = "answered";
        request.delivery = { state: "delivered" };
      }
      this.transition(request, `native_${value.resolution}`);
      await this.save();
    });
  }

  private dispatch(id: string): Promise<void> {
    const active = this.dispatching.get(id);
    if (active) return active;
    const pending = this.dispatchOnce(id).finally(() => this.dispatching.delete(id));
    this.dispatching.set(id, pending);
    return pending;
  }

  private async dispatchOnce(id: string): Promise<void> {
    let snapshot = structuredClone(this.find(id));
    const submissionId = dispatchSubmission(snapshot);
    if (!submissionId || snapshot.delivery.state === "delivered") return;
    const valid = !this.options.validateScope || await this.options.validateScope(snapshot);
    const admitted = await this.exclusive(async () => {
      const request = this.find(id);
      if (request.delivery.state === "delivered" || dispatchSubmission(request) !== submissionId) return false;
      if (!valid || request.scope.key !== snapshot.scope.key) {
        request.status = "superseded";
        this.transition(request, "superseded", "The owning execution or requested scope changed before delivery.");
        await this.save(); return false;
      }
      request.delivery = { ...request.delivery, state: "delivering" };
      this.transition(request, "delivery_started");
      await this.save();
      snapshot = structuredClone(request);
      return true;
    });
    if (!admitted) return;
    let delivery: HumanRequestDelivery;
    try {
      if (!snapshot.recovery && snapshot.answer && snapshot.native && this.options.native && snapshot.scope.tabId && snapshot.scope.executionId) {
        const input = { tabId: snapshot.scope.tabId, executionId: snapshot.scope.executionId, requestId: snapshot.native.requestId,
          submissionId: snapshot.answer.submissionId, response: nativeResponse(snapshot) };
        const retained = await this.options.native.humanAnswerReceipt(input);
        const result = retained ?? (snapshot.native.resolution === "pending" ? await this.options.native.answerHumanRequest(input) : undefined);
        if (result?.state === "nativeAccepted") delivery = { state: "delivered" };
        else if (!result || result.state === "queued" && result.reason === "ownerContinuationRequired") delivery = await this.continueOwned(snapshot);
        else delivery = { state: result.state === "unknown" ? "unknown" : "unavailable", reason: result.reason };
      } else delivery = await this.continueOwned(snapshot);
    } catch (error) { delivery = { state: "unknown", reason: error instanceof Error ? error.message : "The owning workflow did not acknowledge delivery." }; }
    await this.exclusive(async () => {
      const request = this.find(id);
      if (dispatchSubmission(request) !== submissionId) return;
      request.delivery = delivery;
      if (snapshot.recovery && delivery.state === "delivered") request.status = "superseded";
      this.transition(request, snapshot.recovery ? `secure_recovery_${delivery.state}` : `delivery_${delivery.state}`, delivery.reason);
      await this.save();
    });
  }

  private continueOwned(request: HumanRequest): Promise<HumanRequestDelivery> {
    return this.options.continueRequest?.(structuredClone(request)) ?? Promise.resolve({ state: "unavailable", reason: "The owning workflow has no continuation handler." });
  }
  private find(id: string): HumanRequest {
    const request = this.requests.find(request => request.id === id);
    if (!request) throw Object.assign(new Error("The human request does not exist."), { statusCode: 404 });
    return request;
  }
  private transition(request: HumanRequest, action: string, reason?: string): void {
    request.updatedAt = new Date().toISOString(); request.revision += 1;
    request.transitions.push({ at: request.updatedAt, action, attemptId: request.scope.attemptId, executionId: request.scope.executionId, ...(reason ? { reason } : {}) });
  }
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.serial.then(() => { if (this.persistenceError) throw this.persistenceError; return run(); }); this.serial = pending.catch(() => undefined); return pending;
  }
  private async save(): Promise<void> {
    try {
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      const handle = await fs.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(JSON.stringify({ version: 1, requests: this.requests })); await handle.sync(); }
      finally { await handle.close(); }
      await fs.rename(temporary, this.filePath);
      const directory = await fs.open(path.dirname(this.filePath), constants.O_RDONLY | constants.O_DIRECTORY);
      try { await directory.sync(); } finally { await directory.close(); }
      this.durableRequests = structuredClone(this.requests);
    } catch (error) {
      this.requests = structuredClone(this.durableRequests);
      this.persistenceError = error;
      throw error;
    }
    for (const listener of this.listeners) listener();
  }

}

function conflict(message: string): never { throw Object.assign(new Error(message), { statusCode: 409 }); }
function invalid(message: string): never { throw Object.assign(new Error(message), { statusCode: 400 }); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function bounded(value: unknown, limit = 16000): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= limit; }
function validateCreate(value: HumanRequestCreate): void {
  if (!record(value) || !record(value.owner) || !["forge", "hardware"].includes(value.owner.kind) || !bounded(value.owner.id, 512) || !bounded(value.owner.label, 1024) ||
    !record(value.scope) || !bounded(value.scope.key, 4096) || !bounded(value.scope.action) || !Array.isArray(value.scope.issueNumbers) || value.scope.issueNumbers.length > 100 || value.scope.issueNumbers.some(number => !Number.isSafeInteger(number) || number < 1) ||
    new Set(value.scope.issueNumbers).size !== value.scope.issueNumbers.length ||
    !["question", "approval", "setup", "review"].includes(value.kind) || !bounded(value.title, 1024) || !bounded(value.question) || !bounded(value.reason) || value.id !== undefined && !bounded(value.id, HUMAN_REQUEST_ID_MAX_LENGTH)) invalid("The human request scope and question are required.");
  for (const key of ["tabId", "executionId", "attemptId"] as const) if (value.scope[key] !== undefined && !bounded(value.scope[key], 512)) invalid("The human request execution scope is invalid.");
  if (value.scope.headSha !== undefined && (typeof value.scope.headSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.scope.headSha))) invalid("The human request head must be an exact commit SHA.");
  if (value.scope.artifact !== undefined && (!record(value.scope.artifact) || !bounded(value.scope.artifact.path, 4096) || path.isAbsolute(value.scope.artifact.path) || value.scope.artifact.path.split(/[\\/]/).includes("..") ||
    value.scope.artifact.revision !== undefined && !bounded(value.scope.artifact.revision, 512))) invalid("The human request artifact is invalid.");
  if (value.questions !== undefined) {
    if (!Array.isArray(value.questions) || value.questions.length > 20 || value.questions.some(question => !record(question) || !bounded(question.id, 512) || !bounded(question.header, 1024) || !bounded(question.question) ||
      question.allowFreeform !== undefined && typeof question.allowFreeform !== "boolean" || question.options !== undefined && (!Array.isArray(question.options) || question.options.length > 20 ||
      question.options.some(option => !record(option) || !bounded(option.label, 1024) || option.description !== undefined && !bounded(option.description, 4096))))) invalid("The human request questions are invalid.");
    if (new Set(value.questions.map(question => question.id)).size !== value.questions.length) invalid("Human question identities must be unique.");
  }
  if (value.kind !== "approval" && !value.questions?.length) invalid("A non-approval request must provide structured questions.");
  if (value.native?.requiresSecureInput !== undefined && typeof value.native.requiresSecureInput !== "boolean") invalid("The native secure input policy is invalid.");
  if (value.native?.params !== undefined && !record(value.native.params)) invalid("The native request parameters are invalid.");
  if (value.native !== undefined && (!record(value.native) || !["codex", "claude"].includes(value.native.providerId) ||
    !(bounded(value.native.requestId, 512) || typeof value.native.requestId === "number" && Number.isSafeInteger(value.native.requestId)) || !bounded(value.native.method, 512) ||
    !["pending", "answered", "cleared", "cancelled", "denied"].includes(value.native.resolution))) invalid("The native human request identity is invalid.");
}
function validateStored(value: HumanRequest): void {
  validateCreate(value);
  if (!bounded(value.id, HUMAN_REQUEST_ID_MAX_LENGTH) || !Number.isSafeInteger(value.revision) || value.revision < 1 || !["waiting", "answered", "cancelled", "superseded"].includes(value.status) ||
    !Array.isArray(value.transitions) || value.transitions.some(transition => !record(transition) || !bounded(transition.at, 128) || !bounded(transition.action, 512)) ||
    !record(value.delivery) || !["pending", "delivering", "delivered", "unknown", "unavailable"].includes(value.delivery.state) || !bounded(value.createdAt, 128) || !bounded(value.updatedAt, 128) ||
    !Number.isFinite(Date.parse(value.createdAt)) || !Number.isFinite(Date.parse(value.updatedAt)) ||
    value.transitions.some(transition => !Number.isFinite(Date.parse(transition.at))) ||
    value.status === "answered" && !value.answer || value.status === "waiting" && value.answer !== undefined) throw new Error("The persisted human request is invalid.");
  if (value.answer) {
    validateAnswer(value.answer, value);
    if (!["cloudx", "native"].includes(value.answer.provenance) || !bounded(value.answer.answeredAt, 128)) throw new Error("The persisted human answer is invalid.");
  }
  if (value.recovery !== undefined && (!record(value.recovery) || value.recovery.kind !== "reissue_secure_input" ||
      !validSubmissionId(value.recovery.submissionId) || !bounded(value.recovery.requestedAt, 128) || !Number.isFinite(Date.parse(value.recovery.requestedAt)) ||
      Object.keys(value.recovery).some(key => !["kind", "submissionId", "requestedAt"].includes(key)) ||
      value.owner.kind !== "forge" || !requiresSecureInput(value.native) || value.answer || value.status === "answered"))
    throw new Error("The persisted secure prompt recovery is invalid.");
}

function validSubmissionId(value: unknown): value is string { return bounded(value, 96) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value); }
function dispatchSubmission(request: HumanRequest): string | undefined {
  return request.status === "answered" && request.answer?.provenance === "cloudx" ? request.answer.submissionId
    : request.status === "waiting" && request.recovery ? request.recovery.submissionId : undefined;
}

function validateAnswer(value: HumanRequestAnswerInput, request: HumanRequest): void {
  if (!record(value) || !Number.isSafeInteger(value.revision) || !bounded(value.scopeKey, 4096) || !bounded(value.submissionId, 96) || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value.submissionId) || !record(value.answers) || Object.keys(value.answers).length > 20 || Object.values(value.answers).some(answer => !bounded(answer)) ||
    value.decision !== undefined && !["approve", "decline", "request_changes"].includes(value.decision)) invalid("The human answer is invalid.");
  if (request.kind === "approval" && !value.decision) invalid("An approval requires approve, decline, or request changes.");
  if (request.questions.some(question => !bounded(value.answers[question.id]))) invalid("Answer every requested question.");
  if (Object.keys(value.answers).some(id => !request.questions.some(question => question.id === id)) && request.questions.length) invalid("The answer contains an unknown question.");
  if (!value.decision && !Object.keys(value.answers).length) invalid("An answer is required.");
}
function answerContent(value: HumanRequestAnswerInput): unknown { return { scopeKey: value.scopeKey, decision: value.decision, answers: Object.fromEntries(Object.entries(value.answers).sort(([a], [b]) => a.localeCompare(b))) }; }
function nativeAnswers(value: NativeHumanRequestObservation, questions: HumanRequest["questions"]): Record<string, string> {
  const answers = record(value.response?.answers) ? value.response.answers : {};
  return Object.fromEntries(questions.map(question => {
    const response = answers[question.id];
    if (response !== undefined && (!record(response) || !Array.isArray(response.answers) || response.answers.some(answer => typeof answer !== "string"))) invalid("The native human answer is invalid.");
    const text = record(response) ? (response.answers as string[]).join("\n") : "";
    return [question.id, text.trim() ? text : "[Not answered in native client]"];
  }));
}

function nativeResponse(request: HumanRequest): Record<string, unknown> {
  const answer = request.answer!;
  if (request.native?.method === "item/tool/requestUserInput") return { answers: Object.fromEntries(Object.entries(answer.answers).map(([id, value]) => [id, { answers: [value] }])) };
  if (request.native?.method === "item/permissions/requestApproval") {
    const requested = request.native.params?.permissions;
    if (!record(requested)) throw new Error("The requested native permission profile is unavailable.");
    return { permissions: answer.decision === "approve" ? Object.fromEntries(Object.entries(requested).filter(([, value]) => value !== null)) : {}, scope: "turn" };
  }
  if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(request.native?.method ?? "")) return { decision: answer.decision === "approve" ? "accept" : "decline" };
  throw new Error("This native request requires its provider-specific answer interface.");
}

export function nativeHumanRequestContent(value: NativeHumanRequestObservation): Pick<HumanRequestCreate, "kind" | "title" | "question" | "reason" | "questions"> {
  const params = value.params;
  if (value.method === "item/tool/requestUserInput") {
    const questions = Array.isArray(params.questions) ? params.questions : [];
    return { kind: "question", title: "Worker needs your answer", question: questions.map(question => String(question.question)).join("\n"),
      reason: "The original native execution is waiting for these answers.",
      questions: questions.map(question => ({ id: question.id, header: question.header ?? "Question", question: question.question,
        allowFreeform: !questions.some(question => question.isSecret === true),
        ...(Array.isArray(question.options) ? { options: question.options.map((option: { label: string; description?: string }) => ({ label: option.label, description: option.description })) } : {}) })) };
  }
  const command = typeof params.command === "string" ? params.command : Array.isArray(params.command) ? params.command.join(" ") : undefined;
  const question = value.method === "item/permissions/requestApproval" ? `Grant these exact permissions for this turn?\n${JSON.stringify(params.permissions, null, 2)}` :
    params.networkApprovalContext ? `Approve this managed network request?\n${JSON.stringify(params.networkApprovalContext, null, 2)}` :
    value.method === "item/commandExecution/requestApproval" ? `Approve this command?${command ? `\n${command}` : ""}` :
    `Approve this file change?\n${JSON.stringify(params.proposedChanges ?? { itemId: params.itemId, grantRoot: params.grantRoot }, null, 2)}`;
  return { kind: "approval", title: "Worker requests approval", question, reason: typeof params.reason === "string" && params.reason.trim() ? params.reason : "Approve only this requested native action.", questions: [] };
}

export function nativeHumanRequestCreate(value: NativeHumanRequestObservation, binding: Pick<HumanRequestCreate, "owner" | "scope">): HumanRequestCreate {
  const content = nativeHumanRequestContent(value);
  const action = value.method === "item/tool/requestUserInput" ? content.question : JSON.stringify({ method: value.method, params: value.params });
  return { ...binding, ...content, scope: { ...binding.scope, action,
    key: createHash("sha256").update(JSON.stringify([binding.scope.key, value.executionId, value.requestId, action])).digest("hex") } };
}

function nativeIdentity(native: HumanRequest["native"]): unknown {
  if (!native) return undefined;
  return { providerId: native.providerId, requestId: native.requestId, method: native.method, params: native.params, requiresSecureInput: native.requiresSecureInput, threadId: native.threadId, turnId: native.turnId };
}

function requiresSecureInput(native?: { method: string; params?: Record<string, unknown>; requiresSecureInput?: boolean }): boolean {
  return native?.method === "item/tool/requestUserInput" && (native.requiresSecureInput === true ||
    Array.isArray(native.params?.questions) && native.params.questions.some(question => record(question) && question.isSecret === true));
}
function redactedResponse(params: Record<string, unknown>): Record<string, unknown> {
  const questions = Array.isArray(params.questions) ? params.questions : [];
  return { answers: Object.fromEntries(questions.filter(question => record(question) && typeof question.id === "string")
    .map(question => [question.id, { answers: ["[Secret answer redacted]"] }])) };
}
