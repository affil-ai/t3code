# Sandbox driver contract

The fleet scripts never call a sandbox provider themselves. They call `sprite-api.mjs`, which calls a driver. To use another platform, write one module and name it in `fleet.json`:

```json
{
  "driver": "/srv/fleet/my-driver.mjs",
  "hostSuffix": ".sandboxes.example",
  "guestHome": "/home/worker"
}
```

`drivers/fly-sprites.mjs` is the default. `drivers/local-example.mjs` is a small example to copy. It isolates nothing, so use it only to read and test.

## The module

Its default export receives `{ config, fleet }` and returns the driver, or a promise of it. `config` is the parsed API config (`~/.config/sprites/<name>.api` picks the file) and holds whatever the driver needs. `fleet` is the checked `fleet.json`.

Every method takes one object. Methods may be async and throw on failure. `approved` says a person or the auto-approve prefix allowed this change.

| Method    | Input                                            | Result                                                                     |
| --------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| `get`     | `name`                                           | The machine record, or `null` when it does not exist                       |
| `create`  | `name, label, cpus, ramGiB, approved`            | Returns once it exists                                                     |
| `destroy` | `name, approved`                                 | May finish in the background; succeeds when already gone                   |
| `exec`    | `name, script, stdin?, timeoutSeconds, approved` | `{ stdout, stderr }`. Runs `bash -c script` as the T3 user with `HOME` set |

Optional. Leave out what the platform cannot do; the scripts ask with `sprite-api.mjs can <verb>`.

| Method                      | Input                                                      | Without it                                                                  |
| --------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| `upload`                    | `name, path, data, mode, approved`                         | Files travel through `exec` standard input. A relative path is under `HOME` |
| `checkpoint`, `checkpoints` | `name, id, approved`; `name` → `[{ id }]`                  | The template is updated but never published                                 |
| `fork`                      | `source, checkpoint, name, approved`                       | Every sandbox and lease is a full install, which takes minutes longer       |
| `configure`                 | `name, approved` plus `label`, or `cpus, ramGiB, alwaysOn` | Sizes come from `create`; `release-sprite resize` fails its size check      |
| `expose`                    | `name, dev, approved`                                      | `create` must return a machine whose T3 address is already reachable        |
| `raw`                       | `method, path, body, name, approved`                       | Only the Fly driver has it                                                  |

The machine record:

| Field                        | Meaning                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`                         | Changes when a name is used again. Lease guards compare it before every change                                        |
| `name`, `label`              | The label set by `create` or `configure`                                                                              |
| `status`                     | `deleting` while a delete is unfinished, otherwise anything else                                                      |
| `url`                        | `https://` address of port 8080. The host starts with the machine's name, then `-` or `.`, and ends with `hostSuffix` |
| `cpus`, `ramGiB`, `alwaysOn` | Current size, and whether it stays up when idle                                                                       |
| `public`, `publicDev`        | Whether the T3 address, and any dev port, is open to the internet                                                     |
| `forked`                     | Whether it came from `fork`                                                                                           |

Rules the scripts depend on:

- Never resend a write that got no answer. Reads may be retried.
- `create` and `fork` fail when the name exists.
- A fork copies the disk and may copy the label and size. It starts closed to the internet if the platform allows, because it still has the template's identity.
- To wait for a person, throw an error whose `code` is `approval-required`. A driver whose platform asks people itself sets `ownsApproval: true` and then receives `approved: false` for names not approved in advance.
- Never put a credential in an error message.

## What the machine must provide

The driver covers the platform's API. The scripts that run inside a machine still assume:

- Linux with bash, coreutils, procps, `ss`, `curl`, `git`, `jq`, `openssl`, `python3`, `sqlite3`, Node 24 and npm. With `mise` present, `sprite-node.sh` pins the Node version.
- `sprite-env`, the Sprites service manager, on `PATH` or in `~/.local/bin`. Elsewhere, supply a command of that name over systemd, runit or similar:
  - `sprite-env info` prints JSON. With a `cluster_id` key, port 8080 is served by the service `http`; otherwise by `t3-front`.
  - `sprite-env services create NAME --cmd PATH [--args ARG] [--needs NAME] [--http-port N] --dir DIR --env K=V,K=V` starts a service that restarts with the machine. With `cluster_id`, creating it again replaces it.
  - `sprite-env services start|stop|restart|delete NAME`, and `sprite-env services list`, which prints `{"services": {NAME: {"process": {"argv": [], "env": {}}, "desired_state": "running"}}}`.
- Processes started by `exec` may end soon after it returns. Long work runs as a service.
- `app-preview --hmr` also uses the Sprites socket at `/.sprite/api.sock`. It is optional and off unless `publicDevUrls` is set.

`tests/fakes.py` has a complete stand-in for this list.
