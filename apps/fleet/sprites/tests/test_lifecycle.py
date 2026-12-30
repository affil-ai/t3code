"""The whole lifecycle through the real commands, on the local example driver. Offline.
Run it to watch a fleet work without a sandbox provider: python3 -B tests/test_lifecycle.py -v"""

import json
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

    def test_registry_must_match_the_live_project(self):
        f = self.fleet
        f.run("sprite-new", "fleet-erin", "erin")
        file = f.cfg / "registry.tsv"
        good = file.read_text()
        host, environment, project, _ = f.registry()["fleet-erin"]
        people = [{"owner": "erin", "sandbox": "fleet-erin", "slackUserId": "U1", "environmentId": environment}]
        (f.cfg / "people.json").write_text(json.dumps(people))
        routes = json.loads(f.run("../fleet", "routes").stdout)
        self.assertEqual(routes["dmMachines"][0]["projectId"], project)
        line = "\t".join(["fleet-erin", host, environment, project, "erin"]) + "\n"
        for bad in (line.replace(project, "old-project"), line * 2, line.replace("\terin\n", "\n"),
                    line.replace("\n", "\textra\n"), line.replace(host, "x" + host)):
            with self.subTest(row=bad):
                file.write_text(good.replace(line, bad))
                self.assertIn("FAIL registry", f.run("sprite-check", "fleet-erin", ok=False).stdout)
        file.write_text(good.replace(project, "old-project"))
        self.assertEqual(f.run("../fleet", "routes", ok=False).stdout, "")
        # Running the setup again records the live project.
        f.run("sprite-new", "fleet-erin", "erin")
        self.assertEqual(f.registry()["fleet-erin"][2], project)
        f.run("sprite-delete", "fleet-erin")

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


# The local driver behind a gateway that asks people itself, and that can lose a delete's answer.
GATEWAY = """import open from "%s/drivers/local-example.mjs";
import * as fs from "node:fs";
export default (input) => {
  const all = open(input), root = input.config.root;
  return { ...all, ownsApproval: true, destroy({ name, approved }) {
    if (!approved && !fs.existsSync(root + "/../approved"))
      throw Object.assign(new Error("a person must approve this"), { code: "approval-required" });
    if (fs.existsSync(root + "/../fail")) throw new Error("the platform failed");
    all.destroy({ name });
    if (fs.existsSync(root + "/../lose-answer")) throw new Error("no answer");
  } };
};
"""


