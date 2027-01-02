"""Memory guard against synthetic /proc data. No host process receives a signal."""
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fakes import HERE, program  # noqa: E402


class MemoryGuard(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.state = self.home / ".local/state/dev-proxy"
        self.state.mkdir(parents=True)
        self.enterContext(socket.socket(socket.AF_UNIX)).bind(str(self.state / "control.sock"))
        self.guard = (HERE / "sprite-memguard.sh").read_text()
        self.env = {"HOME": str(self.home), "PATH": f"{self.home}/bin:/usr/bin:/bin"}
        self.log = self.home / "actions"

    def test_stages_reset_after_recovery_and_preserve_compiler_guard(self):
        # Replace all process enumeration and signal delivery. Only the real pressure loop runs.
        program(self.home / "bin/sprite-env", "#!/bin/sh\necho cluster_id\n")
        program(self.home / "bin/node", '#!/bin/sh\necho "$2" >> "$HOME/actions"\n')
        program(self.home / "bin/python3", '#!/bin/sh\necho orphans >> "$HOME/actions"\n')
        harness = r'''
turn=0
sleep() {
  if [[ "$1" == 3 ]]; then ((++turn <= 5)); fi
}
kill() { echo "compiler $*" >> "$HOME/actions"; }
ps() { if [[ "$turn" == 1 ]]; then echo '4321 tsc'; echo '120 turbo'; echo '543 next-server'; fi; }
awk() {
  if [[ "$1" == *MemAvailable* ]]; then
    case "$turn" in
      1|3|4|5) echo '200 15000 16000' ;;
      2) echo '200 500 16000' ;; # v2 ballooning, not pressure
    esac
  else /usr/bin/awk "$@"; fi
}
'''
        subprocess.run(["bash"], input=harness + self.guard, env=self.env, check=True,
                       text=True, timeout=5)
        self.assertEqual(self.log.read_text().splitlines(), ["compiler -9 4321 120", "evict", "orphans"])
        self.assertEqual((self.home / "memguard.log").read_text().count("evicting preview"), 1)

    def test_only_owned_orphans(self):
        # Exercise the installed classifier with isolated pidfds and process records.
        script = self.guard.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
        script = script.replace('pathlib.Path("/proc")', '(home / "proc")')
        mocks = '''
import os, signal
os.pidfd_open = lambda pid: pid
os.close = lambda fd: None
signal.pidfd_send_signal = lambda fd, sig: print(fd)
'''
        owner = "01234567-1234-1234-1234-123456789abc"
        (self.state / "owner").write_text(owner)
        tools = self.home / ".t3/tools/chrome-headless-shell/linux64/1"
        tools.mkdir(parents=True)
        node = self.home / "node"
        chrome = tools / "chrome-headless-shell"
        profile = self.home / ".t3/userdata/server-browser/profiles/ok"
        browser = ["--headless", "--remote-debugging-pipe", f"--user-data-dir={profile}"]

        def process(pid, exe, parent=1, args=(), tag="", tty=0):
            root = self.home / "proc" / str(pid)
            root.mkdir(parents=True)
            exe.touch()
            (root / "exe").symlink_to(exe)
            (root / "stat").write_text(f"{pid} (name) S {parent} 1 1 {tty}")
            (root / "cmdline").write_bytes("\0".join(args).encode())
            (root / "environ").write_bytes(f"SPRITE_DEV_OWNER={tag}\0".encode())

        process(101, node, tag=owner)
        process(102, node, args=["next-server"])
        process(103, node, tag=owner, parent=90)
        process(104, node, tag=owner, tty=2)
        process(201, chrome, args=browser)
        process(202, chrome, args=browser, parent=99)
        process(203, chrome, args=browser + ["--remote-debugging-port=8080"])
        process(204, chrome, args=browser[:2] + ["--user-data-dir=/tmp/unknown"])
        process(205, self.home / "chrome-headless-shell", args=browser)
        process(206, chrome, args=browser[1:])
        out = subprocess.run(["python3", "-I", "-"], input=mocks + script, text=True, env=self.env,
                             capture_output=True, check=True, timeout=5)
        self.assertEqual(sorted(out.stdout.splitlines()), ["101", "201"])


if __name__ == "__main__":
    unittest.main()
