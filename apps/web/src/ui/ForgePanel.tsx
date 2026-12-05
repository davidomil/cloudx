import { ForgeCiAdmissionPanel } from "./ForgeCiAdmissionPanel.js";
import { ForgeBatchRecoveryPanel } from "./ForgeBatchRecoveryPanel.js";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, GitPullRequest, MessageSquare, Pause, Play, RefreshCw, Settings, Square, Monitor, Terminal, Trash2 } from "lucide-react";
import { forgeWorkerIssueNumbers, MAX_FORGE_BATCH_ISSUES, MAX_FORGE_CI_REPAIR_ATTEMPTS, MAX_FORGE_MODEL_CAPACITY_RETRIES, forgeWorkerContinuationBlocker, forgeWorkerContinuationCancellationBlocker, hasUnconfirmedPublication, isSettledCiAdmissionRecovery, MAX_FORGE_CONTINUATION_MESSAGE_LENGTH, MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH } from "@cloudx/shared";
import type { AgentUsageSummary, DirectoryOwnershipAvailability, DirectoryOwnershipPreview, ForgeChangeRequest, ForgeComment, ForgeDashboard, ForgeIssue, ForgeIssueDetail, ForgeListScope, ForgePage, ForgePlacement, ForgeRepository, ForgeReviewComment, ForgeReviewDraft, ForgeWorker, ForgeWorkerHistory, WorkspaceTab } from "@cloudx/shared";

import { AgentSwitchMenu, useAgentSwitchMenu } from "./AgentSwitchMenu.js";
import { openNativeWorkDetails } from "./nativeWorkDetails.js";
import { ProviderIncidentDetails, ProviderAccessGuidance, needsProviderAccessReview } from "./ProviderIncidentDetails.js";
import { useCooperationBoards } from "./cooperation/cooperationBoards.js";
import { ControlButton } from "./Control.js";
import { DirectoryOwnershipRecovery } from "./DirectoryOwnershipRecovery.js";
import { ForgeWorkerTabs, forgeWorkerStatusLabel } from "./ForgeWorkerTabs.js";
import { ForgeWorkerTerminalOverlay } from "./ForgeWorkerTerminalOverlay.js";
import { ForgeResourcesPanel } from "./ForgeResourcesPanel.js";
import { HumanRequests } from "./HumanRequests.js";
import { requestNeedsAttention, useHumanRequests } from "./useHumanRequests.js";
import type { UiContributionRenderContext } from "./uiContributions.js";
import { formatUsd, useAgentUsage, usageLine } from "./AgentUsage.js";

type CallHook = NonNullable<UiContributionRenderContext["callHook"]>;
type Request = <T>(hook: string, input?: Record<string, unknown>) => Promise<T>;
type RunAction = (work: () => Promise<unknown>, interrupt?: boolean, workerId?: string) => Promise<boolean>;
type View = "issues" | "changes" | "workers" | "requests" | "evidence";
type ReviewEdit = Pick<ForgeReviewDraft, "body" | "event" | "comments">;
const queuePhaseLabels = { queued: "Queued", updating: "Updating branch", resolving: "Resolving conflicts", reviewing: "Reviewing changes", waiting_ci: "Waiting for CI", merging: "Merging", blocked: "Blocked" };
const WorkerActions = createContext<{ globalBusy: boolean; pending: Set<string> }>({ globalBusy: false, pending: new Set() });
const USAGE_REFRESH_MS = 15_000;
// Usage per worker id, read for the workers on screen while the panel is active.
const WorkerUsage = createContext<Record<string, AgentUsageSummary>>({});
const WorkerContinuations = createContext<{
  messages: Record<string, string>;
  setMessage: (workerId: string, message?: string) => void;
} | null>(null);

export function ForgePanel({ callHook, tab, windowId, paneId, onOpenSettings, workerTabs, active, uiScale, repositorySettingsKey, repositoryChangePending, showUsage = false, onOpenBlackboard, ownerRequest }: {
  callHook: CallHook;
  tab: WorkspaceTab;
  windowId: string;
  paneId: string;
  onOpenSettings?: () => void;
  workerTabs: WorkspaceTab[];
  // Reads token usage and cost per worker; requires the agent usage plugin.
  showUsage?: boolean;
  onOpenBlackboard?: (boardId: string, title: string) => void;
  ownerRequest?: { tabId: string; requestId: string };
  active: boolean;
  uiScale: number;
  repositorySettingsKey: string;
  repositoryChangePending: boolean;
}) {
  const blackboardMenu = useAgentSwitchMenu(Boolean(onOpenBlackboard));
  const blackboards = useCooperationBoards(Boolean(onOpenBlackboard), workerTabs.map(tab => tab.id).join(":"));
  const bridge = useRef(callHook);
  useEffect(() => { bridge.current = callHook; }, [callHook]);
  const request: Request = useCallback(async <T,>(hook: string, input?: Record<string, unknown>) => {
    return await bridge.current<T & Record<string, unknown>>(hook, input, tab.id);
  }, [tab.id]);
  const loadWorkerHistory = useCallback(async (id: string) => {
    return (await request<{ history?: ForgeWorkerHistory }>("forge.worker.history", { id })).history;
  }, [request]);
  const [view, setView] = useState<View>("issues");
  const requestState = useHumanRequests();
  const [selectedWorkerId, setSelectedWorkerId] = useState<string>();
  const [terminalWorkerId, setTerminalWorkerId] = useState<string>();
  const [terminalOwnerTabId, setTerminalOwnerTabId] = useState<string>();
  const onViewWorker = (workerId: string) => { setTerminalOwnerTabId(undefined); setSelectedWorkerId(workerId); setTerminalWorkerId(workerId); };
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; dashboard: ForgeDashboard }>();
  const [continuationMessages, setContinuationMessages] = useState<Record<string, string>>({});
  function setContinuationMessage(workerId: string, message?: string) {
    setContinuationMessages(current => {
      const next = { ...current };
      if (message === undefined) delete next[workerId];
      else next[workerId] = message;
      return next;
    });
  }
  useEffect(() => {
    if (!snapshot) return;
    const ids = new Set(snapshot.dashboard.workers.map(worker => worker.id));
    setContinuationMessages(current => Object.keys(current).every(id => ids.has(id)) ? current :
      Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))));
  }, [snapshot]);
  const dashboard = snapshot?.dashboard;
  const repositoryReady = !repositoryChangePending && snapshot?.key === repositorySettingsKey;
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const actionRunning = useRef(false);
  const workerActions = useRef(new Set<string>());
  const [pendingWorkers, setPendingWorkers] = useState(new Set<string>());
  const mounted = useRef(false);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const openedOwnerRequest = useRef<string>(undefined);

  useEffect(() => {
    if (!active || !ownerRequest || !repositoryReady || !dashboard || openedOwnerRequest.current === ownerRequest.requestId) return;
    openedOwnerRequest.current = ownerRequest.requestId;
    setView("workers");
    const ownerTab = workerTabs.find(tab => tab.id === ownerRequest.tabId && tab.ownerPluginId === "forge");
    const owner = ownerTab && dashboard.workers.find(worker => worker.id === ownerTab.pluginMetadata?.["forge-workers"]?.workerId);
    if (!owner) { setActionError("The original Hardware owner attempt is no longer present in Forge. Inspect its reservation history."); return; }
    setSelectedWorkerId(owner.id);
    setTerminalOwnerTabId(ownerRequest.tabId);
    setTerminalWorkerId(owner.id);
  }, [active, ownerRequest, repositoryReady, dashboard, workerTabs]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (repositoryChangePending) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setLoadError(undefined);
    async function loadDashboard() {
      try {
        const next = await request<ForgeDashboard>("forge.dashboard");
        if (cancelled) return;
        setSnapshot({ key: repositorySettingsKey, dashboard: next });
        timer = setTimeout(() => void loadDashboard(), 5000);
      } catch (error) {
        if (!cancelled) setLoadError(errorMessage(error));
      }
    }
    void loadDashboard();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [request, revision, repositorySettingsKey, repositoryChangePending]);

  const runAction: RunAction = async (work, interrupt = false, workerId) => {
    const group = workerId ? relatedWorkers(workerId, dashboard?.workers ?? []) : [];
    const ids = group.length ? group.map(worker => worker.id) : workerId ? [workerId] : [];
    if (!interrupt) {
      if (actionRunning.current || (workerId
        ? ids.some(id => workerActions.current.has(id)) || group.some(worker => worker.activity)
        : workerActions.current.size > 0)) return false;
      if (workerId) {
        ids.forEach(id => workerActions.current.add(id));
        setPendingWorkers(new Set(workerActions.current));
      } else { actionRunning.current = true; setBusy(true); }
    }
    setActionError(undefined);
    try {
      await work();
      return true;
    } catch (error) {
      if (mounted.current) setActionError(errorMessage(error));
      return false;
    } finally {
      if (!interrupt) {
        if (workerId) ids.forEach(id => workerActions.current.delete(id));
        else actionRunning.current = false;
      }
      if (mounted.current) {
        if (!interrupt) {
          if (workerId) setPendingWorkers(new Set(workerActions.current));
          else setBusy(false);
        }
        refresh();
      }
    }
  };

  const placement = { windowId, paneId };
  const repository = repositoryReady ? dashboard?.repository : undefined;
  const workers = dashboard?.workers ?? [];
  const workerIds = new Set(workers.map(worker => worker.id));
  const workerRequests = requestState.requests.filter(request => request.owner.kind === "forge" && workerIds.has(request.owner.id) ||
    request.owner.kind === "hardware" && request.scope.tabId && request.scope.attemptId && workers.some(worker =>
      worker.tabId === request.scope.tabId && worker.attemptId === request.scope.attemptId));
  const waitingRequests = workerRequests.filter(requestNeedsAttention);
  const usage = useAgentUsage(callHook, showUsage && active && workers.length ? { forgeWorkerIds: workers.map(worker => worker.id) } : undefined, USAGE_REFRESH_MS);
  const terminalWorker = workers.find(worker => worker.id === terminalWorkerId);
  const changeLabel = repository?.provider === "gitlab" ? "Merge requests" : "Pull requests";
  const awaitingReview = workers.filter((worker) => worker.status === "awaiting_review" && !worker.autoReview?.enabled).length;

  return <WorkerUsage.Provider value={usage?.forgeWorkers ?? {}}><WorkerActions.Provider value={{ globalBusy: busy, pending: pendingWorkers }}><WorkerContinuations.Provider value={{ messages: continuationMessages, setMessage: setContinuationMessage }}><section className="forge-panel" aria-label="Forge">
    <header className="forge-header">
      <div><h2><GitPullRequest size={18} /> Forge</h2><p>{repository ? `${repository.provider === "github" ? "GitHub" : "GitLab"} · ${repository.projectPath}` : "Issue workers and reviews"}</p></div>
      <div className="forge-actions">
        {onOpenSettings ? <ControlButton size="compact" onClick={onOpenSettings}><Settings size={14} /> Settings</ControlButton> : null}
        <ControlButton size="compact" iconOnly aria-label="Refresh Forge" title="Refresh Forge" onClick={refresh}><RefreshCw size={14} /></ControlButton>
      </div>
    </header>
    {loadError || actionError ? <div role="alert" className="forge-notice">{actionError ?? loadError}</div> : null}
    {!repositoryReady && !loadError ? <p role="status" className="forge-empty">{repositoryChangePending ? "Updating Forge repository settings…" : "Loading Forge…"}</p> : null}
    {repositoryReady && dashboard && !dashboard.configured ? <div className="forge-empty">
      <p>{dashboard.configurationError ?? "Configure a GitHub or GitLab repository to start work."}</p>
      <p>Choose the repository and templates, then connect the issue worker and reviewer in Forge settings.</p>
      {onOpenSettings ? <ControlButton onClick={onOpenSettings}>Configure Forge</ControlButton> : null}
    </div> : null}
    {dashboard ? <>
      <nav className="forge-tabs" aria-label="Forge sections">
        {(["issues", "changes", "workers", "requests", "evidence"] as const).map((item) => <ControlButton key={item} size="compact" pressed={view === item} onClick={() => setView(item)}>
          {item === "issues" ? "Issues" : item === "changes" ? changeLabel : item === "evidence" ? "Evidence" : item === "requests" ? `Requests${waitingRequests.length ? ` (${waitingRequests.length})` : ""}` : `Workers (${workers.length})`}
          {item === "workers" && awaitingReview ? <span className="forge-badge">{awaitingReview} awaiting review</span> : null}
        </ControlButton>)}
      </nav>
      {view !== "requests" && waitingRequests.length ? <div className="forge-request-notice" role="status"><span>{waitingRequests.filter(request => request.status === "waiting").length ? "Waiting for your answer" : "Answer saved · Pending continuation"} · {waitingRequests.length} {waitingRequests.length === 1 ? "request" : "requests"}</span><ControlButton size="compact" onClick={() => setView("requests")}>View requests</ControlButton></div> : null}
      {view === "requests" ? <HumanRequests state={requestState} requests={workerRequests} /> : null}
      {view === "workers" ? <MergeQueues workers={workers} onSelect={setSelectedWorkerId} /> : null}
      {view === "evidence" ? <ForgeResourcesPanel revision={revision} /> : null}
      {view === "workers" ? <ForgeWorkerTabs workers={workers} selectedWorkerId={selectedWorkerId} onSelectWorker={setSelectedWorkerId} tabHandlers={worker => { const tab = workerTabs.find(tab => tab.id === worker.tabId); return tab ? blackboardMenu.tabHandlers(tab) : {}; }} workerActions={worker => { const board = blackboards.boards.find(board => board.members.some(member => member.tabId === worker.tabId)); return board && onOpenBlackboard ? <ControlButton size="compact" iconOnly aria-label={`Open blackboard ${board.title}`} title={board.title} onClick={() => onOpenBlackboard(board.boardId, board.title)}><Monitor size={14} /></ControlButton> : null; }}>
        {(worker) => <WorkerCard worker={worker} workers={workers} request={request} placement={placement} runAction={runAction} onViewWorker={onViewWorker} />}
      </ForgeWorkerTabs> : (view === "issues" || view === "changes") && dashboard.configured && repository ? <ForgeItems key={`${repository.provider}:${repository.apiUrl}:${repository.projectPath}:${view}`} kind={view} repository={repository} request={request} revision={revision} workers={workers.filter((worker) => worker.repository.provider === repository.provider && worker.repository.apiUrl === repository.apiUrl && worker.repository.projectPath === repository.projectPath)} placement={placement} runAction={runAction} busy={busy || pendingWorkers.size > 0} onViewWorker={onViewWorker} onBatchSaved={id => { setSelectedWorkerId(id); setView("workers"); }} /> : null}
      {active && terminalWorker ? <ForgeWorkerTerminalOverlay key={terminalWorker.id} worker={terminalWorker} ownerTabId={terminalOwnerTabId} workerTabs={workerTabs} loadHistory={loadWorkerHistory} uiScale={uiScale} onOpenBlackboard={onOpenBlackboard} onClose={() => { setTerminalOwnerTabId(undefined); setTerminalWorkerId(undefined); }} /> : null}
    </> : null}
    {blackboardMenu.position ? (() => { const tab = workerTabs.find(tab => tab.id === blackboardMenu.position?.tabId); return tab ? <AgentSwitchMenu tab={tab} x={blackboardMenu.position.x} y={blackboardMenu.position.y} accountsEnabled={false} cooperationEnabled={Boolean(onOpenBlackboard)} onSwitched={() => {}} onOpenAccounts={() => {}} onOpenBoard={onOpenBlackboard} onOpenNativeWork={tab => {
      const worker = workers.find(worker => worker.tabId === tab.id);
      if (worker) onViewWorker(worker.id);
      openNativeWorkDetails(tab);
    }} onClose={blackboardMenu.close} /> : null; })() : null}
  </section></WorkerContinuations.Provider></WorkerActions.Provider></WorkerUsage.Provider>;
}

