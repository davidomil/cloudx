import { createHash } from "node:crypto";
import type { HardwareEnvironmentIdentity, HardwareJobEvidence, HardwareJobIdentity, JsonObject } from "@cloudx/shared";
import { HardwareProviderError, MAX_HARDWARE_BYTES } from "./HardwareValidation.js";
import { decodeOutput } from "./BoundedProcess.js";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** The durable path has explicit Linux/Python 3 prerequisites. Legacy exec does not use it. */
export class SshManagedJob {
  readonly directoryName: string;
  readonly scriptDigest: string;
  private readonly jobDigest: string;

  constructor(readonly identity: HardwareJobIdentity, private readonly input: JsonObject) {
    if (!identity.id || !identity.binding || identity.id.length > 512 || identity.binding.length > 512)
      throw new HardwareProviderError("INVALID_INPUT", "A durable SSH job requires a bounded request identity and reservation binding.");
    if ((identity.expectedMachineId !== undefined && !/^[a-f0-9]{32}$/.test(identity.expectedMachineId)) || (identity.expectedBootId !== undefined && !/^[a-f0-9-]{36}$/.test(identity.expectedBootId)))
      throw new HardwareProviderError("INVALID_INPUT", "A durable SSH job requires valid expected machine and boot identities.");
    if (typeof input.script !== "string" || Buffer.byteLength(input.script) > MAX_HARDWARE_BYTES || !Number.isSafeInteger(input.maxOutputBytes) || (input.maxOutputBytes as number) < 1 || (input.maxOutputBytes as number) > MAX_HARDWARE_BYTES || !Number.isSafeInteger(input.timeoutMs) || (input.timeoutMs as number) < 1)
      throw new HardwareProviderError("INVALID_INPUT", "A durable SSH job requires a script, deadline and bounded output.");
    this.directoryName = digest(JSON.stringify([identity.id, identity.binding]));
    this.scriptDigest = digest(input.script);
    this.jobDigest = digest(JSON.stringify([identity.id, identity.binding, this.scriptDigest, input.timeoutMs, input.maxOutputBytes, identity.expectedMachineId ?? null, identity.expectedBootId ?? null]));
  }

  static environmentCommand(): { remoteCommand: string; stdin: string; maxOutputBytes: number } {
    return { remoteCommand: remoteCommand(), stdin: JSON.stringify({ action: "environment" }), maxOutputBytes: 4096 };
  }

  static environmentEvidence(stdout: string, truncated: boolean): HardwareEnvironmentIdentity {
    return environmentIdentity(receipt(stdout, truncated));
  }

  command(action: "launch" | "inspect"): { remoteCommand: string; stdin: string; maxOutputBytes: number } {
    return {
      remoteCommand: remoteCommand(),
      stdin: JSON.stringify({ action, directory: this.directoryName, ...this.identity, scriptDigest: this.scriptDigest, jobDigest: this.jobDigest, script: this.input.script, timeoutMs: this.input.timeoutMs, maxOutputBytes: this.input.maxOutputBytes, program: REMOTE_PROGRAM }),
      // Base64 expands stored output. JSON metadata has a separate fixed allowance.
      maxOutputBytes: Math.ceil((this.input.maxOutputBytes as number) * 4 / 3) + 16 * 1024
    };
  }

