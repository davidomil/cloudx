import path from "node:path";
import { requestReleaseHost } from "./host.mjs";

const actions = new Set([
  "prepare",
  "initialize",
  "promote",
  "observe",
  "reconcile",
  "collect",
]);
const usage =
  "Usage: cloudx-release <absolute-control-socket> status | <prepare|initialize|promote|observe|reconcile|collect> <JSON request>";

/** CLI and future Settings clients use the same operation owner and immutable operation ID. */
export async function runReleaseClient(args, write) {
  const [socket, action, serialized] = args;
  if (
    !socket ||
    !path.isAbsolute(socket) ||
    (action === "status"
      ? args.length !== 2
      : args.length !== 3 || !actions.has(action))
  )
    throw new Error(usage);
  let body;
  if (serialized !== undefined) {
    try {
      body = JSON.parse(serialized);
    } catch {
      throw new Error("The installation request must be JSON.");
    }
  }
  const response = await requestReleaseHost(
    socket,
    action === "status" ? "GET" : "POST",
    `/v1/${action}`,
    body,
  );
  write(JSON.stringify(response.body) + "\n");
  return response.statusCode >= 200 && response.statusCode < 300 ? 0 : 1;
}
