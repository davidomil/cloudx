# Managed host native bridge prerequisite

This source is not an installed host, custody grant or P1 closure. No default
consumer imports it yet. The selected consumer is one persistent user-manager
notify service. Original coordinator A and original Node IPC child C stay in
that service. Parent-owned composition must establish custody, prepare C,
retire A and join C's actual final readiness.

## Native contract

`ManagedHostNativeBridge` requires the closed native v2 export inventory. Its
six argument-free process/manager operations are:

- `observeSelf()` reads bounded actual Linux self facts.
- `observeService()` queries the real user manager for the self pidfd's unit.
- `claimMain()` captures the actual original parent A ordinary pidfd before
  sending this process's real pidfd as the sole `MAINPIDFD=1` fd. It binds
  A's birth, C's birth and the actual manager/service identity.
- `restrictNotifications()` sends the fixed `NOTIFYACCESS=main` message.
- `waitParentRetirement()` returns a native Promise of the actual service
  observation. One async worker polls only the retained original A pidfd,
  then requires actual C reparenting to the same manager and unchanged
  C birth/namespaces/service invocation. The original deadline is fixed at
  first claim entry plus60seconds; no later call extends it.
- `ready()` requires that same process/environment's successful original
  parent join. It sends the fixed READY message once, with fresh actual
  MainPID, parent, manager and service checks. The old state-only READY route
  is removed, not retained as an optional alternative.

The caller installs its original bounded IPC-disconnect listener before
claiming. It sends the original prepared message first, awaits that original
channel's closure, then awaits `waitParentRetirement()` before calling READY
once. IPC disconnect alone is not process retirement. Waiting does not block
the Node event loop and does not reopen a numeric PID, reap A, signal a
process, retry READY or settle remote/Hardware effects. Poll, identity,
deadline, descriptor-close and async-work disposal errors prevent success.

The native inventory also includes argument-free `runtimeDependencies()` and
two role-only scope operations. `placeSelfScope({allocationId,role})` accepts
only a UUID and web/lifecycle/broker role. It captures this process's actual
positive self pidfd and requires the actual parent to be the original managed
service's MainPID, with NotifyAccess=main. It submits that one pidfd through
the fixed PIDFDs property, not a numeric PID list. It subscribes before the
start request and joins the exact returned job within a finite budget.
`observeSelfScope()` rechecks the retained original manager, parent birth,
service invocation, scope invocation and cgroup inode. It cannot reconstruct
a placement from a unit label. A failed or uncertain attempt stays failed.

The native contract also requires read-only
`observeRoleScope({allocationId,role})`. It runs in C, requires C itself to be
the actual service MainPID with NotifyAccess=main, and queries only the
derived transient scope. It returns `{host,scope}`: the actual C/service
observation and independently observed scope invocation, kill policy and
cgroup2 device/inode. It accepts neither a child PID nor child JSON. C can
observe in activating/start before A retires and active/running afterwards.
The operation does not grant custody or prove retirement/readiness.

`ManagedRolePlacement` retains the exact original child and launch intent
before dispatch. After the original placement receipt it independently joins
the native observer to the original child's actual kernel birth, parent,
namespaces, executable, command line and scope membership. It retains the
original cgroup directory. Initial acceptance requires the sole original
child and no descendant cgroups; later checks permit descendants but never
replace an exited child with one. Pending candidates and accepted scopes have
different opaque brands. A failure remains held; no label reconstruction or
retry exists. Test-only modeled IO is not production placement authority.

`NativeSelfScope` requires the actual connected Node IPC channel. It retains
an opaque in-process grant after the native placement. The parent must
independently verify the retained original child and scope before sending
the existing role-start frame. No role imports or provider admission may run
before that gate. The parent/role channel wiring is a separate prerequisite.
Scopes have no MainPID; the parent retains both the actual child identity and
the complete original cgroup. The native scope methods do not move A or C.

The native layer requires systemd 259+, the same actual manager UID and
PID/mount/network namespaces, a real positive MainPID, an exact self cgroup and
a nonzero InvocationID. The managed unit must use Type=notify, ExitType=main,
Restart=no, KillMode=control-group and SendSIGKILL=yes. Mutating operations
require the exact activating/start phase. MainPID claim requires the old
MainPID to be this child's actual parent. Each notification uses an explicit
positive sender PID, a bounded barrier, and before/after manager observations.
READY additionally observes an active service afterwards. These checks do not
substitute for the original IPC custody or expected parent-retirement receipt.

The user D-Bus service must already expose the actual manager name. Order the
managed service after its required `dbus.service`; a bound socket alone is not
manager-name readiness. Observation does not retry or activate a missing owner.
Manager credentials request real UID through documented local augmentation and
require the bus effective UID to agree. Neither an unavailable real UID nor an
effective-UID-only result satisfies that check. Failures retain their exact
service-observation phase alongside the original errno.

