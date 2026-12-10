# Build-only managed release composition

`ManagedReleaseAssembler.assemble(input)` consumes an already acquired schema3
six-component CI assembly and explicit bridge, Python/rootfs, HostABI, Codex and
Claude inputs. Its exact source contract is in `managed-release-assembler.d.mts`.
It does not invoke the existing assembler CLI again.

The result is an **unsigned, unqualified** schema3 manifest, a
`managed-assembly.json` input receipt and twelve digest-named payloads. There is
no catalog, signature, product keyring, qualification result or seed publication.
The receipt is not admission authority. The actual supported-platform qualifier
and authorized release signer remain separate requirements.

Closed build inputs are checked before snapshotting. Hidden, symbol, accessor
and non-JSON array properties refuse instead of disappearing during cloning.
Derived profile fields refuse even when they are non-enumerable.

## Required acquired inputs

- `assemblyDirectory` contains exactly `source.json`, `assembly.json` and the six
  original digest-named tar files. The existing CI artifact verifier checks their
  package identities, runtime protocols and fixed native requirement. A private
  local transport view supports relocation; original JSON and bytes stay intact.
  Host and bootstrap must both name the packed executable
  `scripts/release/managed-bootstrap-entry.mjs`; installer must name
  `scripts/release/managed-install-entry.mjs`. Old publisher entry metadata,
  omitted installer entries and missing/non-executable files refuse before
  output creation. Composition never changes entry strings to repair old bytes.
- `bridge` supplies an already acquired regular file and explicit digest, size,
  HTTPS **product artifact** URL and provenance. The existing
  `NativeArtifactProducer` verifies the copied raw bytes. A matching pin does not
  authenticate a vendor or prove the v2 exports can load.
- `pythonRootfs` supplies the complete acquired dependency-free
  `managed-python-rootfs` tar descriptor and artifact directory. It includes
  immutable `runtime.json`, the retained Python prefix, required libraries and
  notices, and `/candidate-runner.py` matching the selected core's runner bytes.
- `hostAbi` supplies pinned original bounded `external-host-abi-v1` JSON, with
  managed references using the final component ids. External files remain NoGC
  declarations; the build does not read the current machine to fill them in.
- Both `providers.codex` and `providers.claude` are required. Each supplies its
  acquired component, artifact directory and exact `credential-provider-cli-v1`
  entry. Component ids are `provider-codex` and `provider-claude`. Codex uses an
  explicit tar or single-file format. Claude uses original single-file bytes and
  retains its direct vendor URL and provenance. This producer does not download,
  execute, publicly mirror or authenticate vendor payloads.
- `credentialSupervisor` names the existing inventoried
  `apps/server/helpers/terminal-supervisor.py` in an original code component,
  with contract `execution-json-v3`. If the acquired six-component assembly lacks
  it, composition refuses. It never copies a helper from the producer checkout
  or repacks the original core.
- `profile` supplies its id and all finite numeric limits. Python/rootfs/runner
  identities are derived, not caller overrides. `managed-candidate-profile.mjs`
  is the single pure finite-template reader shared with `ManagedStartupSeed`.
  It returns plain metadata without `ioDevices` or admission authority.
- `manifest` supplies the release, contracts, capabilities, budgets and check
  plans explicitly. Model names remain intended unqualified declarations, not
  observed account access. No model list or check plan is fabricated.

Acquired directories and files must be canonical, owned and not group/other
writable; files must be regular, singly linked and have no privileged modes.
Acquire/freeze these inputs before calling the producer. It does not chmod them.
The tar packer follows the caller's umask when creating raw archive files; those
fresh build files may therefore need private acquisition before composition.
Streaming hashes and retained file identities are checked again before return.

## Runtime and component closure

The original six payload bytes do not change. Role imports already contain the
core digest. The new core descriptor adds the bridge, shared Python/rootfs,
HostABI and policy dependencies without changing the core content receipt.
Provider/rootfs descriptors and provenance remain unchanged. Product URLs replace
only the original six local transport URLs and name the two new metadata tars;
the product bridge pin and direct provider sources remain explicit.

This is an unshipped breaking default contract without a compatibility adapter.
The initial managed seed closure includes the installer and its dependencies.
The control CLI and role-bootstrap entry keep their existing purposes. The
current managed host/bootstrap entry handles the original first-bootstrap
transfer only; these packaging defaults do not establish cold-restart support.

`runtime.python` names `managed-python-rootfs/runtime.json`.
`runtime.hostAbi` names `managed-host-abi/host-abi.json`.
The provider entries share the one selected Python prefix and existing supervisor.
Every managed ELF is parsed without execution and checked against its declared
inventory. Recursive managed references must remain in the retained component
closure. Dynamic providers are supported; no static-only predicate exists.

The acquired rootfs must retain all candidate mount destinations after tar
extraction: `control`, `work`, `proc`, `dev`, `sys`, `home`, `root`, `run`, `tmp`,
`var/tmp`, `dev/shm`, `dev/mqueue`, `dev/hugepages` and `components/<id>` for all
twelve final components. The existing packer omits empty directories, so these
destinations require inventoried descendant files in the acquired tar. Composition
does not manufacture missing directories or copy another full rootfs tree.

## Verification is not qualification

Every payload is installed and must pass `ArtifactStore.verify(...) === true`.
Metadata is read with existing bounded hash/inventory helpers. The producer uses
the store's format parser, the native pinner, the packer for two metadata tars and
the existing Python/HostABI/ELF parsers. No second runtime engine is introduced.

It deliberately does not call `OriginalCredentialProgram.fromSelection` or
`verifyReleaseArtifacts`: with provider entries, the latter calls the former and
performs actual target-host ABI admission. Those guards remain unchanged for the
real later supported-host qualifier/publisher. They are not stubbed or bypassed
by stripping entries. Byte verification here does not establish Python import
or relocation behavior, actual provider/native execution, resolver correctness,
Node-API exports, model access, candidate containment or manager startup.

Actual provider payloads, the complete production Python/rootfs, target HostABI,
product artifact sources, intended release metadata, supported-platform
qualification and the independent product distribution keys/signing custody are
still required real release inputs. Inert test archives are not those inputs.

## Local output handling

`workDirectory` is an existing private build root, separate from every acquired
input and the output. `outputDirectory` must be absent under an owned canonical
parent. Creation and file copies are exclusive. The final output has immutable
owned files, an exact payload/JSON filename set and a mode0555 directory after
all byte and identity checks. After sealing and both directory syncs, completion
rechecks the original output/parent identities, exact files and every expected
payload/JSON byte identity. A late replacement or mutation refuses without
adopting or deleting either tree. Original payload sync and close failures are
retained separately; the original descriptor gets one close attempt.
Partial output and owned workspace evidence remain
on failure. Do not replace, adopt or retry a partial destination. The explicit
workspace retains its expanded verification store; it is not a second published
seed or installation store. No signing, upload, channel or installation effect
occurs.
