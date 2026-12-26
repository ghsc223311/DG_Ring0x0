#!/usr/bin/python3 -IS
"""Limit one existing process with a reversible quota. No shell, commands or model paths."""
import json
import os
from pathlib import Path
import signal
import re
import sys
import time
import uuid

MOUNT = Path("/sys/fs/cgroup")
INIT = MOUNT / "init.scope"
stopping = False


def cancel(*_):
    global stopping
    stopping = True


def check(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def read(path):
    return path.read_text().strip()


def write(path, value):
    # Never create a missing control file.
    fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW)
    try:
        raw = (str(value) + "\n").encode()
        check(os.write(fd, raw) == len(raw), "short write")
    finally:
        os.close(fd)


def inspect(pid, start, uid):
    proc = Path("/proc") / str(pid)
    status = dict(line.split(":", 1) for line in read(proc / "status").splitlines() if ":" in line)
    check(int(status["Tgid"]) == pid and set(map(int, status["Uid"].split())) == {uid},
          "PID owner or thread group mismatch")
    for ns in ("pid", "cgroup", "user"):
        check(os.path.samefile(proc / "ns" / ns, Path("/proc/self/ns") / ns), "namespace mismatch")
    path = read(proc / "cgroup")
    check(path.startswith("0::/") and "\n" not in path and ".." not in path.split("/"), "invalid cgroup")
    fields = read(proc / "stat").rsplit(")", 1)[1].split()
    check(int(fields[19]) == start and fields[0] not in ("Z", "X", "x"), "PID changed or exited")
    return MOUNT / path[4:], int(fields[11]) + int(fields[12])