The bridge does not launch, signal, adopt or supervise a provider tree.
It does not accept a caller PID, raw fd, notification string, manager address,
unit name or authorization boolean. Only a role process can place itself.
It has no PIDFile, oneshot or direct broker fallback. The existing original
placement and custody source is unchanged.

## Explicit native build

Call `buildManagedHostBridge` with absolute `compiler`, `nodeIncludeDirectory`,
`pkgConfig` and unused `outputDirectory` paths. The build requires actual Node
headers and libsystemd development headers/pkg-config metadata (254+, because
the linked barrier API was added in 254). Runtime qualification still requires
manager 259+. The producer supplies fixed C11/Node-API8, optimization and
hardening flags, finite subprocess/output limits and SOURCE_DATE_EPOCH=0.
It inventories the actual compiler-reported headers and rechecks every input
after compilation. It returns source/header/compiler hashes, compiler/package versions, exact
arguments and the produced addon digest. It downloads nothing and never
substitutes manually declared systemd APIs. A missing prerequisite fails before
creating the output directory. A partial failed build is not a usable artifact.

This is a dynamically linked Node-API addon, not a self-contained ELF. Its
explicit direct dependency request includes libsystemd.so.0 and libc.so.6.
The artifact/runtime owner must qualify the relevant loader and transitive ABI
dependencies, including their actual loaded paths and drift policy. Unrelated
OS bytes do not need to be copied into managed components.

## Artifact and HostABI boundary

The constructor takes `{file, digest, verifyHostABI}`. The file must be canonical,
bounded, owned, non-writable and digest-matched. The configuration is captured
at construction. Native loading rejects loader-injection environment variables
and requires Node-API8 support. It uses the normal canonical module load; no
cache-busting or alternative JavaScript realm reconstructs private state.

`verifyHostABI(request)` is an in-process authority port supplied by the actual
artifact/runtime composition, not a serialized approval flag. It must return
retained `assertCurrent()` and `verifyLoaded(actualLibraryPaths)` operations.
The addon reports actual libsystemd/libc library paths using dladdr. The owner
must verify the complete applicable HostABI or managed dependency closure;
matching the two reported direct paths alone is not sufficient. The bridge
does not invent the publisher's descriptor schema or implement that verifier.

Native admission is single-attempt. A rejected ABI, load, currentness check or
native operation remains failed for that bridge instance. A loaded artifact's
file identity and retained ABI authority are rechecked before each operation.

## Validation limits

Local source tests compile the real kernel implementation and run only a
controlled self-query fixture. They cover the genuine self pidfd, kernel facts,
caller-input refusal, artifact/ABI rejection and sticky admission failure.
They do not call a manager, create a scope or send notifications. Modeled
manager/bridge tests exercise the JavaScript gate and refusal paths, not
actual manager acceptance.

Parent reported a hosted Ubuntu26.04 full compile/load/self smoke for the
published v1 source at 3e9690232bd20a8264020dd00fae70cd9aeb12a1. That receipt
does not validate these v2 additions. The coordinated v2 CI probe requires
every new export but invokes none of them. It still executes only actual
self observation and loaded-library inspection.

The unpublished v2 inventory is now exactly ten functions plus contract,
including observeRoleScope and waitParentRetirement. The builder records
nativeExports, the facade requires every export and the self-only probe
rejects a missing observer or retirement wait. There is no optional older
inventory admission. Parent's separate
real-manager CI fixture must verify both C observer phases; no local native
manager execution or full v2 compile/load is claimed here.

The full addon needs a real libsystemd development package. Its compilation,
loaded ABI and manager behavior must be tested on the separately authorized
disposable Ubuntu26.04/systemd259 lane. That lane must prove actual in-unit
A-to-C custody, manager MainPID adoption, A retirement/reparenting, C readiness,
and C death being attributed to that same persistent service. Missing local
headers are not permission to upgrade a local manager or fake acceptance.

Primary API references: [systemd 259 notification API](https://www.freedesktop.org/software/systemd/man/259/sd_notify.html),
[systemd v259 sd-bus header](https://raw.githubusercontent.com/systemd/systemd/v259/src/systemd/sd-bus.h),
[systemd 259 manager interface](https://www.freedesktop.org/software/systemd/man/259/org.freedesktop.systemd1.html),
and [Node 22.23.1 Node-API](https://raw.githubusercontent.com/nodejs/node/v22.23.1/doc/api/n-api.md).
These are authoritative interface sources, not evidence of a completed native
build or real-manager run.
