import { randomUUID } from "node:crypto";
import type { HardwareTypeProvider } from "@cloudx/plugin-api";
import type {
  HardwareItem,
  HardwareConnectionResult,
  HardwareItemDraft,
  HardwareMutationResult,
  HardwareOwner,
  HardwareJobEvidence,
  HardwareReservationRecord,
  HardwareTypeDescriptor,
  JsonObject,
  OperationReceipt,
  ProviderOutcome,
} from "@cloudx/shared";
import { HardwareService } from "../../../apps/server/src/hardware/HardwareService.js";
import { HardwareSshPasswords } from "../../../apps/server/src/hardware/HardwareSshPasswords.js";
import { hardwareCredentialResolver } from "../../../apps/server/src/hardware/hardwareCredentials.js";
import { PathPolicy } from "../../../apps/server/src/pathPolicy.js";
import {
  SshHardwareProvider,
  sshHardwareDescriptor,
} from "../../../apps/server/src/hardware/transports/SshHardwareProvider.js";
import {
  UartHardwareProvider,
  uartHardwareDescriptor,
} from "../../../apps/server/src/hardware/transports/UartHardwareProvider.js";

export const operator: HardwareOwner = { kind: "user", userId: "local" };
export const worker: HardwareOwner = {
  kind: "agent",
  tabId: "fixture-claude",
  providerId: "claude",
  executionId: "execution-1",
  ownerPluginId: "forge",
  logicalRunId: "validation-run",
  workerId: "worker-1",
  attemptId: "attempt-1",
};
export interface Invocation {
  operationId: string;
  input: JsonObject;
}

