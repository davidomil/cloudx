import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { InstallationUpdateStatus } from "@cloudx/shared";
import {
  CloudxUpdatePanel,
  type CloudxUpdateController,
} from "./CloudxUpdatePanel.js";

const digest = `sha256:${"a".repeat(64)}`;
const active: NonNullable<InstallationUpdateStatus["active"]> = {
  generation: 2,
  operationId: "original",
  release: "approved-2",
  manifestDigest: digest,
  components: [
    { id: "cloudx-web", version: "2.0", digest, installedBytes: 4096 },
    { id: "codex", version: "0.155.1", digest, installedBytes: 1024 ** 3 },
  ],
  capabilities: { models: [], settings: [] },
};

function render(installation = active) {
  const update: CloudxUpdateController = {
    status: {
      protocolVersion: 2,
      available: true,
      active: installation,
      pendingOperationId: null,
      operations: [],
    },
    channel: "main",
    starting: false,
    checking: false,
    start: vi.fn(),
    check: vi.fn(),
    selectChannel: vi.fn(),
  };
  return renderToStaticMarkup(createElement(CloudxUpdatePanel, { update }));
}

it("labels declared component sizes without claiming measured update capacity or peak usage", () => {
  const markup = render();
  expect(markup).toContain("4.00 KiB");
  expect(markup).toContain("1.00 GiB");
  expect(markup).toContain("Declared installed size");
  expect(markup).toContain("not measured peak update usage");
  expect(markup).not.toMatch(
    /Recheck update capacity|Resume update|snapshot|backups|workspace cleanup|trash/i,
  );
});

it("shows each version and digest without inventing a storage measurement", () => {
  const markup = render();
  for (const text of ["cloudx-web", "2.0", "codex", "0.155.1", digest])
    expect(markup).toContain(text);
  expect(markup).not.toMatch(
    /safety margin|available bytes|reclaimable|more needed/i,
  );
});

it("does not turn absent declarations into zero-byte measurements or account entitlements", () => {
  const markup = render({ ...active, components: [] });
  expect(markup).not.toContain("0 B");
  for (const text of [
    "No component versions declared",
    "No models declared",
    "No settings declared",
    "not account-specific model access",
  ])
    expect(markup).toContain(text);
});
