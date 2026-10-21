# Fork release checks

This is the canonical Affil T3 Work release procedure. It is separate from
the upstream GitHub Actions release workflow. Do not use upstream
`preview`, `nightly`, or `stable` workflow channels for an Affil release.

The fork owns its release tooling under `scripts/fork-release/`. It must not
depend on a separate machine-configuration repository. Host credentials and
release checkpoints stay in private local state.

The release driver supports private requests, isolated host builds, and a
Mac-side pull of Ubuntu requests. Building does not install either artifact.
From the repository root:

```sh
node scripts/fork-release/release.mjs request <full-canonical-commit> <fork-version>
node scripts/fork-release/release.mjs build <fork-version>
node scripts/fork-release/release.mjs queue
# On the Mac, using an existing SSH alias and the Ubuntu checkout:
node scripts/fork-release/release.mjs mac-pull <ssh-alias> <absolute-ubuntu-checkout>
node --test scripts/fork-release/release-check.test.mjs
node scripts/fork-release/release-check.mjs preflight
node scripts/fork-release/release-check.mjs cutover-time
node scripts/fork-release/release-check.mjs verify-artifacts /path/to/manifest.json
```

Requests and per-platform build receipts live under
`~/.local/state/t3-fork-release` (override with `T3_FORK_RELEASE_STATE`).
A version is permanently bound to its source commit. Repeated builds verify
the recorded artifact instead of rebuilding. A lock blocks concurrent builds;
after a crash, inspect its owner before removing that exact stale lock.
Failed attempts and their private logs remain available for diagnosis.

Linux builds need Node 25.7 or later for the single executable and Cargo for
the resource monitor. macOS builds need the native build dependencies described
in `FORK.md`. The driver uses the source's exact pnpm version and builds its own
resource monitor; it does not reuse unproven installed binaries.

The Mac pull command is one bounded queue pass, not an installed daemon.
It uses outbound SSH from the Mac; it does not require an inbound Mac port.
Mac builds are signed with the local Apple Development identity before hashing.
That identity must already exist in the Mac keychain.

## Release state model

Use these states in release reports:

1. **Prepared**: one fork version is bound to one source commit.
2. **Built**: host artifacts and the matching web payload exist.
3. **Exchanged**: paired artifacts are present and checksums match.
4. **Qualified**: installed source, protocol, schema, and Office compatibility
   pass for the exact release.
5. **Activated**: the target host installed the release.
6. **Served**: the public gateway serves the installed server's bundled client
   at the exact version.
7. **Verified**: receipts, live API metadata, public OAuth and MCP checks, and
   an authenticated browser session pass.

A build receipt is not an install receipt. An install receipt is not web
verification. Report Mac, Ubuntu, and public web targets separately.

## Paired release

### Public web is the installed server's bundled client

`https://t3.olumbe.com` is **not** the upstream Vercel app. The gateway
(`t3-work-web.service`) sits behind Cloudflare Access. It forwards browser
traffic to Ubuntu's browser proxy on port 3779, and the proxy serves the
client that ships inside the installed server archive. Only the exact MCP and
OAuth allowlist (`/mcp`, the OAuth endpoints, and their `.well-known`
metadata) goes directly to the server on port 3778. Do not change the
gateway's authentication, credentials, tunnel, or service configuration.

The static directory under `~/.local/share/t3-work-web/current` is not the UI
users load. `web.mjs publish` can still switch it, and Linux activation still
requires the staged `web/` payload before it will restart the server, but
switching that directory proves nothing about the public release. Ubuntu
activation does not publish it. Mac-only activation touches neither Ubuntu nor
the public web. If you switch the static directory, report it as a staged
artifact only.

