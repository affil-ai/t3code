"""Offline. The controller runs the real CLI against a disposable registry and dummy driver."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).with_name("fleet")


class Controller(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.conf = self.root / ".config/sprites"
        self.conf.mkdir(parents=True)
        self.bindings = self.conf / "registry.tsv"
        self.people = [dict(owner="maya", sandbox="member-maya", slackUserId="U123")]
        self.row = "member-maya\thost.example\tenv-1\tproject\tmaya\n"
        (self.root / "fleet").write_bytes(CLI.read_bytes())
        fake = self.root / "sprites"
        fake.mkdir()
        (fake / "sprite-check").write_text('echo checked >&2; test "$1" = member-maya\n')
        (fake / "sprite-api.mjs").write_text('console.log(JSON.stringify({template:"golden"}))\n')
        (fake / "sprite-lib.sh").write_text('use_backend() { :; }; sprite_json() { echo null; }\n')
        (fake / "sprite-new").write_text(
            'test "$1:$2:$3" = "member-maya:maya:--create-only" || exit 1\n'
            'echo created >> "$HOME/creates"\n'
            f"printf '{self.row}' > \"$HOME/.config/sprites/registry.tsv\"\n"
        )

    def invoke(self, *args, ok=True):
        (self.conf / "people.json").write_text(json.dumps(self.people))
        result = subprocess.run([sys.executable, self.root / "fleet", *args], text=True,
                                capture_output=True, env={"HOME": str(self.root), "PATH": os.environ["PATH"]})
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        if not ok:
            self.assertEqual(result.stdout, "")
            return result.stderr
        return json.loads(result.stdout)

    def test_provision_and_reuse(self):
        self.assertEqual(self.invoke("plan")[0]["state"], "missing")
        self.assertFalse((self.root / "creates").exists())
        self.invoke("provision", ok=False)
        self.invoke("provision", "maya")
        self.invoke("provision", "maya")
        self.assertEqual((self.root / "creates").read_text(), "created\n")
        self.assertEqual(self.invoke("check")[0]["projectId"], "project")
        self.invoke("routes", ok=False)
        self.people[0]["environmentId"] = "env-1"
        self.assertEqual(self.invoke("routes"), {"dmMachines": [
            {"userId": "U123", "environmentId": "env-1", "projectId": "project"}
        ]})

    def test_unknown_and_reassigned_machines_do_not_route(self):
        self.people[0]["environmentId"] = "env-2"
        self.invoke("provision", "maya", ok=False)
        self.bindings.write_text(self.row)
        self.invoke("routes", ok=False)
        self.people[0].update(environmentId="env-1", owner="sam")
        self.invoke("routes", ok=False)

    def test_no_cross_owner_routing_or_shell_names(self):
        for field in ("owner", "sandbox", "slackUserId"):
            other = dict(owner="sam", sandbox="member-sam", slackUserId="U456")
            other[field] = self.people[0][field]
            self.people.append(other)
            self.invoke("plan", ok=False)
            self.people.pop()
        self.people[0]["sandbox"] = "../unsafe"
        self.invoke("plan", ok=False)

    def test_never_route_the_template(self):
        self.people[0].update(sandbox="golden", environmentId="env-1")
        self.bindings.write_text(self.row.replace("member-maya", "golden"))
        self.assertIn("template", self.invoke("routes", ok=False))

    def test_registry_change_during_check_is_detected(self):
        self.people[0]["environmentId"] = "env-1"
        self.bindings.write_text(self.row)
        (self.root / "sprites/sprite-check").write_text(
            "sed -i 's/project/changed/' \"$HOME/.config/sprites/registry.tsv\"\n"
        )
        self.assertIn("changed", self.invoke("routes", ok=False))

    def test_never_adopt_an_unregistered_machine(self):
        (self.root / "sprites/sprite-lib.sh").write_text(
            'use_backend() { :; }; sprite_json() { echo "{}"; }\n'
        )
        self.invoke("provision", "maya", ok=False)
        self.assertFalse((self.root / "creates").exists())


if __name__ == "__main__":
    unittest.main()
