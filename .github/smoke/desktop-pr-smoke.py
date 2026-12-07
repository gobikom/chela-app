#!/usr/bin/env python3
"""Let an obsolete PR attempt stop its own smoke between scenarios."""

import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile


CHECKPOINT = "CHELA_SMOKE_CHECKPOINT"
OBSOLETE = 78


def moved_head(repo, pr, old_head):
    result = subprocess.run(
        ["gh", "api", f"repos/{repo}/pulls/{pr}"],
        check=True, capture_output=True, timeout=4, text=True,
    )
    pull = json.loads(result.stdout)
    head = pull["head"]["sha"]
    return pull["state"] == "open" and head != old_head and bool(re.fullmatch(r"[0-9a-f]{40}", head))


def checkpoint():
    path = os.environ.get(CHECKPOINT)
    if not path:
        return 0
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(5)
            client.connect(path)
            return OBSOLETE if client.recv(1) == b"1" else 0
    except OSError:
        print("Desktop checkpoint unavailable; continuing smoke", file=sys.stderr)
        return 0


def close_listener(listener):
    try:
        listener.close()
    except OSError:
        print("Desktop checkpoint close failed", file=sys.stderr)


def run_smoke(command, env, listener, repo, pr, head):
    with subprocess.Popen(command, env=env) as smoke:
        while (result := smoke.poll()) is None:
            try:
                client, _ = listener.accept()
            except TimeoutError:
                continue
            except OSError:
                print("Desktop checkpoint listener unavailable; continuing smoke", file=sys.stderr)
                close_listener(listener)
                return smoke.wait()
            with client:
                try:
                    obsolete = moved_head(repo, pr, head)
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                    print("Desktop head unverified; continuing smoke", file=sys.stderr)
                    obsolete = False
                try:
                    client.settimeout(0.2)
                    client.sendall(b"1" if obsolete else b"0")
                except OSError:
                    print("Desktop checkpoint reply undelivered; continuing smoke", file=sys.stderr)
        if result == OBSOLETE:
            print("Obsolete Desktop smoke stopped before its next scenario")
        return result


def main(command):
    env = os.environ.copy()
    env.pop("GH_TOKEN", None)
    env.pop(CHECKPOINT, None)
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    pr = os.environ.get("SMOKE_PR_NUMBER", "")
    head = os.environ.get("SMOKE_PR_HEAD", "")
    if not (
        os.environ.get("GITHUB_EVENT_NAME") == "pull_request"
        and os.environ.get("GITHUB_RUN_ATTEMPT") == "1"
        and os.environ.get("GH_TOKEN")
        and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)
        and re.fullmatch(r"[1-9][0-9]*", pr)
        and re.fullmatch(r"[0-9a-f]{40}", head)
    ):
        return subprocess.call(command, env=env)

    scratch = listener = None
    try:
        try:
            scratch = tempfile.TemporaryDirectory(prefix="desktop-pr-smoke-")
            path = str(Path(scratch.name) / "checkpoint")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            listener.bind(path)
            listener.listen(1)
            listener.settimeout(0.25)
        except OSError:
            print("Desktop checkpoint setup unavailable; continuing smoke", file=sys.stderr)
            return subprocess.call(command, env=env)
        env[CHECKPOINT] = path
        return run_smoke(command, env, listener, repo, pr, head)
    finally:
        if listener is not None:
            close_listener(listener)
        if scratch is not None:
            try:
                scratch.cleanup()
            except OSError:
                print("Desktop checkpoint cleanup failed", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(checkpoint() if sys.argv[1:] == ["--checkpoint"] else main(sys.argv[1:]))
