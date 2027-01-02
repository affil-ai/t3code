# Worker broker

Lets threads on permanent [Sprites](https://sprites.dev), or machines of [another provider](#another-provider), lease temporary workers without holding machine-creation access. A thread asks with `worker`. The `worker-broker` service on one trusted host pulls the request, checks who sent it, runs the deployment's own runner for that Sprite and thread only, and writes the answer back.

This folder works on its own: it needs Python 3 (tested with 3.14), Node for the remote exec program, and a stock T3 server on the host. It holds no deployment identity. Names, domains, profiles, policy and paths come from private settings on the broker host.

| File                                             | Runs on                        | Role                                                              |
| ------------------------------------------------ | ------------------------------ | ----------------------------------------------------------------- |
| `worker`                                         | Sprite (`~/.local/bin/worker`) | Client: local pressure, requests, waiting, durable answers        |
| `worker-broker`                                  | Host (`~/ops/worker-broker`)   | Service: pull, verify, budget, run the runner, answer, reconcile  |
| `worker-broker-service.sh`                       | Host keeper                    | Starts `worker-broker serve`                                      |
| `install-worker-broker`, `install-worker-client` | Host                           | Installers. The client one also writes the Sprite's `client.json` |

## Use

```text
worker status [PROFILE]            local pressure, and this thread's worker
worker acquire [PROFILE] [--link]  lease; --link also links the worker to this Sprite's T3
worker resize PROFILE | prepare SHA | run SHA -- COMMAND ... | gate PR SHA | wait | release
worker preview create              read a preview request from stdin and print its URL and expiry
worker preview stop                stop the current thread's isolated preview
worker result [ID]                 an answer again
```

Exit codes: 0 done; job actions pass the job's own code; 1 failed or refused; 64 usage or not configured; 75 still pending. Commands are stored and logged, so keep secrets out of them.

With `--link`, the thread can call `delegate_task` with the `environmentId` and `projectId` from the answer. The broker removes the link after release.

## Isolated previews

To enable previews, set `previewSprite` to the absolute path of the [preview runner](../sprites/preview-sprite) and run its separate keeper. The broker counts pending creates and the runner's leases under `registryDir/preview-leases`, including expired leases until the keeper removes them. The defaults allow one per environment (`maxPreviewsPerEnvironment`) and four total (`maxPreviewsTotal`). Release workers have separate budgets.

`worker preview create` reads up to 1 MiB of UTF-8 JSON containing a full commit `sha`, an `app` such as `apps/web`, a `convex` development origin (empty for apps without Convex), and `files` mapping up to 256 relative paths to base64 contents or `null` for deletion. The runner verifies the app and development target. Never include secrets.

The client stages a private file beside the outbox. The broker verifies its digest and passes it to the runner on stdin. The client removes the file on a final answer or the next submission after completion. Creation returns `{url, expiresAt}` and stop returns `{"stopped":true}` after verified removal.

## Install

1. Write `~/.config/worker-broker/config.json` (mode 0600) from `config.example.json`, with `"enabled": false`.
2. `./worker-broker check` lists the settings and host files that are missing.
3. `./install-worker-broker`. It refuses an enabled but incomplete config before replacing any installed file.
4. `./install-worker-client NAME` for each Sprite.
5. Add the names to `sprites` and set `"enabled": true`.

`enabled`, `sprites`, `profiles`, budgets and lease ages are read again on every poll. Restart the service after changing any other setting, and rerun `install-worker-client` after changing one that `client.json` carries: `hostLabel`, `workerPrefix`, `reservedNames`, `profileSpaceGiB`, `defaultProfile`, `deniedRunArguments` or `remoteRoot`.

## Settings

Required to enable:

| Setting                                         | Meaning                                                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `sprites`                                       | Permanent Sprites to serve                                                                                        |
| `permanentPrefix`, `workerPrefix`               | Name prefixes. They must not overlap. Worker names are the prefix plus 16 hex digits                              |
| `hostPatterns`                                  | Hosts a machine may be reached at, such as `{name}-*.machines.example`. See [Another provider](#another-provider) |
| `profileSpaceGiB`, `profiles`, `defaultProfile` | The runner's profiles with the disk space each checkout needs, those Sprites may lease, and the client's default  |
| `t3Url`, `t3Login`                              | The host's own T3 server, over plain HTTP on loopback, and the file with its login. See [T3 login](#t3-login)     |

Optional: `labels` (registry labels of Sprites whose label is not their name, such as `{ "member-maya": "maya" }`; see [Labels](../README.md#labels)), `reservedNames` (templates that may never be served or request workers), `deniedRunArguments` (argument text mapped to the refusal message), `hostLabel` (how messages name the host), `maxLeasesPerEnvironment` (1), `maxLeasesTotal` (4, counting every lease on the host), `maxLeaseSeconds` (10800), `maxRequestAgeSeconds` (600), `pollSeconds` (20), `maxConcurrent` (4), `allowLink` (true), and the paths `releaseSprite`, `spritesDir`, `registryDir`, `leasesDir`, `remoteHome` and `remoteRoot`.

## T3 login

The broker asks the host's T3 server which threads run on a Sprite, through `/mcp`, the endpoint every outside agent uses. The Sprites must be linked to that server, with **Linked environments** on in **Settings → Labs**. Read-only access is enough. `t3Login` is an absolute path to one of:

- **A token file** for the broker alone. On the host, as the user that runs T3 and the broker (add `--base-dir` when T3 does not use `~/.t3`):

  ```sh
  (umask 077; t3 auth session issue --subject mcp-client --scope orchestration:read \
    --ttl 30d --label worker-broker --token-only > /srv/worker-broker/t3-login)
  ```

  `/mcp` accepts only the `mcp-client` subject, and no other part of T3 does.

- **A saved login**, JSON with `t3Url` and `accessToken`, such as the chat bridge's `t3-login.json`. It counts only when its `t3Url` has the same origin as the setting; `localhost` and `127.0.0.1` differ.

The file must be readable by its owner only (mode 0600). It is read for every check, so replace it before it expires; no restart is needed. The token is never put in arguments, the environment or logs. While it is missing, expired or refused, the broker logs `thread-check-failed` with the reason and serves no new request. Revoke it under **Settings → Sharing & access**.

## Another provider

The broker itself knows no provider. To use other Linux machines, provide the parts under [What the deployment provides](#what-the-deployment-provides) and set:

- `hostPatterns`: `{name}` stands for the machine's registered name and `*` for letters, digits and hyphens inside one label. The last two labels must be literal, and a port may follow. Keep `{name}` when the provider puts it in the host, because it ties each key to its machine. Without it, that tie rests on the registry and the runner alone.

  | Hosts                          | Pattern                     |
  | ------------------------------ | --------------------------- |
  | `member-a-x1.machines.example` | `{name}-*.machines.example` |
  | `member-a.fleet.example:8443`  | `{name}.fleet.example:8443` |
  | `8080-k3j9x.sandbox.example`   | `8080-*.sandbox.example`    |

- `spritesDir`: a folder whose `sprite-api.mjs` implements `put` and `run` for that provider. `<name>.api` can hold any one line it needs, such as a config path.
- `remoteHome` and `remoteRoot`: the user's home on the machines, and a folder the front proxy may serve.

## What the deployment provides

- **Runner** (`releaseSprite`, default `~/.local/bin/release-sprite`): accepts `acquire|resize PROFILE`, `prepare SHA`, `run SHA -- COMMAND`, `gate PR SHA`, `wait` and `release`, with the lease owner in `T3CODE_THREAD_ID`. It prints one JSON object last. A lease has `name`, `host`, `profile`, `phase`, `environmentId` and `projectId`; a job has `exit`; a release has `verifiedAbsent`. It keeps each lease at `<leasesDir>/<sha256 of owner>.json`, returns the existing lease on a repeated acquire, refuses to release a busy worker, and reaps idle ones.
- **Registry** (`registryDir`, default `~/.config/sprites`): `registry.tsv` with tab-separated name, host, T3 environment id, project id and label (for a permanent Sprite its name, or exactly the one `labels` gives it), plus `<name>.hold` (front proxy key) and `<name>.api` (value for `SPRITES_API_CONFIG`).
- **Remote exec** (`spritesDir/sprite-api.mjs`): `put NAME REMOTE LOCAL MODE` and `run NAME SCRIPT SECONDS`. It must honor `SPRITE_AUTO_APPROVE` as a name prefix; the broker passes `!none` so nothing is approved automatically.
- **Front proxy** on each machine: `GET /__file?root=&path=&max=` with the hold key as a bearer token, and `GET /__pair/<hold key>` on workers. `~/.sprite-name` holds the machine's name.
- **Keeper**: `~/ops/services/keeper.sh` runs the scripts in `~/ops/services/enabled`.

## Trust

- **Environment** comes from the transport, never the request: the broker reads each Sprite's outbox over TLS from its registered host with that Sprite's own key. Redirects and proxies are refused, a host outside `hostPatterns` is never contacted, and a host that two registry rows share is not served.
- **Thread**: a request counts only while the host's T3 server lists that thread as active on that Sprite. The linked environment must also name itself, so an answer about other threads is never used. No clear answer means no.
- **Owner**: leases belong to `broker:<environment>:<thread>`, so a thread can act only on its own lease.
- **Execution**: the host runs only the runner, with a fixed action and validated arguments, and no shell. A `run` command executes on the worker.
- **No recursion**: workers and reserved names are never polled, and a client without settings refuses to ask.
- **Replays**: a request id runs once. Reuse from another Sprite is refused, and an altered copy is ignored. Interrupted requests are answered as failed after a restart, never run again.

## Limitations

- Threads on one Sprite share a Unix user, so one running thread can forge a request naming another. Isolation between Sprites holds.
- A wrong hold key looks like an empty outbox, because the front proxy answers 404 for both.
- If remote exec is down, answers wait on the host and are sent again while the request stays in the outbox.

## Test

```sh
python3 -I -B -m unittest discover -s apps/fleet/worker-broker -p 'test_*.py'
```

The tests use fakes in throwaway folders, with a small MCP server on loopback for T3. They never call a provider or a real T3 server.
