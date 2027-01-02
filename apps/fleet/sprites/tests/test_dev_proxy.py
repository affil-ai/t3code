"""Loopback only, with a private HOME, pnpm stand-in and synthetic memory pressure."""
import concurrent.futures
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fakes import HERE, program  # noqa: E402

PROXY = HERE / "dev-proxy.mjs"
# Never create a cgroup or a systemd scope on the test machine.
BOOT = r'''
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { serve } from "./dev-proxy.mjs";
const { existsSync, readFileSync } = fs;
fs.existsSync = p => !p.startsWith("/sys/") && !p.startsWith("/run/") && existsSync(p);
fs.readFileSync = (p, ...args) => {
  if (p.endsWith("/status") && existsSync(process.env.HOME + "/pressure")) return "VmRSS: 1700000 kB";
  return readFileSync(p, ...args);
};
syncBuiltinESMExports();
console.log(await serve({host:"127.0.0.1", port:0, idleMs:Number(process.argv[1])}));
'''

PNPM = r'''#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http'), cp = require('node:child_process');
const e = process.env;
const worker = cp.spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
                         { detached: true, stdio: 'ignore' });
fs.appendFileSync(e.HOME+"/launches", process.pid+"\n");
const server = http.createServer((req,res)=>{
  let body="";
  req.on("data", data=>body+=data);
  req.on("end",()=>res.end(JSON.stringify({
    pid: process.pid, worker: worker.pid, args: process.argv.slice(2), dir: process.cwd(),
    path: req.url, body, options: e.NODE_OPTIONS, leaked: !!e.TEST_PRIVATE_TOKEN,
    urls: [e.CONVEX_URL,e.NEXT_PUBLIC_CONVEX_URL,e.EXAMPLE_API_URL],
    sites: [e.NEXT_PUBLIC_CONVEX_SITE_URL,e.CONVEX_SITE_URL,e.EXAMPLE_SITE_URL],
    deployment: e.CONVEX_DEPLOYMENT
  })));
});
server.on('upgrade', (req,socket,head)=>{
  socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  socket.write(head);
  socket.pipe(socket);
});
server.listen(Number(e.PORT), '127.0.0.1');
'''


