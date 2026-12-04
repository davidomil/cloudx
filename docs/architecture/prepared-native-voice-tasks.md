# Prepared native voice-context tasks

## Decision requested

**Proposal only, based on `03637529`; implementation and contract changes need
review.** Use one service-owned native execution per voice-context request:
resolve and admit → prepare → create → query → await original completion and
writer release → retire owned material. Preserve enabled native voice context;
do not replace it with an empty result, a disabled feature or a retained global
client. Startup latency and behavior acceptance are unmeasured.

`SessionStore` remains the session/native lifecycle owner. Extend its preparation
boundary instead of adding a task manager, registry or helper. The installation
owner supplies approved runtime/domain capabilities and dependency leases; it
does not take over session logic. A service task has a real task ID, never a
manufactured UI tab, Forge worker or installation operation.

## Existing evidence and missing authority

| Current boundary | Established capability and limit |
| --- | --- |
| [VoiceController](../../apps/server/src/voice/VoiceController.ts), `processTranscript` | HTTP, uploaded audio and audio WebSocket requests supply `activeTabId`; caller cancellation exists, but `context(activeTabId)` does not receive it. Client layout text is untrusted. |
| [SessionStore](../../apps/server/src/sessionStore.ts), `buildVoiceContext`; [WorkspaceLayoutStore](../../apps/server/src/workspace/WorkspaceLayoutStore.ts), `findWindowForTab` | Server tab cwd/window lookup exists. `PathPolicy` validates real-path allowance but returns the resolved expression; task preparation must establish canonical directory identity. Client tab IDs and aggregated context do not establish native authorization. |
| [AgentAccountStore](../../apps/server/src/agents/AgentAccountStore.ts), `get`, `resolve` | An explicit account can be resolved. An omitted ID selects a default/first account; even lookup can import and persist native account metadata. No credential-generation lease is supplied. |
| [CodexTerminalPlugin](../../apps/server/src/plugins/CodexTerminalPlugin.ts), `codexAccount`, `materializeCodexTemplate` | Tab preparation resolves credentials, source and generated configuration. It permits shared/default state and performs effects before `prepareAgentSession`. It is not a strict service admission contract. |
| [CodexStateSources](../../apps/server/src/plugins/CodexStateSources.ts); [AgentLaunchRecords](../../apps/server/src/agents/AgentLaunchRecords.ts) | Source bindings currently identify `shared` filesystem state. Launch records contain bounded observations, including unobserved fields. Neither establishes a storage-compatibility domain or immutable native/adapter/settings approval. Snapshot verification is not that authority either. |
| [OwnedAppServerTransport](../../apps/server/src/appServer/OwnedAppServerTransport.ts); [TerminalSupervisor](../../apps/server/src/terminal/TerminalSupervisor.ts) | Existing creation and original descendant receipts can be reused. They do not supply remote-effect or exclusive writer release. |
| [Provider state](../../scripts/release/provider-state.d.mts); [release owner](../../scripts/release/release-owner.d.mts) | Prototype approval, scope and lease contracts exist. Production service launch/settlement adapters do not. The wired candidate authority accepts installation preparation, not voice execution. |

The two retained refusal probes remain red. No new producer implementation or
native test result is claimed here. Current artifact versions, diagnostic hashes,
account defaults, source paths or fake test authorities must not fill missing
approval fields.

## One explicit selection policy

1. Keep the current request surfaces. Resolve the supplied tab ID through server
   state, or use the server's active tab when it is omitted. Resolve its actual
   workspace window and validate its cwd through `PathPolicy` and directory
   identity checks. Missing, closed, moved or ambiguous targets refuse; do not
   query all native history or substitute the server cwd.
   Preserve host/origin checks. Client input names a target, never an account,
   path or proof; only operator configuration authority can change the grant.
2. Require an operator-approved **voice native-context grant for that window**.
   Proposed grant fields are `windowId`, `accountId`, `stateDomainId`, `runtimeId`
   and `policyRevision`. These are references to validated authorities, not
   arbitrary paths or caller-supplied proof digests. No grant is inferred from
   an existing default account, `voiceModel`, browser layout or global home.
3. Resolve that exact Codex account and its authorization/credential revision.
   A selected Codex tab's explicit account must agree; a missing historical
   selection or mismatch refuses instead of rebinding the tab. A non-Codex tab
   supplies cwd only; this configured Codex context does not represent its other
   provider/account. The grant authorizes this service query, not new actions.