function ForgeItems({ kind, repository, request, revision, workers, placement, runAction, busy, onViewWorker, onBatchSaved }: {
  kind: "issues" | "changes";
  repository: ForgeRepository;
  request: Request;
  revision: number;
  workers: ForgeWorker[];
  placement: ForgePlacement;
  runAction: RunAction;
  busy: boolean;
  onViewWorker?: (workerId: string) => void;
  onBatchSaved: (workerId: string) => void;
}) {
  const provider = repository.provider;
  const defaultFilter = provider === "github" ? "is:open" : "state=opened";
  const [filterText, setFilterText] = useState(defaultFilter);
  const [query, setQuery] = useState<{ filter: string; page: number; scope?: ForgeListScope }>({ filter: defaultFilter, page: 1 });
  const [page, setPage] = useState<ForgePage<ForgeIssue>>();
  const [selected, setSelected] = useState<ForgeIssue>();
  const [detail, setDetail] = useState<ForgeIssueDetail | ForgeChangeRequest>();
  const [listBusy, setListBusy] = useState(true);
  const [detailBusy, setDetailBusy] = useState(false);
  const [listError, setListError] = useState<string>();
  const [detailError, setDetailError] = useState<string>();
  const [reviewBody, setReviewBody] = useState("");
  const [autoReviewDrafts, setAutoReviewDrafts] = useState<Record<number, boolean>>({});
  const [batchMembers, setBatchMembers] = useState<ForgeIssue[]>([]);
  const [batchName, setBatchName] = useState("");
  const batches = workers.filter(worker => worker.kind === "issue" && worker.batch);
  const batchedIssueNumbers = new Set(batches.flatMap(worker => worker.batch!.issues.map(issue => issue.number)));
  const membershipKey = [...batchedIssueNumbers].sort((a, b) => a - b).join(",");
  useEffect(() => {
    const members = new Set(membershipKey.split(",").filter(Boolean).map(Number));
    setBatchMembers(current => current.some(issue => members.has(issue.number)) ? current.filter(issue => !members.has(issue.number)) : current);
  }, [membershipKey]);
  const singular = kind === "issues" ? "issue" : provider === "gitlab" ? "merge request" : "pull request";
  const selectedNumber = selected?.number;

  useEffect(() => {
    let cancelled = false;
    setListBusy(true);
    setListError(undefined);
    setPage(undefined);
    void request<ForgePage<ForgeIssue>>(`forge.${kind}.list`, { repository, ...query, perPage: 25 }).then((result) => {
      if (cancelled) return;
      setPage(result);
      setSelected((current) => result.items.find((item) => item.number === current?.number) ?? result.items[0]);
    }).catch((error) => { if (!cancelled) setListError(errorMessage(error)); }).finally(() => { if (!cancelled) setListBusy(false); });
    return () => { cancelled = true; };
  }, [request, kind, query, revision, provider, repository.apiUrl, repository.projectPath]);

  useEffect(() => {
    let cancelled = false;
    setDetail(undefined);
    setDetailError(undefined);
    if (selectedNumber === undefined) { setDetailBusy(false); return; }
    setDetailBusy(true);
    const hook = kind === "issues" ? "forge.issue.get" : "forge.change.get";
    void request<{ issue?: ForgeIssueDetail; change?: ForgeChangeRequest }>(hook, { repository, number: selectedNumber }).then((result) => {
      if (!cancelled) setDetail(kind === "issues" ? result.issue : result.change);
    }).catch((error) => { if (!cancelled) setDetailError(errorMessage(error)); }).finally(() => { if (!cancelled) setDetailBusy(false); });
    return () => { cancelled = true; };
  }, [request, kind, selectedNumber, revision, provider, repository.apiUrl, repository.projectPath]);

  useEffect(() => { setReviewBody(""); }, [selectedNumber]);
  const selectedWorkers = workersForItem(workers, kind, selectedNumber);
  const reviews = selectedWorkers.filter(worker => worker.kind === "review").flatMap(reviewRounds).sort((a, b) => Date.parse(reviewStartedAt(b)) - Date.parse(reviewStartedAt(a)));
  const activeWorker = selectedWorkers.find((worker) => worker.kind === (kind === "issues" ? "issue" : "review") && worker.status !== "completed" && worker.status !== "draft");
  const unconfirmedPublication = selectedWorkers.some(hasUnconfirmedPublication);
  const currentDetail = detail?.number === selectedNumber ? detail : undefined;
  const changeDetail = kind === "changes" && currentDetail && isChangeRequest(currentDetail) ? currentDetail : undefined;
  const reviewDisabled = busy || unconfirmedPublication || !changeDetail || changeDetail.state !== "open" || changeDetail.merged;
  const item = currentDetail ?? selected;
  const autoReview = activeWorker ? !!activeWorker.autoReview?.enabled : !!autoReviewDrafts[item?.number ?? 0];
  const autoReviewRecoveryBlocked = !!activeWorker && hasUnresolvedCiAdmissionRecovery(activeWorker, workers);
  const applyScope = (scope?: ForgeListScope) => {
    if (!scope) setFilterText(defaultFilter);
    setSelected(undefined);
    setQuery({ filter: scope ? filterText.trim() : defaultFilter, page: 1, ...(scope ? { scope } : {}) });
  };
  async function saveBatch() {
    await runAction(async () => {
      const { worker } = await request<{ worker: ForgeWorker }>("forge.batch.save", { repository, name: batchName.trim(), numbers: batchMembers.map(member => member.number) });
      onBatchSaved(worker.id);
    });
  }

  return <div className="forge-items">
    <form className="forge-filter" onSubmit={(event) => { event.preventDefault(); setSelected(undefined); setQuery({ ...query, filter: filterText.trim(), page: 1 }); }}>
      <div className="forge-quick-filters" role="group" aria-label="Quick filters">
        <ControlButton size="compact" pressed={!query.scope && query.filter === defaultFilter} onClick={() => applyScope()}>All open items</ControlButton>
        {([["assigned_to_me", "Assigned to me"], ["created_by_me", "Created by me"], ["created_by_workers", "Created by Forge workers"]] as const).map(([scope, label]) => <ControlButton key={scope} size="compact" pressed={query.scope === scope} onClick={() => applyScope(scope)}>{label}</ControlButton>)}
      </div>
      <label>Filter {kind === "issues" ? "issues" : provider === "gitlab" ? "merge requests" : "pull requests"}
        <input value={filterText} onChange={(event) => setFilterText(event.target.value)} placeholder={defaultFilter} />
      </label>
      <ControlButton type="submit" size="compact">Apply filter</ControlButton>
      <small>{provider === "github" ? "GitHub search qualifiers" : "GitLab URL query parameters"}</small>
    </form>
    {kind === "issues" && batchMembers.length ? <form className="forge-batch-selection" aria-label="Create issue batch" onSubmit={event => { event.preventDefault(); void saveBatch(); }}>
      <label className="forge-field">Batch name<input required maxLength={200} value={batchName} disabled={busy} onChange={event => setBatchName(event.target.value)} /></label>
      <ul>{batchMembers.map(member => <li key={member.number}>
        <a href={member.url} target="_blank" rel="noreferrer">#{member.number} {member.title}</a>
        <ControlButton size="compact" disabled={busy} aria-label={`Remove issue #${member.number} from selection`} onClick={() => setBatchMembers(members => members.filter(candidate => candidate.number !== member.number))}>Remove</ControlButton>
      </li>)}</ul>
      <div className="forge-actions"><ControlButton type="submit" size="compact" disabled={busy || !batchName.trim()}>Save batch</ControlButton><span className="forge-muted">{batchMembers.length}/{MAX_FORGE_BATCH_ISSUES} issues · Save a draft, then start one worker for the group.</span></div>
    </form> : null}
    <div className="forge-browser">
      <div className="forge-list" aria-label={`${kind === "issues" ? "Issue" : "Change request"} list`} aria-busy={listBusy}>
        {listError ? <p className="forge-notice" role="alert">{listError}</p> : null}
        {listBusy ? <p role="status" className="forge-empty">Loading {kind === "issues" ? "issues" : "requests"}…</p> : null}
        {(kind === "issues" ? [
          ...batches.map(batch => ({ id: batch.id, title: batch.title, total: batch.batch!.issues.length,
            items: page?.items.filter(issue => batch.batch!.issues.some(member => member.number === issue.number)) ?? [] })),
          { id: "unbatched", title: "Unbatched issues", total: undefined, items: page?.items.filter(issue => !batchedIssueNumbers.has(issue.number)) ?? [] },
        ] : [{ id: "changes", title: "", total: undefined, items: page?.items ?? [] }]).filter(group => group.items.length).map(group => <div key={group.id} className="forge-issue-group" role={kind === "issues" ? "group" : undefined} aria-label={kind === "issues" ? group.title : undefined}>
          {kind === "issues" ? <h3 className="forge-issue-group-heading"><span>{group.title}</span><small>{group.total === undefined ? `${group.items.length} on this page` : `${group.items.length} of ${group.total} issues shown`}</small></h3> : null}
          {group.items.map((entry) => {
          const itemWorkers = workersForItem(workers, kind, entry.number);
          const drafts = itemWorkers.filter((worker) => worker.kind === "review" && worker.draft && worker.draft.status !== "posted");
          const comments = drafts.reduce((count, worker) => count + (worker.draft?.comments.length ?? 0), 0);
          const checked = batchMembers.some(member => member.number === entry.number);
          const owned = itemWorkers.some(worker => worker.kind === "issue" && worker.status !== "draft" && worker.status !== "completed");
          return <div key={entry.number} className="forge-item-row">
            {kind === "issues" && !batchedIssueNumbers.has(entry.number) ? <input type="checkbox" className="forge-batch-select" aria-label={`Select issue #${entry.number} for batch`} checked={checked} disabled={busy || (!checked && (entry.state !== "open" || owned || batchMembers.length >= MAX_FORGE_BATCH_ISSUES))} onChange={event => setBatchMembers(members => event.target.checked ? [...members, entry] : members.filter(member => member.number !== entry.number))} /> : null}
            <button type="button" className={`forge-item${selectedNumber === entry.number ? " selected" : ""}`} onClick={() => setSelected(entry)} aria-pressed={selectedNumber === entry.number}>
            <span className="forge-item-title">#{entry.number} {entry.title}</span>
            <span className="forge-muted">{entry.state} · {entry.author}{entry.labels.length ? ` · ${entry.labels.join(", ")}` : ""}</span>
            <ItemWorkerStats workers={itemWorkers} />
            {kind === "changes" && drafts.length ? <span className="forge-badge"><MessageSquare size={13} /> {comments} suggested {comments === 1 ? "comment" : "comments"} · {drafts.length} review {drafts.length === 1 ? "draft" : "drafts"}</span> : null}
          </button></div>;
        })}</div>)}
        {page && !page.items.length ? <p className="forge-empty">No {kind === "issues" ? "issues" : "requests"} match this filter.</p> : null}
        <div className="forge-pagination">
          <ControlButton size="compact" disabled={listBusy || query.page === 1} onClick={() => { setSelected(undefined); setQuery({ ...query, page: query.page - 1 }); }}>Previous</ControlButton>
          <span>Page {query.page}</span>
          <ControlButton size="compact" disabled={listBusy || !page?.nextPage} onClick={() => { if (page?.nextPage) { setSelected(undefined); setQuery({ ...query, page: page.nextPage }); } }}>Next</ControlButton>
        </div>
      </div>
      <div className="forge-detail" aria-label={`${singular} detail`} aria-busy={detailBusy}>
        {item ? <>
          <div className="forge-detail-heading"><h3>#{item.number} {item.title}</h3><a href={item.url} target="_blank" rel="noreferrer" aria-label={`Open ${singular} #${item.number}`}><ExternalLink size={16} /></a></div>
          <p className="forge-muted">{item.state} · {item.author}</p>
          {kind === "changes" ? <section className="forge-change-actions" aria-label={`${singular} review actions`}>
            {changeDetail ? <p className="forge-muted">{changeDetail.merged ? "Merged" : changeDetail.draft ? "Draft" : changeDetail.approved ? "Approved" : "Awaiting approval"} · {changeDetail.unresolvedDiscussions} unresolved discussions</p> : null}
            <div className="forge-change-toolbar">
              <div className="forge-actions">
                <ControlButton size="compact" disabled={reviewDisabled || !!activeWorker} onClick={() => void runAction(() => request("forge.review.start", { repository, number: item.number, autoPost: false, ...placement }))}>Review</ControlButton>
                <ControlButton size="compact" disabled={reviewDisabled || !!activeWorker} onClick={() => void runAction(() => request("forge.review.start", { repository, number: item.number, autoPost: true, ...placement }))}>Review and post</ControlButton>
              </div>
              {selectedWorkers.filter(worker => worker.kind === "issue").map(worker => <WorkerCard key={worker.id} worker={worker} workers={workers} request={request} placement={placement} runAction={runAction} onViewWorker={onViewWorker} />)}
            </div>
            <div className="forge-review-decision">
              <label className="forge-field">Review message<textarea value={reviewBody} onChange={(event) => setReviewBody(event.target.value)} placeholder="Message for approval or requested changes" rows={2} /></label>
              <div className="forge-actions">
                <ControlButton size="compact" disabled={reviewDisabled || !reviewBody.trim()} onClick={() => void runAction(() => request("forge.change.review", { repository, number: item.number, headSha: changeDetail!.headSha, event: "request_changes", body: reviewBody }))}>Mark as request changes</ControlButton>
                <ControlButton size="compact" disabled={reviewDisabled} onClick={() => void runAction(() => request("forge.change.review", { repository, number: item.number, headSha: changeDetail!.headSha, event: "approve", body: reviewBody }))}><Check size={14} /> Mark as approved</ControlButton>
              </div>
            </div>
            <p className="forge-muted">Reviews are submitted using the configured reviewer identity. A message is required when requesting changes.</p>
          </section> : null}
          {detailBusy ? <p role="status">Loading latest details…</p> : null}
          {detailError ? <p role="alert" className="forge-notice">{detailError}</p> : null}
          {kind === "changes" ? reviews.map(({ worker, archivedDraft }) => <WorkerCard key={`${worker.id}:${archivedDraft?.id ?? worker.draft?.id ?? worker.attemptId ?? "active"}`} worker={worker} workers={workers} archivedDraft={archivedDraft} request={request} placement={placement} runAction={runAction} onViewWorker={onViewWorker} collapsible canSubmitReview={!unconfirmedPublication && !reviewDisabled && worker.draft?.headSha === changeDetail?.headSha} />) : selectedWorkers.map(worker => <WorkerCard key={worker.id} worker={worker} workers={workers} request={request} placement={placement} runAction={runAction} onViewWorker={onViewWorker} showAutoReview={false} canSubmitReview={!unconfirmedPublication} />)}
          <p className="forge-prose">{item.body}</p>
          {kind === "issues" ? <>
            <div className="forge-actions">
              <ControlButton tone="primary" size="compact" disabled={busy || !!activeWorker || item.state !== "open"} onClick={() => void runAction(() => request("forge.issue.start", { repository, number: item.number, autoReview, ...placement }))}><Play size={14} /> Start work</ControlButton>
              <AutoReviewToggle enabled={autoReview} disabled={busy || autoReviewRecoveryBlocked || (!activeWorker && item.state !== "open")} onChange={enabled => {
                if (activeWorker) void runAction(() => request("forge.worker.autoReview", { id: activeWorker.id, enabled, ...placement }), false, activeWorker.id);
                else setAutoReviewDrafts(drafts => ({ ...drafts, [item.number]: enabled }));
              }} />
            </div>
            {autoReviewRecoveryBlocked ? <p className="forge-muted">Reconcile CI admission before changing auto review.</p> : null}
            <p className="forge-muted">{autoReview ? "Automatically review changes, address feedback, and merge after approval." : "The worker opens a PR/MR and waits for review. Resume after review to address comments, merge when approved, and clean up."}</p>
          </> : null}
          <ForgeComments comments={currentDetail?.comments ?? []} />
        </> : <p className="forge-empty">Select {kind === "issues" ? "an issue" : `a ${singular}`}.</p>}
      </div>
    </div>
  </div>;
}

