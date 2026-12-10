import os from "node:os";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type HTTPMethods } from "fastify";
import websocket from "@fastify/websocket";
import staticPlugin from "@fastify/static";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { registerRuntimeMetadata, type RuntimeMetadataReader } from "./system/RuntimeMetadata.js";
import path from "node:path";
import { Readable } from "node:stream";
import type { RawData, WebSocket } from "ws";

import { AGENT_ACCOUNT_ID_PATTERN, HUMAN_REQUEST_ID_MAX_LENGTH, isAgentProviderId, isAgentTab, isDirectoryOwnershipReconciliation, isAutomationGraphDocument, isUsableTabLayoutState, parseTerminalCapabilities, parseCodexCommandDetailsSnapshot, parsePlannerAccountSelection, type PlannerAccountSelection } from "@cloudx/shared";
import type { HookCallContext } from "@cloudx/plugin-api";
import type {
  ApplyWorkspaceLayoutTemplateRequest,
  AutomationDynamicOptionSource,
  AutomationPortOption,
  ConversationContextPermissionInput,
  CloudxConfigValues,
  RulesSkillsStore,
  CreateTabRequest,
  CreateWorkspaceLayoutTemplateRequest,
  CreateWorkspaceWindowRequest,
  HookCallRequest,
  AutomationGroup,
  AutomationRunStatus,
  AutomationTestCase,
  SearchWorkspaceWindowsRequest,
  StatePersistenceStatus,
  TerminalOutputBinding,
  TerminalResumeIdentity,
  TabLayoutNode,
  WorkspaceStateResponse,
  UpdateWorkspaceLayoutTemplateRequest,
  UpdateWorkspaceWindowRequest
} from "@cloudx/shared";

import type { AppConfig } from "./config.js";
import { ConfigService } from "./configService.js";
import { HardwareError } from "./hardware/HardwareError.js";
import { AsrClient } from "./asrClient.js";
import { DEFAULT_DOCUMENTATION_URL, DocumentationClient, DocumentationStartupError } from "./documentation/DocumentationClient.js";
import { DocumentationIngestQueue } from "./documentation/DocumentationIngestQueue.js";
import { DocumentationBackgroundEnrichment } from "./documentation/DocumentationBackgroundEnrichment.js";
import { CodexDocumentationEnrichmentRunner, DocumentationEnrichmentService } from "./documentation/DocumentationEnrichmentService.js";
import { reapDocumentationUploadSpool, spoolDocumentationUpload, type DocumentationUploadSpool } from "./documentation/DocumentationUploadSpool.js";
import { PathPolicy } from "./pathPolicy.js";
import { WorktreeService } from "./git/WorktreeService.js";
import { PluginRegistry } from "./pluginRegistry.js";
import { LOCAL_WEB_PROXY_MAX_BODY_BYTES, LocalWebProxy } from "./localWebProxy.js";
import { contentDispositionAttachment, FileTransferService, FileUploadTooLargeError } from "./fileTransfer.js";
import { CodexTerminalPlugin } from "./plugins/CodexTerminalPlugin.js";
import { CodexStateSources } from "./plugins/CodexStateSources.js";
import { CodexStorageService } from "./plugins/CodexStorageService.js";
import { CodexLaunchCacheLifecycle } from "./plugins/CodexLaunchCacheLifecycle.js";
import { ForgeArchiveRetirement } from "./forge/ForgeArchiveRetirement.js";
import { CodexSettingsPlugin } from "./plugins/CodexSettingsPlugin.js";
import { AgentAccountsPlugin } from "./plugins/AgentAccountsPlugin.js";
import { AgentAccountStore, type AccountOwnerComposition } from "./agents/AgentAccountStore.js";
import { ClaudeSettingsService } from "./agents/claude/ClaudeSettingsService.js";
import { ClaudeSettingsPlugin } from "./plugins/ClaudeSettingsPlugin.js";
import { AgentUsagePlugin } from "./plugins/AgentUsagePlugin.js";
import { AgentUsageLedger } from "./agents/usage/AgentUsageLedger.js";
import { AgentUsageRecorder } from "./agents/usage/AgentUsageRecorder.js";
import { UsageScanScheduler } from "./agents/usage/UsageScanScheduler.js";
import { AgentUsageService } from "./agents/usage/AgentUsageService.js";
import { ClaudeUsageReader } from "./agents/usage/ClaudeUsageReader.js";
import { CodexUsageReader } from "./agents/usage/CodexUsageReader.js";
import { AgentPricing } from "./agents/usage/pricing.js";
import { CodexSettingsService } from "./plugins/CodexSettingsService.js";
import { CodexConfigRepairService } from "./plugins/CodexConfigRepairService.js";
import { CodexUpdateService } from "./plugins/CodexUpdateService.js";
import { FileBrowserPlugin } from "./plugins/FileBrowserPlugin.js";
import { LocalWebPlugin } from "./plugins/LocalWebPlugin.js";
import { StandardTerminalPlugin } from "./plugins/StandardTerminalPlugin.js";
import { WorktreeManagerPlugin } from "./plugins/WorktreeManagerPlugin.js";
import { WorkspaceControlPlugin } from "./plugins/WorkspaceControlPlugin.js";
import { AudioAiPlugin } from "./plugins/AudioAiPlugin.js";
import { AutomationPlugin } from "./plugins/AutomationPlugin.js";
import { NotificationsPlugin } from "./plugins/NotificationsPlugin.js";
import { PluginDataStore } from "./plugins/PluginDataStore.js";
import { InstalledPluginInstallError, InstalledPluginService } from "./plugins/InstalledPluginService.js";
import { ForgePlugin } from "./plugins/ForgePlugin.js";
import { ForgeSettingsService } from "./forge/ForgeSettingsService.js";
import { forgeLog } from "./forge/ForgeLog.js";
import { HumanRequestService, nativeHumanRequestCreate } from "./requests/HumanRequestService.js";
import { registerHumanRequestRoutes } from "./requests/HumanRequestRoutes.js";
import { HardwareHumanRequests } from "./hardware/HardwareHumanRequests.js";
import { registerForgeHumanRequestRoutes } from "./forge/ForgeHumanRequestRoutes.js";
import { registerForgeWorkerReportRoutes } from "./forge/ForgeWorkerReportRoutes.js";
import { registerForgeValidationOperatorRoutes } from "./forge/ForgeValidationOperatorRoutes.js";
import { ForgeWorkflowService } from "./forge/ForgeWorkflowService.js";
import { ForgeRuntime } from "./forge/ForgeRuntime.js";
import { ForgeDisposableResources } from "./forge/ForgeDisposableResources.js";
import { registerForgeDisposableResourceRoutes } from "./forge/ForgeDisposableResourceRoutes.js";
import { registerForgeCheckoutEvidenceRoutes } from "./forge/ForgeCheckoutEvidenceRoutes.js";
import { registerForgeGitHistoryRoutes } from "./forge/ForgeGitHistoryRoutes.js";
import { registerForgeDiagnosticSnapshotRoutes } from "./forge/ForgeDiagnosticSnapshotRoutes.js";
import { ForgeWorkflowStore, ForgeWorkerReports } from "./forge/ForgeWorkflowStore.js";
import { ForgeConnectionService } from "./forge/connections/ForgeConnectionService.js";
import { ForgeConnectionStore } from "./forge/connections/ForgeConnectionStore.js";
import { ForgeRegistrationClient } from "./forge/connections/ForgeRegistrationClient.js";
import { registerForgeConnectionRoutes } from "./forge/connections/ForgeConnectionRoutes.js";
import { JiraPlugin } from "./plugins/JiraPlugin.js";
import { RulesSkillsPlugin } from "./plugins/RulesSkillsPlugin.js";
import { DocumentationPlugin } from "./plugins/DocumentationPlugin.js";
import { syncPluginContributions } from "./plugins/pluginContributions.js";
import { JiraIntegrationService } from "./jira/JiraIntegrationService.js";
import { JiraDashboardFilterStore } from "./jira/JiraDashboardFilterStore.js";
import { JiraPollingService } from "./jira/JiraPollingService.js";
import { SessionStore } from "./sessionStore.js";
import { CloudxUpdateService } from "./system/CloudxUpdateService.js";
import { registerCloudxUpdateRoutes, type CloudxUpdateApi } from "./system/CloudxUpdateRoutes.js";
import { WorkspaceLayoutStore } from "./workspace/WorkspaceLayoutStore.js";
import { WorkspaceCommandService } from "./workspace/WorkspaceCommandService.js";
import { RulesSkillsCatalogService } from "./rulesSkills/RulesSkillsCatalogService.js";
import { NodePtyTerminalProcessFactory } from "./terminal/NodePtyTerminalProcess.js";
import { DurableTerminalProcessFactory, terminalSocketPath } from "./terminal/DurableTerminalProcess.js";
import { TerminalReadiness } from "./terminal/TerminalReadiness.js";
import { MAX_TERMINAL_SCREEN_BYTES } from "./terminal/TerminalScreen.js";
import { SessionStateStore } from "./workspace/SessionStateStore.js";
import { VoiceController } from "./voice/VoiceController.js";
import { CodexExecVoicePlanner, runCodexExec } from "./voice/VoicePlanner.js";
import { createAgentExec } from "./agents/AgentExec.js";
import { AudioChunkQueue } from "./voice/AudioChunkQueue.js";
import { TabContextService } from "./context/TabContextService.js";
import { AppServerClient } from "./appServer/AppServerClient.js";
import { AppServerContextProvider } from "./appServer/AppServerContextProvider.js";
import { serializeError, summarizeClientContext, transcriptLogFields, type StructuredVoiceLogger } from "./voice/VoiceDebugLog.js";
import { HookRegistry } from "./hooks/HookRegistry.js";
import { registerCoreHooks } from "./hooks/coreHooks.js";
import { registerPluginActionHooks } from "./hooks/pluginActionHooks.js";
import { TriggerRegistry, registerPluginTriggers } from "./triggers/TriggerRegistry.js";
import { AutomationCatalogService, type AutomationDynamicOptionProvider, type AutomationDynamicOptionResult } from "./automation/AutomationCatalogService.js";
import { AutomationCompiler } from "./automation/AutomationCompiler.js";
import { AutomationExecutor } from "./automation/AutomationExecutor.js";
import { AutomationRepository, type AutomationGroupSave } from "./automation/AutomationRepository.js";
import { AutomationService } from "./automation/AutomationService.js";
import { AutomationTypeService } from "./automation/AutomationTypeService.js";
import { CloudxLogService } from "./logs/CloudxLogService.js";
import { registerLogRoutes } from "./logs/logRoutes.js";
import { WorkspaceCleanupService } from "./workspace/WorkspaceCleanupService.js";
import { registerWorkspaceCleanupRoutes } from "./workspace/WorkspaceCleanupRoutes.js";
import { redactUrlSearchAndHash } from "./urlRedaction.js";
import { CooperationPlugin } from "./plugins/CooperationPlugin.js";
import { BlackboardService } from "./cooperation/BlackboardService.js";
import { AgentCooperationContext } from "./cooperationAgent/AgentCooperationContext.js";
import { CooperationHost } from "./cooperationHost/CooperationHost.js";
import { registerCooperationRoutes } from "./cooperationHost/CooperationRoutes.js";
import { NativeAgentFeedbackPort } from "./cooperationAgent/NativeAgentFeedbackPort.js";
import { CooperationFeedbackDelivery } from "./cooperationAgent/CooperationFeedbackDelivery.js";
import { ForgeCooperationFeedback } from "./cooperationHost/ForgeCooperationFeedback.js";
import { HardwarePlugin } from "./plugins/HardwarePlugin.js";
import { HardwareService } from "./hardware/HardwareService.js";
import { HardwareTypeRegistry } from "./hardware/HardwareTypeRegistry.js";
import { createHardwareProviders } from "./hardware/transports/index.js";
import { AgentHardwareContext, ownerIdentity } from "./hardware/AgentHardwareContext.js";
import { HardwareOwnerMonitor } from "./hardware/HardwareOwnerMonitor.js";
import { registerHardwareRoutes } from "./hardware/HardwareRoutes.js";
import { hardwareCredentialResolver } from "./hardware/hardwareCredentials.js";
import { HardwareSshPasswords } from "./hardware/HardwareSshPasswords.js";
import { hardwareAgentReadiness } from "./hardware/HardwareAgentReadiness.js";
import { AgentLaunchRecords } from "./agents/AgentLaunchRecords.js";
import { registerLifecycleAdmission, registerLifecycleControl, registerLifecycleAttachments, type LifecycleRuntime } from "./lifecycle/LifecycleRuntime.js";
import { ApplicationWebSocket } from "./lifecycle/ApplicationWebSocket.js";
import { ApplicationRequests } from "./lifecycle/ApplicationRequests.js";
import type { RoutineApplicationRead } from "../../../scripts/release/application-request.mjs";
import { TerminalMemoryService } from "./system/TerminalMemoryService.js";
import { registerTerminalMemoryRoutes } from "./system/TerminalMemoryRoutes.js";

export interface AppServices {
  terminalProcesses?: DurableTerminalProcessFactory;
  terminalMemory?: TerminalMemoryService;
  hardware?: HardwareService;
  hardwarePasswords?: HardwareSshPasswords;
  hardwareContexts?: AgentHardwareContext;
  hardwareMonitor?: HardwareOwnerMonitor;
  cooperation?: BlackboardService;
  cooperationContexts?: AgentCooperationContext;
  cooperationReady?: Promise<void>;
  cooperationHost?: CooperationHost;
  cooperationFeedback?: CooperationFeedbackDelivery;
  cooperationNative?: NativeAgentFeedbackPort;
  humanRequests?: HumanRequestService;
  hardwareHumanRequests?: HardwareHumanRequests;
  forgeReports?: ForgeWorkerReports;
  cooperationForge?: ForgeCooperationFeedback;
  logs?: CloudxLogService;
  agentAccounts?: AgentAccountStore;
  workspaceCleanup?: WorkspaceCleanupService;
  forgeResources?: ForgeDisposableResources;
  plugins: PluginRegistry;
  sessions: SessionStore;
  pathPolicy: PathPolicy;
  voice: VoiceController;
  asr: AsrClient;
  config?: ConfigService;
  workspace?: WorkspaceLayoutStore;
  workspaceCommands?: WorkspaceCommandService;
  hooks?: HookRegistry;
  triggers?: TriggerRegistry;
  automation?: AutomationService;
  pluginData?: PluginDataStore;
  installedPlugins?: InstalledPluginService;
  rulesSkills?: RulesSkillsCatalogService;
  fileTransfer?: FileTransferService;
  notifications?: NotificationsPlugin;
  documentation?: DocumentationClient;
  documentationIngestQueue?: DocumentationIngestQueue;
  documentationEnrichment?: DocumentationEnrichmentService;
  jira?: JiraIntegrationService;
  jiraPolling?: JiraPollingService;
  forge?: ForgeWorkflowService;
  forgeConnections?: ForgeConnectionService;
  updates?: CloudxUpdateApi;
  pluginContributionsReady?: Promise<RulesSkillsStore>;
  disposeRulesSkillsUpdates?: () => Promise<void>;
  disposeAgentUsage?: () => Promise<void>;
  codexStateSources?: CodexStateSources;
  codexLaunchCaches?: CodexLaunchCacheLifecycle;
  disposeCodexLaunchCaches?: () => Promise<void>;
  codexUpdates?: CodexUpdateService;
}

