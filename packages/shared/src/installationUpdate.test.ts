import { expect, it } from "vitest";
import * as shared from "./index.js";
import {
  parseInstallationUpdateAcceptance,
  parseInstallationUpdateRequest,
  parseInstallationUpdateStatus,
} from "./installationUpdate.js";

const digest = `sha256:${"a".repeat(64)}`;
const request = {
  operationId: "update-1",
  expectedGeneration: 1,
  selection: { channel: "main" },
};
const active = {
  generation: 1,
  operationId: "original",
  release: "reviewed-1",
  manifestDigest: digest,
  components: [
    { id: "cloudx-web", version: "1", digest, installedBytes: 4096 },
  ],
  capabilities: { models: ["approved-model"], settings: ["approved-setting"] },
};
const status = {
  protocolVersion: 2,
  available: true,
  active,
  pendingOperationId: "update-1",
  operations: [
    {
      id: "update-1",
      stage: "verifying",
      release: "reviewed-2",
      manifestDigest: digest,
      diagnostic: null,
    },
  ],
};

it.each([{ channel: "main" }, { digest }])(
  "captures one explicit immutable operation selection %j",
  (selection) => {
    const input = { ...request, selection };
    const captured = parseInstallationUpdateRequest(input);
    expect(captured).toEqual(input);
    input.operationId = "changed-after-validation";
    expect(captured.operationId).toBe("update-1");
  },
);

it.each([
  null,
  {},
  { ...request, operationId: "../update" },
  { ...request, operationId: "__proto__" },
  { ...request, expectedGeneration: -1 },
  { ...request, expectedGeneration: 1.5 },
  { ...request, expectedGeneration: Number.MAX_SAFE_INTEGER + 1 },
  { ...request, selection: { channel: "main", digest } },
  { ...request, selection: { channel: "../main" } },
  { ...request, selection: { digest: "main" } },
  { ...request, command: "/bin/sh" },
  { ...request, restoreSnapshotRunId: "old-snapshot" },
])("rejects invalid or legacy activation authority %j", (input) => {
  expect(() => parseInstallationUpdateRequest(input)).toThrow();
});

it("projects the selected approved release and real pending operation without private paths", () => {
  expect(parseInstallationUpdateStatus(status)).toEqual(status);
  const captured = parseInstallationUpdateStatus(status);
  captured.operations[0].diagnostic = "local copy";
  expect(status.operations[0].diagnostic).toBeNull();
});

it("reports unavailable host access without manufacturing an active generation", () => {
  const unavailable = {
    protocolVersion: 2,
    available: false,
    unavailableReason: "The installation host is not configured.",
    active: null,
    operations: [],
    pendingOperationId: null,
  };
  expect(parseInstallationUpdateStatus(unavailable)).toEqual(unavailable);
});

it.each(["preparing", "verifying", "ready", "committed", "active", "failed"])(
  "keeps durable %s distinct from other update stages",
  (stage) => {
    const input = {
      ...status,
      pendingOperationId: ["active", "failed"].includes(stage)
        ? null
        : "update-1",
      operations: [{ ...status.operations[0], stage }],
    };
    expect(parseInstallationUpdateStatus(input)).toEqual(input);
  },
);

it.each([
  { ...status, protocolVersion: 1 },
  { ...status, active: { ...active, generation: 0 } },
  { ...status, active: { ...active, manifestDigest: "moving-main" } },
  { ...status, pendingOperationId: "missing" },
  { ...status, operations: [...status.operations, ...status.operations] },
  { ...status, operations: [{ ...status.operations[0], stage: "succeeded" }] },
  {
    ...status,
    active: {
      ...active,
      components: [{ ...active.components[0], installedBytes: -1 }],
    },
  },
  { ...status, available: false },
  { ...status, backups: [] },
  { ...status, privateRoot: "/private/profile" },
])("rejects ambiguous or private update status %j", (input) => {
  expect(() => parseInstallationUpdateStatus(input)).toThrow();
});

