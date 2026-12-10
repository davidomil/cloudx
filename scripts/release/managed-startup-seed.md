# Managed startup seed source

This is an unshipped schema-2 source contract, not an installed or qualified
product. There is no schema-1 adapter and no automatic adoption of an old root.
The existing assembly CLI remains unchanged and unqualified.

## Explicit distribution trust

Trusted product composition must construct an actual `ApprovedReleaseCatalog`
from authenticated distribution public keys. Those production keys and the
qualified Node/core/addon/Python/rootfs/HostABI payloads are still required inputs.
Neither startup JSON nor the seed supplies its own trust keys. The ephemeral
Ed25519 keys in the tests belong only to their inert fixture trust domain.

`ManagedStartupSeed.publish({catalog, distributionDirectory,
destinationDirectory, selection: {digest}})` consumes the original local
digest-named payloads from `distributionDirectory`. The destination basename is
the approved digest hex. It exclusively creates an absent private directory,
retains and verifies the original approval and all payloads, expands the bootstrap
closure with the existing artifact store, checks the shared runtime inventories,
and seals the directory as immutable. Publication never downloads or executes a
payload. Failed or partial publication remains in place and refuses reopening;
it is not removed, replaced, retried or adopted.

The layout is `approvals/<digest>.json`, `payloads/<component-digest>.tgz|.bin`,
and `artifacts/<bootstrap-component-digest>/...`. The artifact store's empty
`.staging` directory is immutable after publication. Reopening verifies directly;
it does not call writable store initialization. Original source URLs and the
signed manifest remain unchanged. Only a private component transport descriptor
uses an exact local payload URL for the existing extractor.

`ManagedStartupSeed.open({catalog, seedDirectory, selection: {digest}})` requires
an independently trusted catalog at that seed's exact `approvals` directory.
It returns retained byte custody, not installation, execution or settlement
permission. Its `catalog` and `store` can be supplied to the runtime factory.
Its readonly `runtime` returns the single concrete runtime already retained by
`open`. The original installer reuses that runtime and its lazy bridge instead
of constructing a second runtime over the same seed. Reading the getter does
not load the native addon. Received C startup uses its installed artifact store;
it does not reopen the offline seed.

## Concrete runtime factory

`ManagedHostRuntime.fromCatalog(catalog, store, {digest})` independently resolves
the signature using the original catalog implementation and retained explicit
keys. It rejects structural success callbacks and instance method overrides.
It verifies Node, host/bootstrap, exact bridge v2, policy and shared Python/HostABI
closure with the existing runtime-inventory verifier. No program is executed.
Managed component directories and receipts must retain their exact immutable
modes. The owned store root can accept unrelated sibling components; this does
not permit a change to any retained component or external NoGC dependency.

`bridge()` returns the single internally constructed `ManagedHostNativeBridge`.
Its private ABI verifier checks the exact native load request, actual `dladdr`
library paths and retained runtime identities. Unknown or changed runtime/ABI
evidence revokes admission without retry. Native loading remains lazy. The
factory does not prove installation ownership, current entry invocation, child
lineage, account permission, effect completion or original transport authority.
`assertSelection(store,{digest})` binds admission to the original concrete store
object and exact private approved digest, then checks retained currentness. An
equivalent path, structural copy, mutable channel or approval flag is not binding.

`ManagedReleaseSelection` is retained signed byte-selection evidence. Its public
manifest and derived catalogs are not owner or execution grants.

## Startup parser and profile

`parseManagedStartupConfiguration(value)` accepts exactly
`{schema:2, seedDirectory, host, firstInstall:{operationId, domains,
selection:{digest}}}`. The host has explicit root/control/approval paths, role
configurations and ingress. Caller `trustedKeys`, `executionProfile`, native
paths, PIDs and grant/approval flags are forbidden. Role settings are allowlisted
non-secret site data, not a copied process environment or existing home/profile.
Explicit role settings do not select or approve runtime executables.

`ManagedStartupConfig.read(file)` requires the bounded original private owned
descriptor. Its readonly `file` names that retained original descriptor, not a
field in caller JSON. A structural or prototype clone lacks its private state.
`configuration` is immutable data. `bootTargetDigest` hashes its
complete canonical descriptor. `ingress` returns detached data, including verified
TLS bytes when explicit bounded key/certificate references are configured.
`assertCurrent()` must run before the parent's original startup boundary.

The fixed `managed-startup-policy/candidate-profile.json` file contains
`{schema:1,kind:"managed-candidate-profile",profile}` without `ioDevices`.
`profileTemplate()` returns signed finite data, not device authority.
`executionProfile(allocation)` requires the original managed allocation and live
custody, observes the actual directly accounted ext4/xfs block device, then calls
the existing full profile validator. Effective candidate rootfs, mount,
supervisor and system-manager checks are not weakened.

`install(component,{target,custody,attempt})` is only exact offline byte transport
under an actual original installation lock to that root's artifact store. The
attempt is staging data, not a lease. The parent must acquire the original full
preparation lease before invoking this method, protect all imported components,
and preserve unknown holds if import or later validation fails. This method does
not create a journal operation or establish effect settlement.

## Parent integration still required

The parent owns original managed observation, absent-root allocation, profile
composition, preparation leases, root catalog/store materialization, actual
managed Node/core startup, child IPC/lock/epoch handoff, readiness and settlement.
The fixed immutable seed stays outside installation garbage collection.

The bootstrap stage remains `complete`. Restart admission must also prove the
actual managed-service-child topology, exact new unit fields and qualified
`ManagedHostCheckpoint`. Old `complete` labels alone never admit or migrate an
installation. No checkpoint producer or reconciler is changed by this slice.

Source tests use inert ELF bytes and fixture-only signatures. A separate
controlled loader fixture tests the real JS facade's private ABI path checks;
it is not a native addon or a kernel/manager observation. Actual supported-host
CI qualification, positive real storage/profile admission and original managed
composition remain required before deployment or P1 closure.
TLS tests use actual ephemeral test key/certificate bytes generated with Node
crypto. These are parser/currentness fixtures, not product distribution keys,
deployed certificates or browser trust qualification.
