"""Lease rules, jobs and the gate wrapper, with a fake platform in this process. Offline."""

import fcntl
import json
import subprocess
import tempfile
import unittest
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent.parent
spec = spec_from_loader("leases", SourceFileLoader("leases", str(HERE / "release-sprite")))
m = module_from_spec(spec)
spec.loader.exec_module(m)
SUFFIX = "-x1.machines.example"


class Capacity(unittest.TestCase):
    def test_pressure(self):
        self.assertEqual(m.pressure(16, 10, 10, 11, "check")["recommended"], "local")
        self.assertEqual(m.pressure(16, 10, 10, 11, "gate")["pressure"], ["cpu", "memory", "disk"])
        self.assertEqual(m.pressure(16, 21, 50, 20, "release")["pressure"], ["cpu"])

    def test_disk_placement(self):
        def level(used, inodes=0, space=4):
            stats = SimpleNamespace(f_blocks=105, f_bfree=105 - used, f_bavail=100 - used, f_bsize=4096,
                                    f_frsize=2**30, f_files=100, f_ffree=100 - inodes, f_favail=100 - inodes)
            return m.headroom(stats, space)["diskPlacement"]

        for used, expected in ((69, "ok"), (70, "reclaim"), (75, "offload"), (80, "block")):
            self.assertEqual(level(used), expected)
        self.assertEqual(level(68, space=12), "offload")
        for inodes in (80, 100, 101):
            self.assertEqual(level(10, inodes), "block")

    def test_job_rechecks_capacity(self):
        script = (HERE / "release-job.sh").read_text()
        guard = script[script.index("admit() {"):].split("\n}", 1)[0] + "\n}\nadmit"
        self.assertEqual(script.count("\nadmit\n"), 3)
        for sample, allowed in (("40 60 40% 30%", True), ("70 30 70% 20%", False),
                                ("40 60 40% 75%", False), ("- - - -", False)):
            used, free, disk, inode = sample.split()
            if used != "-":
                sample = f"{int(used) * 2**30} {int(free) * 2**30} {disk} {inode}"
            result = subprocess.run(["bash", "-ec", 'df() { echo "$SAMPLE"; }\n' + guard],
                                    env={"PATH": "/usr/bin:/bin", "SAMPLE": sample, "HOME": "/tmp"})
            self.assertEqual(result.returncode, 0 if allowed else 75)


