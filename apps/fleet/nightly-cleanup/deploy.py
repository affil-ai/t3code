#!/usr/bin/python3 -I
"""Install one published fleet revision from the collector host.

  deploy.py FLEET_JSON FULL_SHA dry-run
  deploy.py FLEET_JSON FULL_SHA live --legacy-drained

FLEET_JSON is committed in the private deployment repository and FULL_SHA is a
published commit there. The file pins the public revision of these scripts, so
one commit names every byte that runs. Run this file from a checkout of that
public revision.

Start with dry-run. Inspect health.json and the latest report under the
configured artifacts directory. After approval, disable any older cleanup
schedule and drain every host. Then run live in the same UTC slot as the dry
run. Hosts switch at the next 03, 09, 15 or 21 UTC boundary. A failed rollout can
leave hosts individually armed. Pause them before that boundary or reapply
dry-run to the fleet. Keep the older schedule disabled.

On each host, touch ~/.local/state/nightly-cleanup/paused to stop new jobs.
On the collector, monitor current/supervisor.py check. For disk-intensive work
run supervisor.py placement on the candidate host. Disk and inode pressure is
advisory: valid readings exit 0 (75% recommends offload, 80%+ warns only with
no disk-based job refusal). Treat any nonzero exit as unavailable. Never remove
the managed fence during cutover.
"""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.append(str(HERE))  # Last, so a file here never shadows the standard library.
import supervisor as S  # noqa: E402

RUNTIME = ("supervisor.py", "read.sh", "settings.mjs", "cache-cleanup.mjs", "cleanup.mjs", "machine.mjs",
           "sprite-service.sh")
INSTALLERS = ("stage.sh", "deploy.py", "install_watch.py", "watch.py")
WRITTEN = {"manifest", "config.json", "fleet.json"}  # stage.sh makes these itself.


def output(*args, cwd=HERE, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, timeout=480, cwd=cwd, **kwargs).stdout


def published(config, sha):
    """Prove local bytes equal published commits. Return the files each kind of host needs."""
    fleet = S.configure(json.loads(config.read_bytes()))
    source, deployment = fleet["source"], fleet["deployment"]
    root = Path(output("git", "rev-parse", "--show-toplevel", cwd=config.parent).decode().strip())
    revision = source["revision"]
    for repository, commit in ((deployment["repository"], sha), (source["repository"], revision)):
        if not re.fullmatch("[a-f0-9]{40}", commit):
            raise ValueError("expected a full commit")
        found = output("gh", "api", f"repos/{repository}/commits/{commit}", "--jq", ".sha")
        if found.strip() != commit.encode():
            raise ValueError("unpublished revision")

    def checked(path, repo, commit, file):
        data = output("git", "show", f"{commit}:{file}", cwd=repo)
        if path.read_bytes() != data:
            raise ValueError("working copy differs from published source: " + file)
        return hashlib.sha256(data).hexdigest()

    checked(config, root, sha, str(config.relative_to(root)))
    public = {}
    for name in RUNTIME + INSTALLERS:
        file = source["path"] + "/" + name
        public[name] = f"{checked(HERE / name, HERE, revision, file)}:{source['repository']}@{revision}:{file}"

    # Shared helpers beside this package, such as the transport, at the same public revision.
    checkout = Path(output("git", "rev-parse", "--show-toplevel").decode().strip())
    shared = [f"{checked(checkout / file, checkout, revision, file)}:{source['repository']}@{revision}:{file}"
              for file in source.get("collectorFiles", [])]

    def private(key):
        return [f"{checked(root / file, root, sha, file)}:{deployment['repository']}@{sha}:{file}"
                for file in deployment.get(key, [])]

    everywhere = [public[name] for name in RUNTIME] + private("files")
    collector = everywhere + shared + private("collectorFiles")
    names = [spec.rsplit("/", 1)[1] for spec in collector]
    if len(set(names)) != len(names):
        raise ValueError("two staged files share a name")
    if WRITTEN & set(names):
        raise ValueError("a staged file has a reserved name")
    # Private commands say {release}/NAME. Before a release exists, use the repository copy.
    local = {Path(file).name: root / file
             for key in ("files", "collectorFiles") for file in deployment.get(key, [])}
    local.update({Path(file).name: checkout / file for file in source.get("collectorFiles", [])})
    S.locate = lambda name: local.get(name, HERE / name)
    return dict(root=root, host=everywhere, collector=collector)


def deploy(config, sha, mode):
    specs = published(config, sha)
    S.clear_env()
    if S.COLLECTOR not in S.FLEET["hosts"]:
        raise ValueError("the collector is not a host")
    # Sandboxes first, the collector last.
    identities = {name: S.registry(name) for name in (*S.HOSTS[1:], S.COLLECTOR)}
    if len(set(identities.values())) != len(identities):
        raise ValueError("duplicate host identity")
    S.identity(S.COLLECTOR, identities[S.COLLECTOR])
    now = time.time()
    first = S.slot(now)
    if mode == "live":
        # A dry report from every host at this exact revision must predate cutover.
        fleet = S.FLEET
        cfg = S.settings((S.ROOT / "current").resolve())
        if S.FLEET != fleet:
            raise ValueError("the dry run used another fleet")
        health = S.read(S.ARTIFACTS / "health.json")
        if not (cfg["sha"] == sha and cfg["mode"] == "dry-run" and health
                and health["sha"] == sha and health["mode"] == "dry-run"
                and 0 <= now - health["at"] <= 900
                and all(health["hosts"][label]["status"] == "complete"
                        and not health["hosts"][label]["paused"]
                        and not health["hosts"][label]["running"]
                        and -300 <= now - health["hosts"][label]["at"] <= 600
                        for label in identities)):
            raise ValueError("require healthy dry run")
        run = S.series(cfg) / S.stamp(first)
        if not S.read(run / "summary.json")["complete"]:
            raise ValueError("incomplete dry run")
        S.verify_reports(run, cfg)
        for label, identity in identities.items():
            if S.read(run / f"receipt-{label}.json")["identity"] != identity:
                raise ValueError("dry-run host changed")
        # Persistent fence even if rollout stops after the first host.
        S.write(S.ROOT / "managed", dict(sha=sha, at=now))
        first += S.PERIOD
    for label, identity in identities.items():
        print(f"Installing {mode} on {label} from {sha}", flush=True)
        view = base64.b64encode(json.dumps(S.host_view(label)).encode()).decode()
        args = [HERE / "stage.sh", label, identity, sha, mode, str(first), view]
        if label == S.COLLECTOR:
            result = output("bash", *args, *specs["collector"])
        else:
            hook = S.FLEET["transport"]
            result = output(*S.expand(hook["command"]), label, *args, *specs["host"],
                            env=S.hook_env(hook.get("env"), hook.get("stageEnv")))
        if result.strip() != f"installed {label} {sha} {mode}".encode():
            raise ValueError("stage receipt missing")


if __name__ == "__main__":
    if len(sys.argv) < 4 or sys.argv[3:] not in (["dry-run"], ["live", "--legacy-drained"]):
        sys.exit("deploy.py FLEET_JSON FULL_SHA dry-run | FLEET_JSON FULL_SHA live --legacy-drained")
    try:
        # Serialize the whole rollout. Per-host locks alone would let two
        # callers leave different hosts on different revisions.
        os.umask(0o077)
        S.ROOT.mkdir(parents=True, exist_ok=True)
        with (S.ROOT / "fleet.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            deploy(Path(sys.argv[1]).resolve(), *sys.argv[2:4])
    except Exception as error:
        sys.exit(f"Rollout stopped ({type(error).__name__}). Check per-host state before retrying.")
