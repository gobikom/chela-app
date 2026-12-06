"""Linux/Xvfb smoke arm: native quit must reap chela even with a full stderr pipe."""

import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def until(deadline, condition, failure):
    while time.monotonic() < deadline:
        if result := condition():
            return result
        time.sleep(0.05)
    raise RuntimeError(failure)


def saturate(fd):
    capacity = fcntl.fcntl(fd, fcntl.F_GETPIPE_SZ)
    # No drain: retain startup output and saturate every remaining byte.
    for size in (4096, 1):
        for _ in range(capacity // size + 1):
            try:
                os.write(fd, b"x" * size)
            except BlockingIOError:
                break
        else:
            raise RuntimeError("stderr reader drained the private pipe")
    return capacity


def smoke(binary, scratch, case):
    status = scratch / "status"
    port = scratch / "port"
    pidfile = scratch / "pid"
    action = scratch / "act"
    env = dict(os.environ, CHELA_APP_CWD=str(scratch), PIDFILE=str(pidfile),
               CHELA_APP_SMOKE_PORT_FILE=str(port), CHELA_APP_SMOKE_ACT_FILE=str(action),
               CHELA_APP_SMOKE_TOKEN_FILE=str(scratch / "token"),
               CHELA_APP_SMOKE_STATUS_FILE=str(status))
    synthetic = case in ("uncertain", "toolkit-nonzero")
    if synthetic:
        env["CHELA_APP_SMOKE_UNCERTAIN_STOP"] = "1"
    fault, _, mode = case.partition(":")
    warnings = {"server": "server warning seen", "owner": "owner warning seen"}
    hold = scratch / "reveal"
    server_done = scratch / "server-done"
    if fault == "server":
        env["CHELA_APP_SMOKE_SERVER_ERROR"] = str(server_done)
    if fault == "owner":
        env["CHELA_APP_SMOKE_KILL_ERROR"] = "1"
    if fault == "setup":
        env.update(CHELA_APP_SMOKE_HOLD_REVEAL=str(hold), CHELA_APP_SMOKE_DESTROY_ERROR="1")
    if mode == "red":
        env["CHELA_APP_SMOKE_SYNC_WARNINGS"] = "1"
    if mode == "full":
        env["CHELA_APP_SMOKE_OVERFLOW"] = "1"
    read_fd, write_fd = os.pipe()
    try:
        # A separate open file description lets the harness fill without changing App fd 2.
        fill_fd = os.open(f"/proc/self/fd/{write_fd}", os.O_WRONLY | os.O_NONBLOCK)
        try:
            app = subprocess.Popen([binary], env=env, stderr=write_fd, start_new_session=True)
            try:
                def exited():
                    # Do not reap before cleanup: the unreaped leader pins the process group ID.
                    return os.waitid(os.P_PID, app.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)

                def ready():
                    if (result := exited()) is not None:
                        raise RuntimeError(f"app exited before readiness: {result.si_status}")
                    if fault == "setup":
                        return (hold.with_suffix(".held").exists()
                                and pidfile.exists() and pidfile.stat().st_size)
                    return (status.exists() and "reveal shown" in status.read_text().splitlines()
                            and port.exists() and port.stat().st_size
                            and pidfile.exists() and pidfile.stat().st_size
                            and (fault != "server" or server_done.exists()))

                def act(command):
                    tmp = scratch / "act.tmp"
                    tmp.write_text(command + "\n")
                    tmp.replace(action)

                def check_exit(deadline):
                    result = until(deadline, exited, f"app still running 10 s after {case} with full stderr")
                    expected = {"uncertain": 2, "toolkit-nonzero": 7}.get(case, 0)
                    if result.si_code != os.CLD_EXITED or result.si_status != expected:
                        raise RuntimeError(f"{case}: expected process exit {expected}, got {result}")

                until(time.monotonic() + 60, ready, f"{case}: app did not reach the required state")
                child = Path("/proc") / str(int(pidfile.read_text()))
                if not child.exists() or (fault == "setup" and port.exists()):
                    raise RuntimeError("expected a live child and, for Setup Close, hidden Chat")

                if mode != "writable":
                    capacity = saturate(fill_fd)
                deadline = time.monotonic() + 10
                act({"setup": "close-setup", "toolkit-nonzero": "quit-7"}.get(fault, "quit"))
                if mode == "red":
                    until(deadline, lambda: "inline warning entered" in status.read_text().splitlines(),
                          "synchronous warning site was not reached")
                    time.sleep(0.25)
                    lines = status.read_text().splitlines()
                    if (exited() or "inline warning returned" in lines or "stop exited" in lines
                            or (fault in ("owner", "setup") and not child.exists())):
                        raise RuntimeError(f"{case}: old sink did not stall the expected path")
                    # One pipe-capacity drain creates space even if writers resume immediately.
                    os.read(read_fd, capacity)
                    print(f"{case}: synchronous warning stalled until stderr was drained", flush=True)
                until(deadline, lambda: "stop exited" in status.read_text().splitlines()
                      and not child.exists(), "native action did not observe and reap chela in 10 s")
                print(f"full-stderr-{case}: native action observed and reaped chela", flush=True)
                if synthetic:
                    until(deadline, lambda: "exit callback" in status.read_text().splitlines(),
                          "native Exit callback did not run after synthetic uncertain stop")
                    lines = status.read_text().splitlines()
                    stops = [line for line in lines if line.startswith("stop ")]
                    if stops != ["stop exited", "stop synthetic timeout", "stop log acknowledgement elapsed"]:
                        raise RuntimeError(f"expected one real and one synthetic stop with delayed log: {stops}")
                    if lines.index("exit callback") <= lines.index("stop log acknowledgement elapsed"):
                        raise RuntimeError("Exit callback did not follow the uncertain stop")
                    print("full-stderr-uncertain: synthetic timeout, delayed log and native Exit callback observed",
                          flush=True)
                check_exit(deadline)
                if fault == "setup":
                    lines = status.read_text().splitlines()
                    if (port.exists() or lines.count("synthetic destroy error") != 1
                            or lines.count("stop exited") != 1 or lines.count("exit callback") != 1):
                        raise RuntimeError(f"{case}: incorrect hidden Close history: {lines}")
                    before = lines.index("synthetic destroy error") < lines.index("stop exited")
                    if before != (mode == "red") or lines.index("exit callback") < lines.index("stop exited"):
                        raise RuntimeError(f"{case}: incorrect ordering: {lines}")
                    print(f"{case}: hidden Setup Close reaped child and exited; {lines}", flush=True)
                if mode != "red" and mode != "writable":
                    lines = status.read_text().splitlines()
                    expected = ["stop exited"] + (["stop synthetic timeout"] if synthetic else [])
                    expected += ["stop log acknowledgement elapsed"]
                    if ([line for line in lines if line.startswith("stop ")] != expected
                            or lines.count("exit callback") != 1
                            or lines.index("exit callback") <= lines.index(expected[-1])):
                        raise RuntimeError(f"{case}: incorrect final stop and native Exit history: {lines}")
                if fault in warnings:
                    lines = status.read_text().splitlines()
                    if lines.count(warnings[fault]) != 1 or lines.count("stop exited") != 1:
                        raise RuntimeError(f"{case}: expected one real warning and one observed stop: {lines}")
                    if mode == "full" and "warning loss recorded" not in lines:
                        raise RuntimeError(f"{case}: missing overflow evidence")
                    if mode == "writable":
                        os.close(write_fd)
                        write_fd = None
                        os.close(fill_fd)
                        fill_fd = None
                        os.set_blocking(read_fd, False)
                        logs = os.read(read_fd, 65536)
                        want = (b"the bridge server failed: synthetic server failure <address>\n"
                                if fault == "server" else b"child owner: kill failed\n")
                        records = [line for line in logs.splitlines(keepends=True) if b"stop outcome:" in line]
                        if logs.count(want) != 1 or b"SCRUBME" in logs or records != [b"chela-app: stop outcome: child exit observed\n"]:
                            raise RuntimeError(f"{case}: redacted warning or fixed stop record missing")
            finally:
                # On failure this also retires the fake; the App PID is still unreaped.
                try:
                    os.killpg(app.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                app.wait(timeout=5)
        finally:
            if fill_fd is not None:
                os.close(fill_fd)
    finally:
        if write_fd is not None:
            os.close(write_fd)
        os.close(read_fd)


if __name__ == "__main__":
    for case in ("quit", "uncertain", "toolkit-nonzero", "server:red", "server:full",
                 "server:writable", "owner:red", "owner:full", "owner:writable", "setup:red", "setup:full"):
        with tempfile.TemporaryDirectory(prefix=f"chela-full-stderr-{case}-", dir=sys.argv[2]) as tmpdir:
            smoke(sys.argv[1], Path(tmpdir), case)
        print(f"smoke full-stderr-{case} ok", flush=True)
