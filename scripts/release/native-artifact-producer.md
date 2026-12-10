# Pinned native artifact descriptors

`NativeArtifactProducer.produceSingleFile()` is a build-only producer. It reads an
already acquired, canonical owned `<sha256-hex>.bin` in its `artifactDirectory`,
streams its exact size and SHA256, and checks stable regular-file identity before
returning a component descriptor. It does not copy, rename or execute the input,
download a payload, invoke an installer, sign an approval or publish anything.

```js
const producer = new NativeArtifactProducer({ artifactDirectory });
const component = await producer.produceSingleFile({
  id: "claude-native",
  version: selectedVersion,
  pin: { digest: selectedDigest, size: selectedSize,
    url: exactVendorUrl, provenance: reviewedProvenance },
  path: "bin/claude",
  mode: 0o555,
});
```

All example values are unresolved inputs, not a vendor pin or qualification.
The publisher must obtain the actual version/platform payload digest and size
from genuinely verified vendor metadata. Matching supplied local pins proves
transport identity, not vendor-signature authority, runtime ABI completeness,
account access or qualification. No `approved` flag or fixture signature creates
those authorities. Claude public mirroring is not authorized.

Production release manifests use schema3 and require each `source.format` to be
`tar` or `single-file`. The existing core assembler and seven-argument CLI remain
the schema3 **unqualified assembly** producer; `packComponent()` emits explicit
`tar` sources. Shared runtime references and fixed credential contracts do not
by themselves approve their runtime contents or native behavior.

The unqualified receipt records `nativeRequirements` for its fixed selected
managed bridge loader. This declares an input that a managed producer must
acquire and qualify. It does not include an ambient addon or mark that input
approved. Runtime graph inspection still rejects other computed native imports.

When present, `runtime` has exactly `python` and `hostAbi` references, each
`{componentId, path}` naming an inventoried mode0444 JSON file. Their managed
component dependencies are automatic roots of `resolveComponentClosure()`.
Credential entries require these references and the fixed `execution-json-v3`
Python helper. The Python descriptor has a 64KiB bound and the external-host
inventory has a 4MiB bound, exported as `runtimeInventoryLimits`. The runtime
owner verifies each component and exact bounded JSON bytes before interpreting
their closed inner schemas. External host dependencies remain NoGC; drift
blocks new admission. The publisher does not implement that runtime verifier.

Local approval verification uses `<sha256-hex>.tgz` for `tar` and
`<sha256-hex>.bin` for `single-file`. It verifies every component locally; the
existing Ed25519 approval envelope and signature input do not change. It does
not issue native qualification. No omitted-format defaults, sniffing, retries or
legacy adapters exist.

A single-file component declares exactly one destination file. Transport and
installed file size/digest must match. Its inode budget counts that file, each
parent directory, the component root and its receipt exactly. Installation
streams directly into an exclusive file inside private owned staging, then
verifies, freezes and publishes the same tree without a second payload copy.
Admission does not reserve a tar archive for this format. Failed staging remains
under its original operation attempt; existing collection can retire it only
when that owning operation has reached an eligible terminal state. Unknown
failures are not an instruction to discard their evidence.
