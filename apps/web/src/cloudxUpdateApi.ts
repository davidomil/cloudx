import type {
  InstallationUpdateAcceptance,
  InstallationUpdateRequest,
  InstallationUpdateStatus,
} from "@cloudx/shared";
import {
  parseInstallationUpdateAcceptance,
  parseInstallationUpdateRequest,
  parseInstallationUpdateStatus,
} from "@cloudx/shared";
import { fetchJson, HttpError, errorMessageFromResponse } from "./api.js";

export async function getCloudxUpdateStatus(
  signal?: AbortSignal,
): Promise<InstallationUpdateStatus> {
  return parseInstallationUpdateStatus(
    await fetchJson<unknown>("/api/system/update", {
      signal,
      cache: "no-store",
    }),
  );
}

export async function startCloudxUpdate(
  request: InstallationUpdateRequest,
  signal?: AbortSignal,
): Promise<InstallationUpdateAcceptance> {
  const command = parseInstallationUpdateRequest(request);
  const response = await fetch("/api/system/update", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
    signal,
  });
  if (!response.ok)
    throw new HttpError(
      response.status,
      errorMessageFromResponse(await response.text(), response.status),
    );
  if (response.status !== 202)
    throw new Error(
      `Expected HTTP 202 installation update acceptance; received ${response.status}.`,
    );
  const acceptance = parseInstallationUpdateAcceptance(await response.json());
  if (acceptance.operationId !== command.operationId)
    throw new Error(
      "Installation update acceptance does not match the requested operation ID.",
    );
  return acceptance;
}