  evidence(stdout: string, truncated: boolean, decodeJobOutput = (out: Buffer, err: Buffer, limit: number, capturedPrefix: boolean) => decodeOutput([out], [err], limit, [], capturedPrefix)): HardwareJobEvidence {
    const value = receipt(stdout, truncated);
    if (value.id !== this.identity.id || value.binding !== this.identity.binding || value.scriptDigest !== this.scriptDigest || value.jobDigest !== this.jobDigest || !/^[a-f0-9]{32}$/.test(String(value.machineId)) || !/^[a-f0-9-]{36}$/.test(String(value.bootId)) || !["running", "completed", "interrupted", "unknown"].includes(String(value.state)))
      throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The durable SSH job receipt does not match this operation.");
    const evidence: HardwareJobEvidence = { state: value.state as HardwareJobEvidence["state"], machineId: value.machineId as string, bootId: value.bootId as string, job: { id: this.identity.id, binding: this.identity.binding, scriptDigest: this.scriptDigest, jobDigest: this.jobDigest }, ...(typeof value.jobBootId === "string" ? { jobBootId: value.jobBootId } : {}), ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, 4096) } : {}) };
    if (value.state === "completed" || value.state === "running") {
      const output = value.result as Record<string, unknown>;
      if (!output || typeof output.stdout !== "string" || typeof output.stderr !== "string" || typeof output.truncated !== "boolean" || !Number.isSafeInteger(output.durationMs) || (output.durationMs as number) < 0)
        throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The durable SSH job output receipt is malformed.");
      const decode = (encoded: string) => {
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.toString("base64") !== encoded) throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The durable SSH job output encoding is invalid.");
        return bytes;
      };
      const out = decode(output.stdout), err = decode(output.stderr);
      if (out.length + err.length > (this.input.maxOutputBytes as number) || (value.state === "completed" && (output.stdoutDigest !== digest(out) || output.stderrDigest !== digest(err) || !Number.isSafeInteger(output.exitCode) || (output.exitCode as number) < 0 || (output.exitCode as number) > 255)))
        throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The durable SSH job result does not match its bounded completion receipt.");
      const decoded = decodeJobOutput(out, err, this.input.maxOutputBytes as number, output.truncated);
      if (value.state === "completed") evidence.outputDigests = { stdout: output.stdoutDigest as string, stderr: output.stderrDigest as string };
      evidence.result = { ...decoded, truncated: output.truncated || decoded.truncated, durationMs: output.durationMs as number, ...(value.state === "completed" ? { exitCode: output.exitCode as number, timedOut: output.timedOut === true } : {}) };
    }
    return evidence;
  }
}

