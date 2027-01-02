"""A whole fleet in a throwaway folder: the local example driver, a machine image made of stand-ins
for the platform's tools, and stand-ins for this machine's curl, t3 and npm plus its T3 server. The
fleet scripts under test are the real ones. Nothing leaves the folder but loopback requests."""

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
VERSION = "0.1.2-nightly.20260101.7"
SUFFIX = ".machines.example"

# The platform's service manager and T3, as the scripts inside a machine see them.
GUEST = r'''#!/usr/bin/python3 -I
import fcntl, json, os, shutil, signal, subprocess, sys, uuid
from pathlib import Path
home = Path(os.environ["HOME"]); tool = Path(sys.argv[0]).name; args = sys.argv[1:]
data = home / ".t3/userdata"; runtime = data / "server-runtime.json"; projects = data / "statev2.sqlite"
version = (home / ".fake-version").read_text().strip()

def option(name):
    return args[args.index(name) + 1] if name in args else ""

def t3_pid():
    try:
        pid = json.loads(runtime.read_text())["pid"]
        return pid if str(home) in os.readlink(f"/proc/{pid}/exe") else 0
    except (OSError, ValueError):
        return 0

def start_t3():
    exe = home / ".t3/runtime/versions" / version / "t3"
    exe.parent.mkdir(parents=True, exist_ok=True); data.mkdir(parents=True, exist_ok=True)
    if not exe.exists(): shutil.copy("/bin/bash", exe)
    if not (data / "environment-id").exists(): (data / "environment-id").write_text(str(uuid.uuid4()))
    if not projects.exists(): projects.write_text("[]")
    r, w = os.pipe()  # The process holds both ends, so its read never returns.
    child = subprocess.Popen([exe, "-c", "read -r _; :"], stdin=r, stdout=-3, stderr=-3, pass_fds=(w,), start_new_session=True)
    runtime.write_text(json.dumps({"pid": child.pid, "port": 8081, "serverVersion": version}))
    return child.pid

def services():
    verb, name = args[1], args[2] if len(args) > 2 else ""
    state_file = home / ".fake-services.json"
    with open(home / ".fake-services.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(state_file.read_text()) if state_file.exists() else {}
        if verb == "list":
            print(json.dumps({"services": state})); return
        def stop():
            entry = state[name]; pid = entry.pop("pid", 0)
            if entry["home"] == str(home) and pid:  # A fork copies this file, not the processes.
                try: os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError: pass
        def start():
            entry = state[name]; entry["desired_state"] = "running"; entry["home"] = str(home)
            if name == "t3": entry["pid"] = start_t3()
            elif name == "memguard" and (home / ".lease-ram-gb").exists():
                (home / ".guard-at-start").write_text((home / ".sprite-name").read_text().strip() + ":" + (home / ".lease-ram-gb").read_text().strip())
            elif name in ("base", "install") or name.startswith("check-"):
                env = {"PATH": f"{home}/.local/bin:/usr/bin:/bin", **entry["process"]["env"]}
                entry["pid"] = subprocess.Popen(entry["process"]["argv"], env=env, cwd=home, stdin=-3, stdout=-3, stderr=-3, start_new_session=True).pid
        if verb == "create":
            if name in state: stop()  # Creating a service again replaces it.
            env = dict(pair.split("=", 1) for pair in option("--env").split(",") if pair)
            argv = args[args.index("--")+1:] if "--" in args else [a for a in (option("--cmd"), option("--args")) if a]
            state[name] = {"process": {"argv": argv, "env": env}, "home": str(home)}
            start()
        elif name not in state: sys.exit("no such service")
        elif verb == "delete": stop(); del state[name]
        elif verb == "stop": stop(); state[name]["desired_state"] = "stopped"
        elif verb == "start":
            if not (name == "t3" and t3_pid()): stop(); start()
        elif verb == "restart": stop(); start()
        else: sys.exit("unknown")
        state_file.write_text(json.dumps(state))

if tool == "sprite-env":
    if args == ["info"]: print('{"cluster_id":"local"}')
    else: services()
elif tool == "t3":
    if args == ["--version"]: print("t3 v" + version)
    elif args[:2] == ["project", "add"]:
        known = json.loads(projects.read_text())
        if any(p["workspaceRoot"] == args[-1] for p in known): sys.exit("already a project")
        projects.write_text(json.dumps(known + [{"id": str(uuid.uuid4()), "title": option("--title"), "workspaceRoot": args[-1]}]))
    else: sys.exit("unexpected t3 " + " ".join(args))
elif tool == "curl":
    up = t3_pid()
    if "%{http_code}" in args: print("200" if up else "000", end="")
    sys.exit(0 if up else 7)
elif tool == "ss": print(f'LISTEN users:(("t3",pid={t3_pid()},fd=1))')
elif tool == "df":
    print("header"); print("1000000000 90000000000 2% 1%" if "ipcent" in " ".join(args) else "80G")
elif tool == "nproc": print(os.environ.get("LOCAL_EXAMPLE_CPUS", "1"))
elif tool == "sleep":
    if args != ["infinity"]: os.execv("/bin/sleep", ["sleep", "0.05"])
# pgrep and pkill match by name and would reach real processes; npm would download. They do nothing.
'''