const stages = [
  "preparing",
  "verifying",
  "ready",
  "committed",
  "active",
  "failed",
];
const acceptance = {
  protocolVersion: 2,
  operationId: "update-1",
  stage: "preparing",
};

it("exports the versioned installation contract through the shared entry point", () => {
  expect(shared.parseInstallationUpdateRequest).toBe(
    parseInstallationUpdateRequest,
  );
  expect(shared.parseInstallationUpdateStatus).toBe(
    parseInstallationUpdateStatus,
  );
  expect(shared.parseInstallationUpdateAcceptance).toBe(
    parseInstallationUpdateAcceptance,
  );
});

it.each(stages)(
  "captures the durable %s acknowledgement without needing a status read",
  (stage) => {
    const input = { ...acceptance, stage };
    const captured = parseInstallationUpdateAcceptance(input);
    expect(captured).toEqual(input);
    expect(captured).not.toBe(input);
    input.stage = "failed";
    input.operationId = "another-command";
    expect(captured).toEqual({ ...acceptance, stage });
  },
);

it.each([
  null,
  [],
  {},
  "accepted",
  { ...acceptance, protocolVersion: 1 },
  { ...acceptance, protocolVersion: "2" },
  { ...acceptance, protocolVersion: undefined },
  { ...acceptance, operationId: "../update" },
  { ...acceptance, operationId: "constructor" },
  { ...acceptance, operationId: "prototype" },
  { ...acceptance, operationId: "__proto__" },
  { ...acceptance, operationId: "update\n" },
  { ...acceptance, operationId: "a".repeat(129) },
  { ...acceptance, operationId: "a".repeat(1024 * 1024) },
  { ...acceptance, stage: "accepted" },
  { ...acceptance, stage: "succeeded" },
  { ...acceptance, stage: null },
  { protocolVersion: 2, id: "update-1", stage: "ready" },
  { protocolVersion: 2, operationId: "update-1" },
  { operationId: "update-1", stage: "ready" },
  { ...acceptance, runId: "legacy-update" },
  { ...acceptance, restoreSnapshotRunId: "legacy-snapshot" },
  { ...acceptance, active },
  { ...acceptance, diagnostic: null },
])(
  "rejects invalid, legacy, or extra acknowledgement fields (case %#)",
  (input) => {
    expect(() => parseInstallationUpdateAcceptance(input)).toThrow();
  },
);

it.each(["a", "0", "Update_1.2-3", "a".repeat(128)])(
  "accepts the exact operation identifier %s",
  (operationId) => {
    expect(
      parseInstallationUpdateRequest({ ...request, operationId }).operationId,
    ).toBe(operationId);
    expect(
      parseInstallationUpdateAcceptance({ ...acceptance, operationId })
        .operationId,
    ).toBe(operationId);
    const input = {
      ...status,
      active: { ...active, operationId },
      pendingOperationId: operationId,
      operations: [{ ...status.operations[0], id: operationId }],
    };
    expect(parseInstallationUpdateStatus(input)).toEqual(input);
  },
);

it.each([
  "",
  " ",
  ".hidden",
  "_hidden",
  "-hidden",
  "constructor",
  "prototype",
  "__proto__",
  "a/b",
  "a\\b",
  "a b",
  "é",
  "update\n",
  "update\r",
  "a".repeat(129),
])(
  "rejects the operation identifier %j in every authority field",
  (operationId) => {
    expect(() =>
      parseInstallationUpdateRequest({ ...request, operationId }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateAcceptance({ ...acceptance, operationId }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: { ...active, operationId },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        pendingOperationId: operationId,
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [{ ...status.operations[0], id: operationId }],
      }),
    ).toThrow();
  },
);

it.each([0, Number.MAX_SAFE_INTEGER])(
  "preserves expected generation %s without coercion",
  (expectedGeneration) => {
    expect(
      parseInstallationUpdateRequest({ ...request, expectedGeneration }),
    ).toEqual({ ...request, expectedGeneration });
  },
);

