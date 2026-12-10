# Managed host native bridge prerequisite

This source is not an installed host, custody grant or P1 closure. No default
consumer imports it yet. The selected consumer is one persistent user-manager
notify service. Original coordinator A and original Node IPC child C stay in
that service. Parent-owned composition must establish custody, prepare C,
retire A and join C's actual final readiness.

## Native contract

`ManagedHostNativeBridge` exposes only five argument-free operations:

- `observeSelf()` reads bounded actual Linux self facts.
- `observeService()` queries the real user manager for the self pidfd's unit.
- `claimMain()` sends this process's real pidfd as the sole `MAINPIDFD=1` fd.
- `restrictNotifications()` sends the fixed `NOTIFYACCESS=main` message.
- `ready()` sends the fixed READY message only when this process is MainPID and
  its actual parent is the observed manager.

The native layer requires systemd 259+, the same actual manager UID and
PID/mount/network namespaces, a real positive MainPID, an exact self cgroup and
a nonzero InvocationID. The managed unit must use Type=notify, ExitType=main,
Restart=no, KillMode=control-group and SendSIGKILL=yes. Mutating operations
require the exact activating/start phase. MainPID claim requires the old
MainPID to be this child's actual parent. Each notification uses an explicit
positive sender PID, a bounded barrier, and before/after manager observations.
READY additionally observes an active service afterwards. These checks do not
substitute for the original IPC custody or expected parent-retirement receipt.

The bridge does not launch, signal, wait on, adopt or supervise a provider tree.
It does not accept a caller PID, raw fd, notification string, manager address,
unit name or authorization boolean. It does not move A/C into transient scopes.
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
They do not call a manager or send notifications.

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
