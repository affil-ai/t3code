---
name: affil-release
description: Build, qualify, activate, and verify the Affil T3 Work fork across Ubuntu, macOS, and t3.olumbe.com. Use when releasing T3 Work, Firstmate, the desktop app, the Ubuntu runtime, the public web target, or when the user asks how to publish the fork.
---

# Affil T3 Work release

Use the repository-owned `scripts/fork-release/` workflow. Do not use
upstream GitHub Actions `preview`, `nightly`, or `stable` channels.

## Read first

Resolve paths from the repository root (three directories above this skill's
directory). Read `CONTEXT.md`, `FORK.md`, and `docs/operations/fork-release.md`.
Run the read-only doctor before changing release state:

```sh
node scripts/fork-release/doctor.mjs
```

## Canonical flow

1. Select the full commit from Affil `main`.
2. Reserve a new fork version. Never reuse a version for another commit.
3. On Ubuntu, request and build Linux. The archive's bundled client carries
   `fork-release.json`, and that client is what `t3.olumbe.com` serves.
4. On the Mac, pull the request and build/sign macOS.
5. Exchange artifacts and generate the paired manifest.
6. Qualify the exact release against installed source, schema, protocol, and
   the deployed Office worker.
7. Recheck active work immediately before activation.
8. Activate through the detached handoff. On Ubuntu this dispatches the
   `t3-fork-activation` unit, outside `t3code.service`.
9. Verify Ubuntu, Mac, and `t3.olumbe.com` separately. Ubuntu's receipt
   `health` block and an authenticated browser session are both required.
10. Clean only verified disposable build material.

On Ubuntu, from the verified checkout:

```sh
node scripts/fork-release/release.mjs request COMMIT VERSION
node scripts/fork-release/release.mjs build VERSION
```

If a persistent Mac worker is installed, let it own the handoff. Never start
a one-shot installer alongside it. Otherwise, on the Mac (substitute the
verified absolute Ubuntu checkout path):

```sh
node scripts/fork-release/release.mjs mac-pull work UBUNTU_CHECKOUT
node scripts/fork-release/release.mjs exchange VERSION work UBUNTU_CHECKOUT
node scripts/fork-release/release.mjs manifest VERSION
```

On **each host**, qualify using that host's installed source SHA:

```sh
node scripts/fork-release/activate.mjs qualify VERSION INSTALLED_SOURCE_SHA
```

After both qualifications pass, start the detached handoff on the Mac:

```sh
node scripts/fork-release/handoff.mjs start VERSION work UBUNTU_CHECKOUT
```

`mac-pull` processes the queue, not just VERSION. Inspect the queue first.
Do not rebuild obsolete requests blindly. See the guide for the Mac-only path
and the Ubuntu-only `handoff.mjs start-linux` path.

On Ubuntu, inspect `linux-x64-activation.json`, `linux-x64-installed.json`,
and `linux-x64-activation-error.json` under the release folder. The activation
record names its private pre-handoff snapshot and its SHA-256. Recovery
inside the unit only starts units, twice at most. A failed unit leaves the
server, the pre-handoff queue snapshot, and the queue for you to reconcile.

## Hard gates

- One source commit and one fork version for all targets.
- No force-push, GitHub Actions, credential changes, or broad host restart.
- Do not cancel or interrupt active T3 or Office work to make a host idle.
- Running, starting, waiting, preparing, and unheld queued work blocks
  activation. Intentionally held requests remain preserved.
- Firstmate requires the fork's server.
- Office source remains in `affil-ai/nextcard`.
- Apple signing stays on the Mac.
- Linux activation runs in its own systemd unit. Never run
  `install-detached` from inside `t3code.service`, and never add a force or
  skip flag to get past an active-work gate.
- Switching the static web directory is not a public release. The gateway
  serves the installed server's bundled client.
- A receipt alone is not provenance for the running process. On Ubuntu, run
  `node scripts/fork-release/activate.mjs verify VERSION` before reporting.
  The command is read-only, including on a busy host.
- A redirect or a 403 from the public root, or a missing browser session, is
  `inconclusive` and pending. It is never verified.
- This skill grants no new deployment, recovery, queue-disposition, or Office
  maintenance permission. Stop for missing authorization.
- Unknown schema/protocol compatibility needs review, not a bypass.

## Cleanup and reporting

Keep requests, manifests, receipts, checksums, logs, current artifacts, the
immediate previous known-good artifacts, and staged artifacts awaiting
activation. Remove only verified temporary source checkouts, dependency
directories, unpacked staging copies, and failed temporary build paths. Never
delete a release directory or a path referenced by a retained manifest or
active installer.

Report the source commit and fork version, the Linux receipt with its
`health` block, the macOS receipt and signature, the public OAuth and `/mcp`
checks, the authenticated browser check with the read-only crew and schedule
smoke, and any remaining blocker separately. A 200 at `/fork-release.json`
proves nothing for an archive built without that metadata. Do not call a
build, qualification, queued handoff, static web switch, or Mac-only install a
complete paired release.