Linux `release.mjs build` writes `fork-release.json` into the archive's
bundled client with the source SHA, release version, and every asset
checksum. Those are the bytes the gateway serves, so that file is the
provenance to check. An archive built before this metadata existed carries no
such file. For it, the gateway answers `/fork-release.json` with the client's
HTML fallback, so a 200 at that URL is never proof on its own. Verification
compares the exact `index.html` and entry asset bytes instead and records the
metadata as `legacy-absent`.

To finish Ubuntu and public web after an earlier Mac-only install, stage and
qualify the matching Ubuntu release, then run
`node scripts/fork-release/handoff.mjs start-linux VERSION` on Ubuntu.
This starts one detached user service (`t3-fork-release.service`), not a timer.
It waits at most 24 hours for idle, rechecks all activation guards, and runs
the Linux activation described below. It never reinstalls the Mac or cancels
work. Inspect `handoff-linux.json`, `handoff-error.json`, and the platform
install log. A second installer is rejected by the fixed service name and
shared lock. Its final phase, `ubuntu-and-bundled-web-origin-verified`, still
leaves browser verification pending.

### Linux activation runs outside the server

On Ubuntu, `node scripts/fork-release/activate.mjs install VERSION` dispatches
one transient user unit, `t3-fork-activation`, with `systemd-run --wait`, and
reads `linux-x64-installed.json` when that unit exits. The unit runs the
installer with `install-detached`. The installer refuses to run inside the
`t3code.service` cgroup, because the native updater restarts that service and
would kill an installer living in it. This holds whether a chat hosted on the
server, an SSH session, or the Mac handoff invoked it. The `start-linux`
handoff above already runs in its own unit and calls the same activation.

Before the update, the installer rechecks idle, writes a private snapshot of
the queued runs inside its activation attempt directory, and records that
file's SHA-256 in `linux-x64-activation.json`. The same active-work gates apply
as on every other path. There is no force or skip flag. The installer runs the
native updater once from a loopback-only artifact mirror. It then starts `t3code.service` and waits,
bounded, for the direct server on port 3778 to report the exact version and
protocol 2. Only then does it start the existing browser proxy, whose unit
pulls in the token refresh it depends on, and then the gateway. It never mints
a credential or edits a service.

Recovery is two bounded passes, and each pass only runs `systemctl --user
start`. A pass never repeats the update, restarts a unit, cancels work, or
rolls back the binary or the database. A rerun of `install` for a version
that already has a receipt with the matching commit skips the updater and only
starts and verifies. After the second failed pass the unit exits non-zero and
`linux-x64-activation-error.json` records the reason. Every phase is
checkpointed in `linux-x64-activation.json`: `updating`, `updater-failed`,
`starting-server`, `starting-proxy`, `recovering`, `recovery-required`,
`origin-verified`, and `failed`. A failed activation needs operator
reconciliation of the server, the snapshot, and the queue. Nothing restores
the previous binary or database for you.

### What the Ubuntu receipt proves

The installed receipt's `health` block records these checks separately:

- The Linux archive's size and SHA-256 match the manifest, and the installed
  `t3` binary and every bundled client file match the archive's bytes.
- The `t3code.service` main PID, taken from systemd and never from a process
  name search, runs the installed release executable with the exact binary hash.
- The direct server and the browser proxy both answer the exact version,
  protocol 2, and the same environment ID, and the proxy returns a protocol-2
  shell snapshot.
- The proxy serves the exact `index.html` and entry asset bytes.
- The public origin answers the OAuth resource and authorization metadata with
  the HTTPS origin, and `/mcp` answers 401 with a Bearer challenge.
- The public root route serves the same client bytes.

A redirect or a 403 on the public root, or any check that needs a browser
session, leaves the public client `inconclusive` and the receipt status
`inconclusive` with `browserSession: pending`. That is a pending result, not a
failure and not a pass. A receipt is evidence that one run reached
`installed`. It is not provenance for the process running now. On Ubuntu, run
`node scripts/fork-release/activate.mjs verify VERSION` before reporting.
This command is read-only and can run while the host is busy. Check `verifiedAt`
against the service's start time when consulting an earlier receipt.

