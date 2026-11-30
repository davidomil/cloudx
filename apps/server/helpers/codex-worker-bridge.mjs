import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { WebSocketServer, WebSocket } from "ws";
import { CodexPickerHandoff } from "./codex-picker-handoff.mjs";
import { CodexConversationSelection } from "./codex-conversation-selection.mjs";
import { CodexConversationForks } from "./codex-conversation-forks.mjs";
import { CodexWorkspaceScope } from "./codex-workspace-scope.mjs";
import { CodexRemotePermissions } from "./codex-remote-permissions.mjs";
import { forwardNativeOutput, MAX_NATIVE_OUTPUT_BYTES } from "./codex-worker-output.mjs";
import { CodexCommandDetailsCapture, saveCommandDetails } from "./codex-command-details.mjs";
import { CodexNativeWorkObservation } from "./codex-native-work.mjs";
import { CodexBackendDiagnostics } from "./codex-backend-diagnostics.mjs";
import { CodexResumeTimings } from "./codex-resume-timings.mjs";
import { CooperationNativeControl } from "./cooperation-native-control.mjs";
import { CodexCooperationFeedback } from "./cooperation-codex-feedback.mjs";

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_AUXILIARY_THREADS = 32;
const TOKEN_ENV = "CLOUDX_CODEX_WORKER_TOKEN";

/** Observe the native protocol between the actual worker and its native TUI. */
export class CodexWorkerTurn {
  constructor(binding, save, saveFinal) {
    this.binding = binding;
    this.save = save;
    this.saveFinal = saveFinal;
    this.request = undefined;
    this.turn = undefined;
    this.earlyCompletions = [];
    this.auxiliaryThreadRequests = new Set();
    this.auxiliaryThreads = new Set();
  }

  fromClient(message) {
    if (message.method === "thread/start" && ["system", "thread_title"].includes(message.params?.threadSource) && message.params?.ephemeral === true) {
      if (message.id == null) throw new Error("Native auxiliary thread/start is missing its request identity.");
      if (this.auxiliaryThreadRequests.size + this.auxiliaryThreads.size >= MAX_AUXILIARY_THREADS)
        throw new Error("Native auxiliary thread tracking exceeded its limit.");
      this.auxiliaryThreadRequests.add(message.id);
      return;
    }
    if (message.method === "thread/unsubscribe") {
      this.auxiliaryThreads.delete(message.params?.threadId);
      return;
    }
    if (message.method !== "turn/start") return;
    const threadId = message.params?.threadId;
    if (typeof threadId !== "string" || !threadId || message.id == null)
      throw new Error("Native worker turn/start is missing its request or thread identity.");
    if (this.auxiliaryThreads.has(threadId)) return;
    if (this.request) throw new Error("A Forge attempt cannot start another Codex turn.");
    if (this.binding.expectedThreadId && threadId !== this.binding.expectedThreadId)
      throw new Error("Native worker selected a different conversation than its prepared thread.");
    this.request = { id: message.id, threadId };
  }

  fromServer(message) {
    // Only the reply to an observed ephemeral system-thread request can admit
    // auxiliary turns. Request-ID prefixes and thread notifications are not proof.
    if (!message.method && this.auxiliaryThreadRequests.delete(message.id)) {
      const threadId = message.result?.thread?.id;
      if (!message.error && typeof threadId === "string" && threadId) {
        if (threadId === this.request?.threadId || threadId === this.binding.expectedThreadId)
          throw new Error("Native auxiliary creation returned the worker thread.");
        this.auxiliaryThreads.add(threadId);
      }
      return;
    }
    if (!this.request || this.turn?.status !== undefined && this.turn.status !== "running") return;
    if (!this.turn && message.id === this.request.id && !message.method) {
      const turnId = message.result?.turn?.id;
      if (typeof turnId !== "string" || !turnId)
        throw new Error(`Native worker turn/start failed: ${message.error?.message ?? "missing turn identity"}`);
      this.turn = {
        workerId: this.binding.workerId, attemptId: this.binding.attemptId,
        ...(this.binding.executionId ? { executionId: this.binding.executionId } : {}),
        threadId: this.request.threadId, turnId, status: "running"
      };
      this.save(this.turn);
      for (const completion of this.earlyCompletions) this.complete(completion);
      this.earlyCompletions = [];
    }
    if (message.method === "item/completed" && message.params?.threadId === this.turn?.threadId && message.params?.turnId === this.turn?.turnId && message.params?.item?.phase === "final_answer")
      this.preserveFinal(message.params.item);
    if (message.method !== "turn/completed" || message.id != null) return;
    if (!this.turn) {
      if (message.params?.threadId === this.request.threadId) {
        if (this.earlyCompletions.length >= 32) throw new Error("Native worker completion queue exceeded its limit.");
        this.earlyCompletions.push(message.params);
      }
      return;
    }
    this.complete(message.params);
  }

