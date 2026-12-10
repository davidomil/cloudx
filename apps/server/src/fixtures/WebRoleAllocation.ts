import type { RoleAllocation } from "../../../../scripts/release/role-launches.mjs";

export function webRoleAllocation(
  overrides: Partial<RoleAllocation> = {},
): RoleAllocation {
  return {
    schema: 1,
    installationRoot: "/installation",
    allocationId: "web-allocation",
    allocationDigest: `sha256:${"b".repeat(64)}`,
    hostInstanceId: "host",
    operationId: "update",
    attempt: "attempt",
    role: "web",
    generation: 2,
    manifestDigest: `sha256:${"a".repeat(64)}`,
    componentDigest: `sha256:${"c".repeat(64)}`,
    components: [`sha256:${"c".repeat(64)}`],
    componentDirectories: ["/artifacts/web"],
    entrypoint: { componentId: "web", path: "web.mjs" },
    interpreter: { componentId: "web", path: "node" },
    bootstrap: { componentId: "web", path: "bootstrap.mjs" },
    command: "/artifacts/web/node",
    args: ["/artifacts/web/bootstrap.mjs"],
    entry: "/artifacts/web/web.mjs",
    endpoint: "/private/web.sock",
    lifecycleEndpoint: "/private/lifecycle.sock",
    assetsDirectory: "/artifacts/web/public",
    observationHost: "cloudx.example",
    configurationDigest: `sha256:${"d".repeat(64)}`,
    stage: "accepted",
    ...overrides,
  };
}
