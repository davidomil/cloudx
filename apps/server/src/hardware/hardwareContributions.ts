import { readFileSync } from "node:fs";
import type { PluginRuleContribution, PluginSkillContribution } from "@cloudx/plugin-api";
import { HARDWARE_HELPER_PATH } from "./AgentHardwareContext.js";

const helper = 'node "$CLOUDX_HARDWARE_HELPER"';
const accessScope = "Use the Hardware plugin for registered hardware. For hardware not managed by the plugin, use ordinary SSH, UART, or host tools when the user requests it. No Hardware registration, reservation, or helper is required for that unmanaged hardware. When checking whether a requested target is managed, inspect the complete inventory and known physical aliases, not only suitable or available items. Registered items remain managed when disabled, held, ineligible, or unavailable. A missing helper or failed lookup does not prove that a target is unmanaged. Do not treat a denied reservation or an unknown outcome as permission for raw access to managed hardware. Follow existing host controls and higher-priority instructions.";
const releaseLifecycle = "Release explicitly when work ends, including known failures. Closing the owning AI tab revokes its managed access and requests automatic release after cleanup. Forge workers use their separate attempt lifecycle. Reopening the tab requires a new reservation; it cannot inherit the old claim. The user can release a hold manually from Hardware. A lost heartbeat, completed turn, idle tab, browser disconnect, or server detach does not release a reservation.";
const protocol = `For managed hardware, the host supplies CLOUDX_HARDWARE_CONTEXT and CLOUDX_HARDWARE_HELPER for this exact execution. Run ${helper} COMMAND. If managed access is needed and the helper is unavailable, deliberately relaunch the AI tab; do not copy a context from another execution. The helper reads private credentials and never prints them.

Commands:
- context: authenticated owner, readiness, exact owned reservations/recovery progress, and their operation receipts.
- tags list, types list, statuses list, items list, reservations list: use optional --input query.json; page until nextCursor is null.
- items get --id ID: full current notes, revisions, aliases, access metadata, and holds.
- statuses refresh --input refresh.json: requestId, hardwareId, optional statusIds; reservationId and generation when owned.
- reserve --input reserve.json: requestId, hardwareId, expectedItemRevision, purpose.
- access open/close --input claim.json: requestId, reservationId, generation.
- access invoke --input operation.json: requestId, reservationId, generation, operationId, input.
- release --input release.json: requestId, reservationId, generation.
- receipt --request REQUEST_ID: observe the same persisted operation after a lost response or while running.

Each mutation requires a unique requestId. Record it before dispatch. Reuse only the identical request; never create a replacement ID after a timeout. A running receipt does not grant access. Observe the original receipt until succeeded, failed, or unknown. Unknown effects retain the claim. For ssh.job, keep observing the original receipt: reconciliation records a verified result separately, and resolution records an explicit operator acknowledgement without changing the unknown outcome. JSON input files supply data, never interpolated shell arguments. The server derives the owner; omit owner, caller, and targetTabId. A changed execution or attempt cannot inherit a claim.

${releaseLifecycle}`;

export const HARDWARE_RULES: PluginRuleContribution[] = [{
  id: "hardware-access-policy", description: "Use managed reservations for registered hardware and allow requested unmanaged access.",
  text: `${accessScope} For registered hardware, invoke hardware-discover, hardware-reserve, hardware-access, and hardware-release as needed. Discover current capabilities, reserve a suitable item exclusively, wait for an active claim, then reread all notes and confirm suitability before validation or deployment. Notes guide your behavior, including restrictions such as Do not reboot; they are not an enforced command allowlist. A reservation authorizes broad work for the task without per-command approval. Use the exact reservation generation for managed access. ${releaseLifecycle} Stop on unknown effects or changed ownership; do not bypass the hold with raw access or override another owner.`
}];

