import fs from "node:fs/promises";
import path from "node:path";
import { PluginSessionLaunchCleanupError, PluginSessionNotStartedError, PluginSessionOwnershipError, type PreparedTabAgentLaunch } from "@cloudx/plugin-api";
import { isRecord, type CodexReasoningEffort } from "@cloudx/shared";

import { AppServerClient, type AppServerTransport } from "../appServer/AppServerClient.js";
import type { AppServerContext, SessionStore } from "../sessionStore.js";
import { OwnedAppServerTransport } from "../appServer/OwnedAppServerTransport.js";
import { readDirectoryIdentity, sameDirectoryIdentity, isDurableDirectoryIdentity, type DirectoryIdentity } from "../directoryIdentity.js";
import { openOwnedDirectoryNoFollow, type OwnedDirectoryIdentity } from "../jsonStateFile.js";
import { CodexStateSources, sameCodexSource, type ResolvedCodexStateSource } from "../plugins/CodexStateSources.js";

type ConversationDirectory = DirectoryIdentity;

export interface ReviewConversationBinding {
  source: ResolvedCodexStateSource;
  sqliteHome: ConversationDirectory;
  sqliteHomeVerified?: true;
  originView: OwnedDirectoryIdentity;
  creating: boolean;
  threadId?: string;
}

interface ConversationTransport extends AppServerTransport { finish(): Promise<void>; terminate(): Promise<void> }

interface PrepareConversationOptions {
  purpose: "review" | "batch";
  binding?: ReviewConversationBinding;
  model: string;
  reasoningEffort: CodexReasoningEffort;
  save: (binding: ReviewConversationBinding | undefined) => Promise<void>;
}

// Standing context for a preserved review or batch conversation. Codex
// receives it as an injected item; Claude receives it before the first prompt.
export function forgeConversationContext(purpose: "review" | "batch", cwd: string): string {
  return purpose === "batch"
    ? `This conversation belongs to one Forge issue batch in ${JSON.stringify(cwd)}. Retain the combined requirements, member identities, implementation decisions and validation history across pauses, review feedback and rebases. Continue from the current owned checkout and preserve its working files.`
    : `This conversation belongs to one Forge review worker in ${JSON.stringify(cwd)}. Retain prior review findings as context, and assess each requested revision from the current owned checkout.`;
}

/** Creates one durable worker thread and verifies that exact thread on later launches. */
export class ForgeReviewConversation {
  constructor(
    private readonly dataDir: string,
    private readonly sessions: Pick<SessionStore, "withAppServerContext">,
    private readonly createTransport: (owner: AppServerContext, launch: PreparedTabAgentLaunch, signal?: AbortSignal) => Promise<ConversationTransport> = (owner, launch, signal) => OwnedAppServerTransport.create(owner, launch, signal),
  ) {}

  prepare(
    launch: PreparedTabAgentLaunch,
    options: PrepareConversationOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.sessions.withAppServerContext(signal, owner => this.prepareOwned(owner, launch, options));
  }