const MIN_STREAMED_AUDIO_BYTES = 128;
const VOICE_WS_CONTROL_MESSAGE_MAX_BYTES = 64 * 1024;
const TERMINAL_WS_CONTROL_MESSAGE_MAX_BYTES = 256 * 1024;
export const TERMINAL_WS_MAX_BUFFERED_BYTES = 1024 * 1024;
const TERMINAL_REPLAY_JSON_ESCAPE_MULTIPLIER = 6;
const TERMINAL_DATA_MESSAGE_ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ type: "data", data: "" }), "utf8");
const MAX_TERMINAL_DIMENSION = 500;
const FILE_UPLOAD_MAX_BYTES = 25 * 1024 * 1024 * 1024;
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const DOCUMENTATION_ARTIFACT_PROXY_HEADERS = [
  "accept-ranges",
  "content-disposition",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "last-modified"
];
const LOCAL_WEB_PROXY_HTTP_METHODS: HTTPMethods[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

export type TerminalControlMessage = { type: "input"; data: string } | { type: "resize"; cols: number; rows: number };
export type VoiceAudioControlMessage = { type?: string; clientContext?: unknown };

export async function buildServer(config: AppConfig, services?: AppServices, lifecycle?: LifecycleRuntime,
  readRuntimeMetadata: RuntimeMetadataReader | undefined = lifecycle ? () => lifecycle.identity() : undefined): Promise<FastifyInstance> {
  if (!lifecycle) return buildServerNow(config, services, lifecycle, readRuntimeMetadata);
  return lifecycle.run(["workspace", "sessions", "forge", "hardware"].map(domain => lifecycle.domain(domain)), () => buildServerNow(config, services, lifecycle, readRuntimeMetadata));
}

async function buildServerNow(config: AppConfig, services?: AppServices, lifecycle?: LifecycleRuntime, readRuntimeMetadata?: RuntimeMetadataReader): Promise<FastifyInstance> {
  await fs.promises.mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const logs = services?.logs ?? new CloudxLogService();
  const app = Fastify({
    routerOptions: { maxParamLength: HUMAN_REQUEST_ID_MAX_LENGTH },
    logger: {
      level: config.logLevel,
      stream: { write(message: string) {
        logs.recordServerLog(message);
        process.stdout.write(message);
      } },
      serializers: {
        req: serializeRequestForLog
      }
    },
    requestTimeout: 0,
    https: config.https && !lifecycle
      ? {
          key: fs.readFileSync(config.https.keyPath),
          cert: fs.readFileSync(config.https.certPath)
        }
      : null
  });
  const suppliedServices = services !== undefined;
  services ??= buildServices(config, app.log, lifecycle);
  if (lifecycle) {
    services.forge?.setLifecycleAdmission(lifecycle.domain("forge"));
    services.hardware?.setLifecycleAdmission(lifecycle.domain("hardware"));
    if (suppliedServices) services.sessions.setLifecycleAdmission(lifecycle.domain("sessions"), lifecycle.domain("workspace"));
    if (suppliedServices) for (const plugin of services.plugins.values()) {
      if (plugin instanceof CodexTerminalPlugin) plugin.setLifecycleAdmission(lifecycle.domain("sessions"));
    }
  }
  services.logs = logs;
  services.codexStateSources ??= new CodexStateSources(config.dataDir);
  services.documentationIngestQueue ??= new DocumentationIngestQueue();
  await reapDocumentationUploadSpool(documentationSpoolRoot(config));
  services.config ??= new ConfigService(config.dataDir, () => services!.plugins.list(), { voiceModel: config.voiceModel });
  services.workspace ??= new WorkspaceLayoutStore(config.dataDir, services.pathPolicy, app.log);
  services.workspaceCommands ??= new WorkspaceCommandService(services.sessions, services.workspace);
  if (lifecycle) {
    services.workspace.setLifecycleAdmission(lifecycle.domain("workspace"), lifecycle.applicationRequests);
    services.workspaceCommands.setLifecycleAdmission(lifecycle);
    if (lifecycle.applicationRequests && services.sessions instanceof SessionStore)
      services.sessions.setApplicationRequests(lifecycle.applicationRequests);
  }
  services.pluginData ??= new PluginDataStore(config.dataDir);
  services.installedPlugins ??= new InstalledPluginService(config.dataDir, { logger: app.log });
  services.rulesSkills ??= new RulesSkillsCatalogService(config.dataDir);
  services.fileTransfer ??= new FileTransferService(services.pathPolicy);
  if (services.documentation) {
    services.documentationEnrichment ??= new DocumentationEnrichmentService({
      client: services.documentation,
      config: services.config,
      rulesSkills: services.rulesSkills,
      runner: new CodexDocumentationEnrichmentRunner(config.voiceModel, config.documentationTimeoutMs, (model, prompt, options) => runCodexExec(model, prompt, options, lifecycle?.domain("sessions"))),
      asr: services.asr
    });
  }
  const backgroundEnrichment = services.documentation && services.documentationEnrichment
    ? new DocumentationBackgroundEnrichment(services.documentation, services.documentationEnrichment, (error) => {
      app.log.error({ err: error }, "Documentation background enrichment failed.");
    })
    : undefined;
  app.addHook("onListen", async () => { backgroundEnrichment?.start(); });
  services.hooks ??= buildHookRegistry(services);
  if (!services.triggers) {
    const automationRepository = new AutomationRepository(config.dataDir);
    services.triggers = new TriggerRegistry({ recordEvent: (event) => automationRepository.appendTriggerEvent(event) });
    registerPluginTriggers(services.triggers, services.plugins);
    services.automation ??= createAutomationService(automationRepository, services, config, app.log);
  }
  services.automation ??= createAutomationService(new AutomationRepository(config.dataDir), services, config, app.log);
  services.sessions.setHookRegistry?.(services.hooks);
  services.sessions.setTriggerRegistry?.(services.triggers);
  const disposePersistenceNotifications = bindPersistenceNotifications(services);
  const localWebProxy = new LocalWebProxy(services.sessions);

  let humanRequestTimer: ReturnType<typeof setTimeout> | undefined;
  let humanRequestPolling: Promise<void> | undefined;
  let requestsStopping = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    requestsStopping = true;
    clearTimeout(humanRequestTimer);
    const hardwareRequestsClosing = services.hardwareHumanRequests?.close();
    services.humanRequests?.close();
    services.cooperationHost?.beginShutdown();
    services.hardwareMonitor?.beginShutdown();
    services.hardware?.beginShutdown();
    services.cooperationForge?.dispose();
    let voiceAdmissionFailure: unknown;
    try {
      services.voice.beginShutdown?.();
    } catch (error) {
      voiceAdmissionFailure = error;
    }
    const requestOwnerShutdown = settleDisposers([
      () => humanRequestPolling,
      () => hardwareRequestsClosing,
      () => services.cooperationFeedback?.dispose(),
      () => services.documentationIngestQueue?.dispose(),
      () => services.codexUpdates?.dispose(),
      () => backgroundEnrichment?.dispose(),
      () => services.voice.dispose?.(),
      () => services.forgeConnections?.dispose()
    ]);
    const setupShutdown = settleDisposers([() => services.pluginContributionsReady]);
    const rulesSkillsUpdatesShutdown = settleDisposers([() => services.disposeRulesSkillsUpdates?.()]);
    const producerShutdown = settleDisposers([
      () => services.jiraPolling?.dispose(),
      async () => {
        const failures = await settleDisposers([() => services.forge?.dispose()]);
        failures.push(...await settleDisposers([() => services.sessions.dispose?.()]));
        failures.push(...await settleDisposers([() => services.disposeCodexLaunchCaches?.()]));
        failures.push(...await settleDisposers([() => services.disposeAgentUsage?.()]));
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, "Forge workers or sessions failed to stop.");
      }
    ]);
    shutdownPromise = (async () => {
      const [requestOwnerFailures, producerFailures] = await Promise.all([requestOwnerShutdown, producerShutdown]);
      const failures: unknown[] = ([
        requestOwnerFailures[0],
        voiceAdmissionFailure,
        ...requestOwnerFailures.slice(1),
        ...producerFailures
      ] as unknown[]).filter((failure) => failure !== undefined);
      const automationFailures: unknown[] = [];
      try {
        services.automation?.beginShutdown();
      } catch (error) {
        automationFailures.push(error);
      }
      automationFailures.push(...await settleDisposers([() => services.automation?.dispose()]));
      failures.push(...automationFailures);
      failures.push(...await setupShutdown);
      failures.push(...await rulesSkillsUpdatesShutdown);
      failures.push(...await settleDisposers([() => services.cooperationHost?.dispose()]));
      failures.push(...await settleDisposers([() => services.hardwareMonitor?.dispose(), () => services.hardware?.dispose()]));
      services.cooperationNative?.close();
      failures.push(...await settleDisposers([() => disposePersistenceNotifications()]));
      failures.push(...await settleDisposers([() => services.codexStateSources?.dispose()]));
      if (failures.length > 0) {
        throw new AggregateError(failures, "One or more server services failed to stop.");
      }
    })();
    return shutdownPromise;
  };

  app.addHook("preClose", shutdown);
  app.addHook("onClose", shutdown);

  try {
    await services.cooperationReady;
    await services.pluginContributionsReady;
    await services.sessions.restore?.(services.pluginContributionsReady);
    await services.humanRequests?.initialize();
    // Forge's dashboard load restores embedded sessions before cache reconciliation.
    await services.forge?.dashboard();
    await services.codexLaunchCaches?.start();
    if (services.hardware) {
      let hardwareUnavailable = false;
      try { await services.hardware.init(); }
      catch (error) {
        if (!(error instanceof HardwareError)) throw error;
        hardwareUnavailable = true;
        app.log.error({ code: error.code, details: error.details }, "Hardware admission is closed. Use Hardware storage recovery after host repair.");
      }
      try { await services.hardwareMonitor?.start(); }
      catch (error) {
        // The monitor reports its failure. Keep recovery reachable while admission is closed.
        if (!hardwareUnavailable) throw error;
      }
    }
    if (services.cooperation && services.cooperationContexts) {
      services.cooperationHost ??= new CooperationHost(services.cooperation, services.cooperationContexts, services.sessions,
        error => app.log.error({ err: error }, "Cooperation host synchronization failed."), services.cooperationNative);
      await services.cooperationHost.start();
      await services.cooperationForge?.start();
      app.addHook("onListen", async () => { await services.cooperationFeedback?.start(); });
    }
    await services.hardwareHumanRequests?.initialize();
    if (services.humanRequests) {
      const pollRequests = async () => {
        try {
          for (const tab of services.sessions.listTabs()) if (isAgentTab(tab)) await services.humanRequests!.refreshNative(tab.id);
          await services.humanRequests!.resumePending();
        } catch (error) { app.log.error({ err: error }, "Human request delivery needs attention."); }
        finally {
          if (!requestsStopping) {
            humanRequestTimer = setTimeout(() => { humanRequestPolling = pollRequests(); }, 2000);
            humanRequestTimer.unref();
          }
        }
      };
      app.addHook("onListen", async () => { humanRequestPolling = pollRequests(); });
    }
    services.jiraPolling?.start?.();
    services.forge?.start?.();
  } catch (error) {
    const failures = new Set<unknown>([error]);
    try { await app.close(); } catch (cleanup) {
      for (const failure of cleanup instanceof AggregateError ? cleanup.errors : [cleanup]) failures.add(failure);
    }
    if (failures.size === 1) throw error;
    throw new AggregateError([...failures], "CloudX startup failed and cleanup reported additional errors.");
  }
  await app.register(websocket, {
    options: {
      maxPayload: Math.max(config.voiceAudioUploadMaxBytes, VOICE_WS_CONTROL_MESSAGE_MAX_BYTES),
      perMessageDeflate: false
    }
  });
  const trustedOrigins = new Set(config.trustedOrigins);
  const trustedAuthorities = new Set(config.trustedOrigins.flatMap((origin) => trustedOriginAuthorities(origin)));
  app.addHook("onRequest", async (request, reply) => {
    if (!isTrustedRequest(request.raw.rawHeaders, trustedOrigins, trustedAuthorities)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
  });
  if (lifecycle) {
    registerLifecycleAdmission(app, lifecycle);
    registerLifecycleControl(app, lifecycle);
    registerLifecycleAttachments(app, lifecycle, services.sessions, services.terminalProcesses);
  }

  if (services.cooperation && services.cooperationContexts) {
    await registerCooperationRoutes(app, { boards: services.cooperation, contexts: services.cooperationContexts, sessions: services.sessions, feedback: services.cooperationFeedback });
  }
  if (services.hardware && services.hardwareContexts) await registerHardwareRoutes(app, services.hardware, services.hardwareContexts,
    { agentReadiness: () => hardwareAgentReadiness(services.sessions, new AgentLaunchRecords(config.dataDir)), sshPasswords: services.hardwarePasswords });
  if (services.hardwareContexts) registerForgeValidationOperatorRoutes(app, services.hardwareContexts, services.sessions);

  app.addContentTypeParser(/^audio\/.*/, { parseAs: "buffer", bodyLimit: config.voiceAudioUploadMaxBytes }, (_request, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => {
    done(null, payload);
  });

  const routineRead = <HandlerArguments extends unknown[], T>(target: RoutineApplicationRead, handler: (...handlerArguments: HandlerArguments) => Promise<T>) => lifecycle?.applicationRequests
    ? lifecycle.applicationRequests.routineRead(target, handler) : handler;

  app.get("/api/health", routineRead("/api/health", async () => ({
    status: "ok",
    host: config.host,
    port: config.port,
    plugins: services.plugins.list().map((plugin) => plugin.id)
  })));

  registerRuntimeMetadata(app, readRuntimeMetadata);

  app.get("/api/ready", async (_request, reply) => {
    try {
      const [, documentation] = await Promise.all([
        fs.promises.access(config.dataDir, fs.constants.R_OK | fs.constants.W_OK),
        services.documentation?.health(),
        services.asr.ready(),
        services.automation?.ready(),
        services.pluginContributionsReady
      ]);
      if (documentation && documentation.ready !== true) {
        throw new Error("Documentation archive is not ready.");
      }
      return { status: "ready" };
    } catch (error) {
      app.log.warn({ dependencyError: error instanceof Error ? error.name : "unknown" }, "Cloudx readiness check failed.");
      if (error instanceof DocumentationStartupError) {
        return reply.code(503).send({ status: "not-ready", code: error.code, detail: error.message });
      }
      return reply.code(503).send({ status: "not-ready" });
    }
  });

  const terminalReadiness = new TerminalReadiness(config.dataDir,
    new DurableTerminalProcessFactory(terminalSocketPath(config.dataDir), new NodePtyTerminalProcessFactory(), config.terminalReplayBytes));
  app.get("/api/ready/terminals", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      await terminalReadiness.check();
      return { status: "ready", broker: "ready", direct: "ready" };
    } catch (error) {
      return reply.code(503).send({ status: "not-ready", code: "terminal_supervision_failed", detail: error instanceof Error ? error.message : "Terminal readiness failed." });
    }
  });

  if (services.humanRequests) {
    registerHumanRequestRoutes(app, services.humanRequests, config.trustedOrigins);
    if (services.forge) registerForgeHumanRequestRoutes(app, services.forge, services.humanRequests, config.trustedOrigins);
  }
  if (services.forge && services.forgeReports) registerForgeWorkerReportRoutes(app, services.forgeReports, services.forge, config.trustedOrigins);
  registerLogRoutes(app, logs);
  registerTerminalMemoryRoutes(app, services.terminalMemory ?? new TerminalMemoryService(), config.trustedOrigins);

  app.get("/api/plugins", async () => ({ plugins: services.plugins.list() }));
  registerCloudxUpdateRoutes(app, services.updates ?? new CloudxUpdateService(), config.trustedOrigins);
  if (services.forge) {
    services.forgeResources ??= new ForgeDisposableResources(config.dataDir, async () => (await services.forge!.dashboard()).workers);
    registerForgeDisposableResourceRoutes(app, services.forgeResources, services.forge, config.trustedOrigins);
    registerForgeCheckoutEvidenceRoutes(app, config.dataDir);
    registerForgeGitHistoryRoutes(app, config.dataDir);
    registerForgeDiagnosticSnapshotRoutes(app, services.forge, config.trustedOrigins, config.dataDir);
  }
  const installationRoot = path.resolve(import.meta.dirname, "../../..");
  services.workspaceCleanup ??= new WorkspaceCleanupService({
    dataDir: config.dataDir, pathPolicy: services.pathPolicy, forge: services.forge, resources: services.forgeResources,
    openDirectories: () => services.sessions.listTabs().map(tab => tab.cwd),
    withInactiveDirectory: (directory, operation) => services.sessions.withInactiveDirectory(directory, operation),
    protectedDirectories: [
      ...["apps", "packages", "services", "node_modules", ".git", "docs"].map(name => path.join(installationRoot, name)),
      ...["codex-homes", "codex-launches", "rules-skills", "documentation", "forge-reports", "updates", "certs"].map(name => path.join(config.dataDir, name)),
      path.join(os.homedir(), ".local", "state", "cloudx", "settings-update"),
      ...(process.env.CLOUDX_UPDATE_COORDINATOR_ROOT?.trim() && path.resolve(process.env.CLOUDX_UPDATE_COORDINATOR_ROOT) !== installationRoot &&
        path.resolve(process.env.CLOUDX_UPDATE_COORDINATOR_ROOT) !== path.resolve(process.env.CLOUDX_INSTALL_ROOT?.trim() || installationRoot)
        ? [path.resolve(process.env.CLOUDX_UPDATE_COORDINATOR_ROOT)] : []),
      ...(process.env.CLOUDX_INSTALL_ROOT?.trim() ? ["apps", "packages", "services", "node_modules", ".git", "docs"].map(name => path.join(path.resolve(process.env.CLOUDX_INSTALL_ROOT!), name)) : []),
      process.execPath,
      services.codexStateSources!.originalHome,
      ...(process.env.CODEX_SQLITE_HOME?.trim() ? [path.resolve(process.env.CODEX_SQLITE_HOME)] : []),
    ],
  });
  registerWorkspaceCleanupRoutes(app, services.workspaceCleanup, config.trustedOrigins);
  if (services.forgeConnections) registerForgeConnectionRoutes(app, services.forgeConnections, config.trustedOrigins);

  app.get("/api/plugins/installed", async () => ({ plugins: services.installedPlugins!.listPublicRecordsSync() }));

  app.post<{ Body: unknown }>("/api/plugins/install", async (request, reply) => {
    try {
      const existingPluginIds = new Set(services.plugins.values().map((plugin) => plugin.id));
      const result = await services.installedPlugins!.installFromGithub(pluginGithubInstallBody(request.body).url, existingPluginIds);
      services.plugins.register(result.plugin);
      request.log.debug(
        { pluginId: result.record.id, directoryName: result.record.directoryName, commit: result.record.commit },
        "GitHub plugin installed and registered."
      );
      reply.code(201);
      return {
        plugin: result.plugin.descriptor(),
        installedPlugin: result.record
      };
    } catch (error) {
      if (error instanceof InstalledPluginInstallError) {
        throwBadRequest(error.message);
      }
      throw error;
    }
  });

  app.get("/api/hooks", async () => ({ hooks: services.hooks!.list() }));

  app.get("/api/triggers", async () => ({ triggers: services.triggers!.list() }));

  app.get("/api/notifications", async () => ({ notifications: requireNotifications(services).list() }));

  app.delete("/api/notifications", async () => ({ notifications: requireNotifications(services).dismissAll() }));

  app.delete<{ Params: { notificationId: string } }>("/api/notifications/:notificationId", async (request) => {
    const notifications = requireNotifications(services).dismiss(request.params.notificationId);
    if (!notifications) {
      throwNotFound(`Unknown notification: ${request.params.notificationId}`);
    }
    return { notifications };
  });

  app.post<{ Params: { triggerId: string }; Body: { payload?: Record<string, unknown> } }>("/api/triggers/:triggerId", async (request) => ({
    event: await services.triggers!.emit(request.params.triggerId, optionalBodyRecord(optionalRequestBody(request.body).payload, "payload") ?? {}, { kind: "http" })
  }));

  app.get("/api/automation/catalog", async () => services.automation!.catalog());

  app.get("/api/automation/groups", async () => ({ groups: await services.automation!.listGroups() }));

  app.put<{ Params: { groupId: string }; Body: unknown }>("/api/automation/groups/:groupId", async (request) => ({
    group: await services.automation!.saveGroup(automationGroupBody(request.body, request.params.groupId))
  }));

  app.delete<{ Params: { groupId: string } }>("/api/automation/groups/:groupId", async (request) => ({
    groups: await services.automation!.deleteGroup(request.params.groupId)
  }));

  app.patch<{ Params: { groupId: string }; Body: { enabled?: unknown } }>("/api/automation/groups/:groupId/enabled", async (request) => ({
    group: await services.automation!.setEnabled(request.params.groupId, requireBooleanBodyField(request.body, "enabled"))
  }));

  app.post<{ Params: { groupId: string }; Body: { graph?: AutomationGroup["graph"] } }>("/api/automation/groups/:groupId/validate", async (request) => {
    const body = optionalRequestBody(request.body);
    const groups = await services.automation!.listGroups();
    const group = groups.find((candidate) => candidate.id === request.params.groupId);
    if (!group) {
      throwNotFound(`Unknown automation group: ${request.params.groupId}`);
    }
    return services.automation!.validate(optionalAutomationGraph(body.graph, "graph") ?? group.graph);
  });

  app.post<{ Params: { groupId: string }; Body: { payload?: Record<string, unknown>; graph?: AutomationGroup["graph"]; testCaseId?: unknown; testCase?: unknown } }>("/api/automation/groups/:groupId/test-run", async (request) => {
    const body = optionalRequestBody(request.body);
    return services.automation!.startTest(
      request.params.groupId,
      optionalBodyRecord(body.payload, "payload"),
      optionalAutomationGraph(body.graph, "graph"),
      optionalBodyString(body.testCaseId, "testCaseId"),
      optionalAutomationTestCase(body.testCase, "testCase")
    );
  });

  app.get("/api/automation/runs", async () => services.automation!.listRuns());

  app.post<{ Params: { runId: string } }>("/api/automation/runs/:runId/cancel", async (request) => services.automation!.cancelRun(request.params.runId));

  app.get("/api/config", routineRead("/api/config", async () => services.config!.getResponse()));

  app.patch<{ Body: Partial<CloudxConfigValues> }>("/api/config", async (request) => services.config!.update(configPatchBody(request.body)));

  app.delete<{ Params: { pluginId: string; key: string } }>("/api/config/plugins/:pluginId/secrets/:key", async (request) =>
    services.config!.clearPluginSecret(request.params.pluginId, request.params.key)
  );

  app.get<{ Querystring: { query?: string } }>("/api/paths/options", async (request) => ({
    options: await services.pathPolicy.suggestDirectories(request.query.query ?? "")
  }));

  app.get("/api/tabs", async () => ({ tabs: services.sessions.listTabs(), activeTabId: services.sessions.getActiveTabId() }));

  app.get("/api/workspace", routineRead("/api/workspace", async () => workspaceState(services)));

  app.post("/api/workspace/persist", async () => {
    if (lifecycle?.applicationRequests) await lifecycle.applicationRequests.persistWorkspace(services.workspace!);
    else await services.workspace!.persistDurably();
    return { ok: true };
  });

  app.post<{ Body: unknown }>("/api/windows", async (request, reply) => {
    await services.workspace!.createWindow(createWindowBody(request.body));
    reply.code(201);
    return await workspaceState(services);
  });

  app.patch<{ Params: { windowId: string }; Body: unknown }>("/api/windows/:windowId", async (request) => {
    const body = updateWindowBody(request.body);
    const state = await services.workspaceCommands!.updateWindow(request.params.windowId, body);
    return { ...state, persistence: persistenceStatuses(services) };
  });

  app.post<{ Params: { windowId: string } }>("/api/windows/:windowId/active", async (request) => {
    await services.workspace!.selectWindow(request.params.windowId);
    return await workspaceState(services);
  });

  app.delete<{ Params: { windowId: string } }>("/api/windows/:windowId", async (request) => {
    const state = await services.workspaceCommands!.deleteWindow(request.params.windowId);
    return { ...state, persistence: persistenceStatuses(services) };
  });

  app.post<{ Body: SearchWorkspaceWindowsRequest }>("/api/windows/search-context", async (request) => {
    const body = optionalRequestBody(request.body);
    return services.workspace!.search(optionalBodyString(body.query, "query") ?? "", services.sessions.listTabs(), await services.sessions.sessionTextByTabId());
  });

  app.post<{ Body: unknown }>("/api/layout-templates", async (request, reply) => {
    const body = createLayoutTemplateBody(request.body);
    const tabsById = new Map(services.sessions.listTabs().map((tab) => [tab.id, tab]));
    const window = services.workspace!.getWindow(body.windowId ?? services.workspace!.getActiveWindow().id);
    const sources = [];
    for (const tabId of services.workspace!.tabIdsForWindow(window.id)) {
      const tab = tabsById.get(tabId);
      if (!tab) continue;
      const session = await ApplicationRequests.track(() => services.sessions.prepareApplicationSession(tab.id));
      const snapshot = session.snapshot();
      sources.push({ tab, initialInput: templateInitialInput(snapshot.state) });
    }
    const template = await services.workspace!.createTemplate(body, sources);
    reply.code(201);
    return { template, workspace: await workspaceState(services) };
  });

  app.post<{ Params: { templateId: string }; Body: unknown }>("/api/layout-templates/:templateId/apply", async (request, reply) => {
    const body = applyLayoutTemplateBody(request.body);
    const result = await services.workspaceCommands!.applyLayoutTemplate(request.params.templateId, body);
    reply.code(201);
    return { window: result.window, workspace: { ...result.workspace, persistence: persistenceStatuses(services) } };
  });

  app.patch<{ Params: { templateId: string }; Body: unknown }>("/api/layout-templates/:templateId", async (request) => {
    const template = await services.workspace!.updateTemplate(request.params.templateId, updateLayoutTemplateBody(request.body));
    return { template, workspace: await workspaceState(services) };
  });

  app.delete<{ Params: { templateId: string } }>("/api/layout-templates/:templateId", async (request) => {
    const template = await services.workspace!.deleteTemplate(request.params.templateId);
    return { template, workspace: await workspaceState(services) };
  });

  app.post<{ Body: CreateTabRequest }>("/api/tabs", async (request, reply) => {
    const result = await services.workspaceCommands!.createTab(createTabBody(request.body));
    reply.code(201);
    return result;
  });

  app.post<{ Params: { tabId: string } }>("/api/tabs/:tabId/active", async (request) => {
    services.sessions.setActiveTab(request.params.tabId);
    return { activeTabId: request.params.tabId };
  });

  app.post<{ Params: { tabId: string }; Body: { action: string; input: Record<string, unknown> } }>("/api/tabs/:tabId/actions", async (request) => {
    const body = tabActionBody(request.body);
    const result = await services.sessions.executePluginAction(request.params.tabId, body.action, body.input);
    return { result };
  });

  app.get<{ Params: { tabId: string } }>("/api/tabs/:tabId/terminal-capabilities", async (request, reply) => {
    const session = await ApplicationRequests.track(() => services.sessions.prepareApplicationSession(request.params.tabId));
    reply.header("cache-control", "no-store");
    const capabilities = parseTerminalCapabilities(session.snapshot().state?.terminalCapabilities ?? { tabId: session.tab.id, commandCapture: false });
    if (capabilities.tabId !== request.params.tabId) throw new Error("Terminal capabilities belong to a different tab.");
    return capabilities;
  });

  app.get<{ Params: { tabId: string } }>("/api/tabs/:tabId/command-details", async (request, reply) => {
    const session = await ApplicationRequests.track(() => services.sessions.prepareApplicationSession(request.params.tabId));
    if (!isAgentTab(session.tab)) throwBadRequest("Command details require a Codex tab.");
    reply.header("cache-control", "no-store");
    const snapshot = parseCodexCommandDetailsSnapshot(await session.handleAction("command_details", {}));
    if (snapshot.tabId !== request.params.tabId) throw new Error("Command details belong to a different tab.");
    return snapshot;
  });

  app.post<{ Params: { tabId: string }; Body: unknown }>("/api/tabs/:tabId/recover", async (request) => {
    const body = optionalRequestBody(request.body);
    if (Object.keys(body).some(key => !["action", "sessionId", "executionId", "all", "includeNonInteractive"].includes(key))) throwBadRequest("Unknown recovery field.");
    const action = body.action;
    if (action !== "reconnect" && action !== "new-shell" && action !== "resume-conversation" && action !== "select-conversation" && action !== "restart-native") throwBadRequest("Unknown recovery action.");
    let sessionId: string | undefined;
    if (body.sessionId !== undefined) {
      sessionId = requiredTrimmedBodyString(body.sessionId, "sessionId");
      if (action !== "resume-conversation" && action !== "restart-native" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throwBadRequest("sessionId must be an exact conversation ID for conversation recovery.");
    }
    let executionId: string | undefined;
    if (body.executionId !== undefined) {
      executionId = requiredTrimmedBodyString(body.executionId, "executionId");
      if (action !== "restart-native" || !/^[a-zA-Z0-9_-]{1,128}$/.test(executionId)) throwBadRequest("executionId must identify the selected native execution.");
    }
    if (action === "restart-native" && (!sessionId || !executionId)) throwBadRequest("Native recovery requires an exact execution and conversation ID.");
    for (const key of ["all", "includeNonInteractive"] as const) {
      if (body[key] !== undefined && (action !== "select-conversation" || typeof body[key] !== "boolean"))
        throwBadRequest(`${key} must be a boolean for select-conversation.`);
    }
    return services.sessions.recoverTab(request.params.tabId, { action, sessionId,
      ...(executionId ? { executionId } : {}),
      ...(body.all !== undefined ? { all: body.all as boolean } : {}),
      ...(body.includeNonInteractive !== undefined ? { includeNonInteractive: body.includeNonInteractive as boolean } : {}) });
  });

  app.post<{ Params: { tabId: string }; Body: unknown }>("/api/tabs/:tabId/switch-agent", async (request) => {
    const body = optionalRequestBody(request.body);
    if (Object.keys(body).some(key => key !== "providerId" && key !== "accountId" && key !== "model")) throwBadRequest("Unknown agent switch field.");
    if (!isAgentProviderId(body.providerId)) throwBadRequest("providerId must be codex or claude.");
    const accountId = requiredTrimmedBodyString(body.accountId, "accountId");
    if (!AGENT_ACCOUNT_ID_PATTERN.test(accountId)) throwBadRequest("accountId is invalid.");
    const model = body.model === undefined ? undefined : requiredTrimmedBodyString(body.model, "model");
    return services.sessions.switchAgent(request.params.tabId, { providerId: body.providerId, accountId, ...(model ? { model } : {}) });
  });

  app.get<{ Params: { tabId: string } }>("/api/tabs/:tabId/ownership", routineRead("/api/tabs/:tabId/ownership",
    async (request: FastifyRequest<{ Params: { tabId: string } }>) => services.sessions.tabOwnershipAvailability(request.params.tabId)));

  app.post<{ Params: { tabId: string }; Body: unknown }>("/api/tabs/:tabId/ownership/preview", async request => {
    if (Object.keys(optionalRequestBody(request.body)).length) throwBadRequest("Ownership preview does not accept input fields.");
    return services.sessions.previewTabOwnership(request.params.tabId);
  });

  app.post<{ Params: { tabId: string }; Body: unknown }>("/api/tabs/:tabId/ownership/reconcile", async request => {
    if (!isDirectoryOwnershipReconciliation(request.body)) throwBadRequest("Invalid directory ownership reconciliation.");
    return services.sessions.reconcileTabOwnership(request.params.tabId, request.body);
  });

  app.post<{ Params: { tabId: string }; Body: unknown }>("/api/tabs/:tabId/files/download", async (request, reply) => {
    const relativePaths = downloadFilesBody(request.body);
    const tab = services.sessions.getTab(request.params.tabId);
    const download = await services.fileTransfer!.createDownload(tab, relativePaths);
    reply.header("content-type", download.contentType);
    reply.header("content-disposition", contentDispositionAttachment(download.filename));
    return reply.send(download.stream);
  });

  app.get<{ Params: { tabId: string }; Querystring: { relativePath?: string } }>("/api/tabs/:tabId/files/raw", async (request, reply) => {
    const tab = services.sessions.getTab(request.params.tabId);
    const file = await services.fileTransfer!.createRawFile(tab, request.query.relativePath);
    reply.header("content-type", file.contentType);
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(file.stream);
  });

  app.get<{ Params: { tabId: string }; Querystring: { relativePath?: string } }>("/api/tabs/:tabId/files/text", async (request, reply) => {
    const tab = services.sessions.getTab(request.params.tabId);
    const file = await services.fileTransfer!.createTextPreview(tab, request.query.relativePath);
    reply.header("content-type", file.contentType);
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(file.stream);
  });

  app.post<{ Params: { tabId: string }; Querystring: { relativePath?: string }; Body: NodeJS.ReadableStream }>("/api/tabs/:tabId/files/upload", async (request) => {
    const contentLength = parseContentLength(request.headers["content-length"]);
    if (contentLength !== undefined && contentLength > FILE_UPLOAD_MAX_BYTES) {
      throw new FileUploadTooLargeError(FILE_UPLOAD_MAX_BYTES);
    }
    const tab = services.sessions.getTab(request.params.tabId);
    return services.fileTransfer!.upload(tab, request.query.relativePath, request.body, { maxBytes: FILE_UPLOAD_MAX_BYTES });
  });

  app.post<{
    Querystring: { filename?: string; title?: string; sourceType?: string; collection?: string; acceptGeneratedCodeDocumentation?: string; retainRawCodeArtifacts?: string };
    Body: NodeJS.ReadableStream;
  }>("/api/documentation/upload", async (request) => {
    const filename = requiredQueryString(request.query.filename, "filename");
    const contentType = optionalHeaderString(request.headers["x-cloudx-file-content-type"]);
    const sourceType = optionalQueryString(request.query.sourceType);
    const acceptGeneratedCodeDocumentation = optionalQueryBoolean(request.query.acceptGeneratedCodeDocumentation, "acceptGeneratedCodeDocumentation");
    const retainRawCodeArtifacts = optionalQueryBoolean(request.query.retainRawCodeArtifacts, "retainRawCodeArtifacts");
    const title = optionalQueryString(request.query.title);
    const collection = optionalQueryString(request.query.collection);
    const contentLength = requiredUploadContentLength(request.headers["content-length"], config.documentationUploadMaxBytes);
    const admission = services.documentationIngestQueue!.reserve(contentLength);
    let upload: DocumentationUploadSpool | undefined;
    try {
      upload = await admission.runBeforeEnqueue((signal) => spoolDocumentationUpload(
        request.body,
        documentationSpoolRoot(config),
        contentLength,
        config.documentationUploadMaxBytes,
        { signal }
      ));
      return await services.documentationIngestQueue!.enqueueReserved({
        kind: "upload",
        label: title ?? filename,
        admissionBytes: contentLength,
        detail: filename,
        runningStage: "Forwarding uploaded file to the documentation indexer.",
        operation: async (job) => {
          job.update({ progress: 25, stage: "Indexer is extracting source evidence from the uploaded file." });
          const result = await services.documentation!.ingestUploadFile({
            filename,
            path: upload!.path,
            contentType,
            title,
            sourceType,
            collection,
            ...(acceptGeneratedCodeDocumentation !== undefined ? { acceptGeneratedCodeDocumentation } : {}),
            ...(retainRawCodeArtifacts !== undefined ? { retainRawCodeArtifacts } : {})
          }, { signal: job.signal });
          job.signal.throwIfAborted();
          return result;
        }
      }, admission);
    } finally {
      admission.release();
      await upload?.dispose();
    }
  });

  app.post("/api/documentation/archive/exports", async (_request, reply) => {
    const job = await services.documentation!.startArchiveExport();
    return reply.code(202).header("cache-control", "no-store").send(job);
  });

  app.get<{ Params: { jobId: string } }>("/api/documentation/archive/exports/:jobId", async (request, reply) => {
    return reply.header("cache-control", "no-store").send(await services.documentation!.getArchiveExport(request.params.jobId));
  });

  app.get<{ Params: { jobId: string } }>("/api/documentation/archive/exports/:jobId/download", async (request, reply) => {
    const exported = await services.documentation!.streamArchiveExportDownload(request.params.jobId, {
      range: optionalHeaderString(request.headers.range),
      "if-range": optionalHeaderString(request.headers["if-range"])
    });
    reply.code(exported.statusCode);
    for (const header of DOCUMENTATION_ARTIFACT_PROXY_HEADERS) {
      const value = exported.headers.get(header);
      if (value) reply.header(header, value);
    }
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(exported.body ? Readable.fromWeb(exported.body as Parameters<typeof Readable.fromWeb>[0]) : undefined);
  });

  app.get("/api/documentation/archive/export", async (_request, reply) => {
    const exported = await services.documentation!.streamArchiveExport();
    reply.code(exported.statusCode);
    for (const header of DOCUMENTATION_ARTIFACT_PROXY_HEADERS) {
      const value = exported.headers.get(header);
      if (value) {
        reply.header(header, value);
      }
    }
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    if (!exported.body) {
      return reply.send();
    }
    return reply.send(Readable.fromWeb(exported.body as Parameters<typeof Readable.fromWeb>[0]));
  });

  app.post<{
    Params: { mode: string };
    Querystring: { filename?: string; confirmation?: string };
    Body: NodeJS.ReadableStream;
  }>("/api/documentation/archive/import/:mode", async (request) => {
    const mode = request.params.mode;
    if (mode !== "replace" && mode !== "merge") {
      throwBadRequest("Archive import mode must be replace or merge.");
    }
    const filename = optionalQueryString(request.query.filename) ?? "documentation-archive.zip";
    const contentType = optionalHeaderString(request.headers["x-cloudx-file-content-type"]) ?? optionalHeaderString(request.headers["content-type"]);
    const confirmation = mode === "replace" ? requiredQueryString(request.query.confirmation, "confirmation") : undefined;
    const contentLength = requiredUploadContentLength(request.headers["content-length"], config.documentationUploadMaxBytes);
    const admission = services.documentationIngestQueue!.reserve(contentLength);
    let upload: DocumentationUploadSpool | undefined;
    try {
      upload = await admission.runBeforeEnqueue((signal) => spoolDocumentationUpload(
        request.body,
        documentationSpoolRoot(config),
        contentLength,
        config.documentationUploadMaxBytes,
        { signal }
      ));
      return await services.documentationIngestQueue!.enqueueReserved({
        kind: "upload",
        label: filename,
        admissionBytes: contentLength,
        detail: `${mode} documentation archive`,
        runningStage: "Forwarding documentation archive to the indexer.",
        operation: (job) => mode === "replace"
          ? services.documentation!.importArchiveReplaceFile({ filename, path: upload!.path, contentType, confirmation }, { signal: job.signal, onProgress: (event) => job.update(event) })
          : services.documentation!.importArchiveMergeFile({ filename, path: upload!.path, contentType }, { signal: job.signal, onProgress: (event) => job.update(event) })
      }, admission);
    } finally {
      admission.release();
      await upload?.dispose();
    }
  });

  app.get<{
    Params: { documentId: string };
    Querystring: { path?: string };
  }>("/api/documentation/documents/:documentId/artifact", async (request, reply) => {
    const artifact = await services.documentation!.streamArtifact({
      documentId: request.params.documentId,
      path: requiredQueryString(request.query.path, "path")
    }, {
      range: optionalHeaderString(request.headers.range),
      "if-range": optionalHeaderString(request.headers["if-range"])
    });
    reply.code(artifact.statusCode);
    for (const header of DOCUMENTATION_ARTIFACT_PROXY_HEADERS) {
      const value = artifact.headers.get(header);
      if (value) {
        reply.header(header, value);
      }
    }
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    if (!artifact.body) {
      return reply.send();
    }
    return reply.send(Readable.fromWeb(artifact.body as Parameters<typeof Readable.fromWeb>[0]));
  });

  app.post<{ Params: { hookId: string }; Querystring: { stream?: string }; Body: HookCallRequest }>("/api/hooks/:hookId", async (request, reply) => {
    if (request.params.hookId.startsWith("codex-update.")) reply.header("cache-control", "no-store");
    if (request.params.hookId === "codex-update.start" && (!request.headers.origin || !trustedOrigins.has(request.headers.origin))) {
      return reply.code(403).send({ error: "Start Codex updates from a trusted CloudX browser origin." });
    }
    const body = optionalRequestBody(request.body);
    const targetTabId = optionalBodyString(body.targetTabId, "targetTabId");
    const input = optionalBodyRecord(body.input, "input") ?? {};
    const targetTab = targetTabId ? services.sessions.getTab(targetTabId) : undefined;
    if (isStreamingHookRequest(request)) {
      const abortScope = hookRequestAbortScope(request, reply);
      reply.header("cache-control", "no-store");
      reply.type("application/x-ndjson");
      return reply.send(hookProgressStream({
        hookId: request.params.hookId,
        input,
        context: {
          caller: { kind: "http" },
          targetTab,
          targetTabId,
          activeTabId: services.sessions.getActiveTabId(),
          signal: abortScope.signal
        },
        services: services!,
        onError: error => lifecycle?.applicationRequests?.cancel(request.raw, error),
        onDone: abortScope.dispose
      }));
    }
    const abortScope = hookRequestAbortScope(request, reply);
    try {
      const result = await services.hooks!.call(request.params.hookId, input, {
        caller: { kind: "http" },
        targetTab,
        targetTabId,
        activeTabId: services.sessions.getActiveTabId(),
        signal: abortScope.signal
      });
      return { result };
    } finally {
      abortScope.dispose();
    }
  });

  app.get<{ Params: { accountId: string } }>("/api/agent-accounts/:accountId/conversation-context", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!services.agentAccounts) return reply.code(503).send({ error: "The original account owner is unavailable." });
    return services.agentAccounts.conversationContextView(request.params.accountId);
  });

  app.put<{ Params: { accountId: string }; Body: ConversationContextPermissionInput }>("/api/agent-accounts/:accountId/conversation-context", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!request.headers.origin || !trustedOrigins.has(request.headers.origin))
      return reply.code(403).send({ error: "Change account purpose permission from a trusted CloudX browser origin." });
    if (!services.agentAccounts) return reply.code(503).send({ error: "The original account owner is unavailable." });
    const body = optionalRequestBody(request.body);
    if (body.accountId !== request.params.accountId)
      return reply.code(400).send({ error: "The reviewed account must match the selected account." });
    return services.agentAccounts.setConversationContextPermission(body as unknown as ConversationContextPermissionInput);
  });

  app.delete<{ Params: { tabId: string } }>("/api/tabs/:tabId", async (request) => {
    await services.sessions.closeTab(request.params.tabId);
    return { ok: true, activeTabId: services.sessions.getActiveTabId() };
  });

  await app.register(async (localWebRoutes) => {
    localWebRoutes.removeAllContentTypeParsers();
    localWebRoutes.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: LOCAL_WEB_PROXY_MAX_BODY_BYTES }, (_request, body, done) => {
      done(null, body);
    });

    localWebRoutes.get<{ Params: { tabId: string } }>("/api/local-web/:tabId/proxy-ws/", { websocket: true }, (socket, request) => {
      const custody = new ApplicationWebSocket(lifecycle?.applicationRequests, request.raw, socket);
      localWebProxy.handleWebSocket(request.params.tabId, "", request.raw.url, parseWebSocketProtocols(request.headers["sec-websocket-protocol"]), socket as WebSocket, custody);
    });

    localWebRoutes.get<{ Params: { tabId: string; "*": string } }>("/api/local-web/:tabId/proxy-ws/*", { websocket: true }, (socket, request) => {
      const custody = new ApplicationWebSocket(lifecycle?.applicationRequests, request.raw, socket);
      localWebProxy.handleWebSocket(request.params.tabId, request.params["*"], request.raw.url, parseWebSocketProtocols(request.headers["sec-websocket-protocol"]), socket as WebSocket, custody);
    });

    localWebRoutes.route<{ Params: { tabId: string }; Body: Buffer }>({
      method: LOCAL_WEB_PROXY_HTTP_METHODS,
      url: "/api/local-web/:tabId/proxy",
      bodyLimit: LOCAL_WEB_PROXY_MAX_BODY_BYTES,
      handler: async (request, reply) => {
        await localWebProxy.handle(request.params.tabId, "", request.raw.url, reply, {
          method: request.method,
          headers: request.headers,
          body: request.body
        });
      }
    });

    localWebRoutes.route<{ Params: { tabId: string; "*": string }; Body: Buffer }>({
      method: LOCAL_WEB_PROXY_HTTP_METHODS,
      url: "/api/local-web/:tabId/proxy/*",
      bodyLimit: LOCAL_WEB_PROXY_MAX_BODY_BYTES,
      handler: async (request, reply) => {
        await localWebProxy.handle(request.params.tabId, request.params["*"], request.raw.url, reply, {
          method: request.method,
          headers: request.headers,
          body: request.body
        });
      }
    });
  });

  app.get("/api/voice/planner-accounts", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    if (!services.agentAccounts) return reply.code(503).send({ error: "The original account owner is unavailable." });
    return services.agentAccounts.configuredPlannerAccounts(services.config!.getVoiceModel());
  });

  const admitPlannerAccount = async (value: unknown, signal?: AbortSignal) => {
    const selection = plannerAccountSelection(value);
    signal?.throwIfAborted();
    if (!services.agentAccounts) throw Object.assign(new Error("The original account owner is unavailable."), { statusCode: 503 });
    const model = services.config!.getVoiceModel();
    await services.agentAccounts.resolvePlannerSelection(selection, model, signal);
    signal?.throwIfAborted();
    if (services.config!.getVoiceModel() !== model)
      throw Object.assign(new Error("The planner model changed. Confirm a current account choice again."), { statusCode: 409 });
    return selection;
  };

  app.post<{ Body: PlannerAccountSelection & { transcript: string; activeTabId?: string; contextAccountId?: string; clientContext?: Record<string, unknown> } }>("/api/voice/transcript", async (request, reply) => {
    assertAiControlEnabled(services.config!);
    assertVoiceCommandsEnabled(services.config!);
    const body = voiceTranscriptBody(request.body);
    const abortScope = hookRequestAbortScope(request, reply);
    try {
      const selection = await admitPlannerAccount(body, abortScope.signal);
      const voiceRequestId = randomUUID();
      request.log.info(
        {
          event: "voice_manual_transcript_received",
          voiceRequestId,
          activeTabId: body.activeTabId,
          clientContext: summarizeClientContext(body.clientContext),
          ...transcriptLogFields(body.transcript, config.voiceDebugTranscripts ?? false)
        },
        "manual voice transcript received"
      );
      const result = await services.voice.handleTranscript(body.transcript, body.activeTabId, body.clientContext, {
        voiceRequestId,
        source: "manual",
        signal: abortScope.signal,
        ...selection,
        contextAccountId: body.contextAccountId,
      });
      request.log.info(
        {
          event: "voice_manual_transcript_completed",
          voiceRequestId,
          accepted: result.accepted,
          actionCount: result.plan.actions.length,
          failedCount: result.results.filter((actionResult) => actionResult.status === "failed").length,
          skippedCount: result.results.filter((actionResult) => actionResult.status === "skipped").length
        },
        "manual voice transcript completed"
      );
      return result;
    } finally { abortScope.dispose(); }
  });

  app.post<{ Querystring: PlannerAccountSelection & { activeTabId?: string; filename?: string; contextAccountId?: string }; Body: Buffer }>("/api/voice/audio", async (request, reply) => {
    assertAiControlEnabled(services.config!);
    assertVoiceCommandsEnabled(services.config!);
    assertMicrophoneEnabled(services.config!);
    const contextAccountId = conversationContextAccountId(request.query.contextAccountId);
    const abortScope = hookRequestAbortScope(request, reply);
    try {
      const selection = await admitPlannerAccount(request.query, abortScope.signal);
      const voiceRequestId = randomUUID();
      request.log.info(
        {
          event: "voice_audio_upload_received",
          voiceRequestId,
          activeTabId: request.query.activeTabId,
          filename: request.query.filename ?? "voice.webm",
          audioBytes: request.body.byteLength
        },
        "voice audio upload received"
      );
      const transcript = await services.asr.transcribe(request.body, request.query.filename ?? "voice.webm");
      request.log.info(
        {
          event: "voice_audio_upload_transcribed",
          voiceRequestId,
          activeTabId: request.query.activeTabId,
          filename: request.query.filename ?? "voice.webm",
          language: transcript.language,
          languageProbability: transcript.language_probability,
          ...transcriptLogFields(transcript.text, config.voiceDebugTranscripts ?? false)
        },
        "voice audio upload transcribed"
      );
      abortScope.signal.throwIfAborted();
      assertSpeechDetected(transcript.text);
      return await services.voice.handleTranscript(transcript.text, request.query.activeTabId, undefined, { voiceRequestId, source: "audio-upload", contextAccountId, ...selection, signal: abortScope.signal });
    } finally { abortScope.dispose(); }
  });

  app.get<{ Querystring: PlannerAccountSelection & { activeTabId?: string; filename?: string; contextAccountId?: string } }>("/ws/voice/audio", {
    websocket: true,
    preValidation: async (request, reply) => {
      assertAiControlEnabled(services.config!);
      assertVoiceCommandsEnabled(services.config!);
      assertMicrophoneEnabled(services.config!);
      conversationContextAccountId(request.query.contextAccountId);
      const abortScope = hookRequestAbortScope(request, reply);
      try { await admitPlannerAccount(request.query, abortScope.signal); }
      finally { abortScope.dispose(); }
    },
  }, (socket, request) => {
    const ws = socket as WebSocket;
    const custody = new ApplicationWebSocket(lifecycle?.applicationRequests, request.raw, ws);
    const controller = new AbortController();
    const chunks = new AudioChunkQueue();
    const filename = request.query.filename ?? "voice.webm";
    const selection = plannerAccountSelection(request.query);
    const contextAccountId = conversationContextAccountId(request.query.contextAccountId);
    const voiceRequestId = randomUUID();
    let finished = false;
    let clientClosed = false;
    let clientSentEnd = false;
    let clientContext: Record<string, unknown> | undefined;
    let startResolved = false;
    let audioLimitExceeded = false;
    let audioBytes = 0;
    let audioChunks = 0;
    let partialCount = 0;
    let streamFailure: { reason: unknown } | undefined;
    const startedAt = Date.now();
    let resolveStart: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });

    const send = (payload: unknown) => {
      const work = custody.run(() => new Promise<void>((resolve, reject) => {
        if (!sendWebSocketJson(ws, payload, reject, TERMINAL_WS_MAX_BUFFERED_BYTES, "Voice output", resolve))
          reject(new Error("Original voice output was not sent."));
      }));
      void work.catch(error => {
        custody.fail(error);
        controller.abort(error);
        chunks.fail(error);
        request.log.debug({ err: serializeError(error) }, "voice audio websocket send failed");
        closeWebSocketSafely(ws, 1011, "Voice output failed.");
      });
      return work;
    };
    const failStream = (error: unknown) => {
      streamFailure ??= { reason: error };
      custody.fail(streamFailure.reason);
      if (!startResolved) {
        startResolved = true;
        resolveStart();
      }
      chunks.fail(streamFailure.reason);
    };
    const throwIfStreamFailed = () => {
      if (streamFailure) throw streamFailure.reason;
    };
    const pushAudioChunk = (chunk: Buffer) => {
      if (audioLimitExceeded) {
        return;
      }
      const nextAudioBytes = audioBytes + chunk.byteLength;
      if (nextAudioBytes > config.voiceAudioUploadMaxBytes) {
        audioLimitExceeded = true;
        const error = new Error(voiceAudioLimitMessage(config.voiceAudioUploadMaxBytes));
        request.log.warn(
          {
            event: "voice_audio_ws_audio_too_large",
            voiceRequestId,
            audioBytes,
            attemptedAudioBytes: nextAudioBytes,
            audioChunks,
            maxAudioBytes: config.voiceAudioUploadMaxBytes,
            err: serializeError(error)
          },
          "voice audio websocket exceeded configured audio limit"
        );
        failStream(error);
        return;
      }
      audioBytes = nextAudioBytes;
      audioChunks += 1;
      try { chunks.push(chunk); } catch (error) { failStream(error); }
    };

    void custody.run(async () => {
      try {
        ApplicationRequests.retain("asr");
        assertAiControlEnabled(services.config!);
        assertVoiceCommandsEnabled(services.config!);
        assertMicrophoneEnabled(services.config!);
        await started;
        throwIfStreamFailed();
        controller.signal.throwIfAborted();
        request.log.info(
          {
            event: "voice_audio_ws_started",
            voiceRequestId,
            activeTabId: request.query.activeTabId,
            filename,
            clientContext: summarizeClientContext(clientContext)
          },
          "voice audio websocket started"
        );
        send({ type: "status", status: "receiving", message: "Streaming microphone audio to Faster Whisper. Press the mic again to stop." });
        const transcript = await services.asr.transcribeStream(chunks, filename, (partial) => {
          if (finished || streamFailure) return;
          partialCount += 1;
          request.log.info(
            {
              event: "voice_audio_ws_partial_transcript",
              voiceRequestId,
              partialIndex: partialCount,
              audioBytes,
              audioChunks,
              ...transcriptLogFields(partial.text, config.voiceDebugTranscripts ?? false)
            },
            "voice audio websocket partial transcript"
          );
          send({ type: "partial_transcript", transcript: partial.text });
        });
        throwIfStreamFailed();
        if (clientClosed) {
          throw new Error("Voice audio websocket closed before a result was received.");
        }
        request.log.info(
          {
            event: "voice_audio_ws_final_transcript",
            voiceRequestId,
            activeTabId: request.query.activeTabId,
            filename,
            audioBytes,
            audioChunks,
            partialCount,
            language: transcript.language,
            languageProbability: transcript.language_probability,
            ...transcriptLogFields(transcript.text, config.voiceDebugTranscripts ?? false)
          },
          "voice audio websocket final transcript"
        );
        assertSpeechDetected(transcript.text);
        send({ type: "partial_transcript", transcript: transcript.text, final: true });
        send({ type: "status", status: "thinking", message: "AI is thinking and controlling Cloudx." });
        const result = await services.voice.handleTranscript(transcript.text, request.query.activeTabId, clientContext, {
          voiceRequestId,
          source: "audio-websocket",
          signal: controller.signal,
          ...selection,
          contextAccountId,
        });
        finished = true;
        request.log.info(
          {
            event: "voice_audio_ws_completed",
            voiceRequestId,
            durationMs: Date.now() - startedAt,
            accepted: result.accepted,
            actionCount: result.plan.actions.length,
            failedCount: result.results.filter((actionResult) => actionResult.status === "failed").length,
            skippedCount: result.results.filter((actionResult) => actionResult.status === "skipped").length
          },
          "voice audio websocket completed"
        );
        await send({ type: "result", result });
        ws.close();
      } catch (error) {
        custody.fail(error);
        finished = true;
        request.log.error(
          {
            event: "voice_audio_ws_failed",
            voiceRequestId,
            durationMs: Date.now() - startedAt,
            audioBytes,
            audioChunks,
            partialCount,
            err: serializeError(error)
          },
          "voice audio websocket failed"
        );
        // This one failure notification belongs to the still-running original
        // voice operation. Ordinary socket work remains closed after failure.
        if (!clientClosed) await new Promise<void>((resolve, reject) => {
          if (!sendWebSocketJson(ws, { type: "error", message: error instanceof Error ? error.message : String(error) },
            reject, TERMINAL_WS_MAX_BUFFERED_BYTES, "Voice failure output", resolve))
            reject(new Error("Original voice failure output was not sent."));
        }).catch(reason => custody.fail(reason));
        ws.close();
      }
    }).catch(error => { custody.fail(error); });

    const receiveAudio = (raw: RawData, isBinary: boolean) => {
      if (clientClosed || finished || streamFailure) return;
      if (!isBinary) {
        const message = parseVoiceAudioControlMessage(raw);
        if (!message) {
          const error = new Error("Invalid voice audio websocket control message.");
          request.log.warn(
            {
              event: "voice_audio_ws_invalid_control_message",
              voiceRequestId,
              err: serializeError(error)
            },
            "voice audio websocket invalid control message"
          );
          failStream(error);
          return;
        }
        if (message.type === "start") {
          clientContext = isRecord(message.clientContext) ? message.clientContext : undefined;
          request.log.info(
            {
              event: "voice_audio_ws_client_start",
              voiceRequestId,
              activeTabId: request.query.activeTabId,
              filename,
              clientContext: summarizeClientContext(clientContext)
            },
            "voice audio websocket client start"
          );
          if (!startResolved) {
            startResolved = true;
            resolveStart();
          }
          return;
        }
        if (message.type === "end") {
          clientSentEnd = true;
          request.log.info(
            {
              event: "voice_audio_ws_client_end",
              voiceRequestId,
              audioBytes,
              audioChunks
            },
            "voice audio websocket client end"
          );
          if (!startResolved) {
            startResolved = true;
            resolveStart();
          }
          if (audioBytes < MIN_STREAMED_AUDIO_BYTES) {
            const error = new Error(insufficientAudioMessage(audioBytes));
            request.log.warn(
              {
                event: "voice_audio_ws_invalid_audio",
                voiceRequestId,
                audioBytes,
                audioChunks,
                err: serializeError(error)
              },
              "voice audio websocket invalid audio"
            );
            failStream(error);
            return;
          }
          send({ type: "status", status: "transcribing", message: "Transcribing with local Faster Whisper." });
          chunks.end();
        }
        return;
      }
      if (Buffer.isBuffer(raw)) {
        pushAudioChunk(raw);
        return;
      }
      if (Array.isArray(raw)) {
        pushAudioChunk(Buffer.concat(raw));
        return;
      }
      pushAudioChunk(Buffer.from(raw as ArrayBuffer));
    };
    ws.on("message", (raw, isBinary) => {
      if (clientClosed || finished || streamFailure) return;
      void custody.run(async () => { receiveAudio(raw, isBinary); })
        .catch(error => { failStream(error); closeWebSocketSafely(ws, 1011, "Voice input failed."); });
    });
    ws.on("close", () => {
      clientClosed = true;
      if (!finished) {
        controller.abort();
        request.log.info(
          {
            event: "voice_audio_ws_closed_before_finish",
            voiceRequestId,
            audioBytes,
            audioChunks,
            partialCount
          },
          "voice audio websocket closed before finish"
        );
        if (!startResolved) {
          startResolved = true;
          resolveStart();
        }
        chunks.fail(clientSentEnd ? new Error("Voice audio websocket closed before a result was received.") : new Error("Voice audio websocket closed before the recording was finalized."));
      }
    });
  });

  app.get("/ws/workspace", { websocket: true }, (socket, request) => {
    const ws = socket as WebSocket;
    const custody = new ApplicationWebSocket(lifecycle?.applicationRequests, request.raw, ws);
    const send = (payload: unknown) => {
      const work = custody.run(() => new Promise<void>((resolve, reject) => {
        if (!sendWebSocketJson(ws, payload, reject, TERMINAL_WS_MAX_BUFFERED_BYTES, "Workspace output", resolve))
          reject(new Error("Original browser output was not sent."));
      }));
      void work.catch(error => request.log.debug({ err: serializeError(error) }, "workspace websocket send failed"));
      return work;
    };
    const sendWorkspace = () => {
      const work = custody.enqueue(async () => {
        let state: WorkspaceStateResponse;
        try {
          state = await workspaceState(services);
        } catch (error) {
          request.log.debug({ err: serializeError(error) }, "workspace websocket state failed");
          return;
        }
        await send({ type: "workspace", ...state });
      }, 0);
      void work.catch(error => request.log.debug({ err: serializeError(error) }, "workspace websocket state failed"));
      return work;
    };
    const sendUpdate = (payload: unknown) => custody.enqueue(() => send(payload), 0);
    sendWorkspace();
    custody.subscribe(() => services.sessions.onTabsChange(sendWorkspace));
    custody.subscribe(() => services.workspace!.onChange(sendWorkspace));
    custody.subscribe(() => services.notifications?.onNotification((notification) => sendUpdate({ type: "notification", notification })) ?? (() => undefined));
    custody.subscribe(() => services.automation?.onRunsChange((runs) => sendUpdate({ type: "automation-runs", runs })) ?? (() => undefined));
    custody.subscribe(() => services.automation?.onUiInstruction((instruction) => sendUpdate({ type: "ui-instruction", instruction })) ?? (() => undefined));
  });

  app.get("/ws/terminal/:tabId", { websocket: true }, (socket, request) => {
    const tabId = (request.params as { tabId: string }).tabId;
    const ws = socket as WebSocket;
    const custody = new ApplicationWebSocket(lifecycle?.applicationRequests, request.raw, ws);
    let session: ReturnType<SessionStore["getSession"]> | undefined;
    let resolveSession!: (session: ReturnType<SessionStore["getSession"]>) => void, rejectSession!: (reason: unknown) => void;
    const preparedSession = new Promise<ReturnType<SessionStore["getSession"]>>((resolve, reject) => { resolveSession = resolve; rejectSession = reject; });
    void preparedSession.catch(() => {});
    let disposed = false;
    const cleanup = () => {
      if (disposed) {
        return;
      }
      disposed = true;
      sender.invalidate();
      void custody.close().catch(error => request.log.warn({ tabId, err: serializeError(error) }, "terminal websocket listener cleanup failed"));
    };
    const failSend = (error: unknown) => {
      custody.fail(error);
      if (disposed) {
        return;
      }
      request.log.debug({ tabId, err: serializeError(error) }, "terminal websocket send failed");
      cleanup();
      closeWebSocketSafely(ws, 1011, "Terminal websocket send failed.");
    };
    const sender = new TerminalWebSocketSender(ws, config.terminalReplayBytes, failSend, custody);
    const handleControl = (message: TerminalControlMessage, target: ReturnType<SessionStore["getSession"]>) => {
      try {
        if (message.type === "input") {
          // Input during an agent switch could start a turn the switch then ends.
          services.sessions.writeInput(tabId, message.data, target);
        }
        if (message.type === "resize") {
          services.sessions.resizeTerminal(tabId, message.cols, message.rows, target);
        }
      } catch (error) {
        custody.fail(error);
        request.log.warn({ tabId, command: message.type, err: serializeError(error) }, "terminal websocket command failed");
        cleanup();
        closeWebSocketSafely(ws, 1011, "Terminal command failed.");
      }
    };
    let pendingControls = 0;
    ws.on("message", (raw, isBinary) => {
      if (disposed) return;
      const message = parseTerminalControlMessage(raw, isBinary);
      if (!message) {
        request.log.warn({ tabId }, "terminal websocket invalid control message");
        closeWebSocketSafely(ws, 1003, "Invalid terminal message.");
        return;
      }
      ws.pause();
      pendingControls++;
      void custody.enqueue(async () => {
        if (disposed) return;
        try {
          const target = await preparedSession;
          await lifecycle?.admit();
          if (!disposed) handleControl(message, target);
        } catch (error) {
          custody.fail(error);
          cleanup();
          closeWebSocketSafely(ws, 1013, "Lifecycle admission is closed.");
        }
      }, rawDataByteLength(raw)).catch(error => {
        custody.fail(error); cleanup(); closeWebSocketSafely(ws, 1013, "Terminal control admission failed.");
      }).finally(() => {
        if (--pendingControls === 0) ws.resume();
      });
    });
    ws.on("close", cleanup);
    ws.on("error", error => { custody.fail(error); cleanup(); });

    void custody.setup(async () => {
      const target = await services.sessions.prepareApplicationSession(tabId);
      session = target;
      resolveSession(target);
      if (disposed) return () => {};
      const live: string[] = [];
      let liveBytes = 0, attached = false;
      const receive = (data: string) => {
        if (disposed) return;
        if (attached) { sender.sendLive(data); return; }
        const bytes = Buffer.byteLength(data, "utf8");
        if (live.length >= 1024 || liveBytes + bytes > TERMINAL_WS_MAX_BUFFERED_BYTES) {
          failSend(new Error("Original terminal attachment output budget is exhausted.")); return;
        }
        live.push(data); liveBytes += bytes;
      };
      const attachment = target.attachTerminal
        ? await services.sessions.attachTerminal(tabId, target, receive)
        : services.sessions.subscribeTerminalOutput(tabId, target, receive);
      if (!attachment) throw new Error("The original terminal output attachment is unavailable.");
      const dispose = typeof attachment === "function" ? attachment : attachment.dispose;
      if (disposed) return dispose;
      custody.subscribe(() => dispose);
      custody.assertReceiving();
      const binding = { tabId, sessionAllocationId: attachment.sessionAllocationId, attachmentId: attachment.attachmentId, connectionId: custody.connectionId };
      if (!sender.sendAttached(binding, attachment.resumeIdentity)) return () => {};
      const screen = typeof attachment === "function" ? undefined : attachment.screen;
      const replay = screen?.data ?? target.snapshot().recentOutput ?? "";
      if (!sender.sendReplay(replay, screen) || disposed) return () => {};
      attached = true;
      for (const data of live) { if (!sender.sendLive(data)) break; }
      return () => {};
    }).then(() => {
      if (!session) rejectSession(new Error("Original terminal setup closed before session preparation."));
    }).catch(error => {
      rejectSession(error);
      request.log.warn({ tabId, err: serializeError(error) }, "terminal websocket attachment failed");
      if (!session) {
        custody.fail(error); cleanup(); closeWebSocketSafely(ws, 1008, "Unknown terminal tab."); return;
      }
      failSend(error);
    });
  });

  if (!lifecycle && fs.existsSync(config.webDistDir)) {
    await app.register(staticPlugin, {
      root: config.webDistDir,
      prefix: "/"
    });

    app.setNotFoundHandler((request, reply) => {
      if (request.raw.url?.startsWith("/api/") || request.raw.url?.startsWith("/ws/")) {
        reply.code(404).send({ error: "Not found" });
        return;
      }
      reply.sendFile("index.html");
    });
  }

  return app;
}

