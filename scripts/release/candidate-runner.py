"""Trusted PID-namespace init. Candidate output never reaches the authority descriptor."""
import ctypes
import json
import os
import selectors
import signal
import subprocess
import sys
import time


def read(file):
    with open(file, encoding="utf8") as handle:
        return handle.read()


def emit(value):
    sys.stdout.write(json.dumps(value, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def command(file, nonce, execution):
    value = json.loads(read(file))
    return value.get("nonce") == nonce and value.get("executionId") == execution["executionId"]


def reap():
    """ECHILD is the only empty-tree proof from this namespace's init."""
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
            if pid == 0:
                return False
        except ChildProcessError:
            return True


def check(spec, plan):
    profile = plan["profile"]
    started = time.monotonic()
    child = subprocess.Popen(spec["argv"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, cwd="/work", close_fds=True,
                             env={"HOME": "/work", "TMPDIR": "/work", "XDG_CONFIG_HOME": "/work",
                                  "XDG_DATA_HOME": "/work", "XDG_CACHE_HOME": "/work",
                                  "PATH": "/usr/bin:/bin", "LANG": "C"})
    selector = selectors.DefaultSelector()
    os.set_blocking(child.stdout.fileno(), False)
    selector.register(child.stdout, selectors.EVENT_READ)
    total = 0
    tail = b""
    failure = None
    while True:
        for key, _ in selector.select(0.01):
            data = os.read(key.fd, 65536)
            if data:
                total += len(data)
                tail = (tail + data)[-1024:]
            else:
                selector.unregister(key.fileobj)
        if total > spec["maxOutputBytes"] or total > profile["maxOutputBytes"]:
            failure = "output-limit"
        if (time.monotonic() - started) * 1000 > spec["timeoutMs"]:
            failure = "timeout"
        if command("/control/cancel.json", plan["nonce"], plan["execution"]):
            failure = "cancelled"
        status = child.poll()
        if failure:
            # PID 1 cannot kill processes outside this private namespace. Session changes do not escape it.
            try:
                os.kill(-1, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if status is not None and reap() and not selector.get_map():
            break
    selector.close()
    child.stdout.close()
    return {"entrypoint": spec["entrypoint"], "status": failure or ("passed" if status == 0 else "failed"),
            "outputBytes": min(total, profile["maxOutputBytes"] + 65536), "tail": tail.decode("utf8", errors="replace")}


def main():
    plan = json.loads(read(sys.argv[1]))
    execution = plan["execution"]
    profile = plan["profile"]
    assert os.getpid() == 1
    libc = ctypes.CDLL(None, use_errno=True)
    assert libc.prctl(4, 0, 0, 0, 0) == 0  # PR_SET_DUMPABLE: deny candidate access to evidence FDs.
    assert libc.prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER, also explicit for this init.
    status = dict(line.split(":", 1) for line in read("/proc/self/status").splitlines() if ":" in line)
    mounts = [line.split() for line in read("/proc/self/mountinfo").splitlines()]
    def readonly(directory):
        return bool(os.statvfs(directory).f_flag & os.ST_RDONLY)
    closure = readonly("/") and readonly("/control") and all(readonly("/components/" + c["id"]) for c in plan["components"])
    scratch = os.statvfs("/work")
    scratch_mount = next(m for m in mounts if m[4] == "/work")
    bounded = (0 < scratch.f_blocks * scratch.f_frsize <= profile["fixtureBytes"] and
               0 < scratch.f_files <= profile["fixtureInodes"] and scratch_mount[scratch_mount.index("-") + 1] == "tmpfs")
    scratch_probe = "/work/.supervisor-write-probe"
    with open(scratch_probe, "x", encoding="utf8") as handle:
        handle.write("scratch is writable")
    os.unlink(scratch_probe)
    # No host sockets, writable shared-memory mounts or alternate production roots may be exposed.
    for hidden in ["/home", "/root", "/run", "/sys", "/tmp", "/var/tmp", "/dev/shm", "/dev/mqueue", "/dev/hugepages"]:
        try:
            assert not os.access(hidden, os.R_OK | os.X_OK)
        except FileNotFoundError:
            pass
    devices = [line.split(":")[0].strip() for line in read("/proc/self/net/dev").splitlines()[2:]]
    network = devices == ["lo"] and len(read("/proc/self/net/route").strip().splitlines()) == 1
    private_mounts = all(not field.startswith("shared:") for m in mounts for field in m[6:m.index("-")])
    applied = {"readOnlyClosure": closure, "privateNetwork": network, "privateMounts": private_mounts,
               "boundedScratch": bounded, "noCapabilities": all(int(status[k].strip(), 16) == 0 for k in ["CapEff", "CapPrm", "CapBnd", "CapAmb"]),
               "noNewPrivileges": status["NoNewPrivs"].strip() == "1", "seccomp": status["Seccomp"].strip() == "2"}
    assert all(applied.values())
    boot_id = plan["bootId"]  # The host also verifies this against the current boot and actual /proc identities.
    stat = read("/proc/self/stat")
    emit({"kind": "gate", "execution": execution, "nonce": plan["nonce"], "bootId": boot_id, "pid": 1,
          "startTime": stat[stat.rfind(")") + 2:].split()[19], "pidNamespace": os.readlink("/proc/self/ns/pid"),
          "mountNamespace": os.readlink("/proc/self/ns/mnt"), "networkNamespace": os.readlink("/proc/self/ns/net"),
          "ipcNamespace": os.readlink("/proc/self/ns/ipc"), "applied": applied})
    deadline = time.monotonic() + profile["wallTimeMs"] / 1000
    while not command("/control/permit.json", plan["nonce"], execution):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    checks = []
    failed = False
    for spec in plan["checks"]:
        if failed:
            checks.append({"entrypoint": spec["entrypoint"], "status": "cancelled", "outputBytes": 0, "tail": ""})
        else:
            result = check(spec, plan)
            checks.append(result)
            failed = result["status"] != "passed"
    assert reap()
    emit({"kind": "final", "execution": execution, "nonce": plan["nonce"], "descendantsReaped": True, "checks": checks})
    # Keep cgroup counters available until the host durably checkpoints them.
    while not command("/control/finish.json", plan["nonce"], execution):
        assert time.monotonic() < deadline
        time.sleep(0.01)


if __name__ == "__main__":
    main()