/** Real persistence, admission, hooks and HTTP routes; deterministic device I/O only. */
export class HardwareBrowserService {
  readonly invocations: Invocation[] = [];
  readonly registrations: {
    input: JsonObject;
    reservationId: string;
    generation: number;
  }[] = [];
  readonly connections: { authKind: string; credentialRefId?: string }[] = [];
  readonly connectionChecks: JsonObject[] = [];
  readonly keySetups: JsonObject[] = [];
  keySetupGate?: Promise<void>;
  keySetupOutcome?: ProviderOutcome<JsonObject>;
  connectionCheckGate?: Promise<void>;
  connectionCheckOutcome?: ProviderOutcome<HardwareConnectionResult>;
  registrationGate?: Promise<void>;
  registrationOutcome?: ProviderOutcome<JsonObject>;
  invokeGate?: Promise<void>;
  connectGate?: Promise<void>;
  connectOutcome?: ProviderOutcome<never>;
  jobReconciliationOutcome?: ProviderOutcome<HardwareJobEvidence>;
  readonly service: HardwareService;
  ssh!: HardwareItem;
  uart!: HardwareItem;
  constructor(
    readonly root: string,
    readonly passwords = new HardwareSshPasswords(root),
  ) {
    const pathPolicy = new PathPolicy([root]);
    const ssh = new SshHardwareProvider({ pathPolicy });
    const uart = new UartHardwareProvider({ pathPolicy });
    const providers = [
      this.provider(
        sshHardwareDescriptor,
        (value) => ssh.parseConfig(value) as unknown as JsonObject,
      ),
      this.provider(
        uartHardwareDescriptor,
        (value) => uart.parseConfig(value) as unknown as JsonObject,
      ),
    ];
    this.service = new HardwareService({
      dataDir: root,
      pathPolicy,
      registry: {
        values: () => providers,
        get: (id) => {
          const provider = providers.find(
            (value) => value.descriptor.id === id,
          );
          if (!provider) throw new Error(`Missing provider ${id}`);
          return provider;
        },
      },
      ownerState: () => "active",
      resolveCredential: hardwareCredentialResolver({}, passwords),
      discardCredential: (id) => passwords.discardRegistration(id),
    });
  }
  private provider(
    descriptor: HardwareTypeDescriptor,
    parseConfig: (value: unknown) => JsonObject,
  ): HardwareTypeProvider<JsonObject> {
    return {
      descriptor,
      parseConfig,
      inspectEndpoint: async (config) => ({
        resourceKeys: [
          `${descriptor.id}:${String(config.host ?? config.devicePath)}:${config.port ?? ""}`,
        ],
        ready: config.host !== "offline.example",
        blockers:
          config.host === "offline.example"
            ? ["Fixture endpoint unavailable"]
            : [],
      }),
      describeAccess: () => ({
        summary: "Controlled browser-test endpoint",
        details: {},
      }),
      ...(descriptor.id === "hardware.ssh"
        ? {
            setupKey: async (config, input, context) => {
              context.registerCleanup(async () => ({
                state: "completed",
                value: null,
              }));
              await context.resolveCredential(String(input.credentialRefId));
              this.keySetups.push(structuredClone(config));
              await this.keySetupGate;
              return (
                this.keySetupOutcome ?? {
                  state: "completed",
                  value: {
                    config: {
                      ...config,
                      auth: {
                        kind: "identity_file",
                        path: `${this.root}/managed-ssh-key`,
                      },
                    },
                    connectionCheck: { online: true },
                  },
                }
              );
            },
            checkConnection: async (config, context) => {
              context.registerCleanup(async () => ({
                state: "completed",
                value: null,
              }));
              const auth = config.auth as JsonObject;
              if (auth.kind === "password")
                await context.resolveCredential(String(auth.credentialRefId));
              this.connectionChecks.push(structuredClone(config));
              await this.connectionCheckGate;
              return (
                this.connectionCheckOutcome ?? {
                  state: "completed",
                  value: { online: true },
                }
              );
            },
          }
        : {}),
      registerKey: async (_config, input, context) => {
        context.registerCleanup(async () => ({
          state: "completed",
          value: null,
        }));
        if (typeof input.credentialRefId === "string")
          await context.resolveCredential(input.credentialRefId);
        this.registrations.push({
          input: structuredClone(input),
          reservationId: context.reservation.reservationId,
          generation: context.reservation.generation,
        });
        await this.registrationGate;
        return (
          this.registrationOutcome ?? {
            state: "completed",
            value: { registered: true },
          }
        );
      },
      connect: async (config, context) => {
        const auth = config.auth as JsonObject | undefined;
        if (auth?.kind === "password")
          await context.resolveCredential(String(auth.credentialRefId));
        this.connections.push({
          authKind: String(auth?.kind ?? "uart"),
          ...(typeof auth?.credentialRefId === "string"
            ? { credentialRefId: auth.credentialRefId }
            : {}),
        });
        const close = async () => ({
          state: "completed" as const,
          value: null,
        });
        context.registerCleanup(close);
        await this.connectGate;
        if (this.connectOutcome) return this.connectOutcome;
        return {
          state: "completed",
          value: {
            close,
            invoke: async (operationId, input) =>
              this.invoke(operationId, input),
            inspectEnvironment: async () => ({
              state: "completed",
              value: {
                machineId: "1".repeat(32),
                bootId: "11111111-1111-4111-8111-111111111111",
              },
            }),
            reconcileJob: async () =>
              this.jobReconciliationOutcome ?? {
                state: "completed",
                value: {
                  state: "completed",
                  machineId: "1".repeat(32),
                  bootId: "11111111-1111-4111-8111-111111111111",
                  jobBootId: "11111111-1111-4111-8111-111111111111",
                  result: {
                    exitCode: 0,
                    stdout: "aarch64\n",
                    stderr: "",
                    truncated: false,
                    durationMs: 2,
                    timedOut: false,
                  },
                },
              },
          },
        };
      },
    };
  }
  private async invoke(
    operationId: string,
    input: JsonObject,
  ): Promise<ProviderOutcome<JsonObject>> {
    this.invocations.push({ operationId, input: structuredClone(input) });
    await this.invokeGate;
    if (input.script === "uncertain")
      return {
        state: "unknown",
        error: { code: "FIXTURE_LOST", message: "Remote result is unknown." },
      };
    if (operationId === "ssh.exec" || operationId === "ssh.job")
      return {
        state: "completed",
        value: {
          exitCode: input.script === "exit 7" ? 7 : 0,
          stdout: "aarch64\n",
          stderr: "",
          truncated: false,
          durationMs: 2,
          ...(operationId === "ssh.job" ? { timedOut: false } : {}),
        },
      };
    if (operationId === "ssh.upload" || operationId === "ssh.download")
      return {
        state: "completed",
        value: {
          bytesTransferred: 8,
          destination:
            operationId === "ssh.upload" ? input.remotePath : input.localPath,
          completed: true,
        },
      };
    if (operationId === "uart.read")
      return {
        state: "completed",
        value: {
          dataBase64: Buffer.from("Boot ready\nµart").toString("base64"),
          bytesRead: Buffer.byteLength("Boot ready\nµart"),
          timedOut: true,
          truncated: false,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        },
      };
    if (operationId === "uart.write")
      return {
        state: "completed",
        value: {
          bytesWritten: Buffer.from(String(input.dataBase64), "base64").length,
          drained: true,
        },
      };
    return {
      state: "completed",
      value: { rts: input.rts ?? false, dtr: input.dtr ?? false },
    };
  }
  async mutate(
    action: string,
    input: Record<string, unknown>,
    owner = operator,
  ): Promise<HardwareMutationResult> {
    return this.service.execute(
      action,
      { requestId: randomUUID(), ...input },
      owner,
    ) as Promise<HardwareMutationResult>;
  }
  async scheduleRecovery() {
    await (
      this.service as unknown as {
        change(
          update: (next: { reservations: HardwareReservationRecord[] }) => void,
        ): Promise<void>;
      }
    ).change((next) => {
      for (const claim of next.reservations)
        if (claim.recovery?.nextCheckAt)
          claim.recovery.nextCheckAt = "2000-01-01T00:00:00.000Z";
    });
    await (
      this.service as unknown as { checkScheduledStatuses(): Promise<void> }
    ).checkScheduledStatuses();
  }
  async settled(receipt: OperationReceipt, owner = operator) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = (await this.service.execute(
        "hardware.receipt.get",
        { requestId: receipt.requestId },
        owner,
      )) as { receipt: OperationReceipt };
      if (result.receipt.state !== "running") return result.receipt;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Operation ${receipt.requestId} remained pending.`);
  }
  async addItem(patch: Partial<HardwareItemDraft>) {
    const state = await this.service.snapshot(operator);
    const { receipt } = await this.mutate("hardware.items.create", {
      item: {
        name: "Additional item",
        description: "",
        enabled: true,
        physicalResourceId: state.groups[0]!.id,
        typeId: "hardware.ssh",
        configVersion: 1,
        config: this.sshConfig("additional.example"),
        tagIds: [],
        notes: "",
        statuses: [],
        hooks: {},
        ...patch,
      },
    });
    return receipt.result!.item as unknown as HardwareItem;
  }
  sshConfig(host = "atlas.example"): JsonObject {
    return {
      host,
      port: 22,
      username: "root",
      auth: { kind: "agent" },
      connectTimeoutMs: 5000,
      onlineCheckIntervalMs: null,
    };
  }
  async init() {
    await this.service.init();
    for (const name of ["Rack A", "Rack B"])
      await this.mutate("hardware.groups.create", { name });
    for (const label of ["ARM64", "Linux", "Serial"])
      await this.mutate("hardware.tags.create", {
        label,
        description: `${label} capability`,
      });
    for (const [label, valueType] of [
      ["Up", "boolean"],
      ["Busy", "boolean"],
      ["OS", "text"],
      ["Health", "enum"],
    ])
      await this.mutate("hardware.statuses.create", {
        label,
        valueType,
        ...(valueType === "enum" ? { enumValues: ["ready", "blocked"] } : {}),
      });
    const state = await this.service.snapshot(operator);
    this.ssh = await this.addItem({
      name: "Atlas SSH",
      description: "ARM validation node",
      config: this.sshConfig(),
      tagIds: state.tags.slice(0, 2).map((tag) => tag.id),
      notes: "Do not reboot. Run uname -m to validate.",
      statuses: state.statusDefinitions.slice(0, 2).map((definition, i) => ({
        revision: 1,
        definitionId: definition.id,
        source: "manual",
        value: i === 0,
      })),
    });
    this.uart = await this.addItem({
      name: "Orion UART",
      physicalResourceId: state.groups[1]!.id,
      typeId: "hardware.uart",
      config: {
        devicePath: `${this.root}/serial-orion`,
        baudRate: 115200,
        dataBits: 8,
        stopBits: 1,
        parity: "none",
        flowControl: "none",
      },
      tagIds: [state.tags[2]!.id],
      notes: "RTS/DTR can reset this board.",
    });
  }
}
