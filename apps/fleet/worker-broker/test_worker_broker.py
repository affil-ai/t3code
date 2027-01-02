"""Offline tests for the worker broker and the worker client, with fakes for the Sprite front proxy,
remote exec, T3 and the worker runner. Every name, host and id is made up. Nothing here leaves
loopback, calls a provider API or reads this machine's own settings, leases or T3 server.

  python3 -I -B -m unittest discover -s apps/fleet/worker-broker -p 'test_*.py'
"""

import hashlib
import http.server
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import types
import unittest
from unittest import mock
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name, file):
    spec = spec_from_loader(name, SourceFileLoader(name, str(HERE / file)))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


wb = load("worker_broker", "worker-broker")
client = load("worker_client", "worker")

SETTINGS = {
    "permanentPrefix": "member-",
    "workerPrefix": "temp-",
    "reservedNames": ["base-template", "member-template"],
    "hostPatterns": ["{name}-*.machines.example"],
    "profileSpaceGiB": {"check": 8, "qa": 10, "gate": 12, "release": 4},
    "defaultProfile": "check",
    "profiles": ["check", "qa", "release"],
    "deniedRunArguments": {"scripts/full-verify": "Use gate for verification"},
    "hostLabel": "Test host",
    "t3Url": "http://127.0.0.1:1",
    "t3Login": "/nonexistent/t3-login",
}
CLIENT = wb.client_config({**wb.DEFAULTS, **SETTINGS})
WORKER_NAME = "temp-0123456789abcdef"

ENV_A = "11111111-1111-4111-8111-111111111111"
ENV_B = "22222222-2222-4222-8222-222222222222"
WORKER_ENV = "33333333-3333-4333-8333-333333333333"
SHA = "a" * 40
T1 = "thread:delegated-task:command%3Amcp%3Aone"
T2 = "mcp:launch:two"
T3B = "mcp:launch:three"


class Fake:
    """Stands in for the Live dependencies."""

    def __init__(self):
        self.t = 1_800_000_000.0
        self.outboxes = {}
        self.client_roots = {}
        self.puts = []
        self.put_fail = 0
        self.running = set()
        self.t3_down = False
        self.leases = {}
        self.fly_leases = 0
        self.calls = []
        self.remote = []
        self.links = {}
        self.unlink_fail = 0
        self.release_hook = None
        self.run_exit = 0
        self.lock = threading.Lock()
        self.active = {}
        self.overlap = []
        self.inflight = 0
        self.peak = 0

    def now(self):
        return self.t

    def fetch_outbox(self, sprite):
        if sprite.name in self.client_roots:
            path = self.client_roots[sprite.name] / "outbox.json"
            return path.read_bytes() if path.exists() else None
        value = self.outboxes.get(sprite.name)
        if isinstance(value, Exception):
            raise value
        return value

    def put(self, sprite, rel, text):
        assert re.fullmatch(r"inbox/[0-9a-f]{32}\.json|pair-[0-9a-f]{16}", rel), rel
        if self.put_fail:
            self.put_fail -= 1
            raise OSError("put failed")
        self.puts.append((sprite.name, rel, text))
        if sprite.name in self.client_roots:
            target = self.client_roots[sprite.name] / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text)

    def run_remote(self, sprite, script):
        self.remote.append((sprite.name, script))
        env = re.findall(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", script)[0]
        if "environment link" in script:
            self.links.setdefault(sprite.name, set()).add(env)
            return "linked\n"
        if self.unlink_fail:
            self.unlink_fail -= 1
            return "still-linked\n"
        self.links.get(sprite.name, set()).discard(env)
        return "unlinked\n"

    def pair_code(self, worker, host):
        return "PAIRcode_123"

    def thread_running(self, env, thread):
        return None if self.t3_down else (env, thread) in self.running

    def release_sprite(self, owner, args, timeout):
        with self.lock:
            self.calls.append((owner, list(args)))
            self.active[owner] = self.active.get(owner, 0) + 1
            if self.active[owner] > 1:
                self.overlap.append(owner)
            self.inflight += 1
            self.peak = max(self.peak, self.inflight)
        try:
            if self.release_hook:
                return self.release_hook(owner, args)
            return self.default(owner, args)
        finally:
            with self.lock:
                self.active[owner] -= 1
                self.inflight -= 1

    def default(self, owner, args):
        action = args[0]
        if action in ("acquire", "resize"):
            lease = self.leases.get(owner)
            if lease is None:
                if action == "resize":
                    return 1, "", "Acquire a worker first"
                name = "temp-" + secrets.token_hex(8)
                lease = {"name": name, "phase": "ready", "profile": args[1], "host": name + "-x1.machines.example",
                         "environmentId": WORKER_ENV, "projectId": "proj-1", "owner": "x"}
                self.leases[owner] = lease
            lease["profile"] = args[1]
            return 0, json.dumps(lease), "Preparing\n"
        if action == "release":
            lease = self.leases.pop(owner, None)
            if lease:
                return 0, json.dumps({"name": lease["name"], "phase": "absent", "verifiedAbsent": True}), ""
            return 0, json.dumps({"phase": "absent", "verifiedAbsent": True}), ""
        if owner not in self.leases:
            return 1, "", "Run release-sprite acquire first"
        result = {"sha": SHA, "job": "j" * 16, "stage": "done", "exit": self.run_exit, "totalSeconds": 5,
                  "checkout": "/home/sprite/release-jobs/x/src"}
        return self.run_exit, json.dumps(result), ""

    def lease_exists(self, owner):
        return owner in self.leases

    def lease_count(self):
        return len(self.leases) + self.fly_leases


SPRITE_A = wb.Sprite("member-a", "member-a-x1.machines.example", ENV_A, "proj-a")
SPRITE_B = wb.Sprite("member-b", "member-b-x1.machines.example", ENV_B, "proj-b")
SPRITES = [SPRITE_A, SPRITE_B]


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.fake = Fake()
        self.cfg = wb.load_config(self.root / "missing.json")
        self.cfg.update(SETTINGS, enabled=True, sprites=["member-a", "member-b"])
        self.events = []
        self.broker = self.new_broker()
        self.fake.running |= {(ENV_A, T1), (ENV_A, T2), (ENV_B, T3B)}

    def new_broker(self):
        broker = wb.Broker(self.cfg, self.fake, state=self.root / "state",
                           log=lambda event, **f: self.events.append((event, f)))
        self.addCleanup(broker.pool.shutdown, wait=True)
        return broker

    def request(self, action, thread=T1, **fields):
        body = {"v": 1, "id": secrets.token_hex(16), "thread": thread, "action": action,
                "createdAt": wb.iso(self.fake.t - 5)}
        body.update(fields)
        return body

    def outbox(self, sprite, *requests):
        self.fake.outboxes[sprite.name] = json.dumps({"v": 1, "requests": list(requests)}).encode()

    def tick(self):
        self.broker.tick(SPRITES, wait=True)

    def answer(self, sprite, rid):
        found = [json.loads(t) for s, r, t in self.fake.puts if s == sprite.name and r == f"inbox/{rid}.json"]
        return found[-1] if found else None

    def owners(self):
        return self.broker.owners()


class TestHappyPath(Base):
    def test_acquire_run_release_with_link(self):
        acquire = self.request("acquire", profile="check", link=True)
        self.outbox(SPRITE_A, acquire)
        self.tick()
        got = self.answer(SPRITE_A, acquire["id"])
        self.assertEqual(got["state"], "done")
        self.assertEqual(self.fake.calls, [(f"broker:{ENV_A}:{T1}", ["acquire", "check"])])
        self.assertTrue(got["worker"]["linked"])
        self.assertEqual(got["worker"]["environmentId"], WORKER_ENV)
        self.assertIn(WORKER_ENV, self.fake.links["member-a"])
        # The pairing code travels only in the copied file, never in a command.
        self.assertTrue(any("PAIRcode_123" in t for s, r, t in self.fake.puts if r.startswith("pair-")))
        self.assertFalse(any("PAIRcode_123" in script for _, script in self.fake.remote))

        run = self.request("run", sha=SHA, argv=["pnpm", "--filter", "@repo/x", "typecheck"])
        self.fake.run_exit = 2
        self.outbox(SPRITE_A, run)
        self.tick()
        got = self.answer(SPRITE_A, run["id"])
        self.assertEqual(got["state"], "done")
        self.assertEqual(got["result"]["exit"], 2)
        self.assertEqual(self.fake.calls[-1][1], ["run", SHA, "--", "pnpm", "--filter", "@repo/x", "typecheck"])

        release = self.request("release")
        self.outbox(SPRITE_A, release)
        self.tick()
        got = self.answer(SPRITE_A, release["id"])
        self.assertTrue(got["result"]["verifiedAbsent"])
        self.assertIsNone(got["worker"])
        self.assertEqual(self.owners(), {})
        self.assertNotIn(WORKER_ENV, self.fake.links["member-a"])

    def test_accepted_answer_before_final(self):
        acquire = self.request("acquire", profile="qa")
        self.outbox(SPRITE_A, acquire)
        self.tick()
        states = [json.loads(t)["state"] for s, r, t in self.fake.puts if r == f"inbox/{acquire['id']}.json"]
        self.assertEqual(states, ["accepted", "done"])

    def test_same_request_runs_once_and_redelivery_is_bounded(self):
        acquire = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, acquire)
        for _ in range(8):
            self.tick()
            self.fake.t += wb.REDELIVER_SECONDS + 1
        self.assertEqual(len(self.fake.calls), 1)
        finals = [t for s, r, t in self.fake.puts if r == f"inbox/{acquire['id']}.json" and '"done"' in t]
        self.assertLessEqual(len(finals), wb.MAX_REDELIVERIES)