function workersForItem(workers: ForgeWorker[], kind: "issues" | "changes", number?: number) {
  if (number === undefined) return [];
  if (kind === "changes") return workers.filter(worker => (worker.kind === "issue" ? worker.changeNumber : worker.number) === number);
  const issueWorkers = workers.filter(worker => worker.kind === "issue" && forgeWorkerIssueNumbers(worker).includes(number));
  const issueWorkerIds = new Set(issueWorkers.map(worker => worker.id));
  return workers.filter(worker => issueWorkerIds.has(worker.id) || (worker.kind === "review" && !!worker.issueWorkerId && issueWorkerIds.has(worker.issueWorkerId)));
}

type ReviewRound = { worker: ForgeWorker; archivedDraft?: ForgeReviewDraft };

function reviewRounds(worker: ForgeWorker): ReviewRound[] {
  return [{ worker }, ...(worker.reviewHistory ?? []).map(archivedDraft => ({ worker, archivedDraft }))];
}

function reviewStartedAt({ worker, archivedDraft }: ReviewRound): string {
  return archivedDraft?.startedAt ?? worker.draft?.startedAt ?? worker.startedAt;
}

function WorkerUsageLine({ workerId }: { workerId: string }) {
  const summary = useContext(WorkerUsage)[workerId];
  return summary && (summary.totals.requests || summary.indexing) ? <p className="forge-muted forge-usage">Usage: {usageLine(summary)}</p> : null;
}