Finish in a browser signed in through Cloudflare Access at
`https://t3.olumbe.com`. The page must load from that origin, the connected
environment must show the Ubuntu environment ID and version, and a read-only
crew and schedule smoke must pass: open an agent, list its tasks, and list the
scheduled tasks. Change no credentials, authentication, or network settings
to get there. If Access requires sign-in you cannot complete, report that
exact blocker. Never create temporary tokens or weaken Access for
verification. Report Mac installed, Ubuntu installed, and public web verified
separately.

Keep requests, receipts, web metadata, current assets, and the previous known-good
artifacts. Delete only disposable build checkouts after preserving their logs.
Never remove an artifact referenced by a retained manifest.

For Ubuntu-only initiation, install the Mac pull worker once with
`node scripts/fork-release/worker.mjs install /private/path/config.json`.
The private config names `host` (an existing outbound SSH alias), `repo`
(the Ubuntu checkout), `minimumVersion` (excludes obsolete prepared requests),
and `mac`/`linux` objects containing the verified installed `version` and
`commit`. A bootstrap `sharedDiff` is optional and must be the reviewed digest
reported by qualification. After the first release, installed receipts provide
the baseline; bootstrap commits are never reused for a different version.

The worker is a user LaunchAgent, not GitHub Actions or a T3 schedule. It
polls Ubuntu requests, waits for the Linux build receipt, builds/signs on Mac,
exchanges both artifacts, qualifies compatibility, and waits for idle before
activation. It uses the same single-writer handoff lock. Unknown provenance or
compatibility failures stop it with `worker-status.json` set to `needs-review`.
An offline Ubuntu host waits without installing. Keep the Mac awake for builds.
Do not run the one-shot handoff while this worker is installed.

With the worker installed, future releases need only `request` and `build` on
Ubuntu. The following manual sequence remains useful for diagnosis or hosts
without the worker:

Initiate the release on Ubuntu with `request` and `build`. Use the full commit
from canonical Affil main and a new version. On the Mac, run `mac-pull`, then:

```sh
node scripts/fork-release/release.mjs exchange VERSION SSH_ALIAS REMOTE_CHECKOUT
```

This transfers both artifacts over SSH, checks their hashes on each host, and
writes paired manifests. It does not install anything. Transfer attempts use
unique files and preserve previous artifacts.

Before activation, identify the source commit of each installed runtime. On
each host run:

```sh
node scripts/fork-release/activate.mjs qualify VERSION INSTALLED_SOURCE_SHA
```

Qualification requires unchanged server and contracts source. It records the
current installed version and database schema fingerprint. Changes to those
sources require a separate database and protocol review; this tool does not
override that gate. If shared source changed, inspect its full diff and pass
the reported SHA-256 as the fourth argument only after confirming it does not
change database or protocol compatibility. The receipt records that reviewed
diff. Do not guess the installed source commit.
Linux qualification also tests the deployed Office worker's version predicate
and the live orchestration protocol. The Office worker remains in Nextcard.

Once both qualifications pass, start the detached installer from the Mac:

```sh
node scripts/fork-release/handoff.mjs start VERSION SSH_ALIAS REMOTE_CHECKOUT
```

For an explicitly requested Mac-only installation of a qualified client-only
change, use `start-mac` with the same arguments. Both artifacts must still be
staged and the Mac compatibility review must pass. It waits for local idle,
does not restart Ubuntu, and records `mac-installed` instead of paired success.
Reconcile the Ubuntu rollout separately; never report both hosts installed.

The one-shot launchd job waits up to 24 hours for both hosts to be idle. It does
not create a recurring schedule. It runs `activate.mjs install` on Ubuntu over
SSH, which dispatches the Linux activation unit and returns when that unit
exits. It then installs the Mac bundle through a graceful quit and
LaunchServices relaunch. It never force-kills the app. This works when the
initiating chat is hosted in the Mac app: the installer waits until the chat
turn has ended.