class TestOwnership(Base):
    def test_environment_comes_from_transport_not_the_body(self):
        req = self.request("acquire", profile="check", environmentId=ENV_B, owner=f"broker:{ENV_B}:{T3B}")
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertEqual(self.fake.calls[0][0], f"broker:{ENV_A}:{T1}")

    def test_replay_from_another_sprite_is_refused_and_not_run(self):
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.tick()
        self.fake.running.add((ENV_B, T1))
        self.outbox(SPRITE_B, req)
        self.tick()
        self.tick()
        self.assertEqual(len(self.fake.calls), 1)
        refused = self.answer(SPRITE_B, req["id"])
        self.assertEqual(refused["state"], "refused")
        self.assertIn("another owner", refused["error"])
        self.assertEqual(self.answer(SPRITE_A, req["id"])["state"], "done")
        self.assertEqual(len([e for e in self.events if e[0] == "replay-refused"]), 1)

    def test_altered_replay_on_same_sprite_never_overwrites_the_answer(self):
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.tick()
        puts = len(self.fake.puts)
        forged = dict(req, thread=T2)
        self.outbox(SPRITE_A, forged)
        self.tick()
        self.assertEqual(len(self.fake.calls), 1)
        self.assertEqual(len(self.fake.puts), puts)

    def test_thread_running_elsewhere_is_refused(self):
        req = self.request("acquire", T3B, profile="check")  # T3B runs on Sprite B, not A
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertIsNone(self.answer(SPRITE_A, req["id"]))  # young: wait, the thread may be starting
        self.fake.t += self.cfg["maxRequestAgeSeconds"] / 2
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["error"], "Thread is not running on this Sprite")
        self.assertEqual(self.fake.calls, [])

    def test_unverifiable_thread_is_refused_not_trusted(self):
        self.fake.t3_down = True
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.fake.t += self.cfg["maxRequestAgeSeconds"] / 2
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["error"], "Thread could not be verified")
        self.assertEqual(self.fake.calls, [])

    def test_failed_thread_check_is_logged_and_never_served(self):
        def check(env, thread):
            raise wb.T3Error("T3 refused the login; renew it")

        self.fake.thread_running = check
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.fake.t += self.cfg["maxRequestAgeSeconds"] / 2
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["error"], "Thread could not be verified")
        self.assertEqual(self.fake.calls, [])
        self.assertIn(("thread-check-failed", {"sprite": "member-a", "id": req["id"],
                                               "error": "T3 refused the login; renew it"}), self.events)

    def test_release_acts_only_on_own_lease(self):
        self.outbox(SPRITE_A, self.request("acquire", T1, profile="check"))
        self.tick()
        self.cfg["maxLeasesPerEnvironment"] = 2
        release = self.request("release", T2)
        self.outbox(SPRITE_A, release)
        self.tick()
        self.assertEqual(self.fake.calls[-1], (f"broker:{ENV_A}:{T2}", ["release"]))
        self.assertIn(f"broker:{ENV_A}:{T1}", self.fake.leases)


class TestValidation(Base):
    def refused(self, req):
        self.outbox(SPRITE_A, req)
        self.tick()
        got = self.answer(SPRITE_A, req["id"])
        self.assertEqual(got["state"], "refused", got)
        self.assertEqual(self.fake.calls, [])
        return got["error"]

    def test_shapes(self):
        cases = [
            (self.request("acquire", profile="gate"), "Profile not allowed for Sprites"),
            (self.request("acquire", profile="huge"), "Unknown profile"),
            (self.request("explode"), "Unknown action"),
            (self.request("run", sha="abc", argv=["x"]), "SHA must be a full pushed commit"),
            (self.request("run", sha=SHA, argv=["a\nb"]), "Invalid command argument"),
            (self.request("run", sha=SHA, argv=[]), "Invalid command"),
            (self.request("run", sha=SHA, argv=["x"] * 65), "Invalid command"),
            (self.request("run", sha=SHA, argv=["node", "scripts/full-verify"]), "Use gate for verification"),
            (self.request("gate", sha=SHA, pr="0"), "Invalid PR"),
            (self.request("acquire", profile="check", v=2), "Unsupported request version"),
            (self.request("acquire", profile="check", createdAt=wb.iso(self.fake.t - 601)), "Request expired"),
            (self.request("acquire", profile="check", createdAt=wb.iso(self.fake.t + 600)), "Request from the future"),
            (self.request("acquire", profile="check", link="yes"), "Invalid link"),
            (self.request("acquire", "bad thread!", profile="check"), "Invalid thread"),
        ]
        for req, error in cases:
            with self.subTest(error=error):
                self.assertEqual(self.refused(req), error)

    def test_bad_outboxes_run_nothing(self):
        for raw in (b"not json", json.dumps({"v": 1, "requests": [{}] * 9}).encode(), b"{" + b" " * 70000 + b"}",
                    json.dumps({"v": 9, "requests": []}).encode()):
            self.fake.outboxes["member-a"] = raw
            self.tick()
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.fake.puts, [])

    def test_request_without_valid_id_is_ignored(self):
        req = self.request("acquire", profile="check")
        req["id"] = "../../etc"
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertEqual((self.fake.calls, self.fake.puts), ([], []))


class TestBudgetAndConcurrency(Base):
    def test_per_sprite_budget(self):
        first, second = self.request("acquire", T1, profile="check"), self.request("acquire", T2, profile="check")
        self.outbox(SPRITE_A, first, second)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, first["id"])["state"], "done")
        self.assertEqual(self.answer(SPRITE_A, second["id"])["error"], "Worker budget for this Sprite is in use")
        # The owner of the lease can ask again; release-sprite returns the same lease.
        again = self.request("acquire", T1, profile="check")
        self.outbox(SPRITE_A, again)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, again["id"])["state"], "done")
        self.assertEqual(len(self.fake.leases), 1)

    def test_global_budget_counts_fly_leases_and_in_flight_acquires(self):
        self.fake.fly_leases = 2
        self.cfg["maxLeasesTotal"] = 3
        gate = threading.Event()

        def slow(owner, args):
            gate.wait(5)
            return self.fake.default(owner, args)

        self.fake.release_hook = slow
        a, b = self.request("acquire", T1, profile="check"), self.request("acquire", T3B, profile="check")
        self.outbox(SPRITE_A, a)
        self.outbox(SPRITE_B, b)
        self.broker.tick(SPRITES)  # A is in flight and reserved when B is considered
        gate.set()
        self.broker.drain()
        self.assertEqual(self.answer(SPRITE_A, a["id"])["state"], "done")
        self.assertEqual(self.answer(SPRITE_B, b["id"])["error"], "Test host worker budget is in use; try again later")

    def test_owners_run_in_parallel_and_each_owner_in_order(self):
        barrier = threading.Barrier(2, timeout=5)

        def together(owner, args):
            if args[0] == "acquire":
                barrier.wait()
            return self.fake.default(owner, args)

        self.fake.release_hook = together
        run_a = self.request("run", T1, sha=SHA, argv=["true"])
        release_a = self.request("release", T1)
        self.outbox(SPRITE_A, self.request("acquire", T1, profile="check"), run_a, release_a)
        self.outbox(SPRITE_B, self.request("acquire", T3B, profile="check"))
        self.tick()  # both acquires at once; A's later requests wait for A's acquire
        self.assertEqual(self.fake.peak, 2)
        self.tick()
        self.tick()
        a_calls = [args[0] for owner, args in self.fake.calls if owner.endswith(T1)]
        self.assertEqual(a_calls, ["acquire", "run", "release"])
        self.assertEqual(self.fake.overlap, [])

    def test_request_queued_behind_a_long_job_does_not_expire(self):
        self.fake.leases[f"broker:{ENV_A}:{T1}"] = {"name": "temp-" + "1" * 16}
        gate = threading.Event()
        self.fake.release_hook = lambda owner, args: (gate.wait(5) if args[0] == "run" else None,
                                                      self.fake.default(owner, args))[1]
        run, wait = self.request("run", sha=SHA, argv=["sleep", "1"]), self.request("wait")
        self.outbox(SPRITE_A, run, wait)
        self.broker.tick(SPRITES)  # run starts; wait is seen and queued behind it
        self.fake.t += self.cfg["maxRequestAgeSeconds"] * 3  # the job outlives the request window
        gate.set()
        self.broker.drain()
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, wait["id"])["state"], "done")
        self.assertEqual([a[0] for _, a in self.fake.calls], ["run", "wait"])


