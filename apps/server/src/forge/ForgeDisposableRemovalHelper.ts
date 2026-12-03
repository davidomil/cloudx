import { spawn, type ChildProcess } from "node:child_process";
import type { FileHandle } from "node:fs/promises";

export interface DisposableRemovalMetadata {
  ino: string;
  mode: string;
  uid: string;
  gid: string;
  nlink: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}

export interface DisposableRemovalInspection {
  sha256: string;
  metadata: DisposableRemovalMetadata;
}

const maxMessageBytes = 64 * 1024;
const commandTimeoutMs = 10_000;
type PendingCommand = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

/** Source entries move atomically; only private stage slots can be unlinked. */
export class DisposableRemovalHelper {
  private pending?: PendingCommand;
  private failure?: Error;
  private closing = false;
  private output = Buffer.alloc(0);
  private readonly exited: Promise<void>;
  private readonly onAbort: () => void;

  private constructor(private readonly child: ChildProcess, private readonly signal?: AbortSignal) {
    this.exited = new Promise(resolve => child.once("close", (code, signal) => {
      if (!this.closing && !this.failure) this.fail(new Error(`Disposable removal helper exited unexpectedly (${signal ?? code}).`));
      if (this.pending) this.fail(new Error("Disposable removal helper closed before confirming its command."));
      this.signal?.removeEventListener("abort", this.onAbort);
      resolve();
    }));
    this.onAbort = () => this.fail(abortError(this.signal!));
    child.on("error", error => this.fail(new Error("Disposable removal requires Python 3 and Linux rename/lease support.", { cause: error })));
    child.stdin!.on("error", error => this.fail(new Error("Disposable removal helper input failed.", { cause: error })));
    child.stdout!.on("error", error => this.fail(new Error("Disposable removal helper output failed.", { cause: error })));
    child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    signal?.addEventListener("abort", this.onAbort, { once: true });
    if (signal?.aborted) this.onAbort();
  }

  static async open(stage: FileHandle, signal?: AbortSignal): Promise<DisposableRemovalHelper> {
    signal?.throwIfAborted();
    if (process.platform !== "linux") throw new Error("Disposable removal requires Linux renameat2 and file leases.");
    const stat = await stage.stat();
    if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0) throw new Error("Disposable removal stage must be a private directory owned by the current user.");
    signal?.throwIfAborted();
    const child = spawn("python3", ["-I", "-S", "-c", helperSource, String(process.pid)], { stdio: ["pipe", "pipe", "ignore", stage.fd] });
    const helper = new DisposableRemovalHelper(child, signal);
    try { await helper.command({ operation: "ready" }); return helper; }
    catch (error) { await helper.close(); throw error; }
  }

  async claim(sourceParentFd: number, name: string, slot: string): Promise<void> {
    if (!Number.isSafeInteger(sourceParentFd) || sourceParentFd < 0 || sourceParentFd > 2 ** 31 - 1 || !safeName(name)) throw new Error("Disposable removal requires an open source directory and a safe basename.");
    requireSlot(slot);
    await this.command({ operation: "claim", sourceParentFd, name, slot });
  }

  async lease(slot: string): Promise<void> {
    requireSlot(slot);
    await this.command({ operation: "lease", slot });
  }

  async assertLeases(): Promise<void> { await this.command({ operation: "assertLeases" }); }

  async inspect(slot: string): Promise<DisposableRemovalInspection> {
    requireSlot(slot);
    const result = await this.command<DisposableRemovalInspection>({ operation: "inspect", slot });
    if (!result || typeof result.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(result.sha256) || !validMetadata(result.metadata)) {
      this.fail(new Error("Disposable removal helper returned an invalid file inspection."));
      await this.exited;
      throw this.failure;
    }
    return result;
  }

  async purge(slot: string, kind: "file" | "directory", expected: DisposableRemovalMetadata): Promise<void> {
    requireSlot(slot);
    if (kind !== "file" && kind !== "directory" || !validMetadata(expected)) throw new Error("Disposable removal requires exact recorded entry metadata.");
    await this.command({ operation: "purge", slot, kind, expected });
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.signal?.removeEventListener("abort", this.onAbort);
      this.fail(new Error("Disposable removal helper is closed."));
    }
    await this.exited;
  }

  private async command<T = void>(value: object): Promise<T> {
    if (this.failure) { await this.exited; throw this.failure; }
    this.signal?.throwIfAborted();
    if (this.pending) throw new Error("Disposable removal helper permits one command at a time.");
    const encoded = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(encoded) > maxMessageBytes) throw new Error("Disposable removal helper command exceeds 64 KiB.");
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => this.fail(new Error("Disposable removal helper command exceeded its deadline.")), commandTimeoutMs);
        this.pending = { resolve, reject, timer };
        // One bounded request remains in flight until its response, including write backpressure.
        this.child.stdin!.write(encoded, error => { if (error) this.fail(error); });
      });
      this.signal?.throwIfAborted();
      return result as T;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      await this.exited;
      throw this.failure;
    }
  }

  private receive(chunk: Buffer): void {
    if (this.failure) return;
    if (this.output.length + chunk.length > maxMessageBytes) { this.fail(new Error("Disposable removal helper response exceeds 64 KiB.")); return; }
    this.output = Buffer.concat([this.output, chunk]);
    const newline = this.output.indexOf(10);
    if (newline < 0) return;
    if (newline !== this.output.length - 1 || !this.pending) { this.fail(new Error("Disposable removal helper returned an unsolicited response.")); return; }
    let response: unknown;
    try { response = JSON.parse(this.output.toString("utf8")); }
    catch { this.fail(new Error("Disposable removal helper returned invalid JSON.")); return; }
    this.output = Buffer.alloc(0);
    const result = response as { ok?: unknown; error?: unknown; code?: unknown; value?: unknown } | null;
    if (!result || result.ok !== true) {
      const error = new Error(typeof result?.error === "string" ? `Disposable removal helper: ${result.error}` : "Disposable removal helper rejected its command.");
      if (typeof result?.code === "string") Object.assign(error, { code: result.code });
      this.fail(error);
      return;
    }
    const pending = this.pending;
    this.pending = undefined;
    clearTimeout(pending.timer);
    pending.resolve(result.value);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) { clearTimeout(pending.timer); pending.reject(this.failure); }
    this.child.kill("SIGKILL");
  }
}

