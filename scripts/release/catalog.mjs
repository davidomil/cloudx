import { createPublicKey, verify } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { manifestDigest, validateManifest } from "./manifest.mjs";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const CHANNEL = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_APPROVAL_BYTES = 8 * 1024 * 1024;

/** Approval is independent of the mutable channel name and the artifact server. */
export class ApprovedReleaseCatalog {
  constructor({ directory, trustedKeys, platform = `linux-${process.arch}` }) {
    if (
      !path.isAbsolute(directory) ||
      !trustedKeys ||
      typeof trustedKeys !== "object" ||
      !Object.keys(trustedKeys).length
    )
      throw new Error(
        "An absolute approval directory and trusted release keys are required.",
      );
    this.directory = directory;
    this.platform = platform;
    this.keys = new Map(
      Object.entries(trustedKeys).map(([id, pem]) => {
        const key = createPublicKey(pem);
        if (key.asymmetricKeyType !== "ed25519")
          throw new Error("Release approvals require Ed25519 keys.");
        return [id, key];
      }),
    );
  }

  async resolve(selection) {
    if (
      !selection ||
      typeof selection !== "object" ||
      Array.isArray(selection) ||
      Object.keys(selection).length !== 1
    )
      throw new Error(
        "Select exactly one approved channel or immutable release digest.",
      );
    let digest;
    if (
      Object.hasOwn(selection, "channel") &&
      CHANNEL.test(selection.channel)
    ) {
      const index = await this.read("channels.json");
      if (
        index.schema !== 1 ||
        !index.channels ||
        typeof index.channels !== "object" ||
        Array.isArray(index.channels)
      )
        throw new Error("Invalid approved release channel index.");
      digest = index.channels[selection.channel];
    } else if (Object.hasOwn(selection, "digest")) digest = selection.digest;
    if (typeof digest !== "string" || !DIGEST.test(digest))
      throw new Error("The approved release digest is unavailable or invalid.");
    const approval = await this.read(digest.slice(7) + ".json");
    if (
      approval.schema !== 1 ||
      approval.digest !== digest ||
      typeof approval.keyId !== "string" ||
      !this.keys.has(approval.keyId) ||
      typeof approval.signature !== "string" ||
      !/^[A-Za-z0-9+/]{86}==$/.test(approval.signature)
    )
      throw new Error(
        "The release approval is invalid or has an unknown signing key.",
      );
    if (
      !verify(
        null,
        Buffer.from(`cloudx-release:1:${digest}`),
        this.keys.get(approval.keyId),
        Buffer.from(approval.signature, "base64"),
      )
    )
      throw new Error("The release approval signature is invalid.");
    if (manifestDigest(approval.manifest) !== digest)
      throw new Error("The approved manifest digest changed.");
    validateManifest(approval.manifest, {
      approvedDigest: digest,
      platform: this.platform,
    });
    return { approvedDigest: digest, manifest: approval.manifest };
  }

  async read(name) {
    if ((await fs.realpath(this.directory)) !== this.directory)
      throw new Error("The release approval directory must not contain links.");
    const file = await fs.open(
      path.join(this.directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_APPROVAL_BYTES)
        throw new Error("The release approval exceeds its file limit.");
      const bytes = Buffer.alloc(MAX_APPROVAL_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(
          bytes,
          length,
          bytes.length - length,
          null,
        );
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length > MAX_APPROVAL_BYTES)
        throw new Error("The release approval exceeds its file limit.");
      return JSON.parse(bytes.subarray(0, length).toString("utf8"));
    } finally {
      await file.close();
    }
  }
}