function WorkerUsageChip({ workerId }: { workerId: string }) {
  const summary = useContext(WorkerUsage)[workerId];
  if (!summary || (!summary.totals.requests && !summary.indexing)) return null;
  return <span className="forge-muted forge-usage" title={usageLine(summary)}>{summary.indexing ? usageLine(summary) : summary.costBasis ? formatUsd(summary.costUsd) : "No price"}</span>;
}

function ItemWorkerStats({ workers }: { workers: ForgeWorker[] }) {
  const currentWorkers = workers.filter(worker => worker.status !== "completed" || worker.retainedWorkspace || (worker.kind === "review" && worker.draft?.status === "post_failed"));
  if (!currentWorkers.length) return null;
  return <span className="forge-item-workers">
    {currentWorkers.map(worker => {
      const postFailed = worker.status === "completed" && worker.draft?.status === "post_failed";
      return <span key={worker.id} className="forge-item-worker">
        <span className={`forge-status forge-status-${postFailed ? "failed" : worker.status}`}>{worker.batch ? "Batch" : worker.kind === "issue" ? "Coding" : "Review"} · {postFailed ? "post failed" : forgeWorkerStatusLabel(worker)}</span>
        {worker.activity ? <span className="forge-muted">{activityText(worker.activity)}</span> : null}
        <WorkerUsageChip workerId={worker.id} />
        {worker.retainedWorkspace ? <span className="forge-muted">Retained working files</span> : null}
        {worker.autoReview?.enabled ? <span className="forge-muted">Auto review · {worker.autoReview.phase}</span> : null}
        {worker.ciRepair ? <span className="forge-muted">CI repair · {worker.ciRepair.phase} · {worker.ciRepair.attempts}/{MAX_FORGE_CI_REPAIR_ATTEMPTS} attempts</span> : null}
        {worker.error ? <span className={worker.status === "awaiting_publication" ? "forge-muted" : "forge-item-worker-error"} title={worker.error}>{worker.error}</span> : null}
      </span>;
    })}
  </span>;
}

function AutoReviewToggle({ enabled, disabled, onChange }: { enabled: boolean; disabled: boolean; onChange: (enabled: boolean) => void }) {
  return <label className="forge-auto-review-toggle"><input type="checkbox" aria-label="Auto review" checked={enabled} disabled={disabled} onChange={event => onChange(event.target.checked)} /> Auto review</label>;
}

function autoReviewProgress(worker: ForgeWorker) {
  if (!worker.autoReview?.enabled) return undefined;
  if (worker.completion?.continuationRequired) return "Auto review is waiting for implementation. Continue with message to finish the work.";
  const rewrite = completedRewriteSelection(worker);
  const action = rewrite ? rewrite.phase === "publishing" ? "Reconcile rewrite publication" : "Publish completed rewrite"
    : canRecoverPublication(worker) ? "Check publication" : worker.pendingPublication ? "Retry publication" : "Resume";
  if (["paused", "stopped"].includes(worker.status) && worker.ciRepair?.phase === "blocked") return "Auto review is waiting for CI repair. Continue CI repair to start implementation; Resume only rechecks the loop.";
  if (["paused", "stopped"].includes(worker.status)) return `Auto review is enabled. ${action} to continue the loop.`;
  if (["failed", "cleanup_failed"].includes(worker.status)) return `Auto review is waiting for attention. ${action} after resolving the error.`;
  return `Auto review · ${{ implementing: "Implementing changes", reviewing: "Reviewing changes", merging: "Waiting to merge" }[worker.autoReview.phase]}`;
}

function canRecoverPublication(worker: ForgeWorker) {
  return worker.kind === "issue" && !worker.changeNumber && !!worker.pendingPublication?.headSha &&
    ["creating", "uncertain", "not_started", "rejected"].includes(worker.publicationState ?? "") &&
    ["failed", "paused", "stopped"].includes(worker.status);
}

function completedRewriteSelection(worker: ForgeWorker) {
  const rewrite = worker.completedRewrite;
  const publication = worker.pendingPublication;
  if (worker.kind !== "issue" || !rewrite || !["blocked", "publishing"].includes(rewrite.phase) ||
      !["failed", "paused", "stopped"].includes(worker.status) || worker.mergeAttempted || publication?.baseUpdate ||
      worker.rebaseRecovery && worker.rebaseRecovery.phase !== "reviewing" ||
      worker.ciRepair && ["launching", "repairing", "publishing"].includes(worker.ciRepair.phase) ||
      rewrite.repository.provider !== worker.repository.provider || rewrite.repository.apiUrl !== worker.repository.apiUrl ||
      rewrite.repository.projectPath !== worker.repository.projectPath || rewrite.branch !== worker.branch ||
      rewrite.changeNumber !== worker.changeNumber || rewrite.attemptId !== worker.completion?.attemptId ||
      worker.completion.turn?.status !== "completed" || !worker.completion.readyAt || worker.completion.report?.kind !== "issue" ||
      worker.completion.reportError || worker.completion.continuationRequired ||
      publication?.handoff?.headSha !== rewrite.headSha || publication.previousHeadSha !== rewrite.previousHeadSha ||
      publication.headSha && publication.headSha !== rewrite.headSha)
    return undefined;
  return rewrite;
}

type WorkerCardProps = {
  worker: ForgeWorker;
  workers: ForgeWorker[];
  archivedDraft?: ForgeReviewDraft;
  request: Request;
  placement: ForgePlacement;
  runAction: RunAction;
  busy: boolean;
  onViewWorker?: (workerId: string) => void;
  canSubmitReview?: boolean;
  showAutoReview?: boolean;
  collapsible?: boolean;
};

function relatedWorkers(id: string, workers: ForgeWorker[]): ForgeWorker[] {
  const worker = workers.find(candidate => candidate.id === id);
  if (!worker) return [];
  const change = worker.kind === "review" ? worker.number : worker.changeNumber;
  return workers.filter(candidate => candidate.id === id || candidate.id === worker.issueWorkerId || candidate.issueWorkerId === id ||
    change !== undefined && (candidate.kind === "review" ? candidate.number : candidate.changeNumber) === change &&
    candidate.repository.provider === worker.repository.provider && candidate.repository.apiUrl === worker.repository.apiUrl &&
    candidate.repository.projectPath === worker.repository.projectPath);
}

function hasUnresolvedCiAdmissionRecovery(worker: ForgeWorker, workers: ForgeWorker[]): boolean {
  return relatedWorkers(worker.id, workers).some(member => member.ciAdmissionRecovery && !isSettledCiAdmissionRecovery(member.ciAdmissionRecovery));
}

function activityText(activity: NonNullable<ForgeWorker["activity"]>): string {
  const duration = (milliseconds: number) => {
    const seconds = Math.ceil(milliseconds / 1000);
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  };
  return `${activity.phase} · ${duration(activity.elapsedMs)} elapsed · Queue delay ${duration(activity.queueDelayMs)}`;
}

function WorkerCard(props: Omit<WorkerCardProps, "busy">) {
  const { worker } = props;
  const actions = useContext(WorkerActions);
  const related = relatedWorkers(worker.id, props.workers);
  const busy = actions.globalBusy || related.some(member => actions.pending.has(member.id) || member.activity);
  const runAction: RunAction = (work, interrupt) => props.runAction(work, interrupt, worker.id);
  const scoped = { ...props, busy, runAction };
  return worker.batch && worker.status === "draft"
    ? <BatchDraftCard key={`${worker.id}:${worker.title}:${worker.batch.issues.map(issue => issue.number).join(",")}`} {...scoped} />
    : <ActiveWorkerCard {...scoped} />;
}

