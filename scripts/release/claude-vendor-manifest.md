# Claude transport provenance

`ClaudeVendorManifest` is a build-only verifier for pinned Linux Claude releases.
It verifies a detached vendor manifest signature with explicit publisher GnuPG
tools and the Anthropic primary fingerprint documented at
<https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing>.
It returns the exact selected version/platform's digest, size, direct vendor URL
and provenance for `NativeArtifactProducer.produceSingleFile()`.

Supply canonical owned metadata files, canonical absolute GnuPG tool paths and an
owned mode0700 scratch directory. Each metadata file is limited to 256 KiB. Each
tool invocation has a 10-second deadline and 64 KiB output limit. Verification uses
private captured metadata, an explicit keyring and home, and no user GnuPG state
or automatic key retrieval. Scratch is removed after joined verification. A
changed scratch identity prevents deletion and reports cleanup uncertainty.

The publisher's toolchain is trusted build infrastructure. `gpgv` does not check
key expiry or revocation; release approval must separately establish current key
policy. A good signature establishes transport provenance against the documented
fingerprint. It does not acquire, execute or qualify a provider, grant account
access, prove a complete runtime, sign a CloudX release or permit public mirroring.
`NativeArtifactProducer` must still verify the actual payload. Candidate/native
qualification and CloudX approval remain separate gates.

The public 2.1.331 metadata fixtures preserve the exact bytes fetched from:

- `https://downloads.claude.ai/claude-code-releases/2.1.331/manifest.json`
- `https://downloads.claude.ai/claude-code-releases/2.1.331/manifest.json.sig`
- `https://downloads.claude.ai/keys/claude-code.asc`

They contain no provider binary, signing secret or account data. Their genuine
signature tests run offline. The deliberately foreign-key tool fixture is a
negative test; no mocked verifier creates a successful pin.