it.each([
  undefined,
  null,
  "1",
  true,
  -1,
  0.5,
  NaN,
  Infinity,
  -Infinity,
  Number.MAX_SAFE_INTEGER + 1,
  1n,
])("rejects unsafe or nonnumeric counts (case %#)", (count) => {
  expect(() =>
    parseInstallationUpdateRequest({ ...request, expectedGeneration: count }),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateStatus({
      ...status,
      active: { ...active, generation: count },
    }),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateStatus({
      ...status,
      active: {
        ...active,
        components: [{ ...active.components[0], installedBytes: count }],
      },
    }),
  ).toThrow();
});

it("accepts the highest safe active generation and zero or maximum installed bytes", () => {
  for (const installedBytes of [0, Number.MAX_SAFE_INTEGER]) {
    const input = {
      ...status,
      active: {
        ...active,
        generation: Number.MAX_SAFE_INTEGER,
        components: [{ ...active.components[0], installedBytes }],
      },
    };
    expect(parseInstallationUpdateStatus(input)).toEqual(input);
  }
});

it.each(["a", "a0-b", "a".repeat(32)])(
  "preserves the exact channel %s",
  (channel) => {
    const input = { ...request, selection: { channel } };
    const captured = parseInstallationUpdateRequest(input);
    expect(captured).toEqual(input);
    expect(captured.selection).not.toBe(input.selection);
    input.selection.channel = "changed";
    expect(captured.selection).toEqual({ channel });
  },
);

it.each([
  "",
  "Main",
  "0main",
  "-main",
  "main_1",
  "main/1",
  " main",
  "main ",
  "main\n",
  "a".repeat(33),
  null,
  1,
])("rejects nonexact channels (case %#)", (channel) => {
  expect(() =>
    parseInstallationUpdateRequest({ ...request, selection: { channel } }),
  ).toThrow();
});

it.each([
  undefined,
  null,
  [],
  {},
  { digest, privateRoot: "/private" },
  { channel: "main", privateRoot: "/private" },
])("rejects missing or open selections (case %#)", (selection) => {
  expect(() =>
    parseInstallationUpdateRequest({ ...request, selection }),
  ).toThrow();
});

it.each([`sha256:${"0".repeat(64)}`, `sha256:${"f".repeat(64)}`])(
  "accepts exact lowercase digests %s",
  (manifestDigest) => {
    const input = { ...request, selection: { digest: manifestDigest } };
    const captured = parseInstallationUpdateRequest(input);
    expect(captured).toEqual(input);
    expect(captured.selection).not.toBe(input.selection);
  },
);

it.each([
  null,
  1,
  "a".repeat(64),
  `SHA256:${"a".repeat(64)}`,
  `sha256:${"A".repeat(64)}`,
  `sha256:${"g".repeat(64)}`,
  `sha256:${"a".repeat(63)}`,
  `sha256:${"a".repeat(65)}`,
  `${digest}\n`,
  `${digest} `,
])(
  "rejects nonexact digests in every digest field (case %#)",
  (invalidDigest) => {
    expect(() =>
      parseInstallationUpdateRequest({
        ...request,
        selection: { digest: invalidDigest },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: { ...active, manifestDigest: invalidDigest },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: {
          ...active,
          components: [{ ...active.components[0], digest: invalidDigest }],
        },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [
          { ...status.operations[0], manifestDigest: invalidDigest },
        ],
      }),
    ).toThrow();
  },
);

const statusRecords: Array<{
  name: string;
  value: Record<string, unknown>;
  wrap: (record: Record<string, unknown>) => unknown;
}> = [
  { name: "status", value: status, wrap: (record) => record },
  {
    name: "active installation",
    value: active,
    wrap: (record) => ({ ...status, active: record }),
  },
  {
    name: "component",
    value: active.components[0],
    wrap: (record) => ({
      ...status,
      active: { ...active, components: [record] },
    }),
  },
  {
    name: "capabilities",
    value: active.capabilities,
    wrap: (record) => ({
      ...status,
      active: { ...active, capabilities: record },
    }),
  },
  {
    name: "operation",
    value: status.operations[0],
    wrap: (record) => ({ ...status, operations: [record] }),
  },
];

