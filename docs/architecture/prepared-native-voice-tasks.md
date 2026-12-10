# Prepared native voice-context tasks

## Decision and current boundary

The parent approved the service-owner direction from `f5b586a` and corrected its
persistence design: **one existing ReleaseJournal transaction owns service intent,
dependencies and execution evidence**. SessionStore retains logical request and
cleanup ownership. InstallationOwner retains artifact/domain lease authority.
There is no second task store, sessions-format migration, per-window settings
workflow, new manager or new settlement authority.

The Codex voice-query source seam now supports an exact service owner, accepted/pending execution,
dispatch intent, original launch proof, quarantine and verified release. It is
not wired into production voice or app-server creation. Preserve enabled native
context with one request-owned resolve/admit → prepare → create → query → await
original finish/writer release lifetime. A bare global client or silent feature
removal does not meet that contract. Startup latency and behavior acceptance
remain unmeasured. Both prior app-server refusal probes remain red and preserved.

## Current capabilities and missing authority

| Boundary                                                                                                                                                                                                                     | Established capability and limit                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [VoiceController](../../apps/server/src/voice/VoiceController.ts), `processTranscript`; [server](../../apps/server/src/server.ts)                                                                                            | Manual, uploaded-audio and WebSocket requests name `activeTabId`. Caller cancellation exists; `context(activeTabId)` does not yet receive its identity/signal or prepared launch. Client layout text is untrusted.                                                                               |
| [SessionStore](../../apps/server/src/sessionStore.ts), `sessionInput`, `agentProvider`; [WorkspaceLayoutStore](../../apps/server/src/workspace/WorkspaceLayoutStore.ts), `findWindowForTab`                                  | The owner has tab/window state and stored initial agent selection. Public provider lookup alone can default to Codex and does not authorize an account. `PathPolicy` validates real-path allowance but returns the resolved expression; preparation must establish canonical directory identity. |
| [AgentAccountStore](../../apps/server/src/agents/AgentAccountStore.ts), `get`, `resolve`; [CodexTerminalPlugin](../../apps/server/src/plugins/CodexTerminalPlugin.ts), `codexAccount`                                        | Explicit account IDs exist. Missing IDs can select default/shared state; even lookup can import/persist native metadata. No service account/source authorization or credential-generation lease is supplied.                                                                                     |
| [CodexHomeOverlay](../../apps/server/src/rulesSkills/CodexHomeOverlay.ts); [CodexStateSources](../../apps/server/src/plugins/CodexStateSources.ts); [AgentLaunchRecords](../../apps/server/src/agents/AgentLaunchRecords.ts) | Existing preparation combines settings and materializes state before its tab callback. `shared` source identity and diagnostic digests do not prove storage compatibility, settings approval or account authorization.                                                                           |
| [Provider state](../../scripts/release/provider-state.mjs); [InstallationOwner](../../scripts/release/release-owner.mjs)                                                                                                     | Service admission requires explicit references matching the approved selected provider policy and complete installed closure. The same journal holds intent, pending/live lease, counters and original proof references. These prototype ports are not deployed authority.                       |
| [Original helper](../../apps/server/helpers/terminal-supervisor.py); [TerminalSupervisor](../../apps/server/src/terminal/TerminalSupervisor.ts)                                                                              | Exact service tuples and original ready/complete receipts use strict `execution-json-v3`. Descendant completion remains distinct from writer/effect release. The wired candidate authority still proves installation preparation, not production voice settlement.                               |

## Explicit request selection

1. Resolve the supplied tab through server state, or the server's active tab when
   omitted. Find its actual window and validate canonical cwd/directory identity.
   Missing, closed, moved or ambiguous targets refuse. Keep host/origin and
   allowed-root checks. Do not query all history or substitute server cwd.
2. Resolve the actual stored `agent.accountId` through the existing session/account
   owner. Require an explicit authorized Codex account/source reference. A missing
   historical account selection cannot become a default account. A non-Codex tab
   supplies cwd, but does not supply a Codex account authorization.
3. Read the existing approved installation/provider selection. Pass its explicit
   domain/runtime references; service admission checks that they still match the
   selected prepared lease. Its exact approved manifest determines the native,
   adapter/helper closure. Do not add a manual runtime choice for each window or
   silently choose another compatible historical runtime.