function requireSlot(value: string): void { if (typeof value !== "string" || !/^entry-[0-9]+$/u.test(value) || value.length > 128) throw new Error("Disposable removal requires an opaque stage slot."); }
function safeName(value: string): boolean { return typeof value === "string" && Boolean(value) && value !== "." && value !== ".." && !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(value) && Buffer.byteLength(value) <= 255 && Buffer.from(value).toString("utf8") === value; }
function validMetadata(value: DisposableRemovalMetadata): boolean {
  const keys = ["ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"];
  return Boolean(value && typeof value === "object" && Object.keys(value).length === keys.length && keys.every(key => {
    const item = value[key as keyof DisposableRemovalMetadata];
    return typeof item === "string" && item.length <= 64 && (key.endsWith("Ns") ? /^-?\d+$/u : /^\d+$/u).test(item);
  }));
}
function abortError(signal: AbortSignal): Error { return signal.reason instanceof Error ? signal.reason : new Error("Disposable removal was cancelled.", { cause: signal.reason }); }

const helperSource = String.raw`
import ctypes, errno, fcntl, hashlib, json, os, re, signal, stat, sys, time

STAGE = 3
LIMIT = 65536
parent_pid = int(sys.argv[1])
stage_stat = os.fstat(STAGE)
if not stat.S_ISDIR(stage_stat.st_mode) or stage_stat.st_uid != os.getuid() or stage_stat.st_mode & 0o077:
    raise RuntimeError("Stage is not a private owned directory")
libc = ctypes.CDLL(None, use_errno=True)
renameat2 = libc.renameat2
renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
renameat2.restype = ctypes.c_int
leases = {}
broken = False
read_bytes = 0
started = time.monotonic()

def lease_break(_number, _frame):
    global broken
    broken = True

signal.signal(signal.SIGIO, lease_break)

def slot_name(value):
    if not isinstance(value, str) or len(value) > 128 or re.fullmatch(r"entry-[0-9]+", value) is None:
        raise ValueError("Invalid private stage slot")
    return value

def assert_leases():
    if time.monotonic() - started > 60:
        raise RuntimeError("Removal inspection exceeded 60 seconds")
    if broken or any(fcntl.fcntl(fd, fcntl.F_GETLEASE) != fcntl.F_WRLCK for fd in leases.values()):
        raise RuntimeError("File lease was broken; staged files were preserved")

def metadata(value):
    return {"ino": str(value.st_ino), "mode": str(value.st_mode), "uid": str(value.st_uid), "gid": str(value.st_gid),
        "nlink": str(value.st_nlink), "size": str(value.st_size), "mtimeNs": str(value.st_mtime_ns), "ctimeNs": str(value.st_ctime_ns)}

def command(value):
    global read_bytes
    if not isinstance(value, dict) or os.getppid() != parent_pid:
        raise RuntimeError("Removal owner changed")
    assert_leases()
    operation = value.get("operation")
    if operation in ("ready", "assertLeases"):
        return
    slot = slot_name(value.get("slot"))
    if operation == "claim":
        descriptor = value.get("sourceParentFd")
        name = value.get("name")
        if type(descriptor) is not int or descriptor < 0 or descriptor > 2147483647 or not isinstance(name, str) or not name or name in (".", "..") or any(c in name for c in ("/", "\\", "\0")):
            raise ValueError("Claim requires a source directory descriptor and basename")
        source = os.open("/proc/" + str(parent_pid) + "/fd/" + str(descriptor), os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK)
        try:
            if os.fstat(source).st_dev != stage_stat.st_dev:
                raise RuntimeError("Claim crosses a filesystem boundary")
            if renameat2(source, os.fsencode(name), STAGE, os.fsencode(slot), 1) != 0:
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error))
            os.fsync(source)
            os.fsync(STAGE)
        finally:
            os.close(source)
    elif operation == "lease":
        if slot in leases:
            raise RuntimeError("Stage slot already has a lease")
        fd = os.open(slot, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=STAGE)
        try:
            current = os.fstat(fd)
            if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                raise RuntimeError("Lease requires a regular file with one link")
            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
            leases[slot] = fd
            fd = None
            assert_leases()
        finally:
            if fd is not None:
                os.close(fd)
    elif operation == "inspect":
        fd = leases.get(slot)
        if fd is None:
            raise RuntimeError("Inspection requires a held exclusive lease")
        before = os.fstat(fd)
        if read_bytes + before.st_size > 512 * 1024 * 1024:
            raise RuntimeError("Removal inspection exceeds 512 MiB")
        digest = hashlib.sha256()
        offset = 0
        while offset < before.st_size:
            assert_leases()
            chunk = os.pread(fd, min(65536, before.st_size - offset), offset)
            if not chunk:
                raise RuntimeError("Staged file changed while reading")
            offset += len(chunk)
            read_bytes += len(chunk)
            digest.update(chunk)
        after = os.fstat(fd)
        named = os.stat(slot, dir_fd=STAGE, follow_symlinks=False)
        if metadata(before) != metadata(after) or metadata(before) != metadata(named):
            raise RuntimeError("Staged file changed while reading")
        assert_leases()
        return {"sha256": digest.hexdigest(), "metadata": metadata(after)}
    elif operation == "purge":
        kind, expected = value.get("kind"), value.get("expected")
        if kind == "file":
            fd = leases.get(slot)
            if fd is None:
                raise RuntimeError("File purge requires a held exclusive lease")
            current = os.fstat(fd)
            named = os.stat(slot, dir_fd=STAGE, follow_symlinks=False)
            if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1 or metadata(current) != expected or metadata(named) != expected:
                raise RuntimeError("Staged file identity or contents changed")
            assert_leases()
            os.unlink(slot, dir_fd=STAGE)
            os.fsync(STAGE)
            os.close(leases.pop(slot))
        elif kind == "directory":
            fd = os.open(slot, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=STAGE)
            try:
                if metadata(os.fstat(fd)) != expected or metadata(os.stat(slot, dir_fd=STAGE, follow_symlinks=False)) != expected:
                    raise RuntimeError("Staged directory identity or contents changed")
                with os.scandir(fd) as entries:
                    if next(entries, None) is not None:
                        raise RuntimeError("Staged directory is not empty")
                assert_leases()
                os.rmdir(slot, dir_fd=STAGE)
                os.fsync(STAGE)
            finally:
                os.close(fd)
        else:
            raise ValueError("Invalid purge kind")
    else:
        raise ValueError("Unknown removal operation")

def respond(value):
    encoded = (json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii")
    if len(encoded) > LIMIT:
        raise RuntimeError("Response exceeds 64 KiB")
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()

try:
    while True:
        line = sys.stdin.buffer.readline(LIMIT + 1)
        if not line:
            break
        if len(line) > LIMIT or not line.endswith(b"\n"):
            raise RuntimeError("Command exceeds 64 KiB")
        try:
            result = command(json.loads(line))
            respond({"ok": True, "value": result})
        except Exception as error:
            respond({"ok": False, "error": str(error)[:4096], "code": errno.errorcode.get(getattr(error, "errno", None), "REMOVAL_REFUSED")})
            break
finally:
    for fd in leases.values():
        os.close(fd)
`;