export function buildServices(config: AppConfig, logger?: StructuredVoiceLogger, lifecycle?: LifecycleRuntime, composeAccountOwner?: AccountOwnerComposition): AppServices {
  if (lifecycle) for (const domain of ["workspace", "sessions", "forge", "hardware"]) lifecycle.domain(domain).assertOpen();
  const sessionAdmission = lifecycle?.domain("sessions");
  const codexStateSources = new CodexStateSources(config.dataDir);
  const codexSettings = new CodexSettingsService(codexStateSources);
  const agentAccounts = new AgentAccountStore(config.dataDir, process.env, {
    credentialWriterRuntime: lifecycle,
    conversationContextAuthority: { inspect: (account, signal) => codexSettings.inspectConversationContext(account, signal) },
  });
  lifecycle?.ownAccountCredentialMutations(agentAccounts);
  lifecycle?.ownPlannerExecutions(agentAccounts);
  if (composeAccountOwner) agentAccounts.assertInstallationOwner(composeAccountOwner(agentAccounts));
  const plugins = new PluginRegistry();
  const pathPolicy = new PathPolicy([...config.allowedRoots, path.join(config.dataDir, "forge-workers", "checkouts")]);
  const workspace = new WorkspaceLayoutStore(config.dataDir, pathPolicy, logger);
  const terminalFactory = new DurableTerminalProcessFactory(terminalSocketPath(config.dataDir), new NodePtyTerminalProcessFactory(), config.terminalReplayBytes);
  const codexUpdates = new CodexUpdateService(config.dataDir);
  const pluginData = new PluginDataStore(config.dataDir);
  const installedPlugins = new InstalledPluginService(config.dataDir, { logger });
  const rulesSkills = new RulesSkillsCatalogService(config.dataDir);
  const cooperation = new BlackboardService({ rootDir: path.join(config.dataDir, "cooperation") });
  const cooperationReady = cooperation.init();
  const documentationUrl = config.documentationUrl ?? DEFAULT_DOCUMENTATION_URL;
  const documentation = new DocumentationClient(documentationUrl, {
    timeoutMs: config.documentationTimeoutMs,
    responseMaxBytes: config.documentationResponseMaxBytes
  });
  const documentationIngestQueue = new DocumentationIngestQueue();
  process.env.CLOUDX_DOCUMENTATION_URL ??= documentationUrl;
  process.env.CLOUDX_SERVER_URL ??= `${config.https ? "https" : "http"}://127.0.0.1:${config.port}`;
  let sessions: SessionStore | undefined;
  const codexLaunchCaches = new CodexLaunchCacheLifecycle({
    sources: codexStateSources, factory: terminalFactory,
    referencedProfiles: () => sessions?.referencedCodexProfiles() ?? [],
    onReclaimed: result => logger?.info({ ...result }, "Unused Codex launch caches reclaimed."),
    onError: (error, tabId) => logger?.warn({ err: error, tabId }, "Codex launch caches preserved."),
  });
  let hardware: HardwareService | undefined;
  const hardwarePasswords = new HardwareSshPasswords(config.dataDir);
  let hardwareMonitor: HardwareOwnerMonitor | undefined;
  let forgeRuntime: ForgeRuntime | undefined;
  const hardwareContexts = new AgentHardwareContext({
    dataDir: config.dataDir, caPath: config.https?.certPath,
    endpoint: () => `${config.https ? "https" : "http"}://127.0.0.1:${config.port}/api/hardware/agent`,
    binding: tabId => {
      if (!sessions) return undefined;
      let tab;
      try { tab = sessions.getTab(tabId); } catch { return undefined; }
      if (!isAgentTab(tab)) return undefined;
      const providerId = sessions.agentProvider(tabId);
      const lineage = sessions.agentLineage(tabId);
      if (!providerId || !lineage.executionId || tab.ownerPluginId && (!lineage.logicalRunId || !lineage.attemptId)) return undefined;
      return { kind: "agent", tabId, providerId, executionId: lineage.executionId,
        ...(tab.ownerPluginId ? { ownerPluginId: tab.ownerPluginId, logicalRunId: lineage.logicalRunId, attemptId: lineage.attemptId,
          ...(tab.ownerPluginId === "forge" ? { workerId: lineage.logicalRunId } : {}) } : {}) };
    }
  });
  const cooperationContexts = new AgentCooperationContext({
    dataDir: config.dataDir,
    caPath: config.https?.certPath,
    endpoint: () => `${config.https ? "https" : "http"}://127.0.0.1:${config.port}/api/cooperation/agent`,
    binding: async tabId => {
      await cooperationReady;
      if (!sessions) return undefined;
      let tab;
      try { tab = sessions.getTab(tabId); } catch { return undefined; }
      if (!isAgentTab(tab)) return undefined;
      return { ...cooperation.metadataForTab(tabId), providerId: sessions.agentProvider(tabId),
        ...(tab.ownerPluginId ? { ownerPluginId: tab.ownerPluginId } : {}), ...sessions.agentLineage(tabId) };
    }
  });
  const cooperationNative = new NativeAgentFeedbackPort({ contexts: cooperationContexts });
  let documentationEnrichment: DocumentationEnrichmentService | undefined;
  const agentExec = createAgentExec(agentAccounts, (model, prompt, options) => runCodexExec(model, prompt, options, sessionAdmission), process.env, sessionAdmission);
  const claudeSettings = new ClaudeSettingsService(config.dataDir, () => agentAccounts.providerHome("claude"));
  const usageLedger = new AgentUsageLedger(config.dataDir);
  const usagePricing = new AgentPricing(config.dataDir);
  const usageScans = new UsageScanScheduler();
  const usageIndex = path.join(config.dataDir, "agent-usage-index", "v1");
  const usageIndexError = (file: string, error: unknown) => logger?.warn({ err: error, file }, "Agent usage indexing stopped; totals are incomplete.");
  const agentUsage = new AgentUsageService(usageLedger, usagePricing, {
    codex: new CodexUsageReader(() => agentAccounts.providerHome("codex"), { directory: path.join(usageIndex, "codex"), scheduler: usageScans, onError: usageIndexError }),
    claude: new ClaudeUsageReader(() => agentAccounts.providerHome("claude"), { directory: path.join(usageIndex, "claude"), scheduler: usageScans, onError: usageIndexError })
  });
  // Native identity can arrive before a prepared tab is placed. The launch
  // request owns that initial window; published tabs follow the live layout.
  const usageRecorder = new AgentUsageRecorder(usageLedger, agentAccounts, error => logger?.warn({ err: error }, "Agent usage could not be recorded."),
    (tabId, launchWindow) => workspace.findWindowForTab(tabId)?.id ?? launchWindow);
  const agentTerminal = new CodexTerminalPlugin(terminalFactory, config.terminalReplayBytes, config.dataDir, codexStateSources, process.env, {
    accounts: agentAccounts,
    claudeSettings,
    usage: usageRecorder
  }, codexLaunchCaches);
  if (sessionAdmission) agentTerminal.setLifecycleAdmission(sessionAdmission);
  plugins.register(agentTerminal);
  const usageOwners = () => {
    const windows = workspace.snapshot().windows;
    return {
      tabIds: sessions?.listTabs().map(tab => tab.id) ?? [],
      windowIds: windows.map(window => window.id),
      tabWindows: new Map(windows.flatMap(window => workspace.tabIdsForWindow(window.id).map(tabId => [tabId, window.id] as const)))
    };
  };
  plugins.register(new AgentUsagePlugin(agentUsage, usageLedger, usagePricing, usageOwners));
  const releaseUsageWindows = workspace.onChange(() => {
    void usageLedger.synchronizeWindows(usageOwners().tabWindows).catch(error => logger?.warn({ err: error }, "Agent usage window ownership could not be recorded."));
  });
  const disposeAgentUsage = async () => {
    releaseUsageWindows();
    await agentUsage.dispose();
    await usageScans.dispose();
    await usageRecorder.flush();
    await usageLedger.flush();
  };
  plugins.register(new AgentAccountsPlugin(agentAccounts, terminalFactory, config.terminalReplayBytes));
  plugins.register(new ClaudeSettingsPlugin(claudeSettings));
  plugins.register(new CodexSettingsPlugin(codexSettings, codexUpdates, new CodexConfigRepairService(codexStateSources), new CodexStorageService(codexStateSources)));
  plugins.register(new StandardTerminalPlugin(terminalFactory, config.terminalReplayBytes));
  plugins.register(new FileBrowserPlugin(pathPolicy));
  plugins.register(new LocalWebPlugin());
  plugins.register(new CooperationPlugin());
  plugins.register(new HardwarePlugin(createHardwareProviders({ pathPolicy, managedKeysDirectory: path.join(config.dataDir, "secrets", "hardware-ssh") }), (action, input, owner) => {
    if (!hardware) throw new Error("The Hardware service is unavailable.");
    return hardware.execute(action, input, owner);
  }));
  plugins.register(new DocumentationPlugin(documentation, pathPolicy, documentationIngestQueue, () => documentationEnrichment));
  plugins.register(new WorktreeManagerPlugin(new WorktreeService(pathPolicy)));
  plugins.register(new WorkspaceControlPlugin());
  let forge: ForgeWorkflowService | undefined;
  let forgeSettings: ForgeSettingsService | undefined;
  plugins.register(new ForgePlugin(() => {
    if (!forge || !forgeSettings) throw new Error("Forge Workers service is not available.");
    return { settings: forgeSettings, workflow: forge };
  }, logger));
  let jira: JiraIntegrationService | undefined;
  let jiraPolling: JiraPollingService | undefined;
  plugins.register(new JiraPlugin(() => {
    if (!jira) {
      throw new Error("Jira integration service is not available.");
    }
    return jira;
  }, () => jiraPolling));
  plugins.register(new RulesSkillsPlugin(rulesSkills, async () => {
    if (!sessions) {
      throw new Error("Session store is not available.");
    }
    await sessions.refreshRuntimeIndicators();
    return {
      tabs: await sessions.applyRuntimeContexts(isAgentTab, "Injecting saved rules/skills template changes.")
    };
  }));
  const notifications = new NotificationsPlugin();
  plugins.register(notifications);
  let automation: AutomationService | undefined;
  plugins.register(new AutomationPlugin(() => {
    if (!automation) {
      throw new Error("Automation service is not available.");
    }
    return automation;
  }));
  for (const plugin of installedPlugins.pluginsFromCatalog()) {
    plugins.register(plugin);
  }
  hardware = new HardwareService({ dataDir: config.dataDir, pathPolicy, registry: new HardwareTypeRegistry(plugins.values()), resolveCredential: hardwareCredentialResolver(process.env, hardwarePasswords),
    discardCredential: id => hardwarePasswords.discardRegistration(id),
    discardSavedPassword: id => hardwarePasswords.discardSavedPassword(id),
    clearRegistrationPasswords: () => hardwarePasswords.clearRegistrationPasswords(),
    ownerState: async owner => {
      if (owner.kind === "user") return "active";
      if (owner.ownerPluginId === "forge" && await forgeRuntime?.hardwareOwnerState(owner) === "confirmed_ended") return "confirmed_ended";
      const current = await hardwareContexts.owner(owner.tabId);
      if (!current || ownerIdentity(current) !== ownerIdentity(owner)) return "unknown";
      if (sessions?.listTabs().find(tab => tab.id === owner.tabId)?.status !== "running") return "unknown";
      try { return sessions.getSession(owner.tabId).hasExited?.() === false ? "active" : "unknown"; }
      catch { return "unknown"; }
    } });
  const configService = new ConfigService(config.dataDir, () => plugins.list(), { voiceModel: config.voiceModel });
  jira = new JiraIntegrationService(configService, new JiraDashboardFilterStore(pluginData));
  sessions = new SessionStore(plugins, pathPolicy, new TabContextService(config.dataDir), configService, workspace, {
    runtimeContextFor: async (tab, window) => hardwareContexts.augmentRuntimeContext(tab, await cooperationContexts.augmentRuntimeContext(tab, await rulesSkills.runtimeContextFor(tab, window))),
    tabIndicatorFor: (tab, window) => rulesSkills.tabIndicatorFor(tab, window),
    prepareExecution: async tab => { await cooperationContexts.prepare(tab.id); await hardwareMonitor?.executionChanged(tab.id); },
    executionEnded: async (tab, execution) => { await hardwareMonitor?.confirmedEnded({ kind: "agent", tabId: tab.id, ...execution }); }
  }, (error, details) => {
    logger?.error({ err: serializeError(error), ...details }, "session background operation failed");
  }, new SessionStateStore(config.dataDir));
  if (lifecycle) sessions.setLifecycleAdmission(lifecycle.domain("sessions"), lifecycle.domain("workspace"));
  const unbindCacheCleanup = sessions.onTabRemoved(tab => codexLaunchCaches.reclaimClosed(tab.id));
  const disposeCodexLaunchCaches = async () => { unbindCacheCleanup(); await codexLaunchCaches.dispose(); };
  const cooperationHost = new CooperationHost(cooperation, cooperationContexts, sessions,
    error => logger?.error({ err: error }, "Cooperation host synchronization failed."), cooperationNative);
  hardwareMonitor = new HardwareOwnerMonitor({ sessions, contexts: hardwareContexts, hardware,
    report: error => logger?.error({ err: error }, "Hardware owner synchronization failed.") });
  const workspaceCommands = new WorkspaceCommandService(sessions, workspace);
  const forgeConnections: ForgeConnectionService = new ForgeConnectionService({
    repository: () => settingsForForge.repository(),
    store: new ForgeConnectionStore(config.dataDir),
    registration: new ForgeRegistrationClient()
  });
  forgeSettings = new ForgeSettingsService(configService, forgeConnections, diagnostic => {
    forgeLog(logger, "warn", "provider_request_failed", { forgeRequest: diagnostic });
  });
  const settingsForForge: ForgeSettingsService = forgeSettings;
  const forgeResources = new ForgeDisposableResources(config.dataDir, async () => (await forge!.dashboard()).workers);
  const forgeArchives = new ForgeArchiveRetirement(config.dataDir);
  let hardwareHumanRequests: HardwareHumanRequests;
  const humanRequests = new HumanRequestService({
    dataDir: config.dataDir,
    native: cooperationNative,
    resolveOwner: async observation => {
      const binding = await forge?.humanRequestScope(observation.tabId, observation.executionId);
      return binding ? nativeHumanRequestCreate(observation, binding) : undefined;
    },
    validateScope: request => request.owner.kind === "forge" ? forge!.validateHumanRequest(request) : hardwareHumanRequests.validateRequest(request),
    continueRequest: request => request.owner.kind === "forge" ? forge!.continueHumanRequest(request) : hardwareHumanRequests.continueRequest(request),
  });
  hardwareHumanRequests = new HardwareHumanRequests(hardware, humanRequests, error => logger?.error({ err: error }, "Hardware requests could not be synchronized."));
  const forgeReports = new ForgeWorkerReports(config.dataDir);
  forge = new ForgeWorkflowService({
    humanRequests,
    settings: () => settingsForForge.settings(),
    refreshPublicationCredentials: (repository, signal) => settingsForForge.refreshPublicationCredentials(repository, signal),
    logger,
    provider: (repository, role, signal, context) => settingsForForge.provider(repository, role, signal,
      context ? diagnostic => forgeLog(logger, "warn", "provider_request_failed", { ...context, forgeRequest: diagnostic }) : undefined),
    runtime: forgeRuntime = new ForgeRuntime({ sessions, workspaceCommands, workspace, rulesSkills, pathPolicy, logger, dataDir: config.dataDir, hardware: { owner: tabId => hardwareContexts.owner(tabId), ended: owner => hardwareMonitor!.confirmedEnded(owner) }, cooperation: { begin: tabId => cooperationHost.beginContinuation(tabId), transfer: (oldId, newId) => cooperationHost.transferContinuation(oldId, newId), abort: tabId => cooperationHost.abortContinuation(tabId) }, gitAccess: (repository, role, signal) => settingsForForge.gitAccess(repository, role, signal), isRepositoryTrusted: repository => settingsForForge.isRepositoryTrusted(repository) }),
    store: new ForgeWorkflowStore(pluginData),
    reports: forgeReports,
    cleanupDisposableResources: worker => forgeResources.retire(worker),
    retireArchives: async (worker, workers) => {
      const result = await forgeArchives.retire(worker, workers, await forgeResources.records());
      await forgeResources.compactRetiredArchives();
      forgeLog(logger, "info", "archive_retirement", { workerId: worker.id, cumulativeReclaimedBytes: result.reclaimedBytes, heldPaths: result.heldPaths });
      if (result.eligible) await forgeRuntime!.retireNativeHistory(worker.id);
    },
    reconcileArchives: async workers => {
      const result = await forgeArchives.reconcile(workers, await forgeResources.records());
      await forgeResources.compactRetiredArchives();
      for (const id of result.eligibleWorkerIds) await forgeRuntime!.retireNativeHistory(id);
    },
    validateEvidenceHandoff: worker => forgeResources.validateEvidenceHandoff(worker),
    notify: (title, body) => { notifications.send({ title, body }); }
  });
  const pendingRulesSkillsUpdates = new Set<Promise<void>>();
  const cooperationForge = new ForgeCooperationFeedback({
    forge,
    onReady: tabId => cooperationFeedback.boundary(tabId),
    onError: error => logger?.error({ err: error }, "Managed cooperation continuation failed.")
  });
  const cooperationFeedback = new CooperationFeedbackDelivery({
    boards: cooperation, contexts: cooperationContexts, native: cooperationNative,
    lineage: tabId => {
      const tab = sessions!.listTabs().find(candidate => candidate.id === tabId);
      return tab && isAgentTab(tab) ? { ...cooperation.metadataForTab(tabId), providerId: sessions!.agentProvider(tabId),
        ...(tab.ownerPluginId ? { ownerPluginId: tab.ownerPluginId } : {}), ...sessions!.agentLineage(tabId) } : undefined;
    },
    continueOwned: (envelope, binding) => cooperationForge.deliver(envelope, binding),
    onError: error => logger?.error({ err: error }, "Cooperation feedback delivery failed.")
  });
  const unsubscribeRulesSkills = rulesSkills.onChange(() => {
    const refresh = sessions!.refreshRuntimeIndicators().catch((error) => {
      logger?.error({ err: error }, "Failed to refresh rules/skills indicators.");
    });
    pendingRulesSkillsUpdates.add(refresh);
    void refresh.then(() => pendingRulesSkillsUpdates.delete(refresh));
  });
  const disposeRulesSkillsUpdates = async (): Promise<void> => {
    unsubscribeRulesSkills();
    await Promise.all(pendingRulesSkillsUpdates);
  };
  const pluginContributionsReady = Promise.all([cooperationReady, syncPluginContributions(plugins.values(), rulesSkills, logger)]).then(async ([, store]) => {
    await sessions?.applyRuntimeContexts(isAgentTab, "Injecting plugin-contributed system rules and skills.");
    return store;
  });
  void pluginContributionsReady.catch((error) => {
    logger?.error({ err: error }, "Failed to sync plugin contributions.");
  });
  const asr = new AsrClient(config.asrUrl, { timeoutMs: config.asrTimeoutMs });
  documentationEnrichment = new DocumentationEnrichmentService({
    client: documentation,
    config: configService,
    rulesSkills,
    runner: new CodexDocumentationEnrichmentRunner(config.voiceModel, config.documentationTimeoutMs, agentExec),
    asr,
    pluginContributionsReady: () => pluginContributionsReady
  });
  let voice: VoiceController | undefined;
  plugins.register(new AudioAiPlugin(() => {
    if (!voice) {
      throw new Error("Voice controller is not available.");
    }
    return voice;
  }, () => configService.isVoiceCommandsEnabled()));
  voice = new VoiceController(
    sessions,
    new CodexExecVoicePlanner(() => configService.getVoiceModel(), logger, { includeText: config.voiceDebugTranscripts ?? false }, agentExec),
    new AppServerContextProvider(sessions, config.appServerEnabled ? owner => new AppServerClient(owner) : undefined, lifecycle ? { runtime: lifecycle, domains: [lifecycle.domain("workspace"), lifecycle.domain("sessions")] } : undefined, { accounts: agentAccounts }),
    logger,
    { includeText: config.voiceDebugTranscripts ?? false },
    { accounts: agentAccounts, model: () => configService.getVoiceModel(), runtime: lifecycle }
  );
  const fileTransfer = new FileTransferService(pathPolicy);
  const hooks = buildHookRegistry({ plugins, sessions, pathPolicy, voice, asr, config: configService, workspace, workspaceCommands, fileTransfer });
  sessions.setHookRegistry(hooks);
  const automationRepository = new AutomationRepository(config.dataDir);
  const triggers = new TriggerRegistry({ recordEvent: (event) => automationRepository.appendTriggerEvent(event) });
  registerPluginTriggers(triggers, plugins);
  sessions.setTriggerRegistry(triggers);
  jiraPolling = new JiraPollingService(jira, pluginData, () => triggers, logger);
  automation = createAutomationService(automationRepository, { agentAccounts, plugins, sessions, pathPolicy, voice, asr, config: configService, workspace, workspaceCommands, hooks, triggers, pluginData, rulesSkills, fileTransfer }, config, logger);
  return { terminalProcesses: terminalFactory, humanRequests, hardwareHumanRequests, forgeReports, hardware, hardwarePasswords, hardwareContexts, hardwareMonitor, cooperation, cooperationContexts, cooperationReady, cooperationHost, cooperationFeedback, cooperationNative, cooperationForge, agentAccounts, plugins, sessions, pathPolicy, voice, asr, config: configService, workspace, workspaceCommands, hooks, triggers, automation, pluginData, installedPlugins, rulesSkills, fileTransfer, notifications, documentation, documentationIngestQueue, documentationEnrichment, jira, jiraPolling, forge, forgeResources, forgeConnections, pluginContributionsReady, disposeRulesSkillsUpdates, disposeAgentUsage, codexStateSources, codexUpdates, codexLaunchCaches, disposeCodexLaunchCaches };
}