function BatchDraftCard({ worker, request, runAction, placement, busy }: WorkerCardProps) {
  const members = worker.batch!.issues;
  const savedNumbers = members.map(issue => issue.number).join(", ");
  const [name, setName] = useState(worker.title);
  const [membership, setMembership] = useState(savedNumbers);
  const [autoReview, setAutoReview] = useState(false);
  const numbers = membership.trim().split(/[\s,]+/).map(Number);
  const valid = !!name.trim() && numbers.length <= MAX_FORGE_BATCH_ISSUES && new Set(numbers).size === numbers.length && numbers.every(number => Number.isSafeInteger(number) && number > 0);
  const edited = name !== worker.title || membership !== savedNumbers;
  return <article className="forge-worker" aria-label={`Batch draft ${worker.title}`}>
    <div className="forge-worker-heading"><strong>Batch · {worker.title}</strong><span className="forge-status">Draft</span></div>
    <p className="forge-muted">{worker.repository.projectPath} · Target: {worker.baseBranch}</p>
    <BatchIssues worker={worker} />
    <form aria-label="Edit issue batch" onSubmit={event => { event.preventDefault(); void runAction(() => request("forge.batch.save", { id: worker.id, repository: worker.repository, name: name.trim(), numbers })); }}>
      <label className="forge-field">Batch name<input required maxLength={200} disabled={busy} value={name} onChange={event => setName(event.target.value)} /></label>
      <label className="forge-field">Issue numbers<input required maxLength={850} disabled={busy} value={membership} onChange={event => setMembership(event.target.value)} aria-describedby={`batch-members-${worker.id}`} /></label>
      <p id={`batch-members-${worker.id}`} className="forge-muted">Enter up to 50 unique issue numbers, separated by commas. Save membership changes before starting.</p>
      <div className="forge-actions">
        <ControlButton type="submit" size="compact" disabled={busy || !edited || !valid}>Save batch changes</ControlButton>
        <ControlButton size="compact" disabled={busy} onClick={() => void runAction(() => request("forge.batch.delete", { id: worker.id }))}><Trash2 size={14} /> Delete batch</ControlButton>
      </div>
    </form>
    <div className="forge-actions">
      <ControlButton tone="primary" size="compact" disabled={busy || edited || !valid} onClick={() => void runAction(() => request("forge.batch.start", { id: worker.id, autoReview, ...placement }))}><Play size={14} /> Start batch</ControlButton>
      <AutoReviewToggle enabled={autoReview} disabled={busy} onChange={setAutoReview} />
    </div>
  </article>;
}

function BatchIssues({ worker }: { worker: ForgeWorker }) {
  if (!worker.batch) return null;
  return <section className="forge-batch-members" aria-label="Batch issues">
    <ul>{worker.batch.issues.map(issue => {
      const result = worker.batch!.results?.find(result => result.number === issue.number);
      return <li key={issue.number}>
        <a href={issue.url} target="_blank" rel="noreferrer">#{issue.number} {issue.title}</a>
        <span className="forge-muted"> · Issue {issue.state} · {result ? `Last report: ${result.status}` : worker.status === "draft" ? "Not started" : "Work pending"}</span>
        {result ? <><p><strong>Changes:</strong> {result.changes}</p><p><strong>Validation:</strong> {result.validation}</p>{result.blocker ? <p className="forge-notice"><strong>Blocker:</strong> {result.blocker}</p> : null}</> : null}
      </li>;
    })}</ul>
  </section>;
}

function MergeQueues({ workers, onSelect }: { workers: ForgeWorker[]; onSelect: (id: string) => void }) {
  const queues = new Map<string, ForgeWorker[]>();
  for (const worker of workers) {
    if (!worker.mergeQueue || worker.mergeQueue.outcome === "merged") continue;
    const key = JSON.stringify([worker.repository.provider, worker.repository.apiUrl, worker.repository.projectPath, worker.baseBranch]);
    queues.set(key, [...(queues.get(key) ?? []), worker]);
  }
  if (!queues.size) return null;
  return <section className="forge-merge-queues" aria-label="Merge queues">
    {[...queues].map(([key, entries]) => <div key={key} role="group" aria-label={`${entries[0].repository.projectPath} → ${entries[0].baseBranch}`}>
      <h3>{entries[0].repository.projectPath} → {entries[0].baseBranch}</h3>
      <ol>{entries.sort((a, b) => Number(b.mergeQueue!.active) - Number(a.mergeQueue!.active) || a.mergeQueue!.sequence - b.mergeQueue!.sequence).map(worker => <li key={worker.id}>
        <ControlButton size="compact" onClick={() => onSelect(worker.id)}>{worker.mergeQueue!.active ? "Active" : worker.mergeQueue!.position ? `#${worker.mergeQueue!.position}` : "Blocked"} · {worker.title}</ControlButton>
        <span className="forge-muted">{queuePhaseLabels[worker.mergeQueue!.phase]}</span>
        {worker.changeUrl ? <a href={worker.changeUrl} target="_blank" rel="noreferrer" aria-label={`Open queued ${worker.repository.provider === "github" ? "PR" : "MR"} #${worker.changeNumber}`}><ExternalLink size={14} /></a> : null}
      </li>)}</ol>
    </div>)}
  </section>;
}

