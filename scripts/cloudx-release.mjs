import { runReleaseClient } from "./release/cli.mjs";

try {
  process.exitCode = await runReleaseClient(process.argv.slice(2), (text) =>
    process.stdout.write(text),
  );
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
