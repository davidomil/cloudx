# Lifecycle producer admission and settlement

## Status

This is a partial S2 source implementation for [#304](https://github.com/davidomil/cloudx/issues/304).
It does not authorize lifecycle adoption or issue an exclusive writer receipt.
The [release ADR](immutable-release-activation.md) retains the other replacement gates.

Close a domain to new producers before draining accepted calls. Preserve accepted
work and its original ownership records. Local idleness, a successful callback,
process-parent exit and elapsed time cannot establish writer release.

## Existing owners and producer inventory

This inventory follows the source at `9ef7944` and the admission changes in this
slice. Method names identify the boundary even when source line numbers change.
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
- `LifecycleDomainAdmission.run` captures a local call before its first asynchronous wait.
- `close` closes new local calls synchronously. It never aborts accepted work or releases a writer.
- `drain` joins accepted promises, including nested same-domain calls. It never certifies external effects.
- `snapshot` names the domain, owner instance, generation and closure attempt. These are volatile call-lifetime observations, not native execution or settlement receipts.
- Existing services retain their queues, state records, supervisors and locks. The admission object owns none of those resources.

`buildServer` binds Forge, Hardware and SessionStore to the same existing runtime
before startup. Ordinary composition without an opt-in lifecycle runtime retains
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

The service bindings do **not** cover every producer in the inventory. In
particular, raw plugin sessions, provider timers, direct ForgeRuntime/auxiliary
writers, Hardware monitor/context/secret writers, documentation, automation,
updates and cache collection still need owner integration. `WorkspaceCommandService`
also performs placement/publication after `prepareTab` returns; that complete
outer workspace command is not captured by the session admission object.

## State transitions and races

| Transition                                         | Required behavior                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Local open → accepted call                         | Reserve the call synchronously before running its callback.                                                             |
| Local open → closed                                | Mint one closure attempt. New calls fail before their callback runs.                                                    |
| Accepted call → nested call after close            | Permit it only while that same admission object's accepted context remains active.                                      |
| Accepted call → settled promise                    | Revoke the context. Delayed inherited callbacks cannot reuse it after closure.                                          |
| Different domain or runtime instance               | Do not inherit another admission object's accepted context. Closing one domain does not close another.                  |
| Global fence with active registered calls          | Refuse with 409 and domain/count blockers before changing admission. Accepted cross-domain continuations remain usable. |
| Global fence with idle registered calls            | Close all registered domains synchronously before any await. Cache one callback/fence attempt.                          |
| Callback fails or returns without writer authority | Keep admission draining. Never report `fenced`, reopen admission or replay the callback on duplicate requests.          |
| Process crash/restart                              | Do not adopt volatile call/closure observations as original effect or writer evidence.                                  |

An accepted Forge operation can later enter SessionStore. This slice has no
atomic reservation of its future cross-domain calls. Global closure therefore
refuses while any registered calls remain active. It does not create a shared
capability graph. An individual domain's closure also does not establish such
a reservation; callers must not use it to perform a cross-domain handoff.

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