4. Resolve the approved state domain and its canonical source/root identities,
   account-policy and configuration approval, and a compatible pinned native,
   adapter, helper and settings revision. Credentials home and native history
   domain are separate references. `sourceId: shared` alone is insufficient.
   Do not inherit ambient `CODEX_HOME`, select the newest binary, migrate/copy
   history or substitute another account/domain.
   The approved settings bundle must name its layers and precedence: shared
   config → selected profile → explicit launch defaults/trust and generated
   rules/skills → native overrides, plus every project, environment or admin
   input discovered by the pinned native runtime. Freeze content references,
   including cwd/HOME skill discovery, rather than rereading active preferences.
   [Current overlay preparation](../../apps/server/src/rulesSkills/CodexHomeOverlay.ts)
   combines these CloudX inputs; its digest does not authorize their policy.
   Unknown layers or unapproved precedence refuse before preparation.
5. Freeze the selection for this request and revalidate its revision and target
   identity before dispatch. A concurrent account switch, window move or runtime
   selection change cannot silently retarget it. Retained clients cannot cross
   requests, accounts, workspaces, generations or lifecycle instances.

No such grant or complete approval resolver is implemented today. Missing
authority must produce a specific native-context failure before account imports,
materialization or spawn. When this enabled component fails, do not silently feed
the planner a successful empty/disabled native context. Existing planner model,
action execution and accounting policy are outside this proposal.

## Owner tuple and ports

Acceptance freezes the admission identity below. Each authority supplies its own
validated values; no caller can construct an accepted handle from JSON.

Proposed exact service-owner shape:

```ts
type ServiceOwner = {
  kind: "service";
  serviceId: "voice-context";
  lifecycleInstanceId: UUID;
  lifecycleGeneration: Generation;
  taskId: UUID;
  voiceRequestId: UUID;
};
```

`UUID` means lower-case 36-character UUID text using the existing release
validator. `Generation` uses `LifecycleRuntime`'s
`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$` bound. Require exactly these keys and reject
unknown fields. The trusted session owner assigns task/request IDs, including
internal callers without today's optional trace ID. Bind the actual lifecycle
instance/generation; neither is an admission or receipt revision. Preserve the
existing 3,072-byte execution and 4,096-byte settlement-scope limits.

| Part | Required identity |
| --- | --- |
| Service owner | The exact shape above, issued by the trusted owner. |
| Request scope | Request surface, target tab/window IDs as context only, canonical cwd plus directory identity, and query scope `thread/list` with existing limit 10 and that cwd. |
| Native policy | Explicit account ID/credential revision, source/root identities, storage domain ID, coexistence approval ID, account-policy digest and effective settings revision/digest. |
| Runtime dependencies | Immutable release manifest, native/adapter/helper component digests and complete dependency closure; planned exact dependency lease IDs. |
| Execution intent | Planned original execution ID, boot ID, PID namespace and task-owned receipt location; expected authority/admission revision. |

Append acquired lease identities/revisions, created directory identities,
dispatch intent, observed original process start identity and ready/complete or
writer-settlement receipt references as evidence bound to that identity. These
observations are not fabricated at acceptance and cannot retarget the task.

Proposed internal responsibilities, not new services:

- `VoiceController` passes request identity, target and original composed signal
  to `AppServerContextProvider`. Its request owns completion through cleanup.
- `SessionStore.withPreparedNativeTask` is the proposed sole task entrypoint and
  owner of accepted work, durable task state and shutdown. It exposes a limited
  context-query callback, not an escaping client or process handle.
- The existing native preparation code supplies an opaque task-local prepared
  launch after authorization. Extract the common preparation boundary from
  `CodexTerminalPlugin`; do not invoke its UI tab creation to obtain it.
- Installation/provider authority ports resolve approved references, acquire
  exact component/domain leases and verify original launch/settlement receipts.
  These production adapters remain S2/S4 work. Candidate preparation receipts
  and launch diagnostics are not substitutes.
- `OwnedAppServerTransport` and `AppServerClient` consume that prepared handle.
  Their standalone create/initialize/request/send entrypoints must validate the
  same exact owner/generation/domain instances before their first effects.
  Move default constructor effects into admitted asynchronous creation. A late
  binding cannot retroactively admit a default-argument spawn.

Reserve all canonical participating domains atomically before the first action
or await. Workspace and sessions alone cannot cover account/source writers:
those owners must supply their actual admission or the task refuses. Do not
register ad hoc domains inside the task. Hold artifact and approved state-domain
leases before materialization; serialize their admission with collection.
Local runtime counts and durable dependency/writer leases remain distinct.

## Lifetime, cleanup and uncertainty