function isStreamingHookRequest(request: FastifyRequest<{ Querystring: { stream?: string } }>): boolean {
  const accept = request.headers.accept;
  return request.query.stream === "1" || request.query.stream === "true" || typeof accept === "string" && accept.includes("application/x-ndjson");
}

function hookRequestAbortScope(request: FastifyRequest, reply: FastifyReply): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.raw.on("aborted", abort);
  reply.raw.on("close", abort);
  if (request.raw.aborted || reply.raw.destroyed) abort();
  return {
    signal: controller.signal,
    dispose: () => {
      request.raw.off("aborted", abort);
      reply.raw.off("close", abort);
    }
  };
}

function hookProgressStream(input: {
  hookId: string;
  input: Record<string, unknown>;
  context: HookCallContext;
  services: AppServices;
  onError?: (error: unknown) => void;
  onDone?: () => void;
}): Readable {
  const events = new AsyncEventQueue<Record<string, unknown>>();
  let completed = false;
  const complete = () => {
    if (completed) return;
    completed = true;
    try { input.onDone?.(); }
    finally { events.end(); }
  };
  void ApplicationRequests.track(async () => {
    try {
      const result = await ApplicationRequests.track(() => input.services.hooks!.call(input.hookId, input.input, {
        ...input.context,
        reportProgress: (progress) => events.push({ type: "progress", hookId: input.hookId, at: new Date().toISOString(), ...progress })
      }));
      events.push({ type: "result", hookId: input.hookId, at: new Date().toISOString(), result });
    } catch (error) {
      input.onError?.(error);
      events.push({ type: "error", hookId: input.hookId, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    } finally {
      complete();
    }
  }).catch(error => {
    input.onError?.(error);
    events.push({ type: "error", hookId: input.hookId, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
    try { complete(); }
    catch (cleanup) { input.onError?.(cleanup); }
  });
  return Readable.from(ndjsonEvents(events));
}

async function* ndjsonEvents(events: AsyncIterable<Record<string, unknown>>): AsyncGenerator<string> {
  for await (const event of events) {
    yield `${JSON.stringify(event)}\n`;
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private done = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.items.push(item);
  }

  end(): void {
    this.done = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.done) {
        return;
      }
      const result = await new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      if (result.done) {
        return;
      }
      yield result.value;
    }
  }
}

export function serializeRequestForLog(request: Pick<FastifyRequest, "method" | "url" | "hostname" | "ip" | "socket">): {
  method: string;
  url: string;
  host: string;
  remoteAddress: string;
  remotePort?: number;
} {
  return {
    method: request.method,
    url: redactUrlSearchAndHash(request.url),
    host: request.hostname,
    remoteAddress: request.ip,
    remotePort: request.socket.remotePort
  };
}

function isTrustedRequest(rawHeaders: string[], trustedOrigins: Set<string>, trustedAuthorities: Set<string>): boolean {
  const hosts = rawHeaderValues(rawHeaders, "host");
  const origins = rawHeaderValues(rawHeaders, "origin");
  return hosts.length === 1
    && trustedAuthorities.has(hosts[0]!)
    && origins.length <= 1
    && (origins.length === 0 || trustedOrigins.has(origins[0]!));
}

function rawHeaderValues(rawHeaders: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) values.push(rawHeaders[index + 1] ?? "");
  }
  return values;
}

