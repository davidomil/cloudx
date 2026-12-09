import { pathToFileURL } from "node:url";
import { ReleaseAssembler } from "./release/assemble.mjs";

export async function runReleaseAssembly(args) {
  if (
    !Array.isArray(args) ||
    args.length !== 7 ||
    args.some((argument) => typeof argument !== "string" || !argument.length)
  )
    throw new Error(
      "Usage: assemble-release.mjs REPOSITORY WORK_DIRECTORY OUTPUT_DIRECTORY NODE_EXECUTABLE VERSION PROVENANCE SOURCE_BASE_URL",
    );
  const [
    repositoryRoot,
    workDirectory,
    outputDirectory,
    nodeExecutable,
    version,
    provenance,
    sourceBaseUrl,
  ] = args;
  return new ReleaseAssembler({ repositoryRoot }).assemble({
    workDirectory,
    outputDirectory,
    nodeExecutable,
    version,
    provenance,
    sourceBaseUrl,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const assembled = await runReleaseAssembly(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(assembled)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
