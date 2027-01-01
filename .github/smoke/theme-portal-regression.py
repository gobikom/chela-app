"""Linux regression checks for the theme-portal entry point and abort handling.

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
RUN_TIMEOUT = 150
# Seconds the harness EXIT trap gets after SIGTERM before SIGKILL. Must exceed
# theme_cleanup's worst case (desktop-theme-portal.sh: `gone "$theme_app" 100`
# polls ~10 s before `kill -KILL -- -$theme_app`); the setsid'd theme app is in
# its own group, so only that trap line can reap it.
TERM_GRACE = 30
DRAIN_TIMEOUT = 5  # seconds to collect output once the harness has exited


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def stub(directory, name, body):
    path = directory / name
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o700)


def run(root, path, *, harness=HARNESS, theme_only=True, **extra):
    env = {**os.environ, **extra, "PATH": path, "RUNNER_TEMP": str(root)}
    if theme_only:
        env["CHELA_APP_SMOKE_ONLY"] = "theme-portal"
    else:
        env.pop("CHELA_APP_SMOKE_ONLY", None)
    env.pop("CHELA_APP_SMOKE_PART", None)
    return run_group([BASH, str(harness)], env=env, timeout=RUN_TIMEOUT)


def signal_group(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass  # group already gone


def run_group(argv, *, env, timeout, grace=TERM_GRACE):
    """subprocess.run replacement that owns a process group.

    On timeout the whole group gets SIGTERM so the harness EXIT trap can clean up
    its fixtures; only if the group outlives the grace period is it SIGKILLed.
    TimeoutExpired is re-raised either way, as subprocess.run would.
    """
    proc = subprocess.Popen(
        argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as expired:
        killed = False
        try:
            signal_group(proc, signal.SIGTERM)
            # Wait for the harness itself to exit, not for pipe EOF: a fixture that
            # still holds stdout must not eat into the EXIT trap's time.
            try:
                proc.wait(timeout=grace)
            except subprocess.TimeoutExpired:
                signal_group(proc, signal.SIGKILL)
                killed = True
                proc.wait()
            try:
                expired.stdout, expired.stderr = proc.communicate(timeout=DRAIN_TIMEOUT)
            except subprocess.TimeoutExpired:
                pass  # a fixture left the group and still holds the pipes
        finally:
            if not killed and proc.returncode is None:
                signal_group(proc, signal.SIGKILL)  # interrupted mid-escalation
                proc.wait()
        raise expired
    except BaseException:
        signal_group(proc, signal.SIGKILL)
        proc.wait()
        raise
    return subprocess.CompletedProcess(argv, proc.returncode, stdout, stderr)


def source_failure(root):
    case = root / "source-failure"
    case.mkdir()
    harness = case / HARNESS.name
    shutil.copyfile(HARNESS, harness)
    # Stop a broken full run at the first ordinary scenario, without launching an app.
    sentinel = b"ordinary scenario reached"
    (case / "full-stderr.py").write_text(f"print({sentinel.decode()!r})\nraise SystemExit(1)\n")
    for failure in ("missing", "nonzero return"):
        if failure == "nonzero return":
            (case / "desktop-theme-portal.sh").write_text("return 7\n")
        for theme_only in (True, False):
            mode = "theme-only" if theme_only else "full"
            result = run(case, os.environ["PATH"], harness=harness, theme_only=theme_only)
            output = result.stdout + result.stderr
            require(result.returncode != 0 and b"smoke all ok" not in output and
                    sentinel not in output and
                    b"SMOKE FAIL: theme-portal: could not source theme arm\n" in result.stderr,
                    f"theme-portal: {mode} did not stop at source failure ({failure})")
    print("theme-portal source failure ok (both modes)", flush=True)


def theme_only_cases(root):
    result = run(root, os.environ["PATH"])
    require(result.returncode == 0, "theme-portal: theme-only entry point failed")
    require([line for line in result.stdout.splitlines() if line.startswith(b"smoke ")] == [
        b"smoke theme-dark ok",
        b"smoke theme-light ok",
        b"smoke theme-default ok",
        b"smoke theme-system ok",
        b"smoke theme-noreassert ok",
        b"smoke theme-portal ok (4 cases + 2 controls)",
        b"smoke all ok (theme-portal only)",
    ], "theme-portal: theme-only run did not report exactly the expected cases")
    print("theme-portal entry point ok (all expected case lines)", flush=True)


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
    source_failure(root)
    theme_only_cases(root)
    abort(root, False)
    abort(root, True)