function trustedOriginAuthorities(origin: string): string[] {
  const parsed = new URL(origin);
  const explicitDefaultPort = parsed.protocol === "https:" ? "443" : "80";
  return parsed.port ? [parsed.host] : [parsed.host, `${parsed.hostname}:${explicitDefaultPort}`];
}

function buildHookRegistry(services: AppServices): HookRegistry {
  const hooks = new HookRegistry();
  registerCoreHooks(hooks, {
    sessions: services.sessions,
    plugins: services.plugins,
    pathPolicy: services.pathPolicy,
    workspace: services.workspace!,
    workspaceCommands: services.workspaceCommands!
  });
  const pluginValues = typeof services.plugins.values === "function" ? services.plugins.values() : [];
  for (const plugin of pluginValues) {
    for (const hook of plugin.hooks ?? []) {
      hooks.register(hook);
    }
  }
  if (typeof services.plugins.values === "function") {
    registerPluginActionHooks(hooks, services.plugins, services.sessions);
  }
  return hooks;
}

function createAutomationService(repository: AutomationRepository, services: AppServices, config?: Pick<AppConfig, "automationStartDisabled">, logger?: StructuredVoiceLogger): AutomationService {
  const typeService = new AutomationTypeService();
  const catalog = new AutomationCatalogService(typeService, () => services.triggers!.list(), () => services.hooks!.list(), buildAutomationDynamicOptionsProvider(services));
  return new AutomationService(repository, services.triggers!, services.hooks!, catalog, new AutomationCompiler(typeService), new AutomationExecutor(), {
    logger,
    startDisabled: config?.automationStartDisabled,
    executorOptions: { allowedRoots: automationAllowedRoots(services.pathPolicy), agentAccounts: services.agentAccounts },
    layoutEffects: services.workspace
  });
}

