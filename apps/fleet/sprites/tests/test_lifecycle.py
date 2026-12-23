"""The whole lifecycle through the real commands, on the local example driver. Offline.
Run it to watch a fleet work without a sandbox provider: python3 -B tests/test_lifecycle.py -v"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fakes import HERE, Fleet  # noqa: E402

LOG = 'echo "$(basename "$0") $*" >> "$SPRITES_CFG/hook-log"\n'


class Permanent(unittest.TestCase):
    """A template, then a person's sandbox forked from it."""

    @classmethod
    def setUpClass(cls):
        cls.fleet = Fleet()
        cls.addClassCleanup(cls.fleet.close)
        cls.fleet.run("sprite-golden-refresh")

    def test_sandbox(self):
        f = self.fleet
        for name in ("credential-revoke", "credential-absent", "rules", "post-provision"):
            f.hook(name, LOG)
        f.hook("credential-issue", LOG + 'test -e "$SPRITES_CFG/$1.issued" && echo current || { touch "$SPRITES_CFG/$1.issued"; echo changed; }')
        out = f.run("sprite-new", "fleet-alice", "alice")
        self.assertIn("fork path", out.stdout)
        self.assertIn("READY", out.stdout)
        machine = f.machine("fleet-alice")
        self.assertEqual((machine["label"], machine["cpus"], machine["ramGiB"], machine["public"]), ("alice", 2, 4, True))
        self.assertFalse(machine["publicDev"])
        # The fork is its own T3, with its own keys and project record.
        environment = f.environment("fleet-alice")
        self.assertNotEqual(environment, f.environment("fleet-template"))
        self.assertNotEqual(f.guest("fleet-alice", ".hold-key"), f.guest("fleet-template", ".hold-key"))
        self.assertEqual((f.cfg / "fleet-alice.hold").read_text(), f.guest("fleet-alice", ".hold-key"))
        row = f.registry()["fleet-alice"]
        self.assertEqual((row[0], row[1], row[3]), ("fleet-alice.machines.example", environment, "alice"))
        log = (f.cfg / "hook-log").read_text()
        self.assertIn("rules fleet-alice permanent", log)
        self.assertIn(f"post-provision fleet-alice {row[0]} {environment} {row[2]} alice", log)

        # Again: nothing is made twice.
        f.run("sprite-new", "fleet-alice", "alice")
        self.assertEqual(f.registry()["fleet-alice"], row)
        self.assertEqual(f.machine("fleet-alice"), machine)

        # A new T3 identity at the same address is linked again in place of the old one.
        links = f.tmp / "links.json"
        links.write_text(links.read_text().replace(environment, "11111111-1111-1111-1111-111111111111"))
        self.assertIn("FAIL linked", f.run("sprite-check", "fleet-alice", ok=False).stdout)
        self.assertEqual(f.run("sprite-link.sh", "fleet-alice").stdout.strip(), environment)
        self.assertNotIn("11111111", links.read_text())
        self.assertNotIn("FAIL", f.run("sprite-check", "--all").stdout)

        # A working sandbox is left alone.
        f.t3.busy.add(environment)
        self.assertIn("busy or unreachable", f.run("sprite-new", "fleet-alice", "alice", "--refresh", ok=False).stderr)
        f.t3.busy.clear()

        f.hook("delete-allowed", 'echo "$1 is in use"; exit 1')
        self.assertIn("refused", f.run("sprite-delete", "fleet-alice", ok=False).stderr)
        self.assertIn(environment, links.read_text())
        (f.hooks / "delete-allowed").unlink()
        f.run("sprite-delete", "fleet-alice")
        self.assertFalse((f.machines / "fleet-alice").exists())
        self.assertNotIn(environment, links.read_text())
        self.assertNotIn("fleet-alice", f.registry())
        self.assertIn("credential-revoke fleet-alice alice", (f.cfg / "hook-log").read_text())

    def test_interrupted_fork_takes_its_identity_again(self):
        f = self.fleet
        checkpoint = (f.cfg / "fleet-template.checkpoint").read_text().strip()
        f.run("sprite-api.mjs", "fork", "fleet-template", checkpoint, "fleet-bob")
        f.run("sprite-new", "fleet-bob", "bob")
        self.assertNotEqual(f.environment("fleet-bob"), f.environment("fleet-template"))
        self.assertEqual(f.machine("fleet-bob")["label"], "bob")

    def test_unapproved_name_waits_for_a_person(self):
        out = self.fleet.run("sprite-new", "other-name", "carol", ok=False)
        self.assertIn("approval needed", out.stderr)
        self.assertFalse((self.fleet.machines / "other-name").exists())


