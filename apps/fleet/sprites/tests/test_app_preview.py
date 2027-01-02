"""Exercise routing, including unpushed commits, against an actual local Git remote."""
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parents[1]


class AppPreview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.repo = self.home / "checkout"
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        self.app = self.repo / "apps/site"
        self.app.mkdir(parents=True)
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/local/bin:/usr/bin:/bin"}
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Example")
        self.git("config", "user.email", "example@example.org")
        self.git("init", "-q", "--bare", "../remote")
        self.git("remote", "add", "origin", "../remote")
        (self.app / "package.json").write_text("{}")
        (self.app / "delete.ts").write_text("remove me")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.git("push", "-q", "origin", "main")
        self.sha = self.git("rev-parse", "HEAD")
        self.program("app-preview-target", """
case "$1" in
vercel) test "$3" = "$(git rev-parse HEAD)"; echo https://deployment.example ;;
dev) echo https://development.convex.cloud ;;
esac""")
        self.program("preview-sprite", """
cat > "$HOME/request"
echo '{"url":"https://disposable.example"}' """)

    def program(self, name, content):
        p = self.bin / name
        p.write_text("#!/bin/sh\nset -eu\n" + content + "\n")
        p.chmod(0o700)

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env, text=True).strip()

    def invoke(self, *args, ok=True):
        r = subprocess.run([HERE / "app-preview", "apps/site", *args], cwd=self.repo, env=self.env,
                           capture_output=True, text=True, timeout=10)
        self.assertEqual(r.returncode == 0, ok, r.stderr)
        return r.stdout.strip()

    def test_deployment_requires_clean_and_pushed(self):
        self.assertEqual(self.invoke(), "https://deployment.example")
        self.assertFalse((self.home / "request").exists())
        self.assertEqual(self.invoke("--share"), "https://disposable.example")
        (self.app / "delete.ts").unlink()
        self.git("commit", "-qam", "remove")
        self.assertEqual(self.invoke(), "https://disposable.example")
        (self.app / "add.ts").write_text("content")
        (self.app / ".env").write_text("unselected")
        (self.app / "package.json").write_text('{"changed":true}')
        self.assertEqual(self.invoke("--include", "apps/site/add.ts"), "https://disposable.example")
        r = json.loads((self.home / "request").read_text())
        self.assertEqual(r["sha"], self.sha)
        self.assertEqual({k: base64.b64decode(v) if v else v for k, v in r["files"].items()},
                         {"apps/site/delete.ts": None, "apps/site/add.ts": b"content",
                          "apps/site/package.json": b'{"changed":true}'})

    def test_index_deletion_never_syncs_ignored_replacement(self):
        self.git("rm", "--cached", "apps/site/delete.ts")
        (self.repo / ".git/info/exclude").write_text("apps/site/delete.ts\n")
        (self.app / "delete.ts").write_text("private content")
        self.assertEqual(self.invoke(), "https://disposable.example")
        self.assertEqual(json.loads((self.home / "request").read_text())["files"], {"apps/site/delete.ts": None})

    def test_unsafe_inputs_do_not_reach_runner(self):
        for name, data in [(".env.local", "x"), ("secret.json", "{}"), ("bad.ts", "token='example-test-token'"),
                           ("bin.ts", "a\0b"), ("huge.ts", "x" * 1048576)]:
            (self.app / name).write_text(data)
            self.invoke("--include", "apps/site/" + name, ok=False)
        (self.app / "link.ts").symlink_to(self.app / "package.json")
        self.invoke("--include", "apps/site/link.ts", ok=False)
        self.assertFalse((self.home / "request").exists())

    def test_migration_holds_every_existing_slot(self):
        self.program("sprite-env", 'test "$2" = list || touch "$HOME/mutated"\ncat "$HOME/state"')
        for name in ("dev", "dev2", "dev3", "devreaper", "dev-proxy"):
            (self.home / "state").write_text(json.dumps({"services": {name: {}}}))
            r = subprocess.run([HERE / "preview-install.sh", "install", HERE], env=self.env,
                               capture_output=True, timeout=10)
            self.assertNotEqual(r.returncode, 0)
            self.assertFalse((self.home / "mutated").exists())
            self.assertFalse((self.bin / "app-preview").exists())

    def test_routine_bundle_keeps_existing_proxy_and_scratch(self):
        self.program("sprite-env", 'test "$2" = list || touch "$HOME/mutated"\ncat "$HOME/state"')
        for services in ({"dev": {}}, {"dev": {}, "dev-proxy": {}}):
            (self.home / "state").write_text(json.dumps({"services": services}))
            subprocess.run([HERE / "preview-install.sh", "bundle", HERE], env=self.env,
                           check=True, capture_output=True, timeout=10)
            self.assertFalse((self.home / "mutated").exists())
            self.assertFalse((self.bin / "app-preview").exists())

    def test_audited_scratch_server_keeps_its_port_and_service(self):
        self.program("sprite-env", """
if [ "$2" = list ]; then cat "$HOME/state"; else echo "$@" >> "$HOME/mutations"; fi""")
        process = {"cwd": "/home/test/.scratch/lab", "argv": ["/bin/sh", "-lc", "export PORT=3401; exec node server.cjs"]}
        state = self.home / "state"
        cmd = [HERE / "preview-install.sh", "install", HERE, "--preserve-scratch"]
        state.write_text(json.dumps({"services": {"dev": {"process": process}}}))
        subprocess.run(cmd, env=self.env, check=True, capture_output=True, timeout=10)
        actions = (self.home / "mutations").read_text().splitlines()
        self.assertEqual(len(actions), 1)
        self.assertIn("create dev-proxy --http-port 3411", actions[0])
        process["argv"][2] = "export PORT=3401; exec pnpm exec next dev"
        state.write_text(json.dumps({"services": {"dev": {"process": process}}}))
        self.assertNotEqual(subprocess.run(cmd, env=self.env, capture_output=True).returncode, 0)
        self.assertEqual((self.home / "mutations").read_text().splitlines(), actions)
