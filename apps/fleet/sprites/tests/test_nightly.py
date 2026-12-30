"""The T3 nightly rollout: canary first, busy sandboxes deferred, a bad build never published."""

import fcntl
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from fakes import HERE, program

NODE = r'''#!/usr/bin/env bash
set -eu
case "$1" in
  */sprite-project.ts) if [[ "${3:-}" == --idle ]]; then echo "${ACTIVITY:-idle}"; else echo project; fi ;;
  */sprite-api.mjs)
    [[ "$2" != config ]] || exec "$REAL_NODE" "$@"
    [[ "$2" != can ]] || exit 0
    echo "$2 $3 ${5:-}" >> "$HOME/calls"
    case "$2" in
      script)
        case "$5" in
          stage) [[ "$3" != "${BUSY:-}" ]] || exit 75; echo "${STAGE:-current}" ;;
          apply) echo applied ;;
          verify) [[ "$3" != "${BAD:-}" ]] ;;
        esac ;;
      checkpoint) echo "$4" > "$HOME/id" ;;
      checkpoints) printf '[{"id":"%s"}]\n' "${LISTED:-$(cat "$HOME/id")}" ;;
      *) exit 2 ;;
    esac ;;
  *) exit 2 ;;
esac
'''


class Nightly(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cfg = self.home / ".config/sprites"
        self.cfg.mkdir(parents=True)
        (self.cfg / "fleet.json").write_text(json.dumps({"template": "template", "hostSuffix": ".machines.example"}))
        names = ("team-a", "team-b", "template", "v2-release-0123456789abcdef")
        zero = "00000000-0000-0000-0000-000000000000"
        (self.cfg / "registry.tsv").write_text(
            "".join(f"{n}\t{n}.machines.example\t{zero}\tproject\t{n}\n" for n in names))
        self.checkpoint = self.cfg / "template.checkpoint"
        self.checkpoint.write_text("previous\n")
        program(self.home / "bin/node", NODE)
        program(self.home / "bin/npm", '#!/bin/sh\necho "${TAG:-0.1.2-nightly.20260101.1234}"\n')
        program(self.home / "bin/curl", "#!/bin/sh\nexit 0\n")
        program(self.home / "bin/sleep", "#!/bin/sh\nexit 0\n")  # Retries run without the wait.

    def nightly(self, *args, **env):
        real = subprocess.check_output(["bash", "-c", "command -v node"], text=True).strip()
        base = {"HOME": str(self.home), "PATH": f"{self.home}/bin:/usr/bin:/bin", "RETRIES": "1", "REAL_NODE": real}
        code = subprocess.run([HERE / "sprite-nightly", *args], env={**base, **env}, capture_output=True, timeout=60).returncode
        file = self.home / "calls"
        calls = file.read_text() if file.exists() else ""
        file.unlink(missing_ok=True)
        return code, calls

    def test_bad_canary_stops_the_rollout(self):
        self.assertEqual(self.nightly("--all", TAG="invalid"), (1, ""))
        for env in ({"LISTED": "other"}, {"BAD": "template"}):
            code, calls = self.nightly("--all", **env)
            self.assertNotEqual(code, 0)
            self.assertNotIn("team-", calls)
            self.assertEqual(self.checkpoint.read_text(), "previous\n")

    def test_rollout(self):
        code, calls = self.nightly("--all", STAGE="staged")
        self.assertEqual(code, 0)
        self.assertEqual(self.checkpoint.read_text(), (self.home / "id").read_text())
        self.assertIn("team-a apply", calls)
        self.assertNotIn("v2-release", calls)
        # The template is current, so it stays asleep. One busy sandbox does not hold up the next.
        code, calls = self.nightly("--all", BUSY="team-a")
        self.assertNotEqual(code, 0)
        self.assertIn("team-b verify", calls)
        self.assertNotRegex(calls, "apply|template")

    def without_template(self):
        self.checkpoint.unlink()
        registry = self.cfg / "registry.tsv"
        registry.write_text("".join(x for x in registry.read_text().splitlines(True) if not x.startswith("template")))
        return registry

    def test_without_a_template_the_first_sandbox_is_the_canary(self):
        registry = self.without_template()
        code, calls = self.nightly("--all", STAGE="staged")
        self.assertEqual(code, 0)
        for name in ("team-a apply", "team-b apply"):
            self.assertIn(name, calls)
        self.assertNotRegex(calls, "template|checkpoint|v2-release")
        self.assertFalse(self.checkpoint.exists())
        # A bad build stops at the first sandbox, or at the first one that was not busy.
        code, calls = self.nightly("--all", STAGE="staged", BAD="team-a")
        self.assertNotEqual(code, 0)
        self.assertNotIn("team-b", calls)
        code, calls = self.nightly("--all", STAGE="staged", BUSY="team-a", BAD="team-b")
        self.assertNotEqual(code, 0)
        self.assertIn("team-b apply", calls)
        # Once one is verified, a later failure is that sandbox's own.
        names = registry.read_text()
        registry.write_text(names + names.splitlines()[0].replace("team-a", "team-c") + "\n")
        code, calls = self.nightly("--all", BAD="team-b")
        self.assertNotEqual(code, 0)
        self.assertIn("team-c verify", calls)
        registry.unlink()
        self.assertEqual(self.nightly("--all"), (0, ""))

    def test_unfinished_template_stops_the_rollout(self):
        self.without_template()
        for file in ("api", "host", "checkpoint"):
            started = self.cfg / f"template.{file}"
            started.write_text("started\n")
            self.assertEqual(self.nightly("--all"), (1, ""), file)
            started.unlink()

    def test_only_idle_t3_browser_allows_a_restart(self):
        # Keep the browser a real child of a fake server. The updater inspects /proc.
        import shutil
        import sqlite3
        u = self.home / ".t3/userdata"
        u.mkdir(parents=True)
        with sqlite3.connect(u / "statev2.sqlite") as db:
            db.executescript("""
                create table orchestration_v2_projection_runs(completed_at);
                create table orchestration_v2_projection_runtime_requests(resolved_at);
                create table workflow_runs(ended_at);
                create table orchestration_v2_projection_threads(thread_id);
                insert into orchestration_v2_projection_threads values ('first'), ('last');
            """)
        program(self.home / ".t3/runtime/versions/live/t3", "#!/bin/sh\necho fixture\n")
        chrome = self.home / ".t3/tools/chrome-headless-shell/linux64/1/chrome-headless-shell"
        chrome.parent.mkdir(parents=True)
        shutil.copy("/bin/bash", chrome)
        stub = self.home / "mock.cjs"
        stub.write_text("""
global.fetch = async () => ({ok: true, json: async () => ({ticket: "test"})});
const mode = process.env.PREVIEW;
const reply = (socket, data) => socket.onmessage({data: JSON.stringify(data)});
global.WebSocket = class {
  constructor() { queueMicrotask(() => this.onopen()); }
  send(data) {
    const {id, tag} = JSON.parse(data);
    if (tag !== "preview.list") return;
    if (mode === "work") {
      require("node:child_process").execFileSync("sqlite3", [process.env.HOME + "/.t3/userdata/statev2.sqlite",
        "insert into orchestration_v2_projection_runs values (null)"]);
    }
    const watching = process.argv[2] === "watch";
    const value = {serverEpoch: mode === "restart" ? "new" : "test",
      revision: watching ? (mode === "resume" ? 1 : 0) : Number(process.env.REVISION), sessions: []};
    const exit = { _tag: mode === "error" ? "Failure" : "Success", value };
    queueMicrotask(() => {
      reply(this, {_tag: "Exit", requestId: id, exit});
      if (!watching) return;
      reply(this, {_tag: "Pong"});
      const event = (type, revision) => ({type, revision, serverEpoch: "test", threadId: "unsent", tabId: "tab"});
      const values = mode === "resume" ? [] : [event("opened", 1)];
      if (mode !== "open") values.push(event("closed", mode === "gap" ? 3 : 2));
      reply(this, {_tag: "Chunk", requestId: "events", values});
      process.exit(0);
    });
  }
};
""")
        (self.home / "bin/node").unlink()
        program(self.home / "bin/sprite-env", "#!/bin/sh\nexit 0\n")
        script = (HERE / "sprite-t3.sh").read_text().split('if [[ "$mode" == verify ]]')[0]
        (self.home / ".sprite-name").write_text("test")
        (u / "environment-id").write_text("env")
        version = "0.1.2-nightly.20260101.1234"
        observer = self.home / ".local/bin/preview-watch"
        proof = self.home / ".t3/preview-watch.json"
        browser = 'echo ready; read -r _'
        for kind in ("managed", "temporary", "unmanaged"):
            profile = u / "server-browser/profiles/default"
            if kind == "unmanaged":
                profile = self.home / "another"
            if kind == "temporary":
                profile = "/tmp/playwright_chromiumdev_profile-AbC123"
            with subprocess.Popen(
                ["bash", "-c", '"$@"; :', "server", chrome, "-c", browser,
                 "chrome", "--headless", "--remote-debugging-pipe", f"--user-data-dir={profile}"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True,
            ) as server:
                self.assertEqual(server.stdout.readline(), b"ready\n")
                (u / "server-runtime.json").write_text(json.dumps({
                    "pid": server.pid, "port": 8081, "serverVersion": "live"}))
                def probe(command, mode, revision):
                    return subprocess.run(
                        ["bash", "-c", script + "\n" + command, "check", "stage", "test", version, "env"],
                        timeout=10, env={**os.environ, "HOME": str(self.home), "PREVIEW": mode,
                            "REVISION": str(revision), "NODE_OPTIONS": f"--require={stub}",
                            "PATH": str(self.home / "bin") + ":" + os.environ["PATH"]},
                    ).returncode
                self.assertEqual(probe("install_observer", "empty", 0), 0)
                if kind == "managed":
                    for mode, revision in (("open", 1), ("resume", 2), ("gap", 3), ("closed", 2)):
                        if mode != "resume":
                            proof.unlink(missing_ok=True)
                        # One observer connection, without the service's reconnect loop.
                        js = observer.read_text().split("<<'JS'\n")[1].split("\nJS\n")[0]
                        self.assertEqual(probe("node --input-type=module - watch <<'JS'\n" + js + "\nJS", mode, 0), 0)
                        self.assertEqual(probe("idle", mode, revision) == 0, mode in ("closed", "resume"))
                    for mode in ("restart", "error"):
                        self.assertNotEqual(probe("idle", mode, 2), 0)
                    self.assertNotEqual(probe("idle", "new-open", 3), 0)
                self.assertEqual(probe("idle", "empty", 0) == 0, kind != "unmanaged")
                if kind == "managed":
                    self.assertNotEqual(probe("idle", "work", 0), 0)
                    with sqlite3.connect(u / "statev2.sqlite") as db:
                        db.execute("delete from orchestration_v2_projection_runs")
                server.stdin.close()

    def test_busy_locked_and_leased(self):
        code, calls = self.nightly("team-a", STAGE="staged", ACTIVITY="busy")
        self.assertNotEqual(code, 0)
        self.assertNotIn("apply", calls)
        with (self.cfg / "team-a.maintenance.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assertEqual(self.nightly("team-a"), (75, ""))
        self.assertEqual(self.nightly("v2-release-0123456789abcdef"), (1, ""))


if __name__ == "__main__":
    os.chdir(HERE)
    unittest.main()