const workflows = [
  ["hardware-discover", "Check whether requested SSH or UART hardware is managed and inspect registered machine notes.", `1. Read context, then list the complete tags, types, and statuses catalogs. Use stable IDs in filters.
2. For a specific requested target, inspect the complete inventory and known physical aliases before using selection filters. Filters combine text, typeIds, tags.all/any/none, exact typed statuses, availability, and ownedByMe. Boolean false can be a valid required value. Stale or failed observations do not prove readiness.
3. Read each candidate with items get. Read its full notes, connection type, physical aliases, readiness, and current hold. No discovery command opens a device.
4. If complete discovery finds no registered item or known physical alias for a specific user-requested target, use ordinary tools for that request without registration or reservation. Otherwise select one suitable available registered item, record its revision and a concrete purpose, and continue with hardware-reserve. A listing does not guarantee acquisition.`],
  ["hardware-reserve", "Reserve registered hardware exclusively for this exact AI execution or worker attempt.", `1. Discover and inspect the current item. Save a reserve.json payload with a unique requestId, hardwareId, expectedItemRevision, and purpose.
2. Run reserve --input reserve.json. Record the claim and original receipt. Preparing is held but does not permit access.
3. Observe receipt --request REQUEST_ID until the operation succeeds and the reservation is active. A conflict grants no access. Do not select another machine or repeat preparation automatically.
4. Read items get again. Read the notes in full and verify suitability before validation or deployment. Release unsuitable hardware immediately. Continue with hardware-access only while this exact execution owns the active generation.`],
  ["hardware-access", "Run validation and deployment through managed SSH or UART access.", `1. Confirm this exact execution owns an active reservation. Reread the notes before the next work phase. Follow the setup and restrictions.
2. Open managed access with the claim reference and unique requestId. Observe its receipt. A failed open does not authorize a different raw transport.
3. Invoke an advertised operation: ssh.exec, ssh.job, ssh.upload, ssh.download, uart.read, uart.write, or uart.set-lines. Use bounded inputs. SSH scripts travel on stdin. Transfers require admitted local regular files and explicit remote paths. UART uses exact base64 bytes and explicit line endings; a prompt does not prove a shell exit code.
4. For durable SSH work use ssh.job with script, timeoutMs, maxOutputBytes and recovery: {interrupted: "manual"} or {interrupted: "restart_once"}. Declare restart_once only when repeating the script after a verified boot interruption is safe despite prior writes or external effects. Optional recovery.preparation requires checkScript, prepareScript and verifyScript; a nonzero check requests preparation, and preparation plus verification must exit zero. These are remote scripts for this exact job. Linux procfs, a stable /etc/machine-id, /usr/bin/python3 and private writable remote state are required. Do not launch detached work outside the managed script.
5. Opening a UART can affect DTR/RTS; follow the board procedure. Track task-started background work. Killing local SSH does not prove remote descendants ended.
6. Record actual outcomes. During automatic recovery use context/items get/receipt to observe Offline; waiting, Online; reconciling, Recovered; continued or Needs your decision. A still-running durable job is observed by its original identity, never replaced. Only already-declared ssh.job work may wait on the held claim; arbitrary shell/transfer operations are not replayed. Stop dispatching after OWNER_CHANGED, STALE_RESERVATION, invalid phase, or unknown effects; let the recorded recovery policy and scoped operator requests settle the original operation. Close and release through hardware-release when the work is settled.`],
  ["hardware-release", "Close managed hardware access and confirm release without discarding uncertainty.", `1. Stop and account for task-started activity using the device procedure. Record validation or deployment outcomes, including failure.
2. Close managed access with the exact held generation and a unique requestId. Observe the original receipt. Close can settle handles in recovery, but cannot erase unknown external effects.
3. Release with the same reservationId and generation and a new unique requestId. Observe the release receipt until success. Only a successful release proves the resource is free.
4. If recovery is required, report its reservation, reason, and unresolved effects. Keep it held for operator inspection. Do not force release, use a fresh request to repeat hooks, or transfer ownership to a replacement attempt.`]
] as const;

export const HARDWARE_SKILLS: PluginSkillContribution[] = workflows.map(([id, description, workflow]) => ({
  id, name: id, description, instructions: `# ${id.replaceAll("-", " ")}\n\n## Scope\n\n${accessScope}\n\n${workflow}\n\n## Helper protocol\n\n${protocol}\n`,
  ...(id === "hardware-discover" ? { files: [{ path: "scripts/hardware-helper.mjs", content: readFileSync(HARDWARE_HELPER_PATH, "utf8"), executable: true }] } : {})
}));
