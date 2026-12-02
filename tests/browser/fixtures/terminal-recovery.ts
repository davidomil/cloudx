import { test as base, type TestInfo } from "@playwright/test";
import { TerminalRecoveryOperations } from "../../../scripts/test-terminal-recovery.mjs";

// Both the startup and the body can outlive Playwright's timeout race.
// The owner must remain alive until both original promises have settled.
export function createTerminalRecoveryTest({
  setup,
  cleanup,
  startupTimeout = 30_000,
}: {
  setup: (operations: TerminalRecoveryOperations) => Promise<void>;
  cleanup: (
    operations: TerminalRecoveryOperations,
    info: TestInfo,
  ) => Promise<void>;
  startupTimeout?: number;
}) {
  return base.extend<{
    recoveryOperations: TerminalRecoveryOperations;
    recoveryServer: void;
  }>({
    recoveryOperations: [
      async ({ context }, use, info) => {
        const operations = new TerminalRecoveryOperations();
        try {
          await use(operations);
        } finally {
          try {
            await operations.cancelAndDrain(() => context.close());
          } finally {
            await cleanup(operations, info);
          }
        }
      },
      { auto: true, timeout: 30_000 },
    ],
    recoveryServer: [
      async ({ recoveryOperations }, use) => {
        await recoveryOperations.run("fixture startup", () =>
          setup(recoveryOperations),
        );
        recoveryOperations.signal.throwIfAborted();
        await use();
      },
      { auto: true, timeout: startupTimeout },
    ],
  });
}
