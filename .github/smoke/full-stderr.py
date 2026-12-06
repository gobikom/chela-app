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
        if condition():
            return
        time.sleep(0.05)
    raise RuntimeError(failure)


def smoke(binary, scratch):
    status = scratch / "status"
    port = scratch / "port"
    pidfile = scratch / "pid"
    action = scratch / "act"
    env = dict(os.environ, CHELA_APP_CWD=str(scratch), PIDFILE=str(pidfile),
               CHELA_APP_SMOKE_PORT_FILE=str(port), CHELA_APP_SMOKE_ACT_FILE=str(action),
               CHELA_APP_SMOKE_TOKEN_FILE=str(scratch / "token"),
               CHELA_APP_SMOKE_STATUS_FILE=str(status))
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

                until(time.monotonic() + 60, ready, "app did not reveal Chat")
                child = Path("/proc") / str(int(pidfile.read_text()))
                if not child.exists():
                    raise RuntimeError("fake chela was not alive before quit")

                capacity = fcntl.fcntl(fill_fd, fcntl.F_GETPIPE_SZ)
                # No drain: retain startup output and saturate every remaining byte.
                for size in (4096, 1):
                    for _ in range(capacity // size + 1):
                        try:
                            os.write(fill_fd, b"x" * size)
                        except BlockingIOError:
                            break
                    else:
                        raise RuntimeError("stderr reader drained the private pipe")
                print(f"full-stderr: saturated {capacity}-byte pipe after Chat reveal", flush=True)
                deadline = time.monotonic() + 10
                tmp = scratch / "act.tmp"
                tmp.write_text("quit\n")
                tmp.replace(action)
                until(deadline, lambda: "stop exited" in status.read_text().splitlines()
                      and not child.exists(), "native quit did not observe and reap chela in 10 s")
                print("full-stderr: native quit observed and reaped chela", flush=True)
                until(deadline, exited, "app still running 10 s after native quit with full stderr")
                result = exited()
                if result.si_code != os.CLD_EXITED or result.si_status != 0:
                    raise RuntimeError(f"native quit was not a clean exit: {result}")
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
    with tempfile.TemporaryDirectory(prefix="chela-full-stderr-", dir=sys.argv[2]) as tmpdir:
        smoke(sys.argv[1], Path(tmpdir))
    print("smoke full-stderr ok (observed reap and clean quit with an undrained pipe)")
