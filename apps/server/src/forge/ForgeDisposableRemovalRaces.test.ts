import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDirectoryIdentity } from "../directoryIdentity.js";
import { JsonStateFile } from "../jsonStateFile.js";
import { writeEvidenceReceipt } from "./ForgeEvidenceFiles.js";
import { DisposableRemovalHelper } from "./ForgeDisposableRemovalHelper.js";
import { ForgeDisposableRemovalJournal } from "./ForgeDisposableRemovalJournal.js";
import { captureDisposableOutputs, removeDisposableOutputs, type DisposableRemovalOwner, type DisposableRemovalReceipt } from "./ForgeDisposableOutputs.js";

const generated = "Generated coverage\n";
const valuable = "New valuable investigation\n";
let root: string;
let checkout: string;
let owner: DisposableRemovalOwner;
let receiptFile: JsonStateFile;
const heldHandles: FileHandle[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cloudx-disposable-races-"));
  checkout = path.join(root, "checkout");
  receiptFile = new JsonStateFile(root, "removal-owner.json", "Removal test ownership");
  owner = newOwner();
  await fs.mkdir(path.join(checkout, "generated", "nested"), { recursive: true });
  await fs.writeFile(path.join(checkout, "generated", "first.txt"), generated);
  await fs.writeFile(path.join(checkout, "generated", "nested", "second.txt"), "Generated detail\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(heldHandles.splice(0).map(handle => handle.close()));
  await fs.rm(root, { recursive: true, force: true });
});

function newOwner(receipt?: DisposableRemovalReceipt): DisposableRemovalOwner {
  const result: DisposableRemovalOwner = { rootPath: root, stageParent: path.join(root, "private-removal"), workerId: "worker", attemptId: "attempt", commitSha: "a".repeat(40),
    ...(receipt ? { receipt } : {}), save: async next => {
      await writeEvidenceReceipt(receiptFile, next);
      result.receipt = JSON.parse(JSON.stringify(next)) as DisposableRemovalReceipt;
    } };
  return result;
}

async function restartOwner(): Promise<void> { owner = newOwner(await receiptFile.read<DisposableRemovalReceipt>()); }

function atClaim(action: (fd: number, name: string, slot: string) => Promise<void>, after = false): void {
  const claim = DisposableRemovalHelper.prototype.claim;
  vi.spyOn(DisposableRemovalHelper.prototype, "claim").mockImplementation(async function (this: DisposableRemovalHelper, ...args) {
    if (!after) await action(...args);
    await claim.apply(this, args);
    if (after) await action(...args);
  });
}

function atPurge(action: (...args: Parameters<DisposableRemovalHelper["purge"]>) => Promise<void>, after = false): void {
  const purge = DisposableRemovalHelper.prototype.purge;
  vi.spyOn(DisposableRemovalHelper.prototype, "purge").mockImplementation(async function (this: DisposableRemovalHelper, ...args) {
    if (!after) await action(...args);
    await purge.apply(this, args);
    if (after) await action(...args);
  });
}

async function filesUnder(directory: string): Promise<Array<{ path: string; contents: string }>> {
  const files: Array<{ path: string; contents: string }> = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(file));
    else if (entry.isFile()) files.push({ path: file, contents: await fs.readFile(file, "utf8") });
  }
  return files;
}

async function expectHeldValue(): Promise<void> {
  expect(owner.receipt?.state).toBe("held");
  expect((await receiptFile.read<DisposableRemovalReceipt>())?.state).toBe("held");
  const survivors = [...await filesUnder(checkout), ...await filesUnder(owner.receipt!.stagePath)];
  expect(survivors.some(file => file.contents === valuable)).toBe(true);
}

