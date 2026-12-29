#!/usr/bin/python3 -I
"""Watchdog on the collector, independent of the cleanup tick and collector. Defaults to read-only."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.append(str(HERE))  # Last, so a file here never shadows the standard library.
import supervisor as SUP  # noqa: E402

read, write = SUP.read, SUP.write
PERIOD = SUP.PERIOD
# Placement is advisory at 80%. A page needs a failed recovery
# or an imminent capacity problem, independently of that placement rule.
AFTER_CLEANUP = 90
URGENT = 95


def fleet(health, cfg, now, pressure=None, prior=None):
    if (health.get("sha"), health.get("first"), health.get("mode")) != (
            cfg["sha"], cfg["first"], cfg["mode"]):
        return {"revision": "Collector has not confirmed the installed release"}
    if not -300 <= now - health["at"] <= 900:
        return {"collector": "No fresh fleet report in 15 minutes"}
    problems = {}
    if pressure is None:
        pressure = {}
    previous_pressure = set(pressure)
    due = SUP.slot(now)
    for host in SUP.HOSTS:
        row = health["hosts"].get(host, {})
        state = row.get("status")
        if state == "collection-failed" or not -300 <= now - row.get("at", 0) <= 600:
            problems[host + "/heartbeat"] = host + " missing heartbeat or unreachable"
            continue
        if row.get("paused"):
            problems[host + "/paused"] = host + " supervisor paused"
        if due >= cfg["first"] and (
                state in ("failed", "interrupted") or
                row.get("pressureJob") in ("failed", "interrupted") or
                (row.get("pressureJob") == "running" and not row.get("running"))):
            problems[host + "/failure"] = host + " cleanup failed or stopped"
        for metric in ("diskPercent", "inodePercent"):
            amount = row.get("pressure", {}).get(metric)
            if type(amount) is not int or not 0 <= amount <= 100:
                problems[host + "/" + metric] = host + " invalid " + metric
            elif amount >= AFTER_CLEANUP:
                key = host + "/" + metric
                first = pressure.setdefault(key, now)
                if amount >= URGENT:
                    problems[key] = f"{host} critical {metric} {amount}%"
                elif (prior or {}).get(key, {}).get("critical"):
                    problems[key] = f"{host} {metric} {amount}% still elevated"
                elif (cfg["mode"] == "live" and state == "complete" and
                      (row.get("started") or 0) >= first):
                    problems[key] = f"{host} {metric} {amount}% after cleanup"
                elif key in (prior or {}) and key in previous_pressure:
                    # A new slot in progress does not resolve a prior incident.
                    problems[key] = f"{host} {metric} {amount}% still elevated"
            else:
                pressure.pop(host + "/" + metric, None)
    # Only fixed descriptions leave this host. Reports can contain untrusted paths.
    if any("summary failed" in item for item in health["alerts"]):
        problems["summary"] = "Cleanup summary failed"
    if cfg["mode"] == "live":
        # Keep the oldest report in view for a full slot after its grace expires.
        for start in range(max(cfg["first"], due - SUP.GRACE), due + PERIOD, PERIOD):
            directory = SUP.ARTIFACTS / cfg["sha"] / "live" / SUP.stamp(start)
            summary = read(directory / "summary.json", {})
            if now - start >= SUP.GRACE and not summary.get("complete"):
                problems["slot/" + str(start)] = "Missing complete cleanup report for " + SUP.stamp(start)
            if summary.get("actionFailures"):
                problems["actions/" + str(start)] = "Cleanup action failed for " + SUP.stamp(start)
    return problems


def probe(argv, timeout, check=True):
    return subprocess.run(SUP.expand(argv), capture_output=True, check=check, timeout=timeout,
                          cwd=Path.home())


def quota():
    total = 0
    for command in SUP.FLEET["watch"]["quota"]["commands"]:
        rows = json.loads(probe(command, 35).stdout)
        if not isinstance(rows, list) or not rows or not all(r.get("name") for r in rows):
            raise ValueError("incomplete quota inventory")
        total += len(rows)
    return total


def inventory():
    result = probe(SUP.FLEET["watch"]["inventory"]["command"], 180, check=False)
    data = json.loads(result.stdout)
    if (not isinstance(data["alerts"], list) or not all(isinstance(v, str) for v in data["alerts"])
            or (result.returncode and not data["alerts"])):
        raise ValueError("inventory unavailable")
    return data


def sample(last, now, interval, probe):
    if last and 0 <= now-last["at"] < (300 if last.get("error") else interval):
        return last
    try:
        return {"at": now, "value": probe()}
    except Exception as exc:
        return {"at": now, "error": type(exc).__name__}


def assess(previous, now):
    pressure = dict(previous.get("pressureSince", {}))
    try:
        cfg = read(SUP.ROOT / "current/config.json")
        health = read(SUP.ARTIFACTS / "health.json")
        alerts = fleet(health, cfg, now, pressure, previous.get("incidents"))
    except Exception:
        alerts = {"collector": "Health or cleanup configuration unreadable"}
    watch = SUP.FLEET["watch"]
    limit = watch.get("quota")
    count = sample(previous.get("quota"), now, 600, quota) if limit else None
    last = previous.get("inventory")
    # Confirm new exceptions on the next poll before paging. A persistent exception
    # gets its own incident and does not silence later discoveries.
    pending = any(k.startswith("inventory/") and not item.get("sent")
                  for k, item in previous.get("incidents", {}).items())
    hosts = sample(last, now, 120 if pending else 3600, inventory) if watch.get("inventory") else None
    if count and count.get("error"):
        alerts["quota-read"] = f'{limit["name"]} quota check failed'
    elif count and count["value"] >= limit["critical"]:
        alerts["quota"] = f'{limit["name"]} at {count["value"]} of {limit["limit"]}'
    if hosts and hosts.get("error"):
        alerts["inventory-read"] = "Provider inventory unavailable"
    elif hosts and hosts["value"]["alerts"]:
        for detail in hosts["value"]["alerts"]:
            ref = hashlib.sha256(detail.encode()).hexdigest()[:12]
            alerts["inventory/" + ref] = "Provider inventory exception " + ref
    return dict(at=now, quota=count, inventory=hosts, alerts=alerts, pressureSince=pressure)


def reconcile(old, observations, now):
    # Persist request IDs before delivery. On a lost acknowledgement retry with the same ID.
    result = {}
    for key, message in observations.items():
        item = old.get(key, {"since": now, "id": secrets.token_hex(16)})
        # One page per incident. Escalate again if pressure becomes critical.
        if " critical " in message and not item.get("critical"):
            item = {"since": now, "id": secrets.token_hex(16), "critical": True}
        result[key] = dict(item, message=message)
    return result


def due(key, item, now):
    if item.get("sent"):
        return False
    # Allow transient provider outages and one collector poll during a rolling switch.
    if key.startswith("inventory/"):
        return now - item["since"] >= 120
    if key in ("quota-read", "inventory-read", "revision") or key.endswith("/heartbeat"):
        return now-item["since"] >= 300
    return True


def notify(item):
    # The private command owns the destination. It gets one short, plain line.
    if not re.fullmatch(r"[a-zA-Z0-9 .:/_%-]{1,150}", item["message"]):
        raise ValueError("unexpected alert text")
    payload = json.dumps({"id": item["id"], "alerts": [item["message"]]}).encode()
    subprocess.run(SUP.expand(SUP.FLEET["watch"]["notify"]["deliver"]), input=payload,
                   check=True, timeout=60, capture_output=True)


def monitor():
    path = SUP.ARTIFACTS / "watch.json"
    now = int(time.time())
    previous = read(path, {})
    status = assess(previous, now)
    # Never treat delivery through another channel as delivery to this one.
    channel = SUP.FLEET["watch"]["notify"]["channel"]
    old = previous.get("incidents", {}) if previous.get("delivery") == channel else {}
    incidents = reconcile(old, status["alerts"], now)
    status["delivery"] = channel
    status["incidents"] = incidents
    write(path, status)
    for key, item in incidents.items():
        if due(key, item, now):
            try:
                notify(item)
            except Exception:
                item["deliveryFailed"] = True
                item.setdefault("failedSince", now)
                print("Alert delivery failed for fleet incident", item["id"], file=sys.stderr)
            else:
                item["sent"] = now
                item.pop("deliveryFailed", None)
                item.pop("failedSince", None)
            write(path, status)


def configure_watch():
    watch = SUP.FLEET["watch"]
    SUP.require(re.fullmatch("[a-z0-9-]{1,40}", watch["notify"]["channel"]), "invalid channel")
    if watch.get("quota"):
        item = watch["quota"]
        SUP.require(re.fullmatch("[A-Za-z0-9 ._-]{1,60}", item["name"]) and item["commands"]
                    and all(type(item[k]) is int for k in ("critical", "limit")), "invalid quota")


def main():
    SUP.configure(read(HERE / "fleet.json"))
    configure_watch()
    SUP.clear_env()
    SUP.identity(SUP.COLLECTOR, SUP.registry(SUP.COLLECTOR))
    if sys.argv[1:] == ["--check"]:
        status = assess({}, int(time.time()))
        print(json.dumps({"quota": status["quota"], "alerts": status["alerts"]}))
        return int(bool(status["alerts"]))
    if sys.argv[1:] != ["--notify"]:
        sys.exit("watch.py --check | --notify")
    with (SUP.ROOT / "watch.lock").open("a") as fd:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        monitor()


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(main())
