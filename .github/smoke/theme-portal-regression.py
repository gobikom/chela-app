"""Linux regression checks for theme-portal prerequisite and abort handling.

Run from desktop/src-tauri with the debug binary and SMOKE_UI_DIST set:
    python3 ../../.github/smoke/theme-portal-regression.py
"""
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import tempfile


HARNESS = Path(__file__).resolve().with_name("desktop-smoke.sh")
BASH = shutil.which("bash")


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def stub(directory, name, body):
    path = directory / name
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o700)


def run(root, path, **extra):
    return subprocess.run(
        [BASH, str(HARNESS)],
        env={**os.environ, **extra, "PATH": path, "RUNNER_TEMP": str(root),
             "CHELA_APP_SMOKE_ONLY": "theme-portal"},
        capture_output=True, timeout=90, check=False,
    )


def prerequisites(root):
    # Keep exactly one D-Bus command on PATH and make any Xvfb launch observable.
    for missing, present in [("dbus-send", "dbus-daemon"), ("dbus-daemon", "dbus-send")]:
        case = root / missing
        tools = case / "bin"
        tools.mkdir(parents=True)
        for name in ("dirname", "mktemp", "setsid"):
            (tools / name).symlink_to(shutil.which(name))
        stub(tools, present, "exit 1")
        stub(tools, "Xvfb", ': > "$XVFB_STARTED"; exit 1')
        started = case / "started"
        result = run(case, str(tools), XVFB_STARTED=str(started))
        require(result.returncode == 1 and
                result.stderr == f"SMOKE FAIL: theme-portal: {missing} missing\n".encode()
                and not started.exists(), "theme-portal: missing prerequisite did not stop startup")
    print("theme-portal prerequisites ok (both independently missing)", flush=True)


def abort(root, skip_stop):
    case = root / f"abort-{skip_stop}"
    tools = case / "bin"
    tools.mkdir(parents=True)
    # The reviewer failed the first portal send. Record that the real fixture was
    # live at injection, not just that the subprocess returned an error.
    stub(tools, "dbus-send", 'read -r pid < "$PIDFILE" && kill -0 "$pid" && '
         'printf "%s\\n" "$pid" > "$INJECTED"; exit 1')
    injected = case / "injected"
    result = run(case, f"{tools}:{os.environ['PATH']}", INJECTED=str(injected),
                 CHELA_APP_SMOKE_SKIP_STOP="1" if skip_stop else "0")
    require(injected.is_file(), "theme-portal: injection never reached a live fixture")
    pid = int(injected.read_text())
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        fd = None  # already reaped
    if fd is not None:
        try:
            poll = select.poll()
            poll.register(fd, select.POLLIN)
            if not poll.poll(3000):
                # Reclaim only the failed test's fixture, even in a regression run.
                environ = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
                if os.fsencode(f"INJECTED={injected}") in environ:
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                raise SystemExit("theme-portal: injected send failure left the fixture running")
        finally:
            os.close(fd)
    require(result.returncode == 1 and
            b"SMOKE FAIL: theme-portal: could not send portal signal\n" in result.stderr,
            "theme-portal: expected injected send failure")
    print(f"theme-portal abort cleanup ok (skip stop: {skip_stop})", flush=True)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    prerequisites(root)
    abort(root, False)
    abort(root, True)