class TestFailures(Base):
    def test_release_sprite_failure_is_sanitized(self):
        self.fake.release_hook = lambda owner, args: (1, "", "Preparing\nsprite-new failed (1). see https://secret.example/x?token=abc\n")
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.tick()
        got = self.answer(SPRITE_A, req["id"])
        self.assertEqual(got["state"], "failed")
        self.assertNotIn("secret.example", got["error"])
        self.assertEqual(self.owners(), {})  # no lease, no owner entry

    def test_exception_still_answers_and_frees_the_owner(self):
        def boom(owner, args):
            raise RuntimeError("x")

        self.fake.release_hook = boom
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["error"], "Broker error (RuntimeError)")
        self.assertEqual(self.broker.busy, set())

    def test_failed_delivery_is_retried(self):
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.fake.put_fail = 2  # accepted and final both fail
        self.tick()
        self.assertIsNone(self.answer(SPRITE_A, req["id"]))
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["state"], "done")
        self.assertEqual(len(self.fake.calls), 1)

    def test_unreachable_sprite_does_not_block_others(self):
        self.fake.outboxes["member-a"] = ConnectionError("down")
        req = self.request("acquire", T3B, profile="check")
        self.outbox(SPRITE_B, req)
        self.tick()
        self.assertEqual(self.answer(SPRITE_B, req["id"])["state"], "done")
        self.assertTrue(any(e[0] == "fetch-failed" for e in self.events))

    def test_restart_answers_interrupted_requests_without_rerunning(self):
        gate = threading.Event()
        self.fake.release_hook = lambda owner, args: (gate.wait(5), self.fake.default(owner, args))[1]
        req = self.request("run", sha=SHA, argv=["true"])
        self.fake.leases[f"broker:{ENV_A}:{T1}"] = {"name": "temp-" + "0" * 16}
        self.outbox(SPRITE_A, req)
        self.broker.tick(SPRITES)
        record = self.broker.load_record(req["id"])
        self.assertEqual(record["state"], "accepted")
        # A new broker process starts while the old one is gone.
        fresh = self.new_broker()
        fresh.recover()
        gate.set()
        self.broker.drain()
        self.fake.t += 1
        fresh.tick(SPRITES, wait=True)
        self.assertEqual(len(self.fake.calls), 1)

    def test_failed_acquire_leaves_no_owner(self):
        self.fake.release_hook = lambda owner, args: (124, "", "Timed out; check worker status before retrying")
        req = self.request("acquire", profile="check")
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["state"], "failed")
        self.assertEqual(self.owners(), {})


class TestCleanup(Base):
    def acquire(self, link=True):
        self.outbox(SPRITE_A, self.request("acquire", profile="check", link=link))
        self.tick()
        self.fake.outboxes.pop("member-a")

    def test_reaped_worker_is_unlinked_and_reported_once(self):
        self.acquire()
        self.fake.leases.clear()  # the runner's reaper released the idle worker
        self.fake.unlink_fail = 1
        self.tick()
        self.assertIn(f"broker:{ENV_A}:{T1}", self.owners())  # unlink failed: kept and retried
        self.tick()
        self.tick()
        notices = [json.loads(t) for s, r, t in self.fake.puts if '"reaped"' in t]
        self.assertEqual(len(notices), 1)
        self.assertEqual(notices[0]["thread"], T1)
        self.assertEqual(self.owners(), {})
        self.assertNotIn(WORKER_ENV, self.fake.links["member-a"])

    def test_max_age_releases_quietly_until_it_succeeds(self):
        self.acquire(link=False)
        busy = {"value": True}

        def maybe(owner, args):
            if args[0] == "release" and busy["value"]:
                return 1, "", "Active T3 delegate. Let it finish first."
            return self.fake.default(owner, args)

        self.fake.release_hook = maybe
        puts = len(self.fake.puts)
        self.fake.t += self.cfg["maxLeaseSeconds"] + 1
        self.tick()
        self.assertEqual(self.fake.calls[-1][1], ["release"])
        self.assertEqual(len(self.fake.puts), puts)  # a refused automatic release is not delivered
        self.fake.t += 601
        busy["value"] = False
        self.tick()
        self.assertEqual(self.owners(), {})
        self.assertEqual(self.fake.leases, {})

    def test_released_worker_with_failed_unlink_gets_no_reaped_notice(self):
        self.acquire()
        self.fake.unlink_fail = 1
        self.outbox(SPRITE_A, self.request("release"))
        self.tick()
        self.fake.outboxes.pop("member-a")
        self.tick()
        self.assertFalse(any('"reaped"' in t for _, _, t in self.fake.puts))
        self.assertEqual(self.owners(), {})


