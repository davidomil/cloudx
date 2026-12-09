import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { CreatePluginSessionInput, HookCallContext, HookDefinition, JsonSchemaLike, PluginRuleContribution, PluginSession, PluginSessionSnapshot, PluginSkillContribution, PluginVoiceContext, WorkspacePlugin } from "@cloudx/plugin-api";
import type { ConfigFieldDescriptor, WorkspaceTab } from "@cloudx/shared";

import type { DocumentationClient } from "../documentation/DocumentationClient.js";
import { DEFAULT_DOCUMENTATION_IMAGE_ANALYSIS_MODEL, DOCUMENTATION_AI_MODEL_OPTIONS, DOCUMENTATION_AI_USE_VOICE_MODEL } from "../aiModelOptions.js";
import { DocumentationIngestQueue, type DocumentationIngestJobSnapshot, type DocumentationIngestQueueOperationContext } from "../documentation/DocumentationIngestQueue.js";
import {
  DEFAULT_DOCUMENTATION_ENRICHMENT_SKILL_IDS,
  DOCUMENTATION_AI_ENRICHMENT_ENABLED_KEY,
  DOCUMENTATION_AI_ANSWER_MODEL_KEY,
  DOCUMENTATION_AI_IMAGE_ANALYSIS_MODEL_KEY,
  DOCUMENTATION_AI_TEXT_ANALYSIS_MODEL_KEY,
  DOCUMENTATION_AI_ENRICHMENT_SKILLS_KEY,
  DOCUMENTATION_PLUGIN_ID,
  type DocumentationEnrichmentService
} from "../documentation/DocumentationEnrichmentService.js";
import type { PathPolicy } from "../pathPolicy.js";
import { DOCUMENTATION_HELPER_FILES, DOCUMENTATION_HELPER_SCRIPT_PATH } from "./documentationSkillHelpers.js";

export class DocumentationPlugin implements WorkspacePlugin {
  readonly id = DOCUMENTATION_PLUGIN_ID;
  readonly acronym = "DOC";
  readonly displayName = "Documentation";
  readonly description = "Stores, searches, and invalidates portable local knowledge archives.";
  readonly panelKind = "placeholder" as const;
  readonly creatable = true;
  readonly requiresDirectory = false;
  readonly actions = [];
  readonly configFields: ConfigFieldDescriptor[] = [
    {
      key: DOCUMENTATION_AI_ENRICHMENT_ENABLED_KEY,
      label: "AI enrichment",
      type: "boolean",
      description: "Automatically enrich pending documentation in the background after source extraction completes.",
      defaultValue: true
    },
    {
      key: DOCUMENTATION_AI_IMAGE_ANALYSIS_MODEL_KEY,
      label: "Image analysis model",
      type: "select",
      description: "Model used for visual, image, table, graph, and keyframe enrichment. Defaults to the cheapest Codex image-capable model from current OpenAI docs.",
      defaultValue: DEFAULT_DOCUMENTATION_IMAGE_ANALYSIS_MODEL,
      options: DOCUMENTATION_AI_MODEL_OPTIONS
    },
    {
      key: DOCUMENTATION_AI_TEXT_ANALYSIS_MODEL_KEY,
      label: "Text enrichment model",
      type: "select",
      description: "Model used for non-visual documentation enrichment such as metadata and text-only imports.",
      defaultValue: DOCUMENTATION_AI_USE_VOICE_MODEL,
      options: DOCUMENTATION_AI_MODEL_OPTIONS
    },
    {
      key: DOCUMENTATION_AI_ANSWER_MODEL_KEY,
      label: "Assisted answer model",
      type: "select",
      description: "Model used when the Documentation panel synthesizes source-grounded answers.",
      defaultValue: DOCUMENTATION_AI_USE_VOICE_MODEL,
      options: DOCUMENTATION_AI_MODEL_OPTIONS
    },
    {
      key: DOCUMENTATION_AI_ENRICHMENT_SKILLS_KEY,
      label: "AI enrichment skills",
      type: "string",
      description: "Comma-separated CloudX skill ids that define how imported documentation should be improved.",
      visibility: "internal",
      defaultValue: DEFAULT_DOCUMENTATION_ENRICHMENT_SKILL_IDS.join(",")
    }
  ];
  readonly adoptUserRuleContributionIds = ["documentation-ingest-evidence"];
  readonly adoptUserSkillContributionIds = [
    "documentation-search",
    "documentation-ingest",
    "documentation-invalidate",
    "documentation-archive-control"
  ];
  readonly ruleContributions = defaultDocumentationRules();
  readonly skillContributions = defaultDocumentationSkills();
  readonly hooks: HookDefinition[];
  readonly uiContributions = [
    {
      id: "documentation.panel",
      owner: { kind: "plugin" as const, pluginId: DOCUMENTATION_PLUGIN_ID },
      slot: "plugin.panel" as const,
      renderer: "documentation.panel" as const,
      title: "Documentation Archive",
      targetPluginId: DOCUMENTATION_PLUGIN_ID
    }
  ];

