#!/usr/bin/python3 -I
"""Install the watchdog on the collector, separately from the cleanup release.

  install_watch.py FLEET_JSON FULL_SHA --stage    copy, probe read-only, send nothing
  install_watch.py FLEET_JSON FULL_SHA --enable   within 30 minutes of a good stage

FULL_SHA must be on the deployment repository's release branch. Enabling needs
live cleanup, confirmed by a fresh fleet report, running this same supervisor.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.append(str(HERE))  # Last, so a file here never shadows the standard library.
import deploy as D  # noqa: E402
import supervisor as S  # noqa: E402

LOOP = """#!/bin/bash
umask 077
cd "$HOME" || exit 1
unset NODE_OPTIONS CLEANUP_HOME CLEANUP_SETTINGS
while true; do
  python3 -IB "{root}/current/watch.py" --notify
  sleep 120
done
"""


def files(config, root):
    wanted = {name: (HERE / name).read_bytes() for name in ("watch.py", "supervisor.py")}
    wanted["fleet.json"] = config.read_bytes()
    for file in S.FLEET["deployment"].get("watchFiles", []):
        # Keep repository paths. These files may refer to their neighbours.
        wanted["deployment/" + file] = (root / file).read_bytes()
    return wanted


def stage(release, wanted):
    if not release.exists():
        tmp = Path(tempfile.mkdtemp(prefix=release.name + ".", dir=release.parent))
        for name, data in wanted.items():
            (tmp / name).parent.mkdir(parents=True, exist_ok=True)
            (tmp / name).write_bytes(data)
        os.rename(tmp, release)
    verify(release, wanted)
    result = subprocess.run(["python3", "-IB", release / "watch.py", "--check"], cwd=release,
                            capture_output=True, timeout=600)
    # Exit 1 with a JSON report means an active finding. Never ignore probe crashes.
    report = json.loads(result.stdout)
    S.require(result.returncode in (0, 1) and "alerts" in report, "watch probe failed")
    S.require("inventory-read" not in report["alerts"] and "quota-read" not in report["alerts"],
              "a configured probe failed")
    print(json.dumps(report))
    S.write(release / "verified", int(time.time()))


def verify(release, wanted):
    for name, data in wanted.items():
        S.require((release / name).read_bytes() == data, "staged file changed: " + name)


def reports(fleet):
    """What decides the meaning of a report. Pins and alert settings may move on their own."""
    kept = {key: value for key, value in fleet.items() if key not in ("source", "deployment", "watch")}
    return kept, fleet["watch"].get("root")


def enable(release):
    now = time.time()
    S.require(0 <= now - S.read(release / "verified") < 1800, "stage again first")
    cfg = S.read(S.ROOT / "current/config.json")
    health = S.read(S.ARTIFACTS / "health.json")
    S.require(cfg["mode"] == "live", "cleanup is not live")
    # A watcher-only release is safe when it interprets reports using the very
    # same supervisor and hosts as the installed and confirmed cleanup version.
    active = (S.ROOT / "current").resolve()
    S.require((active / "supervisor.py").read_bytes() == (release / "supervisor.py").read_bytes(),
              "installed cleanup uses another supervisor.py")
    S.require(reports(S.read(active / "fleet.json")) == reports(S.read(release / "fleet.json")),
              "installed cleanup uses another fleet.json")
    S.require(all(health[key] == cfg[key] for key in ("sha", "mode", "first"))
              and 0 <= now - health["at"] < 900 and set(health["hosts"]) == set(S.HOSTS),
              "the collector has not confirmed this release")
    S.service("check", S.COLLECTOR, ["fleet-watch"])
    loop = S.WATCH / "watch.sh"
    S.write(loop, LOOP.format(root=S.WATCH).encode())
    loop.chmod(0o700)
    (S.WATCH / "next").unlink(missing_ok=True)
    (S.WATCH / "next").symlink_to(release)
    os.replace(S.WATCH / "next", S.WATCH / "current")
    S.service("install", S.COLLECTOR, ["fleet-watch"])


def main(config, sha, action):
    S.require(re.fullmatch("[a-f0-9]{40}", sha) and action in ("--stage", "--enable"),
              "install_watch.py FLEET_JSON FULL_SHA --stage | --enable")
    root = D.published(config, sha)["root"]
    branch = S.FLEET["deployment"].get("branch", "main")
    D.output("git", "merge-base", "--is-ancestor", sha, "origin/" + branch, cwd=root)
    for file in S.FLEET["deployment"].get("watchFiles", []):
        S.require(D.output("git", "show", f"{sha}:{file}", cwd=root) == (root / file).read_bytes(),
                  "working copy differs from published source: " + file)
    S.clear_env()
    S.identity(S.COLLECTOR, S.registry(S.COLLECTOR))
    (S.WATCH / "releases").mkdir(parents=True, exist_ok=True)
    release = S.WATCH / "releases" / sha
    # Commands below run from the staged copy, never from the checkout.
    S.HERE = release
    S.locate = lambda name: release / name
    wanted = files(config, root)
    with (S.WATCH / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "--stage":
            stage(release, wanted)
        verify(release, wanted)
        subprocess.run(S.expand(S.FLEET["watch"]["notify"]["check"]), check=True, timeout=60,
                       cwd=release, stdin=subprocess.DEVNULL, capture_output=True)
        if action == "--enable":
            enable(release)


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 4:
        sys.exit("install_watch.py FLEET_JSON FULL_SHA --stage | --enable")
    try:
        main(Path(sys.argv[1]).resolve(), *sys.argv[2:])
    except Exception as error:
        # Only our own fixed reasons. A command failure names its arguments and output.
        reason = f": {error}" if type(error) is ValueError else ""
        sys.exit(f"Watchdog install stopped ({type(error).__name__}{reason})")