HOST = r'''#!/usr/bin/python3 -I
import json, os, sys, time
from pathlib import Path
tool = Path(sys.argv[0]).name; args = sys.argv[1:]
fleet = Path(os.environ["FAKE_FLEET"]); suffix = os.environ["FAKE_SUFFIX"]
links = fleet / "links.json"
def machine(url):
    host, _, path = url.removeprefix("https://").partition("/")
    assert host.endswith(suffix), url
    folder = fleet / "machines" / host.removesuffix(suffix)
    return folder / "home", path, folder.exists() and json.loads((folder / "machine.json").read_text())["public"]
if tool == "curl":
    url = next(a for a in args if a.startswith("https://"))
    home, path, public = machine(url)
    kind, _, key = path.partition("/")
    def secret(name): return public and (home / name).exists() and (home / name).read_text().strip() == key and key != ""
    ok, out = False, ""
    if kind == "health":
        try: ok = public and str(home) in os.readlink("/proc/%d/exe" % json.loads((home / ".t3/userdata/server-runtime.json").read_text())["pid"])
        except OSError: pass
    elif kind == "__hold": ok = secret(".hold-key"); time.sleep(0.5)
    elif kind == "__status": ok = secret(".hold-key"); out = (home / "install.log").read_text() if ok and (home / "install.log").exists() else ""
    elif kind == "__pair": ok = secret(".hold-key"); out = "code" if ok else ""
    elif kind == "__oneshot" and secret(".oneshot-nonce"):
        ok = True; body = Path(args[args.index("--data-binary") + 1][1:]).read_bytes()
        (home / ".oneshot-nonce").unlink(); (home / ".drop").mkdir(exist_ok=True)
        (home / ".drop/part").write_bytes(body); (home / ".drop/part").rename(home / ".drop/bundle.tgz")
    if "%{http_code}" in args: print(200 if ok else 404, end="")
    else: print(out)
    sys.exit(0 if ok or "%{http_code}" in args else 22)
elif tool == "npm": print(os.environ.get("FAKE_NIGHTLY", ""))
elif tool == "t3":
    known = json.loads(links.read_text()) if links.exists() else []
    if args[:2] == ["environment", "list"]: print(json.dumps(known))
    elif args[:2] == ["environment", "link"]:
        url, code = sys.stdin.read().split(); assert code == "code"
        known.append({"environmentId": (machine(url)[0] / ".t3/userdata/environment-id").read_text(), "urls": [url + "/"]})
        links.write_text(json.dumps(known))
    elif args[:2] == ["environment", "unlink"]: links.write_text(json.dumps([e for e in known if e["environmentId"] != args[-1]]))
    elif args[:3] == ["auth", "session", "issue"]:
        assert args[args.index("--scope") + 1] == "orchestration:read" and args[args.index("--subject") + 1] == "mcp-client"; print("read-only.token")
    else: sys.exit("unexpected t3 " + " ".join(args))
elif tool == "sleep": os.execv("/bin/sleep", ["sleep", "0.05"])
'''


