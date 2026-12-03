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
Session admission and the terminal-work owner still check consumers and holds.
The service records the selected native version and a retention reason.

Automatic native deletion is unavailable for every current version. Codex
**0.166.0** has native mutation locks, but its
[`thread/delete` request](https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/app-server-protocol/schema/typescript/v2/ThreadDeleteParams.ts)
has no condition that protects newly added attachments or descendants. Separate
preflight requests cannot reserve that eligibility against another native client.
A real two-client regression confirms the concurrent attachment remains readable
and its conversation can resume while maintenance retains history.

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

Completed checkout handoffs can name `disposableGeneratedPaths`. Publication
captures a bounded content and identity inventory for each existing ignored
selection. Completed cleanup binds a private removal receipt to the same worker,
commit, attempt, checkout and inventory. It claims each entry with Linux
`renameat2(RENAME_NOREPLACE)` into a private flat slot before it deletes any
entry. It never unlinks a source pathname or restores a slot over a successor.
Files must acquire exclusive Linux leases before verification and keep those
leases through deletion. Python 3 runs the bounded syscall helper. Unsupported
leases, existing open descriptors, writable mappings and lease breaks stop
removal. Empty directories use nonrecursive removal, so newly inserted children
remain intact.

A bounded append-only journal records and synchronizes each claim and purge
intent. Restart reacquires leases and verifies surviving slots. Missing claimed
entries, unknown slots, replaced ancestors and uncertain failures hold the
remaining source and private slots for scoped recovery. Errors identify the
private directory; operators must preserve its journal and contents while
reviewing it. Completed empty slots and their journal remain ownership receipts.
Only after verified disposal does cleanup discover valuable evidence. A directory name or
an omitted retention path does not authorize this disposal. Retained coverage
stays evidence. Known report roots include `.vitest-reports` and `blob-report`.
Evidence limit errors identify the selected root and a scoped preservation action.
Disposition inspection stops at 65,536 entries, 512 MiB of content reads,
16 MiB of inventory, or 60 seconds. A failed verification preserves surviving
bytes in source paths and/or bound private slots. Original pathnames can change
after a claim.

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
