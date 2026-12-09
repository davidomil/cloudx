import path from "node:path";
import {
  parseInstallationUpdateAcceptance,
  parseInstallationUpdateRequest,
  parseInstallationUpdateStatus,
  type InstallationUpdateAcceptance,
  type InstallationUpdateStatus,
} from "@cloudx/shared";
import { requestReleaseHost } from "../../../../scripts/release/host.mjs";

const unconfigured = "CLOUDX_RELEASE_CONTROL_SOCKET is not configured for this installation.";

export class CloudxUpdateService {
  constructor(
    private readonly socketPath: string | undefined = process.env.CLOUDX_RELEASE_CONTROL_SOCKET,
    private readonly request = requestReleaseHost,
  ) {
    if (socketPath !== undefined && (typeof socketPath !== "string" || !path.isAbsolute(socketPath)
      || socketPath.includes("\0") || Buffer.byteLength(socketPath, "utf8") > 100)) {
      throw new Error("CLOUDX_RELEASE_CONTROL_SOCKET must be an absolute socket path of at most 100 UTF-8 bytes without NUL characters.");
    }
  }

  async status(): Promise<InstallationUpdateStatus> {
    if (this.socketPath === undefined) {
      return parseInstallationUpdateStatus({
        protocolVersion: 2, available: false, unavailableReason: unconfigured,
        active: null, pendingOperationId: null, operations: [],
      });
    }
    try {
      const response = await this.request(this.socketPath, "GET", "/v1/update/status");
      if (response.statusCode !== 200) throw new Error(`Installation host returned HTTP ${response.statusCode}.`);
      return parseInstallationUpdateStatus(response.body);
    } catch (cause) {
      throw Object.assign(new Error("Installation host update status could not be verified.", { cause }), { statusCode: 503 });
    }
  }

  async start(value: unknown): Promise<InstallationUpdateAcceptance> {
    const selection = parseInstallationUpdateRequest(value);
    if (this.socketPath === undefined) {
      throw Object.assign(new Error(`${unconfigured} Operation ${selection.operationId} was not submitted.`), {
        statusCode: 503, operationId: selection.operationId,
      });
    }
    try {
      const response = await this.request(this.socketPath, "POST", "/v1/update", selection);
      if (response.statusCode !== 202) {
        const body = response.body;
        const refusal = body && typeof body === "object" && !Array.isArray(body) &&
          Reflect.ownKeys(body).length === 1 && Object.hasOwn(body, "error") &&
          typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error.slice(-4096) : "The response did not contain a verified refusal.";
        throw new Error(`Installation host returned HTTP ${response.statusCode}, not 202. ${refusal}`);
      }
      const acknowledgement = response.body;
      if (!acknowledgement || typeof acknowledgement !== "object" || Array.isArray(acknowledgement)
        || Reflect.ownKeys(acknowledgement).length !== 2 || !Object.hasOwn(acknowledgement, "operationId")
        || !Object.hasOwn(acknowledgement, "stage")) {
        throw new Error("Installation host acceptance must contain only operationId and stage.");
      }
      const acceptance = parseInstallationUpdateAcceptance({ protocolVersion: 2, ...acknowledgement });
      if (acceptance.operationId !== selection.operationId) throw new Error("Installation host accepted a different operation ID.");
      return acceptance;
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message.slice(-4096) : "The transport outcome is unknown.";
      throw Object.assign(new Error(`Installation update operation ${selection.operationId} acceptance could not be verified. ${reason} Check its status before starting another update.`, { cause }), {
        statusCode: 503, operationId: selection.operationId,
      });
    }
  }
}