it.each(statusRecords)("rejects unknown keys in $name", ({ value, wrap }) => {
  expect(() =>
    parseInstallationUpdateStatus(wrap({ ...value, privateRoot: "/private" })),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateStatus(
      wrap({ ...value, [Symbol("hidden")]: "private" }),
    ),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateStatus(
      wrap(
        JSON.parse(`{${JSON.stringify(value).slice(1, -1)},"__proto__":{}}`),
      ),
    ),
  ).toThrow();
});

it.each(
  statusRecords.flatMap((record) =>
    Object.keys(record.value).map((key) => ({ ...record, key })),
  ),
)("requires $name.$key", ({ value, wrap, key }) => {
  const incomplete = { ...value };
  delete incomplete[key];
  expect(() => parseInstallationUpdateStatus(wrap(incomplete))).toThrow();
});

it.each(statusRecords)(
  "rejects inherited or hidden $name fields",
  ({ value, wrap }) => {
    expect(() =>
      parseInstallationUpdateStatus(wrap(Object.create(value))),
    ).toThrow();
    const hidden = { ...value };
    Object.defineProperty(hidden, Object.keys(value)[0], { enumerable: false });
    expect(() => parseInstallationUpdateStatus(wrap(hidden))).toThrow();
  },
);

it("rejects non-JSON authority objects without invoking accessors", () => {
  const input = { ...request };
  Object.defineProperty(input, "operationId", {
    enumerable: true,
    get: () => {
      throw new Error("Accessor must not run.");
    },
  });
  expect(() => parseInstallationUpdateRequest(input)).toThrow(
    "Invalid installation update request.",
  );
  expect(() =>
    parseInstallationUpdateAcceptance(Object.create(acceptance)),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateRequest({ ...request, [Symbol("private")]: true }),
  ).toThrow();
});

it("accepts JSON records with a null prototype without preserving that prototype", () => {
  const input = Object.assign(Object.create(null), request);
  expect(parseInstallationUpdateRequest(input)).toEqual(request);
  expect(Object.getPrototypeOf(parseInstallationUpdateRequest(input))).toBe(
    Object.prototype,
  );
});

it.each([undefined, null, [], "2", 1, {}])(
  "rejects incomplete status roots (case %#)",
  (input) => {
    expect(() => parseInstallationUpdateStatus(input)).toThrow();
  },
);

it.each([undefined, null, 1, "true"])(
  "does not coerce availability (case %#)",
  (available) => {
    expect(() =>
      parseInstallationUpdateStatus({ ...status, available }),
    ).toThrow();
  },
);

it("allows a configured host before its first active installation", () => {
  const input = {
    protocolVersion: 2,
    available: true,
    active: null,
    pendingOperationId: null,
    operations: [],
  };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
});

it("preserves empty component and capability lists without claiming native qualification", () => {
  const input = {
    ...status,
    active: {
      ...active,
      components: [],
      capabilities: { models: [], settings: [] },
    },
  };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
});

it.each([undefined, null, "", " ", 7, "r".repeat(4097)])(
  "requires a bounded unavailable reason (case %#)",
  (unavailableReason) => {
    expect(() =>
      parseInstallationUpdateStatus({
        protocolVersion: 2,
        available: false,
        active: null,
        pendingOperationId: null,
        operations: [],
        unavailableReason,
      }),
    ).toThrow();
  },
);

it.each([
  { active },
  { operations: status.operations },
  { pendingOperationId: "update-1" },
])("refuses unavailable hosts claiming state (case %#)", (claim) => {
  expect(() =>
    parseInstallationUpdateStatus({
      protocolVersion: 2,
      available: false,
      active: null,
      pendingOperationId: null,
      operations: [],
      unavailableReason: "not configured",
      ...claim,
    }),
  ).toThrow();
});

