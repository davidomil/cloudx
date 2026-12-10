import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  manifestDigest,
  resolveComponentClosure,
  validateManifest,
} from "./manifest.mjs";

const digest = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

function candidate() {
  const component = (id, files) => ({
    id,
    version: "reference-contract-only",
    digest: digest(id),
    size: 100,
    installedBytes: files.reduce((total, file) => total + file.size, 0),
    inodes: 100,
    source: {
      format: "tar",
      url: `https://inert.invalid/${id}.tgz`,
      provenance:
        "inert descriptor, not a retained Python distribution or qualification",
    },
    dependencies: [],
    files,
  });
  const file = (path, mode) => ({ path, mode, digest: digest(path), size: 7 });
  return {
    schema: 3,
    release: "runtime-reference-contract-only",
    platform: `linux-${process.arch}`,
    components: [
      component("native", [file("bin/provider", 0o555)]),
      component("core", [
        file("apps/server/helpers/terminal-supervisor.py", 0o444),
      ]),
      component("python-runtime", [file("runtime.json", 0o444)]),
      component("runtime-contracts", [file("host-abi.json", 0o444)]),
    ],
    runtime: {
      python: { componentId: "python-runtime", path: "runtime.json" },
      hostAbi: { componentId: "runtime-contracts", path: "host-abi.json" },
    },
    entrypoints: {
      "credential-claude": {
        componentId: "native",
        path: "bin/provider",
        contract: "credential-provider-cli-v1",
      },
      "credential-supervisor": {
        componentId: "core",
        path: "apps/server/helpers/terminal-supervisor.py",
        contract: "execution-json-v3",
      },
    },
    contracts: { lifecycle: 1, broker: 1, state: "fixture" },
    capabilities: { models: [], settings: [] },
    budgets: {
      fixtureBytes: 0,
      fixtureInodes: 0,
      headroomBytes: 0,
      headroomInodes: 0,
    },
    checks: [],
  };
}

function validate(manifest) {
  return validateManifest(manifest, {
    approvedDigest: manifestDigest(manifest),
  });
}

it("accepts fixed Python-backed credential references without claiming native qualification", () => {
  const manifest = candidate();
  expect(validate(manifest)).toEqual(manifest);
  expect(resolveComponentClosure(manifest, ["native"])).toEqual(
    ["native", "python-runtime", "runtime-contracts"].map(digest).sort(),
  );
  expect(resolveComponentClosure(manifest, ["core"])).toEqual(
    ["core", "python-runtime", "runtime-contracts"].map(digest).sort(),
  );
});

it("accepts the same immutable Python helper in mode0555 without requiring ELF bytes", () => {
  const manifest = candidate();
  manifest.components[1].files[0].mode = 0o555;
  expect(validate(manifest)).toEqual(manifest);
});

it.each([
  "missing-runtime",
  "missing-python",
  "missing-host",
  "extra-runtime-field",
  "extra-reference-field",
  "absent-component",
  "absent-file",
  "executable-metadata",
  "oversized-python",
  "oversized-host",
  "missing-helper",
  "wrong-provider-contract",
  "wrong-helper-contract",
  "extra-provider-args",
  "writable-helper",
])(
  "rejects %s without inferring another runtime or credential path",
  (field) => {
    const manifest = candidate();
    expect(validate(manifest)).toEqual(manifest);
    if (field === "missing-runtime") delete manifest.runtime;
    if (field === "missing-python") delete manifest.runtime.python;
    if (field === "missing-host") delete manifest.runtime.hostAbi;
    if (field === "extra-runtime-field") manifest.runtime.fallback = "python3";
    if (field === "extra-reference-field")
      manifest.runtime.python.approved = true;
    if (field === "absent-component")
      manifest.runtime.python.componentId = "absent";
    if (field === "absent-file") manifest.runtime.python.path = "absent.json";
    if (field === "executable-metadata")
      manifest.components[2].files[0].mode = 0o555;
    if (field === "oversized-python") {
      manifest.components[2].files[0].size = 65537;
      manifest.components[2].installedBytes = 65537;
    }
    if (field === "oversized-host") {
      manifest.components[3].files[0].size = 4 * 1024 * 1024 + 1;
      manifest.components[3].installedBytes = 4 * 1024 * 1024 + 1;
    }
    if (field === "missing-helper")
      delete manifest.entrypoints["credential-supervisor"];
    if (field === "wrong-provider-contract")
      manifest.entrypoints["credential-claude"].contract = "static-only";
    if (field === "wrong-helper-contract")
      manifest.entrypoints["credential-supervisor"].contract =
        "account-credential-supervisor-v1";
    if (field === "extra-provider-args")
      manifest.entrypoints["credential-claude"].args = ["unapproved-operation"];
    if (field === "writable-helper")
      manifest.components[1].files[0].mode = 0o644;
    expect(() => validate(manifest)).toThrow();
  },
);

it("leaves non-native artifact fixtures without runtime admission claims", () => {
  const manifest = candidate();
  delete manifest.runtime;
  delete manifest.entrypoints;
  expect(validate(manifest)).toEqual(manifest);
});
