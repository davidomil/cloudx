# ADR: Immutable releases and generation activation

## Status and scope

**Approved for implementation and review; production activation is excluded.** The scoped continuation authorizes the breaking replacement in [\#304](https://github.com/davidomil/cloudx/issues/304). The isolated prototype below is implemented, but the complete replacement and its acceptance criteria remain unfinished. The focused snapshot repair in \#303 remains necessary while the current updater is in use.

The production graph was reconciled with main `204f890` for this continuation. The #304-specific design and prototype were recovered from `016fc1f88250c2a6948893e5d8b45bf87d8fb521`. No mixed-batch implementation was imported. Linked paths name the current owners; the new composition described below is opt-in and is not installed.

## Current dependency and writer graph

Inspected owners and call paths; this is the current implementation.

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

This is a staged foundation. It does not yet replace the production update clients. The installed snapshot/recovery checks remain in use. Production activation and lifecycle adoption require a separate decision after the missing implementation and proof gates pass.

### Indexed persistence and the commit point

The [release journal](../../scripts/release/journal.mjs) now stores #304 metadata in a private `registry.sqlite`. [Indexed records](../../scripts/release/indexed-records.mjs) load and save only the rows a reducer uses. Prepared manifests and dependency roots have separate indexes. Activation does not load the conversation binding table. State-map replacement and malformed record keys fail explicitly. Existing prototype JSON journals require explicit adoption; there is no silent importer or provider database migration.

The installation transaction uses a Linux abstract-socket authority and SQLite `BEGIN IMMEDIATE`. The transaction commits the generation, operation stage and protection roots together with `synchronous=FULL`. A killed transaction leaves its uncommitted changes invisible. A read view refuses to load new rows after its observed revision changes. Passive gateways use `readActive()`, which opens an existing registry read-only and never initializes it.

The [versioned Node 22.23.1 SQLite documentation](https://nodejs.org/download/release/v22.23.1/docs/api/sqlite.html) is the authoritative API reference. It labels this module as active development. This implementation was exercised on the available Node 25.9.0 host; supported Node 22 acceptance remains required. The registry test fills more than 16 MiB of synthetic binding metadata and checks zero binding-row reads during selection. This is metadata evidence, not a large-native-history performance result.

Operation diagnostics have a bounded tail and each persisted row has an 8 MiB ceiling. Status reads a bounded operation page and includes selected and unfinished operations. Operation/proof retention, aggregate metadata/WAL admission and incremental artifact collection still need a complete maintenance policy. The current collector must not be described as bounded background collection.

### Validation and completion authority

The [installation owner](../../scripts/release/release-owner.mjs) retains resolve/install/verify/ready/commit/observe stages. A candidate receipt must match the operation, attempt and immutable manifest. Readiness additionally requires a completed preparation-tree receipt from a trusted authority. Uncertain validation failure keeps the operation and prepared dependencies protected. Only a private no-dispatch result can release those dependencies without supervised completion.

The [completion port](../../scripts/release/completion-proof.mjs) matches the exact execution, boot, PID namespace, worker, attempt, tab, resource and revision. Verified proofs are immutable and cannot be recreated from serialized caller flags. Consumption and protected-resource changes share one registry transaction. Live-lease revisions are stamped by the owner. Parent PID disappearance, caller-authored strings and `{exited:true}` cannot release a live lease or reconcile an interrupted preparer. A writer handoff additionally requires closed admission, settled effects, a complete tree fence and released writer ownership. Missing adapters leave the resource held.

The old `prlimit` validator has been removed. The default [candidate validator](../../scripts/release/validation.mjs) refuses to dispatch. A production filesystem/network sandbox, aggregate resource budgets and a trusted supervision adapter are not implemented. Injected validators in unit tests are explicit test doubles. Their passing results are not containment acceptance.

Unchanged role entrypoints and their complete helper closures retain their runtime references. Changing lifecycle/broker/host arguments or dependencies requires a handoff even when the executable digest is unchanged. Observation still requires a trusted production implementation that attests executable artifacts, service groups and client attachments; a matching pointer and a live PID are insufficient production evidence.

### Provider domains and bindings

The [provider reducers](../../scripts/release/provider-state.mjs) separate domains, defaults, conversation bindings and live/resume dependency leases. They check the complete retained writer set at launch. Rebind counters protect both runtime targets until finalization or cancellation. Default selection must retain its exact closure. Launch admission stores the exact execution binding and revision; launch and completion require trusted, single-use proofs.

Legacy provenance, exclusive-domain ownership and coexistence import are internal reducer inputs. The production authority that verifies those inputs is absent. A digest string does not establish historical ownership or native compatibility. Unknown provenance remains unresolved in place.

Production Codex and Claude launches are not routed through this registry. Current launch diagnostics are overwritten per tab and do not establish durable runtime/domain/helper bindings. Implement trusted provider admission, enforced native paths after configuration resolution, all-domain paged history and exact conversation resume before converting provider selection. Run the supported Codex and Claude matrix with isolated credentials, hooks, plugins and secondary stores. The optional two-Codex fixture is observation only and issues no compatibility approval.

### Retained lifecycle composition and passive gateways

The [lifecycle composition](../../apps/server/src/lifecycle/LifecycleServer.ts) reuses `buildServer` and its domain owners once behind a private Unix socket. It checks selection and the private listener before composition. The existing server path is unchanged unless this opt-in runtime is supplied. The retained composition installs admission before public routes, serves no frontend assets, and checks terminal control messages in order while preserving backpressure and close handling.

The [standalone web entrypoint](../../apps/server/src/web-generation.ts) imports no domain composition. The [gateway](../../apps/server/src/lifecycle/WebGeneration.ts) serves immutable assets and identity while passive. It proxies requests only with a selected generation and matching private lifecycle identity.

The real-composition fixture retains SessionStore, Forge and synthetic Hardware stores while replacing two gateways. It checks original records, accepted action counts, WebSocket continuity and disposer counts. A separate process fixture preserves and reattaches a real broker-owned shell across child-gateway replacement, using a synthetic backend. Neither fixture is a supported-host production adoption receipt.

The opt-in request/terminal fence does not fence background pollers, direct/remote launches or every domain producer. There is no cross-domain exclusive-writer adoption receipt, stable public generation router, browser asset lease registry or complete reconnect contract yet. Do not perform a lifecycle cutover through this factory until those boundaries are implemented and tested.

### Artifacts and clients

Signed approval, reproducible component packing and verified missing-artifact installation remain available as isolated primitives. Packing was reconciled with the current locked tar 8 API and round-tripped through the installer in tests. These primitives do not establish release distribution rights, vendor signature policy, CI publication or complete peak-storage admission. The host and CLI are review entrypoints; Settings and provider update clients are not converted.

## Remaining implementation and acceptance gates

- Implement the contained validator and authoritative execution/writer adapters. Exercise surviving descendants, missing same-boot bindings, receipt reuse and owner-replacement races through actual supervision.
- Fence every domain producer and implement the stable ingress, generation/asset leases and reconnect cursors. Prove full domain continuity without duplicate commands, prompts, publication or Hardware effects.
- Route production provider launches through durable bindings before defaults. Verify exact supported native writer sets, native update resistance, storage containment and bounded dormant rebinding.
- Convert CloudX, Codex, Claude and combined Settings/CLI updates to one owner. Build approved reusable artifacts in CI. Complete byte/inode admission, root-floor policy, metadata retention and collection budgets.
- Implement one-time legacy adoption with effective configuration checks and authoritative stop/settle/fence/release/start receipts. Only then delete the listed duplicate engines and snapshot/backup-cleanup callers. Preserve existing recovery files and user data.
- Validate Node 22.23.1, actual systemd groups, executable identities and browser/WebSocket behavior on an approved isolated target. Reboot tests require a separately authorized disposable target. No deployment, service change or reboot occurred in this continuation.
- Measure disposable small and large supported native histories with constant artifact/fixture budgets. Report peak bytes/inodes, path reads/writes, time and memory. Synthetic registry tests do not satisfy this requirement.
- Complete termination, storage exhaustion, unavailable/corrupt artifact, failed readiness, skipped-release and supported rollback experiments. Keep the issue unfinished until these gates pass.