function automationAllowedRoots(pathPolicy: PathPolicy): string[] {
  const context = pathPolicy.voiceContext();
  const roots = Array.isArray(context.allowedRoots) ? context.allowedRoots : [];
  return roots
    .map((root) => typeof root === "object" && root !== null && "resolved" in root ? (root as { resolved?: unknown }).resolved : undefined)
    .filter((root): root is string => typeof root === "string" && root.trim().length > 0);
}

async function workspaceState(services: AppServices): Promise<WorkspaceStateResponse> {
  const state = await services.workspace!.state(() => ({ tabs: services.sessions.listTabs(), activeTabId: services.sessions.getActiveTabId() }));
  return { ...state, persistence: persistenceStatuses(services) };
}

function persistenceStatuses(services: AppServices): StatePersistenceStatus[] {
  return [
    services.workspace?.persistenceStatus(),
    services.automation?.persistenceStatus()
  ].filter((status): status is StatePersistenceStatus => Boolean(status));
}

function bindPersistenceNotifications(services: AppServices): () => void {
  const disposers = [
    services.workspace?.onPersistenceStatusChange((status) => notifyPersistenceStatus(services, status)),
    services.automation?.onPersistenceStatusChange((status) => notifyPersistenceStatus(services, status))
  ].filter((dispose): dispose is () => void => Boolean(dispose));
  return () => {
    const failures: unknown[] = [];
    for (const dispose of disposers) {
      try {
        dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, "One or more persistence notification listeners failed to unsubscribe.");
    }
  };
}