The Mac must stay awake and connected. An existing launchd job is never replaced.
Inspect its private `handoff.json`, `handoff-error.json`, and `handoff.log` before
retrying. After a completed or exited job, remove only
`gui/UID/com.affil.t3-fork-release` with `launchctl bootout` before starting a new
release. Never remove a running job or its lock to bypass pending work.

An install can finish on one host while the other becomes busy. Check each
platform's `*-installed.json`. A failed or interrupted activation without a
receipt requires reconciliation; the version string alone is not provenance.
Keep the previous runtime and app bundle. No automatic database restore or
binary rollback is attempted after startup.

The installer verifies target API versions, and on Ubuntu the receipt's
`health` block. This is not UI acceptance. Verify local and remote threads,
repository navigation, browser proxy access, and Office behavior in the actual
clients before marking the release complete.

`manifest <fork-version>` combines both local platform receipts.
`check-deploy <fork-version>` verifies both local artifact files and reads
the live T3 database read-only. Running, starting, preparing, waiting, and unheld
queued runs block it. Only queued rows with an explicit JSON boolean
`queueHeld: true` are counted separately as `heldQueued`; those preserved requests
do not block idle. Missing hold flags mean unheld. Invalid JSON, unknown statuses,
inconsistent status fields, and malformed hold flags fail closed. No queue row,
message, or hold flag is changed. A stale running row still blocks.
Neither command installs software. Compatibility, migration
reversibility, and a fresh activity check are still required at activation.

The migration preflight reads the source and destination GitHub main refs and
the destination Actions setting. It changes nothing. Disable destination
Actions before publishing the migrated main: inherited workflows can deploy
on pushes. Fork releases use host-local builds, not GitHub Actions.

Re-read the source main at the authorized cutover time. A previously prepared
artifact must be rebuilt if the source changed. After the migration, the
destination becomes canonical; retries must not overwrite new destination work
from the former source.

For diverged histories, a successor commit can use the exact source tree with
the destination and source commits as parents. This permits normal fast-forward
updates without merging old destination features into the resulting tree.
Check for concurrent ref changes before publishing.

## Artifact verification

A manifest has schema `1`, repository `affil-ai/t3code`, a full canonical
`commit`, a unique fork `version`, and two `artifacts`. Each artifact has
`platform` (`linux-x64` or `darwin-arm64`), matching `commit` and `version`,
local `path`, positive `bytes`, and lowercase hex `sha256`.

Verification streams each file and checks its size and digest. A passing hash
check proves byte integrity, not provenance, compatibility, or deployment
approval. Keep manifests outside Git.

Build both artifacts from the same canonical commit in isolated build
directories. Keep repository `node_modules/.bin` first on PATH to prevent
global `vp` recursion. Mac signing credentials stay on the Mac.

## Deployment boundaries

The deploy implementation must call the time, source, and activity guards
immediately before its mutations. Running a check manually does not protect
a later independent command. Missing activity observations must block
installation.

Stage and test both artifacts before activation. Recheck active and pending
work on every affected environment. Use a graceful Mac installer. Check
database migration reversibility before treating previous binaries as a
rollback plan.

The Office worker remains in Nextcard. Inspect its deployed compatibility
checks and test its protocol before updating the shared T3 server. Leave a
compatible worker unchanged. A local checkout's version pin is not evidence
of deployed worker behavior.

## Cleanup

After activation and live verification, remove only verified disposable build
material. Keep requests, manifests, checksums, qualification records,
installation receipts, publication receipts, private logs, the current
artifact, the immediate previous known-good artifact, and staged artifacts
awaiting activation.

Never delete a release directory or its request metadata. Never delete a path
referenced by a retained manifest, active installer, or worker. Remove only
temporary source checkouts, dependency directories, unpacked staging copies,
and failed temporary build paths. Check free space again after cleanup.
