"""Offline preview lifecycle, including the archive actually handed to the driver."""
import base64
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from datetime import datetime
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parents[1]
spec = spec_from_loader("preview", SourceFileLoader("preview", str(HERE / "preview-sprite")))
preview = module_from_spec(spec)
spec.loader.exec_module(preview)
URL = "https://demo-development-1.convex.cloud"


def payload(files=None, **changes):
    return json.dumps(dict({"app": "apps/site", "sha": "a" * 40, "files": files or {}, "convex": URL},
                           **changes)).encode()


class Preview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.base = self.root / "base.tar"
        with tarfile.open(self.base, "w") as tar:
            for path in ("apps/site/src/index.ts", "apps/site/src/delete.ts", "packages/lib/index.ts",
                         "apps/site/.env.local", "apps/site/private.key", "apps/site/infra/rules",
                         "apps/other/src/index.ts", ".git/config", "../outside", "apps/site/link.ts"):
                item = tarfile.TarInfo(path)
                if path.endswith("link.ts"):
                    item.type, item.linkname = tarfile.SYMTYPE, "../../outside"
                else:
                    item.size = 4
                tar.addfile(item, io.BytesIO(b"base"))
        self.policy = self.root / "preview-policy"
        self.policy.write_text('#!/bin/sh\n[ "$1" = apps/site ] && [ "$2" = ' + URL + ' ] && echo \'{"env":{},"include":[]}\'\n')
        self.policy.chmod(0o700)
        self.machine = None
        self.parts = []
        self.calls = []
        self.now = 2_000_000_000
        self.start_patch(patch.object(preview, "LEASES", self.root))
        self.start_patch(patch.object(preview, "api", side_effect=self.api))
        self.start_patch(patch.object(preview, "snapshot", return_value=self.base))
        self.start_patch(patch.object(preview.time, "time", side_effect=lambda: self.now))
        self.start_patch(patch.dict(os.environ, {"T3CODE_THREAD_ID": "broker:origin:owner"}))
        preview.fleet.cache_clear()
        self.addCleanup(preview.fleet.cache_clear)

    def start_patch(self, mock):
        mock.start()
        self.addCleanup(mock.stop)

    def api(self, verb, *args, **kwargs):
        self.calls.append(verb)
        if verb == "config":
            return json.dumps({"hostSuffix": ".example.test", "hooksDir": str(self.root)})
        if verb == "raw":
            if args[0] == "GET":
                return json.dumps({"status": 200, "json": self.machine} if self.machine else {"status": 404})
            self.assertEqual(args[:2], ("POST", "/v1/sprites"))
            body = json.loads(args[2])
            self.assertIs(body["config"]["auto_idle"], True)
            self.assertEqual(body["url_settings"], {"auth": "sprite"})
            self.machine = dict(body, id="lease-1", url=f'https://{kwargs["name"]}-east.example.test/')
        elif verb == "put":
            if args[1].startswith("preview-part-"):
                self.parts.append(Path(args[2]).read_bytes())
            else:
                self.assertEqual(args[1], "preview-service.sh")
        elif verb == "script":
            self.assertEqual(args[1].name, "sprite-node.sh")
        elif verb == "run":
            if " init " in args[1]:
                self.assertIn("NEXT_PUBLIC_CONVEX_URL=" + URL, args[1])
                return "started"
            self.assertIn("127.0.0.1:8080", args[1])
            return "200"
        elif verb == "expose":
            self.machine["url_settings"] = {"auth": "public"}
        elif verb == "delete":
            self.assertEqual(args[0], self.machine["name"])
            self.machine = None
        else:
            self.fail(f"unexpected provider command {verb}")
        return ""

    def create(self, raw=None):
        return preview.create(*preview.identity(), preview.request(raw or payload()))

    def test_only_sanitized_source_reaches_fresh_machine_and_owner_can_stop(self):
        result = self.create(payload({"apps/site/src/index.ts": "ZWRpdA==", "apps/site/src/delete.ts": None,
                                      "packages/lib/new.ts": "bmV3"}))
        self.assertEqual(set(result), {"url", "expiresAt"})
        self.assertEqual(result["url"] + "/", self.machine["url"])
        self.assertEqual(datetime.fromisoformat(result["expiresAt"]).timestamp(), self.now + 10800)
        with tarfile.open(fileobj=io.BytesIO(base64.b64decode(b"".join(self.parts)))) as tar:
            self.assertEqual({m.name: tar.extractfile(m).read() for m in tar}, {
                "apps/site/src/index.ts": b"edit", "packages/lib/index.ts": b"base", "packages/lib/new.ts": b"new"})
        with patch.dict(os.environ, T3CODE_THREAD_ID="broker:origin:other"):
            preview.operate("stop", *preview.identity())
            self.assertIsNotNone(self.machine)
            with self.assertRaisesRegex(preview.Failure, "already has"):
                self.create()
        self.assertEqual(preview.operate("stop", *preview.identity()), {"verifiedAbsent": True})
        self.assertEqual(self.calls[-2:], ["delete", "raw"])
        self.assertFalse(preview.identity()[0].exists())

    def test_dev_policy_and_overlay_are_checked_even_if_client_is_bypassed(self):
        for raw in [payload(convex="https://protected.convex.cloud"), payload(app="apps/other"),
                    payload(sha="a" * 39), payload({"apps/site/../../escape.ts": None}),
                    payload({"apps/site/.env.local": None}), payload({"apps/site/notes.exe": None}),
                    payload({"apps/site/src/index.ts": "AA=="}), payload({"apps/site/src/index.ts": "%%%%"}),
                    payload({"apps/site/src/index.ts": base64.b64encode(b'password="example value"').decode()}),
                    payload({f"apps/site/{n}.ts": "" for n in range(257)}), b" " * (2 ** 20 + 1)]:
            with self.subTest(prefix=raw[:40]), self.assertRaises((preview.Failure, ValueError)):
                self.create(raw)
        self.assertNotIn("raw", self.calls)
        self.assertFalse(list(self.root.glob("*.json")))

    def test_reap_preserves_unexpired_then_verifies_identity_and_absence(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        self.create()
        self.now += 10799
        self.assertEqual(preview.main("reap"), {"reaped": 0})
        self.now += 1
        self.machine["id"] = "replacement"
        with self.assertRaises(preview.Failure):
            preview.main("reap")
        self.assertNotIn("delete", self.calls)
        self.machine["id"] = "lease-1"
        self.assertEqual(preview.main("reap"), {"reaped": 1})
        self.assertIsNone(self.machine)

    def test_failed_upload_and_unconfirmed_delete_remain_reapable(self):
        def fail(verb, *args, **kwargs):
            if verb in ("put", "delete"):
                raise subprocess.TimeoutExpired(verb, 1)
            return self.api(verb, *args, **kwargs)
        with patch.object(preview, "api", side_effect=fail), self.assertRaises(subprocess.TimeoutExpired):
            self.create()
        self.assertNotIn("expose", self.calls)
        self.assertTrue(preview.identity()[0].exists())
        self.assertTrue(preview.operate("reap", *preview.identity())["verifiedAbsent"])

    def test_reject_fork_wrong_origin_or_missing_auto_idle_before_upload(self):
        for override in ({"fork_depth": 1}, {"url": "https://unrelated.example.test"}, {"config": {}}):
            def unsafe(verb, *args, **kwargs):
                value = self.api(verb, *args, **kwargs)
                if verb == "raw" and args[0] == "POST":
                    self.machine.update(override)
                return value
            with patch.object(preview, "api", side_effect=unsafe), self.assertRaises(preview.Failure):
                self.create()
            self.assertIsNone(self.machine)
            self.assertNotIn("put", self.calls)

    def test_global_budget_includes_direct_and_pending_reservations(self):
        for owner in ("direct", "broker:a:one", "broker:b:two", "broker:c:three"):
            with patch.dict(os.environ, T3CODE_THREAD_ID=owner):
                preview.reserve(*preview.identity())
        for owner in ("direct-again", "broker:d:four"):
            with patch.dict(os.environ, T3CODE_THREAD_ID=owner), self.assertRaises(preview.Failure):
                preview.reserve(*preview.identity())

    def test_lost_create_reply_defers_cleanup_and_never_reissues_create(self):
        def lost(verb, *args, **kwargs):
            if verb == "raw" and args[0] == "POST":
                self.pending = json.loads(args[2])
                raise subprocess.TimeoutExpired("create", 90)
            return self.api(verb, *args, **kwargs)
        with patch.object(preview, "api", side_effect=lost), self.assertRaises(preview.Failure):
            self.create()
        self.assertTrue(preview.identity()[0].exists())
        self.machine = dict(self.pending, id="appeared-later")
        self.assertTrue(preview.operate("reap", *preview.identity())["verifiedAbsent"])
        self.assertIsNone(self.machine)


class Guest(unittest.TestCase):
    def test_real_driver_upload_and_service_with_offline_transport(self):
        with tempfile.TemporaryDirectory() as d:
            home = Path(d)
            guest = home / "guest"
            cfg = home / ".config/sprites"
            cfg.mkdir(parents=True)
            (cfg / "api-v2.json").write_text('{"beta":"test"}')
            transport = home / "offline.mjs"
            transport.write_text("""
import {spawnSync} from 'node:child_process';
export default () => ({
  exec({script, stdin}) {
    const cwd = process.env.HOME + '/guest';
    const env = {HOME:cwd, PATH:cwd + '/bin:/usr/bin:/bin', SHOULD_NOT_REACH_NEXT:'1'};
    const result = spawnSync('bash', ['-c', script], {cwd, env, input:stdin ?? '', encoding:'utf8'});
    return {status: result.status === 0 ? 200 : 500, output:result.stdout};
  }
});
""")
            (cfg / "fleet.json").write_text(json.dumps({"apiTransport": str(transport)}))

            def stub(path, body):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("#!/bin/bash\nset -eu\n" + body + "\n")
                path.chmod(0o700)
            stub(guest / "bin/node", 'echo pnpm@11.4.0')
            stub(guest / "bin/npm", '[[ "$*" == *"--ignore-scripts"* ]]')
            stub(guest / "bin/sprite-env", '''
[[ "$1 $2 $3" == "services create http" && "$*" == *"--http-port 8080"* ]]
"$5" "$7"''')
            stub(guest / "bin/curl", 'test -f "$HOME/launched" && echo 200')
            stub(guest / "tools/node_modules/.bin/pnpm", '''
[[ "$*" == *"--frozen-lockfile"* && "$*" == *"--ignore-scripts"* ]]
mkdir -p apps/site/node_modules/.bin
cp "$HOME/bin/fake-next" apps/site/node_modules/.bin/next''')
            stub(guest / "bin/fake-next", '''
[[ -z "${SHOULD_NOT_REACH_NEXT-}" && "$NEXT_PUBLIC_CONVEX_URL" == "https://demo-development-1.convex.cloud" ]]
[[ "$1" == dev && "$*" == *"--port 8080"* ]]
touch "$HOME/launched"''')
            archive = home / "test.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                item = tarfile.TarInfo("apps/site/package.json")
                item.size = 2
                tar.addfile(item, io.BytesIO(b"{}"))
            with patch.object(preview, "CFG", cfg), patch.dict(preview.ENV, HOME=d):
                preview.start("v2-preview-test", archive, "apps/site", "https://v2-preview-test.example.test",
                              ["NEXT_PUBLIC_CONVEX_URL=" + URL])
            self.assertTrue((guest / "launched").exists())
            self.assertFalse(list(guest.glob("preview-part-*")))