  complete(params) {
    if (!this.turn || this.turn.status !== "running" || params?.threadId !== this.turn.threadId || params?.turn?.id !== this.turn.turnId) return;
    const status = params.turn.status;
    if (!["completed", "interrupted", "failed"].includes(status)) return;
    const error = params.turn.error?.message;
    // Native turn/completed contains only the final agent message summary.
    for (const item of params.turn.items ?? []) this.preserveFinal(item);
    const code = params.turn.error?.codexErrorInfo ?? params.turn.error?.codex_error_info;
    const nativeError = typeof code === "string" && code.trim() && code.length <= 256
      ? { code } : undefined;
    this.turn = { ...this.turn, status, ...(typeof error === "string" ? { error } : {}), ...(nativeError ? { nativeError } : {}) };
    this.save(this.turn);
  }

  preserveFinal(item) {
    if (!this.turn || item?.type !== "agentMessage" || item.phase === "commentary" || typeof item.text !== "string") return;
    if (Buffer.byteLength(item.text) > 1024 * 1024) throw new Error("Native final response exceeds the 1 MiB retention limit.");
    this.saveFinal?.({ ...this.turn, text: item.text });
  }
}

/** Records whether any turn is running, for switching a tab to another agent. */
export class CodexTurnActivity {
  constructor(save) {
    this.save = save;
    this.requests = new Set();
    this.running = new Set();
    this.lastStatus = undefined;
  }

  fromClient(message) {
    if (message.method === "turn/start" && message.id != null) this.requests.add(message.id);
  }

  fromServer(message) {
    if (!message.method && this.requests.delete(message.id)) {
      const turnId = message.result?.turn?.id;
      if (!message.error && typeof turnId === "string" && turnId) this.running.add(turnId);
    } else if (message.method === "turn/completed" && message.id == null) {
      this.running.delete(message.params?.turn?.id);
    } else return;
    const status = this.running.size ? "running" : "idle";
    if (status === this.lastStatus) return;
    this.lastStatus = status;
    this.save({ version: 1, status, updatedAt: new Date().toISOString() });
  }
}