function remoteCommand(): string { return `/usr/bin/python3 -c '${REMOTE_PROGRAM.replace(/'/g, `'"'"'`)}'`; }

function environmentIdentity(value: Record<string, unknown>): HardwareEnvironmentIdentity {
  if (!/^[a-f0-9]{32}$/.test(String(value.machineId)) || !/^[a-f0-9-]{36}$/.test(String(value.bootId)))
    throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The remote machine and boot identities are malformed.");
  return { machineId: value.machineId as string, bootId: value.bootId as string };
}

function receipt(stdout: string, truncated: boolean): Record<string, unknown> {
  if (truncated) throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "Durable SSH job evidence exceeded its bound.");
  let value: Record<string, unknown>;
  try { value = JSON.parse(stdout); }
  catch { throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The remote endpoint did not return a durable SSH job receipt."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HardwareProviderError("SSH_JOB_EVIDENCE_INVALID", "The durable SSH job receipt is malformed.");
  if (typeof value.error === "string") throw new HardwareProviderError(value.error, typeof value.reason === "string" ? value.reason : "The remote endpoint cannot use durable SSH jobs.", value.error === "SSH_JOB_ENVIRONMENT_CHANGED" ? { ...environmentIdentity(value) } : undefined);
  return value;
}

// Completion is an atomic, fsynced manifest bound to the request and output hashes.
// The runner is a distinct session; an SSH disconnect cannot restart or kill it.
const REMOTE_PROGRAM = String.raw`
import base64, fcntl, hashlib, json, os, pathlib, re, selectors, signal, stat, subprocess, sys, time, uuid

def read_json(path):
    if path.is_symlink() or path.stat().st_size > 32768: raise ValueError('Invalid receipt file')
    return json.loads(path.read_text())

def atomic(path, value):
    stage = path.with_name(path.name + '.' + uuid.uuid4().hex)
    with stage.open('x') as file:
        json.dump(value, file, separators=(',', ':'))
        file.flush()
        os.fsync(file.fileno())
    os.replace(stage, path)
    fd = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)

def process_identity(pid):
    fields = pathlib.Path('/proc/%s/stat' % pid).read_text().rsplit(')', 1)[1].split()
    return fields[19], fields[0]

def bytes_at(path, limit):
    if path.is_symlink(): raise ValueError('Invalid output file')
    with path.open('rb') as file: return file.read(limit)

def encoded(value): return base64.b64encode(value).decode('ascii')
def hashed(value): return hashlib.sha256(value).hexdigest()

def worker(directory, token):
    os.umask(0o077)
    manifest = read_json(directory / 'manifest.json')
    if manifest['token'] != token: raise ValueError('Wrong runner identity')
    if hashed(bytes_at(directory / 'script', 1048577)) != manifest['scriptDigest']: raise ValueError('Script digest changed')
    start = time.monotonic()
    tick, state = process_identity(os.getpid())
    atomic(directory / 'running.json', {'token': token, 'pid': os.getpid(), 'startTime': tick})
    limit = manifest['maxOutputBytes']
    saved = 0
    truncated = False
    timed_out = False
    unsettled = False
    with (directory / 'script').open('rb') as script, (directory / 'stdout').open('wb') as out, (directory / 'stderr').open('wb') as err:
        child = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-s', '--'], stdin=script, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, close_fds=True)
        poller = selectors.DefaultSelector()
        poller.register(child.stdout, selectors.EVENT_READ, out)
        poller.register(child.stderr, selectors.EVENT_READ, err)
        killed = False
        while poller.get_map():
            expired = (time.monotonic() - start) * 1000 >= manifest['timeoutMs']
            if not killed and expired:
                timed_out = True
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
                killed = True
            if (time.monotonic() - start) * 1000 >= manifest['timeoutMs'] + 250:
                unsettled = True
                for key in list(poller.get_map().values()):
                    poller.unregister(key.fileobj)
                    key.fileobj.close()
                break
            for key, events in poller.select(0.02):
                chunk = os.read(key.fileobj.fileno(), 65536)
                if not chunk:
                    poller.unregister(key.fileobj)
                    key.fileobj.close()
                    continue
                retained = chunk[:max(0, limit - saved)]
                if len(retained) < len(chunk) and not truncated:
                    truncated = True
                    atomic(directory / 'truncation.json', {'truncated': True})
                key.data.write(retained)
                key.data.flush()
                saved += len(retained)
        try: code = child.wait(timeout=max(0.001, manifest['timeoutMs'] / 1000 - (time.monotonic() - start)))
        except subprocess.TimeoutExpired:
            timed_out = True
            try: os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            code = child.wait(timeout=1)
        out.flush(); os.fsync(out.fileno())
        err.flush(); os.fsync(err.fileno())
    stdout = bytes_at(directory / 'stdout', limit)
    stderr = bytes_at(directory / 'stderr', limit)
    atomic(directory / 'completed.json', {'token': token, 'jobDigest': manifest['jobDigest'], 'bootId': manifest['bootId'], 'exitCode': 124 if timed_out else (code if code >= 0 else min(255, 128 - code)), 'stdoutDigest': hashed(stdout), 'stderrDigest': hashed(stderr), 'truncated': truncated, 'timedOut': timed_out, 'effectsUnknown': unsettled, 'durationMs': int((time.monotonic() - start) * 1000)})

def inspect(directory, request, machine, boot):
    base = {key: request[key] for key in ['id', 'binding', 'scriptDigest', 'jobDigest']}
    base.update(machineId=machine, bootId=boot)
    if not directory.exists(): return dict(base, state='unknown', reason='No durable launch receipt exists; dispatch cannot be inferred.')
    manifest = read_json(directory / 'manifest.json')
    if any(manifest.get(key) != request[key] for key in ['id', 'binding', 'scriptDigest', 'jobDigest']):
        return dict(base, state='unknown', reason='The durable launch identity does not match the original operation.')
    base['jobBootId'] = manifest['bootId']
    if manifest['machineId'] != machine: return dict(base, state='unknown', reason='The authenticated endpoint machine identity changed.')
    if (directory / 'completed.json').exists():
        result = read_json(directory / 'completed.json')
        if result.get('effectsUnknown'): return dict(base, state='unknown', reason='Remote output descriptors remained live after bounded job cleanup. Detached work requires an explicit decision.')
        stdout = bytes_at(directory / 'stdout', request['maxOutputBytes'] + 1)
        stderr = bytes_at(directory / 'stderr', request['maxOutputBytes'] + 1)
        if result.get('token') != manifest['token'] or result.get('jobDigest') != request['jobDigest'] or result.get('bootId') != manifest['bootId'] or result.get('stdoutDigest') != hashed(stdout) or result.get('stderrDigest') != hashed(stderr) or len(stdout) + len(stderr) > request['maxOutputBytes']:
            return dict(base, state='unknown', reason='The durable completion receipt or output digest is invalid.')
        return dict(base, state='completed', result=dict(result, stdout=encoded(stdout), stderr=encoded(stderr)))
    if manifest['bootId'] != boot:
        return dict(base, state='interrupted', reason='The verified boot identity changed. Earlier writes and external effects remain possible.')
    if not (directory / 'running.json').exists(): return dict(base, state='unknown', reason='Launch was recorded but runner dispatch is unconfirmed.')
    running = read_json(directory / 'running.json')
    try:
        tick, state = process_identity(running['pid'])
        command = pathlib.Path('/proc/%s/cmdline' % running['pid']).read_bytes().split(b'\0')
        alive = tick == running['startTime'] and state != 'Z' and running['token'] == manifest['token'] and manifest['token'].encode() in command and str(directory / 'runner.py').encode() in command
    except (FileNotFoundError, ProcessLookupError): alive = False
    if not alive: return dict(base, state='unknown', reason='The original runner identity is no longer live and no verified completion exists.')
    stdout = bytes_at(directory / 'stdout', request['maxOutputBytes']) if (directory / 'stdout').exists() else b''
    stderr = bytes_at(directory / 'stderr', max(0, request['maxOutputBytes'] - len(stdout))) if (directory / 'stderr').exists() else b''
    return dict(base, state='running', result={'stdout': encoded(stdout), 'stderr': encoded(stderr), 'truncated': (directory / 'truncation.json').exists(), 'durationMs': max(0, int((time.time() - manifest['startedAt']) * 1000))})

def main():
    os.umask(0o077)
    request = json.load(sys.stdin)
    machine = pathlib.Path('/etc/machine-id').read_text().strip()
    boot = pathlib.Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    if not re.fullmatch('[a-f0-9]{32}', machine) or not re.fullmatch('[a-f0-9-]{36}', boot): raise ValueError('Machine and boot identities are required')
    if request['action'] == 'environment':
        print(json.dumps({'machineId': machine, 'bootId': boot}, separators=(',', ':')))
        return
    if request['action'] == 'launch' and (request.get('expectedMachineId', machine) != machine or request.get('expectedBootId', boot) != boot):
        print(json.dumps({'error': 'SSH_JOB_ENVIRONMENT_CHANGED', 'reason': 'The authenticated machine or boot identity changed before dispatch. Verify the declared preparation in the current environment before continuing.', 'machineId': machine, 'bootId': boot}, separators=(',', ':')))
        return
    root = pathlib.Path.home() / '.local' / 'state' / 'cloudx' / 'hardware-jobs'
    for directory in [root.parent.parent.parent, root.parent.parent, root.parent, root]:
        directory.mkdir(mode=0o700, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022: raise ValueError('Durable state requires private owned directories')
    directory = root / request['directory']
    if not re.fullmatch('[a-f0-9]{64}', request['directory']): raise ValueError('Invalid job directory')
    if directory.is_symlink(): raise ValueError('Invalid job directory')
    launched = False
    if request['action'] == 'launch':
        with (root / '.admission.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not directory.exists():
                if sum(1 for entry in root.iterdir() if entry.is_dir()) >= 128:
                    print(json.dumps({'error': 'SSH_JOB_CAPACITY', 'reason': 'The durable SSH job store contains 128 jobs. Preserve or remove reviewed receipts before submitting more jobs.'}))
                    return
                directory.mkdir(mode=0o700)
                manifest = {key: request[key] for key in ['id', 'binding', 'scriptDigest', 'jobDigest', 'timeoutMs', 'maxOutputBytes']}
                manifest.update(machineId=machine, bootId=boot, token=uuid.uuid4().hex, startedAt=time.time())
                atomic(directory / 'manifest.json', manifest)
                for name, content in [('script', request['script']), ('runner.py', request['program'])]:
                    with (directory / name).open('x') as file:
                        file.write(content); file.flush(); os.fsync(file.fileno())
                subprocess.Popen([sys.executable, str(directory / 'runner.py'), '--worker', str(directory), manifest['token']], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True)
                launched = True
        if launched:
            deadline = time.monotonic() + request['timeoutMs'] / 1000
            while time.monotonic() < deadline and not (directory / 'completed.json').exists(): time.sleep(0.02)
    print(json.dumps(inspect(directory, request, machine, boot), separators=(',', ':')))

try:
    if len(sys.argv) > 1 and sys.argv[1] == '--worker': worker(pathlib.Path(sys.argv[2]), sys.argv[3])
    else: main()
except Exception:
    if len(sys.argv) == 1:
        print(json.dumps({'error': 'SSH_JOB_PREREQUISITE_FAILED', 'reason': 'Durable SSH jobs require Linux procfs, a stable machine-id, Python 3 and private writable state. A partial launch must be reconciled before another operation.'}))
`;