4. Require the authorized account/source/domain relationship, credential revision,
   storage coexistence approval and effective settings policy. Credentials home
   and native history domain remain separate. Do not inherit ambient
   `CODEX_HOME`, select a newest binary, migrate/copy history or substitute account.
   The approved bundle must order shared config, selected profile, launch
   defaults/trust, generated rules/skills, native overrides and every discovered
   project/environment/admin input. Freeze content references and precedence,
   including cwd/HOME skill discovery. Unknown layers refuse before preparation.
5. Freeze input before the first await. Revalidate the actual lifecycle instance,
   generation and selected policy at admission/dispatch. Retained clients cannot
   cross requests, accounts, workspaces or owners. Generated configuration must
   enforce approved roots after shell/config resolution; a later config read
   cannot retroactively approve startup writes.

The unresolved integration field is an **authorized account/source-to-domain
binding with its credential/policy revision**. Stored `agent.accountId`, account
home, `sourceId: shared`, and `accountPolicyDigest` do not supply that relationship.
Its readers are SessionStore's stored selection, AgentAccountStore, native
preparation and provider admission; its authority must come from those existing
owners. No new config key, account default, grant UI, public API or migration is
implemented or selected here. Resolve this missing authority before proposing a
minimal API delta. Missing authority must refuse before account imports,
materialization or spawn; do not wire a fake or always-failing voice adapter to
claim successful integration.

## Exact owner and responsibilities

The accepted identity uses this exact service tuple:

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

IDs are lower-case UUID text. Generation uses the existing
`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$` bound. Unknown keys refuse. The trusted
session owner assigns genuine task/request IDs, including internal callers with
no trace ID; lifecycle identity comes from the existing runtime. Admission and
receipt revisions remain separate. Original execution ID, boot ID and PID
namespace bind supervision. Keep the 3,072-byte execution and 4,096-byte settlement
scope limits.

| Owner/port                                              | Responsibility                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SessionStore / future `withPreparedNativeTask` boundary | Own the request, actual asynchronous work, child work, signal and awaited cleanup. Pass the limited query callback; do not let a client/process escape or fabricate a tab. This entrypoint remains an integration gate.                                                           |
| InstallationOwner service methods                       | Validate the existing lifecycle owner at accept/dispatch, inspect installed complete dependencies inside the journal transaction, and persist intent/proofs/settlement through the existing provider helpers. Original settlement/recovery remains callable after ingress closes. |
| Provider service-query helpers                          | Require explicit account/source/policy/configuration/domain/runtime and exact `thread/list` cwd/limit 10. Bind immutable scope to the lease; update original execution counters and consumed proof records without conversation/resume bindings.                                  |
| Prepared native launch / original supervisor            | Carry a service owner and durable preparation/non-dispatch callbacks without mandatory tab ID. Validate and snapshot exact owner identity in original receipts. Existing Forge/tab launch callbacks retain their genuine types and identity.                                      |
| Existing launch/settlement authorities                  | Read original process and writer/effect receipts. Branded fixture proofs establish only tested fixture behavior. Production service adapters and account/source approval are still absent.                                                                                        |

Real tab/Forge launches share the prepared-native boundary with their own owner
and callbacks. Forge preparation registers its original execution, saves its
conversation binding and finishes its original cleanup. A voice task never
borrows, replaces, resumes or replays that execution.

## One journal and original execution lifetime

Accept service intent and its planned execution/lease IDs atomically in the
existing lease collection. Store the immutable query/account/source/runtime
scope, complete dependency closure and admission revision together; increment the
domain execution counter in that transaction. No materialization or launch may
precede acceptance. Admission and artifact collection use the same authority.

Persist dispatch intent before the native call. A trusted original launch receipt
can promote only that dispatched execution from pending to live, preserving its
process/identity digests. A copied proof, wrong scope, receipt reuse or changed
revision refuses. A recovered launch receipt can add evidence to a quarantined
execution without reopening it. It cannot authorize a second dispatch.

Await original finish and owner-controlled cleanup. Cancellation preserves its
reason and stops further production; it does not release actual admitted work.
Local atomic domain reservations must cover the complete participating owners,
including account/source writers. Their real promise and unawaited children must
remain owned through cleanup. SessionStore/voice/client integration of that local
lifetime is still required; the durable record alone does not establish it.

