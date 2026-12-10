import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ReleaseJournal } from "../journal.mjs";
import { InstallationRestartReconciler } from "../installation-restart-reconciler.mjs";
import { managedHostKernelIO } from "../managed-host-kernel-io.mjs";
import {
  modeledPlacement,
  originalHostChild,
  processFacts,
  temporaryInstallation,
  releaseFixture,
} from "./managed-placement-source.mjs";

export const epochBootTarget = `sha256:${"d".repeat(64)}`;
export const logicalRows = (journal) =>
  journal.withDatabase((db) =>
    Object.fromEntries(
      [
        [
          "schema",
          "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name",
        ],
        ["metadata", "SELECT id,payload FROM metadata ORDER BY id"],
        [
          "records",
          "SELECT collection,id,payload,stage,digest FROM records ORDER BY collection,id",
        ],
        [
          "protection_roots",
          "SELECT source,id,digest FROM protection_roots ORDER BY source,id,digest",
        ],
        ["manifests", "SELECT digest,payload FROM manifests ORDER BY digest"],
      ].map(([table, sql]) => [
        table,
        db
          .prepare(sql)
          .all()
          .map((row) => ({ ...row })),
      ]),
    ),
  );

export async function managedEpochFixture(resources, mode = "cold-boot") {
  const temporary = await temporaryInstallation();
  resources.push(temporary);
  await fs.mkdir(temporary.root, { mode: 0o700 });
  const owner = await modeledPlacement();
  const original = await originalHostChild();
  const previous = await processFacts(original.child.pid);
  await releaseFixture(original);
  const bootId = mode === "cold-boot" ? randomUUID() : previous.bootId;
  const host = {
    hostInstanceId: "previous-C",
    pid: previous.pid,
    processIdentity: `${bootId}:${previous.startTime}`,
    pidNamespace: previous.pidNamespace,
  };
  const localTrees = [
    {
      controlGroup: "/fixture-roles/previous.scope",
      device: "385",
      inode: "304",
    },
  ];
  const checkpoint = {
    schema: 1,
    installationId: randomUUID(),
    machineId: (await fs.readFile("/etc/machine-id", "utf8")).trim(),
    bootId,
    bootTargetDigest: epochBootTarget,
    epoch: 7,
    host,
    unit: {
      id: owner.state.unit.id,
      invocationId: "b".repeat(32),
      controlGroup: owner.state.unit.controlGroup,
    },
    localTrees,
    seal:
      mode === "sealed-restart"
        ? {
            epoch: 7,
            hostInstanceId: host.hostInstanceId,
            invocationId: "b".repeat(32),
            localTrees,
          }
        : null,
  };
  const journal = new ReleaseJournal(temporary.root);
  await journal.initialize();
  const mutator = { epoch: 7, transferId: "previous-transfer", identity: host };
  const service = {
    unit: checkpoint.unit.id,
    invocationId: checkpoint.unit.invocationId,
    controlGroup: checkpoint.unit.controlGroup,
  };
  const bootstrap = {
    schema: 1,
    kind: "original-bootstrap",
    stage: "complete",
    mutator,
    bootstrap: {
      topology: "managed-service-child",
      bootTargetDigest: epochBootTarget,
      service,
    },
    helper: {
      stage: "placed",
      identity: host,
      manager: { ...service, ...owner.state.manager },
    },
    previous: { keep: true },
    selected: { keep: true },
    roleCustody: { unknown: true },
  };
  journal.withDatabase((db) => {
    const record = db.prepare(
      "INSERT INTO records(collection,id,payload,stage,digest) VALUES(?,?,?,?,?)",
    );
    record.run(
      "handoffs",
      "original-bootstrap",
      JSON.stringify(bootstrap),
      "complete",
      epochBootTarget,
    );
    record.run(
      "handoffs",
      "managed-host",
      JSON.stringify(checkpoint),
      null,
      epochBootTarget,
    );
    for (const collection of [
      "leases",
      "pendingRebinds",
      "operations",
      "consumedSettlements",
      "foreign-collection",
    ])
      record.run(
        collection,
        "unknown",
        JSON.stringify({ hold: true, diagnostic: "unsettled" }),
        "unknown",
        epochBootTarget,
      );
    db.prepare("INSERT INTO protection_roots VALUES(?,?,?)").run(
      "unknown",
      "held",
      epochBootTarget,
    );
    db.prepare("INSERT INTO manifests VALUES(?,?)").run(
      epochBootTarget,
      '{ "originalBytes": true }',
    );
    db.prepare("INSERT INTO metadata VALUES(?,?)").run("revision", "11");
    db.prepare("INSERT INTO metadata VALUES(?,?)").run(
      "private-evidence",
      '{ "preserve": true }',
    );
  });
  const reconciler = new InstallationRestartReconciler({
    io: {
      ...managedHostKernelIO,
      async observeLocalTree() {
        return { populated: false, device: "385", inode: "304" };
      },
    },
  });
  const acquire = async () => {
    const allocation = await reconciler.acquire({
      root: journal.root,
      hostInstanceId: "new-A",
      placement: owner.placement,
      invocation: owner.invocation,
      bootTargetDigest: epochBootTarget,
    });
    resources.push(allocation);
    return allocation;
  };
  const retainWriter = () => {
    const db = new DatabaseSync(journal.file);
    db.exec("PRAGMA wal_autocheckpoint=0");
    resources.push({ database: db });
    return db;
  };
  return {
    journal,
    checkpoint,
    bootstrap,
    mutator,
    acquire,
    retainWriter,
    ...owner,
  };
}

export async function releaseEpochFixture(resource) {
  if (resource.database) resource.database.close();
  else await releaseFixture(resource);
}