it("accepts the largest unavailable reason and rejects even undefined reasons on available hosts", () => {
  const input = {
    protocolVersion: 2,
    available: false,
    active: null,
    pendingOperationId: null,
    operations: [],
    unavailableReason: "r".repeat(4096),
  };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
  for (const unavailableReason of [undefined, null, "not configured"]) {
    expect(() =>
      parseInstallationUpdateStatus({ ...status, unavailableReason }),
    ).toThrow();
  }
});

it.each(["active", "failed"])(
  "does not treat the terminal %s operation as pending",
  (stage) => {
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [{ ...status.operations[0], stage }],
      }),
    ).toThrow();
  },
);

it.each([null, undefined, "accepted", "succeeded", "Ready", 1])(
  "rejects unknown durable stages (case %#)",
  (stage) => {
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [{ ...status.operations[0], stage }],
      }),
    ).toThrow();
  },
);

it.each(["", "x".repeat(4096)])(
  "preserves a bounded operation diagnostic (case %#)",
  (diagnostic) => {
    const input = {
      ...status,
      operations: [{ ...status.operations[0], diagnostic }],
    };
    expect(parseInstallationUpdateStatus(input)).toEqual(input);
  },
);

it.each([undefined, false, 1, {}, "x".repeat(4097)])(
  "rejects invalid diagnostics (case %#)",
  (diagnostic) => {
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [{ ...status.operations[0], diagnostic }],
      }),
    ).toThrow();
  },
);

it.each(["", undefined, null, 1, "x".repeat(257)])(
  "requires bounded release and component version strings (case %#)",
  (label) => {
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: { ...active, release: label },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: {
          ...active,
          components: [{ ...active.components[0], version: label }],
        },
      }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        operations: [{ ...status.operations[0], release: label }],
      }),
    ).toThrow();
  },
);

it("preserves the largest release labels and component versions", () => {
  const label = "r".repeat(256);
  const input = {
    ...status,
    active: {
      ...active,
      release: label,
      components: [{ ...active.components[0], version: label }],
    },
    operations: [{ ...status.operations[0], release: label }],
  };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
});

it("accepts the host's 200-operation page plus distinct active and pending records", () => {
  const operations = Array.from({ length: 200 }, (_entry, index) => ({
    ...status.operations[0],
    id: `history-${index}`,
    stage: "failed",
  }));
  const input = {
    ...status,
    operations: [
      ...operations,
      { ...status.operations[0], id: "original", stage: "active" },
      status.operations[0],
    ],
  };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
  expect(() =>
    parseInstallationUpdateStatus({
      ...input,
      operations: [
        ...input.operations,
        { ...status.operations[0], id: "overflow" },
      ],
    }),
  ).toThrow();
});

it("requires unique component IDs and enforces the 256-component limit", () => {
  const components = Array.from({ length: 256 }, (_entry, index) => ({
    ...active.components[0],
    id: `component-${index}`,
  }));
  const input = { ...status, active: { ...active, components } };
  expect(parseInstallationUpdateStatus(input)).toEqual(input);
  expect(() =>
    parseInstallationUpdateStatus({
      ...status,
      active: {
        ...active,
        components: [active.components[0], active.components[0]],
      },
    }),
  ).toThrow();
  expect(() =>
    parseInstallationUpdateStatus({
      ...status,
      active: {
        ...active,
        components: [
          ...components,
          { ...active.components[0], id: "overflow" },
        ],
      },
    }),
  ).toThrow();
});

it.each(["../component", "constructor", "prototype", "a".repeat(129)])(
  "rejects invalid component IDs %s",
  (id) => {
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: { ...active, components: [{ ...active.components[0], id }] },
      }),
    ).toThrow();
  },
);

it.each(["models", "settings"])(
  "bounds and copies the %s capability list",
  (capability) => {
    for (const entries of [
      Array.from({ length: 2048 }, () => "x"),
      ["x".repeat(512)],
      ["", " exact value ", "é", "🚀"],
    ]) {
      const input = {
        ...status,
        active: {
          ...active,
          capabilities: { ...active.capabilities, [capability]: entries },
        },
      };
      expect(parseInstallationUpdateStatus(input)).toEqual(input);
    }
    for (const entries of [
      Array.from({ length: 2049 }, () => "x"),
      ["x".repeat(513)],
      [null],
      [1],
      new Array(1),
      {},
      null,
    ]) {
      expect(() =>
        parseInstallationUpdateStatus({
          ...status,
          active: {
            ...active,
            capabilities: { ...active.capabilities, [capability]: entries },
          },
        }),
      ).toThrow();
    }
  },
);