class TestRegistry(unittest.TestCase):
    REGISTRY = "\n".join([
        "member-a\tmember-a-x1.machines.example\t" + ENV_A + "\tproj\tmember-a",
        "member-b\tevil.example.com\t" + ENV_B + "\tproj\tmember-b",
        "base-template\tbase-template-x.machines.example\t" + WORKER_ENV + "\tproj\ttemplate",
        "temp-0123456789abcdef\ttemp-0123456789abcdef-x.machines.example\t44444444-4444-4444-8444-444444444444\tp\ttemp-0123456789abcdef",
        "member-c\tmember-c-x1.machines.example\t" + WORKER_ENV + "\tproj\tmember-c",
        "member-d\tmember-d-x1.machines.example\t55555555-5555-4555-8555-555555555555\tproj\tmember-d",
    ])

    def test_only_complete_permanent_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "c.json"
            path.write_text(json.dumps({**SETTINGS, "sprites": ["member-a", "member-b", "base-template",
                                                    "temp-0123456789abcdef", "member-c", "member-d", "member-x"]}))
            cfg = wb.load_config(path)
        self.assertEqual(cfg["sprites"], ["member-a", "member-b", "member-c", "member-d", "member-x"])
        got = wb.allowed_sprites(cfg, self.REGISTRY, has_key=lambda name: name != "member-d")
        # b: host outside hostPatterns; c: shares the template's environment; d: no hold key; x: unregistered.
        self.assertEqual([s.name for s in got], ["member-a"])

    @staticmethod
    def cfg():
        return {**wb.DEFAULTS, **SETTINGS}

    def test_a_label_other_than_the_name_needs_its_exact_setting(self):
        row = "{0}\t{0}-x1.machines.example\t{1}\tproj\t{2}".format
        registry = row("member-a", ENV_A, "maya") + "\n" + row("member-b", ENV_B, "member-b")
        cases = [
            ({}, ["member-b"]),
            ({"member-a": "maya"}, ["member-a", "member-b"]),
            ({"member-a": "sam"}, ["member-b"]),
            ({"member-b": "maya"}, []),  # a setting replaces the default; it does not add to it
        ]
        for labels, served in cases:
            with self.subTest(labels=labels):
                cfg = {**self.cfg(), "sprites": ["member-a", "member-b"], "labels": labels}
                self.assertEqual(wb.config_problems(cfg), [])
                got = wb.allowed_sprites(cfg, registry, has_key=lambda name: True)
                self.assertEqual([s.name for s in got], served)

    def test_reserved_name_inside_the_permanent_prefix_is_never_served(self):
        row = "member-template\tmember-template-x.machines.example\t" + ENV_A + "\tproj\tmember-template"
        shares = "member-a\tmember-a-x.machines.example\t" + ENV_A + "\tproj\tmember-a"
        cfg = {**self.cfg(), "sprites": ["member-template", "member-a"]}
        self.assertEqual(wb.allowed_sprites(cfg, row + "\n" + shares, has_key=lambda name: True), [])

    def test_host_patterns(self):
        cases = [
            ("{name}-*.machines.example", "member-a-x1.machines.example", True),
            ("{name}-*.machines.example", "member-b-x1.machines.example", False),
            ("{name}-*.machines.example", "member-a-x1.evil.machines.example", False),
            ("{name}-*.machines.example", "member-a-x1.machines.example.evil.test", False),
            ("{name}-*.machines.example", "member-a-x1.machines.example/x", False),
            ("{name}-*.machines.example", "member-a-x1xmachines.example", False),
            ("{name}.fleet.example:8443", "member-a.fleet.example:8443", True),
            ("{name}.fleet.example:8443", "member-a.fleet.example", False),
            ("8080-*.sandbox.example", "8080-k3j9x.sandbox.example", True),
            ("*.example", "anything.example", False),  # invalid patterns match nothing
        ]
        for pattern, host, allowed in cases:
            with self.subTest(pattern=pattern, host=host):
                self.assertIs(wb.machine_host({"hostPatterns": [pattern]}, "member-a", host), allowed)

    def test_a_host_shared_by_two_rows_is_not_served(self):
        cfg = {**self.cfg(), "hostPatterns": ["8080-*.sandbox.example"], "sprites": ["member-a", "member-b"]}
        row = "{0}\t{1}\t{2}\tproj\t{0}".format
        first = row("member-a", "8080-one.sandbox.example", ENV_A)
        for host, served in (("8080-two.sandbox.example", ["member-a", "member-b"]), ("8080-one.sandbox.example", [])):
            with self.subTest(host=host):
                got = wb.allowed_sprites(cfg, first + "\n" + row("member-b", host, ENV_B), has_key=lambda name: True)
                self.assertEqual([s.name for s in got], served)

    def test_live_put_refuses_other_paths(self):
        fake_self = types.SimpleNamespace()
        with self.assertRaises(ValueError):
            wb.Live.put(fake_self, SPRITE_A, "../.ssh/authorized_keys", "x")

    def test_authenticated_requests_never_follow_redirects(self):
        import urllib.error
        import urllib.request

        seen = []

        class Target(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass

        target = http.server.HTTPServer(("127.0.0.1", 0), Target)

        class Redirect(Target):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{target.server_port}/stolen")
                self.end_headers()

        origin = http.server.HTTPServer(("127.0.0.1", 0), Redirect)
        for server in (target, origin):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        req = urllib.request.Request(f"http://127.0.0.1:{origin.server_port}/__file",
                                     headers={"Authorization": "Bearer hold-key"})
        with self.assertRaises(urllib.error.HTTPError) as caught:
            wb.OPENER.open(req, timeout=5)
        self.assertEqual(caught.exception.code, 302)
        self.assertEqual(seen, [])

    def test_pairing_only_for_a_worker_host(self):
        with self.assertRaises(ValueError):
            wb.Live.pair_code(types.SimpleNamespace(cfg=self.cfg()), "temp-0123456789abcdef", "evil.example.com")
        with self.assertRaises(ValueError):
            wb.Live.pair_code(types.SimpleNamespace(cfg=self.cfg()), "member-a", "member-a-x.machines.example")

    def test_scripts_carry_only_validated_values(self):
        script = wb.LINK_SCRIPT.format(root="/home/sprite/work/.worker-broker", pair="pair-" + "a" * 16, env=WORKER_ENV)
        self.assertNotIn("{", script.replace("${", ""))
        self.assertIn('--from - --access full-access < "$f"', script)


class TestClient(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "work/.worker-broker"

    def req(self, action="acquire", **f):
        body = {"v": 1, "id": secrets.token_hex(16), "thread": T1, "action": action, "createdAt": client.now()}
        if action == "acquire":
            body["profile"] = "check"
        body.update(f)
        return body

    @staticmethod
    def disk(used_gib, avail_gib, inodes_used=10, inodes_free=990):
        return {"used": used_gib * 2**30, "available": avail_gib * 2**30,
                "inodesUsed": inodes_used, "inodesFree": inodes_free}

    def test_pressure_levels(self):
        # 1000 GiB disks so the release profile's 4 GiB projection never decides the level.
        cases = [(690, 10, 0.1, "ok"), (700, 10, 0.1, "reclaim"), (750, 10, 0.1, "offload"), (800, 10, 0.1, "warning"),
                 (100, 90, 0.1, "offload"), (100, 10, 0.95, "offload")]
        for used, mem, load, level in cases:
            with self.subTest(used=used, mem=mem, load=load):
                p = client.pressure(self.disk(used, 1000 - used), 1000, mem * 10, 4, load * 4, "release", 4)
                self.assertEqual(p["level"], level)
                self.assertEqual(p["recommended"], "worker" if level in ("offload", "warning") else "local")

    def test_disk_matches_df_rounding_and_inodes(self):
        self.assertEqual(client.df_percent(1, 1000), 1)  # df rounds any fraction up
        self.assertEqual(client.df_percent(699, 301), 70)
        self.assertEqual(client.df_percent(0, 0), 0)
        self.assertEqual(client.gib_up(2**30 + 1), 1.1)
        p = client.pressure(self.disk(10, 90, inodes_used=800, inodes_free=200), 1000, 10, 4, 0, "check", 8)
        self.assertEqual((p["inodesUsedPercent"], p["level"], p["reasons"]), (80, "warning", ["inodes"]))

    def test_projected_profile_space(self):
        # 60 GiB used of 100: local is fine at 60%, but a gate checkout (12 GiB) would reach 72%:
        # that is only reclaim territory, so local stays recommended.
        p = client.pressure(self.disk(60, 40), 1000, 10, 4, 0, "gate", 12)
        self.assertEqual((p["projectedDiskUsedPercent"], p["recommended"]), (72, "local"))
        # 66 used: the projection crosses 75%, so offload before the disk fills.
        p = client.pressure(self.disk(66, 34), 1000, 10, 4, 0, "gate", 12)
        self.assertEqual((p["diskUsedPercent"], p["projectedDiskUsedPercent"], p["level"]), (66, 78, "offload"))
        p = client.pressure(self.disk(68, 32), 1000, 10, 4, 0, "gate", 12)
        self.assertEqual((p["projectedDiskUsedPercent"], p["level"], p["reasons"]), (80, "warning", ["projected"]))
        p = client.pressure(self.disk(95, 5), 1000, 900, 4, 4, "check", 8)
        self.assertEqual((p["projectedDiskUsedPercent"], p["level"], p["recommended"]), (100, "warning", "worker"))
        self.assertEqual(p["reasons"], ["disk", "projected", "memory", "cpu"])

    def test_parse(self):
        self.assertEqual(client.parse(["run", SHA, "--", "pnpm", "test"], CLIENT),
                         {"action": "run", "sha": SHA, "argv": ["pnpm", "test"]})
        self.assertEqual(client.parse(["acquire", "qa", "--link"], CLIENT), {"action": "acquire", "profile": "qa", "link": True})
        for bad in (["run", SHA, "pnpm"], ["gate", "1"], ["resize"], ["release", "x"], ["nope"]):
            with self.subTest(bad=bad), self.assertRaises(client.Usage):
                client.parse(bad, CLIENT)

    def test_submit_validates_limits_and_prunes_answered(self):
        with self.assertRaises(client.Usage):
            client.submit(self.req("run", sha=SHA, argv=["node", "scripts/full-verify"]), CLIENT, self.root)
        done = self.req()
        client.submit(done, CLIENT, self.root)
        (self.root / "inbox" / f"{done['id']}.json").write_text(json.dumps({"id": done["id"], "state": "done"}))
        for _ in range(client.MAX_PENDING):
            client.submit(self.req(), CLIENT, self.root)
        ids = [r["id"] for r in client.read_outbox(self.root)]
        self.assertNotIn(done["id"], ids)
        self.assertEqual(len(ids), client.MAX_PENDING)
        with self.assertRaises(client.Usage):
            client.submit(self.req(), CLIENT, self.root)
        self.assertEqual(oct((self.root / "outbox.json").stat().st_mode & 0o777), "0o600")

    def test_wait_and_exit_codes(self):
        req = self.req("run", sha=SHA, argv=["true"])
        client.submit(req, CLIENT, self.root)
        ticks = {"n": 0}

        def sleep(_):
            ticks["n"] += 1
            if ticks["n"] == 2:
                (self.root / "inbox" / f"{req['id']}.json").write_text(json.dumps(
                    {"id": req["id"], "state": "done", "action": "run", "result": {"exit": 3}}))

        got = client.wait(req["id"], 100, self.root, "Test host", sleep=sleep, clock=lambda: 0)
        self.assertEqual(client.exit_code(got), 3)
        self.assertEqual(client.read_outbox(self.root), [])  # answered requests leave the outbox
        pending = client.wait("f" * 32, 0, self.root, "Test host", sleep=lambda _: None, clock=lambda: 1)
        self.assertEqual(client.exit_code(pending), 75)
        self.assertEqual(client.exit_code({"state": "accepted", "action": "run"}), 75)  # still running
        self.assertEqual(client.exit_code({"state": "refused"}), 1)
        self.assertEqual(client.exit_code({"state": "done", "action": "release", "result": {"verifiedAbsent": True}}), 0)

    def test_workers_cannot_request_workers(self):
        home = Path(tempfile.mkdtemp(dir=self.root.parent.parent))
        (home / ".sprite-name").write_text("temp-0123456789abcdef\n")
        with self.assertRaises(client.Usage):
            client.not_a_worker(CLIENT, home)
        (home / ".sprite-name").write_text("member-shared\n")
        client.not_a_worker(CLIENT, home)

    def test_unconfigured_client_refuses(self):
        path = Path(self.root.parent.parent) / "client.json"
        for body in (None, "not json", "[]", json.dumps({**CLIENT, "workerPrefix": ""}),
                     json.dumps({**CLIENT, "defaultProfile": "other"})):
            with self.subTest(body=body):
                if body is not None:
                    path.write_text(body)
                with self.assertRaises(client.Usage):
                    client.load_config(path)
        path.write_text(json.dumps(CLIENT))
        self.assertEqual(client.load_config(path), CLIENT)

    def test_thread_is_required(self):
        saved = os.environ.pop("T3CODE_THREAD_ID", None)
        try:
            with self.assertRaises(client.Usage):
                client.thread_id()
        finally:
            if saved is not None:
                os.environ["T3CODE_THREAD_ID"] = saved


class TestEndToEnd(Base):
    def test_client_request_round_trip(self):
        sprite_root = self.root / "sprite-home/work/.worker-broker"
        self.fake.client_roots["member-a"] = sprite_root
        acquire = {"v": 1, "id": secrets.token_hex(16), "thread": T1, "action": "acquire", "profile": "check",
                   "link": True, "createdAt": wb.iso(self.fake.t - 3)}
        client.submit(acquire, CLIENT, sprite_root)
        self.tick()
        got = client.wait(acquire["id"], 0, sprite_root, "Test host", sleep=lambda _: None, clock=lambda: 0)
        self.assertEqual(got["state"], "done")
        self.assertEqual(client.exit_code(got), 0)
        self.assertEqual(client.latest_for(T1, sprite_root)["worker"]["environmentId"], WORKER_ENV)
        self.assertEqual(client.read_outbox(sprite_root), [])
        self.tick()  # the outbox is empty now: nothing runs twice
        self.assertEqual(len(self.fake.calls), 1)


class TestPreviews(Base):
    def setUp(self):
        super().setUp()
        self.cfg["previewSprite"] = "/example/preview-sprite"
        self.payload = {"sha": SHA, "app": "apps/web", "convex": "https://dev-1.convex.cloud",
                        "files": {"apps/web/new.ts": "Y29udGVudA==", "apps/web/old.ts": None}}
        self.body = json.dumps(self.payload).encode()
        self.result = {"url": "https://preview.machines.example", "expiresAt": wb.iso(self.fake.t + 300)}
        self.fake.fetch_preview = mock.Mock(return_value=self.body)
        self.fake.preview_leases = mock.Mock(return_value={})
        self.fake.preview_sprite = mock.Mock(return_value=(0, json.dumps(self.result)))

    def create(self, thread=T1, body=None):
        return self.request("preview-create", thread, previewSha256=hashlib.sha256(body or self.body).hexdigest())

    def test_cli_round_trip_at_limit_and_stop_leave_release_worker_intact(self):
        root = self.root / "client"
        self.fake.client_roots[SPRITE_A.name] = root
        self.fake.t = wb.time.time()
        self.result["expiresAt"] = wb.iso(self.fake.t + 300)
        self.fake.preview_sprite.side_effect = [(0, json.dumps({**self.result, "debug": "private"})),
                                                (0, json.dumps({"verifiedAbsent": True}))]
        body = self.body.ljust(1 << 20)
        owner = wb.owner_of(ENV_A, T1)
        self.fake.leases[owner] = {"name": WORKER_NAME}

        def fetch(sprite, rid):
            path = root / f"preview-{rid}.json"
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertLess((root / "outbox.json").stat().st_size, 1024)
            return path.read_bytes()

        self.fake.fetch_preview.side_effect = fetch
        wait = client.wait

        def round_trip(*args):
            self.tick()
            return wait(*args, sleep=lambda _: self.fail("Missing answer"))

        with mock.patch.object(client, "load_config", return_value={**CLIENT, "root": str(root)}), \
                mock.patch.object(client, "not_a_worker"), mock.patch.object(client, "wait", round_trip), \
                mock.patch.dict(os.environ, T3CODE_THREAD_ID=T1), \
                mock.patch("sys.stdin", buffer=io.BytesIO(body)):
            for command, result in (("create", self.result), ("stop", {"stopped": True})):
                with mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                    self.assertEqual(client.main(["preview", command]), 0)
                    self.assertEqual(json.loads(output.getvalue()), result)
                self.assertFalse(list(root.glob("preview-*.json")))
        self.assertEqual(self.fake.preview_sprite.call_args_list, [
            mock.call(owner, "create", body, wb.TIMEOUTS["preview-create"]),
            mock.call(owner, "stop", b"", wb.TIMEOUTS["preview-stop"])])
        self.assertEqual(self.fake.leases[owner]["name"], WORKER_NAME)
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.owners(), {})
        with self.assertRaises(client.Usage):
            client.read_preview(io.BytesIO(body + b" "))

    def test_unverified_disabled_or_changed_request_cannot_reach_runner(self):
        self.cfg["previewSprite"] = ""
        disabled = self.create()
        self.outbox(SPRITE_A, disabled)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, disabled["id"])["state"], "refused")
        self.cfg["previewSprite"] = "/example/preview-sprite"
        self.outbox(SPRITE_A, self.create(T3B), self.request("preview-stop", T3B), self.create() | {"argv": ["other"]})
        self.tick()
        self.fake.fetch_preview.assert_not_called()
        req = self.create()
        self.fake.fetch_preview.return_value = b"{}"
        self.outbox(SPRITE_A, req)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, req["id"])["state"], "refused")
        self.fake.preview_sprite.assert_not_called()
        self.fake.fetch_preview.return_value = self.body
        good = self.create()
        self.outbox(SPRITE_A, good)
        self.tick()
        self.outbox(SPRITE_A, good, {**good, "previewSha256": "a" * 64})
        self.outbox(SPRITE_B, {**good, "thread": T3B})
        self.tick()
        self.fake.preview_sprite.assert_called_once()
        self.assertEqual(self.answer(SPRITE_B, good["id"])["state"], "refused")
        self.assertIn("replay-ignored", [event for event, _ in self.events])

    def test_app_without_convex_and_interrupted_client_cleanup(self):
        root = self.root / "client"
        self.fake.client_roots[SPRITE_A.name] = root
        body = json.dumps({**self.payload, "app": "apps/other", "convex": "", "files": {}}).encode()
        self.fake.fetch_preview.return_value = body
        req = self.request("preview-create")
        client.submit(req, CLIENT, root, body)
        self.tick()
        self.assertEqual(client.answer(req["id"], root)["result"], self.result)
        client.submit(self.request("preview-stop"), CLIENT, root)
        self.assertFalse(list(root.glob("preview-*.json")))

    def test_bad_payloads_and_runner_diagnostics_are_never_logged_or_returned(self):
        for body in (self.body.ljust((1 << 20) + 1), b"[]", b"not json",
                     *(json.dumps({**self.payload, **bad}).encode() for bad in (
                         {"sha": "main"}, {"convex": "https://dev.convex.cloud.example"},
                         {"files": {"../outside": None}}, {"files": {"a": "bad base64"}}, {"owner": T2}))):
            self.fake.fetch_preview.return_value = body
            self.outbox(SPRITE_A, self.create(body=body))
            self.tick()
        self.fake.preview_sprite.assert_not_called()
        self.fake.fetch_preview.return_value = self.body
        for rc in (1, 0):
            self.fake.preview_sprite.return_value = (rc, json.dumps({"debug": self.payload}))
            req = self.create()
            self.outbox(SPRITE_A, req)
            self.tick()
            self.assertEqual(self.answer(SPRITE_A, req["id"])["state"], "failed")
        state = "".join(p.read_text() for p in (self.root / "state").rglob("*") if p.is_file())
        self.assertNotIn("Y29udGVudA==", state + str(self.fake.puts) + str(self.events))

    def test_preview_budget_counts_inflight_direct_and_unreaped_leases(self):
        self.cfg["maxPreviewsTotal"] = 2
        leases = self.fake.preview_leases.return_value
        leases["host.json"] = "local"
        started, finish = threading.Event(), threading.Event()

        def hold(*_):
            started.set()
            finish.wait(5)
            return 0, json.dumps(self.result)

        self.fake.preview_sprite.side_effect = hold
        self.outbox(SPRITE_A, self.create())
        self.broker.tick(SPRITES)
        try:
            self.assertTrue(started.wait(5))
            other = self.create(T3B)
            self.outbox(SPRITE_B, other)
            self.broker.tick(SPRITES)
            self.assertEqual(self.answer(SPRITE_B, other["id"])["state"], "refused")
        finally:
            finish.set()
            self.broker.drain()
        leases[wb.lease_file(wb.owner_of(ENV_A, T1))] = ENV_A
        leases.pop("host.json")
        self.broker = self.new_broker()
        self.fake.t += 301
        second = self.create(T2)
        self.outbox(SPRITE_A, second)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, second["id"])["state"], "refused")
        self.fake.preview_sprite.assert_called_once()
        # Stop still runs while full and must confirm that the lease is gone.
        stop = self.request("preview-stop")
        self.outbox(SPRITE_A, stop)
        self.tick()
        self.assertEqual(self.answer(SPRITE_A, stop["id"])["state"], "failed")
        leases.clear()
        self.assertIsNone(self.broker.preview_budget(SPRITE_A))