function MergeQueueStatus({ worker, workers }: { worker: ForgeWorker; workers: ForgeWorker[] }) {
  const queue = worker.mergeQueue;
  if (!queue || queue.outcome === "merged" || worker.status === "completed") return null;
  const active = workers.find(candidate => candidate.id === queue.activeWorkerId);
  return <section className="forge-merge-queue" aria-label="Merge queue">
    <p role="status"><strong>{queuePhaseLabels[queue.phase]}</strong> · {queue.active ? "Active merge turn" : queue.position > 0 ? `Position ${queue.position}` : "Turn released"} · {worker.baseBranch}</p>
    {worker.changeUrl ? <a href={worker.changeUrl} target="_blank" rel="noreferrer">{worker.repository.provider === "github" ? "PR" : "MR"} #{worker.changeNumber}</a> : null}
    {!queue.active && active ? <p className="forge-muted">Active: {active.changeUrl ? <a href={active.changeUrl} target="_blank" rel="noreferrer">{active.title}</a> : active.title}</p> : null}
    {queue.reason ? <p className="forge-muted">{queue.reason}</p> : null}
    {queue.outcome === "uncertain" ? <p className="forge-notice">Confirming the previous merge outcome before the queue can advance.</p> : null}
  </section>;
}

function CiRepairStatus({ worker, onContinue, disabled, blocker }: {
  worker: ForgeWorker; onContinue: () => void; disabled: boolean; blocker?: string;
}) {
  const repair = worker.ciRepair!;
  const diagnostic = repair.diagnostic;
  const current = repair.diagnosticStatus === "current" && diagnostic?.sourceHeadSha === worker.headSha;
  const exhausted = repair.attempts >= MAX_FORGE_CI_REPAIR_ATTEMPTS;
  const evidence = diagnostic ? <>
    <p className="forge-muted">Source <code>{diagnostic.sourceHeadSha.slice(0, 8)}</code> · Target <code>{diagnostic.targetHeadSha.slice(0, 8)}</code>{diagnostic.testedSha ? <> · Tested <code>{diagnostic.testedSha.slice(0, 8)}</code></> : null}</p>
    {diagnostic.jobs.length ? <ul>{diagnostic.jobs.map(job => <li key={`${job.runId}:${job.runAttempt}:${job.jobId}`}>
      <a href={job.url} target="_blank" rel="noreferrer">{job.name}</a> · {job.conclusion} · Run {job.runId}, attempt {job.runAttempt} · Job {job.jobId}
      {job.testedSha ? <> · Tested <code>{job.testedSha.slice(0, 8)}</code></> : null}
      {job.requiredGate ? <p className="forge-muted">Downstream required gate: <a href={job.requiredGate.url} target="_blank" rel="noreferrer">{job.requiredGate.name}</a>. Inspect the producer lane above.</p> : null}
    </li>)}</ul> : null}
  </> : null;
  return <section aria-label="CI repair">
    <p role="status">CI repair · {repair.manual ? "Manual repair · " : ""}{repair.phase} · {repair.attempts}/{MAX_FORGE_CI_REPAIR_ATTEMPTS} automatic attempts used</p>
    {exhausted ? <p>The automatic CI repair budget is exhausted. Resume only rechecks the existing loop; it cannot replenish the automatic budget.</p> : null}
    {repair.reason ? <p>{repair.reason}</p> : null}
    {current ? <div aria-label="Current CI failure">
      <p><strong>Current CI diagnosis</strong>{diagnostic?.reason ? `: ${diagnostic.reason}` : ""}</p>
      {evidence}
    </div> : <>
      <p role="status">Current CI evidence is unavailable. {repair.diagnosticReason ?? "Refresh the current request before using a saved diagnosis."}</p>
      {diagnostic ? <details><summary>Historical CI diagnosis · not the current failure</summary>{evidence}</details> : null}
    </>}
    {worker.kind === "issue" && worker.changeNumber && repair.phase === "blocked" ? <>
      <ControlButton size="compact" disabled={disabled || !!blocker} title={blocker} onClick={onContinue}><Play size={14} /> Continue CI repair</ControlButton>
      <p className="forge-muted">Start a deliberate implementation turn with fresh pinned CI evidence and current review findings. Automatic attempt history is preserved.</p>
      {blocker ? <p role="status">{blocker}</p> : null}
    </> : null}
  </section>;
}

function SavedContinuations({ worker, disabled, onCancel }: { worker: ForgeWorker; disabled: boolean; onCancel: (continuationId: string) => void }) {
  const pending = worker.pendingContinuation;
  const blocker = forgeWorkerContinuationCancellationBlocker(worker);
  return <>
    {pending ? <section aria-label="Saved continuation">
      <p><strong>Saved continuation</strong>{pending.ciRepair ? " · CI repair" : ""}</p>
      <label className="forge-field">Saved message<textarea readOnly rows={4} value={pending.message} /></label>
      <p className="forge-muted">Cancel this saved request before sending different instructions. Cancellation preserves its message and CI repair history.</p>
      <ControlButton size="compact" disabled={disabled || !!blocker} title={blocker} onClick={() => pending.id && onCancel(pending.id)}>Cancel saved continuation</ControlButton>
      {blocker ? <p role="status" className="forge-notice">{blocker}</p> : null}
    </section> : null}
    {worker.cancelledContinuations?.length ? <details aria-label="Cancelled continuations">
      <summary>Cancelled continuations ({worker.cancelledContinuations.length})</summary>
      <ol>{worker.cancelledContinuations.map((cancelled, index) => <li key={`${cancelled.cancelledAt}:${index}`}>
        <p>Cancelled at <time dateTime={cancelled.cancelledAt}>{new Date(cancelled.cancelledAt).toLocaleString()}</time>{cancelled.attemptId ? <> · Attempt <code>{cancelled.attemptId}</code></> : null}</p>
        <label className="forge-field">Cancelled message<textarea readOnly rows={4} value={cancelled.continuation.message} /></label>
        {cancelled.error ? <p><strong>Saved error:</strong> {cancelled.error}</p> : null}
        {cancelled.continuation.previousError ? <p><strong>Previous error:</strong> {cancelled.continuation.previousError}</p> : null}
        {cancelled.ciRepair ? <>
          <p>CI repair · {cancelled.ciRepair.phase} · {cancelled.ciRepair.attempts}/{MAX_FORGE_CI_REPAIR_ATTEMPTS} automatic attempts used</p>
          {cancelled.ciRepair.reason ? <p>{cancelled.ciRepair.reason}</p> : null}
          {cancelled.ciRepair.diagnostic ? <>
            <p className="forge-muted">Source <code>{cancelled.ciRepair.diagnostic.sourceHeadSha}</code> · Target <code>{cancelled.ciRepair.diagnostic.targetHeadSha}</code>{cancelled.ciRepair.diagnostic.testedSha ? <> · Tested <code>{cancelled.ciRepair.diagnostic.testedSha}</code></> : null}</p>
            {cancelled.ciRepair.diagnostic.reason ? <p>{cancelled.ciRepair.diagnostic.reason}</p> : null}
            <ul>{cancelled.ciRepair.diagnostic.jobs.map(job => <li key={`${job.runId}:${job.runAttempt}:${job.jobId}`}><a href={job.url} target="_blank" rel="noreferrer">{job.name}</a> · {job.conclusion} · Run {job.runId}, attempt {job.runAttempt} · Job {job.jobId}</li>)}</ul>
          </> : null}
        </> : null}
      </li>)}</ol>
    </details> : null}
  </>;
}

function ActiveWorkerCard({ worker, workers, archivedDraft, request, placement, runAction, busy, onViewWorker, canSubmitReview = true, showAutoReview = true, collapsible = false }: WorkerCardProps) {
  const [controlling, setControlling] = useState(false);
  const continuation = useContext(WorkerContinuations)!;
  const continuing = continuation.messages[worker.id] !== undefined;
  const continuationMessage = continuation.messages[worker.id] ?? "";
  const continuationBlocker = forgeWorkerContinuationBlocker(worker, workers);
  const ciRepairBlocker = continuationBlocker ?? (worker.pendingPublication || worker.mergeAttempted || ["creating", "uncertain"].includes(worker.publicationState ?? "")
    ? "Reconcile the pending publication or merge with Resume before continuing CI repair." : undefined);
  async function continueWorker() {
    if (busy || continuationBlocker || !continuationMessage.trim() || continuationMessage.length > MAX_FORGE_CONTINUATION_MESSAGE_LENGTH) return;
    const successful = await runAction(() => request("forge.worker.continue", { id: worker.id, message: continuationMessage, ...placement }));
    if (successful) continuation.setMessage(worker.id);
  }
  const controlRunning = useRef(false);
  async function interruptWorker(action: "pause" | "stop") {
    if (controlRunning.current) return;
    controlRunning.current = true; setControlling(true);
    try { await runAction(() => request(`forge.worker.${action}`, { id: worker.id }), true); }
    finally { controlRunning.current = false; setControlling(false); }
  }
  const automaticReview = !!worker.autoReview?.enabled;
  const autoReviewRecoveryBlocked = hasUnresolvedCiAdmissionRecovery(worker, workers);
  const reviews = workers.filter(candidate => worker.kind === "issue" && candidate.kind === "review" && candidate.number === worker.changeNumber &&
    candidate.repository.provider === worker.repository.provider && candidate.repository.apiUrl === worker.repository.apiUrl && candidate.repository.projectPath === worker.repository.projectPath);
  const reviewRunning = reviews.some(review => ["starting", "running"].includes(review.status));
  const canPause = !!worker.modelCapacityRecovery?.retryAt || ["starting", "running", "awaiting_publication", "awaiting_merge"].includes(worker.status) || (worker.status === "awaiting_review" && automaticReview);
  const recoverPublication = canRecoverPublication(worker) && !reviewRunning;
  const completedRewrite = completedRewriteSelection(worker);
  const recoverRewrite = completedRewrite && reviews.every(review => review.status === "completed" &&
    (!review.draft || !["posting", "post_failed"].includes(review.draft.status)));
  const canResume = !recoverPublication && !completedRewrite && !reviewRunning && !worker.completion?.continuationRequired && ["paused", "failed", "stopped", "cleanup_failed", "awaiting_review", "awaiting_merge"].includes(worker.status);
  const pendingPublication = worker.pendingPublication;
  const reportedHandoff = worker.completion?.report?.kind === "issue" && worker.completion.report.handoff?.status === "ready"
    ? worker.completion.report.handoff : undefined;
  const handoff = pendingPublication?.handoff ?? reportedHandoff;
  const retainedFiles = worker.retainedWorkspace ?? (!["starting", "running"].includes(worker.status) && worker.worktreePath && handoff?.retainedPaths.length
    ? { worktreePath: worker.worktreePath, retainedPaths: handoff.retainedPaths } : undefined);
  const uncertainReply = worker.kind === "issue" && ["paused", "failed", "stopped", "cleanup_failed"].includes(worker.status) && pendingPublication?.headSha && pendingPublication.replyingToDiscussionId
    ? pendingPublication.report.discussionReplies.find(reply => reply.discussionId === pendingPublication.replyingToDiscussionId)
    : undefined;
  const canSync = worker.kind === "issue" && !!worker.changeNumber && !!worker.headSha && !worker.pendingPublication && !worker.mergeAttempted && !worker.completion?.continuationRequired &&
    ["paused", "failed", "stopped", "awaiting_review", "awaiting_merge"].includes(worker.status) && !reviewRunning &&
    !reviews.some(review => review.draft && ["posting", "post_failed"].includes(review.draft.status));
  const conflict = worker.kind === "issue" && worker.mergeConflict?.headSha === worker.headSha ? worker.mergeConflict : undefined;
  const canResolveConflicts = canSync && !!conflict?.targetHeadSha && !!worker.repositoryPath && !!worker.worktreePath && !!worker.branch &&
    !["creating", "uncertain"].includes(worker.publicationState ?? "") &&
    (!worker.rebaseRecovery || worker.rebaseRecovery.phase === "reviewing") &&
    !(worker.rebaseRecovery?.headSha === worker.headSha && worker.rebaseRecovery?.targetHeadSha === conflict.targetHeadSha) &&
    reviews.every(review => review.status === "completed");
  const canStop = ["starting", "running", "waiting_for_answer", "awaiting_publication", "awaiting_merge", "paused", "awaiting_review", "failed"].includes(worker.status);
  const progress = worker.providerRetryAt || worker.modelCapacityRecovery?.retryAt ? undefined : autoReviewProgress(worker);
  const providerIncident = worker.providerIncident ?? worker.completion?.turn?.providerIncident;
  const draft = archivedDraft ?? worker.draft;
  const card = <article className="forge-worker" aria-label={worker.batch ? `Batch worker ${worker.title}` : `${worker.kind} worker #${worker.number}`}>
    <div className="forge-worker-heading"><strong>{worker.batch ? "Batch" : `${worker.kind === "issue" ? "Issue" : "Review"} #${worker.number}`} · {worker.title}</strong>{!archivedDraft ? <span className={`forge-status forge-status-${worker.status}`}>{forgeWorkerStatusLabel(worker)}</span> : null}</div>
    <p className="forge-muted">{worker.repository.projectPath}{worker.branch ? ` · ${worker.branch}` : ""}</p>
    <WorkerUsageLine workerId={worker.id} />
    {!archivedDraft ? <ForgeBatchRecoveryPanel worker={worker} workers={workers} request={request} runAction={runAction} placement={placement} disabled={busy || controlling} /> : <BatchIssues worker={worker} />}
    {!archivedDraft && worker.activity ? <p role="status" className="forge-notice">{activityText(worker.activity)}</p> : null}
    {!archivedDraft && !worker.activity && busy ? <p role="status" className="forge-muted">Worker action pending. Waiting for Forge to report its phase.</p> : null}
    {!archivedDraft && worker.error && worker.status !== "awaiting_publication" ? <p role="alert" className="forge-notice">{worker.error}</p> : null}
    {!archivedDraft && providerIncident ? <details open={!worker.providerIncidentResolvedByTurnId} aria-label="Provider incident">
      <summary>{worker.providerIncidentResolvedByTurnId ? "Resolved provider incident" : "Provider incident"}</summary>
      <ProviderIncidentDetails incident={providerIncident} />
      {worker.providerIncidentResolvedByTurnId ? <p>Provider recovery confirmed by native completion of turn <code>{worker.providerIncidentResolvedByTurnId}</code>. The failed attempt remains recorded.</p>
        : needsProviderAccessReview(providerIncident) ? <>
          <ProviderAccessGuidance />
          <p>After resolving access, use Resume to deliberately continue the same conversation with the saved model and account. A manual request does not establish provider acceptance. Recovery requires a subsequent successful native completion.</p>
          {["starting", "running"].includes(worker.status) ? <p role="status">Same-conversation resume requested. Waiting for native completion.</p> : null}
        </> : null}
    </details> : null}
    {!archivedDraft ? (["launch", "cleanup"] as const).map(phase => {
      const failure = worker.executionFailures?.[phase];
      const label = phase === "launch" ? "Launch failure" : "Cleanup failure";
      return failure ? <details key={phase} aria-label={label}>
        <summary>{label}</summary>
        <p><time dateTime={failure.occurredAt}>{new Date(failure.occurredAt).toLocaleString()}</time>{failure.attemptId ? <> · Attempt <code>{failure.attemptId}</code></> : null}</p>
        <ol>{failure.causes.map((cause, index) => <li key={index}>
          <code>{cause.type}{cause.code ? ` · ${cause.code}` : ""}</code>
          {cause.parent !== undefined ? cause.relation === "cleanup" ? " · Later cleanup failure" : ` · ${cause.relation === "aggregate" ? "Aggregate member" : "Cause"} of exception ${cause.parent + 1}` : null}
          {cause.frames?.length ? <ul>{cause.frames.map((frame, frameIndex) => <li key={frameIndex}><code>{frame.path}:{frame.line}:{frame.column}</code></li>)}</ul> : null}
        </li>)}</ol>
        {failure.truncated ? <p>The cause record was truncated.</p> : null}
      </details> : null;
    }) : null}
    {!archivedDraft && worker.completion?.continuationRequired ? <p role="status" className="forge-notice">{worker.completion.continuationRequired} Use Continue with message to finish the implementation and submit a new handoff.</p> : null}
    {!archivedDraft ? <SavedContinuations worker={worker} disabled={busy || controlling} onCancel={continuationId => void runAction(() => request("forge.worker.cancelContinuation", { id: worker.id, continuationId }))} /> : null}
    {!archivedDraft && retainedFiles ? <section aria-label="Retained working files">
      <p>{worker.retainedWorkspace ? "Forge kept the checkout and its uncommitted files at" : "Working files remain at"} <code>{retainedFiles.worktreePath}</code>.</p>
      {worker.retainedWorkspace?.reason ? <p role="status">{worker.retainedWorkspace.reason}</p> : null}
      {worker.retainedWorkspace ? <p>Copy the files you need from this checkout. Its Git index remains intact, including staged edits; Forge keeps this checkout available for recovery.</p>
        : <p>Copy any files you need from this checkout; staged edits are held in its Git index.</p>}
      <details><summary>Retained paths ({retainedFiles.retainedPaths.length})</summary><ul>{retainedFiles.retainedPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul></details>
    </section> : null}
    {!archivedDraft && worker.providerRetryAt ? <p role="status">Worker will retry automatically at <time dateTime={worker.providerRetryAt}>{new Date(worker.providerRetryAt).toLocaleString()}</time>.</p> : null}
    {!archivedDraft && worker.modelCapacityRecovery?.retryAt ? <p role="status">Waiting for model capacity. Automatic retry {worker.modelCapacityRecovery.retries + 1} of {MAX_FORGE_MODEL_CAPACITY_RETRIES} at <time dateTime={worker.modelCapacityRecovery.retryAt}>{new Date(worker.modelCapacityRecovery.retryAt).toLocaleString()}</time>.</p> : null}
    {!archivedDraft && worker.status === "awaiting_publication" ? <p role="status">{worker.error ?? `The commit was pushed. Waiting for ${worker.repository.provider === "github" ? "GitHub to confirm the pull" : "GitLab to confirm the merge"} request update; work continues automatically.`}</p> : null}
    {!archivedDraft && conflict ? <p role="status" className="forge-notice">Merge conflicts block this request. Rebase {conflict.headSha.slice(0, 8)} onto {worker.baseBranch} ({conflict.targetHeadSha.slice(0, 8)}) and resolve conflicts.</p> : null}
    {!archivedDraft ? <MergeQueueStatus worker={worker} workers={workers} /> : null}
    {!archivedDraft ? <ForgeCiAdmissionPanel worker={worker} disabled={busy || controlling} onRecover={(action, headSha, targetHeadSha) => void runAction(() => request("forge.worker.recoverCiAdmission", { id: worker.id, action, headSha, targetHeadSha }))} /> : null}
    {!archivedDraft && worker.ciRepair ? <CiRepairStatus worker={worker} disabled={busy} blocker={ciRepairBlocker} onContinue={() => void runAction(() => request("forge.worker.continue", {
      id: worker.id, message: "Continue CI repair using the current pinned failure evidence and actionable review findings.", ciRepair: true, ...placement,
    }))} /> : null}
    {!archivedDraft && progress ? <p role="status" className="forge-auto-review-status">{progress}</p> : !archivedDraft && !conflict && worker.status === "awaiting_review" ? <p role="status">Ready for review. Resume after feedback to address comments and check approval.</p> : null}
    {!archivedDraft && ["paused", "failed", "stopped", "cleanup_failed"].includes(worker.status) ? <DirectoryOwnershipRecovery key={worker.id}
      disabled={busy || controlling || reviewRunning}
      availability={async () => (await request<{ availability: DirectoryOwnershipAvailability }>("forge.worker.ownershipAvailability", { id: worker.id })).availability}
      preview={async () => (await request<{ preview: DirectoryOwnershipPreview }>("forge.worker.previewOwnership", { id: worker.id })).preview}
      reconcile={async input => { await request("forge.worker.reconcileOwnership", { id: worker.id, ...input }); }}
    /> : null}
    {!archivedDraft && uncertainReply ? <section aria-label="Uncertain discussion reply">
      <p className="forge-notice">Inspect the reply on the PR/MR. Omit it to continue publication without posting it again or resolving this thread. Then retry publication.</p>
      <p>Discussion: <code>{uncertainReply.discussionId}</code></p>
      <label className="forge-field">Uncertain reply body<textarea readOnly rows={4} value={uncertainReply.body} /></label>
      <ControlButton size="compact" disabled={busy || controlling} onClick={() => void runAction(() => request("forge.worker.omitDiscussionReply", {
        id: worker.id, discussionId: uncertainReply.discussionId, headSha: pendingPublication!.headSha, body: uncertainReply.body,
      }))}>Omit reply</ControlButton>
    </section> : null}
    {!archivedDraft && worker.publicationFailure ? <PublicationFailure failure={worker.publicationFailure} /> : null}
    {!archivedDraft && worker.completedRewrite ? <section aria-label="Completed rewrite recovery">
      <p><strong>Completed rewrite recovery</strong> · {worker.completedRewrite.phase}</p>
      <p>Original published commit: <code>{worker.completedRewrite.previousHeadSha}</code></p>
      <p>Completed commit: <code>{worker.completedRewrite.headSha}</code></p>
      {worker.completedRewrite.phase === "retired"
        ? <p>The issue closed and this rewrite was retired. Recover any retained files from Saved evidence. Start a new worker if the issue reopens.</p>
        : <p>Forge preserves the completed report, validation and local files. Publication replaces only the unchanged original head on this owned branch. The new commit requires fresh Forge review and passing hosted CI.</p>}
      {worker.completedRewrite.phase === "publishing" ? <p role="status">Publication may have reached the remote. Reconcile the saved publication before authorizing further work.</p> : null}
      {recoverRewrite ? <ControlButton size="compact" disabled={busy || controlling} onClick={() => void runAction(() => request("forge.worker.recoverCompletedRewrite", {
        workerId: worker.id, attemptId: completedRewrite.attemptId,
        previousHeadSha: completedRewrite.previousHeadSha, headSha: completedRewrite.headSha, ...placement,
      }))}>{completedRewrite.phase === "publishing" ? "Reconcile rewrite publication" : "Publish completed rewrite"}</ControlButton> : null}
    </section> : null}
    {!archivedDraft && (recoverPublication || worker.publicationRecovery) ? <section aria-label="Publication recovery">
      <p><strong>Publication recovery</strong>{worker.publicationRecovery ? ` · ${worker.publicationRecovery.phase}` : ""}</p>
      <p>Check the saved repository, owned branch, target branch and pushed commit. Forge can adopt a matching request and continue publication without another implementation turn.</p>
      {worker.publicationRecovery ? <>
        <p>Checked: <time dateTime={worker.publicationRecovery.checkedAt}>{new Date(worker.publicationRecovery.checkedAt).toLocaleString()}</time></p>
        <p><code>{worker.publicationRecovery.headBranch}</code> → <code>{worker.publicationRecovery.baseBranch}</code> · <code>{worker.publicationRecovery.headSha}</code></p>
        {worker.publicationRecovery.phase === "absent" ? <p className="forge-notice">No matching request was visible at the last check. An empty result does not prove that the previous create request never reached the provider. Create request after check authorizes one new attempt after Forge checks again.</p> : null}
        {["dispatching", "uncertain"].includes(worker.publicationRecovery.phase) ? <p role="status">A recovery create attempt was recorded. Check publication again before deciding whether another attempt is needed.</p> : null}
      </> : null}
      <div className="forge-actions">
        {recoverPublication ? <ControlButton size="compact" disabled={busy || controlling} onClick={() => void runAction(() => request("forge.worker.recoverPublication", { id: worker.id, action: "reconcile", ...placement }))}><RefreshCw size={14} /> Check publication</ControlButton> : null}
        {recoverPublication && worker.publicationRecovery?.phase === "absent" ? <ControlButton size="compact" disabled={busy || controlling} onClick={() => void runAction(() => request("forge.worker.recoverPublication", { id: worker.id, action: "create", recoveryId: worker.publicationRecovery!.id, ...placement }))}>Create request after check</ControlButton> : null}
      </div>
    </section> : null}
    {!archivedDraft ? <div className="forge-actions">
      {canPause ? <ControlButton size="compact" disabled={controlling} onClick={() => void interruptWorker("pause")}><Pause size={14} /> Pause</ControlButton> : null}
      {canResume ? <ControlButton size="compact" disabled={busy} onClick={() => void runAction(() => request("forge.worker.resume", { id: worker.id, ...placement }))}><Play size={14} /> {worker.pendingPublication ? "Retry publication" : "Resume"}</ControlButton> : null}
      {!worker.retainedWorkspace && worker.status !== "waiting_for_answer" && (worker.kind === "review" || worker.status !== "completed") ? <ControlButton size="compact" disabled={busy} aria-expanded={continuing} onClick={() => continuation.setMessage(worker.id, continuing ? undefined : "")}><MessageSquare size={14} /> Continue with message</ControlButton> : null}
      {canSync ? <ControlButton size="compact" disabled={busy} onClick={() => void runAction(() => request("forge.worker.syncAndReview", { id: worker.id, ...placement }))}><RefreshCw size={14} /> Sync and re-review</ControlButton> : null}
      {canResolveConflicts ? <ControlButton size="compact" disabled={busy} onClick={() => void runAction(() => request("forge.worker.rebaseAndResolve", { id: worker.id, ...placement }))}><RefreshCw size={14} /> Rebase and resolve conflicts</ControlButton> : null}
      {canStop ? <ControlButton size="compact" disabled={controlling} onClick={() => void interruptWorker("stop")}><Square size={13} /> Stop</ControlButton> : null}
      {showAutoReview && worker.kind === "issue" && worker.status !== "completed" ? <AutoReviewToggle enabled={automaticReview} disabled={busy || autoReviewRecoveryBlocked} onChange={enabled => void runAction(() => request("forge.worker.autoReview", { id: worker.id, enabled, ...placement }))} /> : null}
      {onViewWorker ? <ControlButton size="compact" onClick={() => onViewWorker(worker.id)}><Terminal size={14} /> View worker</ControlButton> : null}
      {worker.changeUrl ? <a href={worker.changeUrl} target="_blank" rel="noreferrer">Open PR/MR <ExternalLink size={12} /></a> : null}
    </div> : null}
    {!archivedDraft && showAutoReview && worker.kind === "issue" && worker.status !== "completed" && autoReviewRecoveryBlocked ? <p className="forge-muted">Reconcile CI admission before changing auto review.</p> : null}
    {!archivedDraft && pendingPublication?.headSha ? <PublicationDiagnostics publication={pendingPublication} waiting={worker.status === "awaiting_publication"} /> : null}
    {!archivedDraft && continuing && worker.status !== "waiting_for_answer" ? <form aria-label="Continue worker with a message" onSubmit={event => { event.preventDefault(); void continueWorker(); }}>
      <p className="forge-muted">Continue this {worker.kind === "issue" ? "issue" : "review"} worker with additional instructions. This starts implementation work; Resume rechecks the existing loop.</p>
      {continuationBlocker ? <p role="status" className="forge-notice">{continuationBlocker}</p> : null}
      <label className="forge-field">Message to worker
        <textarea autoFocus required rows={4} maxLength={MAX_FORGE_CONTINUATION_MESSAGE_LENGTH} value={continuationMessage} disabled={busy} onChange={event => continuation.setMessage(worker.id, event.target.value)} />
      </label>
      <div className="forge-actions">
        <ControlButton type="submit" tone="primary" size="compact" disabled={busy || !!continuationBlocker || !continuationMessage.trim() || continuationMessage.length > MAX_FORGE_CONTINUATION_MESSAGE_LENGTH}>{busy ? "Continuing…" : "Send and continue"}</ControlButton>
        <ControlButton size="compact" disabled={busy} onClick={() => continuation.setMessage(worker.id)}>Cancel</ControlButton>
      </div>
    </form> : null}
    {draft ? <ReviewEditor key={draft.id} worker={worker} draft={draft} archived={!!archivedDraft} request={request} runAction={runAction} busy={busy} canSubmitReview={canSubmitReview} /> : null}
  </article>;
  if (!collapsible) return card;
  const comments = draft?.comments.length ?? 0;
  const status = draft?.status === "post_failed" ? "failed" : worker.status;
  const startedAt = reviewStartedAt({ worker, archivedDraft });
  return <details className="forge-worker-history">
    <summary>
      <strong>Review #{worker.number}</strong> · <time dateTime={startedAt}>{new Date(startedAt).toLocaleString()}</time>{!archivedDraft ? <> · <span className={`forge-status forge-status-${status}`}>{draft?.status === "post_failed" ? "post failed" : status.replaceAll("_", " ")}</span></> : null}
      {draft ? <span className="forge-muted"> · {draft.status === "posted" ? "Posted review" : "Suggested review"} · {comments} {comments === 1 ? "comment" : "comments"}</span> : null}
    </summary>
    {card}
  </details>;
}

function PublicationFailure({ failure }: { failure: NonNullable<ForgeWorker["publicationFailure"]> }) {
  const outcome = failure.dispatch === "not_started" ? "Request was not dispatched."
    : failure.dispatch === "rejected" ? `Provider rejected the request${failure.httpStatus ? ` · HTTP ${failure.httpStatus}` : ""}.`
    : `Write outcome unknown · ${failure.httpStatus ? `provider HTTP ${failure.httpStatus}` : "no provider HTTP response was recorded"}.`;
  return <section aria-label="Original publication failure">
    <p><strong>Original publication failure</strong></p>
    <p>{outcome}</p>
    <p>{failure.repository.provider} · {failure.repository.projectPath} · <code>{failure.repository.apiUrl}</code></p>
    <p>{failure.operation} · <code>{failure.method} {failure.path}</code> · {failure.phase} · {failure.failure}{failure.causeCodes.length ? ` · ${failure.causeCodes.join(", ")}` : ""}</p>
    <p><time dateTime={failure.occurredAt}>{new Date(failure.occurredAt).toLocaleString()}</time> · {failure.elapsedMs} ms</p>
  </section>;
}

function PublicationDiagnostics({ publication, waiting }: { publication: NonNullable<ForgeWorker["pendingPublication"]>; waiting: boolean }) {
  return <details className="forge-review" aria-label="Publication diagnostics">
    <summary>Publication diagnostics</summary>
    {publication.previousHeadSha ? <p>Previous head: <code>{publication.previousHeadSha}</code></p> : null}
    <p>Pushed head: <code>{publication.headSha}</code></p>
    {publication.confirmationStartedAt ? <p>Confirmation started: <time dateTime={publication.confirmationStartedAt}>{new Date(publication.confirmationStartedAt).toLocaleString()}</time></p> : null}
    {waiting && publication.nextConfirmationAt ? <p>Next automatic check: <time dateTime={publication.nextConfirmationAt}>{new Date(publication.nextConfirmationAt).toLocaleString()}</time></p> : null}
    {publication.confirmationObservations?.length ? <ol>
      {publication.confirmationObservations.map((observation, index) => <li key={index}>
        <time dateTime={observation.observedAt}>{new Date(observation.observedAt).toLocaleString()}</time> · {observation.source} · {observation.reason.replaceAll("_", " ")}
        {observation.heads.length ? <ul>{observation.heads.map((head, headIndex) => <li key={headIndex}>{head.source}: <code>{head.headSha}</code></li>)}</ul> : null}
      </li>)}
    </ol> : <p>No provider observations recorded yet.</p>}
  </details>;
}

function ReviewEditor({ worker, draft, archived, request, runAction, busy, canSubmitReview }: {
  worker: ForgeWorker;
  draft: ForgeReviewDraft;
  archived: boolean;
  request: Request;
  runAction: RunAction;
  busy: boolean;
  canSubmitReview: boolean;
}) {
  const [edit, setEdit] = useState<ReviewEdit>(() => ({ body: draft.body, event: draft.event, comments: draft.comments.map((comment) => ({ ...comment })) }));
  const [saved, setSaved] = useState(false);
  const locked = archived || busy || draft.status !== "draft";
  const valid = edit.body.length <= MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH && edit.comments.every((comment) => comment.body.trim() && (!comment.path || (Number.isSafeInteger(comment.line) && Number(comment.line) > 0))) && (edit.event !== "request_changes" || !!edit.body.trim()) && (!!edit.body.trim() || edit.comments.length > 0);
  function updateEdit(next: ReviewEdit) { setEdit(next); setSaved(false); }
  function updateComment(index: number, change: Partial<ForgeReviewComment>) {
    updateEdit({ ...edit, comments: edit.comments.map((comment, position) => position === index ? { ...comment, ...change } : comment) });
  }
  async function saveReview(submit: boolean) {
    const successful = await runAction(async () => {
      await request("forge.review.save", { id: worker.id, draftId: draft.id, ...edit });
      if (submit) await request("forge.review.submit", { id: worker.id, draftId: draft.id });
    });
    if (successful) setSaved(true);
  }
  return <details className="forge-review" open>
    <summary><MessageSquare size={14} /> {draft.status === "posted" ? "Posted review" : "Suggested review"} · {edit.comments.length} {edit.comments.length === 1 ? "comment" : "comments"}</summary>
    <fieldset disabled={locked}>
      <label className="forge-field">Review outcome<select value={edit.event} onChange={(event) => updateEdit({ ...edit, event: event.target.value as ReviewEdit["event"] })}><option value="comment">Comment</option><option value="request_changes">Request changes</option><option value="approve">Approve</option></select></label>
      <label className="forge-field">Review summary<textarea rows={3} maxLength={MAX_FORGE_REVIEW_DRAFT_BODY_LENGTH} value={edit.body} onChange={(event) => updateEdit({ ...edit, body: event.target.value })} /></label>
      {edit.comments.map((comment, index) => <div className="forge-draft-comment" key={index}>
        <div className="forge-comment-location">
          <label>File<input maxLength={4096} aria-label={`Comment ${index + 1} file`} value={comment.path ?? ""} onChange={(event) => updateComment(index, event.target.value ? { path: event.target.value } : { path: undefined, oldPath: undefined, line: undefined, side: undefined })} placeholder="General comment" /></label>
          <label>Line<input type="number" min={1} step={1} disabled={!comment.path} aria-label={`Comment ${index + 1} line`} value={comment.line ?? ""} onChange={(event) => updateComment(index, { line: event.target.value ? Number(event.target.value) : undefined })} /></label>
          <label>Side<select disabled={!comment.path} aria-label={`Comment ${index + 1} side`} value={comment.side ?? "RIGHT"} onChange={(event) => updateComment(index, { side: event.target.value as "LEFT" | "RIGHT" })}><option value="RIGHT">New</option><option value="LEFT">Old</option></select></label>
          <ControlButton size="compact" iconOnly aria-label={`Remove comment ${index + 1}`} title="Remove comment" onClick={() => updateEdit({ ...edit, comments: edit.comments.filter((_, position) => position !== index) })}><Trash2 size={14} /></ControlButton>
        </div>
        <label className="forge-field">Comment {index + 1}<textarea rows={3} maxLength={20_000} value={comment.body} onChange={(event) => updateComment(index, { body: event.target.value })} /></label>
      </div>)}
      <div className="forge-actions">
        <ControlButton size="compact" disabled={edit.comments.length >= 100} onClick={() => updateEdit({ ...edit, comments: [...edit.comments, { body: "" }] })}>Add comment</ControlButton>
        <ControlButton size="compact" disabled={!valid} onClick={() => void saveReview(false)}>Save draft</ControlButton>
        <ControlButton tone="primary" size="compact" disabled={!valid || !canSubmitReview} onClick={() => void saveReview(true)}>Submit review</ControlButton>
      </div>
    </fieldset>
    {archived ? <p className="forge-muted">Previous review · read-only</p> : null}
    {!valid && !locked ? <p className="forge-muted">Add a summary or comment, fill every comment body, and provide a positive whole line number for each file comment. Requested changes need a summary.</p> : null}
    {draft.status === "posted" ? <p role="status">Review posted.</p> : draft.status === "posting" ? <p role="status">Posting review…</p> : saved ? <p role="status">Draft saved.</p> : null}
    {draft.status === "post_failed" ? <p role="alert" className="forge-notice">Submission could be incomplete. Inspect the PR/MR for published comments before starting another review.</p> : null}
  </details>;
}

function ForgeComments({ comments }: { comments: ForgeComment[] }) {
  return <section className="forge-comments"><h4>Comments ({comments.length})</h4>{comments.map((comment) => <article key={comment.id}>
    <strong>{comment.author}</strong>{comment.path ? <span className="forge-muted"> · {comment.path}{comment.line ? `:${comment.line}` : ""}</span> : null}
    {comment.resolved !== undefined ? <span className="forge-muted"> · {comment.resolved ? "Resolved" : "Unresolved"}</span> : null}
    <p className="forge-prose">{comment.body}</p>
  </article>)}</section>;
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function isChangeRequest(item: ForgeIssueDetail | ForgeChangeRequest): item is ForgeChangeRequest { return "headSha" in item; }
