# ADR: Immutable releases and generation activation

## Status and scope

**Approved for implementation and review; production activation is excluded.** The scoped continuation authorizes the breaking replacement in [\#304](https://github.com/davidomil/cloudx/issues/304). The isolated prototype below is implemented, but the complete replacement and its acceptance criteria remain unfinished. The focused snapshot repair in \#303 remains necessary while the current updater is in use.

The production graph was reconciled with main `204f890` for this continuation. The #304-specific design and prototype were recovered from `016fc1f88250c2a6948893e5d8b45bf87d8fb521`. No mixed-batch implementation was imported. Linked paths name the current owners; the new composition described below is opt-in and is not installed.

## Current dependency and writer graph

The table records the pre-cutover owners and call paths. The Settings source conversion below replaces its CloudX Settings path, but not the installed CLI or native-provider updaters.

| Caller                     | Path / owner                                                                                                                                                                                                                                                     | Writable boundary                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| CloudX Settings / CLI      | [CloudxUpdateRoutes](../../apps/server/src/system/CloudxUpdateRoutes.ts) → CloudxUpdateService → [SettingsUpdater](../../scripts/settings-update.mjs) ← [CLI](../../scripts/update-cloudx.mjs) → [ManagedUpdate / UpdateHost](../../scripts/managed-update.mjs). | Checkout, generated artifacts, units, profile and external archive recovery copies.                                |
| Codex Settings / installer | CodexUpdateService / [installer](../../scripts/install-cloudx.mjs) → [codex-updater](../../scripts/codex-updater.mjs) → [native verification](../../apps/server/src/plugins/CodexRuntimeVerification.ts).                                                        | Separate npm-prefix lock and selection file; isolated retained-state copies.                                       |
| Claude Settings            | ClaudeSettingsPlugin → [ClaudeSettingsService.updateCli](../../apps/server/src/agents/claude/ClaudeSettingsService.ts).                                                                                                                                          | Native channel updater owns mutation; post-update version check.                                                   |
| Web generation             | [server.ts](../../apps/server/src/server.ts) → sessions, Forge, Hardware, monitors and automation.                                                                                                                                                               | Startup and shutdown own domain lifecycles. A normal second server is not a passive candidate.                     |
| Terminal / native launch   | [broker protocol](../../apps/server/src/terminal/TerminalBrokerProtocol.ts) ← SessionStore / provider plugins; [launch records](../../apps/server/src/agents/AgentLaunchRecords.ts).                                                                             | Broker owns processes; provider owns native history; launch overlays and records do not establish complete leases. |

## Proposed ownership and local contracts

Use one small installation host outside the service groups it replaces. Settings and CLI submit the same idempotent operation ID to it. The host owns manifest resolution, missing-artifact installation, validation receipts, the activation journal and serialized dependency leases. Forge, Hardware, sessions and automation remain separate domain authorities in an independently versioned lifecycle service. Preserve the existing broker. Ordinary web/provider switches keep the lifecycle service running.

The following names describe proposed protocol responsibilities; the prototype implements only the subset described below. Negotiate a protocol version and capabilities before admission. Validate every serialized request, require the exact writer generation on mutations, preserve origin/path/secret controls, and return structured conflict or unsupported-contract errors.

- Installation: resolve approved manifest; prepare operation; read stage/diagnostic; promote expected generation; reconcile; collect unreferenced artifacts. Reject a competing operation instead of starting another owner.
- Lifecycle: inspect identity and ownership; admit a new execution; resume an exact conversation binding; attach to a broker session with an output cursor; read events; close admission and settle before owner replacement. Existing command, prompt, launch and publication receipts prevent replay.
- Lease registry: acquire live/resume dependency closure, commit conversation binding, observe process completion and release lease. Serialize these operations with collection. A lease includes native binary, adapter, Node/Python environment, bridge, helper imports, broker contract and required assets.
- A retained adapter must pass consumer/provider tests against every selectable lifecycle protocol it needs. Unsupported protocol replacement waits for work to settle or requires a disclosed maintenance boundary; retaining arbitrary old full-server trees is not the solution.
- Host self-upgrade uses a bootstrap process outside both host generations, one ownership lock, a journaled stop/release/start handoff and an observed successor identity. It uses the same exclusive authority; it cannot start a second installer daemon.

## Artifacts and alternatives

Propose a minimal digest store and one durable generation record. CI publishes exact CloudX/frontend/dependency/helper/broker/provider artifacts, settings/model capabilities, protocol/state contracts and per-platform validation/storage budgets. Resolve channels once. Verify provenance, digest, size and signatures where available before installation. Reuse unchanged components and models. Review vendor distribution terms before repackaging. Externally managed binaries stay external until explicit adoption. Managed artifacts must resist native self-update.

[Nix 2.33 profiles](https://nix.dev/manual/nix/2.33/package-management/profiles.html) provide immutable package locations, atomic generation selection and garbage-collection roots. [OCI v1.1.1 descriptors](https://github.com/opencontainers/image-spec/blob/v1.1.1/descriptor.md) provide digest/size references for reusable content. These are authoritative primary design references. Prefer their established identity/selection concepts with CI-built component archives; introducing Nix as an installation prerequisite or OCI process containment requires separate evidence of benefit. Neither artifact representation proves CloudX writer handoff or native data compatibility.

## Native domains, resume and retention

Keep runtime dependencies, persistent state domain, conversation binding and new-conversation default separate. Register legacy homes and launch-local databases in place. Derive historical versions only from trustworthy launch provenance; record unknown bindings as unresolved. Do not replace them with today’s default or erase native data in old launch paths. List conversations across registered domains and resume their exact binding.

A domain admits only an explicitly tested set of coexisting writers, settings overrides and account policies. Compatibility is not transitive. Compatible routine releases reuse a domain; incompatible versions receive a new domain only for new conversations. An old conversation retains its original domain and minimal usable runtime. Cross-domain migration requires a tested native operation; private SQLite edits and full-history clones are excluded. Enforce paths after shell/config resolution and cover transcripts, indexes, hooks, plugins, credentials and secondary databases. Externally writable homes have no exclusive-writer guarantee until ownership is resolved.

The [current Codex location contract](https://learn.chatgpt.com/docs/config-file/environment-variables) makes `sqlite_home` override `CODEX_SQLITE_HOME`; `CODEX_HOME` includes more than databases. The [app-server interface](https://learn.chatgpt.com/docs/app-server) exposes exact thread resume and paged history. These are authoritative current interface references, not a storage-compatibility certificate for 0.160.0/0.172.0 or other pinned releases. [Claude setup](https://code.claude.com/docs/en/setup) documents that custom launchers retain all installed versions and `DISABLE_AUTOUPDATER` leaves manual update commands available. Each supported binary still needs isolation/coexistence proof.

Rebind dormant conversations incrementally under a separate background budget. Under the shared admission/collection lock: confirm no live/pending execution, validate same-domain resume/account/policy compatibility, acquire the replacement lease, atomically commit the binding, then release the old resume lease. After a crash, preserve both leases until reconciliation proves the committed binding. Never rebind a live execution. Validate rollback compatibility after rebinding.

Report unavoidable retention as original bytes per state domain plus bytes of the distinct leased dependency closures. Report update peak extra bytes per filesystem as missing compressed artifacts + unpacking overlap + installed missing components + bounded fixtures + journal/headroom. These are accounting requirements, not measurements. Retention can exceed one runtime for incompatible history; compatible rebinding must eventually release obsolete code without a full-conversation sweep during activation.

## Activation, recovery and collection

Use resolve → install → verify → ready → commit generation → observe active → retire unused artifacts. Candidate checks use disposable homes, curated native history, synthetic local responses and explicit time/memory/I/O limits. They must not copy credentials, execute user hooks, use paid model work, write production state or traverse the whole history tree. Account/network availability is separate from local readiness. Passive web startup must be an explicit mode that cannot restore sessions, run migrations, publish Forge results or touch Hardware ownership.

Before promotion, recheck artifact identity, declared state/protocol contracts and ownership. Persist intent and the prepared dependency leases. The commit point is one durable compare-and-swap of the active generation and routing/ownership references. A stable endpoint routes new HTTP/WebSocket connections from this record. Existing sockets drain or reconnect with attachment/event cursors; retain their frontend assets and dependencies until leases end. A pointer alone does not replace a process.

Before commit, failure leaves the old generation selected. After commit, reconcile journal state with actual process, broker, lifecycle and routing receipts before reporting Active. Keep previous code pinned until identity, readiness and existing-terminal attachment checks finish. A failed post-commit observation remains unresolved until fencing proves one writer; it must not blindly replay work or claim rollback. Code rollback requires the declared current-state contract and uses a new activation transaction. Never restore an old profile over new work. After finalization and lease release, a later supported rollback may need to download code again.

Lifecycle/broker replacement closes admission, settles in-flight effects, fences the old writer and confirms lease release before the successor starts. Active Hardware or uncertain publication can keep that component waiting. Quiescent retained Forge evidence is not an activation lease. Collection roots are the active generation, unfinished operations and explicit live/resume leases. Confirm process completion before releasing a live lease; timeout is insufficient. Reconcile journals, then remove unreferenced code and failed-candidate scratch. Unknown ownership protects its own resource and produces repair details. Original state, projects, models and retained evidence are never installation garbage. Keep bounded structured diagnostics with the newest error and final result.

## Staged replacement and deletion inventory

Implementation for review is approved. Before production integration, prove provider domains and old-adapter/lifecycle protocols with supported binaries. Prototype preparation, passive startup, promotion, reattachment and lease collection before routing real updates through them. Extract lifecycle ownership in a disclosed stop-old-owner → confirm release → start-new-owner maintenance transition. Preserve projects, selected IDs, settings, secrets, Forge evidence/publication and Hardware claims. Inspect effective installation configuration and report conflicting overrides; do not require exact unit-file text.

Remove only after the replacement callers and one-time adoption pass their gates.

| Remove                                                                       | Current callers / migration boundary                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whole-profile snapshots, restoration and checkout/generated-artifact backups | [UpdateHost](../../scripts/managed-update.mjs), managed-update-store and managed-update-data; invoked by SettingsUpdater and CLI. Keep independent user backups.                                                                                                                                                    |
| Full-history Codex verification copies                                       | [CodexRuntimeVerification](../../apps/server/src/plugins/CodexRuntimeVerification.ts) → CodexStateCompatibility → Python snapshot helper; callers are CodexUpdateService and installer via codex-updater. Keep isolated bounded fixture checks.                                                                     |
| Integration transplanted into arbitrary old targets                          | [prepareManagedIntegration](../../scripts/managed-update-integration.mjs) and session/Forge/settings integration modules; called by UpdateHost.prepare and included by update-coordinator. Replace with declared component protocols.                                                                               |
| Parallel component selection / activation authorities                        | CloudxUpdateService → SettingsUpdater; install-cloudx/update-cloudx; Codex settings/installer → codex-updater; Claude settings → native update. Convert clients to the single operation owner before deleting engines.                                                                                              |
| Routine backup cleanup API/UI                                                | [CloudxUpdateRoutes](../../apps/server/src/system/CloudxUpdateRoutes.ts) / CloudxUpdateService → settings-update → UpdateBackupCleanup; [CloudxUpdatePanel](../../apps/web/src/ui/CloudxUpdatePanel.tsx) → BackupsPanel/API/shared contracts. Preserve already retained recovery evidence through its actual owner. |

Keep one bounded legacy importer and an explicit completion receipt. Adopt known artifact/runtime references and state in place, reject unresolved ownership, preserve recovery evidence, and disable old activation entry points once adoption commits. The legacy updater must not remain a permanent alternate path. Old arbitrary application targets are outside the new supported contract; this breaking boundary is approved for implementation and review only.

## Implementation under review

This is an unfinished replacement, not a deployable release. The actual CloudX Settings source now uses the installation host. Installed CLI, Codex and Claude update paths still require conversion. The running installation remains unchanged. Production activation and lifecycle adoption require a separate decision after the missing implementation and proof gates pass.

### Settings uses the installation host

[CloudxUpdateService](../../apps/server/src/system/CloudxUpdateService.ts) now submits one closed update request to the private Unix socket named by `CLOUDX_RELEASE_CONTROL_SOCKET`. The original host supplies that path to its lifecycle role. An absent configuration reports that updates are unavailable. It never invokes the checkout updater. The existing server-owned `/api/runtime` route still reports the runtime identity captured at startup.

The replacement `GET /api/system/update` and `POST /api/system/update` use the shared protocol 2 contract. Each command names an operation ID, expected generation and one channel or immutable manifest digest. This deliberately breaks the unshipped preview, channel mutation, backup and capacity API. No compatibility adapter is provided. The release CLI exposes the same host-owned update through `update` and read-only `updates` commands.

The host records automatic-update intent before preparation. It owns preparation, promotion, activation, observation and obsolete-code collection after the HTTP acknowledgement. A matching duplicate returns the existing operation without repeating effects or resolving a moved channel. Manual preparation cannot become automatic activation. Existing role ownership and handoff checks remain mandatory; this command does not supply missing production producers.

[Settings](../../apps/web/src/ui/CloudxUpdatePanel.tsx) shows the selected release, declared components, human-readable installed sizes, capabilities and operation diagnostics. Declared versions do not prove that every running session uses that version or that an account can access a model. The panel has no routine backup, trash or deletion controls. Retained recovery data is not discarded by removing those controls.

The browser saves workspace changes and its command identity before submission. Polling, checking status and remounting perform reads only. A lost acceptance reply stays visible as an unknown outcome. The browser reloads once only when its operation matches both the selected generation and an observed `active` operation. A committed pointer alone does not trigger a reload. Failed verification preserves the usable selection. Failed observation preserves the unresolved operation and protected code. Collection failure remains visible after observed activation; it does not trigger automatic command replay.

Controlled tests exercise the real signed catalog, artifact store, SQLite journal, installation owner, private HTTP handler and server routes. Validation and runtime observation are modeled in the background-update tests. These results do not establish native-provider, manager, installed-update or crash-recovery qualification.

### Indexed persistence and the commit point

The [release journal](../../scripts/release/journal.mjs) now stores #304 metadata in a private `registry.sqlite`. [Indexed records](../../scripts/release/indexed-records.mjs) load and save only the rows a reducer uses. Prepared manifests and dependency roots have separate indexes. Activation does not load the conversation binding table. State-map replacement and malformed record keys fail explicitly. Existing prototype JSON journals require explicit adoption; there is no silent importer or provider database migration.

The installation transaction uses a Linux abstract-socket authority and SQLite `BEGIN IMMEDIATE`. The transaction commits the generation, operation stage and protection roots together with `synchronous=FULL`. A killed transaction leaves its uncommitted changes invisible. A read view refuses to load new rows after its observed revision changes. Passive gateways use `readActive()`, which opens an existing registry read-only and never initializes it.

The [versioned Node 22.23.1 SQLite documentation](https://nodejs.org/download/release/v22.23.1/docs/api/sqlite.html) is the authoritative API reference. It labels this module as active development. This implementation was exercised on the available Node 25.9.0 host; supported Node 22 acceptance remains required. The registry test fills more than 16 MiB of synthetic binding metadata and checks zero binding-row reads during selection. This is metadata evidence, not a large-native-history performance result.

Operation diagnostics have a bounded tail and each persisted row has an 8 MiB ceiling. Status reads a bounded operation page and includes selected and unfinished operations. Operation/proof retention, aggregate metadata/WAL admission and incremental artifact collection still need a complete maintenance policy. The current collector must not be described as bounded background collection.

Ordinary checkpoint-write failures remove only their still-owned temporary file. Refused exact-owned unlink or uncertain path ownership preserves the file and can still accumulate temporaries across explicit failed attempts. This correction does not establish a total metadata-retention budget or crash-orphan adoption policy.

### Validation and completion authority

The [installation owner](../../scripts/release/release-owner.mjs) retains resolve/install/verify/ready/commit/observe stages. The S1 source slice adds [real host composition](../../scripts/release/host.mjs), a [contained validator](../../scripts/release/validation.mjs), a [preparation supervisor](../../scripts/release/candidate-supervisor.mjs) and one [system-manager adapter](../../scripts/release/systemd-candidate-manager.mjs). These classes are opt-in source for review. No installed client or service uses this factory yet.

Operation admission protects the complete manifest before artifact installation. The supervisor durably allocates an installation execution, and the owner attaches its allocation digest to the exact operation attempt before dispatch. Duplicate operation IDs reuse the original binding. A dispatch-intent record precedes the manager call; a lost reply cannot establish no-dispatch. Allocation directories have durable device/inode bindings and private, bounded evidence files. Missing, substituted or incomplete evidence keeps the operation held. Reconciliation finds original evidence internally; its public request accepts only `operationId`.

The execution identity is a breaking source contract: `kind: "forge"` requires actual worker/attempt/tab IDs; `kind: "installation"` requires an actual host-instance/operation/attempt binding. Both carry execution and boot IDs plus the authority's PID namespace. The supervisor separately records the candidate init's observed PID/mount/network/IPC namespaces, start identity, manager invocation and cgroup. Old or mixed ownership records receive no implicit conversion. They require explicit adoption before release.

The execution profile pins a self-contained, dependency-free root-filesystem digest and this exact trusted Python supervisor. It names finite wall, memory, process, CPU, fixture byte/inode, output and I/O budgets. The complete entrypoint/runtime closure is verified before manager dispatch. Every mount destination must already exist in the approved root, so preparation does not ask the manager to create directories in an immutable artifact. Zero scratch quotas are rejected: Linux documents that zero tmpfs byte/inode limits mean unlimited. [Kernel tmpfs documentation](https://docs.kernel.org/filesystems/tmpfs.html)

The candidate-validation backend requires an explicitly privileged preparation owner, systemd 257+, seccomp and cgroup-v2 CPU/memory/pids/I/O controllers. Artifact paths must use the system manager’s mount namespace and a directly accounted ext4/XFS device named in the trusted I/O profile; other filesystem layouts fail before dispatch. It does not escalate privileges itself. Private PID/network/IPC/device namespaces, a unique dynamic UID, read-only approved code, masked host paths and bounded writable scratch isolate the candidate. The trusted init attests applied isolation; the host verifies its observed process/namespaces, manager properties and cgroup limits before writing the execution permit. The candidate receives pipes for output and no authority descriptors. The init disables dumpability before running it. These are source checks, not demonstrated kernel denials. [systemd 257 execution contract](https://www.freedesktop.org/software/systemd/man/257/systemd.exec.html)

Original bootstrap placement is a separate authority. It selects the system manager
for effective UID0 or that same user's manager for a non-root UID. It pins this
identity at the first manager observation and rejects a changed UID. User-manager
commands use only the canonical private `/run/user/<uid>` directory and its owned
bus socket, not inherited bus addresses. Namespace observation resolves that
manager's unique D-Bus owner, UID and PID, then rechecks its process start and bus
owner. It does not require user access to root's PID1 namespace. Root placement
still requires the system-manager namespace. The passive original IPC child moves to
an independent `app.slice` scope for user placement or `system.slice` for root
placement. Invocation, process, namespace, membership and stop-scope checks remain
required. Manager failure has no alternate-manager retry. Inert I/O tests establish
these source decisions, not actual user-manager placement or systemd257 acceptance.
The privileged candidate companion and complete executable bootstrap continuation
remain unimplemented; user placement does not grant candidate validation authority.

The init reaps all candidate descendants before publishing final check results. It then waits while the host durably checkpoints resource counters and verifies that only the trusted init remains in the original cgroup. An exact finish acknowledgement permits init exit. Settlement additionally requires the original invocation's `ExitType=cgroup` transition to `active (exited)`, its original start identity, successful manager exit and retained accounting. This ordering handles systemd's pruning of empty cgroups; neither a missing cgroup nor parent exit proves completion. [systemd 257 service state](https://github.com/systemd/systemd/blob/v257/src/core/service.c#L1203), [cgroup accounting and pruning](https://github.com/systemd/systemd/blob/v257/src/core/cgroup.c#L3258)

Memory/process quotas, CPU and block-I/O rates, scratch quotas and the manager's wall deadline are configured explicitly. The host also checks cumulative CPU/block-I/O counters, OOM/process-limit events and bounded per-check output. Cumulative cancellation is observed at the declared polling interval. Block-I/O accounting does not measure all cached/tmpfs filesystem I/O, and rate controllers permit bursts. These limits need measurement on the approved target; they are not a claim of exact total filesystem-I/O enforcement. Missing applied capabilities or accounting rejects readiness. There is no uncontained execution path or alternate manager backend.

Successful declared checks and completed supervision are both necessary for Ready. Failed checks remain protected until verified reconciliation records failure. Late restart can inspect an already completed original invocation without dispatching another candidate. Known active artifact producers block reconciliation and collection of their preparation roots. Manager waits run outside the registry transaction; the final transition rechecks the attempt, manifest, execution and settlement revision.

The [completion port](../../scripts/release/completion-proof.mjs) matches the exact scope and creates an immutable verified proof. Consumption and the protected transition share one registry transaction, with durable single-use receipts. The preparation authority rereads its original evidence after restart and rejects writer-handoff and provider/live-lease requests. Those future domain adapters still need closed admission, settled effects, a complete tree fence and released writer ownership; an empty candidate tree cannot grant that authority.

Private-fixture tests exercise the real factory, signed catalog, artifact store, validator, supervisor, journal and authority with only manager I/O substituted. They distinguish capability rejection, duplicate requests, partial dispatch, restart at allocation/permit/final-receipt boundaries, live descendants, unit reuse, budget violations, storage faults and journal races. They establish source decisions on Node 25.9.0. They do not establish supported Node22 behavior, actual systemd sandbox enforcement or the native/browser acceptance matrix. The standalone default validator still rejects unavailable containment.

Unchanged role entrypoints and their complete helper closures retain their runtime references. Changing lifecycle/broker/host arguments or dependencies requires a handoff even when the executable digest is unchanged. Observation still requires a trusted production implementation that attests executable artifacts, service groups and client attachments; a matching pointer and a live PID are insufficient production evidence.

### Provider domains and bindings

The [provider reducers](../../scripts/release/provider-state.mjs) separate domains, defaults, conversation bindings and live/resume dependency leases. They check the complete retained writer set at launch. Rebind counters protect both runtime targets until finalization or cancellation. Default selection must retain its exact closure. Launch admission stores the exact execution binding and revision; launch and completion require trusted, single-use proofs.

Legacy provenance, exclusive-domain ownership and coexistence import are internal reducer inputs. The production authority that verifies those inputs is absent. A digest string does not establish historical ownership or native compatibility. Unknown provenance remains unresolved in place.

Production Codex and Claude launches are not routed through this registry. Current launch diagnostics are overwritten per tab and do not establish durable runtime/domain/helper bindings. Implement trusted provider admission, enforced native paths after configuration resolution, all-domain paged history and exact conversation resume before converting provider selection. Run the supported Codex and Claude matrix with isolated credentials, hooks, plugins and secondary stores. The optional two-Codex fixture is observation only and issues no compatibility approval.

### Retained lifecycle composition and passive gateways

The [lifecycle composition](../../apps/server/src/lifecycle/LifecycleServer.ts) reuses `buildServer` and its domain owners once behind a private Unix socket. It checks selection and the private listener before composition. The existing server path is unchanged unless this opt-in runtime is supplied. The retained composition installs admission before public routes, serves no frontend assets, and checks terminal control messages in order while preserving backpressure and close handling.

The [standalone web entrypoint](../../apps/server/src/web-generation.ts) imports no domain composition. The [gateway](../../apps/server/src/lifecycle/WebGeneration.ts) serves immutable assets and identity while passive. It proxies requests only with a selected generation and matching private lifecycle identity.

The private `/internal/lifecycle/attachments` route reads original SessionStore allocations and broker attachments. Both terminal screen attachments and output listeners retain opaque original identities. Pending setup, unknown cleanup, replaced sessions and changes during the broker read refuse a complete observation. The broker's closed `observe` action reads bounded metadata without spawning, attaching, replaying input or settling work. These facts do not prove role artifact provenance, stable ingress selection, browser reconnection or writer release. The release-host factory now composes original role, ingress and attachment observations. It refuses nonempty session/broker snapshots until their genuine cross-owner join exists. Attachment facts alone cannot activate a release or retire protected roots.

Retained terminal output enters its original registered session callback owner.
An active action keeps its original source context and receiving checks. A retired
creation request cannot become the owner of later broker output.

The unshipped attached-frame contract now requires explicit nullable
`resumeIdentity`. The SessionStore derives its broker instance and native allocation
IDs from the original acknowledged broker attachment. It exposes no native path or
connection nonce. A browser can accept a new SessionStore allocation on its current
socket only when this original broker-process binding matches and both connection
and attachment IDs are fresh. Later frames still require the complete new binding
and sequence. No original broker identity means no cross-allocation restoration.
Runtime identity now advertises terminal output protocol2. The standalone gateway
requires this exact lifecycle protocol before readiness, API forwarding or
WebSocket forwarding. Missing or different protocols return503 without forwarding.
Approved component compatibility must still require this producer before independently
updating the web consumer; there is no old-frame compatibility parser. Parser,
browser and inert broker transport cases are not native crash/restoration proof.

Ordinary session metadata retires only after successful construction, joined local
termination or explicit exit, cleanup and all original terminal subscriptions.
Creation, persistence, listener and disposal failures retain their allocation.
Lifecycle domains, application receiving leases and unresolved ownership remain
protected. Reclaiming ordinary local metadata grants no native writer settlement.

The execution contract distinguishes the historical private `voice-context` owner from a `voice-planner` owner with an explicit attempt. Private query and prepared service launch admission remain restricted to `voice-context`. Planner identity alone grants no native launch, account access or private RPC permission. Ordinary voice now has a separate closed operation intent in the same FULL journal. Its original caller reserves the complete approved writer closure and domain count before preparation. Genuine managed credential/source/policy and launch/settlement producers remain unfinished.

The real-composition fixture retains SessionStore, Forge and synthetic Hardware stores while replacing two gateways. It checks original records, accepted action counts, WebSocket continuity and disposer counts. A separate process fixture preserves and reattaches a real broker-owned shell across child-gateway replacement, using a synthetic backend. Neither fixture is a supported-host production adoption receipt.

The partial [S2 producer inventory and admission contract](lifecycle-producer-admission.md) now extends the existing owner to Forge queued/direct actions and polling, Hardware request/scheduler/lane calls, and SessionStore producer/input paths. Accepted same-domain calls retain their context; delayed contexts are revoked. Global closure refuses while registered calls are active so an accepted cross-domain continuation is not cut off. An idle global close is synchronous. A void settlement callback no longer grants positive `fenced` status or reopens admission after failure.

Producer coverage remains incomplete. Direct runtime/auxiliary writers, raw plugin sessions and provider callbacks, Hardware monitor/context/secret writers, documentation jobs, automation and updater/GC producers need further integration. The S2 inventory records missing original effect/tree/writer-release authorities; local idleness cannot replace them. There is no cross-domain exclusive-writer adoption receipt, browser asset lease registry or complete reconnect contract yet. The host-owned router retains original HTTP targets and protects unresolved WebSocket dependency leases; this is not browser continuity acceptance. Do not perform a lifecycle cutover through this factory until those boundaries are implemented and tested.

### Artifacts and clients

Signed approval, reproducible component packing and verified missing-artifact installation remain available as isolated primitives. Packing was reconciled with the current locked tar 8 API and round-tripped through the installer in tests. These primitives do not establish release distribution rights, vendor signature policy, CI publication or complete peak-storage admission. CloudX Settings and the release CLI now submit to the host in source. Installed startup and native-provider update clients remain unfinished.

## Remaining implementation and acceptance gates

- Validate S1 containment and durable settlement on an approved isolated Node 22.23.1/systemd target, including real filesystem/network/IPC denial, resource limits, descendants and crash boundaries. Implement the separate domain execution/writer adapters; preparation receipts cannot authorize those resources.
- Complete S2 producer coverage and original domain effect/tree/writer-release authorities. Resolve cross-domain accepted-work reservation and independent remote/archive owner protocols. Then implement stable ingress, generation/asset leases and reconnect cursors. Prove full domain continuity without duplicate commands, prompts, publication or Hardware effects.
- Route production provider launches through durable bindings before defaults. Verify exact supported native writer sets, native update resistance, storage containment and bounded dormant rebinding.
- Convert CloudX, Codex, Claude and combined Settings/CLI updates to one owner. Build approved reusable artifacts in CI. Complete byte/inode admission, root-floor policy, metadata retention and collection budgets.
- Implement one-time legacy adoption with effective configuration checks and authoritative stop/settle/fence/release/start receipts. Only then delete the listed duplicate engines and snapshot/backup-cleanup callers. Preserve existing recovery files and user data.
- Validate Node 22.23.1, actual systemd groups, executable identities and browser/WebSocket behavior on an approved isolated target. Reboot tests require a separately authorized disposable target. No deployment, service change or reboot occurred in this continuation.
- Measure disposable small and large supported native histories with constant artifact/fixture budgets. Report peak bytes/inodes, path reads/writes, time and memory. Synthetic registry tests do not satisfy this requirement.
- Complete termination, storage exhaustion, unavailable/corrupt artifact, failed readiness, skipped-release and supported rollback experiments. Keep the issue unfinished until these gates pass.

## Account-purpose permission and current service grants (B1 source contract)

`AgentAccountStore` owns one current conversation-context decision per account in
its existing account file. The dedicated account-settings route shows an
owner-issued summary and accepts only an explicit account, fixed purpose,
allow/revoke decision and stale-view token. It requires a trusted browser origin
for mutations. Generic hooks cannot issue this permission. This is the existing
single-host settings trust boundary; it does not establish human presence or
multi-user identity.

The durable purpose decision does not select a runtime or bind a lifecycle
instance. Current grants are private objects issued by the original account
owner. They bind the original SessionStore child, request signal, credential
principal/revision, source/native policy, exact fixed query and the original
installation owner's current approved target. Missing, copied, stale or foreign
authority refuses before protected factory, constructor and send effects. The
fixed query is Codex `thread/list` for the canonical authorized workspace, limit
10, plus its necessary initialization protocol. Genuine Forge/tab operations
retain their separate original-child path.

Account admission precedes bounded journal admission. The existing installation
journal consumes the original checkpoint once and records an open activation
before the account owner can issue a grant. An open, missing or torn activation
cannot be treated as a clean restart. A controlled sealed predecessor can test
same-target and approved-target continuity without changing durable purpose
permission. These tests do not produce a clean writer handoff. Production
initialization/adoption, sealing, reconciliation and approved-target producers
remain required under S4/S7; this slice supplies their source contract only.

Revocation closes the account gate and aborts original children before awaited
persistence. Purpose writes sync the existing account file and its directory.
The owner joins the original child callback and cleanup and retains distinct persistence,
cancellation and cleanup failures. Accepted service intent and dependency leases
remain protected until their original genuine settlement; revocation is not
non-dispatch or writer-release proof. Failed revocation plus a crash cannot reuse
an older allow through an open activation. No cross-file atomicity is assumed,
and account/journal locks do not span native or remote work.

The direct CLI runner joins its original child close after a command failure.
If close remains unobserved for one additional second, the request reports an
ownership cleanup failure and preserves the original command and cleanup errors.
Leader exit does not establish closed pipes or descendant completion. The deadline
does not signal a process group after leader exit, destroy pipes, release credential
holds or declare settlement. A close observed before the deadline retains the
original command failure without adding an ownership error.

Production policy inspection uses the unchanged source owner without launching a
CLI. It explicitly refuses missing genuine managed credential/OAuth rotation and
native project/admin/routing authority. Login status, source labels, settings
hashes and local drain do not fill these gaps. The server supplies no invented
activation, target, credential or service-execution producer. No native service
is enabled by this source change. B1 production receipts and real consent, B2
launch/effect/writer/remote composition, S1 and remaining S2-S8 acceptance, and
production lifecycle adoption/cutover/deployment remain open.

## Original host and explicit ordinary planning (C0/C1/D1 source)

The [host entry adapter](../../scripts/release/host-entry.mjs) forwards an original
allocation through the in-process `startReleaseHost` argument. Closed JSON cannot
carry custody. `ReleaseHost.listen` still validates the actual installer or
received lock before binding the journal writer. The experimental executable accepts
`fresh <private host configuration> <domain>...` or
`received <private host configuration>`. Received startup consumes the actual native
parent IPC delivery and claims the already-bound journal exactly once. It does not
create another writer from serialized custody. The old configuration-only invocation
is not supported. Fresh startup uses the exclusive allocator and refuses existing
roots without trying another startup path. Managed boot, adoption and complete
shutdown remain unfinished.

The private executable configuration accepts `ingress.tls.keyFile` and
`ingress.tls.certFile`. Startup reads bounded, canonical, singly-linked owned files
before allocating or accepting custody. The key requires mode `0600`. The leaf
certificate must match the key. Only the in-process TLS buffers reach ingress;
configuration paths and key bytes do not enter release artifacts or diagnostics.
Absent TLS selects explicit HTTP. Invalid TLS does not fall back to HTTP.

## Explicit runtime assembly

`scripts/assemble-release.mjs` assembles code from the explicit build roots. It does
not install, approve or activate a release. Its result has kind
`unqualified-assembly`. Native ABI, supported-manager, candidate and full installed
startup checks remain required before an approval can be produced.

The separate CI assembly job checks out the exact PR head, records its commit,
tree, lockfile and build interpreter, and invokes this command once after a clean
dependency install and build. The verifier installs all six archives into an
owned temporary store and checks their files, package identities, entrypoints
and runtime metadata. It uploads only verified, explicitly unqualified output.
The workflow identity remains distinct from the assembled PR head. This job does
not sign a release, publish a channel, start roles or qualify a native runtime.
The original required CI jobs and merge identity checks remain unchanged.

`RuntimeClosure` resolves emitted JavaScript without running application modules.
It preserves one shared protocol-core graph, separates the broker, lifecycle and
web graphs, and records URL-based code resources. Unknown computed loading,
undeclared roots, linked inputs and state paths fail before packaging. The sole
declared computed role entry remains subject to the original runtime allocation
and import boundary; static analysis does not establish that authority.

`ReleaseAssembler` rewrites parsed import spans to the exact shared-core digest
directory. Workspace package layouts preserve their relative helper imports.
`DependencyMaterializer` stages the locked production package closure as regular
files. It preserves native package layouts instead of guessing which binaries or
data files can be removed. This initial assembly does not claim minimal package
file inventories. Web assets have their own component, so an asset-only change
does not change runtime code archives.

Artifact receipts now identify archive bytes and sorted file identities, not
release version, download location or provenance. A separately approved manifest
can reuse identical installed content. Manifest approval and every installed file
check remain required. Old whole-component receipts are rejected. This is an
intentional change to the unshipped prototype, with no migration or compatibility
path.

Actual source-graph inspection still refuses the existing lifecycle's implicit
checkout/updater directory resources and local validation-only linked dependencies.
The assembler does not silently include those trees or bypass the refusal.
Installed-consumer conversion and removal of the legacy updater remain required.

### Artifact-bound runtime compatibility

Manifest schema 2 requires a `runtimeMetadata` file for each web and lifecycle
entrypoint. The file belongs to that entrypoint's component and is covered by its
archive and file digests. The unshipped schema 1 manifests are rejected. Approval,
channel and journal envelope versions do not change. No migration is provided.

The build-only `RuntimeCompatibilityProducer` derives the terminal-output protocol
from the final emitted role entrypoint, runtime identity and lifecycle guard
bindings. It accepts no caller-supplied protocol version. Its bounded metadata
records the exact implementation files and their hashes. The focused
`@cloudx/shared/terminal-output` export supplies the shared protocol constant
without traversing unrelated barrel exports. The shared root and Claude launch
policy remain explicit public package entries.

Before signing, `approveRelease` requires the local artifact directory. It
installs every declared archive into its own disposable store, verifies every
declared file, and recomputes each role's metadata from those installed bytes.
It signs only after those checks pass. A detached metadata label is not accepted.
Temporary verification files are removed after success or refusal.

Runtime selection loads metadata through `ArtifactStore`, without importing
TypeScript or esbuild into the host. Each proposed role uses its own archived
manifest and original component identity. A new web generation cannot select an
incompatible retained lifecycle, even when their general compatibility labels
match. The check runs before bootstrap reservation, bootstrap commit, promotion
or writer-handoff consumption. Refusal preserves the active selection and leases.

These checks establish consistency between the supported emitted source shape,
signed archive and selected runtime pair. They do not prove arbitrary JavaScript
semantics, native provider compatibility or supported-host qualification. Live
identity guards and the remaining installed-startup acceptance gates still apply.

## Original placement and first activation

Candidate validation and original process placement now have separate concrete
owners. `SystemdCandidateManager` retains candidate isolation and settlement.
`SystemdOriginalPlacement` retains exact original child, IPC, scope and invocation
checks for bootstrap placement. Host composition supplies separate IO ports.
Neither owner forwards the other's operations. Original placement qualifies the
system manager or the exact current user's manager before dispatch. These source
checks do not establish complete startup or supported-host acceptance.

The existing `createReleaseHost` composes a host-owned public ingress and original
role launcher with `InstallationOwner`; it uses the existing journal. A web launch
reserves its full manifest closure before artifact checks and the exact approved
interpreter/bootstrap invocation. Parent-owned child, boot/start, IPC allocation
and private kernel socket identities must agree. Matching a discovered process
or pathname cannot reconstruct that original invocation. Reused roles keep their
original launch reference. The original bootstrap restricts later Node imports
and requires within-load file identity stability in those canonical read-only
component directories. It does not prove continued manifest contents, Worker
inheritance, native shared-library isolation or OS containment.
The replacement host is the original bootstrap child, not another host role child.
Its reservation requires one original old-host stop scope. Its fixed command names
the approved interpreter, bootstrap entry and explicit private configuration file.
The executable consumes received custody instead of discarding it. It constructs
the actual host and calls the first-startup continuation. The continuation commits
selection, constructs broker/lifecycle/web roles, commits original ownership, opens
writer admission, selects ingress and requests actual runtime observation in that
order. Unit ordering checks are not complete first-activation acceptance.

`OriginalInstallationHost` observes the received journal, selected immutable loaded
module, original interpreter/entry invocation, placed manager scope and kernel-owned
control socket. Its private observation identity replaces the impossible host child
`launchRef`. Completing first startup converts the pending bootstrap lease into a
live installation-host lease. It does not settle the still-running host. Existing
installation transfer, managed restart, old-parent retirement and the sealed-idle
maintenance boundary remain separate unfinished gates. No compatibility branch or
deployment is introduced by these source changes.

The explicit private `initialize` action accepts only `operationId` and
`expectedGeneration: 0`. The CLI uses the same `/v1/initialize` endpoint.
`InstallationOwner` derives the transfer, approved selection, interpreter closure
and execution from its actual original installer and ready operation. The client
cannot supply those authorities. Admission returns after the durable reservation;
the original host job continues independently of the client. Endpoint drain does
not join that same activation job from inside itself. Placement and startup
failures keep their diagnostic and held roots. The old lock copy retires only
after both durable mutator readiness and completed new-host startup are observed.
This explicit first-installation path does not implement legacy adoption or
existing-installation maintenance.

The retained-role channel producer is a partial C0 continuation. The original
launcher reserves the complete role allocation, lease, selection, source,
placed-helper identity and mutator epoch in the existing journal before channel
allocation. Helper placement reserves these offers before delegation revokes the
old writer. Delivery uses only the saved original role child and manager helper
invocation. The recipient must obtain its own original peer ACK before committing
custody. Delivery does not release a role or bootstrap lease.

Transport and the helper's own peer ACK can now finish during `helper-custody`,
before selection requires the old host to exit. This removes the ordering cycle
between that exit and the old host's original IPC sender. The active selection
must still equal the previous selection, the pending operation must remain ready,
and the exact helper identity must own the next mutator epoch. Each exchange binds
its complete transfer, active selection and pending operation across awaits.
Selection drift refuses delivery or acceptance and retains the original roots.
Ownership observation and custody commit require the selection commit; writer
admission still requires the ownership commit. Peer responses check currentness
before sending and in the response write callback.

The original role parent records first-failure presence separately from its raw
reason. An early `error(undefined)`, `error(false)` or `error(0)` therefore refuses
reservation before durable offers or transport. A later error cannot replace that
first reason. The [Node22.23.1 event contract](https://nodejs.org/download/release/v22.23.1/docs/api/events.html#emitteremiteventname-args)
documents forwarded listener arguments; it supplies no native custody evidence.

The concrete transport uses public Node TCP APIs: one listener on
`127.0.0.1:0`, one original connecting Socket, exact counterpart tuples and a
bounded private handshake. It pauses both endpoints before public IPC delivery.
The allocator stops listener admission without waiting for retained connections.
It keeps the original endpoints and listener-closure observation owned through
settlement or an explicit unknown result. The [Node22.23.1 net contract](https://nodejs.org/download/release/v22.23.1/docs/api/net.html#serverclosecallback)
and [tagged child-process implementation](https://github.com/nodejs/node/blob/v22.23.1/lib/internal/child_process.js)
are primary references: server closure can wait for socket copies held by children.
A completed send or local socket close does not prove remote or writer release.
This is trusted fixed-component composition, not hostile-parent or JS-realm
authentication or native/kernel acceptance.

This changes the internal retained-role contract. `reserveCustody` requires the
original manager invocation; `offerCustody` no longer accepts a caller Socket.
Both delivery messages carry the complete durable offer. The role bootstrap and
recipient reject a changed offer. The host, helper, role launcher and role bootstrap
must ship as coordinated approved artifacts. There is no compatibility overload
or legacy wire fallback. Passive inspection uses the noncreating `readExisting`
path. Requests join peer ACK and write completion, including late send failures.
One queued peer request can wait for the responder's preceding write callback.
An offered or committed observation also checks the complete original allocation
and lease, with only the exact committed custody transition permitted.

The complete source continuation remains unfinished. A selected passive host
producer must exist before helper placement. The current first-hop lock protocol
cannot transfer from a helper to its prelaunched sibling. A real successor host
needs passive identity, custody and admission composition. The composed
`CandidateSupervisor` settles preparations only; it cannot supply the required
bootstrap tree/effect/writer/remote settlement. These producers and the native
harness adaptation remain required. The new channel producer does not bypass
those boundaries or establish a complete positive bootstrap graph.

The retained-role integration starts from an explicit selected-state fixture.
It uses actual indexed journal/SQLite, artifact verification, original role
allocation, manager provenance checks, received-lock delegation and peer protocol
source with inert process, socket, manager-I/O, import-hook and role-entry collaborators.
The first hop uses the original lock sender, received ACK and receipt verification,
then calls the journal's FULL delegation directly. It does not exercise complete
`InstallationOwner` orchestration or manifest preparation/installation.
It proves this bounded preselection exchange, not initial host adoption or the
complete helper/successor graph. The native harness remains unadapted and unrun.

Full host writer delegation also requires ingress-to-application settlement.
`StableIngress` forwards the original allocation into lifecycle handlers. Converted
producers join their actual local work, checkpoint completion and acknowledge the
exact original allocation before ingress retires its roots. `close()` joins those
pending checkpoints and refuses unsettled application or WebSocket custody.
Transport closure does not release remote consumers, writers or unconverted work.
Their original completion or transfer receipts remain required before the old
journal writer can retire.

Ingress selects only the proven private gateway. Each accepted HTTP or WebSocket
request reserves its original dependencies and a bounded allocation before
forwarding. HTTP completion needs the original complete request and upstream
response plus finished downstream response. Unknown transport and WebSocket
reconnect lifetimes retain their exact leases. Private routes and untrusted
forwarding headers are excluded. Gateway assets must belong to its approved
component closure. Browser reconnect/lazy-asset continuity remains unverified.

Manual, upload, microphone and hook requests require `plannerAccountId` and
`plannerAccountRevision`. The existing voice flow starts without a selected
account, shows configured provider/account/source summaries, and confirms before
capture or transport. The configured-account view does not probe, import or
persist native accounts. Its digest detects a stale view; it is not permission.
The original request keeps its choice and cancellation through every wait.
`contextAccountId` and private conversation-purpose permission remain separate.

The original VoiceController owns each planner request/task/execution/attempt.
AccountStore accepts only that original allocation and an independently current
managed credential/source/policy snapshot plus approved target. It reserves a
`service-execution` intent and complete writer-set lease in the original journal.
The prompt, model and captured schema are bound before preparation. Prepared
execution handles are valid only during their original allocation; structural
lookalikes, changed input and consumed identities refuse. Codex native state home
and credential source home stay distinct. Claude consumes the selected original
credential environment and source roots. Neither path consults an account default
for ordinary planning. Documentation enrichment retains its separately unadopted
structured-runner contract.

The production account composition still lacks genuine managed credential,
OAuth/rotation/native-policy and approved-target producers. Enabled private
context still lacks its original activation/service producers. Native service
launch, independent effects/writer/remote settlement and safe retirement are not
complete. Runner output or process close cannot release an ordinary lease; unknown
results quarantine it. Same-account credential mutation refuses while a pending,
live or quarantined ordinary lease remains, including after reconstruction.
The original AccountStore retains unresolved per-account joins and their errors.
This source implementation does not enable those missing
producers, claim successful native planning, or authorize live adoption/deployment.

### Original role placement and standalone gateway contracts

The host passes its concrete `SystemdOriginalPlacement` to
`OriginalRoleLaunches`. There is no implicit placement constructor. The launcher
places each original web, lifecycle or broker child in its own manager scope
before it sends the role startup message. The durable allocation records that
scope. Admission and subsequent observations check its current invocation,
membership, process birth and PID namespace. A failed or unknown placement keeps
the allocation and its roots protected.

Only the original placement object can validate its own opaque invocation.
Transferred-role observation checks the complete recorded scope without granting
original-child or stop-scope custody. Placement input is captured before the first
await. Observation also captures the full expected scope before asynchronous
reads, then returns observed facts rather than a mutable caller object.

The manager adapter still submits numeric PIDs. Its before-and-after checks do
not establish atomic process-handle binding during manager dispatch. This source
path is not platform acceptance. The actual supported-manager validation and
native handle contract remain required before deployment or merge. The
[systemd 257 manager interface](https://www.freedesktop.org/software/systemd/man/257/org.freedesktop.systemd1.html)
is the authoritative API reference; inert manager I/O is not evidence that the
running installation meets that contract.

`RuntimeIdentity` owns the shared generation, selection and terminal-output
protocol contract. Standalone gateway code imports that module instead of the
lifecycle owner. It no longer imports `ApplicationRequests`, `SessionStore` or
domain service implementations through the identity helpers. A static dependency
test checks the actual bundled local module graph. This is a coordinated internal
module-path change; the old lifecycle module does not re-export compatibility
aliases. It does not change the serialized runtime identity or selection format.

The receiving-work fixtures use distinct inert coordinator and lifecycle actors
with the original role launcher, placement and ingress source in one module
graph. They do not qualify a process as its own parent or replace original
placement authority with a successful observation stub. These fixtures prove
source behavior only, not kernel placement or complete installed startup.

### Original receiving-dependency writes

The lifecycle child must not bind another installation mutator.
`ApplicationDependencies` applies finite receiving operations under the original
parent's journal transaction. The native child client sends bounded, ordered
commands through its original process IPC channel. `OriginalRoleLaunches` serves
only its retained original lifecycle child. It checks the actual placement,
execution, ownership and complete role roots before and after each command. The
transaction checks the original writer again before changing receiving roots.
No function, reducer, arbitrary state patch or process field can travel as a
receiving command.

Session reservations and socket delivery extend the exact original dependency
set. Concurrent senders serialize only the same socket's dependency reservation,
then capture its current roots. Delivery effects run after that reservation and
do not hold the reservation queue. A failed predecessor keeps later queued work
unknown without retrying it. The child waits for both its send callback and
matching reply. Missing,
foreign, duplicate or failed replies keep the outcome unknown. The channel has
fixed message, pending-work and deadline bounds. It does not retry or switch to a
local journal writer after failure.

Remote unstarted-session cancellation remains refused. A serialized snapshot does
not prove that its local owner excludes new effects. In-process cancellation keeps
the actual owner's check inside the original transaction. Successor transfer of
the receiving-writer channel is also not implemented; original parent loss does
not create new writer authority. These are remaining implementation gates, not
successful lifecycle settlement.

The exact ownership-polling GET route now joins the original SessionStore read
producer before offering completion. It keeps the actual tab path, method, owner
and domain identities bound through the acknowledgement. HEAD, query and encoded
variants do not receive that completion certificate. Expired inherited read work
cannot begin another inspection. These source checks do not establish complete
browser or native ownership recovery acceptance.

Provider status commands close stdin without writing when they have no input.
An empty write could otherwise produce `EPIPE` after a short-lived command had
already closed its input. Nonempty input failures still require original child
cleanup and remain errors. Waiting for child close remains mandatory; this change
does not settle the durable credential-writer allocation.

### Original owned-account deletion

Managed service construction now binds its one account store to the actual
lifecycle runtime and its retained receiving-dependency client. Construction
remains passive. The one-use mutation channel is claimed only after admission.
The existing parent role dispatcher uses its original installation owner; no
second account store or serialized installation owner is introduced.

The first successful producer covers only subscription accounts created by that
store whose original empty home has never been exposed or launched. It waits for
the parent begin commit, removes the descriptor-anchored original directory,
syncs its parent, checkpoints the account document, and consumes the matching
parent settlement before retiring the local writer and gate. Changed homes,
unknown effects and lost replies remain held. No retry or implicit adoption runs.

This producer admits at most 1,024 retained deletion allocations. Exhaustion
refuses before removal; no receipt retirement or storage-lifetime acceptance is
claimed. API-key creation, login, inherited or imported homes and all other
credential writers still need their genuine producers and settlement. This is
not UI-wide account-deletion completion.

Source tests use actual Node parent/child IPC and the actual receiving client,
runtime and dispatcher. Placement and artifact availability remain modeled;
these tests do not qualify an installed manager or native provider.

### Settings completion and refusal

Settings flushes the current workspace writes again before its once-only reload.
This includes layout edits made while the host prepares the update. A failed
flush remains visible and blocks reload. Polling still observes the host but does
not repeat that failed flush. Check update status explicitly permits another
flush; it never resubmits the update. An obsolete or unmounted observer cannot
record completion or reload after its outstanding flush finishes.

The browser retires its tracked request after the persisted once-only reload
receipt. A later CLI or browser update cannot make that completed request pending
again, even when older operation history is no longer in the status response.
Unobserved and ambiguous requests keep their original operation IDs.

For known pre-dispatch generation, initialization or different-operation
conflicts, the private host returns HTTP409 with exactly `protocolVersion:2`,
`operationId`, `outcome:"not-admitted"` and `error`. The server forwards this
definite refusal only when all fields and the requested ID match. A generic409,
same-ID admission still in flight, malformed response, transport failure or late
operation error remains an unknown outcome. These replies do not authorize replay
or release any host, account, process or Hardware hold.
