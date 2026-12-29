#!/usr/bin/python3 -I
"""One local writer per host. The collector independently pulls completed reports in order.

Everything about a particular fleet comes from the fleet.json staged beside this
file. See README.md for its fields and the contract of each private command.
"""
import base64
import concurrent.futures
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import zlib
from datetime import datetime

HERE = Path(__file__).resolve().parent
HOME = Path.home()
ROOT = HOME / ".local/state/nightly-cleanup"
# Set by configure() from fleet.json.
FLEET = {}
COLLECTOR = None
HOSTS = ()
ARTIFACTS = WATCH = None
STATE_KEY = "resourceState"
LABEL = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
IDENTITY = re.compile(r"[a-f0-9-]{36}")
SERVICES = ("nightly-tick", "nightly-collect")
KEYS = {"version", "source", "deployment", "collector", "hosts", "profiles", "registry", "transport",
        "runner", "resources", "jobs", "global", "render", "cleanup", "unsetEnv", "artifacts", "watch"}
PERIOD = 3600
JOB = re.compile(r"[0-9]{10}(?:-pressure(?:80)?)?")
GRACE = 2 * 3600
CHUNK = 4096
MAX_BYTES = 32 * 1024 * 1024


def require(condition, error):
    if not condition:
        raise ValueError(error)


