import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withStartupChild } from "./fixtures/host-startup-process.mjs";
import { requestReleaseHost } from "./host.mjs";
import { ReleaseJournal } from "./journal.mjs";
import { processIdentity } from "./process-identity.mjs";

async function expectFreshOwner({ child, root, socketPath, message }) {
  expect(message.type).toBe("ready");
  expect(message.allocation).toEqual({
    allocationId: expect.any(String),
    root,
    domains: ["session", "broker"],
  });
  expect(message.identity).toEqual({
    hostInstanceId: expect.any(String),
    pid: child.pid,
    processIdentity: await processIdentity(child.pid),
    pidNamespace: await fs.readlink(`/proc/${child.pid}/ns/pid`),
  });
  const journal = new ReleaseJournal(root);
  const snapshot = journal.readExisting((state) =>
    structuredClone({
      revision: state.revision,
      active: state.active,
      operations: Object.values(state.operations),
      bootstrap: state.handoffs["original-bootstrap"],
    }),
  );
  expect(snapshot).toEqual({
    revision: 1,
    active: null,
    operations: [],
    bootstrap: {
      schema: 1,
      kind: "original-bootstrap",
      stage: "installer-custody",
      installer: {
        allocationId: message.allocation.allocationId,
        domains: message.allocation.domains,
      },
      mutator: {
        epoch: 0,
        identity: message.identity,
        transferId: expect.any(String),
      },
    },
  });
  const endpoint = await fs.lstat(socketPath);
  expect(endpoint.isSocket()).toBe(true);
  expect(endpoint.uid).toBe(process.getuid());
  expect(endpoint.mode & 0o777).toBe(0o600);
  expect((await fs.lstat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
  expect(
    JSON.parse(
      await fs.readFile(path.join(root, "host-endpoint.json"), "utf8"),
    ),
  ).toEqual({
    schema: 1,
    path: socketPath,
    device: endpoint.dev,
    inode: endpoint.ino,
    uid: endpoint.uid,
  });
  const status = await requestReleaseHost(socketPath, "GET", "/v1/status");
  expect(status).toEqual({
    statusCode: 200,
    body: {
      protocolVersion: 1,
      active: snapshot.active,
      operations: snapshot.operations,
    },
  });
  expect(status.body).toEqual(message.status);
  expect(journal.readExisting((state) => state.revision)).toBe(
    snapshot.revision,
  );
}

it("starts a control-only fresh host with its real installer, owner, journal and private HTTP status", async () => {
  await withStartupChild("fresh", expectFreshOwner);
});

it.each(["copied-allocation", "foreign-allocation", "substituted-placement"])(
  "refuses %s before binding a control endpoint or initializing a journal",
  async (scenario) => {
    await withStartupChild(
      scenario,
      async ({ child, directory, root, socketPath, message }) => {
        expect(message.type).toBe("refused");
        expect(message.identity.pid).toBe(child.pid);
        expect(message.allocation.root).toBe(
          scenario === "foreign-allocation"
            ? path.join(directory, "foreign")
            : root,
        );
        await expect(fs.lstat(socketPath)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(
          fs.lstat(path.join(root, "registry.sqlite")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        expect(
          await fs.readdir(path.join(message.allocation.root, "domains")),
        ).toEqual(["broker", "session"]);
      },
    );
  },
);

it("refuses fresh allocation of an existing live root without replacing its original owner or endpoint", async () => {
  await withStartupChild("existing-root", expectFreshOwner);
});