class TestSettings(unittest.TestCase):
    def test_example_is_complete_but_disabled(self):
        cfg = wb.load_config(HERE / "config.example.json")
        self.assertFalse(cfg["enabled"])
        self.assertEqual(wb.config_problems(cfg), [])
        # The example people and the example broker describe the same sandbox.
        people = json.loads((HERE.parent / "people.example.json").read_text())
        registry = "\n".join(
            "{0}\t{0}-x1.machines.example\t{1}\tproj\t{2}".format(p["sandbox"], env, p["owner"])
            for p, env in zip(people, (ENV_A, ENV_B), strict=True)
        )
        self.assertTrue(cfg["sprites"])
        served = wb.allowed_sprites(cfg, registry, has_key=lambda name: True)
        self.assertEqual([s.name for s in served], cfg["sprites"])

    def test_no_identity_is_built_in(self):
        problems = " ".join(wb.config_problems(dict(wb.DEFAULTS)))
        for key in ("permanentPrefix", "workerPrefix", "hostPatterns", "profileSpaceGiB", "defaultProfile",
                    "profiles", "t3Url", "t3Login"):
            self.assertIn(key, problems)

    def test_invalid_settings_are_named(self):
        cases = [
            ({"previewSprite": "relative"}, "previewSprite"),
            ({"permanentPrefix": "temp-", "workerPrefix": "temp-worker-"}, "must not overlap"),
            ({"permanentPrefix": ".*-"}, "permanentPrefix"),
            ({"labels": {"other-a": "maya"}}, "labels"),
            ({"labels": {"member-template": "maya"}}, "labels"),
            ({"labels": {"member-a": "member-b"}}, "labels"),
            ({"labels": {"member-a": WORKER_NAME}}, "labels"),
            ({"labels": {"member-a": "base-template"}}, "labels"),
            ({"labels": {"member-a": "maya", "member-b": "maya"}}, "labels"),
            ({"labels": {"member-a": "ma\tya"}}, "labels"),
            ({"labels": {"member-a": 7}}, "labels"),
            ({"hostPatterns": []}, "hostPatterns"),
            ({"hostPatterns": ["{name}-*.machines.example", 7]}, "hostPatterns"),
            ({"hostPatterns": ["*.example"]}, "hostPatterns"),
            ({"hostPatterns": ["{name}.*.example"]}, "hostPatterns"),
            ({"hostPatterns": ["{name}.machines.example/x"]}, "hostPatterns"),
            ({"hostPatterns": ["{other}.machines.example"]}, "hostPatterns"),
            ({"t3Url": "https://t3.example"}, "t3Url"),
            ({"t3Url": "http://127.0.0.1.t3.example:3773"}, "t3Url"),
            ({"t3Url": "http://127.0.0.1:3773@t3.example"}, "t3Url"),
            ({"t3Url": "http://127.0.0.1:port"}, "t3Url"),
            ({"t3Login": "t3-login"}, "t3Login"),
            ({"profileSpaceGiB": {"--force": 1}, "defaultProfile": "--force"}, "profileSpaceGiB"),
            ({"remoteRoot": "/srv/x; rm -rf y"}, "remoteRoot"),
            ({"remoteRoot": "/srv/../etc"}, "remoteRoot"),
            ({"deniedRunArguments": {"": "x"}}, "deniedRunArguments"),
            ({"releaseSprite": "release-sprite"}, "releaseSprite"),
        ]
        for change, message in cases:
            with self.subTest(change=change):
                self.assertIn(message, " ".join(wb.config_problems({**wb.DEFAULTS, **SETTINGS, **change})))
        self.assertEqual(wb.config_problems({**wb.DEFAULTS, **SETTINGS}), [])

    def test_wrong_types_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "c.json"
            for body in ("{", "[]", '{"enabled": "false"}', '{"sprites": "member-a"}'):
                path.write_text(body)
                with self.subTest(body=body), self.assertRaises(wb.ConfigError):
                    wb.load_config(path)


