#!/usr/bin/env python3
"""Let an obsolete PR attempt stop its own smoke at a completed scenario boundary."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


OBSOLETE = 78
INTERVAL_SECONDS = 25


def api(endpoint):
    result = subprocess.run(
        ["gh", "api", endpoint], check=True, capture_output=True, timeout=5, text=True
    )
    return json.loads(result.stdout)


def successor(repo, pr, old_head, old_number):
    prefix = f"repos/{repo}"
    pull = api(f"{prefix}/pulls/{pr}")
    head = pull["head"]["sha"]
    if pull["state"] != "open" or head == old_head:
        return None
    if not re.fullmatch(r"[0-9a-f]{40}", head):
        return None

    listing = api(f"{prefix}/actions/workflows/desktop.yml/runs?event=pull_request&head_sha={head}")
    for run in listing["workflow_runs"]:
        if (
            run["event"] == "pull_request"
            and run["head_sha"] == head
            and run["run_number"] > old_number
            and [entry["number"] for entry in run["pull_requests"]] == [pr]
            and (run["status"] == "in_progress" or run["conclusion"] == "success")
        ):
            # Require the successor head to remain current after listing its runs.
            current = api(f"{prefix}/pulls/{pr}")
            if current["state"] == "open" and current["head"]["sha"] == head:
                return run["id"]
            return None
    return None


def main(command):
    env = os.environ.copy()
    env.pop("GH_TOKEN", None)
    env.pop("CHELA_SMOKE_OBSOLETE_FILE", None)
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    pr = os.environ.get("SMOKE_PR_NUMBER", "")
    head = os.environ.get("SMOKE_PR_HEAD", "")
    run_number = os.environ.get("GITHUB_RUN_NUMBER", "")
    if not (
        os.environ.get("GITHUB_EVENT_NAME") == "pull_request"
        and os.environ.get("GITHUB_RUN_ATTEMPT") == "1"
        and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)
        and re.fullmatch(r"[1-9][0-9]*", pr)
        and re.fullmatch(r"[0-9a-f]{40}", head)
        and re.fullmatch(r"[1-9][0-9]*", run_number)
    ):
        return subprocess.call(command, env=env)

    with tempfile.TemporaryDirectory(prefix="desktop-pr-smoke-") as scratch:
        marker = Path(scratch) / "superseded"
        env["CHELA_SMOKE_OBSOLETE_FILE"] = str(marker)
        with subprocess.Popen(command, env=env) as smoke:
            while True:
                try:
                    return smoke.wait(timeout=INTERVAL_SECONDS)
                except subprocess.TimeoutExpired:
                    pass
                try:
                    newer_run = successor(repo, int(pr), head, int(run_number))
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                    print("Desktop supersession unverified; continuing smoke", file=sys.stderr)
                    continue
                if newer_run is None:
                    continue
                marker.touch()
                result = smoke.wait()
                if result == OBSOLETE:
                    print(f"Obsolete Desktop smoke stopped before its next scenario (successor {newer_run})")
                return result


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
