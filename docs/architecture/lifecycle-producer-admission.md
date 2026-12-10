# Lifecycle producer admission and settlement

## Status

This is a partial S2/S2b source implementation for [#304](https://github.com/davidomil/cloudx/issues/304).
It does not authorize lifecycle adoption or issue an exclusive writer receipt.
The [release ADR](immutable-release-activation.md) retains the other replacement gates.

Close a domain to new producers before draining accepted calls. Preserve accepted
work and its original ownership records. Local idleness, a successful callback,
process-parent exit and elapsed time cannot establish writer release.

## Existing owners and producer inventory

This inventory follows the original source at `9ef7944` and the S2, S2-F1 and
S2b admission changes in this branch. Method names identify the boundary even when source line numbers change.
There is no separate `LifecycleRegistry` or `LocalLifecycleHost` in this source.

| Producer                          | Existing caller and owner                                                                                                                                                                         | Writer or effect boundary                                                                                                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forge startup and polling         | `server.buildServer` → `ForgeWorkflowService.dashboard/start/schedulePoll/pollJob`                                                                                                                | Initial load acquires the workflow writer and reconciles saved work. Polls can launch workers, advance review/merge queues and complete publication.                                                      |
| Forge direct actions              | `ForgePlugin` and automation hooks → `workerAction/exclusive`; human/cooperation delivery → `continueHumanRequest/continueWorker`                                                                 | Start, review, resume, continuation, CI repair, branch rebase and publication share workflow ownership. HTTP admission alone does not reach these calls.                                                  |
| Forge review/publication/CI       | `markReview/respondToReview/postDraft/createPublication/mergePublishedIssue/recoverCiAdmission/recoverCiTransport`                                                                                | Provider review, reply, resolution, create-request, merge and rerun effects need their exact repository/head/target/run/discussion receipts. Existing intents and uncertain states must remain protected. |
| Forge repair and collection       | `reconcileCompletedMerges/reconcileResourceCleanup/discardCompletedWorkspace`, snapshot recovery and ownership reconciliation                                                                     | Some runtime I/O precedes the final workflow transaction. The updater also calls merge reconciliation directly.                                                                                           |
| Forge auxiliary writers           | `ForgeRuntime.serialize`, `ForgeWorkerReports`, `ForgeDisposableResources.serial`, `ForgeArchiveRetirement`, `ForgeConnectionService`                                                             | Workspace/tab/turn/history records, reports, evidence, resource reconciliation, retirement and credentials have writers beyond the workflow flock. Direct runtime APIs remain independently callable.     |
| Hardware requests and preparation | Routes/plugins → `HardwareService.execute`; reserve persists before `launch` registers a task                                                                                                     | The outer producer must remain admitted across the persisted-reservation-to-dispatch interval. Lanes and completion persistence remain owned after the initial response.                                  |
| Hardware background and recovery  | `checkScheduledStatuses`, `HardwareOwnerMonitor`, `HardwareHumanRequests`, execution-end callbacks                                                                                                | Scheduler checks, owner observations, recovery delivery and access cleanup can mutate state without an HTTP request. Capability and password/context files have separate writers.                         |
| Terminal/native launches          | `WorkspaceCommandService` → `SessionStore.restore/createTab/prepareTab/restartTab/recoverTab/switchAgent` → plugin/factory                                                                        | Broker/native supervisors own processes. Session state, launch context, provider bindings and complete runtime dependencies are separate responsibilities.                                                |
| Commands and prompts              | Terminal WebSocket, `SessionStore` actions/hooks/runtime-context/sibling handling, raw `getSession`, provider timers, `AgentExec`, `VoicePlanner`, `AppServerClient`, `coreHooks.runShellCommand` | Direct input and delayed Enter/prompt callbacks can start work after a request returns. Raw plugin/factory/transport access is not covered by a request hook.                                             |
| Documentation                     | Upload/import reservations, `DocumentationIngestQueue`, background enrichment, `DocumentationPlugin` direct mutations → `DocumentationClient`                                                     | Node queues do not cover Python imports/exports/campaigns that continue independently. The Python archive owns catalog/index/artifact persistence.                                                        |
| Automation and feedback           | `TriggerRegistry` → `AutomationService` claim/run queue → hooks/scripts/native execution; cooperation/human-request pollers                                                                       | Trigger events and claims persist before execution. Cancellation history does not prove all effects settled.                                                                                              |
| Updates and garbage collection    | `CloudxUpdateService`, `CodexUpdateService`, `ClaudeSettingsService`, `CodexLaunchCacheLifecycle`, installation `ReleaseOwner.collect`                                                            | Native/update subprocesses, cache timers and tab-removal callbacks are producers. The installation registry serializes its own leases/collection, not all native or lifecycle state.                      |
| Other domain writers              | Configuration/secrets, accounts, usage/identity callbacks, workspace/context persistence, cooperation, voice and plugin contributions                                                             | These owners also need explicit admission and release participation before a whole-lifecycle receipt is possible.                                                                                         |

The concrete source owners remain in their current modules:
[Forge](../../apps/server/src/forge/ForgeWorkflowService.ts),
[Hardware](../../apps/server/src/hardware/HardwareService.ts),
[sessions](../../apps/server/src/sessionStore.ts),
[documentation](../../apps/server/src/documentation/DocumentationIngestQueue.ts),
[automation](../../apps/server/src/automation/AutomationService.ts) and
[composition](../../apps/server/src/server.ts).

## Class and API responsibilities

- `LifecycleServer` checks the selected owner and private listener before composition.
- `LifecycleRuntime` owns selection, lifecycle admission and registered domain admission objects.
- `LifecycleRuntime.run(domains, operation)` requires exact registered domain
  instances from one owner. It does not register a missing domain.
- `LifecycleDomainAdmission.runAll` validates every participant before reserving
  one promise in every declared domain. The callback starts in a later microtask.
  `run` uses the same path for one domain.
- Each accepted call has its own active flag and pending promise. A separately
  registered child remains pending after its parent ends. Delayed inherited
  callbacks cannot borrow that child's authority.
- Closed-domain continuation requires the exact domain-local call in the shared
  context's contiguous active prefix. An expired inner context is a revocation
  boundary, including when a callback enters another open domain.
- `close` closes new local calls synchronously and preserves its first closure ID.
  It never aborts accepted work or releases a writer. Close, drain and global
  fence refuse from accepted context before changing admission, including when
  a captured ancestor call is still active.
- `drain` joins accepted promises, including nested same-domain calls. It never certifies external effects.
- `snapshot` names the domain, owner instance, generation and closure attempt. These are volatile call-lifetime observations, not native execution or settlement receipts.
- Existing services retain their queues, state records, supervisors and locks. The admission object owns none of those resources.

`buildServer` reserves workspace, sessions, Forge and Hardware before its first
filesystem action. It binds the existing domain services before startup. Native
and auxiliary callables constructed by `buildServices` receive the same sessions
admission. Direct `buildServices` also checks admission before construction. Its asynchronous
startup contributions and other startup owners do not
constitute a whole-lifecycle startup protocol. Ordinary composition without an opt-in lifecycle runtime retains
its existing owner path. Binding a service after work begins or replacing its
binding is refused.

The implemented entrypoints are:

- Forge queued mutations and polling, plus outer direct-action paths that perform
  I/O or cancellation before a queue transaction. A loaded dashboard stays readable.
- Hardware `execute`, scheduled checks and accepted lane promises through their
  completion persistence. Closing admission does not call shutdown, abort tasks,
  close active access or release the Hardware writer.
- Session restore/create/prepare/restart, existing admitted recovery/action/hook/
  runtime-context/sibling operations and the explicit `writeInput` path used by
  the terminal WebSocket. Input names the socket's original session and refuses
  a replacement target, including a frame queued before replacement. Existing
  duplicate recovery promise identity is retained.

S2b additionally covers these concrete owners:

- `WorkspaceCommandService` reserves workspace and sessions before queueing tab
  creation and template application, and before window metadata updates or
  retirement. Metadata and retirement retain their existing store serialization;
  they do not enter the tab-creation queue.
  The scope includes preparation, placement, publication, rollback and replaced
  tab cleanup. The existing HTTP and metadata hook paths use this owner.
- `WorkspaceLayoutStore` gates its mutating operations before queueing, including
  `state`, which can reconcile and persist. Actual getters, `snapshot`, search
  and pure layout mapping remain available. `unregisterEmbeddedTab` remains
  derived cleanup for the existing disposer; it grants no new-work admission.
- `SessionStore` requires workspace admission when it has that dependency. Its
  metadata, publication, active-tab, directory cleanup, aggregate restart/context,
  close, plugin controls and retained app-hook/trigger entrypoints now check
  admission before their first effects. Void plugin controls report typed closure
  refusals without mutating or throwing out of retained terminal callbacks.
  The actual disposer keeps its private close path.
- `CodexTerminalPlugin` gates create, restore, recovery, native-recovery preparation,
  ownership reconciliation and agent switching before account, cache,
  materialization or terminal-factory effects. Its returned Codex sessions guard
  raw writes, resize, runtime-context changes and mutating actions. Delayed Enter
  submission registers a separate child before scheduling and remains pending
  until dispatch or explicit suppression during cleanup. Timer expiry is not a
  native-process or remote-effect receipt. Read-only command details, readiness
  and snapshots remain available.
- Bound `createAgentExec` and `runCodexExec` refuse before provider dispatch or
  temporary-directory creation. The composed `AppServerContextProvider` reserves
  workspace and sessions before context collection or lazy client creation.
  Both normal and partial-service documentation runner construction receive the
  native admission binding. This does not cover archive/Python operations.

The service bindings do **not** cover every producer in the inventory. Explicit
remaining ingresses include direct StandardTerminal and account-login plugins;
returned delegated Claude raw sessions; provider usage, conversation/fork
observations and standalone materialization; standalone app-server clients and
transports; automation's separate native runners and shell hooks; readiness and
configuration probes; broker/PTY/supervisor ownership; direct ForgeRuntime,
report/resource/archive/connection auxiliaries; Hardware monitor/context/password
and human-request writers; documentation/Python archive; updater/GC, configuration,
accounts, usage, rules/skills, cooperation and other startup contributions.
Account list/get/resolve can persist imported state and are not inherently
read-only. `SessionStore.snapshot` can reconcile workspace state and is also not
an unconditional read-only getter. No missing owner is represented as bound.

## S2c decision gate: prepared app-server ownership

S2c implementation is paused at the creation contract. The bound voice context
has workspace and sessions admission, but its default client has no prepared
native owner. Adding a guard to that client would not establish process ownership.
No S2c producer binding is implemented by this decision record.

The actual construction and cleanup graph is:

| Existing class or caller                     | Boundary that must be preserved                                                                                                                                                                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AppServerClient`                            | Its default constructor argument constructs `StdioAppServerTransport`, which spawns before the client constructor body. Late binding cannot protect that effect. Requests retain local response waiters; the 15-second timeout rejects the waiter without establishing native settlement.   |
| `OwnedAppServerTransport`                    | `create` accesses the helper, calls `prepareExecution`, prepares a receipt directory, spawns and waits for supervisor readiness. Admission must precede that entire sequence. `finish`, `terminate` and `close` remain owner-controlled cleanup.                                            |
| `AppServerContextProvider` and `server.ts`   | The real voice factory is synchronous and creates a bare default client. It supplies no prepared launch, native state/account policy, working-directory policy or execution ownership callbacks.                                                                                            |
| `CodexTerminalPlugin`                        | Its tab preparation supplies the existing `PreparedAgentLaunch`, including the resolved native command, environment and working directory. A voice context has no equivalent tab preparation at its current factory.                                                                        |
| `ForgeRuntime` and `ForgeReviewConversation` | Forge adds original execution/no-dispatch callbacks to that prepared launch. Conversation preparation validates its source, creates the transport/client, performs RPCs and binding saves, then finishes and terminates through the existing owner. Its standalone ingress remains unbound. |
| `TerminalSupervisor`                         | The existing helper owns the original descendant protocol. A requested kill, disconnected pipe or local process exit cannot replace that protocol or supply a domain/generation-bound writer receipt.                                                                                       |

These boundaries are in the existing
[client](../../apps/server/src/appServer/AppServerClient.ts),
[transport](../../apps/server/src/appServer/OwnedAppServerTransport.ts),
[voice composition](../../apps/server/src/server.ts),
[native preparation](../../apps/server/src/plugins/CodexTerminalPlugin.ts) and
[Forge preparation](../../apps/server/src/forge/ForgeReviewConversation.ts).

A Node 25 source fixture at `6d4efa4` replaces every process launch with an
in-memory stream fixture. The bound context still invokes the bare default launch.
After that context returns and both domains close, its retained client still
accepts a direct RPC and writes to the synthetic transport. Both expected refusal
assertions fail. This proves the local coverage gap; it does not measure native
process, remote effect or writer settlement.

The service-owned, request-scoped contract and its source seam are specified in
[Prepared native voice-context tasks](prepared-native-voice-tasks.md). It requires
an explicitly authorized account/domain/runtime/settings selection and original
execution/settlement ownership through the existing session/native owner. The
parent approved a single ReleaseJournal service-intent/lease record; per-window
settings and a second session task store are excluded. Production voice/client
integration and original writer authority remain pending. Enabled context must
remain functional when its required authority exists; silently disabling it
or retaining an unowned global process is not the proposed solution.

The service owner/helper/journal source seam does not replace the existing
producer behavior. Direct client and transport admission, successful bound
factory composition and standalone Forge
preparation remain unfinished. Subsequent tests must cover their first effects,
independent child lifetimes, original cancellation, expired-context refusal and
cleanup after ingress closes. Returned objects, request timeout and local idleness
remain insufficient for positive writer fencing. This cohort extends the
original helper's strict v3 and existing release execution/proof records. It adds
no second task store, manager or containment backend.

## State transitions and races

| Transition                                            | Required behavior                                                                                                       |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Local open → accepted call                            | Reserve the call synchronously before running its callback.                                                             |
| Local open → closed                                   | Mint one closure attempt. New calls fail before their callback runs.                                                    |
| Accepted call → nested call after close               | Permit it only while that same admission object's accepted context remains active.                                      |
| Accepted call → settled promise                       | Revoke the context. Delayed inherited callbacks cannot reuse it after closure.                                          |
| Atomic scope with a closed, missing or foreign domain | Refuse before registration and callback execution; no participant gains a partial reservation.                          |
| Close/drain inside accepted context                   | Refuse before changing any domain; never wait for the caller itself.                                                    |
| Different domain or runtime instance                  | Do not inherit another admission object's accepted context. Closing one domain does not close another.                  |
| Global fence with active registered calls             | Refuse with 409 and domain/count blockers before changing admission. Accepted cross-domain continuations remain usable. |
| Global fence with idle registered calls               | Close all registered domains synchronously before any await. Cache one callback/fence attempt.                          |
| Callback fails or returns without writer authority    | Keep admission draining. Never report `fenced`, reopen admission or replay the callback on duplicate requests.          |
| Process crash/restart                                 | Do not adopt volatile call/closure observations as original effect or writer evidence.                                  |

An outer operation reserves every domain it declares synchronously before its
first action or await. A closed, missing, foreign or duplicate participant refuses
without partial registration or callback execution. Accepted continuations can
enter their declared domains after closure while their own context remains active.
Callers must declare dependencies; a late join cannot retroactively protect effects
already performed. Existing Forge operations and other unconverted owners still
need their full dependency declarations before any earlier mutation.

Global closure still refuses while registered calls remain active. It leaves every
domain unchanged on that refusal. Volatile operation counts, independent children,
cancelled waiters and unknown outcomes do not become durable writer, process-tree
or remote-effect settlement. Cross-process crash/reconcile protocols remain absent.

The legacy `settle(): Promise<void>` callback can still perform its local
settlement step. Its success is insufficient authority. The private fence control
now returns an unavailable-authority error instead of a positive fence result.
This changes the opt-in prototype contract; there is no compatibility fallback.

[Node 22.23.1 async context documentation](https://nodejs.org/download/release/v22.23.1/docs/api/async_context.html#asynclocalstoragerunstore-callback-args)
is the primary API reference for context propagation. The active-call flag revokes
the inherited context after the promise settles.
[Fastify 5.12 hooks](https://fastify.dev/docs/v5.12.x/Reference/Hooks/)
are the primary reference for request boundaries; background owners require
their own admission entrypoints. Tests run on the available Node 25.9.0 host;
these references do not establish supported Node 22 runtime acceptance.

## Original application request custody

`StableIngress` allocates a request ID, nonce and dependency lease before private
forwarding. It removes browser-supplied correlation headers. The private envelope
names the original ingress, operation, installation generation, web launch,
web generation, manifest, method and target. Installation and retained web
generations can differ. Web and lifecycle owners check the envelope against the
original noncreating journal view and their actual received request.

`ApplicationRequests` owns one bounded scope for each original received request.
`LifecycleDomainAdmission` registers the exact producer promise before its first
effect. Local joining includes nested producers and rollback after a child fails.
The first failure remains recorded, including `undefined`, `false` and `0`.
Expired inherited contexts cannot start work. Final joining rechecks the complete
original allocation. Neither a replacement request object nor another valid
allocation can complete it.

The lifecycle response hook joins local work before a fixed response. Progress
streams start while their original producers run; their local join continues
independently and is also awaited after response completion. Response errors and
cancellation remain unknown. If either hook producer cannot reserve capacity,
the original reservation owner records the refusal before returning its rejected
promise. Immediate and later local joins reject after accepted work finishes.
Its caller records that original failure, ends the progress queue and disposes
the abort scope once. It does not invoke or retry the hook. Admission observes
transport cancellation before awaiting selection and rechecks current flags
before entering the request scope. An already canceled request cannot start new
workspace work or report a successful local join. These cases have regression
coverage through the actual server routes with inert supplied services; they do
not establish independent remote settlement. Workspace WebSocket custody owns
subscription factories and exact local state/send promises. Closing an attachment disposes its
subscriptions and joins those promises. Session, browser and reconnect ownership
remain independently retained.

API transport completion by itself checkpoints the ingress lease. It does not
delete that lease or return its allocation budget. Static asset transport retains its
existing complete-upload/complete-response retirement rule. Ingress close stops
admission synchronously, joins reservations and asynchronous HTTP checkpoints,
and refuses while original application or WebSocket allocations remain held.

The finite `POST /api/workspace/persist` exception uses the once-bound real
workspace owner. After its actual file write and cleanup, the original lifecycle
producer can offer completion. The original ingress owner checks the full
allocation and original role/endpoint before and after prepare and ACK, and
rechecks ownership inside both checkpoint and retirement transactions. Only that
genuine acknowledgement permits the exact lease and budget to retire.

Prepare joins pending work and validates the current original allocation before
classifying a request-local failure or unconverted obligation as retained. That
refusal returns no completion offer and keeps unrelated public admission open.
The response-facing join still rejects its first original error, including falsy
reasons. Journal, binding, ownership, private transport and ACK failures remain
errors; they are not converted to request-local refusals.

This remains a partial application completion-or-transfer protocol.
Independent native session/browser/remote settlement, remaining unconverted producers, crash reconciliation and
an authoritative complete writer handoff still need implementation. The bounded
retained allocations can exhaust admission; no timer or local response clears
them. `LifecycleRuntime.fence` still refuses unavailable writer authority. Managed
release artifacts must use the new private envelope together; no compatibility
reader or migration is supplied.

The [Node 22.23.1 HTTP reference](https://nodejs.org/download/release/v22.23.1/docs/api/http.html)
is authoritative for listener and transport events. The installed Fastify 5.12.5
source (`lib/reply.js`) confirms that `onSend` runs before stream piping. The
[Fastify hook reference](https://fastify.dev/docs/latest/Reference/Hooks/)
places `onResponse` after sending. These API facts do not prove remote receipt.

## Ordinary request completion and receiving custody

The existing `ApplicationRequests` owner now binds the actual
`WorkspaceCommandService` and `SessionStore` classes before startup. It calls
captured owner methods. Replacement methods cannot provide a completion offer.
Create, template application, action, window update and tab close keep their
existing command queue, publication, rollback and cleanup promises.
`SessionStateStore` reserves each actual saved-session write before enqueueing.
`TabContextService` reserves new writes and output batches before their effects.
Repeated callers join the same batch promise once per original request.

`SessionStore` reserves an allocation before directory, context or plugin factory
work. Its receiving dependency lease contains every component from the original
request. The actual session object, allocation, tab and lifecycle domains identify
the receiver. Receiving roots exist before publication or request retirement.
Dispatched, closed and uncertain allocations remain held when independent native
settlement is unavailable. The store admits at most512 such allocations. A
never-dispatched allocation can return capacity only after its actual local
cleanup and dependency cancellation complete.

The coordinated private completion envelope adds `ordinary-application` and a
bounded list of actual session or socket receiving allocations. The existing
`workspace-persist` envelope is unchanged. Prepare and ACK validate the live
original owner; ingress validates the complete receiving roots inside both
checkpoint and retirement transactions. Missing, partial, changed or lost ACK
keeps the original roots. There is no replay, compatibility reader or migration.
Session receiving references also carry the original tab and both lifecycle
domain owner/generation identities. All completion stages compare that complete
identity with the current durable lease; genuine additive root extension stays
allowed. This is a coordinated private wire change, with no older session-reference
reader.

`ApplicationWebSocket` owns local setup, bounded ordered controls, sends and
subscription disposal. Terminal input and resize validate the exact original
session. Output begins with an attached envelope and carries session allocation,
attachment, connection and sequence identities. Browser receivers reject stale
or discontinuous output and do not replay accepted input. Audio and local-web
continuations retain their independent ASR and upstream obligations. A local
send callback or socket close does not release browser or remote custody.
The terminal sender reserves each frame before it enters one ordered transmission
queue. After a preceding callback completes, it rechecks that frame's original
request, receiving identity and full roots before sending. Browser controls and
connected state require the current socket's validated attachment. Unvalidated
input is dropped. Terminal setup registers an acquired subscription's disposer
before replay preparation can fail. Voice failure handling joins one bounded
error notification inside its original operation while ordinary admission stays
failed. Restored direct readers prepare the actual session receiver before use;
those unconverted reads and their independent remote obligations remain held.

This source path still lacks an original browser document/lazy-asset retention
and routing contract. `WebGeneration` serves its configured asset root; it does
not allocate a document owner or route reconnects to an older manifest. Those
roots and the independent native, ASR, upstream, writer and global lifecycle
requirements remain open. Unit tests with DOM and inert transport collaborators
do not establish actual browser, native or platform continuity.

## Trustworthy writer settlement remains a separate gate

The installation registry's existing completion port requires the exact original
execution, attempt, resource/domain revision and generation binding. A positive
writer handoff also needs all four independent facts:

1. Every participating producer has closed admission.
2. Accepted effects have authoritative settled outcomes.
3. The original complete execution tree has ended or is authoritatively fenced.
4. Every participating exclusive writer has released ownership.

No new authority or positive writer receipt is supplied by this slice. S1
preparation receipts remain purpose-restricted. Unknown ownership protects its
actual domain and cannot become a completion claim.

Concrete missing authority boundaries are:

- Forge's original native supervisor receipts can prove their exact executions.
  Git/archive/helper parent exit or process-group cleanup lacks equivalent durable
  tree evidence. Some review/resolution effects also lack a saved per-effect intent.
- The workflow flock does not encompass every Forge auxiliary writer. Its release
  currently has no durable lifecycle-generation/domain-bound release receipt.
- Hardware provider bounding can return unknown while the provider promise
  continues. SSH exit, UART drain and local process-group cleanup do not prove
  remote descendant termination or exclusive remote writer release.
- The Python documentation service needs its own close/drain/release protocol.
  Node request completion cannot certify that independent archive writer.
- Session/native, automation, updater/GC and other state owners need complete
  producer coverage and original writer-release evidence. Shutdown abort/detach
  paths cannot substitute for that evidence.

These require explicit owner/protocol decisions and further implementation.
No migration, crash adoption, production service change or controller-admission
retry is part of this source slice. S2 and the whole replacement remain unfinished.