Timeout, pipe closure, requested kill, PID exit or uncertain dispatch leaves the
original lease held. Quarantine closes that domain to new service tasks. Shutdown
must seal ingress, stop through the original owner and await original work. A
deadline cannot authorize release, replacement or replay. The existing positive
lifecycle writer fence remains unavailable.

Only the existing trusted settlement authority can attest original completion or
non-dispatch, admission closure, settled effects and writer release. Consume its
exact execution/revision proof, decrement the counter and delete the protected
lease in one transaction. Keep the original full service scope in the existing
consumed-settlement entry. Restart reconciliation reads only that exact original
entry/ref when the lease is absent; it never consumes twice or treats absence as
success. Generic conversation and lease APIs reject service owners so they cannot
bypass this path.

A fresh bounded generated view and durable receipt directory belong to the task.
Link only authorized credential/state references; never copy histories/models.
Require approved byte/inode/duration/output budgets, preserve RPC payload caps,
and retain uncertain original material. Retire only exact owned material after
verified settlement and directory-identity checks. Retain bounded failure evidence
independently of artifact leases. No retention deadline releases an unknown writer.

## Contract changes and remaining validation

| Contract                           | Source change and remaining gate                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepared launch / terminal receipt | `packages/plugin-api/src/index.ts`, original Python helper and TerminalSupervisor accept exact service ownership; service launch requires durable callbacks and no tab ID. Strict v3 pins cover runtime receipt readers. A v2 receipt no longer meets this candidate contract; no deployment is authorized. Real Forge/tab tuples remain unchanged; no protocol fallback or compatibility reader. Native/platform acceptance is pending. |
| Provider execution/proof           | `scripts/release/{provider-state,completion-proof}.{mjs,d.mts}` adds service-query scope/launch variants and exact lifecycle helpers. Settlement retains purpose `execution` and existing pending/live lease kinds. No conversation/resume binding is created.                                                                                                                                                                           |
| InstallationOwner                  | `scripts/release/release-owner.{mjs,d.mts}` exposes narrow accept/dispatch/launch/quarantine/complete/reconcile ports over the existing ReleaseJournal and ArtifactStore. No new journal collection/schema/session record or config migration. Production authority wiring is pending.                                                                                                                                                   |
| Durable reconciliation             | Existing consumed-settlement records hold original service scope and execution settlement. Metadata reuse checks currently inspect retained service receipts/leases; cost grows with that metadata. No native/history traversal occurs. Bounded/indexed performance acceptance remains required.                                                                                                                                         |

| Evidence class / next change               | Coverage or required acceptance                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Temporary journal/artifact source fixtures | Actual ReleaseJournal/ArtifactStore admission, installed transitive closure, selection races, cancellation, collection serialization, original promotion, quarantine, exact release/reconciliation and failures before/after durable commits. These are not cross-process crash or supported-target proofs. |
| Original helper/supervisor source fixtures | Exact/malformed/foreign/old-generation tuples, ready/complete identity, precondition effects, strict v3 and genuine Forge/tab controls. Mocked helper/process fixtures do not prove real descendant or writer settlement.                                                                                   |
| Actual voice/client integration            | Manual/audio/WebSocket factories, explicit/missing/mismatched account, non-Codex target, moved/closed cwd, constructor-default effects, standalone initialize/request/create/send, foreign/closed/expired scopes and zero precondition effects remain required.                                             |
| Actual asynchronous ownership              | Nested/unawaited children, original abort/pre-abort, parent returns first, duplicate cleanup, shutdown after ingress closure, timeout/pipe/kill versus original-tree/writer proof and crash/restart without replay remain required through real consumers.                                                  |
| Native/storage/platform and experience     | Pinned native/adapter/settings matrix, account/root isolation, compatible writers, no goal/turn/accounting changes, supported Node22/systemd257+/ext4/XFS faults, budgets and measured cold/warm latency remain unverified. No private SQLite edits or history-copy fallback.                               |

The source seam does not complete S2c or #304. S1 supported-target acceptance,
remaining S2 owners and original-tree/writer/remote/Python/cross-process proofs,
S3–S8 and explicit production lifecycle adoption/cutover/deployment approval remain.