The session task is authoritative for request intent; the release journal is
authoritative for dependency leases. They do not share a transaction. First
persist accepted intent with planned lease/execution IDs, then acquire the exact
protected dependencies, then persist acquired lease identities/revisions. Do not
materialize or dispatch unless both records agree. Persist dispatch intent before
spawn. A task-only record requires original non-dispatch proof before retirement;
a lease-only record remains pinned and quarantined, never guessed disposable.
Recovery reconciles these exact records without recreating or replaying work.

Use a fresh bounded generated view and durable receipt directory owned by this
task. Link only authorized credential/state references; never copy history,
models or account stores.
Required approved budgets cover bytes, inodes, duration and output; absent budgets
refuse rather than using guessed defaults. Preserve current RPC payload limits.
Every writable native/config/plugin root must be covered by the approved domain.
Generate only the frozen approved settings and enforce their account/domain paths
after shell/config resolution. Native effective-config inspection before the
history query detects drift; it cannot retroactively approve startup writes.

Initialize, query and await `OwnedAppServerTransport.finish`, followed by existing
idempotent close/terminate cleanup. Verify the original helper's ready/complete
execution identity, then obtain the separate writer/effect settlement authority
before releasing leases or returning successful context. Voice context must not
start/resume a conversation, inject items, activate goals or dispatch turns.
Do not change usage/accounting or run paid model work in this context-query task.

Persist verified settlement receipt references in the task first. The lease
authority then consumes that exact proof and releases its lease; persist the
released task tombstone before retiring owned material. Recovery must match the
original consumed-settlement ledger entry to this lease/execution/revision,
without consuming it twice. This idempotent reconciliation is a proposed delta:
today `releaseLease` rejects a deleted lease and duplicate consumption refuses.
Artifact lease release does not replace separate writer/effect settlement.
Recovery never reissues the query. Failure to remove settled generated material
retains bounded evidence independently of released artifact leases. Uncertain
settlement keeps both ownership records protected.

Cancellation preserves the original reason and stops further query production.
A cancelled caller waiter may finish; the actual admitted operation and any
unawaited child remain owned through their real promises and cleanup. Ended
contexts cannot borrow an ancestor/child's authority. Cleanup remains callable
after ingress closes. Shutdown seals admission, requests owner-controlled stop
and awaits ownership; a deadline cannot authorize release or a replacement.

Timeout, pipe failure, requested kill, local PID exit and uncertain dispatch mean
**quarantined**, not settled. Keep the original task, view/receipt identities and
leases protected. Persist diagnostics without secrets; do not replay creation,
query, prompts, publication or cleanup against a new identity. Recovery consults
original receipts through the same owner. Unknown work remains held, including
across owner restart. The existing positive lifecycle writer fence stays
unavailable until the real adapters and supported-platform proofs exist.
Quarantine closes the affected resource to new tasks; repeated requests cannot
allocate more views while that ownership remains unknown.

Retire only exact task-owned generated material after verified settlement and
original directory-identity checks. Retain bounded failure evidence independently
of artifact leases; an unresolved owner protects its actual domain. No retention
deadline permits deleting uncertain original data or releasing a writer.

## Exact contract deltas requiring approval

| Proposed delta | Readers/writers and approval boundary |
| --- | --- |
| `ConfigService` adds typed `voiceNativeContexts` grants keyed by window ID to persisted `config.json` and config values/response. | `apps/server/src/configService.ts`, `packages/shared/src/index.ts`, `apps/server/src/server.ts` config routes, `apps/web/src/api.ts` and `apps/web/src/ui/SettingsDialog.tsx`. Local operator writes; native task resolver reads/revalidates. Current `voiceModel` cannot identify an authorized account/domain/runtime. No automatic adoption/default population is proposed. |
| `SessionStateStore` version 2 adds a `nativeTasks` collection to `sessions.json`, separate from saved UI sessions, under the same session owner. | `apps/server/src/workspace/SessionStateStore.ts` validation/save and `apps/server/src/sessionStore.ts` restore/persist/disposal/recovery must preserve both collections. A task stores immutable intent, appended evidence and `accepted`, `dispatch-intent`, `dispatched`, `settling`, `quarantined`, `settled` or `released` state. Current whole-snapshot saves cannot atomically update the release journal; use the ordering/reconciliation above. Existing version-1 records require an explicitly approved transition; no migration or compatibility reader is implemented here. Forge manifests remain Forge-owned. |
| A prepared native process launch can carry a service owner without mandatory `tabId`; terminal execution binding gains the exact service-owner variant above. | `packages/plugin-api/src/index.ts`, preparation in `apps/server/src/plugins/CodexTerminalPlugin.ts`, `apps/server/src/appServer/OwnedAppServerTransport.ts`, `apps/server/helpers/terminal-supervisor.py` `bind_execution`, and `apps/server/src/terminal/{TerminalSupervisor,TerminalSupervisorRuntime}.ts` must agree. The current pin is `execution-json-v2`; approve the coordinated owner amendment and version/matrix first. No parallel helper or protocol fallback is proposed; preserve genuine Forge tuple semantics. |
| Release execution/proof admission accepts service-query executions without creating a conversation/resume binding. | `scripts/release/{completion-proof,provider-state,release-owner}.{mjs,d.mts}` exact validators/types and existing `journal`/`indexed-records` lease readers require coordinated review. Current execution owners accept Forge/installation only; successful conversation-launch promotion requires conversation identity. Proposed scope: `Omit<ProviderLaunchScope, "conversationId"> & { kind: "service-query" }`. Its launch receipt retains current receipt/outcome/process/identity fields with this scope and no `conversationId`. Keep settlement purpose `execution`, pending/live lease kinds, approved domain/runtime closure and execution counts. The lease consumer uses `type: "service-query"` and current provider/domain/runtime/execution/account/policy fields without `conversationId`; `execution.owner` identifies the task. Existing owner admission/record/release ports validate these exact records, use the explicit grant rather than provider defaults, and never write conversation/resume bindings. Add the original-ledger reconciliation described above, not duplicate proof consumption. Only the original trusted adapter can promote/release them. |

