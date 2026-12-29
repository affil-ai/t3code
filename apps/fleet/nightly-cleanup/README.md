# Fleet cleanup

Removes finished T3 worktrees and rebuildable caches on every host of a fleet, collects a
verified report from each, and alerts one operator when something needs a person.

Everything about a particular fleet lives in one private `fleet.json`. Start from
[fleet.example.json](fleet.example.json). Hosts need Node 24, Python 3.11, Git and a signed-in
`gh`. The collector is the host that installs releases and gathers reports.

## What runs

| Loop              | Host      | Every | Does                                                                                    |
| ----------------- | --------- | ----- | --------------------------------------------------------------------------------------- |
| `nightly-tick`    | all       | 60 s  | Heartbeat. One pass per UTC hour, plus guarded 70% and 80% pressure passes              |
| `nightly-collect` | collector | 240 s | Pulls reports, runs the read-only fleet-wide pass, writes `report.md` and `health.json` |
| `fleet-watch`     | collector | 120 s | Alerts. Installed separately with `install_watch.py`                                    |

Each UTC hour is claimed once under the same host lock. A failed or interrupted live pass is never
replayed. Within each hour, pressure can trigger at most one additional pass on crossing 70% disk or
inode use and another on reaching 80%, using the same safety checks. Sustained 80%+ use at the
scheduled run is covered by that scheduled pass with no immediate duplicate while it stays high.
Resuming while pressure is still high can trigger a guarded pass. Touch
`~/.local/state/nightly-cleanup/paused` on a host to stop new passes there.

`supervisor.py placement` reports advisory disk and inode pressure and exits 0 for valid readings:
75% used recommends offload, and 80%+ is warning only with no disk-based job refusal. Treat any
nonzero exit as unavailable.

## What it never removes

- Work with uncommitted, untracked or hidden changes, or commits not on `origin`.
- A worktree with an active, queued, pinned or recent thread, a process inside it, a lease, a lock
  or an unfinished Git operation.
- Files in a checkout whose own `.gitignore` ignores everything. Git cannot show saved notes
  there, so both the worktree and its caches stay. Give such folders an `outputMarkers` file in
  their Git admin directory, so a branch switch cannot hide what they are.
- Anything it cannot read or prove. Failed lookups and timeouts keep the worktree.

Removal uses `git worktree remove` without `--force`, never prunes and never deletes a branch.
Commits that exist only locally need the manual `cleanup.mjs --archive`, then `--retire`.
Run `node cleanup.mjs --help` for the manual modes. On a host, use the copy in
`~/.local/state/nightly-cleanup/current`, which has that fleet's settings.

## fleet.json

Unknown top-level and `cleanup` settings are errors.

| Setting                       | Meaning                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                      | Public repository, full commit and path of this folder. `collectorFiles` adds other files at that commit                                                |
| `deployment`                  | Private repository. `files` go to every host, `collectorFiles` to the collector, `watchFiles` to the watchdog. `branch` must contain a watchdog release |
| `collector`, `hosts`          | Host labels, each with a `profile` and optionally a fixed T3 `identity`                                                                                 |
| `profiles`                    | How to recognise a host (`home`, `nameFile` or both) and run services on it                                                                             |
| `registry`                    | Prints the T3 environment id for a label. Needed for hosts without `identity`                                                                           |
| `transport`                   | Runs a local script on another host                                                                                                                     |
| `cleanup.stores`              | T3 folders in the home directory. Default `.t3`, `.t3-stock`                                                                                            |
| `cleanup.checkoutParents`     | Where primary checkouts live. Default home and `work`                                                                                                   |
| `cleanup.longIdleProjects`    | Projects whose worktrees always need seven idle days                                                                                                    |
| `cleanup.outputMarkers`       | Names of marker files for folders of saved output                                                                                                       |
| `jobs`, `resources`, `global` | Optional private extensions, below                                                                                                                      |
| `runner`, `render`            | Replace the public pass or report command                                                                                                               |
| `unsetEnv`                    | Variables removed before any pass or private command                                                                                                    |
| `artifacts`                   | Report folder on the collector, relative to home                                                                                                        |
| `watch`                       | `root`, `notify` and the optional `quota` and `inventory` probes                                                                                        |

