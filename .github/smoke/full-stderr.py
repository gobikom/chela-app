"""Linux/Xvfb smoke: native Close/Quit must reap chela with a full stderr pipe."""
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


def owned_and_live(child, app_pid):
    try:
        state, parent, *_ = (child / "stat").read_text().rsplit(")", 1)[1].split()
    except FileNotFoundError:
        return False
    return int(parent) == app_pid and state not in ("Z", "X", "x")


def smoke(binary, scratch, case, mounted):
    status = scratch / "status"
    port = scratch / "port"
    pidfile = scratch / "pid"
    action = scratch / "act"
    env = dict(os.environ, CHELA_APP_CWD=str(scratch), PIDFILE=str(pidfile),
               CHELA_APP_SMOKE_PORT_FILE=str(port), CHELA_APP_SMOKE_ACT_FILE=str(action),
               CHELA_APP_SMOKE_TOKEN_FILE=str(scratch / "token"),
               CHELA_APP_SMOKE_STATUS_FILE=str(status))
    unattended = case == "uncertain-unattended"
    synthetic = unattended or case in ("uncertain", "toolkit-nonzero")
    if synthetic:
        env["CHELA_APP_SMOKE_UNCERTAIN_STOP"] = "1"
    fault, _, mode = case.partition(":")
    warnings = {"server": "server warning seen", "owner": "owner warning seen"}
    hold = scratch / "reveal"
    server_done = scratch / "server-done"
    gate = scratch / "setup-gate"
    delivered = scratch / "delivered"
    expected_notice = 'unsupported chela version (found 0.0.0; need >=1.50.0, <2.0.0)'
    # The page gets only the fixed code for it (run::reason_code, rule #21); the notice keeps the text.
    expected_code = "failed:chela_version"
    child_gate = scratch / "child-gate"
    bridge_gate = scratch / "bridge-start"
    if fault == "server":
        env["CHELA_APP_SMOKE_SERVER_ERROR"] = str(server_done)
    if fault == "owner":
        env["CHELA_APP_SMOKE_KILL_ERROR"] = "1"
    if fault == "setup":
        env.update(CHELA_APP_SMOKE_HOLD_REVEAL=str(hold), CHELA_APP_SMOKE_DESTROY_ERROR="1")
    if fault == "reveal":
        env.update(CHELA_APP_SMOKE_FAILED_REVEAL="1", CHELA_APP_SMOKE_HOLD_REVEAL=str(hold),
                   CHELA_APP_SMOKE_HOLD_SETUP_READY=str(gate), CHELA_APP_SMOKE_NOTICE_TRACE="1",
                   CHELA_APP_SMOKE_DELIVERED_FILE=str(delivered))
    if fault == "notice":
        env["CHELA_APP_SMOKE_DELIVERED_FILE"] = str(delivered)
        env["CHELA_APP_SMOKE_NOTICE_TRACE"] = "1"
        if mode in ("owned", "missing"):
            env.update(FAKE_GATE=str(child_gate), FAKE_OWNED_SETUP_FAILURE="1",
                       CHELA_APP_SMOKE_HOLD_BRIDGE_START=str(bridge_gate),
                       CHELA_APP_SMOKE_EXPECT_NOTICE=expected_notice,
                       CHELA_APP_SMOKE_HOLD_SETUP_READY=str(gate))
        else:
            env.update(CHELA_APP_MODEL="", CHELA_APP_SMOKE_HOLD_SETUP_ERROR=str(gate))
        if mode == "missing":
            env["CHELA_APP_SMOKE_MISSING_SETUP"] = "1"
        if mode == "owned":
            env["CHELA_APP_SMOKE_RETRY_NOTICE"] = "1"
        if mode == "red":
            env["CHELA_APP_SMOKE_SYNC_SETUP_ERROR"] = "1"
    if mode == "red":
        env["CHELA_APP_SMOKE_SYNC_WARNINGS"] = "1"
    if mode == "full" and fault in warnings:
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
                    result = until(deadline, exited, f"app still running at the {case} deadline with full stderr")
                    expected = {"uncertain": 2, "uncertain-unattended": 2,
                                "toolkit-nonzero": 7, "notice:missing": 3, "reveal:spent": 2}.get(case, 0)
                    if result.si_code != os.CLD_EXITED or result.si_status != expected:
                        raise RuntimeError(f"{case}: expected process exit {expected}, got {result}")

                if fault == "reveal":
                    deadline = time.monotonic() + 45
                    until(deadline, lambda: all(path.with_suffix(".held").exists() for path in (hold, gate))
                          and pidfile.exists() and pidfile.stat().st_size, "hidden reveal and Setup holds were not reached")
                    child = Path("/proc") / str(int(pidfile.read_text()))
                    if not owned_and_live(child, app.pid):
                        raise RuntimeError("failed reveal fixture did not own a live child")
                    saturate(fill_fd)
                    hold.touch()
                    deadline = time.monotonic() + 10
                    def marks():
                        return status.read_text().splitlines()

                    def cutoffs(stage):
                        prefix = f"failed reveal {stage}: "
                        return [line.removeprefix(prefix) for line in marks() if line.startswith(prefix)]

                    until(deadline, lambda: cutoffs("Quit wait") and "failed reveal Setup pending" in marks(),
                          "failed reveal did not reach the native Quit callback and pending Setup notice")
                    expected = cutoffs("expected")
                    if (len(expected) != 1 or cutoffs("owner wait") != expected or cutoffs("Quit wait") != expected
                            or "stop unobserved" not in marks() or "failed reveal Chat destroyed" not in marks()):
                        raise RuntimeError(f"failed reveal did not reuse the spent cutoff: {marks()}")
                    if delivered.exists() or "setup submission attempted" in marks():
                        raise RuntimeError("failed reveal notice bypassed the Setup readiness hold")
                    gate.touch()
                    until(deadline, lambda: delivered.exists() and not child.exists()
                          and "failed reveal Setup ack elapsed" in marks(),
                          "failed reveal notice was not rendered, reported and reaped")
                    if (cutoffs("queued with zero ack") != expected
                            or delivered.read_text() != "failed:chat_failed+stop_unconfirmed"
                            or port.exists()):
                        raise RuntimeError(f"failed reveal lost its spent diagnostic cutoff or notice: {marks()}")
                    act("close-setup")
                    helper = Path(__file__).with_name("quit-notice-x11.py")
                    subprocess.run([sys.executable, str(helper), env["DISPLAY"], str(app.pid)], check=True, timeout=10)
                    check_exit(time.monotonic() + 3)
                    return

                if fault == "notice":
                    owned = mode in ("owned", "missing")
                    deadline = time.monotonic() + 45
                    until(deadline, gate.with_suffix(".held").exists, "Setup hold was not reached")
                    def marks():
                        return status.read_text().splitlines() if status.exists() else []

                    def rendered():
                        return any(delivered.with_suffix(ext).exists() for ext in ("", ".ran", ".fallback"))

                    if mode == "red":
                        until(deadline, lambda: "setup page ready" in marks(),
                              "Setup was not ready before restoring the blocking writer")
                    capacity = saturate(fill_fd)
                    if owned:
                        until(deadline, bridge_gate.with_suffix(".held").exists, "bridge start hold was not reached")
                        if pidfile.exists():
                            raise RuntimeError("bridge prepared a child before the Setup hold")
                        bridge_gate.touch()
                        until(deadline, lambda: pidfile.exists() and pidfile.stat().st_size,
                              "fake child did not reach its handshake gate")
                        child = Path("/proc") / str(int(pidfile.read_text()))
                        if not owned_and_live(child, app.pid):
                            raise RuntimeError("expected a live child owned by the app before handshake release")
                        child_gate.touch()
                        staged = "setup retained staged owner exit"
                        until(time.monotonic() + 10, lambda: staged in marks(),
                              "owned startup failure did not preserve its state before Setup readiness")
                        expected = ["owned startup version rejected", "stop exited", staged]
                        observed = [line for line in marks() if line in expected]
                        if child.exists() or observed != expected:
                            raise RuntimeError("owned failure did not reject the version and then reap the fake child")
                        notice_marks = {
                            "setup submission attempted", "setup submitted", "setup submission failed",
                            "setup target missing", "setup observed owner exit queued", "setup page ready",
                            "setup retained failed owner exit",
                        }
                        before_ready = marks()
                        if rendered() or notice_marks.intersection(before_ready):
                            raise RuntimeError("notice submission advanced before Setup readiness")

                    gate.touch()
                    deadline = time.monotonic() + 10
                    if mode == "red":
                        until(deadline, lambda: "inline Setup warning entered" in marks(),
                              "synchronous Setup warning did not run")
                        time.sleep(0.25)
                        if (delivered.exists() or "inline Setup warning returned" in marks()
                                or "setup submission attempted" in marks()):
                            raise RuntimeError("synchronous warning did not block the saturated sink")
                        os.read(read_fd, capacity)
                    if mode == "missing":
                        until(deadline, lambda: "setup target missing" in marks()[len(before_ready):],
                              "missing Setup target was not exercised")
                        if rendered():
                            raise RuntimeError("missing Setup target unexpectedly rendered")
                    else:
                        def expected_render():
                            if not delivered.exists():
                                return False
                            text = delivered.read_text()
                            return text == expected_code if owned else text == "failed:settings_partial"

                        until(deadline, expected_render, "Setup notice was not rendered with saturated stderr")
                    if port.exists() or (scratch / "token").exists() or (pidfile.exists() and not owned):
                        raise RuntimeError("failed startup exposed an unexpected running session")
                    act("close-setup")
                    check_exit(time.monotonic() + 10)
                    if owned:
                        expected = ["setup page ready", "setup submission attempted"]
                        expected += (["setup target missing", "setup retained failed owner exit", "setup submission failed"]
                                     if mode == "missing" else ["setup submission failed", "setup submission attempted",
                                                                "setup submitted", "setup observed owner exit queued"])
                        history = [line for line in marks() if line in notice_marks]
                        if history != expected:
                            raise RuntimeError(f"unexpected final owner notice history: {history}")
                        if mode == "missing" and rendered():
                            raise RuntimeError("missing Setup target rendered during exit")
                    return

                until(time.monotonic() + 60, ready, f"{case}: app did not reach the required state")
                child = Path("/proc") / str(int(pidfile.read_text()))
                if not child.exists() or (fault == "setup" and port.exists()):
                    raise RuntimeError("expected a live child and, for Setup Close, hidden Chat")

                if mode != "writable":
                    capacity = saturate(fill_fd)
                # A live chela that ignores its closed input is killed after 8 s; the app allows 10 s.
                deadline = time.monotonic() + 15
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
                      and not child.exists(), "native action did not observe and reap chela in 15 s")
                print(f"full-stderr-{case}: native action observed and reaped chela", flush=True)
                presented = None
                if synthetic and mounted:
                    helper = Path(__file__).with_name("quit-notice-x11.py")
                    command = [sys.executable, str(helper), env["DISPLAY"], str(app.pid)]
                    subprocess.run(command + (["--observe"] if unattended else []),
                                   check=True, timeout=max(0.1, deadline - time.monotonic()))
                    if unattended:
                        presented = time.monotonic()
                        deadline = presented + 36
                check_exit(deadline)
                if unattended and (presented is None or time.monotonic() - presented < 25):
                    raise RuntimeError("unattended warning ended before its presentation window")
                lines = status.read_text().splitlines()
                if fault == "setup":
                    if port.exists() or lines.count("synthetic destroy error") != 1 or lines.count("stop exited") != 1:
                        raise RuntimeError(f"{case}: incorrect hidden Close history: {lines}")
                    if (lines.index("synthetic destroy error") < lines.index("stop exited")) != (mode == "red"):
                        raise RuntimeError(f"{case}: incorrect ordering: {lines}")
                    print(f"{case}: hidden Setup Close ordering: {lines}", flush=True)
                if mode != "red" and mode != "writable":
                    expected = ["stop exited"] + (["stop synthetic timeout"] if synthetic else [])
                    expected += ["stop log acknowledgement elapsed"]
                    if ([line for line in lines if line.startswith("stop ")] != expected
                            or lines.count("exit callback") != 1
                            or lines.index("exit callback") <= lines.index(expected[-1])):
                        raise RuntimeError(f"{case}: incorrect final stop and native Exit history: {lines}")
                if fault in warnings:
                    if lines.count(warnings[fault]) != 1 or lines.count("stop exited") != 1:
                        raise RuntimeError(f"{case}: expected one real warning and one observed stop: {lines}")
                    if mode == "full" and "warning loss recorded" not in lines:
                        raise RuntimeError(f"{case}: missing overflow evidence")
                if mode == "writable":
                    os.set_blocking(read_fd, False)
                    logs = os.read(read_fd, 65536)
                    want = {"server": b"the bridge server failed: synthetic server failure <address>\n",
                            "owner": b"child owner: kill failed\n",
                            "setup": b"chela-app: could not close the chat window\n"}[fault]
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
            os.close(fill_fd)
    finally:
        os.close(write_fd)
        os.close(read_fd)


if __name__ == "__main__":
    mode = sys.argv[3:]
    if mode not in ([], ["managed"], ["managed-multi"]):
        raise SystemExit("expected optional managed or managed-multi mode")
    mounted = bool(mode)
    cases = ("quit", "uncertain", "toolkit-nonzero", "server:red", "server:full",
                 "server:writable", "owner:red", "owner:full", "owner:writable",
                 "setup:red", "setup:full", "setup:writable",
                 "notice:red", "notice:healthy", "notice:owned", "notice:missing")
    if mode == ["managed-multi"]:
        cases += ("uncertain-unattended", "reveal:spent")
    for case in cases:
        with tempfile.TemporaryDirectory(prefix=f"chela-full-stderr-{case}-", dir=sys.argv[2]) as tmpdir:
            smoke(sys.argv[1], Path(tmpdir), case, mounted)
        print(f"smoke full-stderr-{case} ok", flush=True)