These proposed records serve existing domain ownership and artifact retention;
they do not introduce another task registry/manager or settlement authority.
No public, persisted, native, helper, storage or compatibility delta is implemented
or approved by this document. No activation, legacy adoption or OS change follows.

Real tab and Forge launches share the extracted prepared-native boundary with
their genuine owner identities and callbacks. Forge still registers its own
preparation execution, saves its exact conversation binding and performs its
original finish/cleanup sequence. A voice task allocates its own execution and
never borrows, replaces, resumes or replays a live tab/Forge execution.

## Finite implementation and acceptance matrix

| Subsequent change | Distinguishing required evidence, not results obtained here |
| --- | --- |
| Controller/provider and selection (`VoiceController`, `AppServerContextProvider`, `server`, `SessionStore`, `ConfigService`, `PathPolicy`) | Actual manual/audio/WebSocket and factory paths; explicit/missing/mismatched account, non-Codex target, moved/closed window, canonical cwd, credential/policy revision races. Missing authority refuses before imports/materialization. Enabled context remains functional with valid authority. |
| Prepared launch and direct ingress (`CodexTerminalPlugin`, `AppServerClient`, `OwnedAppServerTransport`) | Constructor-default argument spy; standalone initialize/request/create/send; closed, foreign, missing and expired scopes; zero first effects on partial refusal; genuine getters usable. Preserve payload caps and original native arguments/protocols. |
| Local lifetime and shutdown (`LifecycleRuntime`/admission, `SessionStore`, `VoiceController`) | Nested/unawaited children, original caller abort and pre-abort, parent returns first, duplicate cleanup and shutdown after ingress close. Waiter timeout/cancellation never releases actual ownership. |
| Durable service identity and recovery (plugin API, original helper/supervisor, session state and release/provider proof readers) | Crash at each task/lease write and before/after dispatch or release; orphan task/lease reconciliation; missing/replaced receipts, wrong owner/generation/namespace, pipe/kill/local-exit ambiguity. Quarantine and held leases survive restart; no false writer fence or replay. Fake authorities prove only fixture behavior. |
| Existing tab/Forge consumers (`ForgeReviewConversation`, `ForgeRuntime`, native tab preparation) | Real factory and preparatory ingress retain original callback/binding-save/cleanup ownership. No UI tab fabrication, callback replacement, conversation substitution or duplicate execution. |
| Native/storage/platform approval | Pinned native+adapter/settings matrix, account/root isolation and compatible concurrent state writers; no goal activation, turn submission or context-query accounting changes; helper descendant faults and strict supported Node22/systemd257+/ext4/XFS containment. No private SQLite edits or history-copy fallback. |
| Budgets and experience | Measure cold/warm per-request create/query/finish latency, cancellation/shutdown wait, peak bytes/inodes/memory and retained quarantine material. Compare enabled voice-context content/behavior. Do not claim latency or universal seamlessness before measurement. |

The two old red probes and all previous evidence remain preserved and were not
rerun for this design. Whole #304 remains unfinished: S1 target-runtime acceptance,
other S2 owners and durable original-tree/writer/remote/Python/cross-process
proofs, S3–S8 and explicit production adoption/cutover approval are still required.