Commands are argument lists. `{release}/NAME` is a staged file, `{home}` the home directory,
`{current}` the active cleanup release and `{deployment}` the watchdog's private files, which keep
their repository paths. `{current}` and `{deployment}` do not work in `resources` and `jobs`. Staged
file names must be unique. Other hosts receive only their own entry and the settings a pass needs.

### Private commands

- **`registry`** gets `LABEL`. [sprite-registry.py](sprite-registry.py) reads the registry of
  [the Sprite tools](../sprites). Here a host label is the Sprite's name. A Sprite registered under
  another label, such as a person's from [`fleet`](../README.md#labels), needs `NAME=LABEL` at the end
  of the command: `[..., "api-v2.json", "member-maya=maya"]`.
- **`transport`** gets `LABEL SCRIPT ARGS...` and must return the script's output and status.
  `env` is always set, `stageEnv` only while installing. `sprite-api.mjs script` does this.
- **`service`** of kind `directory` links loops into a folder that a keeper runs. Kind `command` gets
  `check|install NAME SCRIPT`. `check` changes nothing and fails on a conflict, and `install` can run
  again. [sprite-service.sh](sprite-service.sh) does this on Sprites.
- **`resources`** gets `state` or `delete APP NAME REFERENCE`. `state` prints
  `[{app, name, reference, workspacePath, worktreeExists}]`. `delete` prints `{"result": "deleted"}` or
  `"absent"` after its own checks; any other result is reported. A pass deletes only when the
  worktree is gone and the reference starts with the `owned` prefix for its app and ends with `-` and the
  first 10 hex digits of the SHA-256 of the worktree path.
- **`jobs`** names a module exporting `finishedJobs({live, paths})`, which returns
  `{stats, removals}` or `null`. It may remove finished automated work sooner. Build it on `context`,
  `assess` and `operate` from `cleanup.mjs`. Pass `context(classify, {disposableHead})`, where
  `classify(db, threads)` returns a map from thread id to `{path, branch}` and
  `disposableHead(path, commit)` vouches for a generated commit.
- **`global`** gets `--reports DIR --expect LABELS`, never `--live`. It prints
  `{"mode": "dry-run", "allMachinesReported": true, "lines": [], "needs": []}`. `lines` go into the
  report and `needs` into its list for a person. Other fields are kept in its file.
- **`watch.quota.commands`** each print a JSON list whose items have a `name`.
- **`watch.inventory`** prints `{"alerts": []}`. Alert text stays on the host.
- **`watch.notify.deliver`** gets `{"id", "alerts": [LINE]}` on standard input. Use `id` to drop repeats:
  a lost acknowledgement is sent again with the same one. `check` proves delivery would work and sends
  nothing. Deliver to a person. Do not wake an agent from it.

## Deploy

Commit `fleet.json` and its files to the private repository and push. On the collector, check out
the public commit it pins, then from this folder:

1. `./deploy.py FLEET_JSON PRIVATE_SHA dry-run`. Wait for every host and read the report.
2. Turn off any older cleanup schedule and let running passes finish.
3. `./deploy.py FLEET_JSON PRIVATE_SHA live --legacy-drained` in the same UTC hour as the dry run.
   Live passes start at the next UTC hour, so check that each host has room until then.
4. `./install_watch.py FLEET_JSON PRIVATE_SHA --stage`, then `--enable` within 30 minutes, once
   the collector has confirmed live cleanup.

Every byte must match a published commit, and each host checks its identity and file hashes before
switching. If a rollout stops partway, pause the hosts that switched or apply `dry-run` again.
Loops read the active release on every turn, so an update needs no restart. Older launchers which
name another path do.

`supervisor.py check` prints the fleet's health and exits 1 when anything is wrong.

## Alerts

One message per incident, and another only if disk or inode use becomes critical:

- 95% used, or 90% still used after a later scheduled live pass.
- A missing host, failed pass, incomplete report or failed action.
- The quota at `critical`, or an inventory exception seen twice.

Missing hosts, failed probes and release mismatches wait five minutes. Hosts between 80% and 90% show
in `health.json` only.

## Test

Offline, with temporary homes and repositories:

```sh
node --test test-*.mjs
python3 test_supervisor.py
python3 test_watch.py
```
