import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { validateRuntimeCompatibility } from "./runtime-compatibility.mjs";

const digest = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function readerOnlyMetadata() {
  const sources = {
    "entry.mjs":
      'import { protocol } from "./protocol.mjs"; export { protocol };\n',
    "protocol.mjs": "export const protocol = 2;\n",
  };
  const files = Object.entries(sources).map(([path, source]) => ({
    path,
    digest: digest(source),
    size: Buffer.byteLength(source),
    mode: path === "entry.mjs" ? 0o555 : 0o444,
  }));
  const value = {
    schema: 1,
    role: "web",
    entrypoint: "entry.mjs",
    terminalOutputProtocol: 2,
    implementation: files.map(({ path, digest }) => ({ path, digest })),
  };
  return { value, options: { role: "web", entrypoint: "entry.mjs", files } };
}

it("returns independent deeply frozen JSON for structurally valid reader-only metadata", () => {
  const { value, options } = readerOnlyMetadata();
  const validated = validateRuntimeCompatibility(value, options);
  expect(validated).toEqual(value);
  expect(validated).not.toBe(value);
  expect(Object.isFrozen(validated)).toBe(true);
  expect(Object.isFrozen(validated.implementation)).toBe(true);
  expect(validated.implementation.every(Object.isFrozen)).toBe(true);
  value.implementation[0].digest = digest("changed");
  expect(validated.implementation[0].digest).toBe(options.files[0].digest);
});

it.each([
  ["null", () => null],
  ["array", () => []],
  ["extra key", (value) => ({ ...value, generated: true })],
  ["missing key", ({ schema, ...value }) => value],
  ["schema", (value) => ({ ...value, schema: 2 })],
  ["role", (value) => ({ ...value, role: "lifecycle" })],
  ["unknown role", (value) => ({ ...value, role: "broker" })],
  ["entrypoint", (value) => ({ ...value, entrypoint: "protocol.mjs" })],
  [
    "noninteger protocol",
    (value) => ({ ...value, terminalOutputProtocol: 1.5 }),
  ],
  ["zero protocol", (value) => ({ ...value, terminalOutputProtocol: 0 })],
  ["negative protocol", (value) => ({ ...value, terminalOutputProtocol: -1 })],
  [
    "unsafe protocol",
    (value) => ({ ...value, terminalOutputProtocol: 2 ** 53 }),
  ],
  ["string protocol", (value) => ({ ...value, terminalOutputProtocol: "2" })],
  [
    "infinite protocol",
    (value) => ({ ...value, terminalOutputProtocol: Infinity }),
  ],
  ["no implementation", (value) => ({ ...value, implementation: [] })],
  ["nonarray implementation", (value) => ({ ...value, implementation: {} })],
  [
    "too many files",
    (value) => ({
      ...value,
      implementation: Array(257).fill(value.implementation[0]),
    }),
  ],
  [
    "sparse implementation",
    (value) => ({ ...value, implementation: Array(2) }),
  ],
  [
    "unsorted files",
    (value) => ({
      ...value,
      implementation: value.implementation.toReversed(),
    }),
  ],
  [
    "duplicate files",
    (value) => ({
      ...value,
      implementation: [value.implementation[0], value.implementation[0]],
    }),
  ],
  [
    "missing entrypoint",
    (value) => ({ ...value, implementation: value.implementation.slice(1) }),
  ],
  ["null reference", (value) => ({ ...value, implementation: [null] })],
  [
    "extra reference key",
    (value) => ({
      ...value,
      implementation: [{ ...value.implementation[0], size: 1 }],
    }),
  ],
  [
    "wrong hash",
    (value) => ({
      ...value,
      implementation: [
        { ...value.implementation[0], digest: digest("other bytes") },
      ],
    }),
  ],
  [
    "malformed hash",
    (value) => ({
      ...value,
      implementation: [{ ...value.implementation[0], digest: "sha256:2" }],
    }),
  ],
  [
    "unowned reference",
    (value) => ({
      ...value,
      implementation: [
        ...value.implementation,
        { path: "unowned.mjs", digest: digest("other component") },
      ],
    }),
  ],
  [
    "traversal",
    (value) => ({
      ...value,
      implementation: [
        { path: "../entry.mjs", digest: value.implementation[0].digest },
      ],
    }),
  ],
  [
    "absolute path",
    (value) => ({
      ...value,
      implementation: [
        { path: "/entry.mjs", digest: value.implementation[0].digest },
      ],
    }),
  ],
  [
    "noncanonical path",
    (value) => ({
      ...value,
      implementation: [
        { path: "./entry.mjs", digest: value.implementation[0].digest },
      ],
    }),
  ],
  [
    "backslash",
    (value) => ({
      ...value,
      implementation: [
        { path: "dir\\entry.mjs", digest: value.implementation[0].digest },
      ],
    }),
  ],
])("refuses %s in reader-only metadata", (_, change) => {
  const { value, options } = readerOnlyMetadata();
  expect(() => validateRuntimeCompatibility(change(value), options)).toThrow();
});