def program(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


class T3Server:
    """The two T3 tools the fleet calls, over MCP, for whichever machine the call names."""

    def __init__(self, fleet):
        self.busy = set()
        self.updated = "2020-01-01T00:00:00Z"
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                if self.path != "/mcp" or self.headers["authorization"] != "Bearer read-only.token":
                    return self.reply(401, {})
                if body["method"] != "initialize" and self.headers["mcp-session-id"] != "s1":
                    return self.reply(404, {})
                if "id" not in body:
                    return self.reply(202, None)
                if body["method"] == "initialize":
                    result = {"protocolVersion": "2025-06-18", "capabilities": {}}
                else:
                    params = body["params"]
                    try:
                        result = {"structuredContent": outer.tool(fleet, params["name"], params["arguments"])}
                    except LookupError:
                        result = {"isError": True, "content": []}
                self.reply(200, {"jsonrpc": "2.0", "id": body["id"], "result": result}, body["method"] == "tools/call")

            def reply(self, status, value, stream=False):
                text = "" if value is None else json.dumps(value)
                data = (f"event: message\ndata: {text}\n\n" if stream else text).encode()
                self.send_response(status)
                self.send_header("content-type", "text/event-stream" if stream else "application/json")
                self.send_header("mcp-session-id", "s1")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tool(self, fleet, name, args):
        environment = args["environmentId"]
        if name == "t3_thread_list":
            busy = environment in self.busy
            if "statuses" in args:
                return {"threads": [{"updatedAt": self.updated}] if busy else []}
            return {"threads": [{"updatedAt": self.updated}]}
        home = fleet.home_of(environment)
        return {"projects": json.loads((home / ".t3/userdata/statev2.sqlite").read_text())}


class Fleet:
    def __init__(self, settings=None, driver=None):
        self.tmp = Path(tempfile.mkdtemp(prefix="fleet-test-"))
        self.home = self.tmp / "operator"
        self.cfg = self.home / ".config/sprites"
        self.hooks = self.cfg / "hooks"
        self.machines = self.tmp / "machines"
        self.hooks.mkdir(parents=True)
        self.machines.mkdir()
        self.t3 = T3Server(self)
        node = shutil.which("node")
        image = self.tmp / "image"
        for tool in "sprite-env t3 curl ss df nproc sleep pgrep pkill npm".split():
            program(image / ".local/bin" / tool, GUEST)
        (image / ".fake-version").write_text(VERSION)
        (image / ".local/bin/node").symlink_to(node)
        for tool in "curl t3 npm sleep".split():
            program(self.tmp / "bin" / tool, HOST)
        (self.tmp / "bin/node").symlink_to(node)
        self.repo = self.tmp / "project.git"
        self.sha = self.make_repo()
        self.settings = {
            "template": "fleet-template",
            "autoApprovePrefix": "fleet-",
            "cpus": 2,
            "ramGiB": 4,
            "t3Bin": str(self.tmp / "bin/t3"),
            "t3Url": self.t3.url,
            "driver": str(driver or HERE / "drivers/local-example.mjs"),
            "hostSuffix": SUFFIX,
            "agentPackages": [],
            "project": {
                "repo": f"file://{self.repo}",
                "dir": "work/app",
                "title": "Example app",
                "install": 'echo installed >> "$HOME/installs"',
            },
            **(settings or {}),
        }
        self.configure()
        api = {"root": str(self.machines), "image": str(image)}
        for name in ("api.json", "api-v2.json"):
            (self.cfg / name).write_text(json.dumps(api))
        self.env = {
            "HOME": str(self.home),
            "PATH": f"{self.tmp}/bin:/usr/bin:/bin",
            "FAKE_FLEET": str(self.tmp),
            "FAKE_SUFFIX": SUFFIX,
            "FAKE_NIGHTLY": VERSION,
            "RETRIES": "2",
            "T3CODE_THREAD_ID": "thread-1",
        }

    def configure(self, **settings):
        self.settings.update(settings)
        (self.cfg / "fleet.json").write_text(json.dumps(self.settings))

    def make_repo(self):
        work = self.tmp / "seed"
        env = {"HOME": str(self.tmp), "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1"}
        identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"]

        def git(*args):
            return subprocess.check_output(["git", *identity, *args], cwd=work, env=env, text=True).strip()

        work.mkdir()
        git("init", "-q", "-b", "main")
        (work / "file").write_text("one\n")
        git("add", "file")
        git("commit", "-qm", "first")
        git("clone", "-q", "--bare", ".", str(self.repo))
        git("push", "-q", str(self.repo), "HEAD:refs/pull/7/head")
        return git("rev-parse", "HEAD")

    def run(self, command, *args, ok=True, **env):
        # Files, not pipes: a background process that outlives the command must not hold this up.
        with tempfile.TemporaryFile("w+") as out, tempfile.TemporaryFile("w+") as err:
            code = subprocess.run(
                [HERE / command, *args], env={**self.env, **env}, stdout=out, stderr=err,
                stdin=subprocess.DEVNULL, timeout=110,
            ).returncode
            out.seek(0), err.seek(0)
            result = subprocess.CompletedProcess(args, code, out.read(), err.read())
        if ok is not None and (result.returncode == 0) != ok:
            raise AssertionError(f"{command} {args}: {result.returncode}\n{result.stdout}\n{result.stderr}")
        return result

    def lease(self, *args, ok=True, **env):
        result = self.run("release-sprite", *args, ok=ok, **env)
        return json.loads(result.stdout) if ok else result

    def hook(self, name, text):
        program(self.hooks / name, "#!/usr/bin/env bash\nset -eu\n" + text)

    def machine(self, name):
        return json.loads((self.machines / name / "machine.json").read_text())

    def guest(self, name, file):
        return (self.machines / name / "home" / file).read_text().strip()

    def environment(self, name):
        return self.guest(name, ".t3/userdata/environment-id")

    def home_of(self, environment):
        for file in self.machines.glob("*/home/.t3/userdata/environment-id"):
            if file.read_text() == environment:
                return file.parents[2]
        raise LookupError(environment)

    def registry(self):
        file = self.cfg / "registry.tsv"
        rows = [line.split("\t") for line in file.read_text().splitlines()] if file.exists() else []
        return {row[0]: row[1:] for row in rows}

    def close(self):
        self.t3.server.shutdown()
        # Only processes that run from, or in, this fleet's own folder, also when it is deleted.
        for proc in Path("/proc").glob("[0-9]*"):
            for link in ("exe", "cwd"):
                try:
                    if os.readlink(proc / link).startswith(f"{self.tmp}/"):
                        os.kill(int(proc.name), signal.SIGKILL)
                        break
                except OSError:
                    pass
        shutil.rmtree(self.tmp, ignore_errors=True)


if sys.version_info < (3, 9):
    raise SystemExit("Python 3.9 or newer is needed")
