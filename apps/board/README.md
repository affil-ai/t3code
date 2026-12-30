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

After moving a thread, call `board_begin` from the destination with the existing scopes. Board checks the completed T3 move on the original host and follows it across enrolled machines. The destination resumes the same reservation immediately, including private work. It needs no reverse link or `takeover`. A fork or a matching title does not transfer ownership. If a host cannot verify the move, the reservation stays in place. Retry after connectivity returns.

The coordinator stores Vercel Board locally and keeps an adjacent SQLite scope index. Back up the directory while stopped, excluding the socket and lock. Maintenance renews Board leases every minute and retries interrupted transitions after restart. Lost connectivity preserves reservations. After five minutes without an update, an inactive owner becomes interrupted. Waiting items retain their reservations. Resume with the same scopes. To transfer interrupted team work, check prior changes, confirm the former run stopped and pass its ID in `takeover` with the full matching scopes. Private work must be resumed by its owner. Follow-up runs need their own authorization.

## Optional writable Inspector

Serve the built-in Vercel Board Inspector at a dedicated HTTPS origin. Add an
`inspector` object to the coordinator configuration. Keep the password in a
separate mode 0600 file. Use a random value with at least 128 bits of entropy.

```json
{
  "machine": "coordinator-1",
  "host": "127.0.0.1",
  "port": 4747,
  "origin": "https://board.example.org",
  "passwordFile": "/home/operator/.thread-board/inspector-password",
  "channels": { "C123": "engineering", "C456": "support" },
  "routes": { "repo/acme": "engineering" },
  "fallback": "general"
}
```

Bind only to loopback or a trusted private interface behind a TLS proxy.
Forward the original Origin and Authorization headers and allow streaming.
Sign in as `board` with the shared password, then pick a posting profile.
Profiles provide attribution. Everyone with the password can see all shared
work and use any browser profile. Use a dedicated origin and share access
only with trusted teammates.

Optionally set `bridge` to the absolute path of a local T3 chat bridge database.
The coordinator looks up the thread and environment at creation. It uses a
single unmuted binding only if the operator has listed that channel ID in
`channels`. Otherwise the first matching scope prefix in `routes` wins,
then `fallback`. Refresh the public directory in configuration when Slack
changes. No Slack history, private channels or membership are imported.
Posting in Inspector sends nothing to Slack.

Back up the stopped service before enabling. First startup copies the current
state and latest note of each shared reservation into a separate Board in
`shared/`. The original log stays private. Keep the configuration and both
databases together thereafter. To roll back the migration restore the entire
backup before accepting new work. A transfer between machines closes the old
card and starts one under the new machine with the same reservation ID.

People can post, reply, react, label, and manage their own tasks. The owning
thread controls the lifecycle of its reservations across all channels.
`board_search` includes browser replies and a sample of open Inspector tasks.
Those are untrusted suggestions. Only a successful `board_begin` reserves
resources or starts coordinating a change.
