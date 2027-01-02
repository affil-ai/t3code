"""The settings, the command line, the Fly driver against a loopback API, and the front proxy."""

import json
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")


class Base(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cfg = self.home / ".config/sprites"
        self.cfg.mkdir(parents=True)

    def cli(self, *args, **env):
        return subprocess.run([NODE, HERE / "sprite-api.mjs", *args], capture_output=True, text=True, timeout=40,
                              env={"HOME": str(self.home), "PATH": "/usr/bin:/bin", **env})

    def settings(self, **values):
        (self.cfg / "fleet.json").write_text(json.dumps(values))


class Settings(Base):
    def test_example_and_defaults(self):
        self.assertEqual(self.cli("config", "json").returncode, 0)
        shutil.copy(HERE / "fleet.example.json", self.cfg / "fleet.json")
        fleet = json.loads(self.cli("config", "json").stdout)
        self.assertEqual((fleet["template"], fleet["project"]["dir"]), ("fleet-template", "work/app"))

    def test_mistakes_stop_everything(self):
        for wrong in ({"tempalte": "x"}, {"cpus": "4"}, {"cpus": 0}, {"template": "v2-release-x"}, {"driver": "rel.mjs"},
                      {"hostSuffix": "example"}, {"guestHome": "home"}, {"project": {"dir": "../x"}},
                      {"project": {"repo": "https://user:secret@example.com/x"}}, {"project": {"branch": "-x"}},
                      {"requiredHooks": ["rules"]}):
            self.settings(**wrong)
            self.assertEqual(self.cli("config", "shell").returncode, 2, wrong)

    def test_shell_values_are_quoted(self):
        self.settings(project={"title": "it's $(touch pwned) `x`"})
        for kind, line in (("guest", 'printf %s "$FLEET_PROJECT_TITLE"'),):
            text = self.cli("config", kind).stdout
            out = subprocess.check_output(["bash", "-c", f"{text}\n{line}"], cwd=self.home, text=True)
            self.assertEqual(out, "it's $(touch pwned) `x`")
        self.assertFalse((self.home / "pwned").exists())

    def test_hooks(self):
        hooks = self.cfg / "hooks"
        hooks.mkdir()
        (hooks / "gate.sh").write_text("")
        self.assertEqual(self.cli("config", "json").returncode, 0)
        (hooks / "rules").write_text("")
        self.assertIn("not executable", self.cli("config", "json").stderr)
        (hooks / "rules").unlink()
        (hooks / "credential-issue").write_text("")
        (hooks / "credential-issue").chmod(0o755)
        self.assertIn("together", self.cli("config", "json").stderr)


class Install(Base):
    def install(self, *args):
        env = {"HOME": str(self.home), "PATH": f"{Path(NODE).parent}:/usr/bin:/bin"}
        return subprocess.run([HERE / "install-sprites", *args], env=env, capture_output=True, text=True).returncode

    def test_install(self):
        self.settings(cpus="wrong")
        self.assertNotEqual(self.install(), 0)
        self.assertFalse((self.home / "ops").exists())
        self.settings()
        self.assertNotEqual(self.install("--reaper"), 0)
        keeper = self.home / "ops/services/keeper.sh"
        keeper.parent.mkdir(parents=True)
        keeper.touch(mode=0o700)
        self.assertEqual(self.install("--reaper", "--nightly"), 0)
        for name in ("release-sprite-reaper.sh", "sprite-nightly.sh"):
            self.assertTrue((self.home / "ops/services/enabled" / name).is_file())
        # Everything a command needs came along, and status works before the first lease.
        installed = self.home / "ops/sprites"
        self.assertEqual(subprocess.run([NODE, installed / "sprite-api.mjs", "config", "json"], env={"HOME": str(self.home)},
                                        capture_output=True).returncode, 0)
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "T3CODE_THREAD_ID": "test"}
        out = subprocess.check_output([self.home / ".local/bin/release-sprite", "status", "check"], env=env)
        self.assertIsNone(json.loads(out)["lease"])