it.each([undefined, null, {}, new Array(1), [undefined]])(
  "requires dense component and operation arrays (case %#)",
  (entries) => {
    expect(() =>
      parseInstallationUpdateStatus({ ...status, operations: entries }),
    ).toThrow();
    expect(() =>
      parseInstallationUpdateStatus({
        ...status,
        active: { ...active, components: entries },
      }),
    ).toThrow();
  },
);

it("copies every nested status value without mutating the input", () => {
  const input = structuredClone(status);
  const captured = parseInstallationUpdateStatus(input);
  expect(captured).toEqual(input);
  expect(captured).not.toBe(input);
  expect(captured.active).not.toBe(input.active);
  expect(captured.active!.components).not.toBe(input.active.components);
  expect(captured.active!.components[0]).not.toBe(input.active.components[0]);
  expect(captured.active!.capabilities).not.toBe(input.active.capabilities);
  expect(captured.active!.capabilities.models).not.toBe(
    input.active.capabilities.models,
  );
  expect(captured.active!.capabilities.settings).not.toBe(
    input.active.capabilities.settings,
  );
  expect(captured.operations).not.toBe(input.operations);
  expect(captured.operations[0]).not.toBe(input.operations[0]);
  input.active.capabilities.models.push("later-model");
  input.active.components[0].installedBytes = 0;
  captured.active!.capabilities.settings.push("local-setting");
  captured.operations[0].release = "local-release";
  expect(captured.active!.capabilities.models).toEqual(
    active.capabilities.models,
  );
  expect(captured.active!.components).toEqual(active.components);
  expect(input.active.capabilities.settings).toEqual(
    active.capabilities.settings,
  );
  expect(input.operations).toEqual(status.operations);
});

function statusWithJsonBytes(byteLength: number) {
  const input = structuredClone(status);
  input.active.capabilities.models = Array.from({ length: 2000 }, () =>
    "m".repeat(512),
  );
  input.active.capabilities.settings = Array.from({ length: 40 }, () =>
    "s".repeat(400),
  );
  const operation = { ...input.operations[0], diagnostic: "" };
  const sized = { ...input, operations: [operation] };
  const padding =
    byteLength - new TextEncoder().encode(JSON.stringify(sized)).byteLength;
  expect(padding).toBeGreaterThanOrEqual(0);
  expect(padding).toBeLessThanOrEqual(4096);
  operation.diagnostic = "d".repeat(padding);
  expect(new TextEncoder().encode(JSON.stringify(sized)).byteLength).toBe(
    byteLength,
  );
  return sized;
}

it.each([1024 * 1024 - 1, 1024 * 1024])(
  "accepts complete JSON of exactly %s bytes",
  (byteLength) => {
    const input = statusWithJsonBytes(byteLength);
    expect(parseInstallationUpdateStatus(input)).toEqual(input);
  },
);

it("rejects complete JSON one byte over 1 MiB even when each field is within its limit", () => {
  expect(() =>
    parseInstallationUpdateStatus(statusWithJsonBytes(1024 * 1024 + 1)),
  ).toThrow("exceeds 1 MiB");
});

it.each(["é", "\0"])(
  "counts UTF-8 and JSON escaping in the complete byte budget (case %#)",
  (character) => {
    const input = {
      ...status,
      active: {
        ...active,
        capabilities: {
          models: Array.from({ length: 1024 }, () => character.repeat(512)),
          settings: [],
        },
      },
    };
    expect(
      new TextEncoder().encode(JSON.stringify(input)).byteLength,
    ).toBeGreaterThan(1024 * 1024);
    expect(() => parseInstallationUpdateStatus(input)).toThrow("exceeds 1 MiB");
  },
);