class Leases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fleet = Fleet(settings={"gateOnly": ["record-result"]})
        cls.addClassCleanup(cls.fleet.close)
        cls.fleet.run("sprite-golden-refresh")
        cls.fleet.run("release-sprite", "reap")

    def test_lease(self):
        f = self.fleet
        lease = f.lease("acquire", "check")
        name = lease["name"]
        self.assertEqual((lease["phase"], lease["cpus"], lease["ramGiB"]), ("ready", 4, 8))
        self.assertEqual(f.lease("acquire", "check")["name"], name)
        self.assertEqual(f.lease("status", "check", T3CODE_THREAD_ID="thread-2")["lease"], None)

        done = f.lease("run", f.sha, "--", "bash", "-c", 'test "$(cat file)" = one')
        self.assertEqual((done["exit"], done["stage"], done["sha"]), (0, "complete", f.sha))
        failed = f.run("release-sprite", "run", f.sha, "--", "bash", "-c", "exit 17", ok=None)
        self.assertEqual(failed.returncode, 17)
        refused = f.lease("run", f.sha, "--", "bash", "-c", "node record-result.mjs", ok=False)
        self.assertIn("Use gate", refused.stderr)

        self.assertIn("no gate.sh", f.lease("gate", "7", f.sha, ok=False).stderr)
        (f.hooks / "gate.sh").write_text('check_head; test "$1" = 7; test "$2" = "$(git rev-parse HEAD)"')
        self.assertEqual(f.lease("gate", "7", f.sha)["exit"], 0)

        f.t3.busy.add(lease["environmentId"])
        self.assertIn("busy", f.lease("resize", "gate", ok=False).stderr)
        self.assertIn("Active", f.lease("release", ok=False).stderr)
        f.t3.busy.clear()
        self.assertEqual(f.lease("resize", "gate")["ramGiB"], 32)
        self.assertEqual(f.machine(name)["cpus"], 16)
        self.assertEqual(f.lease("release"), {"name": name, "phase": "absent", "verifiedAbsent": True})
        self.assertFalse((f.machines / name).exists())
        self.assertEqual(list(f.cfg.glob(name + "*")), [])


class Minimal(unittest.TestCase):
    """A platform with only get, create, destroy and exec."""

    def test_without_optional_verbs(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        driver = folder / "minimal.mjs"
        driver.write_text(
            f'import open from "{HERE}/drivers/local-example.mjs";\n'
            "export default (input) => {\n"
            "  const all = open(input);\n"
            "  return { get: all.get, exec: all.exec, destroy: all.destroy, create(machine) {\n"
            "    all.create(machine); all.expose({ name: machine.name });\n"
            "  } };\n};\n"
        )
        f = Fleet(driver=driver)
        self.addCleanup(f.close)
        out = f.run("sprite-new", "fleet-dana", "dana")
        self.assertIn("full path", out.stdout)
        self.assertIn("READY", out.stdout)
        f.run("release-sprite", "reap")
        lease = f.lease("acquire", "release")
        self.assertEqual(lease["phase"], "ready")
        self.assertTrue(f.lease("release")["verifiedAbsent"])
        self.assertEqual(set(f.registry()), {"fleet-dana"})


if __name__ == "__main__":
    unittest.main()