FAKE_API = """
import fs from "node:fs";
import path from "node:path";
const [cmd, name, ...rest] = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + "/api.log", JSON.stringify(
  { cmd, name, rest, approve: process.env.SPRITE_AUTO_APPROVE, cfg: process.env.SPRITES_API_CONFIG }) + "\\n");
if (cmd === "put") {
  const [remote, local, mode] = rest;
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  fs.copyFileSync(local, remote);
  fs.chmodSync(remote, parseInt(mode, 8));
} else if (cmd === "run") {
  const { spawnSync } = await import("node:child_process");
  const out = spawnSync("bash", ["-c", rest[0]], { env: { ...process.env, HOME: process.env.HOME + "/remote" } });
  process.stdout.write(out.stdout);
}
"""

FAKE_RUNNER = """#!/usr/bin/python3 -I
import json, os, sys
print(json.dumps({"owner": os.environ["T3CODE_THREAD_ID"], "args": sys.argv[1:], "exit": 0}))
"""

T3_TOKEN = "fake-payload.fake-signature"


class FakeT3:
    """A T3 server's /mcp endpoint on loopback: sessions, bearer login, JSON or event-stream answers
    and linked environments, each with its own threads as (id, status)."""

    LOCAL = "99999999-9999-4999-8999-999999999999"

    def __init__(self, test):
        self.threads = {
            ENV_A: [("on:page:one", "running"), ("on:page:two", "waiting"), ("finished", "completed")],
            ENV_B: [("on:b", "queued")],
            self.LOCAL: [("on:host", "running")],
        }
        self.page_size = 1
        self.stream = False
        self.ignore_environment = False
        self.ignore_statuses = False
        self.override = {}
        self.seen = []
        self.open_sessions = set()
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def reply(self, status, value=None, **headers):
                body = b"" if value is None else json.dumps(value).encode()
                if value is not None and fake.stream:
                    body = b"event: message\r\ndata: " + body + b"\r\n\r\n"
                self.send_response(status)
                self.send_header("Content-Type", "text/event-stream" if fake.stream else "application/json")
                self.send_header("Content-Length", str(len(body)))
                for name, text in headers.items():
                    self.send_header(name.replace("_", "-"), text)
                self.end_headers()
                self.wfile.write(body)

            def allowed(self):
                return self.path == "/mcp" and self.headers.get("Authorization") == "Bearer " + T3_TOKEN

            def do_DELETE(self):
                fake.open_sessions.discard(self.headers.get("Mcp-Session-Id"))
                self.reply(200)

            def do_POST(self):
                message = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                method = message["method"]
                fake.seen.append(method if method != "tools/call" else message["params"]["name"])
                if not self.allowed():
                    return self.reply(401, {"error": "invalid_mcp_credential"})
                if method == "initialize":
                    session = secrets.token_hex(8)
                    fake.open_sessions.add(session)
                    return self.reply(200, {"jsonrpc": "2.0", "id": message["id"],
                                            "result": {"protocolVersion": "2025-06-18"}}, Mcp_Session_Id=session)
                if (self.headers.get("Mcp-Session-Id") not in fake.open_sessions
                        or self.headers.get("Mcp-Protocol-Version") != "2025-06-18"):
                    return self.reply(404)
                if method == "notifications/initialized":
                    return self.reply(202)
                name, args = message["params"]["name"], message["params"]["arguments"]
                if name in fake.override:
                    status, result, headers = fake.override[name]
                else:
                    status, result, headers = 200, fake.answer(name, args), {}
                self.reply(status, {"jsonrpc": "2.0", "id": message["id"], "result": result}, **headers)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        test.addCleanup(self.server.server_close)
        test.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def answer(self, tool, args):
        env = self.LOCAL if self.ignore_environment else args.get("environmentId", self.LOCAL)
        if env not in self.threads:
            return {"isError": True, "content": [{"type": "text", "text": "not linked"}]}
        if tool == "t3_environment_read":
            return {"structuredContent": {"environmentId": env}}
        assert tool == "t3_thread_list" and args["allProjects"] and args["includeSubagents"], (tool, args)
        found = [{"threadId": i, "status": s} for i, s in self.threads[env]
                 if self.ignore_statuses or s in args["statuses"]]
        end = args["cursor"] + self.page_size
        return {"structuredContent": {"threads": found[args["cursor"]:end], "nextCursor": end if end < len(found) else None}}