def main():
    pid, start, percent, seconds = map(int, sys.argv[1:5])
    mode = sys.argv[5] if len(sys.argv) > 5 else "trial"
    weight = int(sys.argv[6]) if len(sys.argv) > 6 else 100
    check(mode in ("trial", "hold", "release") and 1 <= weight <= 10000, "invalid mode or weight")
    check(1 < pid <= 2147483647 and start > 0 and 1 <= percent <= 100 and 2 <= seconds <= 60,
          "invalid PID, start ticks, percent or seconds")
    check(any(" - cgroup2 " in line and line.split()[3:5] == ["/", str(MOUNT)]
              for line in read(Path("/proc/self/mountinfo")).splitlines()), "need a unified mount")
    parent = os.getpid()
    while parent > 1:
        check(parent != pid, "protected ancestor")
        parent = int(read(Path(f"/proc/{parent}/stat")).rsplit(")", 1)[1].split()[1])

    # The privileged mode has exactly one allowed origin, never a user-supplied path.
    privileged = os.geteuid() == 0 and not os.environ.get("DG_CGROUP_V2_ROOT")
    uid = int(os.environ.get("SUDO_UID", "0")) if os.geteuid() == 0 else os.getuid()
    check(uid > 0, "only non-root workloads are supported")
    origin, _ = inspect(pid, start, uid)
    root = MOUNT if privileged else Path(os.environ["DG_CGROUP_V2_ROOT"]).resolve(strict=True)
    if not privileged:
        check(MOUNT in root.parents and root in origin.parents and origin.resolve(strict=True) == origin,
              "outside delegated root")
    # A live group's name binds the original directory inode to this process, even across CLI restarts.
    prefix = f"dg-limit-{uid}-{pid}-{start}-"
    if mode == "release":
        match = re.fullmatch(prefix + r"([0-9]+)", origin.name)
        check(match and origin.parent == root, "not a managed PID")
        saved_id = int(match[1])
        candidates = [INIT] if privileged else [d for d in root.iterdir() if d.is_dir()]
        dest = next((d for d in candidates if d.stat().st_ino == saved_id), None)
        check(dest is not None and dest != origin, "original group missing or replaced")
        check(read(origin / "cgroup.procs") == str(pid), "other members present, refusing group-wide change")
        check(inspect(pid, start, uid)[0] == origin and dest.stat().st_ino == saved_id, "PID or origin changed")
        write(dest / "cgroup.procs", pid)
        check(inspect(pid, start, uid)[0] == dest, "restore failed")
        result = dict(pid=pid, startTicks=str(start), restored=True, group=str(origin), original=str(dest), removed=False)
        try:
            origin.rmdir()
            result["removed"] = True
        except OSError as exc:
            result["cleanupError"] = str(exc)
        print(json.dumps(result))
        return
    if privileged:
        check(origin == INIT and read(INIT / "cpu.max").split()[0] == "max", "need unrestricted /init.scope")
    else:
        check(not origin.name.startswith("dg-limit-"), "release existing limit first")
        if mode == "hold":
            check(origin.parent == root, "persistent limit requires direct child of delegated root")
    check("cpu" in read(root / "cgroup.subtree_control").split(), "CPU controller unavailable")
    check(os.access(origin / "cgroup.procs", os.W_OK) and os.access(root / "cgroup.procs", os.W_OK),
          "cannot migrate and restore PID")
    check(read(origin / "cgroup.type") == "domain", "not a domain cgroup")
    original_id = origin.stat().st_ino
    group = root / (prefix + str(original_id) if mode == "hold" else "dg-pid-" + uuid.uuid4().hex)
    quota = f"{percent * 1000} 100000"
    result = dict(pid=pid, startTicks=str(start), original=str(origin), group=str(group),
                  percent=percent, seconds=seconds, restored=False, removed=False)
    # The CLI needs traversal to read kernel statistics after sudo exits.
    group.mkdir(mode=0o700)
    group_id = group.stat().st_ino
    keep = False
    attempted = False
    try:
        if privileged and mode == "hold":
            group.chmod(0o711)
        write(group / "cpu.max", quota)
        write(group / "cpu.weight", weight)
        result["weight"] = int(read(group / "cpu.weight"))
        check(result["weight"] == weight, "weight mismatch")
        result["cpuMax"] = read(group / "cpu.max")
        check(result["cpuMax"] == quota, "quota readback mismatch")
        check(inspect(pid, start, uid)[0] == origin and not stopping, "PID moved or cancelled")
        check(origin.stat().st_ino == original_id and group.stat().st_ino == group_id, "group replaced")
        attempted = True
        write(group / "cgroup.procs", pid)
        current, ticks = inspect(pid, start, uid)
        check(current == group and read(group / "cgroup.procs") == str(pid), "membership mismatch")
        result["memberVerified"] = True
        last = ticks
        then = time.monotonic()
        while not stopping and time.monotonic() - then < seconds:
            time.sleep(min(0.1, max(0, seconds - (time.monotonic() - then))))
            current, last = inspect(pid, start, uid)
            check(current == group, "PID moved externally")
        elapsed = time.monotonic() - then
        result.update(elapsedMs=round(elapsed * 1000), cancelled=stopping,
                      cpuPct=round((last - ticks) * 100 / os.sysconf("SC_CLK_TCK") / elapsed, 2)
                      if elapsed > 0.25 else None)
        result["throttled"] = int(dict(line.split() for line in read(group / "cpu.stat").splitlines())
                                  .get("nr_throttled", "0"))
        if mode == "hold" and not stopping:
            check(read(group / "cgroup.procs") == str(pid) and read(group / "cpu.max") == quota,
                  "membership or quota changed")
            keep = True
            result["active"] = True
    except Exception as exc:
        result["error"] = str(exc)
    finally:
        if not keep:
            try:
                if attempted:
                    current, _ = inspect(pid, start, uid)
                    if current == group:
                        check(origin.stat().st_ino == original_id and group.stat().st_ino == group_id, "group replaced")
                        write(origin / "cgroup.procs", pid)
                    result["restored"] = inspect(pid, start, uid)[0] == origin
            except Exception as exc:
                result["restoreError"] = str(exc)
            try:
                # New descendants are never moved or killed. Remove the cap even on a conflict.
                check(group.stat().st_ino == group_id, "group replaced")
                if read(group / "cgroup.procs"):
                    check(read(group / "cpu.max") == quota, "quota changed externally")
                    write(group / "cpu.max", "max 100000")
                    result["remainingMembers"] = True
                group.rmdir()
                result["removed"] = not group.exists()
            except Exception as exc:
                result["cleanupError"] = str(exc)
    print(json.dumps(result))


if __name__ == "__main__":
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, cancel)
    try:
        main()
    except Exception as error:
        sys.exit(str(error))