describe("Disposable cleanup mutation boundaries", () => {
  it.each(["claiming", "claimed", "purging", "removed"] as const)("restarts from a durable %s record without recapturing source", async phase => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const controller = new AbortController();
    const append = ForgeDisposableRemovalJournal.prototype.append;
    let interrupted = false;
    vi.spyOn(ForgeDisposableRemovalJournal.prototype, "append").mockImplementation(async function (this: ForgeDisposableRemovalJournal, ...args) {
      await append.apply(this, args);
      if (!interrupted && args[1] === phase) {
        interrupted = true;
        controller.abort(new Error(`Stopped after durable ${phase}`));
        throw controller.signal.reason;
      }
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner, controller.signal)).rejects.toThrow(`Stopped after durable ${phase}`);
    expect(interrupted).toBe(true);
    vi.restoreAllMocks();
    await restartOwner();
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).resolves.toBeUndefined();
    expect(owner.receipt?.state).toBe("removed");
    expect(await fs.readdir(owner.receipt!.stagePath)).toEqual([]);
  });

  it.each(["workerId", "attemptId", "commitSha"] as const)("refuses a different %s after a recorded claim", async field => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const controller = new AbortController();
    atClaim(async () => { controller.abort(new Error("Stopped claim")); throw controller.signal.reason; }, true);
    await expect(removeDisposableOutputs(identity, outputs, [], owner, controller.signal)).rejects.toThrow("Stopped claim");
    vi.restoreAllMocks();
    await restartOwner();
    owner[field] = field === "commitSha" ? "b".repeat(40) : "another-owner";
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("ownership differs");
    expect(purge).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(owner.receipt!.stagePath, "entry-0"), "utf8")).toBe(generated);
  });

  it.each(["missing claimed slot", "partial journal", "changed staged bytes", "replaced stage"])("holds %s discovered after restart", async change => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const controller = new AbortController();
    const append = ForgeDisposableRemovalJournal.prototype.append;
    vi.spyOn(ForgeDisposableRemovalJournal.prototype, "append").mockImplementation(async function (this: ForgeDisposableRemovalJournal, ...args) {
      await append.apply(this, args);
      if (args[1] === "claimed") { controller.abort(new Error("Stopped claim")); throw controller.signal.reason; }
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner, controller.signal)).rejects.toThrow("Stopped claim");
    vi.restoreAllMocks();
    const stage = owner.receipt!.stagePath;
    if (change === "missing claimed slot") await fs.rename(path.join(stage, "entry-0"), path.join(root, "displaced-slot"));
    if (change === "partial journal") await fs.appendFile(`${stage}.journal`, Buffer.from([1]));
    if (change === "changed staged bytes") await fs.writeFile(path.join(stage, "entry-0"), valuable);
    if (change === "replaced stage") {
      await fs.rename(stage, path.join(root, "displaced-stage"));
      await fs.mkdir(stage, { mode: 0o700 });
      await fs.writeFile(path.join(stage, "valuable.txt"), valuable);
    }
    await restartOwner();
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow();
    expect(purge).not.toHaveBeenCalled();
    expect(owner.receipt?.state).toBe("held");
    if (["changed staged bytes", "replaced stage"].includes(change)) await expectHeldValue();
  });

  it("never deletes a new occupant of a previously removed slot", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    await removeDisposableOutputs(identity, outputs, [], owner);
    await fs.writeFile(path.join(owner.receipt!.stagePath, "entry-0"), valuable);
    await restartOwner();
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("unknown private slot");
    expect(purge).not.toHaveBeenCalled();
    await expectHeldValue();
  });

  it.each(["creating", "ready"])("does not claim source content when saving the %s receipt fails", async state => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const save = owner.save;
    owner.save = async receipt => {
      await save(receipt);
      if (receipt.state === state) throw new Error(`Controlled ${state} receipt failure`);
    };
    const claim = vi.spyOn(DisposableRemovalHelper.prototype, "claim");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow(`Controlled ${state} receipt failure`);
    expect(claim).not.toHaveBeenCalled();
    expect(owner.receipt?.state).toBe("held");
    expect(await fs.readFile(path.join(checkout, "generated", "first.txt"), "utf8")).toBe(generated);
  });

  it("does not adopt an occupied staging path after its creation intent is saved", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const save = owner.save;
    owner.save = async receipt => {
      await save(receipt);
      if (receipt.state === "creating") {
        await fs.mkdir(receipt.stagePath, { mode: 0o700 });
        await fs.writeFile(path.join(receipt.stagePath, "valuable.txt"), valuable);
      }
    };
    const claim = vi.spyOn(DisposableRemovalHelper.prototype, "claim");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("EEXIST");
    expect(claim).not.toHaveBeenCalled();
    await expectHeldValue();
    expect(await fs.readFile(path.join(checkout, "generated", "first.txt"), "utf8")).toBe(generated);
  });

  it("does not overwrite an occupied journal path after its creation intent is saved", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const save = owner.save;
    owner.save = async receipt => {
      await save(receipt);
      if (receipt.state === "creating") await fs.writeFile(`${receipt.stagePath}.journal`, valuable, { mode: 0o600 });
    };
    const claim = vi.spyOn(DisposableRemovalHelper.prototype, "claim");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("EEXIST");
    expect(claim).not.toHaveBeenCalled();
    expect(owner.receipt?.state).toBe("held");
    expect(await fs.readFile(`${owner.receipt!.stagePath}.journal`, "utf8")).toBe(valuable);
    expect(await fs.readFile(path.join(checkout, "generated", "first.txt"), "utf8")).toBe(generated);
  });

  it("preserves a valuable leaf replaced immediately before its native claim", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let injected = false;
    atClaim(async (_fd, name) => {
      if (name !== "first.txt") return;
      injected = true;
      await fs.rename(path.join(checkout, "generated", name), path.join(root, "original-first.txt"));
      await fs.writeFile(path.join(checkout, "generated", name), valuable);
    });
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(injected).toBe(true);
    expect(purge).not.toHaveBeenCalled();
    await expectHeldValue();
    vi.restoreAllMocks();
    await restartOwner();
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("held");
    await expectHeldValue();
  });

  it.each(["generated", "nested"])("preserves a replacement %s directory claimed after its authorized children", async selected => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let injected = false;
    atClaim(async (_fd, name) => {
      if (name !== selected) return;
      injected = true;
      const source = selected === "generated" ? path.join(checkout, selected) : path.join(checkout, "generated", selected);
      await fs.rename(source, path.join(root, `original-${selected}`));
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "valuable.txt"), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(injected).toBe(true);
    await expectHeldValue();
  });

  it("preserves a late nested child introduced before the containing directory claim", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let injected = false;
    atClaim(async (_fd, name) => {
      if (name !== "nested") return;
      injected = true;
      await fs.writeFile(path.join(checkout, "generated", "nested", "valuable.txt"), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(injected).toBe(true);
    await expectHeldValue();
  });

  it("preserves late children written through a directory descriptor after its claim", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let descriptor: FileHandle | undefined;
    const claim = DisposableRemovalHelper.prototype.claim;
    vi.spyOn(DisposableRemovalHelper.prototype, "claim").mockImplementation(async function (this: DisposableRemovalHelper, ...args) {
      if (args[1] === "generated") {
        descriptor = await fs.open(path.join(checkout, "generated"), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        heldHandles.push(descriptor);
      }
      await claim.apply(this, args);
      if (args[1] === "generated") await fs.writeFile(`/proc/self/fd/${descriptor!.fd}/valuable.txt`, valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(descriptor).toBeDefined();
    await expectHeldValue();
  });

  it.each(["checkout", "ancestor"])("preserves a replacement %s installed at a claim boundary", async changed => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let injected = false;
    atClaim(async (_fd, name) => {
      if (name !== "first.txt") return;
      injected = true;
      const source = changed === "checkout" ? checkout : path.join(checkout, "generated");
      await fs.rename(source, path.join(root, "displaced-source"));
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "valuable.txt"), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(injected).toBe(true);
    await expectHeldValue();
  });

  it("holds a new source successor after its original entry was claimed", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const selected = "generated/first.txt";
    const outputs = await captureDisposableOutputs(identity, [selected]);
    atClaim(async () => { await fs.writeFile(path.join(checkout, selected), valuable); }, true);
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("source successor");
    expect(await fs.readFile(path.join(checkout, selected), "utf8")).toBe(valuable);
    await expectHeldValue();
  });

  it("preserves a source successor installed immediately before the real private purge", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const selected = "generated/first.txt";
    const outputs = await captureDisposableOutputs(identity, [selected]);
    let injected = false;
    atPurge(async () => {
      injected = true;
      await fs.writeFile(path.join(checkout, selected), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("source successor");
    expect(injected).toBe(true);
    expect(await fs.readFile(path.join(checkout, selected), "utf8")).toBe(valuable);
    await expectHeldValue();
  });

  it("holds a changed source ancestor after all selected entries were claimed", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated/first.txt"]);
    let injected = false;
    atPurge(async () => {
      injected = true;
      await fs.rename(path.join(checkout, "generated"), path.join(root, "displaced-ancestor"));
      await fs.mkdir(path.join(checkout, "generated"));
      await fs.writeFile(path.join(checkout, "generated", "valuable.txt"), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(injected).toBe(true);
    await expectHeldValue();
  });

  it("holds an unexpected private slot without deleting its bytes", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    let injected = false;
    atClaim(async () => {
      if (injected) return;
      injected = true;
      await fs.writeFile(path.join(owner.receipt!.stagePath, "entry-99999"), valuable);
    }, true);
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("unknown private slot");
    expect(injected).toBe(true);
    await expectHeldValue();
  });

  it.each([constants.O_RDWR, constants.O_RDONLY])("refuses a staged file held by another descriptor with flags %i", async flags => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated/first.txt"]);
    let descriptor: FileHandle | undefined;
    atClaim(async (_fd, _name, slot) => {
      descriptor = await fs.open(path.join(owner.receipt!.stagePath, slot), flags);
      heldHandles.push(descriptor);
    }, true);
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow();
    expect(descriptor).toBeDefined();
    expect(purge).not.toHaveBeenCalled();
    await descriptor!.chmod(0o600);
    if (flags === constants.O_RDWR) await descriptor!.write(valuable, 0, "utf8");
    else await fs.writeFile(path.join(owner.receipt!.stagePath, "entry-0"), valuable);
    await expectHeldValue();
  });

  it("preserves a private replacement instead of unlinking it at purge", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated/first.txt"]);
    atPurge(async slot => {
      const target = path.join(owner.receipt!.stagePath, slot);
      await fs.rename(target, path.join(root, "claimed-original.txt"));
      await fs.writeFile(target, valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    await expectHeldValue();
  });

  it("preserves a staged file whose metadata changes at purge", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated/first.txt"]);
    atPurge(async slot => { await fs.chmod(path.join(owner.receipt!.stagePath, slot), 0o600); });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    expect(owner.receipt?.state).toBe("held");
    expect(await fs.readFile(path.join(owner.receipt!.stagePath, "entry-0"), "utf8")).toBe(generated);
  });

  it("preserves a replacement private directory at its purge boundary", async () => {
    await fs.mkdir(path.join(checkout, "empty"));
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["empty"]);
    atPurge(async slot => {
      const target = path.join(owner.receipt!.stagePath, slot);
      await fs.rename(target, path.join(root, "claimed-original-directory"));
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, "valuable.txt"), valuable);
    });
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("changed");
    await expectHeldValue();
  });

  it.each(["claim", "purge"])("resumes durable partial progress after cancellation at the native %s boundary", async boundary => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const controller = new AbortController();
    let interrupted = false;
    const interrupt = async () => {
      if (interrupted) return;
      interrupted = true;
      controller.abort(new Error("Controlled cleanup interruption"));
      throw controller.signal.reason;
    };
    if (boundary === "claim") atClaim(interrupt, true);
    else atPurge(interrupt, true);
    await expect(removeDisposableOutputs(identity, outputs, [], owner, controller.signal)).rejects.toThrow("Controlled cleanup interruption");
    expect(interrupted).toBe(true);
    expect(owner.receipt?.state).toBe("ready");
    vi.restoreAllMocks();
    await restartOwner();
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).resolves.toBeUndefined();
    expect(owner.receipt?.state).toBe("removed");
    expect(await fs.readdir(owner.receipt!.stagePath)).toEqual([]);
    await expect(fs.lstat(path.join(checkout, "generated"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("holds a replacement journal after restart without adopting its bytes", async () => {
    const identity = await readDirectoryIdentity(checkout);
    const outputs = await captureDisposableOutputs(identity, ["generated"]);
    const controller = new AbortController();
    atClaim(async () => {
      controller.abort(new Error("Interrupted native claim"));
      throw controller.signal.reason;
    }, true);
    await expect(removeDisposableOutputs(identity, outputs, [], owner, controller.signal)).rejects.toThrow("Interrupted native claim");
    vi.restoreAllMocks();
    const journalPath = `${owner.receipt!.stagePath}.journal`;
    await fs.rename(journalPath, path.join(root, "original-journal"));
    await fs.writeFile(journalPath, valuable, { mode: 0o600 });
    await restartOwner();
    const purge = vi.spyOn(DisposableRemovalHelper.prototype, "purge");
    await expect(removeDisposableOutputs(identity, outputs, [], owner)).rejects.toThrow("journal ownership changed");
    expect(purge).not.toHaveBeenCalled();
    expect(owner.receipt?.state).toBe("held");
    expect(await fs.readFile(journalPath, "utf8")).toBe(valuable);
    expect(await fs.readFile(path.join(owner.receipt!.stagePath, "entry-0"), "utf8")).toBe(generated);
  });
});
