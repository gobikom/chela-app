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
    delivered = scratch / "delivered"
    gate = scratch / "setup-gate"
    if case == "setup":
        env.update(CHELA_APP_MODEL="", CHELA_APP_SMOKE_HOLD_SETUP_ERROR=str(gate),
                   CHELA_APP_SMOKE_DELIVERED_FILE=str(delivered))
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
                    return (status.exists() and "reveal shown" in status.read_text().splitlines()
                            and port.exists() and port.stat().st_size
                            and pidfile.exists() and pidfile.stat().st_size)

                def act(command):
                    tmp = scratch / "act.tmp"
                    tmp.write_text(command + "\n")
                    tmp.replace(action)

                def check_exit(deadline):
                    result = until(deadline, exited, f"app still running 10 s after {case} with full stderr")
                    expected = {"uncertain": 2, "toolkit-nonzero": 7}.get(case, 0)
                    if result.si_code != os.CLD_EXITED or result.si_status != expected:
                        raise RuntimeError(f"{case}: expected process exit {expected}, got {result}")

                if case == "setup":
                    held = gate.with_suffix(".held")
                    until(time.monotonic() + 40, held.exists, "Setup failure did not reach its hold gate")
                    capacity = saturate(fill_fd)
                    print(f"full-stderr: saturated {capacity}-byte pipe before releasing Setup failure", flush=True)
                    gate.touch()
                    until(time.monotonic() + 10, lambda: delivered.exists() and
                          "a partial or empty override" in delivered.read_text(),
                          "Setup notice did not render within 10 s after release with full stderr")
                    if any(path.exists() for path in (pidfile, port, scratch / "token")):
                        raise RuntimeError("Setup failure started the bridge or fake chela")
                    act("close-setup")
                    check_exit(time.monotonic() + 10)
                    return

                until(time.monotonic() + 60, ready, "app did not reveal Chat")
                child = Path("/proc") / str(int(pidfile.read_text()))
                if not child.exists():
                    raise RuntimeError("fake chela was not alive before quit")

                capacity = saturate(fill_fd)
                print(f"full-stderr: saturated {capacity}-byte pipe after Chat reveal", flush=True)
                deadline = time.monotonic() + 10
                act("quit-7" if case == "toolkit-nonzero" else "quit")
                until(deadline, lambda: "stop exited" in status.read_text().splitlines()
                      and not child.exists(), "native quit did not observe and reap chela in 10 s")
                print(f"full-stderr-{case}: native quit observed and reaped chela", flush=True)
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
            finally:
                # On failure this also retires the fake; the App PID is still unreaped.
                try:
                    os.killpg(app.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                app.wait(timeout=5)
        finally:
            os.close(fill_fd)
    finally:
        os.close(write_fd)
        os.close(read_fd)


if __name__ == "__main__":
    for case in ("quit", "setup", "uncertain", "toolkit-nonzero"):
        with tempfile.TemporaryDirectory(prefix=f"chela-full-stderr-{case}-", dir=sys.argv[2]) as tmpdir:
            smoke(sys.argv[1], Path(tmpdir), case)
        print(f"smoke full-stderr-{case} ok", flush=True)
