import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { requestReleaseHost } from "./host.mjs";
import { installationLockAddress } from "./installation-lock.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { processIdentity } from "./process-identity.mjs";

async function withReceivedHost(startup, inspect) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cx-received-"));
  const packagedDirectory =
    startup === "packaged"
      ? await fs.mkdtemp(
          path.join(
            fileURLToPath(new URL("../../", import.meta.url)),
            ".cloudx-rx-host-",
          ),
        )
      : undefined;
  const root = path.join(packagedDirectory ?? directory, "installation");
  const socketPath = path.join(directory, "control.sock");
  const parent = fork(
    new URL("./fixtures/host-received-startup-parent.mjs", import.meta.url),
    [directory, startup, ...(packagedDirectory ? [packagedDirectory] : [])],
    {
      execArgv: ["--max-old-space-size=1536"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  const closed = once(parent, "close");
  let output = "";
  for (const stream of [parent.stdout, parent.stderr])
    stream.on("data", (bytes) => {
      output = (output + bytes.toString("utf8")).slice(-65536);
    });
  let timer;
  let timedOut = false;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      parent.kill("SIGKILL");
      reject(
        new Error(
          `Received-host fixture exceeded its deadline; retain ${directory}: ${output}`,
        ),
      );
    }, 30_000);
  });
  const report = Promise.race([
    once(parent, "message").then(([message]) => message),
    closed.then(([code, signal]) => {
      throw new Error(
        `Received-host fixture closed (${code}, ${signal}): ${output}`,
      );
    }),
    deadline,
  ]);
  try {
    const message = await report;
    expect(message.type, message.message ?? output).toBe("ready");
    await inspect({ directory, root, socketPath, parent, message });
    await new Promise((resolve, reject) =>
      parent.send({ type: "fixture-stop" }, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    expect(await Promise.race([closed, deadline]), output).toEqual([0, null]);
    await expect(fs.lstat(socketPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const probe = net.createConnection(installationLockAddress(root));
    try {
      await expect(once(probe, "connect")).rejects.toMatchObject({
        code: "ECONNREFUSED",
      });
    } finally {
      probe.destroy();
    }
  } finally {
    if (parent.exitCode === null && parent.signalCode === null)
      parent.kill("SIGTERM");
    try {
      await Promise.race([closed, deadline]);
    } finally {
      clearTimeout(timer);
      if (!timedOut) {
        if (packagedDirectory) {
          await makeFixtureWritable(packagedDirectory);
          await fs.rm(packagedDirectory, { recursive: true });
        }
        await fs.rm(directory, { recursive: true });
      }
    }
  }
}

async function makeFixtureWritable(directory) {
  await fs.chmod(directory, 0o700);
  for (const entry of await fs.readdir(directory, { withFileTypes: true }))
    if (entry.isDirectory())
      await makeFixtureWritable(path.join(directory, entry.name));
}

it.each(["factory", "entry"])(
  "starts the received %s host through native IPC and SQLite from a bounded preplacement reservation, with modeled manager IO only",
  async (startup) => {
    await withReceivedHost(
      startup,
      async ({ root, socketPath, parent, message }) => {
        expect(message.startup).toBe(startup);
        expect(message.nativeVersion).toBe(process.version);
        expect(message.heapLimit).toBeLessThanOrEqual(1600 * 1024 ** 2);
        expect(message.journalStable).toBe(true);
        expect(message.managerCalls).toEqual([]);
        expect(message.parentWriterRevoked).toBe(true);
        expect(message.identity.pid).not.toBe(parent.pid);
        expect(message.identity.processIdentity).toBe(
          await processIdentity(message.identity.pid),
        );
        expect(message.identity.pidNamespace).toBe(
          await fs.readlink(`/proc/${message.identity.pid}/ns/pid`),
        );
        const journal = new ReleaseJournal(root);
        const snapshot = journal.readExisting((state) =>
          structuredClone({
            revision: state.revision,
            active: state.active,
            bootstrap: state.handoffs["original-bootstrap"],
            lease: state.leases[`bootstrap:${message.reference.transferId}`],
            marker: state.bindings["received-control-probe"],
          }),
        );
        expect(snapshot.active).toBeNull();
        expect(snapshot.bootstrap.stage).toBe("helper-custody");
        expect(snapshot.bootstrap.mutator).toEqual({
          epoch: 1,
          identity: message.identity,
          transferId: message.reference.transferId,
        });
        expect(snapshot.marker).toEqual({
          epoch: 1,
          hostInstanceId: message.identity.hostInstanceId,
        });
        expect(snapshot.lease.components).toEqual([`sha256:${"a".repeat(64)}`]);
        expect(snapshot.lease.kind).toBe("pending");
        expect(snapshot.bootstrap.ownership).toBeNull();
        expect(snapshot.bootstrap.helper.settlement).toBeUndefined();
        expect(snapshot.bootstrap.helper.stage).toBe("placed");
        expect(snapshot.revision).toBe(message.revision);
        expect(
          (await fs.readFile(journal.file)).subarray(0, 16).toString(),
        ).toBe("SQLite format 3\0");
        const endpoint = await fs.lstat(socketPath);
        expect(endpoint.isSocket()).toBe(true);
        expect(endpoint.mode & 0o777).toBe(0o600);
        expect(endpoint.uid).toBe(process.getuid());
        const status = await requestReleaseHost(
          socketPath,
          "GET",
          "/v1/status",
        );
        expect(status).toEqual({
          statusCode: 200,
          body: {
            protocolVersion: 1,
            active: null,
            operations: [
              {
                id: message.reference.operationId,
                stage: "ready",
                release: "bounded-native-ipc-reservation",
                manifestDigest: `sha256:${"b".repeat(64)}`,
                diagnostic: null,
              },
            ],
          },
        });
        expect(status.body).toEqual(message.status);
        expect(journal.readExisting((state) => state.revision)).toBe(
          snapshot.revision,
        );
        await expect(
          journal.withTransaction(() => {
            throw new Error("An unbound writer must never enter its reducer.");
          }),
        ).rejects.toThrow(/unbound journal writer/);
      },
    );
  },
  40_000,
);

it("observes the actual packaged received host and rejects copied, changed, drifted and misplaced observations with modeled manager IO only", async () => {
  await withReceivedHost("packaged", async ({ root, socketPath, message }) => {
    expect(message.startup).toBe("packaged");
    expect(message.nativeVersion).toBe(process.version);
    expect(message.heapLimit).toBeLessThanOrEqual(1600 * 1024 ** 2);
    expect(message.installedBytes).toBeGreaterThan(0);
    expect(message.installedBytes).toBeLessThan(2 * 1024 ** 2);
    expect(message.journalStable).toBe(true);
    expect(message.parentWriterRevoked).toBe(true);
    expect(message.managerCalls).toEqual([]);
    const {
      observation,
      negativeProbes,
      module: loadedModule,
      modeledManagerCalls,
    } = message.packagedObservation;
    expect(negativeProbes).toEqual([
      "copied-observation",
      "changed-observation",
      "scope-drift",
      "wrong-command",
      "wrong-module",
    ]);
    expect(modeledManagerCalls).toBeGreaterThan(0);
    expect(observation.owner.pid).toBe(message.identity.pid);
    expect(observation.owner.identity).toBe(
      await processIdentity(message.identity.pid),
    );
    expect(observation.endpoint).toBe(socketPath);
    expect(observation.endpointIdentity.socketInode).toMatch(/^\d+$/);
    expect(observation.launchRef).toBeUndefined();
    const journal = new ReleaseJournal(root);
    const snapshot = journal.readExisting((state) =>
      structuredClone({
        active: state.active,
        transfer: state.handoffs["original-bootstrap"],
        lease: state.leases[`bootstrap:${message.reference.transferId}`],
      }),
    );
    expect(snapshot.transfer.stage).toBe("selection-committed");
    expect(snapshot.transfer.ownership).toBeNull();
    expect(snapshot.transfer.helper.stage).toBe("placed");
    expect(snapshot.transfer.helper.settlement).toBeUndefined();
    expect(snapshot.lease.kind).toBe("pending");
    expect(snapshot.lease.components).toEqual(snapshot.active.components);
    expect(snapshot.active.runtimes.host.launchRef).toBeUndefined();
    const componentPath = path.join(
      root,
      "artifacts",
      snapshot.active.runtimes.host.componentDigest.slice(7),
    );
    expect(loadedModule).toBe(
      path.join(componentPath, "installation-host.mjs"),
    );
    expect((await fs.lstat(componentPath)).mode & 0o777).toBe(0o555);
    expect(
      (await requestReleaseHost(socketPath, "GET", "/v1/status")).body,
    ).toEqual(message.status);
  });
}, 40_000);
