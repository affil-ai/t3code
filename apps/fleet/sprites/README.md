# Sandbox fleet

Gives each person a cloud sandbox running stock T3 Code, linked to your own T3 server, and lends threads short-lived workers for tests and releases. It runs on [Fly Sprites](https://sprites.dev) by default. [DRIVER.md](DRIVER.md) explains how to use another platform.

You need a main machine with T3 running (`t3 serve`), Linux, bash, Node 24, Python 3.9, `git`, `jq` and `flock`. Nothing else in this repository is required.

## Set up on Fly Sprites

1. Save an organization token in `~/.config/sprites/token` (mode 0600).
2. Write `~/.config/sprites/api-v2.json`: `{ "beta": "2026-12-01" }`. `tokenFile` and `baseUrl` are optional.
3. Copy `fleet.example.json` to `~/.config/sprites/fleet.json` and set `project`.
4. Turn on linked environments in T3's Settings → Labs.
5. Run `./install-sprites`. It checks the settings before it replaces anything.
6. Run `~/ops/sprites/sprite-golden-refresh` to build the template, then `~/ops/sprites/sprite-new alice alice`.

## Commands

| Command                                   | What it does                                                                                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sprite-new <name> "<label>" [--refresh]` | Creates or repairs a sandbox: fork or full install, own identity, link, project, registry row, checks. Safe to run again. `--refresh` resends the setup bundle and restarts T3 there |
| `sprite-check <name> [deep]`, `--all`     | One `ok` or `FAIL` line per item. Changes nothing                                                                                                                                    |
| `sprite-link.sh <name>`                   | Links this T3 server again, replacing a link to an earlier identity                                                                                                                  |
| `sprite-delete <name>`                    | Deletes it, then unlinks, revokes, forgets                                                                                                                                           |
| `sprite-golden-refresh`                   | Updates the template and publishes a checkpoint for new forks                                                                                                                        |
| `sprite-nightly --all`, `<name>`          | Moves idle sandboxes to the newest T3 nightly, [canary first](#t3-updates)                                                                                                           |
| `sprite-rules <name>`                     | Runs the `rules` hook                                                                                                                                                                |
| `sprite-dev-open <name>`                  | Opens the three dev ports. Refused unless `publicDevUrls` is true                                                                                                                    |
| `sprite-api.mjs`                          | The platform calls, one at a time. Run it without arguments for the list                                                                                                             |

`release-sprite` runs from a T3 thread, which owns at most one lease (`T3CODE_THREAD_ID`):

```text
release-sprite status|acquire|resize [check|qa|gate|release]
release-sprite prepare SHA | run SHA -- COMMAND ... | gate PR SHA | wait
release-sprite release
```

Jobs check out the pushed commit in a fresh worktree, run `project.install`, then the command. `acquire` needs the reaper, which removes interrupted, abandoned and idle leases: run `release-reaper.sh` under any service manager, or `install-sprites --reaper` if you use the `~/ops/services` keeper. `--nightly` does the same for T3 updates.

## T3 updates

`sprite-nightly --all` updates one machine, the canary, before any other. A busy sandbox waits for the next pass.

- **With a template**, the template is the canary. Unless it updates and verifies, no sandbox changes. A template that is unfinished or missing from the registry also stops the pass; run `sprite-golden-refresh`.
- **Without a template**, the first registered sandbox that is not busy is the canary. If it fails, the pass stops there. That sandbox is a person's, so make a template if a bad nightly must never reach one.

`sprite-golden-refresh` makes the template. Personal sandboxes work without it, but leases need its checkpoint on a platform that can fork, such as Fly. `sprite-delete` on the template returns the fleet to working without one.

## Settings

`fleet.json` holds no secrets. Unknown or malformed settings stop every command.

| Setting                     | Default                               | Meaning                                                                                                                        |
| --------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `template`                  | `v2-golden`                           | Machine that new sandboxes and leases are forked from                                                                          |
| `autoApprovePrefix`         | `v2-`                                 | Names whose creation, change and deletion need no approval. Empty approves nothing                                             |
| `cpus`, `ramGiB`            | 16, 32                                | Size of a sandbox                                                                                                              |
| `t3Bin`, `t3Base`, `t3Url`  | `~/.local/bin/t3`, `~/.t3`, port 3773 | The main machine's T3                                                                                                          |
| `t3Login`                   | none                                  | Saved `{ t3Url, accessToken }` for thread checks. Without it each check issues a read-only session that lasts ten minutes      |
| `driver`, `apiTransport`    | none                                  | Another platform's driver; or, for the Fly driver only, another way to reach the Sprites API                                   |
| `hostSuffix`, `guestHome`   | `.sprites.app`, `/home/sprite`        | Domain of every machine, and the home folder inside it                                                                         |
| `agentPackages`             | Claude Code, Codex                    | npm packages installed in the sandbox                                                                                          |
| `publicDevUrls`             | `false`                               | Open `dev-url` ports to anyone with the link                                                                                   |
| `gateOnly`                  | none                                  | Text that `run` refuses, so it only runs through `gate`                                                                        |
| `hooksDir`, `requiredHooks` | `~/.config/sprites/hooks`, none       | Private hooks, and those that must be present                                                                                  |
| `project`                   | empty repository                      | `repo`, `branch`, `dir` (under `work/`), `title`, `install`, and `dev` (the default `dev-url` command, which must use `$PORT`) |

Lease names always start with `v2-release-`. Leases always use `api-v2.json`.

## Approvals

A change to a name outside `autoApprovePrefix` runs the `approve` hook. Without its consent the command stops with status 3. After a person agrees, run it again with `SPRITE_AUTO_APPROVE=<name>`. `sprite-delete` asks before it changes anything else, so a refused delete leaves the sandbox linked and working. If a delete stops partway, run it again to finish.

## Hooks

Keep company-specific steps and credentials here, outside this folder. Hooks are executables in `hooksDir`. They can source `$SPRITES_HERE/sprite-lib.sh`.

| Hook                                     | Arguments                               | Purpose                                                                                         |
| ---------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `approve`                                | action, name                            | Exit 0 to allow a change                                                                        |
| `bundle`                                 | folder                                  | Add files: `home/` is copied into the sandbox's home, `t3-settings.json` becomes T3's settings  |
| `rules`                                  | name, `permanent` or `lease`            | Install and verify agent rules. Runs on every provision                                         |
| `credential-issue`                       | name, label                             | Give the sandbox its own credential. Print `current` or `changed` last. Runs on every provision |
| `credential-revoke`, `credential-absent` | name, label; name                       | Revoke it, and confirm it is gone. Run after deletion. Installed with `credential-issue`        |
| `post-provision`                         | name, host, environment, project, label | Anything else, such as routing                                                                  |
| `verify`                                 | name, host, label, `quick` or `deep`    | More `ok`/`FAIL` lines from the main machine                                                    |
| `delete-allowed`                         | name, host, environment                 | Exit nonzero to keep a sandbox that is still in use                                             |
| `gate.sh`                                | PR, SHA                                 | Text run in the job's checkout. Exit 0 pass, 1 fail, 2 missing, 3 running, 77 unreadable        |

`hooksDir/guest/` is copied to `~/.config/sprite-fleet/hooks/` in every sandbox, so put no secrets in it. `serve-env` and `job-env` are sourced before T3 and before a job; `pre-install`, `post-install`, `verify` and `autosync` are executables.

A disposable fork can set `SPRITE_LEASE_EARLY_CREDENTIAL=1` when its `credential-issue` hook supports `SPRITE_STOP_T3=1`. The hook must stop T3 and write the new credential outside the T3 secret store, which reidentification clears. Otherwise credential issuance runs after reidentification.

An optional `guest/pre-job-install` executable receives the new checkout path. Exit 10 only when its dependencies are fully prepared. Exit 0 to run the configured install. Other exits fail the job.

`gate` checks before and after the hook that the checkout is clean and that both it and GitHub's `refs/pull/<PR>/head` are at the commit.

## With the worker broker

Set the [worker broker](../worker-broker/README.md)'s `workerPrefix` to `v2-release-`, `reservedNames` to the template, `hostPatterns` to match the host names (for Fly, `["{name}-*.sprites.app"]`), and `profileSpaceGiB` to `{ "check": 8, "qa": 10, "gate": 12, "release": 4 }`.

## Limits

- Everyone with a sandbox's address reaches T3's own sign-in page. Paths under `/__` need that sandbox's hold key or one-time code.
- The hold key gives full control of a sandbox. Keep `~/.config/sprites` private.
- A template's bundled files, including any credentials, are in every fork.
- `sprite-nightly` follows `t3@nightly` and reads T3's internal database to prove a sandbox is idle. It stops safely when the layout is unfamiliar.

## Test

```sh
cd apps/fleet/sprites/tests && python3 -B -m unittest
```

The tests need Python 3.11. They use no account and call no provider. `python3 -B test_lifecycle.py -v` takes the real commands through a template, a fork, a lease, jobs and deletion on the local example driver.