  constructor(
    private readonly client: DocumentationClient,
    private readonly pathPolicy: PathPolicy,
    private readonly ingestQueue: DocumentationIngestQueue,
    private readonly enrichmentProvider: () => DocumentationEnrichmentService | undefined = () => undefined
  ) {
    this.hooks = [
      readHook("documentation.health", "Documentation Health", "Return documentation indexer health.", () => this.client.health()),
      readHook("documentation.summary", "Documentation Summary", "Return catalog counts without scanning archive files.", () => this.client.summary()),
      readHook("documentation.stats", "Documentation Stats", "Return archive counts and portable paths.", () => this.client.stats()),
      readHook("documentation.ingest.queue", "Documentation Ingest Queue", "Return queued, running, and recent documentation ingest jobs.", () => this.ingestQueue.list()),
      writeHook("documentation.ingest.queue.clearFinished", "Clear Documentation Ingest Queue", "Remove completed and failed documentation ingest jobs from the queue view.", () => queueResult(this.ingestQueue.clearFinished()), {}, [], documentationQueueOutputSchema()),
      readHook("documentation.portableManifest", "Documentation Portable Manifest", "Return files that make up the portable archive.", () => this.client.portableManifest()),
      writeHook("documentation.archive.export", "Export Documentation Archive", "Export the complete documentation archive to an allowed local ZIP path without overwriting an existing file.", (input) => this.exportArchive(input), {
        path: { type: "string" },
        cwd: { type: "string" }
      }, ["path"], documentationArchiveExportOutputSchema()),
      destructiveHook("documentation.archive.import.replace", "Replace Documentation Archive", "Replace the documentation archive from an allowed local ZIP package after exact confirmation.", async (input) => {
        const archivePath = this.resolveArchivePath(input);
        return archiveImportResult(await this.client.importArchiveReplacePath({
          path: archivePath,
          confirmation: requireString(input.confirmation, "confirmation")
        }), "replace", archivePath);
      }, {
        path: { type: "string" },
        cwd: { type: "string" },
        confirmation: { type: "string" }
      }, ["path", "confirmation"], documentationArchiveImportOutputSchema()),
      writeHook("documentation.archive.import.merge", "Merge Documentation Archive", "Merge missing documentation records from an allowed local ZIP package into the current archive.", async (input) => {
        const archivePath = this.resolveArchivePath(input);
        return archiveImportResult(await this.client.importArchiveMergePath({
          path: archivePath
        }), "merge", archivePath);
      }, {
        path: { type: "string" },
        cwd: { type: "string" }
      }, ["path"], documentationArchiveImportOutputSchema()),
      readHook("documentation.documents.list", "List Documentation", "List documentation records.", (input) => this.client.listDocuments(input), {
        states: { type: "array", items: { type: "string" } },
        limit: { type: "number" },
        offset: { type: "number" },
        query: { type: "string" },
        collection: { type: "string" },
        sortDirection: { type: "string", enum: ["asc", "desc"] }
      }),
      readHook("documentation.documents.get", "Get Documentation", "Fetch one documentation record with chunks and events.", (input) => this.client.getDocument(input), {
        documentId: { type: "string" },
        chunkOffset: { type: "number" },
        chunkLimit: { type: "number" },
        chunkIds: { type: "array", items: { type: "number" } },
        chunkLocators: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
        chunkOrigins: { type: "array", items: { type: "string", enum: ["source", "ai", "media"] }, minItems: 1, maxItems: 3 },
        chunkContext: { type: "number" },
        chunkTextMaxChars: { type: "number" },
        artifactOrigins: { type: "array", items: { type: "string", enum: ["source", "media"] }, minItems: 1, maxItems: 2 },
        artifactOffset: { type: "number" },
        artifactLimit: { type: "number" },
        includeEnrichments: { type: "boolean" },
        includeEvents: { type: "boolean" }
      }, ["documentId"]),
      externalHook("documentation.documents.reanalyze", "Reanalyze Documentation", "Re-extract an active archived document and run configured AI enrichment without uploading it again.", (input, context) => this.reprocessDocument("reanalyze", input, context), {
        documentId: { type: "string" }
      }, ["documentId"], documentationIngestOutputSchema()),
      externalHook("documentation.documents.reenrich", "Re-enrich Documentation", "Replace AI enrichment using retained source evidence. Explicit resume continues completed batch checkpoints; force starts a fresh run.", (input, context) => this.reprocessDocument("reenrich", input, context), {
        documentId: { type: "string" },
        resume: { type: "boolean" },
        force: { type: "boolean" }
      }, ["documentId"], documentationIngestOutputSchema()),
      externalHook("documentation.documents.reanalyzeCampaign.start", "Start Source Reanalysis Campaign", "Capture exact document revisions and re-extract their retained sources with durable progress. This operation does not run AI enrichment.", (input) => this.client.startReanalysisCampaign(input.documentIds as string[]), { documentIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100000, uniqueItems: true } }, ["documentIds"], documentationCampaignOutputSchema()),
      readHook("documentation.documents.reanalyzeCampaign.get", "Get Source Reanalysis Campaign", "Read campaign counts and a bounded page of document outcomes.", (input) => this.client.getReanalysisCampaign(requireString(input.campaignId, "campaignId"), input), { campaignId: { type: "string" }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 200 } }, ["campaignId"]),
      externalHook("documentation.documents.reanalyzeCampaign.resume", "Resume Source Reanalysis Campaign", "Explicitly resume an interrupted source campaign from its retained per-document progress.", (input) => this.client.resumeReanalysisCampaign(requireString(input.campaignId, "campaignId")), { campaignId: { type: "string" } }, ["campaignId"], documentationCampaignOutputSchema()),
      externalHook("documentation.documents.reanalyzeCampaign.cancel", "Cancel Source Reanalysis Campaign", "Stop a source campaign while retaining completed document outcomes for inspection.", (input) => this.client.cancelReanalysisCampaign(requireString(input.campaignId, "campaignId")), { campaignId: { type: "string" } }, ["campaignId"], documentationCampaignOutputSchema()),
      readHook("documentation.documents.revisions", "List Source Revisions", "List retained document revisions in the same explicit source family.", (input) => this.client.listDocumentRevisions(requireString(input.documentId, "documentId")), { documentId: { type: "string" } }, ["documentId"]),
      externalHook("documentation.documents.checkRevision", "Check Source Revision", "Read the original source and compare its bytes with retained revisions without changing the archive.", (input) => this.client.checkDocumentRevision(requireString(input.documentId, "documentId"), { allowedRoots: this.pathPolicy.configuredRoots() }), { documentId: { type: "string" } }, ["documentId"], documentationRevisionCheckOutputSchema()),
      externalHook("documentation.documents.refresh", "Refresh Source Revision", "Read the original source and retain a new revision when its bytes changed. Prior revisions remain available.", (input) => this.client.refreshDocument(requireString(input.documentId, "documentId"), { allowedRoots: this.pathPolicy.configuredRoots() }), { documentId: { type: "string" } }, ["documentId"], documentationRevisionCheckOutputSchema()),
      externalHook("documentation.documents.assignSource", "Assign Source Family", "Assign a retained document to an explicit source family for revision comparison.", (input) => this.client.assignDocumentSource(requireString(input.documentId, "documentId"), requireString(input.sourceKey, "sourceKey")), { documentId: { type: "string" }, sourceKey: { type: "string" } }, ["documentId", "sourceKey"], documentationRevisionsOutputSchema()),
      externalHook("documentation.documents.purge", "Permanently Purge Documentation", "Irreversibly delete an inactive document and its unreferenced retained bytes. Active documents must be invalidated first. Record a reason for deletion.", (input) => this.client.purgeDocument(requireString(input.documentId, "documentId"), requireString(input.reason, "reason")), { documentId: { type: "string" }, reason: { type: "string" } }, ["documentId", "reason"], documentationPurgeOutputSchema()),
      readHook("documentation.search", "Search Documentation", "Search active local documentation and return source-grounded results.", (input) => this.client.search(input).then(searchResult), {
        query: { type: "string" },
        limit: { type: "number" },
        states: { type: "array", items: { type: "string" } },
        sourceTypes: { type: "array", items: { type: "string" } },
        collection: { type: "string" },
        mode: { type: "string", enum: ["hybrid", "dense", "lexical"] }
      }, ["query"], ["plugin", "ui", "http", "automation", "voice"], documentationSearchOutputSchema()),
      readHook("documentation.answer", "Answer Documentation Question", "Use AI assistance to answer a question from source-grounded documentation search results.", (input) => {
        const service = this.enrichmentProvider();
        if (!service) {
          throw new Error("Documentation AI assistance is not available. Use documentation.search for manual source-text search.");
        }
        return service.answerQuestion(input);
      }, {
        question: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
        states: { type: "array", items: { type: "string" } },
        sourceTypes: { type: "array", items: { type: "string" } },
        collection: { type: "string" },
        mode: { type: "string", enum: ["hybrid", "dense", "lexical"] }
      }, ["question"], ["ui", "http"]),
      writeHook("documentation.ingest.path", "Ingest Documentation Path", "Ingest a local file or directory under configured allowed roots.", async (input, context) => {
        const cwd = optionalString(input.cwd);
        const path = this.pathPolicy.resolve(requireString(input.path, "path"), cwd ? { relativeBaseDir: this.pathPolicy.resolve(cwd) } : undefined);
        const { cwd: _cwd, ...clientInput } = input;
        return this.enqueueIngest("path", titleOrFallback(input.title, path), path, serializedInputBytes(input), "Reading local path and extracting source evidence.", async (job) => {
          job.update({ progress: 35, stage: "Indexer is reading the local path and extracting source evidence." });
          return ingestResult(await this.client.ingestPath({ ...clientInput, path }, { signal: job.signal }), "path", path);
        }, context);
      }, {
        path: { type: "string" },
        cwd: { type: "string" },
        title: { type: "string" },
        sourceType: { type: "string" },
        collection: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        acceptGeneratedCodeDocumentation: { type: "boolean" },
        retainRawCodeArtifacts: { type: "boolean" }
      }, ["path"], documentationIngestOutputSchema()),
      externalHook("documentation.ingest.url", "Ingest Documentation URL", "Download a URL source, ingest a YouTube video with transcript and keyframes, or ingest every video in a YouTube playlist.", async (input, context) => this.enqueueIngest("url", titleOrFallback(input.title, requireString(input.url, "url")), requireString(input.url, "url"), serializedInputBytes(input), "Downloading URL and extracting source evidence.", async (job) => {
        job.update({ progress: 30, stage: urlIngestStage(requireString(input.url, "url")) });
        return ingestResult(await this.client.ingestUrl(input, {
          signal: job.signal,
          onProgress: (event) => job.update({
            progress: typeof event.progress === "number" ? Math.max(30, Math.min(76, event.progress)) : undefined,
            stage: event.stage,
            etaSeconds: event.etaSeconds,
            metrics: event.metrics,
            ...progressChannelPatch(event)
          })
        }), "url", requireString(input.url, "url"));
      }, context), {
        url: { type: "string" },
        title: { type: "string" },
        sourceType: { type: "string" },
        collection: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        transcript: { type: "string" },
        acceptGeneratedCodeDocumentation: { type: "boolean" },
        retainRawCodeArtifacts: { type: "boolean" }
      }, ["url"], documentationIngestOutputSchema()),
      writeHook("documentation.ingest.text", "Ingest Documentation Text", "Ingest direct text, transcript, or copied source material.", async (input, context) => this.enqueueIngest("text", titleOrFallback(input.title, "Text source"), optionalString(input.uri) ?? "direct text", serializedInputBytes(input), "Writing text into the archive.", async (job) => {
        job.update({ progress: 35, stage: "Indexer is writing text into the archive." });
        return ingestResult(await this.client.ingestText(input, { signal: job.signal }), "text", optionalString(input.uri) ?? "direct text");
      }, context), {
        title: { type: "string" },
        text: { type: "string" },
        uri: { type: "string" },
        sourceType: { type: "string" },
        collection: { type: "string" },
        tags: { type: "array", items: { type: "string" } }
      }, ["text"], documentationIngestOutputSchema()),
      writeHook("documentation.invalidate", "Invalidate Documentation", "Mark a document stale, revoked, superseded, quarantined, or deleted.", (input) => this.client.invalidate(input).then(documentMutationResult), {
        documentId: { type: "string" },
        state: { type: "string", enum: ["stale", "revoked", "superseded", "quarantined", "deleted"] },
        reason: { type: "string" }
      }, ["documentId", "state", "reason"], documentationDocumentMutationOutputSchema()),
      writeHook("documentation.remove", "Remove Documentation", "Remove a document from default search by marking it deleted.", (input) => this.client.remove(input).then(documentMutationResult), {
        documentId: { type: "string" }
      }, ["documentId"], documentationDocumentMutationOutputSchema()),
      writeHook("documentation.rebuildIndex", "Rebuild Documentation Index", "Rebuild the Turbovec index from active SQLite chunks.", () => this.client.rebuildIndex().then(rebuildIndexResult), {}, [], documentationRebuildOutputSchema())
    ];
  }

  descriptor() {
    return {
      id: this.id,
      acronym: this.acronym,
      displayName: this.displayName,
      description: this.description,
      panelKind: this.panelKind,
      creatable: this.creatable,
      requiresDirectory: this.requiresDirectory,
      configFields: this.configFields,
      actions: this.actions,
      hooks: this.hooks,
      uiContributions: this.uiContributions
    };
  }

  createSession(input: CreatePluginSessionInput): PluginSession {
    return new DocumentationSession(input.tab);
  }

  private async exportArchive(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const outputPath = this.resolveArchivePath(input);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await assertFileDoesNotExist(outputPath);
    const tempPath = `${outputPath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      const exported = await this.client.streamArchiveExport();
      if (!exported.body) {
        throw new Error("Documentation archive export response did not include a stream.");
      }
      await pipeline(
        Readable.fromWeb(exported.body as Parameters<typeof Readable.fromWeb>[0]),
        createWriteStream(tempPath, { flags: "wx" })
      );
      await fs.rename(tempPath, outputPath);
      const stat = await fs.stat(outputPath);
      return { path: outputPath, bytes: stat.size };
    } catch (error) {
      await fs.rm(tempPath, { force: true });
      throw error;
    }
  }

  private resolveArchivePath(input: Record<string, unknown>): string {
    const cwd = optionalString(input.cwd);
    return this.pathPolicy.resolve(requireString(input.path, "path"), cwd ? { relativeBaseDir: this.pathPolicy.resolve(cwd) } : undefined);
  }

  private reprocessDocument(kind: "reanalyze" | "reenrich", input: Record<string, unknown>, context?: HookCallContext): Promise<Record<string, unknown>> {
    const documentId = requireString(input.documentId, "documentId");
    if (input.resume !== undefined && typeof input.resume !== "boolean" || input.force !== undefined && typeof input.force !== "boolean") throw new Error("resume and force must be booleans.");
    if (input.resume === true && input.force === true) throw new Error("A run cannot be resumed and forced at the same time.");
    const enrichmentOptions = kind === "reenrich" ? { resume: input.resume === true, force: input.force === undefined ? input.resume !== true : input.force === true } : {};
    return this.ingestQueue.enqueue({
      kind,
      label: documentId,
      detail: documentId,
      admissionBytes: serializedInputBytes({ documentId }),
      queuedStage: "Waiting for prior documentation work.",
      runningStage: "Loading the active archived document.",
      completeStage: (result) => reprocessingCompleteStage(kind, result),
      failedStage: kind === "reanalyze" ? "Reanalysis failed." : "AI re-enrichment failed.",
      operation: async (job) => {
        const response = await this.client.getDocument({
          documentId,
          chunkLimit: 0,
          artifactLimit: 0,
          includeEnrichments: false,
          includeEvents: false
        }, { signal: job.signal });
        job.signal.throwIfAborted();
        const document = response.document;
        if (!isRecord(document) || document.state !== "active") {
          throw new Error("Only active archived documents can be reanalyzed or re-enriched.");
        }
        job.update({ label: titleOrFallback(document.title, documentId) });
        const extracted = kind === "reanalyze"
          ? await this.reanalyzeDocument(documentId, job)
          : { documents: [{ documentId, title: document.title, uri: document.uri }] };
        job.signal.throwIfAborted();
        const enriched = await this.enrichExistingDocument(extracted, kind, job, enrichmentOptions);
        job.signal.throwIfAborted();
        return ingestResult(enriched, kind, documentId);
      }
    }, context?.reportProgress ? (snapshot) => context.reportProgress?.(hookProgress(snapshot)) : undefined);
  }

  private reanalyzeDocument(documentId: string, job: DocumentationIngestQueueOperationContext): Promise<Record<string, unknown>> {
    job.update({ progress: 30, stage: "Re-extracting source evidence from the archived snapshot." });
    return this.client.reanalyzeDocument({ documentId }, { signal: job.signal });
  }

  private async enrichExistingDocument(response: Record<string, unknown>, kind: "reanalyze" | "reenrich", job: DocumentationIngestQueueOperationContext, options: { resume?: boolean; force?: boolean }): Promise<Record<string, unknown>> {
    const service = this.enrichmentProvider();
    if (!service || !service.isEnabled()) {
      const unavailableReason = service ? "Documentation AI enrichment is disabled." : "Documentation AI enrichment is not available.";
      if (kind === "reenrich") {
        throw new Error(unavailableReason);
      }
      return skippedEnrichment(response, unavailableReason);
    }
    job.update({ progress: 78, stage: "Running AI enrichment from extracted source evidence." });
    const enriched = await service.enrichIngestResponse(response, {}, { signal: job.signal, ...options });
    const result = isRecord(enriched.enrichment) ? enriched : skippedEnrichment(enriched, "Documentation AI enrichment was disabled before it started.");
    const failed = enrichmentResults(result).find((entry) => entry.status === "failed");
    if (kind === "reenrich" && failed) {
      throw new Error(stringValue(failed.error) ?? "Documentation AI re-enrichment failed.");
    }
    return result;
  }

  private enqueueIngest(
    kind: "path" | "url" | "text",
    label: string,
    detail: string,
    admissionBytes: number,
    runningStage: string,
    operation: (context: DocumentationIngestQueueOperationContext) => Promise<Record<string, unknown>>,
    hookContext?: HookCallContext
  ): Promise<Record<string, unknown>> {
    return this.ingestQueue.enqueue({
      kind,
      label,
      admissionBytes,
      detail,
      runningStage,
      operation
    }, hookContext?.reportProgress ? (snapshot) => hookContext.reportProgress?.(hookProgress(snapshot)) : undefined);
  }
}

class DocumentationSession implements PluginSession {
  constructor(public readonly tab: WorkspaceTab) {}

  hasExited(): boolean {
    return true;
  }

  snapshot(): PluginSessionSnapshot {
    return {
      tabId: this.tab.id,
      pluginId: this.tab.pluginId,
      title: this.tab.title,
      cwd: this.tab.cwd,
      status: this.tab.status
    };
  }

  voiceContext(): PluginVoiceContext {
    return {
      kind: "documentation",
      cwd: this.tab.cwd,
      status: this.tab.status,
      summary: "Documentation archive manager. Use documentation.search for read-only knowledge retrieval."
    };
  }

  handleAction(): Record<string, unknown> {
    throw new Error("Documentation actions are exposed as hooks.");
  }
}

function documentationQueueOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      jobs: { type: "array", items: { type: "object", additionalProperties: true }, description: "Documentation ingest queue jobs after this operation." },
      jobCount: { type: "number", description: "Number of documentation ingest queue jobs returned." }
    },
    required: ["jobs", "jobCount"],
    additionalProperties: true
  };
}

function documentationArchiveExportOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      path: { type: "string", description: "Allowed local ZIP path written by the archive export." },
      bytes: { type: "number", description: "Size of the exported ZIP file in bytes." }
    },
    required: ["path", "bytes"],
    additionalProperties: true
  };
}

function documentationArchiveImportOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      mode: { type: "string", description: "Archive import mode, either merge or replace." },
      status: { type: "string", description: "Archive import status reported by the indexer." },
      path: { type: "string", description: "Allowed local ZIP path used for the archive import." },
      importedDocuments: { type: "number", description: "Number of documents imported by a merge import." },
      skippedDocuments: { type: "number", description: "Number of duplicate documents skipped by a merge import." },
      conflictedDocuments: { type: "number", description: "Number of document conflicts reported by a merge import." },
      importedChunks: { type: "number", description: "Number of chunks imported by a merge import." }
    },
    required: ["mode", "path"],
    additionalProperties: true
  };
}

function documentationSearchOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      results: { type: "array", items: { type: "object", additionalProperties: true }, description: "Documentation search results returned by the local archive." },
      resultCount: { type: "number", description: "Number of documentation search results returned." },
      firstDocumentId: { type: "string", description: "Document ID from the first search result." },
      firstTitle: { type: "string", description: "Title from the first search result." },
      firstLocator: { type: "string", description: "Source locator from the first search result." },
      firstUri: { type: "string", description: "Source URI from the first search result." }
    },
    required: ["results", "resultCount"],
    additionalProperties: true
  };
}

function documentationIngestOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      documents: { type: "array", items: { type: "object", additionalProperties: true }, description: "Documentation records created or updated by the ingest." },
      documentCount: { type: "number", description: "Number of documentation records returned by the ingest." },
      firstDocumentId: { type: "string", description: "Document ID from the first ingested record." },
      firstTitle: { type: "string", description: "Title from the first ingested record." },
      firstUri: { type: "string", description: "Source URI from the first ingested record." },
      kind: { type: "string", description: "Documentation operation: path, url, text, reanalyze, or reenrich." },
      source: { type: "string", description: "Path, URL, URI, or archived document ID used as the source." }
    },
    required: ["documents", "documentCount", "kind", "source"],
    additionalProperties: true
  };
}

function documentationDocumentMutationOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Documentation record ID changed by this operation." },
      state: { type: "string", description: "Documentation record state after this operation." },
      title: { type: "string", description: "Documentation record title after this operation." },
      uri: { type: "string", description: "Documentation record source URI after this operation." }
    },
    additionalProperties: true
  };
}

function documentationRevisionsOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      sourceKey: { type: "string", description: "Source family assigned to the document." },
      revisions: { type: "array", items: { type: "object", additionalProperties: true }, description: "Retained document revisions in this source family." },
      pendingCleanup: { type: "array", items: { type: "object", properties: { documentId: { type: "string" }, purgeId: { type: "integer" }, error: { type: ["string", "null"] } }, required: ["documentId", "purgeId", "error"] }, description: "Purge operations whose retained byte cleanup needs an explicit retry." }
    },
    required: ["sourceKey", "revisions", "pendingCleanup"],
    additionalProperties: false
  };
}

function documentationRevisionCheckOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      sourceKey: { type: "string", description: "Source family whose original was checked." },
      status: { type: "string", enum: ["unchanged", "known-revision", "new-revision", "refreshed"], description: "Comparison result, or refreshed after retaining new source bytes." },
      documentId: { type: ["string", "null"], description: "Retained revision matching the checked source, or null when it has not been imported." },
      contentSha256: { type: "string", description: "SHA-256 of the checked source bytes or retained video evidence." },
      checkedAt: { type: "string", description: "Time at which the source comparison was recorded." },
      comparison: { type: "string", description: "Evidence comparison policy, when checking retained video evidence." }
    },
    required: ["sourceKey", "status", "documentId", "contentSha256", "checkedAt"],
    additionalProperties: false
  };
}

function documentationPurgeOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Inactive document selected for permanent deletion." },
      sourceKey: { type: "string", description: "Source family recorded in the purge audit." },
      purged: { type: "boolean", description: "Whether the document was deleted and unreferenced byte cleanup completed." },
      cleanupPending: { type: "boolean", description: "Whether retained byte cleanup failed and requires an explicit retry." },
      retainedDocument: { type: "boolean", description: "Whether a document with this ID still remains in the catalog." },
      error: { type: "string", description: "Retained byte cleanup failure, when cleanup is pending." }
    },
    required: ["documentId", "sourceKey", "purged", "cleanupPending", "retainedDocument"],
    additionalProperties: false
  };
}

function documentationCampaignOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      campaign: {
        type: "object",
        properties: {
          campaign_id: { type: "string", description: "Durable campaign ID used to inspect, cancel, or resume source reanalysis." },
          status: { type: "string", enum: ["queued", "running", "interrupted", "failed", "cancelled", "complete"], description: "Current source reanalysis campaign status." },
          created_at: { type: "string" }, updated_at: { type: "string" }
        },
        required: ["campaign_id", "status", "created_at", "updated_at"], additionalProperties: false
      },
      counts: { type: "object", additionalProperties: { type: "integer" }, description: "Document outcome counts grouped by status." },
      items: { type: "array", items: { type: "object", additionalProperties: true }, description: "Captured document revisions and their reanalysis outcomes in this result window." },
      window: {
        type: "object",
        properties: { offset: { type: "integer" }, limit: { type: "integer" }, total: { type: "integer" }, hasMore: { type: "boolean" } },
        required: ["offset", "limit", "total", "hasMore"], additionalProperties: false
      }
    },
    required: ["campaign", "counts", "items", "window"],
    additionalProperties: false
  };
}

function documentationRebuildOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      rebuilt: { type: "boolean", description: "True when the documentation index rebuild completed." },
      activeChunkCount: { type: "number", description: "Number of active chunks written into the rebuilt index." },
      rebuiltAt: { type: "string", description: "Timestamp reported by the rebuilt index manifest." }
    },
    required: ["rebuilt"],
    additionalProperties: true
  };
}

function searchResult(response: Record<string, unknown>): Record<string, unknown> {
  const results = recordsArray(response.results);
  const first = results[0];
  return compactRecord({
    ...response,
    results,
    resultCount: results.length,
    firstDocumentId: stringValue(first?.documentId),
    firstTitle: stringValue(first?.title),
    firstLocator: stringValue(first?.locator),
    firstUri: stringValue(first?.uri)
  });
}

function queueResult(response: Record<string, unknown>): Record<string, unknown> {
  const jobs = recordsArray(response.jobs);
  return {
    ...response,
    jobs,
    jobCount: jobs.length
  };
}

function ingestResult(response: Record<string, unknown>, kind: "path" | "url" | "text" | "reanalyze" | "reenrich", source: string): Record<string, unknown> {
  const documents = documentsFromResponse(response);
  const first = documents[0];
  return compactRecord({
    ...response,
    documents,
    documentCount: documents.length,
    firstDocumentId: stringValue(first?.documentId),
    firstTitle: stringValue(first?.title),
    firstUri: stringValue(first?.uri),
    kind,
    source
  });
}

function enrichmentResults(response: Record<string, unknown>): Record<string, unknown>[] {
  return isRecord(response.enrichment) ? recordsArray(response.enrichment.results) : [];
}

function skippedEnrichment(response: Record<string, unknown>, reason: string): Record<string, unknown> {
  return {
    ...response,
    enrichment: {
      enabled: false,
      results: documentsFromResponse(response).map((document) => ({ documentId: document.documentId, status: "skipped", reason }))
    }
  };
}

function reprocessingCompleteStage(kind: "reanalyze" | "reenrich", response: Record<string, unknown>): string {
  const results = enrichmentResults(response);
  const prefix = kind === "reanalyze" ? "Reanalysis complete; " : "";
  if (results.some((result) => result.status === "failed")) {
    return `${prefix}AI enrichment failed.`;
  }
  const skipped = results.find((result) => result.status === "skipped");
  return skipped
    ? `${prefix}AI enrichment skipped: ${stringValue(skipped.reason) ?? "No new enrichment spans."}`
    : `${prefix}AI enrichment complete.`;
}

function archiveImportResult(response: Record<string, unknown>, fallbackMode: "merge" | "replace", archivePath: string): Record<string, unknown> {
  const imported = isRecord(response.import) ? response.import : response;
  return compactRecord({
    ...response,
    mode: stringValue(imported.mode) ?? fallbackMode,
    status: stringValue(imported.status),
    path: archivePath,
    importedDocuments: numberValue(imported.importedDocuments),
    skippedDocuments: numberValue(imported.skippedDocuments),
    conflictedDocuments: numberValue(imported.conflictedDocuments),
    importedChunks: numberValue(imported.importedChunks)
  });
}

function documentMutationResult(response: Record<string, unknown>): Record<string, unknown> {
  const document = isRecord(response.document) ? response.document : undefined;
  return compactRecord({
    ...response,
    documentId: stringValue(document?.documentId) ?? stringValue(document?.document_id),
    state: stringValue(document?.state),
    title: stringValue(document?.title),
    uri: stringValue(document?.uri)
  });
}

function rebuildIndexResult(response: Record<string, unknown>): Record<string, unknown> {
  const manifest = isRecord(response.manifest) ? response.manifest : response;
  return compactRecord({
    ...response,
    rebuilt: true,
    activeChunkCount: numberValue(manifest.activeChunkCount),
    rebuiltAt: stringValue(manifest.rebuiltAt)
  });
}

function documentsFromResponse(response: Record<string, unknown>): Record<string, unknown>[] {
  const documents = recordsArray(response.documents);
  if (documents.length > 0) {
    return documents;
  }
  return isRecord(response.document) ? [response.document] : [];
}

function recordsArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function compactRecord(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readHook(
  id: string,
  title: string,
  description: string,
  execute: HookDefinition["execute"],
  properties: Record<string, JsonSchemaLike> = {},
  required: string[] = [],
  exposures: HookDefinition["exposures"] = ["plugin", "ui", "http"],
  outputSchema: Record<string, unknown> = { type: "object", additionalProperties: true }
): HookDefinition {
  return hook(id, title, description, execute, properties, required, exposures, "read", outputSchema);
}

function writeHook(
  id: string,
  title: string,
  description: string,
  execute: HookDefinition["execute"],
  properties: Record<string, JsonSchemaLike> = {},
  required: string[] = [],
  outputSchema: Record<string, unknown> = { type: "object", additionalProperties: true }
): HookDefinition {
  return hook(id, title, description, execute, properties, required, ["ui", "http", "automation"], "write", outputSchema);
}

function destructiveHook(
  id: string,
  title: string,
  description: string,
  execute: HookDefinition["execute"],
  properties: Record<string, JsonSchemaLike> = {},
  required: string[] = [],
  outputSchema: Record<string, unknown> = { type: "object", additionalProperties: true }
): HookDefinition {
  return hook(id, title, description, execute, properties, required, ["ui", "http", "automation"], "destructive", outputSchema);
}

function externalHook(
  id: string,
  title: string,
  description: string,
  execute: HookDefinition["execute"],
  properties: Record<string, JsonSchemaLike>,
  required: string[],
  outputSchema: Record<string, unknown> = { type: "object", additionalProperties: true }
): HookDefinition {
  return hook(id, title, description, execute, properties, required, ["ui", "http", "automation"], "external", outputSchema);
}

function hook(
  id: string,
  title: string,
  description: string,
  execute: HookDefinition["execute"],
  properties: Record<string, JsonSchemaLike>,
  required: string[],
  exposures: HookDefinition["exposures"],
  automationSafety: HookDefinition["automationSafety"],
  outputSchema: Record<string, unknown>
): HookDefinition {
  return {
    id,
    owner: { kind: "plugin", pluginId: DOCUMENTATION_PLUGIN_ID },
    title,
    description,
    exposures,
    automationSafety,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    outputSchema,
    execute
  };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function titleOrFallback(value: unknown, fallback: string): string {
  return optionalString(value) ?? fallback;
}

function serializedInputBytes(input: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(input), "utf8");
}

async function assertFileDoesNotExist(filePath: string): Promise<void> {
  const stat = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (stat) {
    throw new Error(`File already exists: ${filePath}`);
  }
}

function urlIngestStage(url: string): string {
  return /(?:youtube\.com|youtu\.be)/iu.test(url)
    ? "Fetching media metadata, transcript, keyframes, and enrichment evidence."
    : "Downloading URL and extracting source evidence.";
}

function hookProgress(snapshot: DocumentationIngestJobSnapshot) {
  return {
    message: `${snapshot.label}: ${snapshot.stage}`,
    progress: snapshot.progress,
    stage: snapshot.stage,
    status: snapshot.status,
    jobId: snapshot.id,
    detail: snapshot.detail,
    position: snapshot.position,
    etaSeconds: snapshot.etaSeconds,
    metrics: snapshot.metrics,
    progressChannels: snapshot.progressChannels
  };
}

function progressChannelPatch(event: { stage?: string; channel?: string; channelLabel?: string; channelProgress?: number }) {
  const explicitId = optionalString(event.channel);
  const explicitLabel = optionalString(event.channelLabel);
  const parsed = progressChannelFromStage(event.stage);
  if (explicitId) {
    const normalizedExplicitId = progressChannelId(explicitId);
    return {
      channelId: explicitId,
      channelLabel: explicitLabel ?? parsed?.label ?? explicitId,
      channelStage: parsed && parsed.id === normalizedExplicitId ? parsed.stage : event.stage,
      channelProgress: event.channelProgress
    };
  }
  return parsed ? { channelId: parsed.id, channelLabel: parsed.label, channelStage: parsed.stage, channelProgress: event.channelProgress } : {};
}

function progressChannelFromStage(stage: string | undefined): { id: string; label: string; stage: string } | undefined {
  const match = /^([^:]{2,32}):\s*(.+)$/u.exec(stage ?? "");
  if (!match) {
    return undefined;
  }
  const label = match[1]!.trim();
  const id = progressChannelId(label);
  return id ? { id, label, stage: match[2]!.trim() } : undefined;
}

function progressChannelId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

function defaultDocumentationSkills(): PluginSkillContribution[] {
  return [
    {
      id: "documentation-search",
      name: "Documentation Search",
      description: "Mandatory local-first lookup for factual, research, recipe, troubleshooting, and source-grounded answer tasks; enrich the archive from reliable online sources when local evidence is missing.",
      instructions: skillInstructions("Search", [
        "Read `CLOUDX_DOCUMENTATION_URL`. If it is missing, stop and explain that the documentation indexer URL is not available.",
        `Use the bundled helper to keep commands short: \`DOC="$CLOUDX_RULES_SKILLS_DIR/system-skills/documentation-search/${DOCUMENTATION_HELPER_SCRIPT_PATH}"\`; then run \`node "$DOC" search "query"\`, \`node "$DOC" open DOCUMENT_ID\`, or \`node "$DOC" ingest-url URL\`.`,
        "Before answering any factual, research, recipe, recommendation, troubleshooting, summary, or source-grounded question, run local archive search first even when the question looks general or answerable from memory.",
        "Use the user's exact topic as the first helper search query, then broaden or narrow only after seeing local results.",
        "When Codex is answering the user, use this direct search path instead of `documentation.answer`; Codex should inspect sources itself rather than chaining through another AI answer pass.",
        "Open the strongest matching documents with the helper and read relevant chunks, transcripts, tables, schematic descriptions, and artifact metadata before answering.",
        "Use only results whose `state` is `active` unless the user explicitly asks for stale, revoked, deleted, or audit history.",
        "If active local results are absent, weak, stale, or do not cover the user's question, use built-in web search before answering. Prefer official product/project documentation, vendor datasheets, standards/specs, peer-reviewed or government/institutional sources for high-stakes domains, and reputable news sources for current events. Avoid forum or blog claims unless they are explicitly requested or corroborated by stronger sources.",
        "When adding evidence, ingest the original file, PDF, spreadsheet, image, URL, YouTube video, or playlist through the ingest skill so the full extractor can capture text, tables, workbook sheets, figures, screenshots, transcripts, and keyframes; use `/ingest/text` only when no original source is available. Preserve title, URI, source type, and collection metadata.",
        "For vendor source-code files or code-heavy directories, do not index raw source directly. Use path, upload, or URL ingest with `acceptGeneratedCodeDocumentation: true` only after reviewing that generated documentation is acceptable; Original source bytes are retained in an immutable rebuild bundle; use `retainRawCodeArtifacts: true` only to expose individual raw files as artifacts.",
        "For long-running imports, follow the documentation-ingest skill to wait on the same command or read the original source directly while processing continues. After ingestion completes, rerun local archive search and answer from the local documentation records. If no reliable source can be ingested, say so and answer only with the evidence that was actually inspected.",
        "When writing, carry forward each result's title, source type, locator, URI, and content SHA."
      ]),
      files: DOCUMENTATION_HELPER_FILES
    },
    {
      id: "documentation-ingest",
      name: "Documentation Ingest",
      description: "Add uploaded files, local files, directories, websites, YouTube videos/playlists, copied text, or transcripts to the documentation archive.",
      instructions: skillInstructions("Ingest", [
        "Read `CLOUDX_SERVER_URL` and `CLOUDX_DOCUMENTATION_URL`. If both are missing, stop and explain that no documentation ingest endpoint is available.",
        `Use the bundled helper to keep commands short: \`DOC="$CLOUDX_RULES_SKILLS_DIR/system-skills/documentation-ingest/${DOCUMENTATION_HELPER_SCRIPT_PATH}"\`; then run \`node "$DOC" ingest-url URL\`, \`node "$DOC" ingest-path PATH\`, \`node "$DOC" ingest-text "text"\`, \`node "$DOC" search "query"\`, or \`node "$DOC" open DOCUMENT_ID\`.`,
        "Use `ingest-path` for local files or directories visible to the server, `ingest-url` for websites, URLs, YouTube videos, and YouTube playlists, and `ingest-text` only for copied text that has no retrievable original source.",
        "Source extraction can take several minutes or longer. The helper uses the CloudX streaming hook when `CLOUDX_SERVER_URL` is set and waits for extraction before returning a final result. Starting an import, receiving progress, or seeing an empty search result does not establish that ingestion has finished.",
        "Keep the ingest command running. If the execution tool yields a running session or cell ID, retain that ID and use the tool's wait/resume mechanism on the same execution, with waits of at most 60 seconds, until it returns a final result or error. Quiet intervals do not prove failure; do not cancel, restart, or submit the source again merely because processing is slow. When using `CLOUDX_DOCUMENTATION_URL` directly, also wait for the ingest response to finish before relying on archive availability.",
        "If the task needs source content while ingestion is still running, read the original local file directly with suitable file, PDF, spreadsheet, or image tools and continue the task while the existing import processes it. For a URL source, inspect the original URL if accessible. State that the evidence came from the original source and that archive ingestion is still pending; do not claim it is indexed or enriched. Keep the running session ID so its outcome can be checked. If the original source cannot be read, continue waiting on the same import.",
        "After a successful final response, inspect the returned document IDs and warnings for extraction failures or skipped work. Run `node \"$DOC\" search \"query\"` again and `node \"$DOC\" open DOCUMENT_ID` for the relevant returned IDs before claiming the content is available in the archive. Report errors or missing content explicitly; an empty search during processing is not evidence that the source lacks the requested information.",
        "When ingesting a relative local path, run the helper from the intended workspace with `CLOUDX_SERVER_URL` set. If only `CLOUDX_DOCUMENTATION_URL` is available, pass an absolute path.",
        "Always ingest PDFs, spreadsheets, images, documents, YouTube videos, and YouTube playlists as original sources, not pasted excerpts or transcripts, so the extractor can preserve pages, tables, workbook sheets, figures, screenshots, visual keyframes, timestamps, and source artifacts.",
        "For vendor source-code files or directories, do not use `ingest-text` and do not request raw-code indexing. Use path, upload, or URL ingest with `acceptGeneratedCodeDocumentation: true` after reviewing the generated Markdown path is acceptable; Original source bytes are retained in an immutable rebuild bundle; set `retainRawCodeArtifacts: true` only to expose individual raw files as artifacts.",
        "Set `sourceType` to one of `datasheet`, `book`, `website`, `readme`, `media`, `image`, `spreadsheet`, or `text` when the user gives enough context. The indexer assigns `repo_code` to generated code documentation.",
        "Leave `title` and `collection` blank when the indexer should autodetect them from the file, folder, URL, playlist, upload, or first text line.",
        "When ingesting sources found online, prefer durable primary URLs and include the original source URL. Do not ingest search-result pages, low-trust mirrors, or unsupported summaries when a better source is available.",
        "Imports return once source extraction completes. CloudX enriches pending active documents in the background when AI enrichment is enabled; continue searching the extracted evidence without waiting for AI analysis.",
        "When AI enrichment is disabled, ingestion must still finish before you rely on the archive. Only source text and extracted artifact metadata are available without AI enrichment. After completion, do manual follow-up by searching, opening full documents, reading transcript chunks, table artifacts, or schematic descriptions, and writing source-grounded notes yourself.",
        "Do not ingest outdated or untrusted material silently. Preserve precise source URI metadata whenever the user provides it."
      ]),
      files: DOCUMENTATION_HELPER_FILES
    },
    {
      id: "documentation-invalidate",
      name: "Documentation Invalidate",
      description: "Invalidate outdated or wrong documentation in the local archive.",
      instructions: skillInstructions("Invalidate", [
        "Read `CLOUDX_DOCUMENTATION_URL`. If it is missing, stop and explain that the documentation indexer URL is not available.",
        `Use the bundled helper to keep commands short: \`DOC="$CLOUDX_RULES_SKILLS_DIR/system-skills/documentation-invalidate/${DOCUMENTATION_HELPER_SCRIPT_PATH}"\`; then run \`node "$DOC" search "query"\`, \`node "$DOC" open DOCUMENT_ID\`, or \`node "$DOC" invalidate DOCUMENT_ID stale --reason "reason"\`.`,
        "Find and open the target document before invalidating it.",
        "Invalidate with a concrete reason.",
        "Use `stale` for outdated sources, `revoked` for wrong sources, `superseded` for replaced revisions, `quarantined` for trust or extraction concerns, and `deleted` for removal."
      ]),
      files: DOCUMENTATION_HELPER_FILES
    },
    {
      id: "documentation-enrich-metadata",
      name: "Documentation Enrich Metadata",
      description: "Derive source-grounded metadata and searchable import-improvement notes for newly ingested documentation.",
      instructions: skillInstructions("Enrich Metadata", [
        "Read the provided document title, URI, source type, collection, chunks, and artifact manifest before producing output.",
        "Identify source-grounded title, collection, tags, product names, versions, dates, authors, and section names that the importer may not have captured.",
        "Write concise derived spans using locators that start with `ai:metadata`; include only facts visible in the evidence.",
        "When metadata is ambiguous or absent, put the uncertainty in `warnings` instead of inventing a value."
      ])
    },
    {
      id: "documentation-enrich-visuals",
      name: "Documentation Enrich Visuals",
      description: "Improve imports by describing extracted tables, graphs, diagrams, screenshots, flowcharts, and schematic description artifacts.",
      instructions: skillInstructions("Enrich Visuals", [
        "Use extracted table files, figure indexes, image metadata, schematic description artifacts, keyframe paths, and surrounding chunks as the visual evidence.",
        "Describe tables, graphs, flowcharts, block diagrams, screenshots, schematic description artifacts, and visible labels in short searchable spans with locators that start with `ai:visual`.",
        "When a schematic artifact is present, write grounded `ai:schematic:<id>` spans only from its saved image path, deterministic description, and nearby source chunks; do not invent component detections, connectivity maps, OCR assignments, SPICE, or netlists.",
        "For video keyframes, use the timestamped `media keyframe ...` chunk, keyframe artifact path, and nearby transcript context to write one concise visual span per meaningful frame.",
        "Keep each video-frame span grounded to that frame's timestamp and visible image evidence; do not collapse all frames into one generic video summary.",
        "Call out where the current extraction looks incomplete, such as cropped figures, missing axis labels, unreadable callouts, or tables that need manual review.",
        "Do not infer visual details unless they are present in artifact previews, filenames, nearby text, or keyframe evidence."
      ])
    },
    {
      id: "documentation-enrich-media",
      name: "Documentation Enrich Media",
      description: "Improve media imports using transcripts and selected visual keyframes when they are available.",
      instructions: skillInstructions("Enrich Media", [
        "Use transcript text, ASR transcript evidence, and timestamped selected slide or keyframe offsets to identify meaningful sections in videos or audio.",
        "Write derived spans with locators that start with `ai:media`; include section titles, timestamps or offsets when evidence supports them, and searchable details that the transcript alone may miss.",
        "When a YouTube playlist import contains separate documents, enrich each document independently using only that document's evidence.",
        "Report missing audio, missing keyframes, low-confidence transcript language, or insufficient visual evidence in `warnings`."
      ])
    },
    {
      id: "documentation-archive-control",
      name: "Documentation Archive Control",
      description: "Inspect, export, import, and rebuild the portable documentation archive.",
      instructions: skillInstructions("Archive Control", [
        "Read `CLOUDX_DOCUMENTATION_URL`. If it is missing, stop and explain that the documentation indexer URL is not available.",
        `Use the bundled helper to keep commands short: \`DOC="$CLOUDX_RULES_SKILLS_DIR/system-skills/documentation-archive-control/${DOCUMENTATION_HELPER_SCRIPT_PATH}"\`; then run \`node "$DOC" health\`, \`node "$DOC" stats\`, \`node "$DOC" manifest\`, \`node "$DOC" list\`, \`node "$DOC" rebuild\`, \`node "$DOC" export --output archive.zip\`, \`node "$DOC" import-merge archive.zip\`, or \`node "$DOC" import-replace archive.zip --confirm REPLACE_DOCUMENTATION_ARCHIVE\`.`,
        "Use health, stats, and manifest output, including archiveSize totals and archiveLocality, to inspect archive state before advising backup, restore, or archive-root migration work.",
        "Use `export` for a validated ZIP package containing the complete archive root, an SQLite online backup snapshot of `catalog.sqlite`, and a manifest with file hashes.",
        "Use `import-merge` to import missing stable documents while skipping identical document IDs, reporting document or URI conflicts, preserving invalidation events, and rebuilding the dense index.",
        "Use `import-replace` only when destructive replacement is intended; it requires the exact `REPLACE_DOCUMENTATION_ARCHIVE` token, moves the current archive root aside, installs the validated package, and rebuilds the dense index.",
        "Manual archive-root copies are still acceptable for low-level maintenance only after stopping writes."
      ]),
      files: DOCUMENTATION_HELPER_FILES
    }
  ];
}

function defaultDocumentationRules(): PluginRuleContribution[] {
  return [
    {
      id: "documentation-ingest-evidence",
      description: "Capture task evidence in the local documentation archive before relying on it.",
      text: "Before answering source-grounded questions, search active records in the local CloudX documentation archive first. When adding evidence from a file, PDF, spreadsheet, image, URL, YouTube video, or playlist, ingest the original source through the documentation ingest hooks so the full extractor runs; use text ingest only when no original source is available. For long-running imports, follow the documentation-ingest skill to wait or read the original source while processing continues; after completion, rerun search and answer from the archive."
    }
  ];
}

function skillInstructions(title: string, steps: string[]): string {
  return [
    `# Documentation ${title}`,
    "",
    `Use the CloudX documentation archive for ${title.toLowerCase()} tasks.`,
    "",
    "## Procedure",
    "",
    ...steps.map((step, index) => `${index + 1}. ${step}`)
  ].join("\n");
}