class TestThreadCheck(unittest.TestCase):
    """The real MCP client against a fake T3 server."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.login = Path(tmp.name) / "t3-login"
        self.t3 = FakeT3(self)
        self.cfg = {**wb.DEFAULTS, **SETTINGS, "t3Url": self.t3.url, "t3Login": str(self.login)}
        self.save(T3_TOKEN + "\n")

    def save(self, text, mode=0o600):
        self.login.write_text(text)
        self.login.chmod(mode)

    def fails(self, message, thread="on:page:one", env=ENV_A):
        with self.assertRaises((wb.T3Error, wb.ConfigError)) as caught:
            wb.thread_running(self.cfg, env, thread)
        self.assertIn(message, str(caught.exception))
        self.assertNotIn(T3_TOKEN, str(caught.exception))
        self.assertEqual(self.t3.open_sessions, set())

    def test_every_page_of_the_right_environment(self):
        cases = [(ENV_A, "on:page:one", True), (ENV_A, "on:page:two", True), (ENV_A, "finished", False),
                 (ENV_A, "absent", False), (ENV_A, "on:b", False), (ENV_A, "on:host", False), (ENV_B, "on:b", True)]
        for stream in (False, True):
            self.t3.stream = stream
            for env, thread, running in cases:
                with self.subTest(stream=stream, env=env, thread=thread):
                    self.assertIs(wb.thread_running(self.cfg, env, thread), running)
        self.assertEqual(self.t3.open_sessions, set())
        self.assertEqual(set(self.t3.seen), {"initialize", "notifications/initialized", "t3_environment_read", "t3_thread_list"})

    def test_a_server_that_ignores_the_environment_is_not_trusted(self):
        self.t3.ignore_environment = True
        self.fails("another environment", thread="on:host")

    def test_a_listed_but_finished_thread_does_not_count(self):
        self.t3.ignore_statuses = True
        self.assertIs(wb.thread_running(self.cfg, ENV_A, "finished"), False)

    def test_unlinked_environment_is_unknown(self):
        self.fails("t3_environment_read failed", env=WORKER_ENV)

    def test_unclear_answers_are_errors(self):
        page = lambda **value: (200, {"structuredContent": value}, {})  # noqa: E731
        cases = [
            (page(threads=None, nextCursor=None), "another shape"),
            (page(threads=["on:page:one"], nextCursor=None), "another shape"),
            (page(threads=[], nextCursor=0), "another shape"),
            (page(threads=[], nextCursor="1"), "another shape"),
            ((200, {"isError": True, "structuredContent": {"threads": [], "nextCursor": None}}, {}), "failed"),
            ((200, None, {}), "did not answer"),
            ((500, {}, {}), "HTTP 500"),
            ((200, {"structuredContent": {"pad": "x" * wb.MAX_T3_ANSWER}}, {}), "too large"),
        ]
        for answer, message in cases:
            with self.subTest(message=message):
                self.t3.override = {"t3_thread_list": answer}
                self.fails(message)

    def test_endless_pages_are_unknown_not_absent(self):
        self.t3.threads[ENV_A] = [(f"thread-{i}", "running") for i in range(wb.MAX_THREAD_PAGES + 1)]
        self.fails("Too many", thread="absent")

    def test_the_login_never_follows_a_redirect(self):
        other = FakeT3(self)
        self.t3.override = {"t3_environment_read": (307, {}, {"Location": other.url + "/mcp"})}
        self.fails("HTTP 307")
        self.assertEqual(other.seen, [])

    def test_proxy_settings_are_ignored(self):
        proxy = FakeT3(self)
        saved = {k: os.environ.get(k) for k in ("http_proxy", "no_proxy")}
        os.environ.update(http_proxy=proxy.url, no_proxy="")
        try:
            self.assertIs(wb.thread_running(self.cfg, ENV_A, "on:page:one"), True)
        finally:
            for key, value in saved.items():
                os.environ.pop(key) if value is None else os.environ.update({key: value})
        self.assertEqual(proxy.seen, [])

    def test_expired_login_and_stopped_server(self):
        self.save("other.token")
        self.fails("renew it")
        self.save(T3_TOKEN)
        self.t3.server.shutdown()
        self.t3.server.server_close()
        self.fails("could not be reached")

    def test_a_slow_server_runs_out_of_time(self):
        with self.assertRaises(wb.T3Error):
            with wb.T3Session(self.cfg, seconds=0):
                pass

    def test_saved_login_counts_only_for_its_own_server(self):
        self.save(json.dumps({"t3Url": self.t3.url + "/", "accessToken": T3_TOKEN}))
        self.assertIs(wb.thread_running(self.cfg, ENV_A, "on:page:one"), True)
        self.t3.seen.clear()
        for t3_url in ("http://127.0.0.1:1", "https://t3.example", self.t3.url.replace("127.0.0.1", "localhost")):
            with self.subTest(t3_url=t3_url):
                self.save(json.dumps({"t3Url": t3_url, "accessToken": T3_TOKEN}))
                self.fails("another T3 server")
        self.assertEqual(self.t3.seen, [])

    def test_unusable_logins_are_never_sent(self):
        for text, mode, message in ((T3_TOKEN, 0o640, "only its owner"), (T3_TOKEN, 0o604, "only its owner"),
                                    ("", 0o600, "no token"), ("a\nInjected: b", 0o600, "no token"),
                                    ("{", 0o600, "saved T3 login"), ('{"t3Url": 7}', 0o600, "saved T3 login"),
                                    (json.dumps({"t3Url": self.t3.url, "accessToken": 7}), 0o600, "no token")):
            with self.subTest(text=text, mode=mode):
                self.save(text, mode)
                self.fails(message)
        self.login.unlink()
        self.fails("missing")
        self.assertEqual(self.t3.seen, [])

    def test_only_a_loopback_server_gets_the_login(self):
        self.cfg["t3Url"] = "http://t3.example:3773"
        self.fails("own T3 server")
        self.assertEqual(wb.loopback_origin("http://[::1]:3773/"), "http://[::1]:3773")


@unittest.skipUnless(shutil.which("node"), "needs Node.js 24 or later")
class TestDeployment(unittest.TestCase):
    """The real command lines, installers and live adapter in a throwaway home folder."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.env = {"HOME": str(self.home), "PATH": os.environ["PATH"]}
        self.registry = self.home / ".config/sprites"
        remote = self.home / "remote"
        self.settings = {**SETTINGS, "enabled": True, "sprites": ["member-a"],
                         "t3Login": str(self.home / "t3-login"),
                         "remoteHome": str(remote), "remoteRoot": str(remote / "work/.worker-broker")}
        self.write("ops/sprites/sprite-api.mjs", FAKE_API)
        self.write("ops/services/keeper.sh", "#!/bin/bash\n", 0o700)
        self.write(".local/bin/release-sprite", FAKE_RUNNER, 0o700)
        self.write("t3-login", T3_TOKEN)
        self.write(".config/sprites/registry.tsv",
                   "member-a\tmember-a-x1.machines.example\t" + ENV_A + "\tproj\tmember-a\n")
        self.write(".config/sprites/member-a.hold", "fake-hold")
        self.write(".config/sprites/member-a.api", "fake-api-config")

    def write(self, rel, text, mode=0o600):
        path = self.home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(mode)
        return path

    def configure(self, **change):
        self.write(".config/worker-broker/config.json", json.dumps({**self.settings, **change}))

    def command(self, *args, **env):
        return subprocess.run([str(a) for a in args], env={**self.env, **env}, capture_output=True, text=True)

    def live(self, **change):
        # Live keeps its scratch files under STATE, which is computed from the real home folder.
        saved, wb.STATE = wb.STATE, self.home / "state"
        self.addCleanup(setattr, wb, "STATE", saved)
        cfg = {**wb.DEFAULTS, **self.settings, "registryDir": str(self.registry),
               "leasesDir": str(self.registry / "release-leases"), "spritesDir": str(self.home / "ops/sprites"),
               "releaseSprite": str(self.home / ".local/bin/release-sprite"), **change}
        return wb.Live(cfg)

    def test_first_install_is_disabled(self):
        out = self.command(HERE / "install-worker-broker")
        self.assertEqual(out.returncode, 0, out.stderr)
        status = json.loads(out.stdout.splitlines()[-1])
        self.assertEqual((status["enabled"], status["sprites"]), (False, []))
        for name in ("worker-broker", "worker", "worker-broker-service.sh"):
            self.assertEqual((self.home / "ops/worker-broker" / name).stat().st_mode & 0o777, 0o700)
        self.assertEqual(os.readlink(self.home / "ops/services/enabled/worker-broker.sh"),
                         str(self.home / "ops/worker-broker/worker-broker-service.sh"))
        tick = self.command(self.home / "ops/worker-broker/worker-broker", "tick")
        self.assertEqual((tick.returncode, json.loads(tick.stdout)), (0, {"event": "disabled"}))

    def test_upgrade_with_incomplete_settings_changes_no_installed_file(self):
        # An enabled config written before these settings existed must not take the service down.
        self.write(".config/worker-broker/config.json", json.dumps({"enabled": True, "sprites": ["member-a"]}))
        installed = self.write("ops/worker-broker/worker-broker", "previous version", 0o700)
        out = self.command(HERE / "install-worker-broker")
        self.assertNotEqual(out.returncode, 0)
        self.assertIn("workerPrefix", out.stdout)
        self.assertEqual(installed.read_text(), "previous version")
        self.assertFalse((self.home / "ops/worker-broker/worker").exists())
        served = self.command(HERE / "worker-broker", "serve")
        self.assertEqual(served.returncode, 1)
        self.assertIn("permanentPrefix", served.stderr)

    def test_install_with_complete_settings(self):
        self.configure()
        out = self.command(HERE / "install-worker-broker")
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)
        self.assertEqual(json.loads(out.stdout.splitlines()[-1]),
                         {"enabled": True, "sprites": ["member-a"], "problems": [], "owners": {}})
        self.assertNotIn("fake-hold", out.stdout + out.stderr)

    def test_client_install_writes_matching_settings(self):
        self.configure(enabled=False, sprites=[])
        out = self.command(HERE / "install-worker-client", "member-a")
        self.assertEqual((out.returncode, out.stdout.strip()), (0, "worker installed: 0"), out.stderr)
        remote = self.home / "remote"
        installed = client.load_config(remote / ".config/worker-broker/client.json")
        self.assertEqual(installed, {**CLIENT, "root": self.settings["remoteRoot"]})
        self.assertTrue((remote / "work/.worker-broker/inbox").is_dir())
        calls = [json.loads(line) for line in (self.home / "api.log").read_text().splitlines()]
        self.assertEqual([c["cmd"] for c in calls], ["put", "put", "run"])
        self.assertEqual({(c["approve"], c["cfg"]) for c in calls}, {("!none", "fake-api-config")})

    def test_client_install_refuses_other_machines(self):
        self.configure()
        for name, code in ((WORKER_NAME, 64), ("base-template", 64), ("member-template", 64), ("../x", 64),
                           ("member-unregistered", 1)):
            with self.subTest(name=name):
                self.assertEqual(self.command(HERE / "install-worker-client", name).returncode, code)
        self.assertFalse((self.home / "api.log").exists())

    def test_check_names_an_unusable_t3_login(self):
        self.configure()
        self.write("t3-login", T3_TOKEN, 0o644)
        out = self.command(HERE / "worker-broker", "check")
        self.assertEqual(out.returncode, 1)
        self.assertEqual(json.loads(out.stdout)["problems"],
                         ["t3Login must be a regular file that only its owner can read (mode 0600)"])

    def test_live_thread_check_uses_the_configured_server(self):
        t3 = FakeT3(self)
        live = self.live(t3Url=t3.url)
        self.assertIs(live.thread_running(ENV_A, "on:page:two"), True)
        self.write("t3-login", "renewed.token")  # read again for every check
        with self.assertRaises(wb.T3Error):
            live.thread_running(ENV_A, "on:page:two")

    def test_live_runner_and_leases_use_the_configured_paths(self):
        live = self.live()
        owner = wb.owner_of(ENV_A, T1)
        code, out, _ = live.release_sprite(owner, ["run", SHA, "--", "echo", "$(id); x"], 30)
        self.assertEqual((code, json.loads(out)["owner"]), (0, owner))
        self.assertEqual(json.loads(out)["args"], ["run", SHA, "--", "echo", "$(id); x"])
        self.assertEqual((live.lease_exists(owner), live.lease_count()), (False, 0))
        self.write(".config/sprites/release-leases/" + wb.lease_file(owner), "{}")
        self.assertEqual((live.lease_exists(owner), live.lease_count()), (True, 1))
        self.assertEqual([s.name for s in wb.live_sprites(live.cfg)], ["member-a"])

    def test_preview_runner_uses_stdin_and_verified_owner(self):
        runner = self.write("preview-sprite", """#!/usr/bin/python3 -I
import json, os, sys
print(json.dumps([os.environ["T3CODE_THREAD_ID"], sys.argv[1:], sys.stdin.read()]))
""", 0o700)
        live = self.live(previewSprite=str(runner))
        owner = wb.owner_of(ENV_A, T1)
        lease = wb.lease_file(owner)
        self.write(".config/sprites/preview-leases/" + lease, json.dumps({"origin": ENV_A}))
        self.assertEqual(live.preview_leases(), {lease: ENV_A})
        rc, out = live.preview_sprite(owner, "create", b'{"body":"stdin only"}', 10)
        self.assertEqual((rc, json.loads(out)), (0, [owner, ["create"], '{"body":"stdin only"}']))

    def test_preview_pull_is_bounded_and_authenticated_like_the_outbox(self):
        live = self.live()
        rid = "a" * 32
        with mock.patch.object(wb.OPENER, "open") as opening:
            live.fetch_preview(SPRITE_A, rid)
            req = opening.call_args.args[0]
            self.assertEqual((req.type, req.host), ("https", SPRITE_A.host))
            self.assertEqual(req.get_header("Authorization"), "Bearer fake-hold")
            query = wb.urllib.parse.parse_qs(wb.urllib.parse.urlsplit(req.full_url).query)
            self.assertEqual(query, {"root": [live.cfg["remoteRoot"]], "path": [f"preview-{rid}.json"],
                                     "max": [str(1 << 20)]})
            opening.return_value.__enter__.return_value.read.assert_called_once_with((1 << 20) + 1)


if __name__ == "__main__":
    unittest.main()