it.each(["web", "lifecycle"])(
  "rejects %s metadata self-reference even with a matching declared file",
  (role) => {
    const { value, options } = readerOnlyMetadata();
    value.role = options.role = role;
    const reference = {
      path: `runtime-compatibility/${role}.json`,
      digest: digest("reader-only metadata"),
    };
    value.implementation.push(reference);
    options.files.push({ ...reference, size: 10, mode: 0o444 });
    expect(() => validateRuntimeCompatibility(value, options)).toThrow(
      /metadata|self/i,
    );
  },
);

it.each(["size", "mode", "duplicate", "entrypoint mode", "role", "entrypoint"])(
  "refuses invalid %s context",
  (field) => {
    const { value, options } = readerOnlyMetadata();
    if (field === "size") options.files[0].size = -1;
    if (field === "mode") options.files[1].mode = 0o644;
    if (field === "duplicate") options.files.push(options.files[0]);
    if (field === "entrypoint mode") options.files[0].mode = 0o444;
    if (field === "role") options.role = "host";
    if (field === "entrypoint") options.entrypoint = "../entry.mjs";
    expect(() => validateRuntimeCompatibility(value, options)).toThrow();
  },
);

it("accepts the maximum safe protocol without interpreting its meaning", () => {
  const { value, options } = readerOnlyMetadata();
  value.terminalOutputProtocol = Number.MAX_SAFE_INTEGER;
  expect(
    validateRuntimeCompatibility(value, options).terminalOutputProtocol,
  ).toBe(Number.MAX_SAFE_INTEGER);
});

it("does not run getters or accept non-JSON properties as metadata", () => {
  const { value, options } = readerOnlyMetadata();
  Object.defineProperty(value, "terminalOutputProtocol", {
    get() {
      throw new Error("must not execute");
    },
  });
  expect(() => validateRuntimeCompatibility(value, options)).toThrow(
    /JSON|data|keys/,
  );
  const symbolic = readerOnlyMetadata();
  symbolic.value[Symbol("extra")] = true;
  expect(() =>
    validateRuntimeCompatibility(symbolic.value, symbolic.options),
  ).toThrow();
});

it("accepts 256 sorted owned implementation files but rejects a 257th", () => {
  const { value, options } = readerOnlyMetadata();
  for (let index = 0; index < 254; index++) {
    const file = {
      path: `support/${String(index).padStart(3, "0")}.mjs`,
      digest: digest(String(index)),
      size: 1,
      mode: 0o444,
    };
    options.files.push(file);
    value.implementation.push({ path: file.path, digest: file.digest });
  }
  expect(
    validateRuntimeCompatibility(value, options).implementation,
  ).toHaveLength(256);
  value.implementation.push({
    path: "support/last.mjs",
    digest: digest("last"),
  });
  expect(() => validateRuntimeCompatibility(value, options)).toThrow();
});
