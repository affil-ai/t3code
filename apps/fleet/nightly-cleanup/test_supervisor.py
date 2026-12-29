"""Offline. All job outputs, service and provider calls are fixtures."""
from contextlib import redirect_stdout
import copy
import io
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parent
sys.path.insert(0, str(SOURCE))
import deploy  # noqa: E402
import supervisor as s  # noqa: E402

SHA = "a" * 40
ID = "12345678-1234-1234-1234-123456789abc"
MAIN = "main-host"
LABEL = "team-a"
PROFILES = {
    "main": {"nameFile": ".host-name", "service": {
        "kind": "directory", "path": "services/enabled", "requires": ["services/keeper.sh"],
        "conflicts": ["services/enabled/old-cleanup.sh"]}},
    "sprite": {"nameFile": ".host-name", "service": {
        "kind": "command", "command": ["bash", "{release}/sprite-service.sh", "nightly-cleanup", "old-cleanup"]}},
}
FLEET = {
    "version": 1, "collector": MAIN, "profiles": PROFILES, "artifacts": "out",
    "hosts": {MAIN: {"profile": "main"}, LABEL: {"profile": "sprite"}, "team-b": {"profile": "sprite"}},
    "registry": {"command": ["false"]}, "transport": {"command": ["false"]},
    "runner": {"command": ["node", "{release}/fake.mjs", "machine"]},
    "render": {"command": ["node", "{release}/fake.mjs", "render"]},
    "global": {"command": ["node", "{release}/fake.mjs", "inventory"], "file": "inventory.json"},
    "resources": {"command": ["false"], "owned": {"app": "dev/"}, "reportKey": "deploymentState"},
    "watch": {"root": "fleet-watch", "notify": {"channel": "x", "deliver": ["false"], "check": ["false"]}},
}


def fs(disk, inodes):
    return SimpleNamespace(f_blocks=100, f_bavail=100-disk, f_bfree=100-disk,
                           f_files=100, f_favail=100-inodes, f_ffree=100-inodes)