class Fly(Base):
    def setUp(self):
        super().setUp()
        self.calls, self.answers = [], {}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_any(self):
                body = self.rfile.read(int(self.headers.get("content-length") or 0))
                key = (self.command, self.path.split("?")[0])
                outer.calls.append((*key, body.decode(), dict(self.headers)))
                queue = outer.answers.get(key, [(404, "{}")])
                status, text = queue.pop(0) if len(queue) > 1 else queue[0]
                self.send_response(status)
                self.send_header("content-length", str(len(text)))
                self.end_headers()
                self.wfile.write(text.encode())

            do_GET = do_POST = do_PUT = do_DELETE = handle_any

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        (self.cfg / "token").write_text("test-token\n")
        self.api(beta="2026-12-01", baseUrl=f"http://127.0.0.1:{server.server_port}")
        self.settings(autoApprovePrefix="ok-")

    def api(self, **config):
        (self.cfg / "api.json").write_text(json.dumps(config))

    def answer(self, method, path, *replies):
        self.answers[(method, path)] = [(status, text if isinstance(text, str) else json.dumps(text)) for status, text in replies]

    def bodies(self, method):
        return [(path, json.loads(body)) for verb, path, body, _ in self.calls if verb == method]

    def test_get(self):
        self.assertEqual(self.cli("get", "ok-a").stdout, "null\n")
        self.answer("GET", "/v1/sprites/ok-a", (503, "{}"), (200, {
            "id": "1", "name": "ok-a", "status": "running", "url": "https://ok-a.sprites.app", "labels": ["a"], "fork_depth": 1,
            "config": {"max_cpus": 4, "max_ram_gb": 8, "auto_idle": False},
            "url_settings": {"auth": "public", "services": {"dev2": {"auth": "public"}}}}))
        self.assertEqual(json.loads(self.cli("get", "ok-a").stdout), {
            "id": "1", "name": "ok-a", "status": "present", "url": "https://ok-a.sprites.app", "label": "a", "cpus": 4,
            "ramGiB": 8, "alwaysOn": True, "public": True, "publicDev": True, "forked": True})
        headers = {key.lower(): value for key, value in self.calls[-1][3].items()}
        self.assertEqual((headers["authorization"], headers["sprites-api-version"]), ("Bearer test-token", "2026-12-01"))

    def test_writes_are_sent_once(self):
        self.answer("POST", "/v1/sprites", (503, "{}"))
        out = self.cli("create", "ok-a", "a")
        self.assertEqual(out.returncode, 2)
        self.assertNotIn("test-token", out.stdout + out.stderr)
        self.assertEqual(len(self.calls), 1)

    def test_approval(self):
        out = self.cli("delete", "other")
        self.assertEqual((out.returncode, self.calls), (3, []))
        self.assertEqual(self.cli("delete", "other", SPRITE_AUTO_APPROVE="").returncode, 3)
        self.answer("DELETE", "/v1/sprites/other", (204, ""))
        self.assertEqual(self.cli("delete", "other", SPRITE_AUTO_APPROVE="other").returncode, 0)
        hook = self.cfg / "hooks/approve"
        hook.parent.mkdir()
        hook.write_text('#!/bin/sh\n[ "$1 $2" = "delete other" ]\n')
        hook.chmod(0o755)
        self.assertEqual(self.cli("delete", "other").returncode, 0)
        self.assertEqual(self.cli("create", "other").returncode, 3)
        self.assertEqual(self.cli("raw", "PUT", "/v1/sprites/other", "{}").returncode, 3)

    def test_failed_delete_is_an_error(self):
        self.answer("DELETE", "/v1/sprites/ok-a", (500, "{}"))
        self.assertEqual(self.cli("delete", "ok-a").returncode, 2)

    def test_expose_preserves_legacy_policies(self):
        path = "/v1/sprites/ok-a"
        self.settings(autoApprovePrefix="ok-", reserveReceiver=True)
        for legacy in ({"dev": {"auth": "public"}}, {"dev3": {"auth": "sprite"}}):
            self.answer("GET", path, (200, {"name": "ok-a", "url_settings": {"services": legacy}}))
            self.answer("PUT", path, (200, "{}"))
            self.assertEqual(self.cli("expose", "ok-a", "dev").returncode, 0)
            result = self.bodies("PUT")[-1][1]["url_settings"]["services"]
            self.assertEqual(result, {"dev-proxy": {"auth": "public"}, **legacy})
        self.assertEqual(self.cli("expose", "ok-a", "dev", "reserved").returncode, 0)
        self.assertEqual(self.bodies("PUT")[-1][1]["url_settings"]["services"]["dev3"]["auth"], "public")

    def test_configure_expose_fork(self):
        path = "/v1/sprites/ok-a"
        self.answer("PUT", path, (200, "{}"))
        self.answer("POST", path + "/fork", (200, '{"type":"progress"}\n{"type":"complete"}\n'))
        self.assertEqual(self.cli("configure", "ok-a", '{"label":"a"}').returncode, 0)
        self.assertEqual(self.cli("configure", "ok-a", '{"cpus":2,"ramGiB":4,"alwaysOn":true}').returncode, 0)
        self.assertEqual(self.cli("expose", "ok-a").returncode, 0)
        self.assertEqual(self.bodies("PUT"), [
            (path, {"labels": ["a"]}), (path, {"config": {"max_cpus": 2, "max_ram_gb": 4, "auto_idle": False}}),
            (path, {"url_settings": {"auth": "public"}})])
        self.assertEqual([p for p, _ in self.bodies("POST")], [path + "/stop", path + "/start"])
        self.assertEqual(self.cli("fork", "ok-a", "c1", "ok-b", SPRITE_AUTO_APPROVE="ok-b").returncode, 0)
        self.answer("POST", path + "/fork", (200, '{"type":"error","error":"no"}\n'))
        self.assertEqual(self.cli("fork", "ok-a", "c1", "ok-b").returncode, 2)

    def test_exec_and_script_status(self):
        path = "/v1/sprites/ok-a"
        events = [{"type": "stdout", "data": "one\n"}, {"type": "stderr", "data": "two\n"}, {"type": "exec", "exit_status": 0}]
        self.answer("POST", path + "/exec", (200, "\n".join(map(json.dumps, events))))
        out = self.cli("run", "ok-a", "true")
        self.assertEqual((out.returncode, out.stdout, out.stderr), (0, "one\n", "two\n"))
        self.answer("PUT", path + "/fs/write", (200, "{}"))
        local = self.home / "s.sh"
        local.write_text("exit 0")
        # No marker line came back, so the script did not finish.
        self.assertEqual(self.cli("script", "ok-a", str(local)).returncode, 2)
        self.answer("POST", path + "/exec", (200, json.dumps(events[0])))
        self.assertIn("ended early", self.cli("run", "ok-a", "true").stderr)

    def test_older_api_has_no_forks(self):
        transport = self.home / "transport.mjs"
        transport.write_text("export default () => ({ request() {}, exec() {} });")
        self.settings(apiTransport=str(transport))
        self.api()
        self.assertEqual(self.cli("can", "fork").returncode, 1)
        self.assertEqual(self.cli("can", "checkpoint").returncode, 0)
        self.assertEqual(self.cli("can", "fly").returncode, 2)