  private async prepareOwned(owner: AppServerContext, launch: PreparedTabAgentLaunch, options: PrepareConversationOptions): Promise<string> {
    const signal = owner.signal;
    const sources = new CodexStateSources(this.dataDir);
    let transport: ConversationTransport | undefined;
    let client: AppServerClient | undefined;
    let preparationError: Error | undefined;
    let abortError: unknown;
    let creatingThread = false;
    const abort = () => {
      if (creatingThread) return;
      try { client?.close(); } catch (error) { abortError = error; }
    };
    try {
      signal?.throwIfAborted();
      const source = await sources.readBinding(launch.tabId, signal);
      if (!source || launch.env.CODEX_HOME !== sources.viewPath(launch.tabId))
        throw new Error("Worker conversation requires the prepared Codex source overlay.");
      const sqlitePath = launch.env.CODEX_SQLITE_HOME?.trim();
      if (!sqlitePath || !path.isAbsolute(sqlitePath)) throw new Error("Worker conversation requires an absolute Codex SQLite home.");
      const view = await directory(launch.env.CODEX_HOME);
      let binding = options.binding;
      if (binding && !sameSource(binding.source, source))
        throw new Error("The worker conversation source changed. Its existing context was preserved.");
      if (binding?.creating) throw new Error("Worker conversation initialization is unresolved. Its pending context was preserved.");
      if (binding) {
        const origin = await openReviewSessionView(sources, binding.originView, binding.source);
        await origin.close();
      }
      const appServerTransport = await this.createTransport(owner, launch, signal);
      transport = appServerTransport;
      client = new AppServerClient(owner, () => appServerTransport);
      signal?.addEventListener("abort", abort, { once: true });
      signal?.throwIfAborted();
      await client.initialize();
      const effective = await client.request("config/read", { includeLayers: false });
      if (!isRecord(effective) || !isRecord(effective.config)) throw new Error("Native SQLite configuration could not be verified.");
      const effectiveSqlite = effective.config.sqlite_home ?? sqlitePath;
      if (typeof effectiveSqlite !== "string" || !path.isAbsolute(effectiveSqlite)) throw new Error("Native SQLite configuration requires an absolute home.");
      const sqliteHome = await directory(effectiveSqlite);
      if (binding && !sameDirectory(binding.sqliteHome, sqliteHome)) throw new Error("The worker conversation SQLite home changed. Its existing context was preserved.");
      if (!binding) {
        binding = { source, sqliteHome, sqliteHomeVerified: true, originView: view, creating: true };
        await options.save(binding);
        if (signal?.aborted) {
          await options.save(undefined);
          signal.throwIfAborted();
        }
        creatingThread = true;
        const started = await client.request("thread/start", {
          cwd: launch.cwd, model: options.model, ephemeral: false,
          approvalPolicy: "never", sandbox: "danger-full-access",
          config: { model_reasoning_effort: options.reasoningEffort },
        });
        const threadId = this.requireThreadIdentity(started, launch.cwd).id;
        binding = { ...binding, threadId };
        await options.save(binding);
        const initialized = await client.request("thread/inject_items", {
          threadId,
          items: [{
            type: "message", role: "user",
            content: [{ type: "input_text", text: `${forgeConversationContext(options.purpose, launch.cwd)} Wait for the ${options.purpose} request before starting work.` }],
          }],
        });
        if (!isRecord(initialized) || Object.keys(initialized).length !== 0)
          throw new Error("Codex did not confirm the worker context was initialized.");
        binding = { ...binding, creating: false };
        await options.save(binding);
        const unsubscribed = await client.request("thread/unsubscribe", { threadId });
        if (!isRecord(unsubscribed) || unsubscribed.status !== "unsubscribed")
          throw new Error("Codex did not confirm the new worker thread was saved and unloaded.");
      }
      const threadId = binding.threadId!;
      const resumed = await client.request("thread/resume", { threadId, excludeTurns: true });
      this.requireThreadIdentity(resumed, launch.cwd, threadId);
      const unsubscribed = await client.request("thread/unsubscribe", { threadId });
      if (!isRecord(unsubscribed) || unsubscribed.status !== "unsubscribed")
        throw new Error("Codex did not confirm the worker conversation was unloaded.");
      await transport.finish();
      creatingThread = false;
      await sources.assertCurrent(source, signal);
      signal?.throwIfAborted();
      return threadId;
    } catch (error) {
      const cause = signal?.aborted && signal.reason !== error
        ? new AggregateError([error, signal.reason], signal.reason instanceof Error ? signal.reason.message : "Worker conversation preparation was cancelled.")
        : error;
      preparationError = error instanceof PluginSessionOwnershipError ? error : new PluginSessionNotStartedError(cause);
      throw preparationError;
    } finally {
      signal?.removeEventListener("abort", abort);
      const errors: unknown[] = abortError ? [abortError] : [];
      try { client?.close(); } catch (error) { errors.push(error); }
      try { await transport?.terminate(); } catch (error) { errors.push(error); }
      try { await sources.dispose(); } catch (error) { errors.push(error); }
      if (errors.length) {
        const cleanupError = errors.length === 1 ? errors[0] : new AggregateError(errors);
        if (preparationError) throw new PluginSessionLaunchCleanupError(preparationError, cleanupError, "Worker conversation cleanup is incomplete. Local resources were preserved.");
        if (cleanupError instanceof PluginSessionOwnershipError) throw cleanupError;
        throw new PluginSessionOwnershipError("Worker conversation cleanup is incomplete. Local resources were preserved.", { cause: cleanupError });
      }
    }
  }