class Fleet(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = home = Path(tmp.name)
        self.root = home / ".local/state/nightly-cleanup"
        self.root.mkdir(parents=True)
        self.patch(s, "HOME", home)
        self.patch(s, "ROOT", self.root)
        # configure() sets module globals. Restore them for the other tests.
        for name in ("FLEET", "COLLECTOR", "HOSTS", "ARTIFACTS", "WATCH", "STATE_KEY", "locate"):
            self.patch(s, name, getattr(s, name))
        s.configure(copy.deepcopy(FLEET))
        self.patch(s, "HERE", home)
        self.patch(s.os, "statvfs", lambda _: fs(50, 50))
        self.start = s.slot(s.time.time())
        self.job = str(self.start)
        self.cfg = dict(sha=SHA, identity=ID, label=LABEL, mode="dry-run", first=self.start)
        self.lock = (self.root / "tick.lock").open("a")
        self.addCleanup(self.lock.close)
        self.patch(s, "registry", lambda _: ID)
        # Fake node runner, no loading of cleanup helpers or production data.
        (home / "fake.mjs").write_text("""
import fs from 'node:fs';
const [action, ...args] = process.argv.slice(2)
fs.appendFileSync('invocations', JSON.stringify([action,...args])+'\\n')
if (action === 'machine') {
  const now = new Date().toISOString()
  console.log(JSON.stringify({
    started:now, finished:now, machineLabel:args[1], mode:args.includes('--live')?'live':'dry-run',
    worktreesBefore:0, worktreesAfter:0, kept:[], removals:[], caches:[], deploymentState:[],
    payload:fs.readFileSync('payload','utf8')
  }))
} else if (action === 'inventory') {
  console.log(JSON.stringify({mode:args.includes('--live')?'live':'dry-run', allMachinesReported:true}))
} else {
  fs.writeFileSync(args[1]+'/report.md','rendered')
  console.log(JSON.stringify({needs:[]}))
}
""")
        (home / "payload").write_text(secrets.token_hex(24000))
        cwd = os.getcwd()
        os.chdir(home)
        self.addCleanup(os.chdir, cwd)

    def patch(self, target, attr, value):
        change = patch.object(target, attr, value)
        change.start()
        self.addCleanup(change.stop)

    def run_job(self):
        s.tick(self.cfg, self.lock)
        return s.serve(self.cfg, str(self.start-s.PERIOD))["ready"][0]

    def test_collector_exposes_stalled_watch_and_delivery(self):
        now = int(s.time.time())
        self.assertFalse(s.watchdog_health(now))
        link = self.home / "fleet-watch/current"
        link.parent.mkdir(parents=True)
        link.symlink_to(self.root)
        self.assertTrue(s.watchdog_health(now))
        target = s.ARTIFACTS / "watch.json"
        s.write(target, dict(at=now, incidents={}))
        self.assertFalse(s.watchdog_health(now))
        self.assertTrue(s.watchdog_health(now+901))
        s.write(target, dict(at=now, incidents={"quota":dict(deliveryFailed=True,failedSince=now-1801)}))
        self.assertIn("delivery failed", s.watchdog_health(now)[0])

    def test_advisory_placement(self):
        for peak, reclaim, placement in [(69, False, "local"), (70, True, "local"),
                (75, True, "offload"), (79, True, "offload"), (80, True, "warning"), (94, True, "warning")]:
            for stats in (fs(20, peak), fs(peak, 20)):
                p = s.usage(stats)
                self.assertEqual((p["placement"], p["reclaim"], p["alert"]), (placement, reclaim, peak >= 80))
                with patch.object(s.os, "statvfs", return_value=stats), redirect_stdout(io.StringIO()):
                    self.assertEqual(s.main("placement"), 0)
        stats = fs(72, 0)
        stats.f_bavail -= 10
        self.assertEqual(s.usage(stats)["diskPercent"], 80)
        stats.f_files = 0
        self.assertIsNone(s.usage(stats)["inodePercent"])

    def test_scheduled_revision_does_not_inherit_previous_success(self):
        self.cfg.update(mode="live")
        self.run_job()
        next_cfg = dict(self.cfg, sha="d"*40, first=self.start+s.PERIOD)
        s.tick(next_cfg, self.lock)
        snapshot = s.serve(next_cfg, str(self.start-s.PERIOD))
        self.assertEqual(snapshot["current"], "scheduled")
        self.assertEqual(snapshot["ready"], [])
        self.assertIsNone(snapshot["started"])

    def test_hourly_claims_across_midnight_under_sustained_pressure(self):
        midnight = 1798588800  # 2026-12-30 00:00 UTC
        self.cfg.update(mode="live", first=midnight - 3600)
        claims = []

        def claim(cfg, job, lock, pressure):
            claims.append(job)
            s.write(s.jobs(cfg) / job / "status.json", {"status": "complete"})

        with patch.object(s, "machine", claim), patch.object(s.os, "statvfs", return_value=fs(94, 20)):
            for offset in (-3600, -1, 0, 60, 3599, 3600):
                with patch.object(s.time, "time", return_value=midnight + offset):
                    s.tick(self.cfg, self.lock)
        self.assertEqual(claims, [str(midnight + offset) for offset in (-3600, 0, 3600)])

    def test_crossing_during_cleanup_gets_one_extra_pass(self):
        initial = fs(79, 20)
        high = fs(81, 20)
        with patch.object(s.os, "statvfs", side_effect=lambda _: initial):
            def fill_disk(*args, **kwargs):
                nonlocal initial
                initial = high
                return spawn(*args, **kwargs)

            spawn = s.subprocess.Popen
            with patch.object(s.subprocess, "Popen", fill_disk):
                self.run_job()
            s.tick(self.cfg, self.lock)
            s.tick(self.cfg, self.lock)
        self.assertEqual(len(Path("invocations").read_text().splitlines()), 2)
        self.assertTrue((s.jobs(self.cfg) / (self.job + "-pressure80") / "report.z").exists())

    def test_tick_pressure_and_replay(self):
        self.run_job()
        s.tick(self.cfg, self.lock)
        with patch.object(s.os, "statvfs", return_value=fs(70, 10)):
            s.tick(self.cfg, self.lock)
            s.tick(self.cfg, self.lock)
        commands = Path("invocations").read_text().splitlines()
        self.assertEqual(len(commands), 2)
        self.assertNotIn("--live", str(commands))
        self.assertTrue((s.jobs(self.cfg) / (self.job + "-pressure") / "report.z").exists())

        with patch.object(s.os, "statvfs", return_value=fs(79, 80)):
            s.tick(self.cfg, self.lock)
            s.tick(self.cfg, self.lock)
        with patch.object(s, "remote", lambda label, env, *args: s.serve(self.cfg, *args)):
            s.pull(LABEL, self.cfg)
            s.pull(LABEL, self.cfg)
        run = s.series(self.cfg) / s.stamp(self.start)
        for suffix in ("pressure", "pressure80"):
            receipt = s.read(run / suffix / f"receipt-{LABEL}.json")
            self.assertEqual(receipt["job"], self.job + "-" + suffix)
        self.assertEqual(len(Path("invocations").read_text().splitlines()), 3)

    def test_sustained_pressure_respects_pause_and_never_rewinds_cursor(self):
        self.cfg["mode"] = "live"
        with patch.object(s.os, "statvfs", return_value=fs(94, 20)):
            self.run_job()
            (self.root / "paused").touch()
            s.tick(self.cfg, self.lock)
            self.assertEqual(len(Path("invocations").read_text().splitlines()), 1)
            (self.root / "paused").unlink()
            s.tick(self.cfg, self.lock)
            s.tick(self.cfg, self.lock)
        s.tick(self.cfg, self.lock)
        with patch.object(s.os, "statvfs", return_value=fs(72, 20)):
            s.tick(self.cfg, self.lock)
        ready = s.serve(self.cfg, str(self.start-s.PERIOD))["ready"]
        self.assertEqual([item["job"] for item in ready], [self.job, self.job + "-pressure80"])
        self.assertEqual(len(Path("invocations").read_text().splitlines()), 2)

    def test_failed_early_cleanup_prevents_a_second_live_attempt(self):
        self.cfg["mode"] = "live"
        self.run_job()
        Path("fake.mjs").write_text("process.exit(17)")
        with patch.object(s.os, "statvfs", return_value=fs(70, 25)), self.assertRaises(ValueError):
            s.tick(self.cfg, self.lock)
        with patch.object(s.os, "statvfs", return_value=fs(81, 25)):
            s.tick(self.cfg, self.lock)
        self.assertEqual(s.serve(self.cfg, self.job)["pressureJob"], "failed")
        self.assertFalse((s.jobs(self.cfg) / (self.job + "-pressure80")).exists())

    def test_disk_warning_does_not_fail_health_check(self):
        cfg = dict(self.cfg, label=s.COLLECTOR, first=self.start+s.PERIOD)
        host = dict(at=int(s.time.time()), pressure=s.usage(fs(94, 35)), status="scheduled")
        with patch.object(s, "pull", return_value=host):
            s.collect(cfg)
        health = s.read(s.ARTIFACTS / "health.json")
        self.assertEqual(health["alerts"], [])
        self.assertEqual(len(health["warnings"]), len(s.HOSTS))

    def test_failed_live_job_never_replayed(self):
        self.cfg["mode"] = "live"
        Path("fake.mjs").write_text("process.exit(17)")
        with self.assertRaises(ValueError):
            s.tick(self.cfg, self.lock)
        Path("fake.mjs").write_text("process.exit(42)")
        s.tick(self.cfg, self.lock)
        state = s.read(s.jobs(self.cfg) / self.job / "status.json")
        self.assertEqual((state["status"], state["exit"]), ("failed", 17))
        self.assertEqual(s.serve(self.cfg, str(self.start-s.PERIOD))["ready"], [])

    def test_durable_transport_retry_and_identity(self):
        item = self.run_job()
        self.assertGreater(item["size"], s.CHUNK)
        def request(*args):
            return s.serve(self.cfg, *args)
        def truncated(_label, _env, *args):
            result = request(*args)
            return result[:-8] if len(args) == 2 else result
        with patch.object(s, "remote", truncated), self.assertRaises(ValueError):
            s.pull(LABEL, self.cfg)
        self.assertFalse(list(s.ARTIFACTS.rglob("*.json")))
        with patch.object(s, "remote", lambda label, env, *args: request(*args)):
            s.pull(LABEL, self.cfg)
            s.pull(LABEL, self.cfg)
            with self.assertRaises(ValueError):
                s.pull("team-b", self.cfg)
        saved = s.series(self.cfg) / s.stamp(self.start) / f"machine-{LABEL}.json"
        report = s.read(saved)
        self.assertEqual(report["payload"], Path("payload").read_text())
        self.assertEqual(len(Path("invocations").read_text().splitlines()), 1)
        for field, wrong in dict(mode="live", machineLabel=MAIN, revision="c"*40,
                                 job=str(self.start-s.PERIOD), worktreesBefore=10).items():
            with self.assertRaises(ValueError):
                s.validate({**report, field: wrong}, LABEL, self.job, self.cfg)
        with self.assertRaises(ValueError):
            s.download(request, dict(item, sha256="0"*64), LABEL, self.cfg)
        with self.assertRaises(ValueError):
            s.serve(self.cfg, "../../etc", "0")

    def test_missed_slots_and_no_global_mutations(self):
        cfg = dict(self.cfg, label=s.COLLECTOR, mode="live", first=self.start-2*s.PERIOD)
        def pull(label, config):
            if label == s.COLLECTOR:
                raise TimeoutError()
            return dict(at=int(s.time.time()), pressure=s.usage(fs(25, 25)), status="complete")
        with patch.object(s, "pull", pull), redirect_stdout(io.StringIO()):
            s.collect(cfg)
        alerts = s.read(s.ARTIFACTS / "health.json")["alerts"]
        self.assertTrue(any("main-host: collection-failed" in line for line in alerts))
        previous = s.series(cfg) / s.stamp(self.start - s.PERIOD)
        self.assertFalse((previous / "missed.json").exists())
        run = s.series(cfg) / s.stamp(cfg["first"])
        self.assertEqual(s.read(run / "missed.json")["missing"], list(s.HOSTS))
        self.assertFalse((run / "inventory.json").exists())
        with patch.object(s, "verify_reports"):
            s.summarize(run, cfg, True)
        self.assertNotIn("--live", Path("invocations").read_text())
        self.assertEqual(s.read(run / "inventory.json")["mode"], "dry-run")

    def test_collection_real_renderer_and_live_rollout(self):
        # The real renderer reads only this fixture. Never execute a real machine
        # pass or provider command against this computer.
        cfg = dict(self.cfg, label=s.COLLECTOR)
        snapshots = {}
        for label in s.HOSTS:
            other = dict(cfg, label=label)
            root = self.root if label == s.COLLECTOR else self.home / label
            with patch.object(s, "ROOT", root):
                s.tick(other, self.lock)
                snapshot = s.serve(other, str(self.start-s.PERIOD))
                pieces = {str(n): s.serve(other, self.job, str(n))
                          for n in range(0, snapshot["ready"][0]["size"], s.CHUNK)}
                snapshots[label] = snapshot, pieces

        def request(label, env_id, cursor, offset=None):
            snapshot, pieces = snapshots[label]
            if offset is not None:
                return pieces[offset]
            return dict(snapshot, ready=[x for x in snapshot["ready"] if x["job"] > cursor])

        del s.FLEET["render"]
        self.patch(s, "locate", lambda name: self.home / name)
        for name in deploy.RUNTIME:
            Path(name).write_bytes((SOURCE / name).read_bytes())
        s.write(self.home / "fleet.json", s.FLEET)
        run = s.series(cfg) / s.stamp(self.start)
        s.write(run / "inventory.json", dict(mode="dry-run", lines=["12 of 300 deployments"], needs=[]))
        with patch.object(s, "remote", request), patch.dict(os.environ, HOME=str(self.home)):
            s.collect(cfg)
            s.collect(cfg)
        health = s.read(s.ARTIFACTS / "health.json")
        self.assertEqual(health["alerts"], [])
        self.assertEqual(set(health["hosts"]), set(s.HOSTS))
        self.assertTrue(s.read(run / "summary.json")["complete"])
        content = (run / "report.md").read_text()
        for label in s.HOSTS:
            self.assertIn(f"| {label} | 50% | 50% | local |", content)
        self.assertIn(SHA, content)
        self.assertIn("12 of 300 deployments", content)
        self.assertEqual(len(Path("invocations").read_text().splitlines()), len(s.HOSTS))
        s.verify_reports(run, cfg)
        calls = []
        def fake_install(*command, **kwargs):
            i = command.index(SOURCE / "stage.sh")
            host, _, revision, mode, first = command[i+1:i+6]
            calls.append((host, mode, int(first)))
            return f"installed {host} {revision} {mode}".encode()

        ids = {label: f"{n}2345678-1234-1234-1234-123456789abc" for n, label in enumerate(s.HOSTS)}
        for label, env_id in ids.items():
            receipt = run / f"receipt-{label}.json"
            s.write(receipt, dict(s.read(receipt), identity=env_id))
        with patch.multiple(s, identity=lambda *_: None, registry=ids.get, settings=lambda _: cfg), \
                patch.object(deploy, "published", return_value=dict(host=["f"], collector=["f"])), \
                patch.object(deploy, "output", fake_install), redirect_stdout(io.StringIO()):
            deploy.deploy(None, SHA, "live")
            self.assertEqual([host for host, *_ in calls], [LABEL, "team-b", MAIN], "the collector goes last")
            self.assertTrue(all(mode == "live" and first == self.start+s.PERIOD
                                for _, mode, first in calls))
            self.assertEqual(s.read(self.root / "managed")["sha"], SHA)
            (run / f"machine-{MAIN}.json").write_text("{}")
            with self.assertRaises(ValueError):
                deploy.deploy(None, SHA, "live")
            with patch.object(s, "registry", lambda _: ID), self.assertRaisesRegex(ValueError, "duplicate"):
                deploy.deploy(None, SHA, "live")
            self.assertEqual(len(calls), 3)

    def test_publish_recovery_does_not_rerun_node(self):
        item = self.run_job()
        directory = s.jobs(self.cfg) / self.job
        s.write(directory / "stdout", s.zlib.decompress((directory / "report.z").read_bytes()))
        s.write(directory / "status.json", dict(item, status="running"))
        s.tick(self.cfg, self.lock)
        self.assertEqual(s.read(directory / "status.json")["status"], "complete")
        self.assertEqual(len(Path("invocations").read_text().splitlines()), 1)

    def test_interruption_stale_monitor_and_pause(self):
        cfg = self.cfg
        status = s.jobs(cfg) / self.job / "status.json"
        s.write(status, {"status": "running"})
        s.tick(cfg, self.lock)
        self.assertEqual(s.read(status)["status"], "interrupted")
        (self.root / "paused").touch()
        s.tick(dict(cfg, sha="b"*40), self.lock)
        self.assertFalse(Path("invocations").exists())
        health = s.ARTIFACTS / "health.json"
        with patch.object(s, "settings", return_value=cfg), redirect_stdout(io.StringIO()):
            self.assertEqual(s.main("check"), 1)
            s.write(health, dict(cfg, at=s.time.time()-901, alerts=[]))
            self.assertEqual(s.main("check"), 1)
            s.write(health, dict(cfg, at=s.time.time(), alerts=[]))
            self.assertEqual(s.main("check"), 0)

    def test_fleet_mistakes_stop_and_hosts_learn_only_their_own_part(self):
        view = s.host_view(LABEL)
        self.assertEqual(set(view["hosts"]), {LABEL})
        self.assertEqual(set(view["profiles"]), {"sprite"})
        self.assertFalse({"registry", "transport", "global", "watch", "source", "deployment"} & set(view))
        s.configure(json.loads((SOURCE / "fleet.example.json").read_text()))
        for change in (dict(version=2), dict(cleanups={}), dict(artifacts="/srv"), dict(artifacts="a/../../b"),
                       dict(hosts={"Bad Name": {"profile": "main"}}), dict(hosts={MAIN: {"profile": "none"}}),
                       dict(profiles={**PROFILES, "main": {"service": PROFILES["main"]["service"]}}),
                       {"global": {"command": ["x"], "file": "summary.json"}},
                       {"global": {"command": "x"}}, dict(resources={"reportKey": "kept"}),
                       dict(hosts={MAIN: {"profile": "main", "identity": ID}, LABEL: {"profile": "sprite", "identity": ID}})):
            with self.assertRaises(ValueError, msg=change):
                s.configure({**copy.deepcopy(FLEET), **change})

    def test_sprite_registry_needs_one_exact_row_and_api(self):
        config = self.home / ".config/sprites"
        row = f"{LABEL}\tx\t{ID}\tp\t{LABEL}\n"
        s.write(config / "registry.tsv", row.encode())
        s.write(config / f"{LABEL}.api", str(config / "api-v2.json").encode())
        s.write(config / "api-v2.json", dict(beta="v2"))

        def lookup(label=LABEL, *labels):
            return subprocess.run(["python3", "-I", SOURCE / "sprite-registry.py", "api-v2.json", *labels, label],
                                  env=dict(os.environ, HOME=str(self.home)), capture_output=True, text=True)

        self.assertEqual(lookup().stdout.strip(), ID)
        self.assertNotEqual(lookup("team").returncode, 0)
        s.write(config / f"{LABEL}.api", b"/elsewhere/api-v2.json")
        self.assertNotEqual(lookup().returncode, 0)
        s.write(config / f"{LABEL}.api", str(config / "api-v2.json").encode())
        # A label other than the name counts only when the command pairs exactly these two.
        s.write(config / "registry.tsv", f"{LABEL}\tx\t{ID}\tp\tmaya\n".encode())
        self.assertNotEqual(lookup().returncode, 0)
        self.assertEqual(lookup(LABEL, "other=sam", f"{LABEL}=maya").stdout.strip(), ID)
        for wrong in ([f"{LABEL}=sam"], ["other=maya"], [f"{LABEL}=maya", "other=maya"], ["maya"], [f"{LABEL}="]):
            self.assertNotEqual(lookup(LABEL, *wrong).returncode, 0, wrong)
        s.write(config / "registry.tsv", (row * 2).encode())
        self.assertNotEqual(lookup().returncode, 0)


class Rollout(unittest.TestCase):
    """Real deploy.py, stage.sh, services and ticks on two fake hosts. Only gh, the transport,
    the registry and the cleanup pass are fixtures."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()
        self.ids = {MAIN: "1" + ID[1:], LABEL: "2" + ID[1:]}
        self.homes = {label: self.tmp / label for label in self.ids}
        for label, home in self.homes.items():
            s.write(home / ".t3/userdata/environment-id", self.ids[label].encode())
            s.write(home / ".host-name", label.encode())
            self.tool(home, "gh", """
[[ "$1" == api ]] || exit 1
if [[ "$2" == repos/*/commits/* ]]; then echo "${2##*/}"; exit; fi
[[ "$2" =~ ^repos/example/([a-z]+)/contents/(.+)\\?ref=(.+)$ ]] || exit 1
git -C "$REPOS/${BASH_REMATCH[1]}" show "${BASH_REMATCH[3]}:${BASH_REMATCH[2]}"
""")
            self.tool(home, "sprite-env", """
if [[ "$2" == list ]]; then cat "$HOME/services.json" 2>/dev/null || echo '[]'; exit; fi
printf '[{"name": "%s"}]' "$3" > "$HOME/services.json"; echo "$*" >> "$HOME/created"
""")
        main = self.homes[MAIN]
        (main / "services/enabled").mkdir(parents=True)
        s.write(main / "services/keeper.sh", b"")
        (main / "services/keeper.sh").chmod(0o700)
        self.public = self.repo("public", {
            **{f"pkg/cleanup/{name}": (SOURCE / name).read_bytes() for name in deploy.RUNTIME + deploy.INSTALLERS},
            "pkg/shared/transport.sh": b"""#!/bin/bash
label=$1 script=$2; shift 2
exec env HOME="$HOSTS/$label" bash -s -- "$@" < "$script"
"""})
        fleet = copy.deepcopy(FLEET)
        del fleet["hosts"]["team-b"], fleet["global"]
        fleet.update(
            source=dict(repository="example/public", revision=self.head("public"), path="pkg/cleanup",
                        collectorFiles=["pkg/shared/transport.sh"]),
            deployment=dict(repository="example/private", files=["fleet/fake.mjs"], collectorFiles=["fleet/ids.sh"]),
            registry=dict(command=["bash", "{release}/ids.sh"]),
            transport=dict(command=["bash", "{release}/transport.sh"]),
            cleanup=dict(outputMarkers=["saved-output"]))
        self.fleet = fleet
        self.fake = b"""
const now = new Date().toISOString(), args = process.argv.slice(3)
if (process.argv[2] === 'machine') console.log(JSON.stringify({
  started: now, finished: now, machineLabel: args[1], mode: args.includes('--live') ? 'live' : 'dry-run',
  worktreesBefore: 0, worktreesAfter: 0, kept: [], removals: [], caches: [], deploymentState: [] }))
else { require('fs').writeFileSync(args[1] + '/report.md', ''); console.log('{"needs":[]}') }
""".replace(b"require('fs')", b"process.getBuiltinModule('fs')")
        self.private = self.repo("private", self.deployment())

    def deployment(self):
        ids = "".join(f"{label}) echo {value} ;;\n" for label, value in self.ids.items())
        return {"fleet/fleet.json": json.dumps(self.fleet).encode(), "fleet/fake.mjs": self.fake,
                "fleet/ids.sh": f'case "$1" in\n{ids}*) exit 1 ;;\nesac\n'.encode()}

    def tool(self, home, name, text):
        path = home / ".local/bin" / name
        s.write(path, ("#!/bin/bash" + text).encode())
        path.chmod(0o700)

    def git(self, repo, *args):
        return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", *args],
                              cwd=repo, check=True, capture_output=True, text=True).stdout.strip()

    def head(self, name):
        return self.git(self.tmp / "repos" / name, "rev-parse", "HEAD")

    def repo(self, name, files):
        root = self.tmp / "repos" / name
        if not root.exists():
            root.mkdir(parents=True)
            self.git(root, "init", "-q", "-b", "main")
        for file, data in files.items():
            s.write(root / file, data)
        self.git(root, "add", "-A")
        self.git(root, "commit", "-qm", "files")
        return root

    def run_on(self, label, *command):
        home = self.homes[label]
        env = dict(HOME=str(home), REPOS=str(self.tmp / "repos"), HOSTS=str(self.tmp),
                   PATH=f"{home}/.local/bin:/usr/local/bin:/usr/bin:/bin")
        return subprocess.run(command, env=env, cwd=self.tmp, capture_output=True, text=True)

    def deploy(self, *mode):
        return self.run_on(MAIN, "python3", "-I", self.public / "pkg/cleanup/deploy.py",
                           self.private / "fleet/fleet.json", self.head("private"), *mode)

    def supervise(self, label, action):
        return self.run_on(label, "python3", "-I",
                           self.homes[label] / ".local/state/nightly-cleanup/current/supervisor.py", action)

    def ok(self, result):
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        return result

    def test_dry_run_to_live_across_hosts(self):
        self.ok(self.deploy("dry-run"))
        main, sprite = (self.homes[label] / ".local/state/nightly-cleanup" for label in (MAIN, LABEL))
        self.assertIn("services create nightly-cleanup --cmd " + str(sprite / "tick.sh"),
                      (self.homes[LABEL] / "created").read_text())
        for action in ("tick", "collect"):
            link = self.homes[MAIN] / f"services/enabled/nightly-{action}.sh"
            self.assertEqual(os.readlink(link), str(main / f"{action}.sh"))
        self.assertFalse((sprite / "collect.sh").exists())
        self.assertFalse((sprite / "current/transport.sh").exists())
        self.assertNotIn("registry", s.read(sprite / "current/fleet.json"))
        # Without evidence from every host there is no cutover.
        self.assertNotEqual(self.deploy("live", "--legacy-drained").returncode, 0)
        self.assertFalse((main / "managed").exists())
        for label in self.ids:
            self.ok(self.supervise(label, "tick"))
        self.ok(self.supervise(MAIN, "collect"))
        self.ok(self.supervise(MAIN, "check"))
        self.ok(self.deploy("live", "--legacy-drained"))
        for root in (main, sprite):
            config = s.read(root / "current/config.json")
            self.assertEqual((config["mode"], config["first"] - s.slot(s.time.time())), ("live", s.PERIOD))
            self.assertFalse((root / "jobs/live").exists(), "live work waits for the next slot")
        self.assertEqual(len((self.homes[LABEL] / "created").read_text().splitlines()), 1)
        # A changed file or host stops the next pass.
        (sprite / "current/cleanup.mjs").write_text("")
        self.assertNotEqual(self.supervise(LABEL, "tick").returncode, 0)

    def test_unpublished_bytes_and_bad_settings_never_activate(self):
        current = self.homes[LABEL] / ".local/state/nightly-cleanup/current"
        for file in (self.private / "fleet/fake.mjs", self.public / "pkg/cleanup/stage.sh",
                     self.public / "pkg/shared/transport.sh", self.private / "fleet/fleet.json"):
            original = file.read_bytes()
            file.write_bytes(original + b"\n")
            self.assertNotEqual(self.deploy("dry-run").returncode, 0, file.name)
            file.write_bytes(original)
        self.fleet["cleanup"] = {"outputMarker": ["typo"]}
        self.repo("private", self.deployment())
        self.assertNotEqual(self.deploy("dry-run").returncode, 0)
        self.assertFalse(current.exists())
        self.fleet["cleanup"] = {}
        self.fleet["jobs"] = {"module": "{release}/not-listed.mjs"}
        self.repo("private", self.deployment())
        self.assertNotEqual(self.deploy("dry-run").returncode, 0)
        self.assertFalse(current.exists())

    def test_conflicts_and_wrong_hosts_stop_before_activation(self):
        home = self.homes[LABEL]
        s.write(home / "services.json", b'[{"name": "old-cleanup"}]')
        self.assertNotEqual(self.deploy("dry-run").returncode, 0)
        (home / "services.json").unlink()
        s.write(home / ".host-name", b"copied-disk")
        self.assertNotEqual(self.deploy("dry-run").returncode, 0)
        self.assertFalse((home / ".local/state/nightly-cleanup/current").exists())
        s.write(home / ".host-name", LABEL.encode())
        (self.homes[MAIN] / "services/enabled/old-cleanup.sh").touch()
        self.assertNotEqual(self.deploy("dry-run").returncode, 0)
        self.assertFalse((self.homes[MAIN] / ".local/state/nightly-cleanup/current").exists())


if __name__ == "__main__":
    unittest.main()