class Front(Base):
    def setUp(self):
        super().setUp()
        outer = self
        self.seen = []

        class T3(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.seen.append(dict(self.headers))
                self.send_response(200)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"t3")

        t3 = ThreadingHTTPServer(("127.0.0.1", 0), T3)
        threading.Thread(target=t3.serve_forever, daemon=True).start()
        self.addCleanup(t3.server_close)
        self.addCleanup(t3.shutdown)
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            self.port = free.getsockname()[1]
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "FRONT_PORT": str(self.port),
               "TARGET_PORT": str(t3.server_port), "PUBLIC_HOST": "a.machines.example"}
        front = subprocess.Popen([NODE, HERE / "t3-front.mjs"], env=env)
        self.addCleanup(front.wait)
        self.addCleanup(front.kill)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port)).close()
                break
            except OSError:
                time.sleep(0.05)
        (self.home / ".hold-key").write_text("k" * 48 + "\n")

    def get(self, path, data=None, **headers):
        try:
            request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=headers)
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.read()

    def test_passes_requests_with_the_public_host(self):
        self.assertEqual(self.get("/health"), (200, b"t3"))
        headers = {key.lower(): value for key, value in self.seen[0].items()}
        self.assertEqual((headers["host"], headers["x-forwarded-proto"]), ("a.machines.example", "https"))

    def test_bundle_drop_works_once(self):
        (self.home / ".oneshot-nonce").write_text("n" * 48)
        self.assertEqual(self.get("/__oneshot/wrong", b"x")[0], 404)
        self.assertEqual(self.get("/__oneshot/" + "n" * 48, b"bundle")[0], 200)
        bundle = self.home / ".drop/bundle.tgz"
        self.assertEqual((bundle.read_bytes(), bundle.stat().st_mode & 0o777), (b"bundle", 0o600))
        self.assertEqual(self.get("/__oneshot/" + "n" * 48, b"again")[0], 404)
        self.assertEqual(self.get("/__oneshot/", b"again")[0], 404)

    def test_private_paths_need_the_key_and_stay_in_the_project(self):
        project = self.home / "work/app"
        project.mkdir(parents=True)
        (project / "a.txt").write_text("a")
        (self.home / "work/other").mkdir()
        (self.home / "work/other/b.txt").write_text("b")
        os.symlink(self.home / ".hold-key", project / "link")
        key = {"Authorization": "Bearer " + "k" * 48}
        root = f"/__file?root={project}&path="
        self.assertEqual(self.get("/__status/wrong")[0], 404)
        self.assertEqual(self.get("/__pair/")[0], 404)
        self.assertEqual(self.get(root + "a.txt")[0], 404)
        self.assertEqual(self.get(root + "a.txt", **key), (200, b"a"))
        for path in ("link", "../other/b.txt", "../../.hold-key"):
            self.assertEqual(self.get(root + path, **key)[0], 403, path)
        self.assertEqual(self.get(f"/__file?root={self.home}&path=.hold-key", **key)[0], 403)
        self.assertEqual(self.get(root + "a.txt&max=0", **key)[0], 413)


if __name__ == "__main__":
    unittest.main()
