import type { ForgeHttpClient } from "./ForgeHttpClient.js";
import { ciSha } from "./ciEvidence.js";
import { invalid, record } from "./validation.js";

export async function readGitHubTargetHead(http: ForgeHttpClient, branch: string): Promise<string> {
  if (!branch) return invalid();
  const repository = http.repository.projectPath.split("/").map(encodeURIComponent).join("/");
  const ref = record((await http.request(`/repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`)).body);
  const commit = record(ref.object);
  if (ref.ref !== `refs/heads/${branch}` || commit.type !== "commit") return invalid();
  return ciSha(commit.sha);
}