class Proxy(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.env = dict(HOME=str(self.home), PATH=f"{self.home}/bin:{os.environ['PATH']}",
                        TEST_PRIVATE_TOKEN="hidden", CONVEX_URL="untrusted")
        program(self.home / "bin/pnpm", PNPM)
        self.app = self.home / "app with space"
        self.app.mkdir()
        (self.app / "package.json").write_text("{}")

    def boot(self, idle=60000):
        p = subprocess.Popen(["node", "--input-type=module", "-e", BOOT, str(idle)], cwd=HERE,
                             env=self.env, text=True, stdout=subprocess.PIPE)
        def cleanup():
            p.terminate()
            p.wait(timeout=8)
            p.stdout.close()
        self.addCleanup(cleanup)
        self.port = int(p.stdout.readline())
        return p

    def cli(self, *args, fail=False):
        out = subprocess.run(["node", PROXY, *args], env=self.env, capture_output=True, text=True, timeout=12)
        if fail:
            self.assertNotEqual(out.returncode, 0)
            return
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def request(self, status=200):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=6)
        try:
            conn.request("POST", "/stop?x=1", "hello")
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            data = response.read()
            return json.loads(data) if status == 200 else data
        finally:
            conn.close()
    def upgrade(self):
        ws = self.enterContext(socket.create_connection(("127.0.0.1", self.port), timeout=6))
        ws.sendall(b"GET /_next/webpack-hmr HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
        return ws

    def assert_gone(self, pid):
        try:
            self.assertEqual(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0], "Z")
        except FileNotFoundError:
            pass

    def test_selection_is_local_cold_and_exclusive(self):
        program(self.home / ".local/bin/app-preview-target", """#!/usr/bin/python3 -I
import json, sys
assert sys.argv[1] == 'environment'
url = sys.argv[2]
print(json.dumps({'EXAMPLE_API_URL': url, 'EXAMPLE_SITE_URL': url.replace('.cloud', '.site')}))
""")
        self.boot()
        self.assertEqual(self.request(503), b"Preview unavailable\n")
        self.assertEqual((self.home / ".local/state/dev-proxy/control.sock").stat().st_mode & 0o777, 0o600)
        self.cli("select", "relative", fail=True)
        self.cli("select", self.app, "--", "anything", fail=True)
        self.cli("select", self.app, "--convex-url", "https://example.org", fail=True)
        url = "https://dev-example-123.convex.cloud"
        state = self.cli("select", self.app, "--convex-url", url)
        self.assertNotIn(url, str(state))
        self.assertFalse(state["running"])
        self.assertFalse((self.home / "launches").exists())
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: self.request(), range(4)))
        first = results[0]
        self.assertEqual(results, [first] * 4)
        self.assertEqual((self.home / "launches").read_text().splitlines(), [str(first["pid"])])
        self.assertFalse(first["leaked"])
        self.assertEqual(first["urls"], [url] * 3)
        self.assertEqual(first["sites"], [url.replace(".cloud", ".site")] * 3)
        self.assertEqual(first["deployment"], "dev:dev-example-123")
        self.assertEqual(first["path"], "/stop?x=1")
        self.assertEqual(first["body"], "hello")
        self.assertEqual(first["args"][:-1], ["exec", "next", "dev", "--turbopack", "--hostname", "127.0.0.1", "--port"])
        self.assertEqual(first["options"], "--max-old-space-size=3072")
        self.assertEqual(self.cli("status")["pid"], first["pid"])
        other = self.home / "other"
        other.mkdir()
        (other / "package.json").write_text("{}")
        (other / ".next").mkdir()
        build = other / ".next/BUILD_ID"
        build.write_text("verified-build")
        self.assertFalse(self.cli("select", other, "--start")["running"])
        self.assert_gone(first["pid"])
        self.assert_gone(first["worker"])
        start = self.request()
        self.assertEqual(start["dir"], str(other))
        self.assertEqual(start["args"][:4], ["exec", "next", "start", "--hostname"])
        self.assertEqual(start["options"], "--max-old-space-size=2048")
        self.assertEqual(self.cli("evict")["dir"], str(other))
        self.assert_gone(start["worker"])
        build.write_text("new-build")
        self.request(503)
        self.assertIsNone(self.cli("stop")["dir"])
        self.request(503)

    def test_failed_launch_is_recoverable_and_private(self):
        self.boot()
        self.cli("select", self.app)
        program(self.home / "bin/pnpm", "#!/bin/sh\necho sensitive-data >&2\nexit 1\n")
        self.assertEqual(self.request(503), b"Preview unavailable\n")
        self.assertFalse(self.cli("status")["running"])
        program(self.home / "bin/pnpm", PNPM)
        self.assertEqual(self.request()["dir"], str(self.app))

    def test_hmr_cannot_prevent_idle_or_reawaken_child(self):
        self.boot(idle=1500)
        self.cli("select", self.app)
        first = self.request()
        ws = self.upgrade()
        self.assertIn(b"101 Switching", ws.recv(4096))
        ws.sendall(b"hmr")
        self.assertEqual(ws.recv(3), b"hmr")
        self.assertEqual(ws.recv(1), b"")
        self.assertFalse(self.cli("status")["running"])
        self.assert_gone(first["worker"])
        self.assertEqual(self.upgrade().recv(1), b"")
        self.assertFalse(self.cli("status")["running"])
        self.assertNotEqual(self.request()["pid"], first["pid"])

    def test_combined_rss_evicts_and_crash_recovery_is_cold(self):
        proxy = self.boot()
        self.cli("select", self.app)
        self.request()
        ws = self.upgrade()
        self.assertIn(b"101 Switching", ws.recv(4096))
        (self.home / "pressure").touch()
        self.assertEqual(ws.recv(1), b"")
        self.assertFalse(self.cli("status")["running"])
        (self.home / "pressure").unlink()
        old = self.request()
        proxy.kill()
        proxy.wait(timeout=5)
        self.boot()
        self.assertIsNone(self.cli("status")["dir"])
        self.assert_gone(old["pid"])
        self.assert_gone(old["worker"])


if __name__ == "__main__":
    unittest.main()
