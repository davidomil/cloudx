# Storage lifecycle

Storage retirement follows ownership and consumers. File age, a closed tab,
and a completed worker attempt do not establish that retained data is disposable.
These owners remove eligible payloads directly. They do not create trash copies
or impose new workload size limits.

## Codex launch caches

`CodexLaunchCacheLifecycle` reclaims recognized native plugin installation and
remote catalog cache entries after confirmed tab removal and during periodic
reconciliation. `SessionStore` protects active, starting, recovering, persisted,
and fork-source profiles. Launch and restoration use the same per-profile queue.
Startup waits for Forge tab restoration before reconciliation. Reconciliation
requires a broker lookup to establish that no writer remains; an unavailable
broker preserves the cache.

Cleanup validates the source binding and directory identity. It does not follow
history links or remove unknown bundles, hard links, credentials, configuration,
plugin data, or generated images. Native mutable caches remain private per tab.
Reclamation events report removed allocated bytes.

## Native Codex history

`CodexStorageService` measures configured source homes and SQLite overrides,
including retained launch bindings. Settings > Codex separates native history,
native databases, other retained data, and rebuildable caches from launch views.
The scan counts hard-linked inodes once and does not traverse child symlinks.
Allocated bytes use `st_blocks * 512`; shared extents and concurrent writers can
make this differ from a filesystem free-space measurement. Incomplete scans
report warnings.

Only authoritative terminal Forge work can request `CodexHistoryMaintenance`.
The verified atomic retirement operation set is empty for every native binary.
The service records that unsupported capability before deletion admission,
native version processes, or launch-profile scans. `selectedVersion` is null
because retaining unsupported history does not require a native version lookup.

A retained receipt is reused only for the current capability policy revision and
the exact conversation binding, including source, SQLite home, and origin-view
identities. A policy revision change reconsiders retention once. For the same
worker and thread, a binding change rejects the old ownership receipt and
preserves history. Changing the selected binary cannot add an operation to the
verified set. Adding a verified operation
must change the policy identity and run session admission plus the terminal-work
owner's current quiescence, binding, consumer, recovery, and hold checks before
any mutation. Earlier removing or removed receipts are never replayed.

Automatic native deletion is unavailable for every current version. Codex
**0.166.0** has native mutation locks, but its
[`thread/delete` request](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/app-server-protocol/schema/typescript/v2/ThreadDeleteParams.ts)
has no condition that protects newly added attachments or descendants. Separate
preflight requests cannot reserve that eligibility against another native client.
A two-client regression checks that an attachment added between unsupported
retirement polls remains readable and its conversation can resume.

CloudX does not issue native deletion requests, edit native schemas, truncate
JSONL, or delete database files. Earlier uncertain removal receipts remain held
across restart. Settings exposes the limitation and retention reasons. No safe
foreground compaction or deduplication of retained native history was verified.

## Forge archives

`ForgeWorkflowService` records archive retirement authority only after the owning
work is merged or closed and workspace cleanup completes. `ForgeArchiveRetirement`
reconciles checkout evidence, container evidence, generated Git history, routine
snapshot recovery, reports and task contexts. Its journal preserves terminal
owner identities and reference/retirement receipts after cards disappear.

Consumers, active downloads, recovery needs, published references, and explicit
retention holds preserve payloads. Removal verifies candidate ownership, archive
receipts, directory identity and file hashes. Interrupted removal resumes only
against that inventory. Unknown legacy ownership remains held. Retired payloads
leave compact audit metadata; download views no longer offer them.

Retirement I/O yields the global workflow queue. The workflow retains its writer
authority and reserves only affected workers and their related work. The archive
journal and native runtime retain their own serialization. Archive removal reads
current workers and resource consumers again at each mutation boundary. A changed
reference or consumer preserves the remaining payload. Worker activity exposes
the retirement phase, elapsed time, and queue delay while unrelated actions run.
Reconciliation also logs bounded start, completion, and failure evidence when
the retired worker cards no longer exist.

Resource creation, evidence decisions, and completed-worker resource cleanup
also yield while waiting for the disposable-resource serializer. The workflow
keeps affected consumers reserved until their operation settles. Automatic
cleanup collects shared consumers inside that serializer and obtains lifecycle
admission before recording terminal receipts or disposing of environments.
Concurrent completed consumers keep their original reservation owners. Resource
cleanup pins those reservations until removal settles, even if a consumer's own
cleanup ends first. A new Resume must wait for that resource protection to end.

## Documentation extraction

PDF rendering keeps its scale and dimensions. New figures use the smaller of
optimized PNG and lossless WebP. Reanalysis preserves existing published figure
formats and paths. Original sources and intentional source revisions remain
authoritative. No automatic corpus rewrite changes existing citations.

`ExtractionStorage` uses local sidecar ownership receipts and POSIX leases.
Publication is serialized across archive instances and processes. Reader and
enrichment leases protect old generations; active staging cannot be reclaimed.
Startup and lifespan-owned periodic reconciliation remove only owned,
unreferenced products. Unknown directories remain intact. Runtime receipts stay
outside portable exports; export/import and index rebuilding retain source and
artifact references.

Production-path regression tests live beside these owners. Native lifecycle
validation is included in `npm run test:codex-recovery` with an explicit
`CLOUDX_NATIVE_CODEX` executable. See also [resource limits](resource-limits.md)
and [documentation lifecycle](documentation-lifecycle.md).