function notifyPersistenceStatus(services: AppServices, status: StatePersistenceStatus): void {
  if (!services.notifications) {
    return;
  }
  if (status.state === "degraded") {
    services.notifications.send({
      title: `${status.name} is not being saved`,
      body: `${status.code ? `${status.code}: ` : ""}${status.message ?? "State writes failed."} Running tabs and in-memory automation state remain reachable until the server stops.`,
      level: "warning"
    });
    return;
  }
  services.notifications.send({
    title: `${status.name} saving recovered`,
    body: "State writes are succeeding again.",
    level: "success"
  });
}

function requireNotifications(services: AppServices): NotificationsPlugin {
  if (!services.notifications) {
    throw new Error("Notifications service is not available.");
  }
  return services.notifications;
}

function buildAutomationDynamicOptionsProvider(services: AppServices): AutomationDynamicOptionProvider {
  return async (source) => automationDynamicOptions(source, services);
}

async function automationDynamicOptions(source: AutomationDynamicOptionSource, services: AppServices): Promise<AutomationDynamicOptionResult> {
  if (source === "plugins.all" || source === "plugins.creatable") {
    const plugins = services.plugins.list().filter((plugin) => source === "plugins.all" || plugin.creatable);
    return {
      options: plugins.map((plugin) => ({ value: plugin.id, label: plugin.displayName, description: plugin.description })),
      defaultValue: plugins[0]?.id
    };
  }

  if (source === "workspace.tabs") {
    const tabs = services.sessions.listTabs();
    return {
      options: tabs.map((tab) => ({ value: tab.id, label: tab.title, description: `${tab.pluginId} in ${tab.cwd}` })),
      defaultValue: services.sessions.getActiveTabId() ?? tabs[0]?.id
    };
  }

  const workspaceSnapshot = services.workspace?.snapshot();
  if (source === "workspace.windows") {
    const windows = workspaceSnapshot?.windows ?? [];
    return {
      options: windows.map((window) => ({ value: window.id, label: window.name, description: window.defaultCwd })),
      defaultValue: workspaceSnapshot?.activeWindowId ?? windows[0]?.id
    };
  }

  if (source === "workspace.panes") {
    const activeWindow = workspaceSnapshot?.windows.find((window) => window.id === workspaceSnapshot.activeWindowId) ?? workspaceSnapshot?.windows[0];
    const panes = activeWindow ? listPaneOptions(activeWindow.layout.root) : [];
    return {
      options: panes,
      defaultValue: activeWindow?.layout.activePaneId ?? panes[0]?.value
    };
  }

  if (source === "workspace.layoutTemplates") {
    const templates = workspaceSnapshot?.templates ?? [];
    return {
      options: templates.map((template) => ({ value: template.id, label: template.name, description: template.basePath })),
      defaultValue: templates[0]?.id
    };
  }

  const store = await services.rulesSkills?.list();
  const templates = store?.templates ?? [];
  return {
    options: templates.map((template) => ({ value: template.id, label: template.name, description: `${template.ruleIds.length} rules, ${template.skillIds.length} skills` })),
    defaultValue: store?.defaultTemplateId ?? templates[0]?.id
  };
}

function listPaneOptions(node: TabLayoutNode): AutomationPortOption[] {
  if (node.type === "pane") {
    return [{ value: node.pane.id, label: node.pane.id, description: `${node.pane.tabIds.length} tabs` }];
  }
  return node.children.flatMap((child) => listPaneOptions(child));
}

function templateInitialInput(state: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (typeof state?.url === "string" && state.url.trim()) {
    return { url: state.url.trim() };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireBooleanBodyField(body: unknown, field: string): boolean {
  if (!isRecord(body) || typeof body[field] !== "boolean") {
    throwBadRequest(`${field} must be a boolean.`);
  }
  return body[field];
}

function optionalRequestBody(body: unknown): Record<string, unknown> {
  if (body === undefined) {
    return {};
  }
  if (!isRecord(body)) {
    throwBadRequest("Request body must be an object.");
  }
  return body;
}

function configPatchBody(body: unknown): Partial<CloudxConfigValues> {
  const patch = optionalRequestBody(body);
  if (patch.global !== undefined) {
    optionalBodyRecord(patch.global, "global");
  }
  const plugins = optionalBodyRecord(patch.plugins, "plugins");
  if (plugins) {
    for (const [pluginId, values] of Object.entries(plugins)) {
      optionalBodyRecord(values, `plugins.${pluginId}`);
    }
  }
  return patch as Partial<CloudxConfigValues>;
}

function automationGroupBody(body: unknown, groupId: string): AutomationGroupSave {
  const payload = optionalRequestBody(body);
  return {
    id: groupId,
    name: requiredTrimmedBodyString(payload.name, "name"),
    enabled: requiredBodyBoolean(payload.enabled, "enabled"),
    graph: requiredAutomationGraph(payload.graph, "graph"),
    testCases: optionalAutomationTestCases(payload.testCases, "testCases")
  };
}

function createWindowBody(body: unknown): CreateWorkspaceWindowRequest {
  const payload = optionalRequestBody(body);
  return {
    name: optionalBodyString(payload.name, "name"),
    defaultCwd: optionalBodyString(payload.defaultCwd, "defaultCwd"),
    createDirectory: optionalBodyBoolean(payload.createDirectory, "createDirectory"),
    pluginMetadata: optionalPluginMetadataMap(payload.pluginMetadata, "pluginMetadata")
  };
}

function updateWindowBody(body: unknown): UpdateWorkspaceWindowRequest {
  const payload = optionalRequestBody(body);
  return {
    name: optionalNonEmptyTrimmedBodyString(payload.name, "name"),
    defaultCwd: optionalBodyString(payload.defaultCwd, "defaultCwd"),
    layout: optionalTabLayout(payload.layout, "layout"),
    pluginMetadata: optionalPluginMetadataPatch(payload.pluginMetadata, "pluginMetadata")
  };
}

function createLayoutTemplateBody(body: unknown): CreateWorkspaceLayoutTemplateRequest {
  const payload = optionalRequestBody(body);
  return {
    name: requiredTrimmedBodyString(payload.name, "name"),
    basePath: requiredTrimmedBodyString(payload.basePath, "basePath"),
    windowId: optionalBodyString(payload.windowId, "windowId")
  };
}

function applyLayoutTemplateBody(body: unknown): ApplyWorkspaceLayoutTemplateRequest {
  const payload = optionalRequestBody(body);
  return {
    projectPath: requiredTrimmedBodyString(payload.projectPath, "projectPath"),
    windowId: optionalBodyString(payload.windowId, "windowId"),
    name: optionalBodyString(payload.name, "name")
  };
}

function updateLayoutTemplateBody(body: unknown): UpdateWorkspaceLayoutTemplateRequest {
  const payload = optionalRequestBody(body);
  return {
    name: optionalNonEmptyTrimmedBodyString(payload.name, "name")
  };
}

function conversationContextAccountId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !AGENT_ACCOUNT_ID_PATTERN.test(value))
    throwBadRequest("Choose an explicit conversation context account.");
  return value;
}

function plannerAccountSelection(value: unknown): PlannerAccountSelection {
  try { return parsePlannerAccountSelection(value); }
  catch { throwBadRequest("Choose and confirm a current planner account for this request."); }
}

function voiceTranscriptBody(body: unknown): PlannerAccountSelection & { transcript: string; activeTabId?: string; contextAccountId?: string; clientContext?: Record<string, unknown> } {
  const payload = optionalRequestBody(body);
  return {
    transcript: requiredNonEmptyBodyString(payload.transcript, "transcript"),
    activeTabId: optionalBodyString(payload.activeTabId, "activeTabId"),
    contextAccountId: conversationContextAccountId(payload.contextAccountId),
    ...plannerAccountSelection(payload),
    clientContext: optionalBodyRecord(payload.clientContext, "clientContext")
  };
}

function createTabBody(body: unknown): CreateTabRequest {
  const payload = optionalRequestBody(body);
  return {
    pluginId: requiredTrimmedBodyString(payload.pluginId, "pluginId"),
    cwd: optionalBodyString(payload.cwd, "cwd"),
    title: optionalBodyString(payload.title, "title"),
    createDirectory: optionalBodyBoolean(payload.createDirectory, "createDirectory"),
    initialInput: optionalBodyRecord(payload.initialInput, "initialInput"),
    windowId: requiredTrimmedBodyString(payload.windowId, "windowId"),
    paneId: requiredTrimmedBodyString(payload.paneId, "paneId"),
    newPane: optionalBodyBoolean(payload.newPane, "newPane"),
    splitDirection: optionalTabLayoutDirection(payload.splitDirection),
    pluginMetadata: optionalBodyRecord(payload.pluginMetadata, "pluginMetadata") as CreateTabRequest["pluginMetadata"] | undefined
  };
}

function optionalTabLayoutDirection(value: unknown): CreateTabRequest["splitDirection"] {
  if (value === undefined) {
    return undefined;
  }
  if (value === "row" || value === "column") {
    return value;
  }
  throwBadRequest("splitDirection must be row or column.");
}

function pluginGithubInstallBody(body: unknown): { url: string } {
  const payload = optionalRequestBody(body);
  return {
    url: requiredTrimmedBodyString(payload.url, "url")
  };
}

function tabActionBody(body: unknown): { action: string; input: Record<string, unknown> } {
  const payload = optionalRequestBody(body);
  return {
    action: requiredTrimmedBodyString(payload.action, "action"),
    input: optionalBodyRecord(payload.input, "input") ?? {}
  };
}

function downloadFilesBody(body: unknown): string[] {
  const payload = optionalRequestBody(body);
  return requiredBodyStringArray(payload.relativePaths, "relativePaths");
}

function optionalBodyRecord(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throwBadRequest(`${field} must be an object.`);
  }
  return value;
}

function optionalPluginMetadataMap(value: unknown, field: string): CreateWorkspaceWindowRequest["pluginMetadata"] | undefined {
  const metadata = optionalBodyRecord(value, field);
  if (!metadata) {
    return undefined;
  }
  for (const [pluginId, pluginMetadata] of Object.entries(metadata)) {
    optionalBodyRecord(pluginMetadata, `${field}.${pluginId}`);
  }
  return metadata as CreateWorkspaceWindowRequest["pluginMetadata"];
}