class Lease(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cfg = self.root / "sprites"
        self.leases = self.cfg / "leases"
        self.leases.mkdir(parents=True)
        (self.cfg / "api-v2.json").write_text("{}")
        (self.cfg / "template.checkpoint").write_text("saved")
        self.db, self.links = {}, {}
        self.a = self.leases / ("a" * 64 + ".json")
        self.b = self.leases / ("b" * 64 + ".json")
        self.busy, self.response, self.starts, self.revoked = False, "running", 0, True
        (self.root / "credential-absent").write_text("")
        settings = {"template": "template", "hostSuffix": ".machines.example", "hooksDir": str(self.root),
                    "guestHome": "/home/worker", "project": {"repo": "https://git.example.com/a"}}
        self.addCleanup(patch.stopall)
        for key, value in {
            "CFG": self.cfg, "LEASES": self.leases, "api": self.api, "invoke": self.invoke,
            "fleet": lambda: settings, "can": lambda verb: True,
            "linked": lambda host: self.links.get(host, ""), "idle": lambda *a: not self.busy,
        }.items():
            patch.object(m, key, value).start()
        patch.object(m.subprocess, "Popen", side_effect=AssertionError("Real subprocess")).start()

    def api(self, verb, *args, **options):
        if verb == "get":
            return json.dumps(self.db.get(args[0]))
        if verb == "fork":
            name = args[-1]
            self.db[name] = {"name": name, "id": "id-" + name, "forked": True, "label": name,
                             "url": "https://" + name + SUFFIX, "publicDev": False}
        elif verb == "script":
            if args[2] != "start":
                return self.response
            self.starts += 1
        else:
            raise AssertionError(verb)
        return ""

    def invoke(self, cmd, name, *args, extra=None, **options):
        if cmd.name == "credential-absent":
            if not self.revoked:
                raise SystemExit("still active")
            return ""
        registry = self.cfg / "registry.tsv"
        rows = registry.read_text().splitlines() if registry.exists() else []
        rows = [row for row in rows if not row.startswith(name + "\t")]
        host = name + SUFFIX
        if cmd.name == "sprite-new":
            self.links[host] = "env-" + name
            self.db[name].update(cpus=int(extra["SPRITE_CPUS"]), ramGiB=int(extra["SPRITE_RAM_GB"]))
            (self.cfg / (name + ".host")).write_text(host)
            rows.append("\t".join([name, host, self.links[host], "project", name]))
        elif cmd.name == "sprite-delete":
            if name in self.db:
                self.assertEqual(extra["SPRITE_EXPECT_ID"], self.db.pop(name)["id"])
            self.links.pop(host, None)
            (self.cfg / (name + ".host")).unlink(missing_ok=True)
        else:
            raise AssertionError(cmd)
        registry.write_text("".join(row + "\n" for row in rows))
        return ""

    def refused(self, call, *args, **options):
        with self.assertRaises(SystemExit):
            call(*args, **options)

    def test_independent_and_idempotent(self):
        a = m.acquire(self.a, {}, "check")
        b = m.acquire(self.b, {}, "qa")
        self.assertNotEqual(a["name"], b["name"])
        self.assertEqual(a["name"], m.acquire(self.a, m.load(self.a), "check")["name"])
        m.release(self.a, a)
        self.assertEqual(set(self.db), {b["name"]})
        self.assertTrue(m.release(self.a, m.load(self.a))["verifiedAbsent"])
        self.assertEqual(m.load(self.b), b)
        self.b.write_text(json.dumps(a))
        self.refused(m.load, self.b)

    def test_expiry_skips_locked_recent_and_busy(self):
        a = m.acquire(self.a, {}, "release")
        m.acquire(self.b, {}, "gate")
        a["idleCheckAt"] = 0
        self.a.write_text(json.dumps(a))
        with self.a.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            m.sweep()
        self.assertEqual(len(self.db), 2)
        self.busy = True
        m.sweep()
        self.assertEqual(len(self.db), 2)
        self.busy = False
        self.a.write_text(json.dumps(a))
        m.sweep()
        self.assertEqual(len(self.db), 1)
        self.assertFalse(self.a.exists())

    def test_changed_identity_backend_host_or_label(self):
        a = m.acquire(self.a, {}, "check")
        name, remote = a["name"], self.db[a["name"]]
        for key, wrong in (("id", "other"), ("forked", False), ("url", "https://elsewhere.example"), ("label", "other")):
            with patch.dict(remote, {key: wrong}):
                self.refused(m.release, self.a, a)
        (self.cfg / (name + ".api")).write_text("other")
        self.refused(m.release, self.a, a)
        self.assertEqual(len(self.db), 1)

    def test_job_resumes_and_blocks_release(self):
        a = m.acquire(self.a, {}, "check")
        self.refused(m.job, self.a, a, "short", ["true"])
        self.assertIsNone(m.job(self.a, a, "f" * 40, ["false"], once=True))
        self.refused(m.job, self.a, a, "f" * 40, ["true"])
        self.refused(m.release, self.a, a)
        m.release(self.a, a, automatic=True)
        self.assertTrue(self.a.exists())
        self.response = "command 17 12 5 3 500"
        result = m.job(self.a, m.load(self.a))
        self.assertEqual(result["exit"], 17)
        self.assertTrue(result["checkout"].startswith("/home/worker/release-jobs/"))
        self.assertEqual(self.starts, 1)

    def test_interrupted_provision_and_delete(self):
        with patch.object(m, "invoke", side_effect=SystemExit("install failed")):
            self.refused(m.acquire, self.a, {}, "qa")
            m.sweep()
        self.assertEqual(m.load(self.a)["phase"], "removing")
        m.sweep()
        self.assertFalse(self.db)

    def test_active_credential_keeps_the_lease(self):
        a = m.acquire(self.a, {}, "check")
        self.revoked = False
        self.refused(m.release, self.a, a)
        self.revoked = True
        self.assertTrue(m.release(self.a, m.load(self.a))["verifiedAbsent"])


class Gate(unittest.TestCase):
    """release-gate.sh proves the commit; the hook decides the result."""

    def execute(self, hook, dirty=False, moves=False):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        git = root / "git"
        git.write_text(
            '#!/bin/bash\ncase $1 in\nrev-parse) echo "$SHA";;\n'
            'status) [[ $DIRTY != 1 ]] || echo changed;;\n'
            'ls-remote) if [[ -e ran && $MOVES == 1 ]]; then echo wrong; '
            'else printf "%s\\trefs/pull/123/head\\n" "$SHA"; fi;;\n*) exit 90;;\nesac\n'
        )
        git.chmod(0o700)
        sha = "a" * 40
        env = {"SHA": sha, "PATH": f"{root}:/usr/bin:/bin", "DIRTY": str(int(dirty)), "MOVES": str(int(moves))}
        code = subprocess.run(["bash", HERE / "release-gate.sh", "123", sha, hook], cwd=root, env=env,
                              stderr=subprocess.DEVNULL).returncode
        return code, (root / "ran").exists()

    def test_status_and_movement(self):
        for status in (0, 1, 2, 3, 77):
            self.assertEqual(self.execute(f'touch ran; [[ $1 == 123 && $2 == "$SHA" ]]; exit {status}'), (status, True))
        self.assertEqual(self.execute("touch ran", dirty=True), (76, False))
        self.assertEqual(self.execute("touch ran", moves=True), (76, True))
        self.assertEqual(self.execute("touch ran; check_head; exit 0", moves=True), (76, True))
        self.assertNotEqual(self.execute("")[0], 0)


if __name__ == "__main__":
    unittest.main()