  private requireThreadIdentity(result: unknown, cwd: string, expectedId?: string): Record<string, unknown> & { id: string } {
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : undefined;
    if (!thread || !isThreadId(thread.id) || expectedId !== undefined && thread.id !== expectedId ||
      thread.cwd !== cwd || thread.ephemeral !== false)
      throw new Error("Codex returned a worker conversation that does not match its owned checkout.");
    return thread as Record<string, unknown> & { id: string };
  }
}

/** Retires launch material while keeping native history paths resolvable. */
export async function retireReviewSessionView(dataDir: string, tabId: string, expected: OwnedDirectoryIdentity, binding: ReviewConversationBinding): Promise<void> {
  const { source, originView } = binding;
  const sources = new CodexStateSources(dataDir, { CODEX_HOME: source.home });
  try {
    if (sources.viewPath(tabId) !== expected.path) throw new Error("Worker session view ownership does not match.");
    const isOrigin = expected.path === originView.path;
    if (isOrigin) {
      const current = await directory(expected.path);
      if (!sameDirectory(expected, current) || !sameDirectory(originView, current)) throw new Error("Worker conversation origin view ownership changed.");
    }
    const view = await openReviewSessionView(sources, expected, source);
    try {
      const retained = new Set(isOrigin ? [".cloudx-source.json", "sessions", "archived_sessions"] : []);
      for (const name of await fs.readdir(path.dirname(view.childPath(".cloudx-source.json")))) {
        if (!retained.has(name)) await fs.rm(view.childPath(name), { recursive: true });
      }
      await view.assertCurrent();
      if (!isOrigin) await view.remove();
    } finally { await view.close(); }
  } finally { await sources.dispose(); }
}

async function openReviewSessionView(sources: CodexStateSources, expected: OwnedDirectoryIdentity, source: ResolvedCodexStateSource) {
  const tabId = path.basename(expected.path);
  if (sources.viewPath(tabId) !== expected.path) throw new Error("Worker session view ownership does not match.");
  const bound = await sources.readBinding(tabId);
  if (!bound || !sameSource(source, bound)) throw new Error("Worker session source changed; its view was preserved.");
  await sources.assertCurrent(source);
  const view = await openOwnedDirectoryNoFollow(path.dirname(expected.path), expected.path, "Worker session view", expected);
  try {
    for (const name of ["sessions", "archived_sessions"]) {
      const link = view.childPath(name);
      if (!(await fs.lstat(link)).isSymbolicLink() || await fs.realpath(link) !== path.join(source.home, name))
        throw new Error("Worker session history link changed; its view was preserved.");
    }
    return view;
  } catch (error) {
    await view.close();
    throw error;
  }
}

async function directory(candidate: string): Promise<ConversationDirectory> {
  return readDirectoryIdentity(candidate, "Codex conversation storage");
}

const sameDirectory = sameDirectoryIdentity;
const sameSource = sameCodexSource;

function isThreadId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value);
}

export function isReviewConversationBinding(value: unknown): value is ReviewConversationBinding {
  if (!isRecord(value) || !isRecord(value.source) || !isRecord(value.sqliteHome) || !isRecord(value.originView)) return false;
  const { source, sqliteHome, originView } = value;
  return [source.durable, sqliteHome.durable, originView.durable].every(value => value === undefined || isDurableDirectoryIdentity(value)) &&
    (value.sqliteHomeVerified === undefined || value.sqliteHomeVerified === true) &&
    source.sourceId === "shared" && typeof source.home === "string" && path.isAbsolute(source.home) &&
    [source.dev, source.ino, sqliteHome.dev, sqliteHome.ino, originView.dev, originView.ino].every(part => typeof part === "string" && /^\d+$/u.test(part)) &&
    typeof sqliteHome.path === "string" && path.isAbsolute(sqliteHome.path) &&
    typeof originView.path === "string" && path.isAbsolute(originView.path) &&
    (value.creating === true && (value.threadId === undefined || isThreadId(value.threadId)) || value.creating === false && isThreadId(value.threadId));
}