function optionalPluginMetadataPatch(value: unknown, field: string): UpdateWorkspaceWindowRequest["pluginMetadata"] | undefined {
  const metadata = optionalBodyRecord(value, field);
  if (!metadata) {
    return undefined;
  }
  for (const [pluginId, pluginMetadata] of Object.entries(metadata)) {
    if (pluginMetadata === null) {
      continue;
    }
    if (!isRecord(pluginMetadata)) {
      throwBadRequest(`${field}.${pluginId} must be an object or null.`);
    }
  }
  return metadata as UpdateWorkspaceWindowRequest["pluginMetadata"];
}

function optionalTabLayout(value: unknown, field: string): UpdateWorkspaceWindowRequest["layout"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isUsableTabLayoutState(value)) {
    throwBadRequest(`${field} must be a usable tab layout.`);
  }
  return value;
}

function requiredBodyBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throwBadRequest(`${field} must be a boolean.`);
  }
  return value;
}

function requiredBodyStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throwBadRequest(`${field} must be a non-empty array.`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string") {
      throwBadRequest(`${field}[${index}] must be a string.`);
    }
    return entry;
  });
}

function requiredAutomationGraph(value: unknown, field: string): AutomationGroup["graph"] {
  if (!isAutomationGraphDocument(value)) {
    throwBadRequest(`${field} must be an automation graph document.`);
  }
  return value;
}

function optionalBodyBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throwBadRequest(`${field} must be a boolean.`);
  }
  return value;
}

function optionalAutomationGraph(value: unknown, field: string): AutomationGroup["graph"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requiredAutomationGraph(value, field);
}

function optionalAutomationTestCases(value: unknown, field: string): AutomationTestCase[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throwBadRequest(`${field} must be an array.`);
  }
  return value.map((entry, index) => requiredAutomationTestCase(entry, `${field}[${index}]`));
}

function optionalAutomationTestCase(value: unknown, field: string): AutomationTestCase | undefined {
  return value === undefined ? undefined : requiredAutomationTestCase(value, field);
}

function requiredAutomationTestCase(value: unknown, field: string): AutomationTestCase {
  const payload = optionalRequestBody(value);
  return {
    id: requiredTrimmedBodyString(payload.id, `${field}.id`),
    name: requiredTrimmedBodyString(payload.name, `${field}.name`),
    payload: optionalBodyRecord(payload.payload, `${field}.payload`) ?? {},
    expected: optionalAutomationTestExpected(payload.expected, `${field}.expected`)
  };
}

function optionalAutomationTestExpected(value: unknown, field: string): AutomationTestCase["expected"] {
  const expected = optionalBodyRecord(value, field);
  if (!expected) {
    return undefined;
  }
  return {
    status: optionalAutomationRunStatus(expected.status, `${field}.status`),
    errorIncludes: optionalBodyString(expected.errorIncludes, `${field}.errorIncludes`),
    traceIncludes: optionalBodyStringArray(expected.traceIncludes, `${field}.traceIncludes`)
  };
}

function optionalAutomationRunStatus(value: unknown, field: string): AutomationRunStatus | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "queued" && value !== "running" && value !== "succeeded" && value !== "failed" && value !== "cancelled") {
    throwBadRequest(`${field} must be a valid automation run status.`);
  }
  return value;
}

function optionalBodyStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throwBadRequest(`${field} must be an array.`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== "string") {
      throwBadRequest(`${field}[${index}] must be a string.`);
    }
    return entry;
  });
}

function requiredTrimmedBodyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throwBadRequest(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNonEmptyTrimmedBodyString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throwBadRequest(`${field} must be a string.`);
  }
  if (!value.trim()) {
    throwBadRequest(`${field} must be a non-empty string.`);
  }
  return value.trim();
}

function requiredNonEmptyBodyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throwBadRequest(`${field} must be a non-empty string.`);
  }
  return value;
}

function optionalBodyString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throwBadRequest(`${field} must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseWebSocketProtocols(value: string | string[] | undefined): string[] | undefined {
  const raw = Array.isArray(value) ? value.join(",") : value;
  const protocols = raw
    ?.split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);
  return protocols?.length ? protocols : undefined;
}

export function terminalReplaySerializedByteLimit(rawByteLimit: number): number {
  if (!Number.isSafeInteger(rawByteLimit) || rawByteLimit < 0) {
    throw new Error("Terminal replay raw byte limit must be a non-negative safe integer.");
  }
  const escapedByteLimit = rawByteLimit * TERMINAL_REPLAY_JSON_ESCAPE_MULTIPLIER;
  const serializedByteLimit = escapedByteLimit + TERMINAL_DATA_MESSAGE_ENVELOPE_BYTES;
  if (!Number.isSafeInteger(escapedByteLimit) || !Number.isSafeInteger(serializedByteLimit)) {
    throw new Error("Terminal replay serialized byte limit exceeds safe integer capacity.");
  }
  terminalFrameWireBytes(serializedByteLimit);
  return serializedByteLimit;
}

function terminalFrameWireBytes(payloadBytes: number): number {
  // The terminal route sends single, unmasked text frames with compression disabled.
  const headerBytes = payloadBytes <= 125 ? 2 : payloadBytes <= 65_535 ? 4 : 10;
  const wireBytes = payloadBytes + headerBytes;
  if (!Number.isSafeInteger(wireBytes)) {
    throw new Error("Terminal websocket frame exceeds safe integer capacity.");
  }
  return wireBytes;
}

export class TerminalWebSocketSender {
  private replayState: "available" | "pending" | "settled" | "invalidated" = "available";
  private replayDebt = 0;
  private pendingLiveBytes = 0;
  private binding?: Readonly<TerminalOutputBinding>;
  private sequence = 0;
  private transmission = Promise.resolve();

  constructor(
    private readonly ws: WebSocket,
    private readonly rawReplayByteLimit: number,
    private readonly onError: (error: unknown) => void,
    private readonly custody?: ApplicationWebSocket,
  ) {}

  sendAttached(binding: TerminalOutputBinding, resumeIdentity: TerminalResumeIdentity | null): boolean {
    if (this.binding || this.isInvalidated()) return false;
    this.binding = Object.freeze({ ...binding });
    const payload = { type: "attached", ...this.binding, sequence: 0, resumeIdentity: resumeIdentity === null ? null : { ...resumeIdentity } };
    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8"), wireBytes = terminalFrameWireBytes(bytes);
    if (Math.max(this.pendingLiveBytes, this.ws.bufferedAmount) + bytes > TERMINAL_WS_MAX_BUFFERED_BYTES) {
      this.fail(new Error(`Terminal websocket buffered output exceeded the ${TERMINAL_WS_MAX_BUFFERED_BYTES} byte limit.`));
      return false;
    }
    this.pendingLiveBytes += wireBytes;
    const send = () => new Promise<void>((resolve, reject) => {
      if (this.isInvalidated()) throw new Error("Original terminal connection closed before attachment was sent.");
      if (!sendWebSocketJson(this.ws, payload, reject, TERMINAL_WS_MAX_BUFFERED_BYTES, "Terminal attachment", resolve))
        reject(new Error("Original terminal attachment was not sent."));
    });
    const release = () => { if (!this.isInvalidated()) this.pendingLiveBytes -= wireBytes; };
    void this.transmitInOrder(send).then(release, error => { release(); this.fail(error); });
    return true;
  }

  invalidate(): void {
    this.replayState = "invalidated";
    this.replayDebt = 0;
    this.pendingLiveBytes = 0;
  }

  sendReplay(data: string, screen?: { cols: number; rows: number }): boolean {
    if (this.replayState !== "available") {
      return false;
    }
    this.replayState = "pending";
    return this.send(data, true, screen);
  }

  sendLive(data: string): boolean {
    return this.send(data, false);
  }

  private isInvalidated(): boolean {
    return this.replayState === "invalidated";
  }

  private transmitInOrder(send: () => Promise<void>): Promise<void> {
    if (!this.custody) return send();
    const previous = this.transmission;
    const work = this.custody.run(async assertCurrent => {
      await previous;
      assertCurrent();
      await send();
    });
    this.transmission = work;
    return work;
  }

  private fail(error: unknown): void {
    if (this.replayState === "invalidated") {
      return;
    }
    this.invalidate();
    this.custody?.fail(error);
    this.onError(error);
  }

  private send(data: string, replay: boolean, screen?: { cols: number; rows: number }): boolean {
    if (this.replayState === "invalidated") {
      return false;
    }
    // Each completion owns only its reservation. Duplicate or late callbacks
    // cannot settle another send or revive a disconnected connection.
    let pending = true;
    let wireBytes = 0;
    let finishLocal: ((error?: unknown) => void) | undefined;
    const complete = (error?: Error) => {
      if (!pending) return;
      pending = false;
      finishLocal?.(error);
      if (this.replayState === "invalidated") return;
      if (error) {
        this.fail(error);
      } else if (replay) {
        this.replayState = "settled";
        this.replayDebt = 0;
      } else {
        this.pendingLiveBytes -= wireBytes;
      }
    };
    try {
      if (this.ws.readyState !== WS_OPEN) {
        throw new Error("Terminal websocket is not open.");
      }
      const replayLimit = screen ? MAX_TERMINAL_SCREEN_BYTES : this.rawReplayByteLimit;
      let limit = replay ? terminalReplaySerializedByteLimit(replayLimit) : TERMINAL_WS_MAX_BUFFERED_BYTES;
      if (replay && Buffer.byteLength(data, "utf8") > replayLimit) {
        throw new Error(`Terminal replay raw output exceeded the ${replayLimit} byte limit.`);
      }
      if (replay && !data && !screen) {
        complete();
        return true;
      }
      const output = screen ? { type: "screen", data, cols: screen.cols, rows: screen.rows } : { type: "data", data };
      const plain = JSON.stringify(output);
      if (this.binding && !Number.isSafeInteger(this.sequence + 1)) throw new Error("Original terminal output sequence is exhausted.");
      const serialized = this.binding ? JSON.stringify({ ...output, ...this.binding, sequence: ++this.sequence }) : plain;
      if (replay) limit += Buffer.byteLength(serialized, "utf8") - Buffer.byteLength(plain, "utf8");
      const payloadBytes = Buffer.byteLength(serialized, "utf8");
      wireBytes = terminalFrameWireBytes(payloadBytes);
      const bufferedBefore = this.ws.bufferedAmount;
      this.replayDebt = Math.min(this.replayDebt, bufferedBefore);
      // Live reservations include frame headers and remain until completion,
      // so a delayed replay callback cannot conceal drained replay/live bytes.
      const pendingBytes = replay ? bufferedBefore : Math.max(this.pendingLiveBytes, bufferedBefore - this.replayDebt);
      if (payloadBytes > limit || pendingBytes + payloadBytes > limit) {
        throw new Error(`Terminal websocket ${replay ? "replay" : "buffered"} output exceeded the ${limit} byte limit.`);
      }
      if (!replay) {
        this.pendingLiveBytes += wireBytes;
      }
      const transmit = () => {
        if (this.isInvalidated()) throw new Error("Original terminal connection closed before output was sent.");
        const beforeSend = this.ws.bufferedAmount;
        this.ws.send(serialized, complete);
        if (replay && pending && this.replayState === "pending") {
          // Credit only bytes observed from this actual replay send, never its
          // configured ceiling. A synchronous completion installs no debt.
          this.replayDebt = Math.min(wireBytes, Math.max(0, this.ws.bufferedAmount - beforeSend));
        }
      };
      if (this.custody) {
        void this.transmitInOrder(() => new Promise<void>((resolve, reject) => {
          finishLocal = error => error == null ? resolve() : reject(error);
          try { transmit(); } catch (error) { pending = false; reject(error); }
        })).catch(error => this.fail(error));
      } else transmit();
      return !this.isInvalidated();
    } catch (error) {
      if (pending) {
        pending = false;
        this.fail(error);
      }
      return false;
    }
  }
}

function sendWebSocketJson(
  ws: WebSocket,
  payload: unknown,
  onError: (error: unknown) => void,
  maxBufferedBytes = Number.POSITIVE_INFINITY,
  label = "Websocket output",
  onComplete?: () => void,
): boolean {
  if (ws.readyState !== WS_OPEN) {
    return false;
  }
  try {
    let pending = true;
    const serialized = JSON.stringify(payload);
    if (ws.bufferedAmount + Buffer.byteLength(serialized, "utf8") > maxBufferedBytes) {
      onError(new Error(`${label} exceeded the ${maxBufferedBytes} byte limit.`));
      return false;
    }
    ws.send(serialized, (error) => {
      if (!pending) return;
      pending = false;
      if (error) {
        onError(error);
        return;
      }
      try {
        onComplete?.();
      } catch (completionError) {
        onError(completionError);
      }
    });
    return true;
  } catch (error) {
    onError(error);
    return false;
  }
}

function closeWebSocketSafely(ws: WebSocket, code?: number, reason?: string): void {
  if (ws.readyState !== WS_CONNECTING && ws.readyState !== WS_OPEN) {
    return;
  }
  try {
    ws.close(code, reason);
  } catch {
    ws.terminate();
  }
}

export function parseTerminalControlMessage(raw: RawData, isBinary: boolean): TerminalControlMessage | undefined {
  if (isBinary || rawDataByteLength(raw) > TERMINAL_WS_CONTROL_MESSAGE_MAX_BYTES) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawDataText(raw)) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    if (parsed.type === "input" && typeof parsed.data === "string") {
      return { type: "input", data: parsed.data };
    }
    if (parsed.type === "resize" && isTerminalDimension(parsed.cols) && isTerminalDimension(parsed.rows)) {
      return { type: "resize", cols: parsed.cols, rows: parsed.rows };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function rawDataText(raw: RawData): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString("utf8");
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  return Buffer.from(raw).toString("utf8");
}

function isTerminalDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TERMINAL_DIMENSION;
}

function rawDataByteLength(raw: RawData): number {
  if (typeof raw === "string") {
    return Buffer.byteLength(raw, "utf8");
  }
  if (Buffer.isBuffer(raw)) {
    return raw.byteLength;
  }
  if (Array.isArray(raw)) {
    return raw.reduce((total, chunk) => total + rawDataByteLength(chunk), 0);
  }
  return raw.byteLength;
}

function parseContentLength(value: string | string[] | undefined): number | undefined {
  const rawValue = Array.isArray(value) ? value[0] : value;
  if (rawValue === undefined) {
    return undefined;
  }
  const contentLength = Number(rawValue);
  return Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : undefined;
}

function requiredUploadContentLength(value: string | string[] | undefined, maxBytes: number): number {
  const contentLength = parseContentLength(value);
  if (contentLength === undefined) {
    throwHttpError(411, "Documentation uploads require a valid Content-Length header.");
  }
  if (contentLength > maxBytes) {
    throw new FileUploadTooLargeError(maxBytes);
  }
  return contentLength;
}

function documentationSpoolRoot(config: AppConfig): string {
  return path.join(config.dataDir, "upload-spool");
}

async function settleDisposers(disposers: Array<() => unknown>): Promise<unknown[]> {
  const executions = disposers.map((dispose) => {
    try {
      return Promise.resolve(dispose());
    } catch (error) {
      return Promise.reject(error);
    }
  });
  const results = await Promise.allSettled(executions);
  return results.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
}

function requiredQueryString(value: unknown, field: string): string {
  const result = optionalQueryString(value);
  if (!result) {
    throwBadRequest(`${field} must be a non-empty string.`);
  }
  return result;
}

function optionalQueryString(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function optionalQueryBoolean(value: unknown, field: string): boolean | undefined {
  const raw = optionalQueryString(value);
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  throwBadRequest(`${field} must be true or false.`);
}

function optionalHeaderString(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.trim() || undefined;
}

export function parseVoiceAudioControlMessage(raw: RawData): VoiceAudioControlMessage | undefined {
  if (rawDataByteLength(raw) > VOICE_WS_CONTROL_MESSAGE_MAX_BYTES) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(rawDataText(raw)) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    return {
      type: typeof parsed.type === "string" ? parsed.type : undefined,
      clientContext: parsed.clientContext
    };
  } catch {
    return undefined;
  }
}

function assertSpeechDetected(text: string): void {
  if (!text.trim()) {
    throw new Error("No speech was detected in the microphone recording. Check that the browser is using the expected microphone, speak clearly, then try again.");
  }
}

function assertAiControlEnabled(config: ConfigService): void {
  if (!config.isAiControlEnabled()) {
    throwForbidden("AI control is disabled in Cloudx settings.");
  }
}

function assertVoiceCommandsEnabled(config: ConfigService): void {
  if (!config.isVoiceCommandsEnabled()) {
    throwForbidden("Voice commands are disabled in Cloudx settings.");
  }
}

function assertMicrophoneEnabled(config: ConfigService): void {
  if (!config.isMicrophoneEnabled()) {
    throwForbidden("Microphone capture is disabled in Cloudx settings.");
  }
}

function throwForbidden(message: string): never {
  throwHttpError(403, message);
}

function throwBadRequest(message: string): never {
  throwHttpError(400, message);
}

function throwNotFound(message: string): never {
  throwHttpError(404, message);
}

function throwHttpError(statusCode: number, message: string): never {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  throw error;
}

function insufficientAudioMessage(audioBytes: number): string {
  return `The browser sent only ${audioBytes} bytes of microphone audio, which is too small to decode. Check the selected microphone and try again.`;
}

function voiceAudioLimitMessage(maxBytes: number): string {
  return `Voice audio websocket exceeded the configured ${maxBytes} byte audio limit.`;
}
