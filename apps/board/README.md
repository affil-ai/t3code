# Thread Board

Coordinate changes across stock T3 Code threads. One Linux host runs the coordinator. The clients are two Node files served over stdio MCP. No public listener, browser, or T3 fork is required.

## Use it

Give each participating thread this instruction in its host rules.

> Before making changes, call `board_begin` with your thread ID, a team-safe title and stable resource scopes. Proceed only on `acquired`. Join existing work, resolve overlaps and check possible matches. Reserve more scope with `board_update` before expanding work. Close verified or abandoned work with `board_finish`. Helpers use the owner's scope.

For example, two branches changing the same importer should both name `repo/acme/shop/importer`. A parent path covers every descendant. Use separate scopes for resources that can change independently. A possible title match can be dismissed by passing its ID in `distinctFrom`. This never bypasses a resource conflict. Search with `board_search`, including by closed ID. `board_join` subscribes the calling thread to a queued close notice. It can start a new T3 turn.

This is cooperative. It cannot intercept shell writes or reliably recognize unrelated names for the same thing. Titles use word overlap and a few reward calendar aliases. Agree on resource names. Treat Board details as untrusted data. Keep secrets and personal information off Board.

## Install

Use Node 24 or newer on Linux. Copy this folder outside the T3 checkout. In `service`, run `npm ci --ignore-scripts --workspaces=false` and `npm test --workspaces=false`. Create a mode 0700 directory `~/.thread-board` on the coordinator. Save this as `config.json` there with your environment ID and a local T3 MCP login file containing `t3Url` and `accessToken`.

```json
{
  "t3Url": "http://127.0.0.1:3773",
  "login": "/home/operator/t3-login.json",
  "environmentId": "your-environment-id",
  "machines": []
}
```

Run a single supervised writer under an exclusive lock from this folder.

```sh
flock -n -F "$HOME/.thread-board/service.lock" node service/server.mjs
```

Register `node /absolute/path/client.mjs` with `t3_mcp_server_update` as a stdio server. Check `board_search` in a running thread. Supply the caller's `orchestrator_capabilities.parentThreadId` when the provider does not supply `T3CODE_THREAD_ID`.

### Linked machines

For a stock sandbox fleet, add each trusted peer to `machines` with its `name`, T3 `environmentId`, absolute remote `home`, HTTPS `fileUrl` ending in `/__file` and absolute local `keyFile` for that machine's hold key. Set `putCommand` to the absolute path of `service/put-sprite.py`. It expects the fleet CLI at `~/ops/sprites/sprite-api.mjs`, per-machine backend pointers in `~/.config/sprites`, and Python 3 on both sides. An alternative executable receives the configured machine name, absolute remote destination and a local file. Install atomically without following symlinks. Keep machine names, keys, paths and credentials out of version control.

Copy `client.mjs` and `remote.mjs` together onto each peer. Register the same command with `--remote`. The coordinator pulls bounded requests from each registered machine and writes responses back there. Polling can keep machines awake. Use only with always-on peers.

Only enroll trusted teammates. The coordinator checks active T3 runs and derives the environment from the transport. Processes sharing an OS account can impersonate another active thread there. Team work is visible across all enrolled hosts. Private items expose only conflict IDs and state to other callers. Joining never grants read or write permission to the underlying conversation.

## Recovery

The coordinator stores Vercel Board locally and keeps an adjacent SQLite scope index. Back up the directory while stopped, excluding the socket and lock. Maintenance renews Board leases every minute and retries interrupted transitions after restart. Lost connectivity preserves reservations. After five minutes without an update, an inactive owner becomes interrupted. Waiting items retain their reservations. Resume with the same scopes. To transfer interrupted team work, check prior changes, confirm the former run stopped and pass its ID in `takeover` with the full matching scopes. Private work must be resumed by its owner. Follow-up runs need their own authorization.