def slot(now):
    return int(now // PERIOD) * PERIOD


def stamp(start):
    return time.strftime("%Y-%m-%dT%HZ", time.gmtime(start))


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if not isinstance(data, bytes):
        data = json.dumps(data, allow_nan=False).encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read(path, default=None):
    return json.loads(path.read_bytes()) if path.exists() else default


def usage(stats):
    def percent(total, free, available):
        used = total - free
        # Same reserved-block treatment as df. Round up like df.
        capacity = used + available
        if total <= 0 or capacity <= 0 or not 0 <= available <= free <= total:
            return None
        return (100 * used + capacity - 1) // capacity

    disk = percent(stats.f_blocks, stats.f_bfree, stats.f_bavail)
    inodes = percent(stats.f_files, stats.f_ffree, stats.f_favail)
    high = max(disk or 0, inodes or 0)
    warning = high >= 80 or None in (disk, inodes)
    return dict(diskPercent=disk, inodePercent=inodes, reclaim=high >= 70,
                placement="warning" if warning else "offload" if high >= 75 else "local",
                alert=warning)


def configure(data):
    """Validate a fleet description. Any doubt stops before work starts."""
    global FLEET, COLLECTOR, HOSTS, ARTIFACTS, WATCH, STATE_KEY
    require(data.get("version") == 1, "unsupported fleet version")
    require(set(data) <= KEYS, "unknown fleet setting")
    hosts, collector = data["hosts"], data["collector"]
    require(all(LABEL.fullmatch(label) for label in (*hosts, collector)), "invalid host label")
    for host in hosts.values():
        require(host["profile"] in data["profiles"], "unknown host profile")
        require("identity" not in host or IDENTITY.fullmatch(host["identity"]), "invalid identity")
    known = [host["identity"] for host in hosts.values() if "identity" in host]
    require(len(set(known)) == len(known), "duplicate identity")
    for profile in data["profiles"].values():
        # The environment id alone survives a copied disk. Bind something else too.
        require(profile.get("home") or profile.get("nameFile"), "profile needs home or nameFile")
        require(profile["service"]["kind"] in ("directory", "command"), "unknown service kind")

    def under_home(value):
        path = Path(value)
        require(value and not path.is_absolute() and ".." not in path.parts, "path must stay in home")
        return HOME / path

    for hook in (data.get(key) for key in ("registry", "transport", "global", "render", "runner")):
        require(hook is None or (isinstance(hook["command"], list) and hook["command"]
                and all(isinstance(arg, str) for arg in hook["command"])), "invalid command")
    if data.get("global"):
        name = data["global"].get("file", "global.json")
        require(re.fullmatch(r"[a-z][a-z0-9-]*\.json", name)
                and not re.match(r"(machine-|receipt-|summary\.|missed\.)", name), "reserved report name")
    artifacts = under_home(data.get("artifacts", ".local/state/nightly-cleanup/reports"))
    watch = under_home(data.get("watch", {}).get("root", ".local/state/fleet-watch"))
    key = (data.get("resources") or {}).get("reportKey", "resourceState")
    require(re.fullmatch("[A-Za-z]+State", key), "invalid resource report key")
    FLEET, COLLECTOR, ARTIFACTS, WATCH, STATE_KEY = data, collector, artifacts, watch, key
    HOSTS = (collector, *(label for label in hosts if label != collector))
    return data


def host_view(label):
    """What one host may know. Only the collector gets the registry and fleet commands."""
    if label == COLLECTOR:
        return FLEET
    host = FLEET["hosts"][label]
    view = {key: FLEET[key] for key in ("version", "collector", "runner", "resources", "jobs",
                                        "cleanup", "unsetEnv") if key in FLEET}
    return dict(view, hosts={label: host}, profiles={host["profile"]: FLEET["profiles"][host["profile"]]})


def locate(name):
    return HERE / name


def expand(argv):
    def fill(arg):
        arg = re.sub(r"\{release\}/([\w.-]+)", lambda m: str(locate(m[1])), arg)
        return (arg.replace("{current}", str(ROOT / "current")).replace("{deployment}", str(HERE / "deployment"))
                .replace("{home}", str(HOME)))
    return [fill(arg) for arg in argv]


def hook_env(*maps):
    # Fixed settings only. Private commands read their own credentials.
    env = dict(os.environ)
    for values in maps:
        env.update({key: expand([value])[0] for key, value in (values or {}).items()})
    return env


def clear_env():
    for key in ("CLEANUP_HOME", "CLEANUP_SETTINGS", "NODE_OPTIONS", *FLEET.get("unsetEnv", [])):
        os.environ.pop(key, None)


def registry(label):
    require(label in HOSTS, "unknown host")
    known = FLEET["hosts"][label].get("identity")
    if known:
        return known
    hook = FLEET["registry"]
    result = subprocess.run([*expand(hook["command"]), label], capture_output=True, timeout=20,
                            check=True, env=hook_env(hook.get("env")))
    identity = result.stdout.decode().strip()
    require(IDENTITY.fullmatch(identity), "host registration mismatch")
    return identity


def identity(label, expected):
    require(label in HOSTS and label in FLEET["hosts"]
            and (HOME / ".t3/userdata/environment-id").read_text().strip() == expected, "wrong environment")
    known = FLEET["hosts"][label].get("identity")
    require(known in (None, expected), "wrong environment")
    profile = FLEET["profiles"][FLEET["hosts"][label]["profile"]]
    require("home" not in profile or HOME == Path(profile["home"]), "wrong home")
    require("nameFile" not in profile or (HOME / profile["nameFile"]).read_text().strip() == label,
            "wrong host")


def service(action, label, names):
    """Check or install loops with the host's own service manager. Never restart T3."""
    spec = FLEET["profiles"][FLEET["hosts"][label]["profile"]]["service"]
    if spec["kind"] == "command":
        for name in names:
            subprocess.run([*expand(spec["command"]), action, name, str(script(name))],
                           check=True, timeout=60, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        return
    enabled = HOME / spec["path"]
    require(enabled.is_dir(), "missing service directory")
    for path in spec.get("requires", []):
        require(os.access(HOME / path, os.X_OK), "missing service manager")
    for path in spec.get("conflicts", []):
        require(not os.path.lexists(HOME / path), "conflicting cleanup service")
    for name in names:
        link, target = enabled / (name + ".sh"), str(script(name))
        require(not os.path.lexists(link) or (link.is_symlink() and os.readlink(link) == target),
                "service name already used")
        if action == "install" and not link.is_symlink():
            link.symlink_to(target)


def script(name):
    if name == "fleet-watch":
        return WATCH / "watch.sh"
    return ROOT / (name.removeprefix("nightly-") + ".sh")


def staged(action):
    """Used by stage.sh on a release which is not active yet, then once it is."""
    configure(read(HERE / "fleet.json"))
    cfg = read(HERE / "config.json")
    identity(cfg["label"], cfg["identity"])
    names = SERVICES if cfg["label"] == COLLECTOR else SERVICES[:1]
    if action == "preflight":
        used = [FLEET.get("runner"), FLEET.get("resources"),
                *([FLEET.get(k) for k in ("registry", "transport", "global", "render")])]
        files = [arg for hook in used if hook for arg in hook["command"]]
        files += [FLEET["jobs"]["module"]] if FLEET.get("jobs") else []
        for name in re.findall(r"\{release\}/([\w.-]+)", " ".join(files)):
            require((HERE / name).is_file(), "configured file was not staged")
        service("check", cfg["label"], names)
    else:
        service("install", cfg["label"], names)


def settings(release=None):
    release = release or HERE
    configure(read(release / "fleet.json"))
    config = read(release / "config.json")
    identity(config["label"], config["identity"])
    require(config["mode"] in ("live", "dry-run") and re.fullmatch("[a-f0-9]{40}", config["sha"]),
            "invalid configuration")
    if config["label"] == COLLECTOR and config["mode"] == "live":
        require(read(ROOT / "managed", {}).get("sha") == config["sha"], "missing scheduler fence")
    require((ROOT / "current").resolve() == release, "inactive release")
    subprocess.run(["sha256sum", "--check", "--status", "manifest"], cwd=release, check=True)
    return config


def jobs(cfg):
    # A new dry run may test a second revision. All live revisions share one
    # claim namespace, so a rollout cannot run two live passes for one slot.
    return ROOT / "jobs" / ("live" if cfg["mode"] == "live" else "dry-" + cfg["sha"])


def series(cfg):
    return ARTIFACTS / cfg["sha"] / cfg["mode"]


def validate(report, label, job, cfg):
    start = int(job.split("-")[0])
    require(report["machineLabel"] == label and report["mode"] == cfg["mode"]
            and report["revision"] == cfg["sha"] and report["job"] == job
            and not report.get("error"), "wrong machine, slot, mode or revision")
    begin, end = [datetime.fromisoformat(report[k].replace("Z", "+00:00")).timestamp()
                  for k in ("started", "finished")]
    require(start <= begin < start + PERIOD and begin <= end <= time.time() + 300,
            "invalid report time")
    for key in ("kept", "removals", "caches", STATE_KEY):
        require(isinstance(report[key], list), "incomplete report")
    before = len(report["kept"]) + len(report["removals"])
    removed = sum(row["outcome"] == "removed" for row in report["removals"])
    require(report["worktreesBefore"] == before and report["worktreesAfter"] == before - removed,
            "worktree counts disagree")
    for key in ("diskPercent", "inodePercent", "placement", "reclaim", "alert"):
        require(key in report["pressure"], "missing pressure")


def heartbeat(cfg, job=None, *, tick_pressure=None):
    pressure = usage(os.statvfs(HOME))
    # Keep live telemetry fresh without losing threshold crossings during a pass.
    pulse = dict(**cfg, at=int(time.time()), job=job, pressure=pressure,
                 tickPressure=tick_pressure or pressure,
                 paused=(ROOT / "paused").exists())
    write(ROOT / "heartbeat.json", pulse)
    return pressure


def publish(directory, cfg, state):
    job = state["job"]
    require(state["exit"] == 0 and state["sha"] == cfg["sha"] and state["mode"] == cfg["mode"]
            and state["identity"] == cfg["identity"] and job == directory.name, "unexpected job")
    require((directory / "stdout").stat().st_size <= MAX_BYTES, "oversized output")
    report = read(directory / "stdout")
    report.update(revision=cfg["sha"], job=job, pressure=usage(os.statvfs(HOME)))
    validate(report, cfg["label"], job, cfg)
    raw = json.dumps(report, allow_nan=False, separators=(",", ":")).encode()
    data = zlib.compress(raw)
    require(len(raw) <= MAX_BYTES and len(data) <= MAX_BYTES, "oversized report")
    write(directory / "report.z", data)
    complete = dict(state, status="complete", size=len(data), sha256=hashlib.sha256(raw).hexdigest(),
                    finished=int(time.time()))
    write(directory / "status.json", complete)
    state.update(complete)
    try:
        (directory / "stdout").unlink(missing_ok=True)
    except OSError:
        pass  # The receipt is durable. A redundant local copy is harmless.


def runner(key, action):
    # The public pass unless the fleet names its own for this step.
    hook = FLEET.get(key)
    return expand(hook["command"]) if hook else ["node", str(HERE / "machine.mjs"), action]


def machine(cfg, job, lock, pressure):
    directory = jobs(cfg) / job
    directory.mkdir(parents=True)  # Exclusive claim survives a supervisor restart.
    state = dict(**cfg, job=job, started=int(time.time()), status="running")
    write(directory / "status.json", state)
    heartbeat(cfg, job, tick_pressure=pressure)
    command = [*runner("runner", "machine"), "--label", cfg["label"]]
    if cfg["mode"] == "live":
        command.append("--live")
    # Keep the lock in the runner if the supervisor dies. An interrupted live
    # pass may already have removed work. Never replay it to recover its output.
    try:
        with (directory / "stdout").open("xb") as out:
            child = subprocess.Popen(command, stdout=out, stderr=subprocess.DEVNULL,
                                     pass_fds=(lock.fileno(),), cwd=HOME)
            while True:
                try:
                    state["exit"] = child.wait(timeout=45)
                    break
                except subprocess.TimeoutExpired:
                    heartbeat(cfg, job, tick_pressure=pressure)
        require(state["exit"] == 0, "runner failed")
        # Checkpoint the child outcome before packaging the report. If the
        # parent dies now, the next tick only needs to finish publication.
        write(directory / "status.json", state)
        publish(directory, cfg, state)
    except Exception as exc:
        state.update(status="failed", error=type(exc).__name__)
        raise
    finally:
        if state["status"] != "complete":
            write(directory / "status.json", dict(state, finished=int(time.time())))
        heartbeat(cfg, tick_pressure=pressure)


def high_pressure(pressure):
    return max(pressure.get("diskPercent") or 0, pressure.get("inodePercent") or 0) >= 80


def tick(cfg, lock):
    previous = read(ROOT / "heartbeat.json", {})
    pressure = heartbeat(cfg)
    start = slot(time.time())
    if start < cfg["first"] or (ROOT / "paused").exists():
        return
    # Claims and collector cursors advance in this order, even after a restart.
    last = previous.get("tickPressure", previous.get("pressure", {}))
    high = high_pressure(pressure)
    rising = pressure["reclaim"] and not last.get("reclaim")
    # The scheduled pass already handles sustained pressure.
    escalated = high and (previous.get("paused") or not high_pressure(last))
    urgent = str(start) + "-pressure80"
    early = rising and not high and not (jobs(cfg) / urgent).exists()
    for job, due in ((str(start), True), (str(start) + "-pressure", early), (urgent, escalated)):
        status_file = jobs(cfg) / job / "status.json"
        if not status_file.parent.exists():
            if due:
                machine(cfg, job, lock, pressure)
                return
            continue
        status = read(status_file, {})
        if status.get("status") in (None, "running"):
            if status.get("exit") == 0:
                publish(status_file.parent, cfg, status)
                return
            # Only the owner of tick.lock can reach here. The original writer
            # has exited, including any child which inherited the lock.
            write(status_file, dict(status, status="interrupted", finished=int(time.time())))
            return
        if status["status"] != "complete":
            return


def serve(cfg, cursor, offset=None):
    # Only read host-chosen files. Never accept paths or commands from the collector.
    require(JOB.fullmatch(cursor), "invalid job")
    local = jobs(cfg)
    if offset is not None:
        require(offset.isdecimal(), "invalid offset")
        with (local / cursor / "report.z").open("rb") as data:
            data.seek(int(offset))
            return base64.b64encode(data.read(CHUNK)).decode()
    pulse = read(ROOT / "heartbeat.json")
    ready = []
    for path in sorted(local.glob("*/status.json")):
        if path.parent.name > cursor:
            record = read(path)
            if record["status"] == "complete":
                ready.append(record)
                if len(ready) == 4:
                    break
    scheduled = str(slot(time.time()))
    # Live job claims are shared across revisions. During a staged cutover the
    # previous release's receipts cannot describe this revision's first slot.
    if int(scheduled) < cfg["first"]:
        return {"pulse": pulse, "ready": [], "current": "scheduled",
                "exit": None, "started": None, "pressureJob": None}
    current = read(local / scheduled / "status.json", {})
    extra = read(local / (scheduled + "-pressure80") / "status.json", {})
    if not extra:
        extra = read(local / (scheduled + "-pressure") / "status.json", {})
    return {"pulse": pulse, "ready": ready, "current": current.get("status", "missing"),
            "exit": current.get("exit"), "started": current.get("started"),
            "pressureJob": extra.get("status")}


def remote(label, env_id, *args):
    hook = FLEET["transport"]
    result = subprocess.run([*expand(hook["command"]), label, HERE / "read.sh", label, env_id, *args],
                            capture_output=True, timeout=75, env=hook_env(hook.get("env")),
                            check=True)
    return json.loads(result.stdout)


def download(request, receipt, label, cfg):
    job, size = receipt["job"], receipt["size"]
    require(JOB.fullmatch(job) and 0 < size <= MAX_BYTES,
            "bad receipt")
    data = bytearray()
    for offset in range(0, size, CHUNK):
        chunk = base64.b64decode(request(job, str(offset)), validate=True)
        require(len(chunk) == min(CHUNK, size - offset), "incomplete chunk")
        data.extend(chunk)
    decoder = zlib.decompressobj()
    raw = decoder.decompress(data, MAX_BYTES + 1)
    require(decoder.eof and not decoder.unused_data and len(raw) <= MAX_BYTES
            and hashlib.sha256(raw).hexdigest() == receipt["sha256"], "bad digest or stream")
    validate(json.loads(raw), label, job, cfg)
    return raw


def pull(label, cfg):
    env_id = cfg["identity"] if label == COLLECTOR else registry(label)

    def request(*args):
        return serve(cfg, *args) if label == COLLECTOR else remote(label, env_id, *args)

    cursor_file = series(cfg) / f"cursor-{label}.json"
    cursor = max(read(cursor_file, ""), str(cfg["first"] - PERIOD) + "-pressure80")
    snapshot = request(cursor)
    pulse = snapshot["pulse"]
    require(isinstance(pulse["at"], int) and isinstance(pulse["pressure"], dict)
            and pulse["pressure"].get("placement") in ("local", "offload", "warning", "block"),
            "malformed heartbeat")
    require(pulse["label"] == label and pulse["identity"] == env_id
            and pulse["sha"] == cfg["sha"] and pulse["mode"] == cfg["mode"]
            and pulse["first"] == cfg["first"], "wrong host release")
    for item in snapshot["ready"]:
        job = item["job"]
        require(item["label"] == label and item["identity"] == env_id
                and item["sha"] == cfg["sha"] and item["mode"] == cfg["mode"]
                and cursor < job, "unexpected receipt")
        raw = download(request, item, label, cfg)
        start = int(job.split("-")[0])
        require(cfg["first"] <= start <= slot(time.time()) and start == slot(start), "wrong slot")
        directory = series(cfg) / stamp(start)
        if "-" in job:
            directory /= job.split("-", 1)[1]
        target = directory / f"machine-{label}.json"
        if target.exists():
            require(target.read_bytes() == raw, "conflicting report")
        else:
            write(target, raw)
        write(directory / f"receipt-{label}.json", item)
        write(cursor_file, job)
        cursor = job
    return dict(at=pulse["at"], pressure=pulse["pressure"], paused=pulse["paused"],
                status=snapshot["current"], pressureJob=snapshot["pressureJob"],
                exit=snapshot["exit"], started=snapshot["started"], running=pulse["job"])


def verify_reports(directory, cfg):
    require({p.name for p in directory.glob("machine-*.json")} ==
            {f"machine-{label}.json" for label in HOSTS}, "unexpected machine set")
    for label in HOSTS:
        raw = (directory / f"machine-{label}.json").read_bytes()
        receipt = read(directory / f"receipt-{label}.json")
        require(receipt["label"] == label and receipt["sha"] == cfg["sha"]
                and receipt["mode"] == cfg["mode"] and receipt["status"] == "complete"
                and receipt["job"].isdecimal() and stamp(int(receipt["job"])) == directory.name
                and receipt["sha256"] == hashlib.sha256(raw).hexdigest(), "bad report receipt")
        validate(json.loads(raw), label, receipt["job"], cfg)


def summarize(directory, cfg, complete):
    # The fleet-wide pass is inventory only, even when machine passes remove
    # eligible local work and its paired resources. It is never given --live.
    expect = ["--reports", directory, "--expect", ",".join(HOSTS)]
    def run(command, env=None):
        result = subprocess.run([*command, *expect], capture_output=True, timeout=1200, check=True,
                                env=hook_env(env))
        return json.loads(result.stdout)

    if complete:
        verify_reports(directory, cfg)
    hook = FLEET.get("global")
    target = directory / (hook or {}).get("file", "global.json")
    if hook and complete and not target.exists():
        inventory = run(expand(hook["command"]), hook.get("env"))
        require(inventory["mode"] == "dry-run" and inventory["allMachinesReported"],
                "unexpected inventory")
        write(target, dict(inventory, revision=cfg["sha"]))
    summary = run(runner("render", "render"))
    report = directory / "report.md"
    lines = ["", f"Revision `{cfg['sha']}`. Fleet-wide inventory is read-only.", "",
             "| Host | Disk | Inodes | Placement |", "|---|---|---|---|"]
    for label in HOSTS:
        machine_report = read(directory / f"machine-{label}.json")
        if machine_report:
            p = machine_report["pressure"]
            lines.append(f"| {label} | {p['diskPercent']}% | {p['inodePercent']}% | {p['placement']} |")
    write(report, (report.read_text() + "\n".join(lines) + "\n").encode())
    write(directory / "summary.json", dict(summary, revision=cfg["sha"], complete=complete))


def watchdog_health(now):
    if not (WATCH / "current").is_symlink():
        return []
    try:
        state = read(ARTIFACTS / "watch.json", {})
        if not -300 <= now - state.get("at", 0) <= 900:
            return ["fleet watcher missing or stale"]
        if any(i.get("deliveryFailed") and now - i["failedSince"] >= 1800
               for i in state["incidents"].values()):
            return ["alert delivery failed for 30 minutes"]
    except Exception:
        return ["fleet watcher status unreadable"]
    return []


def collect(cfg):
    require(cfg["label"] == COLLECTOR, "only the collector collects")
    hosts = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(HOSTS)) as pool:
        futures = {label: pool.submit(pull, label, cfg) for label in HOSTS}
        for label, future in futures.items():
            try:
                hosts[label] = future.result()
            except Exception as exc:
                hosts[label] = {"status": "collection-failed", "error": type(exc).__name__}
    now = int(time.time())
    alerts = watchdog_health(now)
    warnings = []
    for label, host in hosts.items():
        if host.get("paused"):
            alerts.append(f"{label}: paused")
        if (host.get("pressureJob") in ("failed", "interrupted")
                or (host.get("pressureJob") == "running" and not host.get("running"))):
            alerts.append(f"{label}: pressure job failed or interrupted")
        if host["status"] in ("collection-failed", "failed", "interrupted"):
            alerts.append(f"{label}: {host['status']}")
        elif not -300 <= now - host.get("at", 0) <= 600:
            alerts.append(f"{label}: stale heartbeat")
        if host.get("pressure", {}).get("alert"):
            warnings.append(f"{label}: check disk and inode usage")
    pending = []
    for start in range(cfg["first"], slot(now) + 1, PERIOD):
        directory = series(cfg) / stamp(start)
        missing = [label for label in HOSTS
                   if not (directory / f"receipt-{label}.json").is_file()
                   or not (directory / f"machine-{label}.json").is_file()]
        if missing and now - start >= GRACE:
            alerts.append(f"{stamp(start)} missing: {','.join(missing)}")
            if not (directory / "missed.json").exists():
                write(directory / "missed.json", dict(at=now, missing=missing))
        summary = read(directory / "summary.json")
        if not missing and not (summary and summary["complete"]):
            pending.append((directory, True))
        elif missing and now - start >= GRACE and not summary:
            pending.append((directory, False))
    health = dict(**cfg, at=now, hosts=hosts, alerts=alerts, warnings=warnings,
                  latest=str(series(cfg) / stamp(slot(now))))
    write(ARTIFACTS / "health.json", health)
    if alerts:
        print(json.dumps(alerts), flush=True)
    for directory, complete in reversed(pending):
        try:
            summarize(directory, cfg, complete)
        except Exception as exc:
            alerts.append(f"{directory.name} summary failed: {type(exc).__name__}")
            write(ARTIFACTS / "health.json", health)
            print(alerts[-1], flush=True)


def main(action, *args):
    os.umask(0o077)
    if action == "placement":
        pressure = usage(os.statvfs(HOME))
        print(json.dumps(pressure))
        return 0
    if action in ("preflight", "install"):
        staged(action)
        return 0
    cfg = settings()
    if action == "read":
        label, env_id, *request = args
        require((label, env_id) == (cfg["label"], cfg["identity"]), "wrong host")
        print(json.dumps(serve(cfg, *request)))
        return 0
    if action == "check":
        health = read(ARTIFACTS / "health.json")
        print(json.dumps(health))
        return int(not health or health["sha"] != cfg["sha"] or health["mode"] != cfg["mode"]
                   or health["first"] != cfg["first"]
                   or not -300 <= time.time() - health["at"] <= 900 or bool(health["alerts"]))
    require(action in ("tick", "collect"), "unknown action")
    clear_env()
    with (ROOT / f"{action}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require((ROOT / "current").resolve() == HERE, "inactive release")
        if action == "tick":
            tick(cfg, lock)
        else:
            collect(cfg)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except Exception as error:
        # Do not log subprocess output, provider diagnostics or report contents.
        sys.exit(f"nightly cleanup failed: {type(error).__name__}")