export function saveTurnReceipt(receiptPath, value) {
  const temporary = `${receiptPath}.${randomBytes(8).toString("hex")}.tmp`;
  const file = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(file, JSON.stringify(value));
    fsyncSync(file);
  } finally { closeSync(file); }
  renameSync(temporary, receiptPath);
  const directory = openSync(path.dirname(receiptPath), constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

/** The enclosing terminal subreaper owns this bridge, both Codex processes, and every descendant. */
export async function runWorkerBridge(launch) {
  if (!launch.binding && !launch.selection) throw new Error("A native bridge execution binding is required.");
  const diagnostics = new CodexBackendDiagnostics((launch.selection ?? launch.binding).receiptPath);
  diagnostics.append(`\nCloudX native bridge started ${new Date().toISOString()}\n`);
  process.once("exit", () => diagnostics.close());
  let diagnosticsFailed = false;
  const recordDiagnostic = chunk => {
    if (diagnosticsFailed) return;
    try { diagnostics.append(chunk); }
    catch {
      diagnosticsFailed = true;
      fail(new Error("Private Codex backend diagnostics could not be saved."));
    }
  };
  const timings = new CodexResumeTimings(recordDiagnostic, launch.preparationMs);
  if (launch.configurationNotice) process.stderr.write(`${launch.configurationNotice}\n`);
  const token = randomBytes(32).toString("hex");
  let frontend;
  let phase = launch.startupPicker ? "picker" : "conversation";
  let retiredBackend = Promise.resolve();
  let handoffTimer;
  let handoffStep;
  let pickerConnection;
  let successor;
  const pickerHandoff = launch.startupPicker ? new CodexPickerHandoff() : undefined;
  const canStageSuccessor = () => phase === "picker" && !successor && pickerHandoff?.canStage &&
    !selection?.selectedThreadId && !selection?.pending.size && !turn;
  const server = new WebSocketServer({
    host: "127.0.0.1", port: 0, maxPayload: MAX_INPUT_BYTES,
    verifyClient: ({ req }) => phase !== "finishing" && !failure && !req.headers.origin &&
      req.headers.authorization === `Bearer ${token}` && (!frontend || canStageSuccessor())
  });
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const turn = launch.binding ? new CodexWorkerTurn(launch.binding,
    value => saveTurnReceipt(launch.binding.receiptPath, value),
    value => saveTurnReceipt(`${launch.binding.receiptPath}.final.json`, value)) : undefined;
  const workspace = launch.workspace ? new CodexWorkspaceScope(launch.workspace) : undefined;
  const selection = launch.selection ? new CodexConversationSelection(launch.selection,
    (value, origin) => {
      workspace?.recordSelection(value, origin);
      saveTurnReceipt(launch.selection.receiptPath, value);
    }) : undefined;
  const forks = launch.forks ? new CodexConversationForks(launch.forks, selection,
    value => saveTurnReceipt(launch.forks.receiptPath, value)) : undefined;
  if (forks && turn) throw new Error("Owned Codex workers cannot hand off interactive forks.");
  let permissions = launch.permissions ? new CodexRemotePermissions(launch.permissions) : undefined;
  const commands = launch.commandDetails ? new CodexCommandDetailsCapture(launch.commandDetails,
    value => saveCommandDetails(launch.commandDetails.receiptPath, value),
    { onError: error => recordDiagnostic(`CloudX command details: ${error.message}\n`) }) : undefined;
  // Activity only informs agent switching. A failed write must not end the session.
  const activity = launch.activity ? new CodexTurnActivity(value => {
    try { saveTurnReceipt(launch.activity.receiptPath, value); }
    catch (error) { recordDiagnostic(`CloudX turn activity: ${error.message}\n`); }
  }) : undefined;
  const workHealth = launch.workHealth ? new CodexNativeWorkObservation(launch.workHealth, value => {
    try { saveTurnReceipt(launch.workHealth.receiptPath, value); }
    catch (error) { recordDiagnostic(`CloudX native work health: ${error.message}\n`); }
  }, selection) : undefined;
  let controlForward;
  let cooperationControl;
  const cooperation = launch.cooperation ? new CodexCooperationFeedback({
    owned: Boolean(launch.binding),
    threadId: () => selection?.selectedThreadId ?? turn?.turn?.threadId ?? launch.binding?.expectedThreadId,
    connected: () => Boolean(controlForward) && phase === "conversation",
    skills: launch.cooperation.skills,
    boundary: () => { void cooperationControl?.boundary().catch(error => recordDiagnostic(`CloudX cooperation boundary: ${error.message}\n`)); },
    turn: value => { void cooperationControl?.turn(value).catch(error => recordDiagnostic(`CloudX cooperation turn: ${error.message}\n`)); },
    send: message => {
      if (!controlForward) throw new Error("The original Codex broker is disconnected.");
      workspace?.fromClient(message);
      workHealth?.fromClient(message);
      turn?.fromClient(message);
      activity?.fromClient(message);
      commands?.fromClient(message);
      controlForward(`${JSON.stringify(message)}\n`);
    }
  }) : undefined;
  if (cooperation) cooperationControl = await new CooperationNativeControl({
    ...launch.cooperation, providerId: "codex"
  }, envelope => cooperation.deliver(envelope)).start();
  if (!turn && !selection) throw new Error("A native bridge execution binding is required.");
  let finishing = false;
  let failure;
  let failureTimer;
  let tui;
  const retiringTuis = new Set();
  const showFailure = () => {
    clearTimeout(failureTimer);
    const message = stripVTControlCharacters(failure.message).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 512);
    const diagnosticPath = stripVTControlCharacters(diagnostics.path).replace(/[\x00-\x1f\x7f]/g, " ");
    process.stderr.write(`\r\nCloudX native worker bridge: ${message}\r\n${diagnosticsFailed ? "Backend diagnostics could not be saved; inspect retained file" : "Private backend diagnostics"}: ${diagnosticPath}\r\n`, () => process.exit(1));
  };
  const fail = error => {
    if (failure) return;
    failure = error;
    recordDiagnostic(`CloudX native worker bridge: ${error.message}\n`);
    if (!tui?.pid || tui.exitCode !== null || tui.signalCode !== null) showFailure();
    else {
      tui.kill("SIGTERM");
      failureTimer = setTimeout(() => tui.kill("SIGKILL"), 1_000);
    }
  };
  const awaitVisibleExit = () => {
    if (finishing) return;
    if (turn && turn.turn?.status !== "completed")
      throw new Error("Native visible client disconnected before its owned turn completed.");
    finishing = true;
    phase = "finishing";
    setTimeout(() => fail(new Error("Native visible client disconnected without exiting.")), 5_000);
  };
  server.on("error", fail);
  const armHandoffDeadline = () => {
    clearTimeout(handoffTimer);
    handoffTimer = setTimeout(() => fail(new Error(`Native picker handoff did not finish (${handoffStep}) within 5 seconds. Inspect private backend diagnostics.`)), 5_000);
  };
  const connectFrontend = (socket, promotion) => {
    if (frontend || phase === "finishing") { socket.close(); return; }
    frontend = socket;
    const picker = phase === "picker";
    if (phase === "handoff") phase = "conversation";
    let native;
    let retiring = false;
    let bootstrapping = Boolean(promotion);
    const bootstrapId = `cloudx-picker-initialize:${randomBytes(16).toString("hex")}`;
    let queuedBytes = 0;
    const queued = [];
    const forward = line => {
      if (finishing || retiring) return;
      if (native.stdin.writableLength + Buffer.byteLength(line) > MAX_INPUT_BYTES) throw new Error("Native worker input exceeds the size limit.");
      native.stdin.write(line);
    };
    controlForward = line => {
      if (!native || retiring || finishing) throw new Error("The original Codex broker is not at an input boundary.");
      forward(line);
    };
    socket.on("error", error => {
      if (["EPIPE", "ECONNRESET"].includes(error.code) && socket.readyState === WebSocket.CLOSING) return;
      fail(error);
    });
    const fromClient = data => {
      if (finishing || retiring) return;
      try {
        const message = JSON.parse(data.toString());
        if (picker) pickerHandoff.observeClient(message);
        cooperation?.fromClient(message);
        const fork = forks?.fromClient(message);
        if (fork?.error) { socket.send(JSON.stringify({ id: message.id, error: fork.error })); return; }
        workspace?.fromClient(message);
        timings.fromClient(message);
        permissions?.fromClient(message);
        if (!fork) selection?.fromClient(message);
        workHealth?.fromClient(message);
        turn?.fromClient(message);
        activity?.fromClient(message);
        commands?.fromClient(message);
        const line = `${JSON.stringify(message)}\n`;
        if (native && !bootstrapping) forward(line);
        else {
          queuedBytes += Buffer.byteLength(line);
          if (queuedBytes > MAX_INPUT_BYTES) throw new Error("Native picker handoff input exceeds the size limit.");
          queued.push(line);
        }
      } catch (error) { fail(error); }
    };
    socket.on("message", fromClient);
    const retirePicker = cancel => {
      if (retiring) return retiredBackend;
      retiring = true;
      controlForward = undefined;
      cooperation?.close();
      timings.disconnected();
      workspace?.pending.clear();
      workspace?.listings.clear();
      phase = "handoff";
      frontend = undefined;
      // No conversation or turn has been admitted on a startup picker. Stop
      // its read-only work instead of waiting for an unrelated list or preview.
      retiredBackend = native ? new Promise(resolve => {
        native.once("close", resolve);
        native.stdin.end();
        if (cancel) native.kill("SIGTERM");
      }) : Promise.resolve();
      socket.close();
      return retiredBackend;
    };
    if (picker) pickerConnection = { socket, forward, retire: retirePicker };
    socket.on("close", () => {
      // A retired socket cannot clear the successor's control or state.
      if (retiring) return;
      if (picker && successor) return;
      controlForward = undefined;
      cooperation?.close();
      timings.disconnected();
      workspace?.listings.clear();
      try {
        if (picker && !selection?.selectedThreadId && !selection?.pending.size && !turn?.request) {
          retirePicker(false);
          handoffStep = "waiting for a conversation or visible exit";
          armHandoffDeadline();
        } else awaitVisibleExit();
      } catch (error) { fail(error); }
    });
    if (promotion) fromClient(Buffer.from(JSON.stringify(promotion.message)));
    void retiredBackend.then(() => {
      if (finishing || socket.readyState !== WebSocket.OPEN) return;
      if (!promotion) clearTimeout(handoffTimer);
      else handoffStep = "initializing the conversation backend";
      // The remote TUI has initialized its local state before connecting. Start
      // the backend here so their first SQLite migrations cannot race.
      native = spawn(launch.command, launch.serverArgs, { stdio: ["pipe", "pipe", "pipe"] });
      timings.record("native_spawned");
      native.stderr.on("data", recordDiagnostic);
      native.stderr.on("error", fail);
      native.on("error", fail);
      native.stdin.on("error", error => {
        // Pending writes can outlive the client's close handshake. Its visible
        // exit still decides completion; a closed pipe cannot override it.
        if (error.code === "EPIPE" && (finishing || retiring)) return;
        fail(error);
      });
      native.stdout.on("error", fail);
      let backendExitTimer;
      native.on("exit", (code, signal) => {
        if (!finishing && !retiring)
          backendExitTimer = setTimeout(() => fail(new Error(`Codex app-server exited before its visible worker (${signal ?? code}).`)), 250);
      });
      native.on("close", (code, signal) => {
        clearTimeout(backendExitTimer);
        if (!finishing && !retiring) fail(new Error(`Codex app-server exited before its visible worker (${signal ?? code}).`));
      });
      const handOffFork = async fork => {
        retiring = true;
        phase = "fork-handoff";
        const oldTui = tui;
        retiringTuis.add(oldTui);
        const stoppedTui = new Promise(resolve => oldTui.once("close", resolve));
        const stoppedBackend = new Promise(resolve => native.once("close", (code, signal) => resolve({ code, signal })));
        const deadline = setTimeout(() => fail(new Error("Native fork source did not stop within 5 seconds.")), 5_000);
        try {
          // Hold the successful reply: the old TUI must never adopt the child.
          oldTui.kill("SIGTERM");
          native.stdin.end();
          socket.close();
          const [, backendExit] = await Promise.all([stoppedTui, stoppedBackend]);
          if (failure) return;
          if (backendExit.signal || backendExit.code !== 0)
            throw new Error(`Native fork backend failed during retirement (${backendExit.signal ?? backendExit.code}).`);
          // Backend close flushes the actual native fork and releases ownership
          // before another tab can resume it. The journal is durable and bounded.
          workspace?.recordSelection({ authority: "selected", ...fork }, { created: true });
          forks.publish(fork);
          workspace?.pending.clear();
          selection.pending.clear();
          selection.subscribedSelections.clear();
          forks.pending.clear();
          workHealth?.pending.clear();
          activity?.requests.clear();
          activity?.running.clear();
          commands?.resumeRequests.clear();
          commands?.historyRequests.clear();
          permissions = launch.permissions ? new CodexRemotePermissions(launch.permissions) : undefined;
          frontend = undefined;
          phase = "conversation";
          startTui([...launch.forks.resumeArgs, "--cd", fork.sourceCwd, "resume", fork.sourceId]);
        } finally { clearTimeout(deadline); retiringTuis.delete(oldTui); }
      };
      void forwardNativeOutput(native.stdout, socket, message => {
        if (retiring) return false;
        if (bootstrapping) {
          if (!message.method && message.id === bootstrapId) {
            if (message.error) throw new Error("Native picker successor backend initialization failed.");
            forward(`${JSON.stringify({ method: "initialized" })}\n`);
            bootstrapping = false;
            handoffStep = "confirming the selected conversation";
            for (const line of queued) forward(line);
            queued.length = 0;
            queuedBytes = 0;
          }
          return false;
        }
        const confirmed = promotion?.candidate.assertSelectionResponse(message);
        const fork = forks?.fromServer(message);
        if (fork === false) return false;
        if (fork) { void handOffFork(fork).catch(fail); return false; }
        const delivered = workspace?.fromServer(message, next => forward(`${JSON.stringify(next)}\n`)) !== false;
        timings.fromServer(message, delivered);
        if (!delivered) return false;
        if (picker && pickerHandoff.observeServer(message) === false) return false;
        permissions?.fromServer(message);
        selection?.fromServer(message);
        workHealth?.fromServer(message);
        turn?.fromServer(message);
        activity?.fromServer(message);
        commands?.fromServer(message);
        if (confirmed) {
          clearTimeout(handoffTimer);
          promotion.candidate.close();
          recordDiagnostic("CloudX picker handoff: selected conversation confirmed for this execution.\n");
        }
        return cooperation?.fromServer(message);
      }, { observeWhileDisconnected: () => picker && !retiring && Boolean(successor) }).catch(fail);
      if (promotion) forward(`${JSON.stringify({ ...promotion.initialize, id: bootstrapId })}\n`);
      else {
        for (const line of queued) forward(line);
        queued.length = 0;
        queuedBytes = 0;
      }
    }).catch(fail);
  };
  server.on("connection", socket => {
    if (!frontend) { connectFrontend(socket); return; }
    if (!canStageSuccessor()) { socket.close(); return; }
    const picker = pickerConnection;
    const candidate = pickerHandoff.stage(message => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const encoded = JSON.stringify(message);
      if (socket.bufferedAmount + Buffer.byteLength(encoded) > MAX_NATIVE_OUTPUT_BYTES) {
        abandon("successor metadata output exceeded the native output limit.");
        return;
      }
      socket.send(encoded, error => {
        if (error) abandon("successor metadata could not be delivered.");
      });
    }, message => picker.forward(`${JSON.stringify(message)}\n`));
    successor = { socket, candidate };
    recordDiagnostic("CloudX picker handoff: authenticated successor staged; picker remains authoritative.\n");
    const abandon = reason => {
      if (successor?.socket !== socket) return;
      clearTimeout(deadline);
      successor = undefined;
      candidate.close();
      recordDiagnostic(`CloudX picker handoff: ${reason}\n`);
      socket.terminate();
      if (picker.socket.readyState === WebSocket.CLOSED) {
        picker.retire(false);
        handoffStep = "waiting for visible exit after abandoned successor";
        armHandoffDeadline();
      }
    };
    const deadline = setTimeout(() => abandon("successor initialization timed out."), 5_000);
    socket.on("error", () => abandon("successor transport failed before selection."));
    socket.on("close", () => abandon("successor closed before selection."));
    const stageMessage = data => {
      if (successor?.socket !== socket) return;
      try {
        const promotion = candidate.fromClient(JSON.parse(data.toString()));
        if (!promotion) return;
        clearTimeout(deadline);
        successor = undefined;
        socket.off("message", stageMessage);
        handoffStep = "retiring the picker backend";
        armHandoffDeadline();
        picker.retire(true);
        recordDiagnostic("CloudX picker handoff: explicit selection accepted; retiring picker backend.\n");
        connectFrontend(socket, { ...promotion, candidate });
      } catch (error) { abandon(error.message); }
    };
    socket.on("message", stageMessage);
  });
  const startTui = args => {
    const child = spawn(launch.command, [
      "--remote", `ws://127.0.0.1:${server.address().port}`,
      "--remote-auth-token-env", TOKEN_ENV, ...args
    ], { stdio: "inherit", env: { ...process.env, [TOKEN_ENV]: token } });
    tui = child;
    child.on("error", fail);
    child.on("exit", async (code, signal) => {
      if (retiringTuis.has(child) && !failure) return;
      if (failure) { showFailure(); return; }
      finishing = true;
      // Exiting the bridge returns ownership to the terminal supervisor, which
      // reaps the app server and remaining tools before announcing terminal exit.
      await commands?.close();
      cooperation?.close();
      await cooperationControl?.close();
      process.exit(signal ? 1 : code ?? 1);
    });
  };
  startTui(launch.tuiArgs);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runWorkerBridge(JSON.parse(process.argv[2])).catch(error => {
    console.error(`CloudX native worker bridge: ${error.message}`);
    process.exit(1);
  });
}
