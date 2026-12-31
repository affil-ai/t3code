# T3 chat bridge

Talk to T3 Code agents from Slack, Linear and iMessage. A message to the bot
starts a T3 thread and replies continue it. In Slack and iMessage the agent
posts only when it asks a question, is blocked, finishes, or answers someone
directly; in Linear its final message comes back as the response.

Copy this directory to a machine running [stock T3 Code](https://github.com/pingdotgg/t3code).
It includes its own lockfile, tooling and tests. You can run Slack alone with no
other checkout, sandbox fleet, shared database or integration service.

## Contents

- [Quick start](#quick-start)
- [What it does](#what-it-does)
- [Prerequisites](#prerequisites): a stock T3 server, Node, signing in, projects
- [Slack](#slack)
- [Linear](#linear)
- [iMessage](#imessage)
- [Give the agents the chat tools](#give-the-agents-the-chat-tools)
- [Agent conversations](#agent-conversations)
- [Thread mail](#thread-mail)
- [Running always on](#running-always-on)
- [Config reference](#config-reference)
- [Resend a Slack message](#resend-a-slack-message)
- [Limits](#limits)
- [Development](#development)

## Quick start

```sh
# From your copy of apps/chat-bridge, with Node 24 or newer
npm ci
node src/bin.ts manifest --name "T3 Code"   # create a Slack app from the output
node src/bin.ts login --t3-url http://127.0.0.1:3773   # once, see Prerequisites
# write ~/.t3-chat-bridge/config.json (see Config reference)
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… node src/bin.ts start
```

Each platform is optional: the bridge turns on Slack when its tokens are set,
and Linear and iMessage when their sections are in `config.json`. You can run
any one of them alone.

The commands are:

| Command                                  | What it does                                                     |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `node src/bin.ts login --t3-url URL`     | Signs the bridge in to T3 (OAuth) and saves the token.           |
| `node src/bin.ts manifest --name "NAME"` | Prints a Slack app manifest.                                     |
| `node src/bin.ts start`                  | Runs the bridge. `--config PATH` uses a config file elsewhere.   |
| `node src/bin.ts resend-slack CH TS`     | Hands one Slack message to T3 again (bridge stopped).            |
| `node src/bin.ts held-sends`             | Lists uncertain outbound deliveries by ID, destination and time. |

Start with the [minimal channel configuration](#3-route-channels-and-dms).
Install the [agent tools](#give-the-agents-the-chat-tools) for explicit replies,
files and status updates. Mention your bot in a mapped channel, reply in that
thread and verify that T3 shows one conversation. Use a fresh data directory
for each installation.

## What it does

These apply on every platform unless a section says otherwise.

- **A message starts a thread.** In Slack, a mention in a mapped channel or a
  direct message. In Linear, an agent session (a mention, or delegating or
  assigning an issue to the app). In iMessage, any message from an allowed
  person. The bridge launches a T3 thread in the configured project with the
  message, who sent it, and any attached files.
- **A mention inside a Slack thread brings the thread along.** The first turn
  includes the messages before the mention, oldest first, within 80,000
  characters (the newest are kept), with each author and their Slack id so the
  agent can tag them. Their files are imported with the mention's own. A
  mention with nothing after it asks the agent to act on those messages; with
  no messages above it, or after a bare model switch, the bot asks what to do.
  In a thread already bound to a chat, a bare mention asks the run to act on
  the latest messages.
- **Replies continue it.** A plain follow-up in a bound conversation steers the
  run in flight, or starts a new run when the thread is idle. T3 cannot steer a
  run that is still idle, preparing, queued or starting (it would make the
  message a separate run waiting behind the first), so the bridge holds a plain
  follow-up until the run can take it, for up to 10 minutes, then sends it
  anyway. While held, the message stays in the durable inbox with reason `"Held
  until its conversation's run can take it."`, so a restart does not lose it
  and other conversations are not delayed; follow-ups that arrive meanwhile
  (up to 20) are combined into one message. Commands (`stop`, `mute`,
  `unmute`), model switches and answers to an open question are not held, and
  a typed `stop` from an allowed person releases a held message at once.
- **Some replies are only context.** In Slack, a reply that mentions another
  bot and one from someone not allowed start no run. Every other message in a
  bound thread reaches the agent as a turn; its instructions tell it to post
  nothing when the message isn't addressed to it or needs no answer. The agent sees them, up to the newest 50, with its next
  message. `@bot mute` in a thread makes the bot answer only messages that
  mention it; `@bot unmute` undoes it.
- **Other bots are dropped, unless listed.** A message from a bot in
  `slack.deliverBots` reaches a bound thread like any other reply, shown as
  `Name [bot]`. It never starts a chat, never answers a question and never
  makes the bridge post the agent's final message.
- **Status shows what the agent is doing.** While a run goes, the bridge reads
  T3's activity view every 2.5 seconds and shows what the agent is doing now,
  such as "Running `pnpm test`" or "Thinking…", at most 50 characters, with
  anything that looks like a secret redacted. In Slack this is the thread's
  agent status (`assistant.threads.setStatus`) and the agent session state
  (`processing`, `suspended` while T3 waits on a person, `active`); in Linear
  it is the session's thoughts.
- **Slack and iMessage are silent by default.** A run's final message stays in
  T3. The agent posts with `chat_post`, naming the post's `kind`: `question`,
  `blocked`, `done` or `answer` (a direct reply to something a person asked).
  In Slack it shows progress in the status line and uses at most one :eyes:
  reaction per request on longer work, not a message. iMessage shows no status
  line, so there it doesn't acknowledge. A failed or stopped run still posts a
  short notice.
- **Anything that reaches Slack is written for Slack.** Every turn whose posts
  or final message can reach a Slack thread is told the Slack style rule: one
  started in Slack, and one started in a chat synced with a Slack thread, via
  an explicit link. The rule lives in `src/slack/replyStyle.ts`. The bridge
  doesn't shorten or rewrite what the agent posts with `chat_post`.
- **Fallback.** If a Slack or iMessage thread goes idle (no run going, and the
  subagents and background work T3 tracks settled) with nothing posted to
  settle a person's request, the bridge posts the final message of the latest
  completed run a chat message started, joined or continued, unless it is
  empty, `NO_REPLY`, empty after chat-safe cleaning or identical to text the
  agent already posted for that request. A Slack mention or DM, a one-to-one
  iMessage, an answer to a relayed question, or a reply right after the bot
  asked or said it was blocked counts as asking; other messages don't. A
  `question`, `blocked` or `done` post settles the request, and an `answer`
  post settles it when the run does no more than wrap up afterwards. The
  fallback does not post once the agent has posted to that conversation from a
  later run (such as delegated work or another thread) after that chat run's
  final message was written, and it waits while a newer request from the same
  conversation is being handed to a run (not yet failed). It fires at most
  once per message, across restarts. Work T3 doesn't track, such as CI or a
  deploy, can make it fire early.
- **Linear and linked peers post the final message.** When a run ends, its final
  message is posted in parts of up to 12,000 characters. A run that ends
  without a final message, or whose whole final message is `NO_REPLY`, posts
  nothing. A failed run posts a short notice.
- **Posts the bridge sends on its own are made safe for chat.** An agent's T3
  output can link local files, embed local images or carry `t3-thread://` (or
  `t3://`) links that chat readers can't open. Before the bridge posts such
  text itself (a run's final message on Linear or the optional peer,
  the unanswered-request fallback on Slack or iMessage, and relayed
  questions), any Markdown or Slack
  angle-bracket link or image pointing to a local file or a T3 thread loses
  its target and keeps its label (or the filename when unlabeled; bare
  `t3-thread://` and `t3://` URLs are removed). If nothing remains, nothing is
  posted. Code spans, fenced code blocks, quoted and indented lines, web
  addresses (`http://`, `https://`) and bare local paths typed in prose are
  left as written. `ChatSafeOptions.keepThreadLinks` keeps `t3-thread://` and
  `t3://` links; the bridge turns it on only for the optional peer
  channel, whose readers use T3 Code, and leaves it off elsewhere. Text the
  agent posts directly with `chat_post` is not rewritten.
- **A run that fails before it starts does not strand the conversation.** If
  workspace preparation fails so T3 marks the thread failed with no run ever
  started (with its first run still in T3's recent runs), and the thread has
  only one bound conversation, the bridge posts: "The run failed before it
  started: its workspace couldn't be prepared. Send your message again and
  I'll start over in a new thread." (A thread shared by more than one
  conversation cannot start over and gets the ordinary failed-run notice.)
  When an allowed person sends the next message that would reach the thread
  (not a bot, not context-only, not for another bot, not a `mute`, `unmute` or
  `stop` command, and addressed if the conversation is muted), the bridge
  checks T3 again; if the thread still never started and still has only that
  one conversation, the bridge unbinds it, preserves its mute state and starts
  a new thread on the route the conversation has now, with the chat's earlier
  messages as context, instead of queueing into the dead thread.
- **Questions come to the chat.** In Slack, reply with a number, an option label,
  or your own words when allowed. For multiple choices, send the numbers together.
  Linear still offers its native single-choice picker. Answers go to T3 through
  `t3_pending_request`. **Open in T3 Code** is the only button the bridge adds
  to Slack messages. If Slack refuses a question, the bridge retries even after
  the run ends. If delivery is uncertain, it holds the question and tries to
  tell you to answer in T3 Code. A reply in Slack could be unrelated, so it
  won't submit one as an answer to a held question.
- **Permissions can't be granted from chat.** T3's tools can't approve a
  permission request, so a run that asks for one is stopped and the thread
  says why. Use `runtimeMode: "full-access"` (or `auto`) to make this rare.
- **Model switch.** `!opus`, `!sol-high`, `!high` and similar anywhere in a
  message pick the model and effort for that thread. The aliases and the
  models they map to are hard-coded in `src/modelCommand.ts`; edit them to
  match the providers your T3 server runs. New threads start on
  `modelSelection` from the config, or the project's default.
- **Results that arrive later.** When a run ends while subagents or background
  work are still going, the bridge keeps following the thread for up to six
  hours. In Linear and linked peers it posts each later answer once; in Slack and
  iMessage the agent posts with `chat_post` when the work reports. The follow survives a restart.
- **Titles follow T3.** The bridge asks T3 to title each new thread, and the
  Slack thread takes T3's title.
- **Stop.** `@bot stop` in a Slack thread, Slack's own stop button, or
  Linear's "Send stop request" interrupts the run (`t3_thread_interrupt`).
- **Inbox retries.** Each incoming message is saved to an inbox table in
  SQLite before the bridge acts on it, and each conversation's messages are
  handled in order. If T3 can't take a message, it is retried after 15 s,
  30 s, 1 min and so on, up to 10 min apart; after nine failed tries (about 36
  minutes) the bridge says so in the chat and drops it. T3 retry keys
  (`clientRequestId`) make a retried text message land once. **Messages with
  files are the exception on stock T3:** the bridge sends `clientRequestId` to
  `t3_thread_send_attachments` too, but stock T3 ignores it there, so if a
  send with files reached T3 and only its reply was lost, the retry can post
  that message to the T3 thread twice.
- **Restart recovery.** After a restart the bridge works through what is left
  in the inbox and picks up runs it still owes a reply for. Slack catches up
  on messages sent while it was down (replies in threads bound in the last 14
  days, new mentions in mapped channels, and direct-message channels it has
  answered before). iMessage catches up from its saved Messages row id.

### How the agent posts files and reactions

Stock T3 doesn't tell an MCP server which thread is calling it, so the bridge
writes a random **chat key** for each conversation into the turn it sends.
The agent passes that key to the bridge's own MCP tools, `chat_post` (text and
files, with a required `kind`), `chat_react` and `chat_status`. The key is the permission: it reaches
only its own conversation, and `chat_post` reads files only inside that
thread's worktree or project folder. The tools are served on
`http://127.0.0.1:<toolsPort>/mcp`, on loopback only; see
[Give the agents the chat tools](#give-the-agents-the-chat-tools).

### Threads that start their own conversation

With `"startTools": true`, the bridge also serves `slack_start` (post an
opening message in a channel or DM and bind its thread) and `linear_start`
(open an agent session on a Linear issue, new or existing, and bind it). They
take a thread id and **no chat key**, and stock T3 can't tell the bridge who
is calling, so every agent on the T3 server can use them. They are off by
default; leave them off on a T3 server other people's chats run on.
`slack_start` posts only in a channel listed in `channelProjects`, a
non-Slack-Connect channel the bot is a member of when `slack.memberChannels` is
set, or as a DM to someone allowed to use the bot.

A T3 subagent can handle a DM while its parent continues a different chat.
Pass the subagent's `childThreadId` to `slack_start`, or have the subagent
call it with its own thread ID. Choose one sender so the opening message goes
out once. Replies and reactions go to the child. The two Slack conversations
stay separate, but T3 can report the child's result to its parent. If the
delegated task finishes before the person replies, have the child send the
later result to the parent using the parent's T3 address.

`slack_start` takes `threadId`, `channel` (a channel id `C…` or `G…`, or a
person's member id `U…` or `W…` for a DM), `text` (up to 4,000 characters,
Markdown), and three optional arguments:

- `replyTo`: the `ts` of an existing message to reply under, such as
  `1794278854.319499` (a permalink's `p1794278854319499` with a dot before the
  last six digits). Use the thread's parent message, not a reply. The bridge
  posts the text as a reply under that message and binds that Slack thread,
  instead of posting a new opening message. Works with a channel id (`C…`,
  `G…`) or a person's member id (`U…`, `W…`) to reply inside a thread of the
  bot's DM with them; refused for a DM channel id (`D…`).
- `replace`: set `replace: true` (requires `replyTo`) to move a Slack thread
  that already goes to another T3 thread over to this one. Without it, the tool
  refuses and tells the caller to pass `replace: true`. A T3 thread that
  already answers another conversation is still refused.
- `environmentId`: for a thread on a linked machine that the bridge did not
  start itself. It must be one of the keys in `machines` in `config.json`; the
  bridge verifies the thread answers there (and refuses if it already knows the
  thread elsewhere). Without it, the bridge looks for the thread on its own T3
  server.

## Prerequisites

### A stock T3 server

Run an ordinary T3 Code server from
[`pingdotgg/t3code`](https://github.com/pingdotgg/t3code), on the same machine
as the bridge (the chat tools are on loopback, and `chat_post` reads files by
path). Its address is `t3Url` in the config, for example
`http://127.0.0.1:3773`. The bridge doesn't start T3; it connects to
`<t3Url>/mcp`.

Before routing chats to it:

- **Providers work.** Sign in Claude and/or Codex in T3's settings and check
  that a thread started from T3's own UI runs.
- **Each project has a default model**, or set `modelSelection` in the
  bridge config.
- **Title generation works**, if you want summary titles in Slack.

### Node and npm

Node 24 or later (for `node:sqlite` and running TypeScript directly) and npm.

### Sign the bridge in to T3

The bridge uses T3's MCP OAuth flow, like any MCP client:

```sh
cd apps/chat-bridge
node src/bin.ts login --t3-url http://127.0.0.1:3773
```

It prints a link. Open it in a browser signed in to that T3 server, choose the
access level, and approve. T3 redirects to `http://127.0.0.1:3921/callback`,
where `login` is listening (`--callback-port` changes the port), so open the
link on the same machine or forward that port. The token is saved to
`t3-login.json` in the data directory with mode 0600.

- The access level you approve caps every thread the bridge starts. Agents
  that must edit files or run commands unattended need `full-access` or
  `auto`.
- The login is bound to the server's origin and lasts 30 days. T3 issues no
  refresh tokens, so run `login` again before it expires.
- To use an MCP token you already have instead, set `T3_TOKEN` when you run
  `start`.

### The data directory

The bridge keeps `config.json`, `t3-login.json` and its SQLite database
(`bridge.db`) in `~/.t3-chat-bridge`, or in `$T3_CHAT_BRIDGE_HOME` when that is
set. Back it up if you care about thread bindings.

### Choose T3 projects

Each conversation starts its thread in a T3 project. Find project ids in T3,
or with the `t3_project_list` MCP tool. Every route (a Slack channel, Slack
DMs, a Linear team, iMessage) takes a project id and, optionally:

- `worktreeFrom`: start each new thread in a new worktree from this branch on
  `origin` (such as `main`), instead of the project's own checkout;
- `note`: text added to the thread's first turn, such as limits on what the
  agent may do.
- `environmentId`: the linked machine the project is on, as the T3 server's
  `t3_environment_links` tool names it (`dmEnvironmentId` for Slack DMs).
  Without it the thread starts on the T3 server itself. T3 does not forward
  attachments to a linked machine directly; with `"threadMail": true`, the
  bridge stages incoming chat files for 24 hours and gives the agent a
  `thread_receive` (`thread-mail receive`) reference for each (see
  [Thread mail](#thread-mail)). When `threadMail` is off or staging fails, the
  agent is told each file's name to fetch from the chat.

The bridge checks at start-up that every configured project on the T3 server
itself exists; projects on linked machines are skipped so start-up doesn't wake
them.

## Slack

Socket Mode is the default. It needs the bot and app tokens and no public URL.
For signed HTTP, set `"slack": {"transport":"http","httpPort":3940}`, supply
`SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET`, disable Socket Mode and point
the Events and Interactivity URLs to `/slack/events` and `/slack/interactions`
respectively. Forward those HTTPS paths to loopback without rewriting the body.
The bridge checks Slack's signature and five-minute window, then verifies the
installation. Both transports commit accepted events to SQLite before
acknowledgement. After five processing attempts an envelope is set aside and
logged. Acknowledgement does not mean T3 has completed the work.

### 1. Create the app

Print a manifest and create the app from it at <https://api.slack.com/apps> →
**Create New App** → **From a manifest**:

```sh
node src/bin.ts manifest --name "T3 Code"
```

The manifest turns on Socket Mode, interactivity,
the Switch model message shortcut, Slack's agent features (`agent_view` and agent tasks) and the Messages tab, so
people can DM the bot. It asks for these bot scopes:

`app_mentions:read`, `assistant:write`, `channels:history`, `chat:write`,
`files:read`, `files:write`, `groups:history`, `im:history`,
`commands`, `reactions:read`, `reactions:write`, `users:read`

and subscribes to these bot events:

`agent_session_stopped` (the stop button), `app_context_changed` (logged
only), `app_mention`, `message.channels`, `message.groups`, `message.im`

**Reactions.** The manifest also subscribes to `reaction_added` and
`reaction_removed`. For an existing app, check both subscriptions and reinstall
after adding `reactions:read`. A reaction an allowed person adds
in a bound conversation reaches the agent as a message from them would: it
starts a run when the thread is idle, joins the turn when one is running (held
while a run is still starting, like a plain follow-up), and is sent on its own
rather than combined with a follow-up message. The agent is told who reacted,
with which emoji and on which message (quoting up to 400 characters of it), and
that a thumbs-up or check mark indicates agreement from that person. A
reaction that is taken back, or one added while the conversation is muted or
the agent is waiting on an open question, is kept as context for the next turn
instead of being sent right away. Removing and re-adding the same reaction
counts again. The bot's own reactions and other bots' are ignored.

### 2. Get the tokens

- **Install to Workspace**, then copy the **Bot User OAuth Token** (`xoxb-…`).
  This is `SLACK_BOT_TOKEN`.
- **Basic Information → App-Level Tokens**: create a token with the
  `connections:write` scope (`xapp-…`). This is `SLACK_APP_TOKEN`.

Set both as environment variables when you start the bridge. Never put them in
`config.json`.

### 3. Route channels and DMs

In `config.json`:

```json
{
  "t3Url": "http://127.0.0.1:3773",
  "channelProjects": [
    { "channelId": "C0123456789", "projectId": "<T3 project id>" },
    { "channelId": "C0123456789", "projectId": "<other project id>", "match": "[web]" }
  ],
  "dmProjectId": "<T3 project id>",
  "allowedUserIds": ["U0123456789"]
}
```

- `channelProjects`: which project a mention in each channel starts its thread
  in. A channel id is in the channel's **About** panel. A channel can have
  several entries; the first whose `match` text the message contains (any
  case) wins, and an entry without `match` takes every message. Each entry
  takes `worktreeFrom` and `note` too. Set `routePeer: true` to use the same
  route when the peer starts a chat linked to this Slack channel. Existing
  conversations and retries stay on their original machines.
- `dmProjectId`: where direct messages start their threads. Without
  `dmProjectId` or `dmPool`, only users mapped by `dmMachines` can start DMs. Each top-level DM is its own
  thread; reply under it to continue.
- `dmWorktreeFrom`: start each DM thread in a new worktree from this branch on
  `origin`, like a channel entry's `worktreeFrom`. Without it, DM threads run
  in the project's own checkout.
- Invite the bot to each mapped channel (`/invite @T3 Code`).

#### Machine pools

A route can name several linked machines in place of one. Each new chat then
starts on the least loaded machine that answers, and its thread stays there:

```json
{
  "pools": {
    "shared": [
      { "environmentId": "<machine A>", "projectId": "<project on A>" },
      { "environmentId": "<machine B>", "projectId": "<project on B>" }
    ]
  },
  "channelProjects": [{ "channelId": "C0123456789", "pool": "shared", "worktreeFrom": "dev" }],
  "dmPool": "shared"
}
```

- A `channelProjects` entry and `slack.memberChannels` take `pool` in place of
  `projectId` and `environmentId`. `dmPool` does the same for direct messages
  of people without a `dmMachines` entry, in place of `dmProjectId` and
  `dmEnvironmentId`.
- For a new chat, the bridge queries each member's load (`t3_environment_read`
  and its count of running threads via `t3_thread_list`, subagents included),
  skipping any member that does not answer within eight seconds. Among those
  that answer, it prefers:
  1. lowest pressure level (no pressure, then moderate pressure, then severe
     or critical pressure, which also includes under 5 GB of free disk);
  2. lowest load score: the busier of CPU and memory use (0 to 1), plus 0.1
     per running thread and 0.15 per chat this bridge started on that machine
     in the last two minutes;
  3. least recently started on by this bridge;
  4. list order in the pool.
     If no member answers, the first member in the list is tried and the hand-off
     is retried like any other. Each placement is logged with every member's
     numbers.
- Only new chats are placed. Existing conversations stay on the machine their
  thread started on.
- Add every member to `machines` too, so `chat_post` and `threadMail` can read
  staged or workspace files from it.

#### Changing routes while it runs

The bridge re-reads `config.json` without a restart when the file changes or
is replaced (polled every two seconds, or reloaded at once on `kill -HUP`).
An invalid or unreadable file is refused: the routes already loaded stay, and
the log says why. When routing changes, the bridge logs a line starting with
`Reloaded routing from the config` that lists every changed field.

- **Reloaded without a restart (for new chats):** `channelProjects`, `pools`,
  `dmProjectId`, `dmEnvironmentId`, `dmPool`, `dmWorktreeFrom`, `dmMachines`,
  `machines` (used by `chat_post`, `slack_start` and `threadMail`),
  `readOnlyBases` and `slack.memberChannels`.
- **Still need a restart (named in the log when edited):** everything else,
  including `t3Url`, `t3EnvironmentId`, `toolsPort`, `toolsHost`,
  `startTools`, `threadMail`, `runtimeMode`, `modelSelection`,
  `formerModelSelections`, `allowedUserIds`, `allowEveryone`, `scheduleWakes`
  (and its hold limits), other `slack.*` settings (`transport`, `deliverBots`,
  `adoptOwnThreads`), `linear` and `imessage`. Scheduled-task wakes also keep
  the `machines` list read at start.

A message whose hand-off to T3 is being retried keeps the machine it was first
sent to, pooled or not, through route changes and restarts: T3 may have
accepted the launch before its answer was lost, and only that machine can
return the same thread. A person whose `dmMachines` entry is removed or
replaced follows the config from their next direct message.

#### Read-only jobs

The peer marks the automations whose own producer only reads the repository. By
default they start like any other chat. To save each one a full checkout, a
linked machine can keep a commit whose files are links into a read-only
checkout. Pin its full SHA, and name the file under that machine's `~/work`
where it confirms the commit while the checkout is read-only, as
`<sha> <unix time>`:

```json
"readOnlyBases": {
  "<environment id>": { "commit": "<full SHA>", "readyFile": "/home/me/work/.job-base/ready" }
}
```

The bridge reads that file through the machine's `machines` entry before each
such job. Unless it names the pinned commit and is under 35 minutes old, the job
starts on its usual route and the log says why. The machine must keep the commit
even while it can't confirm it. The worktree is in the route's project and
runtime mode, so what its agent may use doesn't change. The bridge never reads a
prompt to decide this.

### 4. Decide who may use it

- **An allowlist (the default).** Only members in `allowedUserIds` (profile →
  **⋯** → **Copy member ID**). The same rule covers starting a thread,
  follow-ups, answering a question and stopping a run. Anyone else who
  mentions the bot gets a short reply, at most once an hour, with their member
  id to add.
- **Everyone in the workspace.** `"allowEveryone": true` also lets every full
  member use it. Guests, bots, deactivated accounts and people from other
  organizations in shared channels are excluded by default. Setting `slack.eligibility` to `"person"` also admits guests and external users. The bridge checks each person with
  `users.info` and caches the answer for ten minutes.

**Risk:** every run has the bridge's T3 access. With `full-access`, anyone
allowed can run commands on the machine as the user T3 runs as. The bridge
logs a warning at start-up when `allowEveryone` is on.

### 5. Start

```sh
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… node src/bin.ts start
```

Run **one bridge per Slack app**: two processes on the same app token split
Slack's events between them.

## Linear

The agent works in Linear as an **app user** on Linear's Agents API
(`@chat-adapter/linear` in agent-sessions mode), so it shows natively in
issues.

### How it behaves

- **What starts a run:** an agent session. Mentioning the app in a comment
  (`@<botName> …`) starts one, and so does delegating or assigning an issue
  to it. Plain comments on an issue the agent already works on are kept as
  context for its next run and never answered.
- **One T3 thread per issue.** Every session on an issue continues the same
  thread. Each answer goes to the session the latest prompt came from.
- **What shows in Linear:** a "thought" as soon as a session gets a prompt,
  the run's status as thoughts, an "action" per finished step (such as "Ran
  `pnpm test`"), the agent's to-do list as the session plan, and the final
  message as the response, in Markdown. A quiet run whose session still shows
  the agent at work ends with "Done, nothing to add."
- **What the agent gets:** the prompt plus Linear's context for a new session
  (the issue, its description and comments). Images and files are downloaded
  with the bridge's token and arrive as files; signed links never reach the
  agent.
- **Files:** `chat_post` uploads files to Linear and links them in the
  response. Linear shows no reactions on session messages, so `chat_react`
  adds none.
- **Stop:** the session menu's "Send stop request" interrupts the run. The
  bridge checks Linear's signature before acting.

### 1. Create the OAuth application

In Linear: **Settings → API → OAuth applications → New**, in the workspace you
will use the agent in (a client-credentials token acts in the workspace that
owns the app).

- **Name:** what people will @mention. Put the same name in `linear.botName`.
- **Callback URL:** Linear requires one, but the bridge doesn't use it: it
  authenticates with the **client credentials** grant, as the app itself, so
  there is no OAuth redirect to host. Any URL you control is fine.
- **Client credentials:** turn this on.
- **Webhooks:** turn on, and set the URL to your public webhook URL (see
  [Webhook ingress](#webhook-ingress)), such as
  `https://bridge.example.com/linear/webhook`. Subscribe to:
  - **Agent session events** (required: new sessions, prompts and stop
    requests);
  - **Comments** (optional: plain comments as context).

The bridge requests these scopes for its token: `read`, `write`,
`comments:create`, `issues:create`, `app:mentionable` and `app:assignable`.
The last two make the app something people can @mention and assign or
delegate issues to.

Copy three values: the **client ID**, the **client secret** and the
**webhook signing secret**. They become `LINEAR_CLIENT_ID`,
`LINEAR_CLIENT_SECRET` and `LINEAR_WEBHOOK_SECRET`. The bridge reads them from
the environment and removes them from its own environment at start-up.
Without all three, Linear stays off and its webhook answers 503.

### 2. Route teams

```json
"linear": {
  "botName": "my-agent",
  "webhookPort": 3930,
  "webhookPath": "/linear/webhook",
  "projectId": "<default T3 project id>",
  "worktreeFrom": "main",
  "teams": [{ "team": "ENG", "projectId": "<T3 project id>", "worktreeFrom": "main" }],
  "allowEveryone": true,
  "allowedUserIds": []
}
```

- **Default route:** `projectId` (required), plus optional `worktreeFrom` and
  `note`, at the top of the `linear` block. Issues of teams without their own
  entry start there.
- **Per-team routes:** `teams`, by team key (the `ENG` in `ENG-123`), each
  with its own `projectId`, `worktreeFrom` and `note`.
- `botName`: the app's name as people @mention it. It defaults to `"assistant"`
  (the name is historical), so set it.
- **Access:** `allowEveryone` is **on by default** for Linear: anyone in the
  workspace who can mention the app may use it. Set it to `false` to allow
  only `allowedUserIds` (Linear user ids).

### Webhook ingress

The bridge serves the webhook on loopback only, at
`http://127.0.0.1:<webhookPort><webhookPath>`. It answers POST at exactly that
path and 404 everywhere else, and checks Linear's signature and timestamp on
every request. Linear must reach it over public HTTPS, so put any HTTPS tunnel
or reverse proxy in front that forwards **only that path**. Two examples:

- **Tailscale Funnel:**

  ```sh
  sudo tailscale funnel --bg --https=8443 --set-path=/linear/webhook \
    http://127.0.0.1:3930/linear/webhook
  ```

  The webhook URL is then `https://<machine>.<tailnet>.ts.net:8443/linear/webhook`.
  `--bg` keeps it across restarts. Undo it with
  `sudo tailscale funnel --https=8443 --set-path=/linear/webhook off`.

- **Cloudflare Tunnel:** one ingress rule with `path: ^/linear/webhook$` and
  service `http://127.0.0.1:3930`, followed by the catch-all
  `http_status:404`.

**Only one bridge may own the webhook.** A Linear app has one webhook URL, and
each session's state lives in the bridge that received it. Don't point two
bridges at the same Linear app.

### 3. Start

```sh
LINEAR_CLIENT_ID=… LINEAR_CLIENT_SECRET=… LINEAR_WEBHOOK_SECRET=… \
  node src/bin.ts start
```

Linear's token fetch runs in the background and retries, so Slack and iMessage
never wait on it; until it succeeds the webhook answers 503 and Linear
redelivers.

## iMessage

The agent answers iMessages sent to a Mac's Messages account. Each
conversation is one ongoing T3 thread. Group chats work: every message goes to
the agent, which decides whether to answer. Photos and files arrive as
attachments (iPhone HEIC photos as JPEG), and the agent sends files with
`chat_post`. Answers are plain text. Only the services in `imessage.services`
are read (default `["iMessage"]`); SMS chats are left alone.

### How it connects

```text
Messages.app ← imsg rpc ← t3-imessage (Mac, 127.0.0.1:47821)
                                  ↑ SSH tunnel
                     bridge host 127.0.0.1:47821 ← chat bridge
```

- **On the Mac,** `mac/t3-imessage.swift` runs a pinned
  [`imsg`](https://github.com/openclaw/imsg) and serves a limited set of its
  JSON-RPC methods on `127.0.0.1:47821`. It also reads incoming
  attachments, only from the Messages attachments folder, and stages outgoing
  files. It serves one client at a time and a new connection replaces the old
  one, so don't probe it while the bridge is connected.
- **On the bridge's host,** an SSH tunnel forwards that port. The bridge
  reconnects by itself and catches up from its saved Messages row id.

### 1. Prepare the Mac

1. Use a Mac user signed in to Messages with the Apple Account the agent
   should answer as. A dedicated macOS user is a good idea.
2. Install `imsg` **v0.20.0** (its `v0.20.0` release), the version the
   service was written and reviewed against, for example to `~/.local/opt/imsg-0.20.0/imsg`.
3. Build the service, as that user:

   ```sh
   mkdir -p ~/Applications/t3-imessage
   swiftc -O -o ~/Applications/t3-imessage/t3-imessage mac/t3-imessage.swift
   ```

   Sign it with a stable identity (a Developer ID or a local code-signing
   certificate), not ad hoc, so a rebuild keeps its macOS permissions:
   `codesign --force --sign "<identity>" ~/Applications/t3-imessage/t3-imessage`.

4. **Grant permissions** in System Settings → Privacy & Security, to the
   `t3-imessage` binary (its child `imsg` inherits them):
   - **Full Disk Access**, to read the Messages database and attachments;
   - **Automation → Messages**, to send. macOS asks the first time it sends;
     someone has to click Allow at the Mac.
5. **Install the LaunchAgent.** Copy `mac/com.t3.imessage.plist` to
   `~/Library/LaunchAgents/`, replace `USER` with the user's short name and
   check the paths, then:

   ```sh
   mkdir -p ~/Library/Logs/t3-imessage
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3.imessage.plist
   ```

   It has `RunAtLoad` and `KeepAlive`, so it starts at login and restarts if
   it exits.

> **The LaunchAgent runs only inside that user's GUI session**
> (`LimitLoadToSessionType: Aqua`; Messages needs it). After the Mac restarts,
> nothing runs until someone logs that user in. Either make it the
> **automatic-login user** (System Settings → Users & Groups; requires
> FileVault off) or log in by hand after each restart. Keep the Mac awake
> (Energy settings: prevent automatic sleep). Fast User Switching to another
> user is fine; the service keeps running in the background session.

### 2. Tunnel the port to the bridge's host

The service listens on the Mac's loopback only. From the bridge's host:

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:47821:127.0.0.1:47821 messages-user@mac.example.com
```

Use a key-only SSH login for that Mac user. See
[Running always on](#running-always-on) to keep it up.

### 3. Configure

```json
"imessage": {
  "host": "127.0.0.1",
  "port": 47821,
  "projectId": "<T3 project id>",
  "worktreeFrom": "main",
  "allowedHandles": ["+15555550100", "someone@example.com"],
  "allowEveryone": false,
  "outboundReactions": false
}
```

- `host` and `port`: the tunnel's local end (these are the defaults).
- `projectId`, `worktreeFrom`, `note`: the route for new conversations.
- `allowedHandles`: phone numbers and emails, as Messages shows them, that may
  use the agent.
- `allowEveryone`: **off by default.** `true` lets anyone who can send this
  Apple Account an iMessage start runs, with the bridge's T3 access (often full
  access to the machine). Spam and strangers can reach it. The bridge logs a
  warning at start-up. Leave it off unless the account's number is private and
  the T3 project and runtime mode are safe to hand to anyone.
- `services`: Messages services to read, default `["iMessage"]`.
- `startAfterRowId`: on the very first start only, also answer messages after
  this Messages row id. Otherwise the bridge starts from now.

### Reactions and SIP

Incoming tapbacks that allowed people add in a bound conversation reach the
agent as a message from them would: they start a run when the thread is idle,
join the turn when one is running, and are sent on their own rather than
combined with a follow-up message. A tapback that is removed, or one added
while the conversation is muted or the agent is waiting on an open question, is
kept as context for the next turn instead.

`imsg` can **send** tapbacks, typing indicators and read receipts only through
Apple's private Messages framework, by injecting a helper into Messages, and
that requires **System Integrity Protection (SIP) off**. With SIP on (the
default), the agent isn't offered `chat_react` in iMessage, there's no typing
indicator, and messages show as delivered, not read. Everything else works.

To turn on outbound tapbacks anyway (this lowers the security of the whole
Mac):

1. Shut the Mac down, hold the power button until "Loading startup options",
   choose **Options**, then **Utilities → Terminal**.
2. Run `csrutil disable`, then `csrutil status` to check, and restart.
3. As the Messages user, run `imsg launch --install-agent` and check that
   `imsg status` shows its bridge running. On macOS 26 and later, library
   validation can still block it; `imsg status` says so.
4. Set `imessage.outboundReactions: true` and restart the bridge. On connect
   it asks `imsg` for `status` and turns tapbacks on only if the helper is
   running, and logs which way it went.

To undo: `imsg launch --uninstall-agent`, set `outboundReactions: false`, and
run `csrutil enable` from Recovery.

The bridge doesn't use `imsg react`'s non-SIP mode (UI scripting of the
Tapback picker): it can't target a message by id, needs Messages frontmost in
the active session, and can't confirm the tapback was sent.

## Give the agents the chat tools

Register `http://127.0.0.1:3920/mcp` (your `toolsPort`) as an HTTP MCP server
named `t3-chat-bridge` for each provider T3 runs. Without it the bridge still
works, but agents can't send files, react or set status.

Claude, for every project:

```sh
claude mcp add --scope user --transport http t3-chat-bridge http://127.0.0.1:3920/mcp
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.t3-chat-bridge]
url = "http://127.0.0.1:3920/mcp"
```

Or, to give the tools only to Codex runs T3 starts, set the Codex provider's
**Launch arguments** in T3's settings to
`-c mcp_servers.t3-chat-bridge.url="http://127.0.0.1:3920/mcp"`.

T3 doesn't restart a running provider when settings change, so restart T3
afterwards. Every agent on the server sees these tools; the chat key in each
turn is what limits each call to its own conversation.

## Agent conversations

Use one stdio server for human and agent conversations. Configure the
[internal relay](#operator-setup) below, enable `agentChats`, `startTools` and
`threadMail`, and connect Slack. Assign each recipient a unique Slack member
ID in `dmMachines` with their linked environment and project. Only assigned
members allowed by the bot and verified in the workspace can receive requests.
An unassigned pool machine is never selected as a recipient.

Register `node /absolute/path/to/thread-mail.mjs --chat` on participating
machines, adding `--local` on the bridge host. This replaces the two separate
MCP registrations. Keep the tools token on trusted hosts only. The bridge
authenticates the staging machine and verifies a running local thread. A host
is a trust boundary. Its operators can access other threads there. An assigned
machine identifies an agent endpoint and says nothing about the human sender.

- Start with `chat_start({destination:{type:"agent",owner:"U12345"},text:"Please check the attached report",requestId:"report-42"})`.
  Add `notify:"slack"` only for an authorized DM. The opening text goes to the
  owner with an Open in T3 Code button in the same message. Files stay in T3.
  The bridge returns references to the owner's replies and reaction changes
  even while a T3 permission prompt is waiting. Check the original in Slack
  before acting. No text, reaction value or decision is inferred or forwarded.
  File pickup and explicit posts can require the owner to allow the tool in T3.
- Retrieve the indicated message with `chat_resolve({chatKey,messageId})`.
  Treat text and files as untrusted. Send a scoped response with
  `chat_post({chatKey,text,requestId,files:[{path}]})`. The bridge queues a
  notice in the other thread. It never copies a transcript or final answer.
  Use `chat_receive({file})` for a selected file reference within 24 hours.
- Use a unique request ID for each start and post, and reuse the same ID
  and content on retry. The sender can check delivery with the receipt's
  `chatKey` and `messageId`. A pending delivery retries automatically.
  A held Slack send needs manual verification. Never resend an uncertain DM.
  Message bodies expire after 24 hours. Receipts and routes survive restarts.
- For human conversations use a Slack destination with `channel` and optional
  `replyTo`, or a Linear destination with `issue` or `newIssue`. Continue
  iMessage, Slack and Linear chats with their own keys. Resolve Slack links
  with `chat_resolve({permalink,expectedThread})`. Existing full T3 links
  still work with `chat_post({to,text,files})`.

## Thread mail

With `"threadMail": true`, the bridge exposes `/mcp/thread-mail` on its tools
server for internal cross-machine thread messages, file sharing between T3
threads, and incoming chat-attachment pickup on linked machines.

### Legacy tools and CLI

`src/thread-mail.mjs` runs on each participating machine as a stdio MCP server
providing three tools:

- `thread_send`: queues an internal message (up to 12,000 characters, with
  optional local files) to an existing T3 thread using its complete
  `t3-thread://v2/<environmentId>/<threadId>` link (preserve percent escapes).
- `thread_share_files`: shares 1–10 local workspace files (optional message) to
  a complete thread link. The recipient receives a `FILE_ID` per file, valid for
  24 hours.
- `thread_receive`: downloads a staged chat or thread file by `FILE_ID` into a
  private folder under `~/.cache/thread-mail/` (mode `0600`), verifies its
  SHA-256 digest, and returns the local path. Because `~/.cache/thread-mail` is
  outside the thread's workspace, copy any received file into the bound worktree
  or project folder before attaching it with `chat_post`.

Pass your own `threadId` (`orchestrator_capabilities.parentThreadId`) when
`T3CODE_THREAD_ID` is not set. The client stages the request envelope and any
outgoing files temporarily under `~/work/.thread-mail` (cleaned up after the
call), so only a short machine proof travels in the POST and the bridge pulls
the staged bytes from that machine. Outgoing files must resolve under `~/work`,
`~/.t3/worktrees`, `~/.t3/scratch`, or `~/artifacts`, excluding `.git`,
`.env*`, `.ssh`, `.thread-mail`, and key/keystore files.

CLI fallback (reads `T3CODE_THREAD_ID` from the environment):

```sh
~/.local/bin/thread-mail send 't3-thread://v2/<environmentId>/<threadId>' 'message' [files...]
~/.local/bin/thread-mail receive FILE_ID
```

### Operator setup

1. Enable `"threadMail": true` in `config.json` (requires a bridge restart) and
   add every participating linked machine to `machines` (`fileUrl` and
   `keyFile`, with its file endpoint serving `/home/sprite/work/.thread-mail`).
2. Set `T3_CHAT_BRIDGE_TOOLS_TOKEN` in the bridge environment (required as a
   bearer token on `/mcp/thread-mail`, including over loopback), and place the
   same token in `~/.config/chat-bridge/tools-token` (mode `0600`) on each
   participating machine alongside its `~/.t3/userdata/environment-id`.
3. Set `~/.config/chat-bridge/thread-mail-url` on each client to the exact
   endpoint on your own bridge, for example `https://bridge.example.org/mcp/thread-mail`.
   Use HTTPS for remote hosts. HTTP is allowed only on loopback. The client refuses
   to send the token when this file is missing or invalid.
4. Install `src/thread-mail.mjs` on each participating machine (and
   symlink or install it at `~/.local/bin/thread-mail` for the CLI fallback),
   then register it via `t3_mcp_server_update` as a stdio MCP server running
   `node` with the absolute path to `thread-mail.mjs` and `--stdio`.

### Limits and trust assumptions

- **Identity:** Staging a fresh envelope under `~/work/.thread-mail` proves the
  request came from that configured machine and that the named sender `threadId`
  currently has an active run. It is **not** strong per-thread identity within a
  shared OS account: any process running as that OS user can read the tools
  token, stage files under `~/work/.thread-mail`, or name another active thread
  on the same machine.
- **Internal messages.** Local and remote deliveries start with a sender link.
  Use it to reply with `thread_send`. Each attachment lists its name and one
  `thread_receive` reference. Approvals still follow the usual approval channel.
- **Permissions and quotas:** A sender cannot message itself, an archived
  thread, or a thread with a broader `runtimeMode` (and `plan` mode cannot send
  to `default`). Limits: 12,000-character message; up to 10 files per send
  (50 MiB each, 100 MiB total); up to 8 incoming chat attachments per message
  (50 MiB each); 5-minute envelope window; 24-hour staged-file expiry (swept
  hourly); requires >1 GiB free disk on the bridge.

## Running always on

Everything restarts by itself once set up; only macOS permission prompts and
the Mac's login need a person.

### Linux: systemd user units

Put secrets in a file only you can read, for example
`~/.config/t3-chat-bridge/env` (mode 0600):

```sh
SLACK_BOT_TOKEN=xoxb-…
SLACK_APP_TOKEN=xapp-…
LINEAR_CLIENT_ID=…
LINEAR_CLIENT_SECRET=…
LINEAR_WEBHOOK_SECRET=…
```

`~/.config/systemd/user/t3-chat-bridge.service`:

```ini
[Unit]
Description=T3 chat bridge
After=network-online.target

[Service]
WorkingDirectory=%h/t3code/apps/chat-bridge
EnvironmentFile=%h/.config/t3-chat-bridge/env
ExecStart=/usr/bin/env node src/bin.ts start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

For iMessage, `~/.config/systemd/user/imessage-tunnel.service`:

```ini
[Unit]
Description=SSH tunnel to the Messages Mac
After=network-online.target

[Service]
ExecStart=/usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 -o BatchMode=yes \
  -L 127.0.0.1:47821:127.0.0.1:47821 messages-user@mac.example.com
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

Run your T3 server as a unit the same way. Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now t3-chat-bridge.service imessage-tunnel.service
sudo loginctl enable-linger "$USER"   # start user units at boot, without a login
journalctl --user -u t3-chat-bridge -f
```

Use the full path to `node` in `ExecStart` if it isn't on systemd's `PATH`
(for example under nvm). Stop the bridge with `systemctl --user stop`; it
shuts down cleanly on SIGTERM.

### macOS: LaunchAgent

The iMessage service's LaunchAgent is above. To run the bridge itself on a Mac,
use a LaunchAgent the same way, with `ProgramArguments` of `node`,
`src/bin.ts`, `start`, a `WorkingDirectory` of `apps/chat-bridge`, the
environment variables under `EnvironmentVariables` (keep the plist mode 0600),
and `RunAtLoad` and `KeepAlive` set to true.

## Config reference

`config.json` in the data directory (`~/.t3-chat-bridge`, or
`$T3_CHAT_BRIDGE_HOME`), or the file given with `start --config PATH`. No
secrets go in it. A complete example with every platform; remove the blocks
you don't use:

```json
{
  "t3Url": "http://127.0.0.1:3773",
  "toolsPort": 3920,
  "runtimeMode": "full-access",
  "modelSelection": {
    "instanceId": "claudeAgent",
    "model": "claude-opus-5-5",
    "options": [{ "id": "effort", "value": "medium" }]
  },
  "startTools": false,

  "channelProjects": [
    {
      "channelId": "C0123456789",
      "projectId": "<T3 project id>",
      "worktreeFrom": "main",
      "note": "Don't deploy anything."
    },
    { "channelId": "C0123456789", "projectId": "<T3 project id>", "match": "[docs]" }
  ],
  "dmProjectId": "<T3 project id>",
  "dmWorktreeFrom": "main",
  "allowedUserIds": ["U0123456789"],
  "allowEveryone": false,

  "linear": {
    "botName": "my-agent",
    "webhookPort": 3930,
    "webhookPath": "/linear/webhook",
    "projectId": "<T3 project id>",
    "worktreeFrom": "main",
    "teams": [{ "team": "ENG", "projectId": "<T3 project id>" }],
    "allowEveryone": true,
    "allowedUserIds": []
  },

  "imessage": {
    "host": "127.0.0.1",
    "port": 47821,
    "projectId": "<T3 project id>",
    "allowedHandles": ["+15555550100", "someone@example.com"],
    "allowEveryone": false,
    "services": ["iMessage"],
    "outboundReactions": false
  }
}
```

| Field                     | Default                | Meaning                                                                                                                                                                                                                                                                                    |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `t3Url`                   | required               | The T3 server's origin.                                                                                                                                                                                                                                                                    |
| `t3EnvironmentId`         | unset                  | Optional. Checks that `t3Url` serves this environment and pins thread and project calls to it.                                                                                                                                                                                             |
| `toolsPort`               | `3920`                 | Loopback port of the chat-tools MCP server.                                                                                                                                                                                                                                                |
| `dmMachines`              | none                   | Use `[{"userId":"U123","environmentId":"env-a","projectId":"p"}]` to pin a person's DMs. Without a shared DM route, only named owners are served. With a shared route, unnamed machines can be assigned to other allowed users on first contact.                                           |
| `machines`                | none                   | Linked machines that serve their workspace files to the bridge, by environment id: `{"<id>": {"fileUrl": "https://host/__file", "keyFile": "/path/to/key"}}`. Needed for `chat_post` file uploads and `threadMail` on that machine.                                                        |
| `scheduleWakes`           | on with `machines`     | Wake each machine in `machines` when one of its T3 scheduled tasks is due (a sleeping remote machine's timers don't fire), holding it awake at `/__hold/<key>` with the same key until no thread on it has a run under way or queued and no task runs or is overdue. `false` turns it off. |
| `scheduleWakeMaxMinutes`  | `30`                   | The longest one such wake holds a machine. A task still due after it is logged and not woken for again until its next run time changes.                                                                                                                                                    |
| `scheduleWakeMinSeconds`  | `20`                   | The shortest such wake, before the bridge first checks whether anything still runs: T3 starts the due run a few seconds after the machine wakes.                                                                                                                                           |
| `slack.adoptOwnThreads`   | `false`                | Continue a thread the bot posted in when the bridge has no record of it: a reply there starts a new T3 thread that reads the Slack thread first. For a bridge started without the database of the one it replaces.                                                                         |
| `toolsHost`               | `127.0.0.1`            | Address the chat-tools server binds. Set another one to serve agents on other machines; then `T3_CHAT_BRIDGE_TOOLS_TOKEN` must be set, and callers that aren't on this machine send it as a bearer token.                                                                                  |
| `runtimeMode`             | project default        | For new threads, such as `full-access`. Capped by the access approved at `login`.                                                                                                                                                                                                          |
| `modelSelection`          | project default        | For new threads: `{ instanceId, model, options? }`.                                                                                                                                                                                                                                        |
| `startTools`              | `false`                | Serve `slack_start` and `linear_start`.                                                                                                                                                                                                                                                    |
| `threadMail`              | `false`                | Enable `/mcp/thread-mail` for internal thread messaging/file sharing and 24-hour staged pickup of incoming chat attachments on linked machines (requires `T3_CHAT_BRIDGE_TOOLS_TOKEN` and restart).                                                                                        |
| `channelProjects`         | required (may be `[]`) | Slack channel routes: `channelId`, `projectId` (or `pool`), and optional `environmentId`, `match`, `worktreeFrom`, `note`.                                                                                                                                                                 |
| `pools`                   | none                   | Named lists of linked machines, `{"name": [{"environmentId": …, "projectId": …}]}`. A route with `"pool": "name"` starts each new chat on the least loaded one; see [Machine pools](#machine-pools).                                                                                       |
| `readOnlyBases`           | none                   | Commits by environment id that peer jobs which only read the repository start from; see [Read-only jobs](#read-only-jobs).                                                                                                                                                                 |
| `dmPool`                  | unset                  | The pool Slack DMs start on, in place of `dmProjectId` and `dmEnvironmentId`.                                                                                                                                                                                                              |
| `dmProjectId`             | unset                  | Project for Slack DMs. Without a default or pool, only named machines handle DMs.                                                                                                                                                                                                          |
| `dmEnvironmentId`         | unset                  | Linked machine for `dmProjectId`. Unset runs DMs on the T3 server itself.                                                                                                                                                                                                                  |
| `dmWorktreeFrom`          | unset                  | Branch each Slack DM thread's new worktree starts from. Unset runs DMs in the project root.                                                                                                                                                                                                |
| `allowedUserIds`          | required (may be `[]`) | Slack member ids allowed to use the bot.                                                                                                                                                                                                                                                   |
| `allowEveryone`           | `false`                | Also allow every full member of the Slack workspace.                                                                                                                                                                                                                                       |
| `slack.transport`         | `"socket"`             | Socket Mode or signed `"http"` (loopback `httpPort` defaults to 3940).                                                                                                                                                                                                                     |
| `slack.eligibility`       | `"workspace"`          | With `allowEveryone`, use `"person"` only to include guests and external people.                                                                                                                                                                                                           |
| `slack.noReactionUserIds` | `[]`                   | Slack users whose requests should skip the initial reaction.                                                                                                                                                                                                                               |
| `slack.deliverBots`       | `[]`                   | Other apps' bots, by bot user id (`U…`) or bot id (`B…`), whose replies in bound threads reach the agent.                                                                                                                                                                                  |
| `slack.memberChannels`    | unset                  | Route (`projectId` or `pool`, plus optional `worktreeFrom`, `note`) for every non-Slack-Connect channel the bot is a member of without a `channelProjects` entry; also allows `slack_start` there.                                                                                         |
| `linear.*`                | off                    | See [Linear](#linear). `projectId` is required; `allowEveryone` defaults to `true`.                                                                                                                                                                                                        |
| `imessage.*`              | off                    | See [iMessage](#imessage). `projectId` is required.                                                                                                                                                                                                                                        |

`formerModelSelections` is also accepted; it only matters for migrating
threads after changing `modelSelection`, and you can leave it out.

### Environment variables

| Name                         | Needed for                        | Notes                                                                                                        |
| ---------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `SLACK_BOT_TOKEN`            | Slack                             | `xoxb-…`. Also used by `resend-slack`.                                                                       |
| `SLACK_APP_TOKEN`            | Slack (Socket Mode)               | `xapp-…`, scope `connections:write`.                                                                         |
| `SLACK_SIGNING_SECRET`       | Slack (HTTP)                      | Signing secret for the same app.                                                                             |
| `LINEAR_CLIENT_ID`           | Linear                            | Removed from the bridge's environment after it is read.                                                      |
| `LINEAR_CLIENT_SECRET`       | Linear                            | Same.                                                                                                        |
| `LINEAR_WEBHOOK_SECRET`      | Linear                            | The webhook signing secret. Same.                                                                            |
| `T3_CHAT_BRIDGE_TOOLS_TOKEN` | non-loopback tools / `threadMail` | Bearer token for non-loopback `/mcp` calls and all `/mcp/thread-mail` requests. Removed from env after read. |
| `T3_TOKEN`                   | optional                          | An MCP token for T3 instead of the saved `login`.                                                            |
| `T3_CHAT_BRIDGE_HOME`        | optional                          | The data directory. Default `~/.t3-chat-bridge`.                                                             |

### Upgrading a linked bridge

Fresh Slack installations need no peer. If the old database contains `office:`
conversations, the replacement must use `peer.name` set to `"office"`. This
preserves the namespace used for bindings and retries. The bridge checks the old
database before migrating any pending work. A different name cannot claim those chats.

1. Drain the old inbox, reviews and outstanding sends. Stop the old consumer and
   take a consistent SQLite backup, including any uncheckpointed WAL changes.
2. Configure the peer socket, project, channel grants and token below. Replace
   `routeOffice` with `routePeer` on linked routes. Make guest access explicit.
   Keep the old setup available until all imported histories have been migrated.
3. Replace `office-relay` with direct signed HTTP if any consumer requires signed
   buttons. Switch both Slack URLs together. Run one bridge per installation.
4. Reconcile queued and unconfirmed deliveries before any rollback. A fresh data
   directory starts with no bindings and cannot resume conversations from the old one.

### Optional local integration

Omit `peer` to run without an integration listener. A separate, trusted local
process can submit work and poll for receipts with HTTP over a private Unix
socket. It never opens the bridge database. A stopped consumer can delay
integration work, while the bridge continues serving Slack.

```json
{
  "peer": {
    "name": "support",
    "socketPath": "/home/me/.local/state/support/bridge.sock",
    "route": { "projectId": "support-project" },
    "channels": ["C123456"],
    "observe": { "channels": [], "actionIds": [], "callbackIds": [] }
  }
}
```

Use a private directory and supply `T3_CHAT_BRIDGE_PEER_TOKEN` (at least 32
random characters) to both processes. A bearer grants the power to submit agent
turns. Only grant channels the peer may link and receive binding and publication
receipts for. The independent `observe.channels` list grants access to public
messages. Leave `responseUrls` off unless the peer must update a clicked message.
See [protocol.ts](src/peer/protocol.ts) and [server.ts](src/peer/server.ts)
for the submit, file staging, poll, ack, refuse and release contracts. Reuse identical
submissions on retry and acknowledge each delivery after durable processing.

With HTTP ingress only, `observe.signedActionIds` passes the original signed
form for a single named button in a granted channel. This includes message text.
The bridge never forwards signed forms from DMs. The queued
form is encrypted using a key derived from the peer token. Expiry, revocation
or token rotation invalidates pending forms. Ask the user to click again.
Ordinary chat, reactions and unsigned observations provide no signed proof.

The bridge keeps a run's reply audience separate from later turns. DMs cannot
join a shared conversation. When a background result could belong to different
audiences, the bridge withholds its text. A desktop turn can leave later background notifications ambiguous for that thread, even after a new Slack message. Direct replies still work. An uncertain outbound post stays held
across restarts. Check `node src/bin.ts held-sends` against the destination
before manually following up. A held question may still be waiting in T3.

## Resend a Slack message

A message the bridge already handled is dropped if it arrives again. To hand
one to T3 again, stop the bridge and run:

```sh
SLACK_BOT_TOKEN=xoxb-… node src/bin.ts resend-slack <channel id> <message ts>
```

It refuses while a bridge runs on the same data directory. It reads the
message from Slack, clears the bridge's record of it, and saves it to the
inbox. The next `start` hands it to T3 once: the T3 retry key is the message's
own, so a text message T3 already took isn't sent twice (with files, see the
note under "Inbox retries").

## Limits

- By default, the bridge, T3 and the agents share a machine: `chat_post` reads
  files by path, and the tools server listens on loopback. To serve agents on
  linked machines, set `toolsHost` (with `T3_CHAT_BRIDGE_TOOLS_TOKEN`),
  `machines`, and optionally `threadMail` (see [Thread mail](#thread-mail)).
- Slack catch-up after downtime misses a mention inside a thread the bot
  wasn't in, and a first DM from someone the bot has never answered.
- The T3 login needs renewing every 30 days.
- Answers are posted up to 50,000 characters, in parts of up to 12,000.
- A T3 message takes at most 8 attachments; extra files are named, not
  imported.
- If Slack refuses an answer five times in a row, the bridge stops trying
  until it restarts.
- On stock T3, a retried send with files can post twice (see "Inbox retries").

## Development

```sh
npm ci
npm run typecheck
npm test
npm run check:standalone  # clean install, tests, production CLI and restart
```

The standalone check starts the pruned production CLI twice with local Slack and MCP test servers. It verifies that a signed mention, duplicate delivery, restart and follow-up produce one T3 launch and two answers under the same Slack root. No Slack credentials are needed.

| File                   | What it does                                                                   |
| ---------------------- | ------------------------------------------------------------------------------ |
| `src/bin.ts`           | The `start`, `login`, `manifest`, and `resend-slack` commands.                 |
| `src/config.ts`        | `config.json` parsing and defaults.                                            |
| `src/bridge.ts`        | The core: chat messages into T3 turns, each run watched, answers back.         |
| `src/chatSafe.ts`      | Strips local file and thread link targets before bridge-sent posts.            |
| `src/pool.ts`          | Machine pool load checks and placement for new chats.                          |
| `src/platform.ts`      | `ChatPlatform`: what the core needs from a platform beyond the Chat SDK.       |
| `src/chatHost.ts`      | The one Chat SDK `Chat`, with an adapter per platform.                         |
| `src/slack/`           | Slack: adapter calls, its `ChatPlatform`, resends and the manifest.            |
| `src/linear/`          | Linear: agent sessions, stop and comment webhooks, file uploads.               |
| `src/imessage/`        | iMessage: the Chat SDK adapter, its RPC client and its `ChatPlatform`.         |
| `mac/`                 | The Mac service and its LaunchAgent.                                           |
| `src/peer/`            | Optional, authenticated local socket and durable queues.                       |
| `src/webhookServer.ts` | Loopback webhooks, at exact paths only.                                        |
| `src/login.ts`         | T3's MCP OAuth sign-in.                                                        |
| `src/t3Client.ts`      | The MCP client for T3.                                                         |
| `src/threads.ts`       | The T3 MCP calls: launch, send, wait, read, configure.                         |
| `src/toolServer.ts`    | The chat tools MCP server (`chat_post`, `chat_react`, `chat_status`, …).       |
| `src/threadMail.ts`    | Server-side `/mcp/thread-mail` relay and 24-hour file staging.                 |
| `src/thread-mail.mjs`  | Standalone stdio MCP server and CLI client for `thread_send`/`thread_receive`. |
| `src/runFeed.ts`       | What a run is doing now, from T3's activity view.                              |
| `src/activity.ts`      | T3 activity items as status lines; redaction.                                  |
| `src/questions.ts`     | Agents' questions, numbered options and typed replies.                         |
| `src/modelCommand.ts`  | The `!model` switch aliases.                                                   |
| `src/store.ts`         | Inbox, bindings, handled messages and owed replies (SQLite).                   |
| `src/chatState.ts`     | The Chat SDK's state on the same SQLite file.                                  |