class Deletion(unittest.TestCase):
    """A sandbox is whole or gone: only a finished delete touches what this machine keeps for it."""

    def setUp(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (folder / "gateway.mjs").write_text(GATEWAY % HERE)
        self.f = f = Fleet(driver=folder / "gateway.mjs")
        self.addCleanup(f.close)
        f.hook("credential-issue", "echo current")
        f.hook("credential-absent", "")
        f.hook("credential-revoke", 'echo "$1 $2" >> "$SPRITES_CFG/revoked"')
        f.run("sprite-new", "fleet-alice", "alice")
        f.configure(autoApprovePrefix="")

    def kept(self):
        f = self.f
        files = {p.name: p.read_text() for p in f.cfg.glob("fleet-alice.*")}
        self.assertLessEqual({"fleet-alice.host", "fleet-alice.hold", "fleet-alice.api"}, set(files))
        return (f.machine("fleet-alice"), files, f.registry(), (f.tmp / "links.json").read_text(),
                (f.cfg / "revoked").exists())

    def assertGone(self):
        f = self.f
        self.assertFalse((f.machines / "fleet-alice").exists())
        self.assertEqual((f.registry(), json.loads((f.tmp / "links.json").read_text())), ({}, []))
        self.assertEqual([p.name for p in f.cfg.glob("fleet-alice.*") if p.suffix != ".lock"], [])
        self.assertEqual((f.cfg / "revoked").read_text(), "fleet-alice alice\n")

    def test_name_is_reserved_until_cleanup_finishes(self):
        f = self.f
        (f.tmp / "approved").touch()
        # The provider has freed the name. Try a real provisioning command while
        # the old credentials and registry entry are still being cleaned up.
        f.hook("credential-revoke", """
if "$SPRITES_HERE/sprite-new" "$1" replacement >"$SPRITES_CFG/race" 2>&1; then
  exit 1
fi
echo "$1 $2" >> "$SPRITES_CFG/revoked"
""")
        f.run("sprite-delete", "fleet-alice")
        self.assertIn("maintenance in progress", (f.cfg / "race").read_text())
        self.assertGone()
        f.run("sprite-new", "fleet-alice", "replacement")
        self.assertEqual(f.registry()["fleet-alice"][3], "replacement")

    def test_refusals_change_nothing(self):
        f, before = self.f, self.kept()
        # The gateway owns approval.
        self.assertEqual(f.run("sprite-delete", "fleet-alice", ok=False).returncode, 3)
        self.assertEqual(self.kept(), before)
        # Without such a gateway: no approve hook, then one that says no.
        f.configure(driver=str(HERE / "drivers/local-example.mjs"))
        self.assertEqual(f.run("sprite-delete", "fleet-alice", ok=False).returncode, 3)
        f.hook("approve", "exit 1")
        self.assertEqual(f.run("sprite-delete", "fleet-alice", ok=False).returncode, 3)
        self.assertEqual(self.kept(), before)
        self.assertNotIn("FAIL", f.run("sprite-check", "fleet-alice").stdout)
        f.hook("approve", 'test "$1 $2" = "delete fleet-alice"')
        f.run("sprite-delete", "fleet-alice")
        self.assertGone()

    def test_failed_delete_changes_nothing_and_a_lost_answer_is_finished_later(self):
        f, before = self.f, self.kept()
        for file in ("approved", "fail"):
            (f.tmp / file).touch()
        f.run("sprite-delete", "fleet-alice", ok=False)
        self.assertEqual(self.kept(), before)
        (f.tmp / "fail").rename(f.tmp / "lose-answer")
        f.run("sprite-delete", "fleet-alice", ok=False)
        self.assertFalse((f.machines / "fleet-alice").exists())
        self.assertIn("fleet-alice", f.registry())
        # The machine is gone, so no approval is needed to clean up after it.
        (f.tmp / "approved").unlink()
        f.run("sprite-delete", "fleet-alice")
        self.assertGone()

    def test_another_machine_is_never_deleted(self):
        f, before = self.f, self.kept()
        (f.tmp / "approved").touch()
        record = f.machines / "fleet-alice/machine.json"
        original = record.read_text()
        record.write_text(json.dumps({**json.loads(original), "url": "https://fleet-alice-new.machines.example"}))
        self.assertIn("not fleet-alice.machines", f.run("sprite-delete", "fleet-alice", ok=False).stderr)
        record.write_text(original)
        # Replaced under the same name while the hook was running.
        f.hook("delete-allowed", f"sed -i 's/\"id\": \"/&new-/' {record}")
        self.assertIn("replaced", f.run("sprite-delete", "fleet-alice", ok=False).stderr)
        (f.hooks / "delete-allowed").unlink()
        record.write_text(original)
        self.assertEqual(self.kept(), before)

    def test_deleting_a_template_forgets_its_checkpoint(self):
        f = self.f
        f.configure(autoApprovePrefix="fleet-")
        f.run("sprite-golden-refresh")
        self.assertTrue((f.cfg / "fleet-template.checkpoint").exists())
        f.run("sprite-delete", "fleet-template")
        self.assertEqual([p.name for p in f.cfg.glob("fleet-template.*") if p.suffix != ".lock"], [])


class Leases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fleet = Fleet(settings={"gateOnly": ["record-result"]})
        cls.addClassCleanup(cls.fleet.close)
        cls.fleet.run("sprite-golden-refresh")
        cls.fleet.run("release-sprite", "reap")

    def test_lease(self):
        f = self.fleet
        for hook in ("credential-absent", "credential-revoke"):
            f.hook(hook, "exit 0")
        # Hooks that persist in the T3 secret store must run after the fork has a new identity.
        f.hook("credential-issue", 'cat "$FAKE_FLEET/machines/$1/home/.t3/userdata/environment-id" > "$SPRITES_CFG/issued-to"; echo current')
        lease = f.lease("acquire", "check")
        name = lease["name"]
        self.assertEqual(f.guest(name, ".guard-at-start"), f"{name}:8")
        self.assertEqual((f.cfg / "issued-to").read_text().strip(), lease["environmentId"])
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
