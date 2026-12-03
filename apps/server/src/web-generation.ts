import fs from "node:fs/promises";
import path from "node:path";
import { ReleaseJournal } from "../../../scripts/release/journal.mjs";
import { buildWebGeneration } from "./lifecycle/WebGeneration.js";
import {
  loadWebGenerationConfig,
  readRuntimeSelection,
} from "./lifecycle/WebGenerationConfig.js";
import { ProcessShutdownController } from "./lifecycle/ProcessShutdownController.js";

const config = loadWebGenerationConfig();
for (const directory of [config.root, path.dirname(config.socketPath)]) {
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700 ||
    (await fs.realpath(directory)) !== directory
  )
    throw new Error(
      "Web generation listeners require existing private owned installation directories.",
    );
}
const journal = new ReleaseJournal(config.root);
const app = await buildWebGeneration({
  ...config,
  readSelection: () => readRuntimeSelection(journal),
});
const shutdown = new ProcessShutdownController(
  () => app.close(),
  process,
  (error) => {
    console.error("Web generation shutdown failed.", error);
    process.exitCode = 1;
  },
);
shutdown.start();
try {
  await app.listen({ path: config.socketPath });
  await fs.chmod(config.socketPath, 0o600);
} catch (error) {
  shutdown.dispose();
  await app.close();
  throw error;
}
