#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- A plain Node app; it does not use Effect.
/**
 * t3-chat-bridge `login | start | manifest | resend-slack`; see README.md. Settings are in
 * `<data dir>/config.json` (or `--config FILE`); the data dir is
 * `~/.t3-chat-bridge` unless T3_CHAT_BRIDGE_HOME says otherwise.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import { createLinearAdapter, type LinearAdapter } from "@chat-adapter/linear";
import type { Chat } from "chat";

import { Bridge, type InboundEvent } from "./bridge.ts";
import { startChatHost } from "./chatHost.ts";
import { createChatState } from "./chatState.ts";
import { dataDir, dmRoute, loadConfig, reloadRouting } from "./config.ts";
import { MachinePools } from "./pool.ts";
import { confirmReadOnlyBase } from "./readOnlyBase.ts";
import { login, savedToken } from "./login.ts";
import { createImessageAdapter } from "./imessage/adapter.ts";
import { type LinearApi, issueKeyOf, linearPlatform, sessionIdOf } from "./linear/platform.ts";
import { authRetry, retryMethods, startInBackground } from "./linear/startup.ts";
import { handlingLinearEvents } from "./linear/stop.ts";
import { imessagePlatform } from "./imessage/platform.ts";
import { postVisibleReply } from "./slack/visibleReply.ts";
import { modelShortcut } from "./slack/modelShortcut.ts";
import { slackAppManifest } from "./slack/manifest.ts";
import type { ChatPlatform } from "./platform.ts";
import {
  createSlackHost,
  redactSlackSecrets,
  type SlackChatHost,
  type SlackTransport,
} from "./slack/host.ts";
import { currentSlackEnvelope, isChatSdkDedupeKey } from "./slack/ingress.ts";
import { AgentChat } from "./agentChat.ts";
import { openThreadButton, slackPlatform } from "./slack/platform.ts";
import { startSlackThread } from "./slack/start.ts";
import { resendSlackMessage, RUNNING_PID_KEY, runningBridge } from "./slack/resend.ts";
import { checkLegacyPeer } from "./legacyPeer.ts";
import { BridgeStore, openDatabase } from "./store.ts";
import { T3Client } from "./t3Client.ts";
import { ThreadMail } from "./threadMail.ts";
import { T3Threads } from "./threads.ts";
import { createPeer } from "./peer/index.ts";
import {
  importMoved,
  isMovedSeed,
  moveBindings,
  movedHistoryNote,
  oldThreadsToSave,
  saveTail,
  tailText,
} from "./move.ts";
import { holdMachineAwake, MachineFileError, readMachineFile } from "./machineFiles.ts";
import { ScheduleWakes } from "./scheduleWakes.ts";
import { slackStartRefusal, startToolServer } from "./toolServer.ts";
import { startWebhookServer, type WebhookRoute } from "./webhookServer.ts";

const log = (line: string) =>
  process.stderr.write(`${new Date().toISOString()} ${redactSlackSecrets(line)}\n`);
const print = (line: string) => process.stdout.write(`${line}\n`);

const { positionals, values } = NodeUtil.parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    "from-environment": { type: "string" },
    "t3-url": { type: "string" },
    "callback-port": { type: "string", default: "3921" },
    name: { type: "string", default: "T3 Code" },
    "dry-run": { type: "boolean", default: false },
  },
});
const dir = dataDir();
const configFile = values.config ?? NodePath.join(dir, "config.json");

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See apps/chat-bridge/README.md.`);
  return value;
}

async function start(): Promise<void> {
  const config = loadConfig(configFile);
  // A routing change (channels, direct-message machines, pools, machine addresses) applies
  // without a restart, which would interrupt hand-offs in flight. Polled, so an editor that
  // replaces the file is seen too; `kill -HUP` reloads at once. Watched from here on, and read
  // once more below, so an edit made while the bridge starts is not missed.
  const reload = () => reloadRouting(configFile, config, log);
  NodeFS.watchFile(configFile, { interval: 2000 }, (now, before) => {
    if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) reload();
  });
  process.on("SIGHUP", reload);
  reload();
  const token = process.env.T3_TOKEN || savedToken(dir, config.t3Url);
  if (!token)
    throw new Error(`Not signed in to ${config.t3Url}. Run \`t3-chat-bridge login\` first.`);
  const botToken = process.env.SLACK_BOT_TOKEN;
  const appToken = process.env.SLACK_APP_TOKEN;
  let slackTransport: SlackTransport | undefined;
  if (config.slack.transport === "http") {
    requireEnv("SLACK_BOT_TOKEN");
    slackTransport = {
      kind: "http",
      port: config.slack.httpPort ?? 3940,
      signingSecret: requireEnv("SLACK_SIGNING_SECRET"),
    };
    delete process.env.SLACK_SIGNING_SECRET;
  } else if (botToken || appToken) {
    requireEnv("SLACK_BOT_TOKEN");
    slackTransport = { kind: "socket", appToken: requireEnv("SLACK_APP_TOKEN") };
  }

  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = NodePath.join(dir, "bridge.db");
  if (NodeFS.existsSync(filename)) {
    using previous = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
    checkLegacyPeer(previous, config.peer?.name);
  }
  const db = openDatabase(filename);
  const store = new BridgeStore(db);
  // Only `resend-slack` reads it, to refuse while the bridge runs.
  store.setMeta(RUNNING_PID_KEY, String(process.pid));
  const t3 = new T3Client(new URL(config.t3Url), token, config.t3EnvironmentId);
  const localEnvironmentId = await t3.verifyEnvironment();
  const agents: AgentChat | undefined =
    config.threadMail && config.startTools && config.agentChats
      ? new AgentChat({
          store,
          home: localEnvironmentId,
          t3,
          model: config.modelSelection,
          directory: () => config.dmMachines,
          configured: (id) => Object.hasOwn(config.machines, id),
          reviewRefusal: (thread) => core.reviewRefusal(thread),
          allowed: async (owner) =>
            slackStartRefusal(config, owner) === undefined &&
            !!slackHost &&
            (await slackHost.isWorkspaceMember(owner)),
          wake: (id) => {
            void holdMachineAwake(config.machines[id]!, AbortSignal.timeout(120000)).catch(() =>
              log("Agent machine wake failed."),
            );
          },
          notify: (owner, text, environment, thread) => {
            if (!slackHost) throw new Error("Slack unavailable.");
            return slackHost.startThread(
              owner,
              text,
              undefined,
              openThreadButton(environment, thread),
            );
          },
          log,
        })
      : undefined;
  const mail = config.threadMail
    ? new ThreadMail({
        home: localEnvironmentId,
        machines: () => config.machines,
        t3,
        dir: NodePath.join(dir, "thread-mail"),
        agents,
        boundThread: (key) => store.bindingByChatKey(key)?.threadId,
      })
    : undefined;
  if (mail) {
    await mail.sweep();
    setInterval(
      () => void mail.sweep().catch(() => log("Thread file cleanup failed.")),
      3600000,
    ).unref();
  }
  const threads = new T3Threads(
    t3,
    { runtimeMode: config.runtimeMode, modelSelection: config.modelSelection },
    log,
    store,
    mail,
  );
  // Fail now, not on the first Slack message, if T3 or a project on it is out of reach. A
  // project on a linked machine is not checked: asking wakes the machine, and with one machine
  // per channel that made every start wait on each of them in turn.
  const direct = dmRoute(config);
  for (const route of [
    ...config.channelProjects,
    ...(direct ? [direct] : []),
    ...(config.slack.memberChannels ? [config.slack.memberChannels] : []),
    ...(config.imessage ? [config.imessage.route] : []),
    ...(config.linear ? [config.linear.defaultRoute, ...config.linear.teams] : []),
  ]) {
    if (route.environmentId !== undefined) continue;
    await t3.call("t3_project_read", { projectId: route.projectId });
  }

  // One core and one Chat SDK `Chat`; each platform is an adapter on it.
  let chat: Chat | undefined;
  let slackHost: SlackChatHost | undefined;
  let bridge: Bridge | undefined;
  const receive = (event: InboundEvent) => {
    if (bridge === undefined) throw new Error("The bridge is not running yet.");
    return bridge.receive(event);
  };
  const platforms: Array<ChatPlatform> =
    botToken && slackTransport
      ? [
          slackPlatform({
            host: () => slackHost,
            localEnvironmentId,
            access: { allowedUserIds: config.allowedUserIds, allowEveryone: config.allowEveryone },
            // Read on every message: `reloadRouting` changes `config` in place.
            channelRoutes: () => config.channelProjects,
            memberRoute: () => config.slack.memberChannels,
            directRoute: () => dmRoute(config),
            adoptOwnThreads: config.slack.adoptOwnThreads,
            eligibility: config.slack.eligibility,
            noReactionUserIds: config.slack.noReactionUserIds,
            onPosted: (message, messageTs) => peer?.posted(message, messageTs),
          }),
        ]
      : [];
  const imessage = config.imessage
    ? (() => {
        const settings = config.imessage;
        const adapter = createImessageAdapter({
          host: settings.host,
          port: settings.port,
          services: settings.services,
          startAfterRowId: settings.startAfterRowId,
          outboundReactions: settings.outboundReactions,
          log,
        });
        const { platform, deliver } = imessagePlatform({
          chat: () => chat,
          adapter,
          access: {
            allowedUserIds: settings.allowedHandles,
            allowEveryone: settings.allowEveryone,
          },
          route: settings.route,
          onEvent: receive,
        });
        platforms.push(platform);
        return { adapter, deliver };
      })()
    : undefined;
  // Linear's secrets come from the environment; without them its webhook answers 503.
  const linearSecrets = config.linear ? takeLinearSecrets() : undefined;
  const linear =
    config.linear && linearSecrets
      ? (() => {
          const settings = config.linear;
          const adapter: LinearAdapter = createLinearAdapter({
            clientCredentials: {
              clientId: linearSecrets.clientId,
              clientSecret: linearSecrets.clientSecret,
              scopes: [
                "read",
                "write",
                "comments:create",
                "issues:create",
                "app:mentionable",
                "app:assignable",
              ],
            },
            webhookSecret: linearSecrets.webhookSecret,
            mode: "agent-sessions",
            userName: settings.botName,
            logger: linearLogger(log),
          });
          // Linear expects a new token after a 401; Chat SDK's calls and the platform's both get one retry.
          const retry = authRetry(
            () =>
              (
                adapter as unknown as { refreshClientCredentialsToken: () => Promise<void> }
              ).refreshClientCredentialsToken(),
            log,
          );
          retryMethods(
            adapter,
            [
              "postMessage",
              "editMessage",
              "deleteMessage",
              "startTyping",
              "addReaction",
              "removeReaction",
              "fetchMessages",
              "fetchMessage",
              "fetchThread",
            ],
            retry,
          );
          // A Linear issue is one conversation; bindings from when each session was one move to
          // their issue, and the session stays the place to answer until a newer one comes.
          for (const key of store.boundKeys("linear:")) {
            if (sessionIdOf(key) === undefined) continue;
            const issueKey = issueKeyOf(key);
            if (store.moveConversation(key, issueKey)) {
              if (store.meta(`linear_session:${issueKey}`) === undefined) {
                store.setMeta(`linear_session:${issueKey}`, key);
              }
              log(`Linear: ${key} is now the conversation for ${issueKey}.`);
            }
          }
          const linearParts = linearPlatform({
            chat: () => chat,
            adapter: () =>
              adapter as unknown as Pick<LinearAdapter, "startTyping"> & {
                readonly botUserId?: string | undefined;
                readonly linearClient: LinearApi;
              },
            access: {
              allowedUserIds: settings.allowedUserIds,
              allowEveryone: settings.allowEveryone,
            },
            teams: settings.teams,
            defaultRoute: settings.defaultRoute,
            onEvent: receive,
            log,
            retry,
            isHandled: (eventId) => store.isHandled(eventId),
            botName: settings.botName,
            ownSessions: {
              has: (sessionId) => store.meta(`linear_own_session:${sessionId}`) !== undefined,
              add: (sessionId) => store.setMeta(`linear_own_session:${sessionId}`, "1"),
            },
            sessions: {
              get: (issueKey) => store.meta(`linear_session:${issueKey}`),
              set: (issueKey, threadId) => store.setMeta(`linear_session:${issueKey}`, threadId),
            },
          });
          const { platform, deliver, comment } = linearParts;
          platforms.push(platform);
          // Chat starts adapters together; Linear's token fetch must not hold up or fail the others.
          const started = startInBackground(adapter, { log });
          return {
            adapter,
            deliver,
            comment,
            parts: linearParts,
            started,
            platform,
            webhookSecret: linearSecrets.webhookSecret,
          };
        })()
      : undefined;
  if (config.linear && !linearSecrets) {
    log(
      `Linear is configured but ${LINEAR_SECRET_NAMES.join(", ")} aren't all set; its webhook answers 503 until they are.`,
    );
  }
  // The local exchange persists work while its optional consumer is disconnected.
  // A standalone installation opens no extra listener.
  const peer = config.peer
    ? createPeer({
        config: config.peer,
        store,
        slack: platforms.find((platform) => platform.id === "slack"),
        localEnvironmentId,
        log,
      })
    : undefined;
  if (peer) platforms.push(peer.platform);
  // The machines as they were at start: a reload changes `config.machines`, and a wake under
  // way must still find the address of a machine that has since left the config.
  const wakeMachines = { ...config.machines };
  const scheduleWakes = config.scheduleWakes
    ? new ScheduleWakes({
        store,
        t3,
        environmentIds: Object.keys(wakeMachines),
        hold: (environmentId, signal) => holdMachineAwake(wakeMachines[environmentId]!, signal),
        maxHoldMs: config.scheduleWakeMaxMinutes * 60_000,
        minHoldMs: config.scheduleWakeMinSeconds * 1000,
        log: (line) => log(`schedule wakes: ${line}`),
      })
    : undefined;
  // Load reads go over their own session, so a machine slow to answer can't disturb the threads' calls.
  const loadReads = new T3Client(new URL(config.t3Url), token, config.t3EnvironmentId);
  const pools = new MachinePools({ t3: loadReads, log });
  bridge = new Bridge({
    store,
    threads,
    ...(scheduleWakes
      ? {
          onFollowedRunEnd: (threadId: string) =>
            scheduleWakes.runEnded(threads.environmentOf(threadId)),
        }
      : {}),
    settings: {
      modelSelection: config.modelSelection,
      formerModelSelections: config.formerModelSelections,
    },
    platforms,
    dmMachines: () => config.dmMachines,
    readOnlyBase: async (environmentId) => {
      const base = config.readOnlyBases[environmentId];
      if (base === undefined) return undefined;
      const machine = config.machines[environmentId];
      return confirmReadOnlyBase(base, machine, { now: Date.now() }).catch((error: Error) => {
        log(`Read-only jobs use the usual route on ${environmentId}: ${error.message}`);
        return undefined;
      });
    },
    place: (route, eventId) => pools.place(route, eventId),
    seedHistory: async (seed) => {
      if (isMovedSeed(seed)) return movedHistoryNote(db, seed);
      throw new Error("Migrate the linked history before resuming this conversation.");
    },
    log,
  });
  const core = bridge;
  let shortcut: ReturnType<typeof modelShortcut> | undefined;
  const slackParts =
    botToken && slackTransport
      ? createSlackHost({
          botToken,
          transport: slackTransport,
          database: db,
          onSignedInteraction: (proof) => peer?.signedInteraction(proof) ?? false,
          onObservation: (kind, payload) => peer?.observe(kind, payload),
          onInteraction: (body) => shortcut?.(body) ?? Promise.resolve(false),
          deliverBots: config.slack.deliverBots,
          // The bridge logs each outcome as it handles the event.
          onEvent: (event) => {
            agents?.observeSlack(event);
            return receive(event);
          },
          log: (level, line) => log(`slack ${level}: ${line}`),
        })
      : undefined;
  if (slackParts) shortcut = modelShortcut(slackParts.adapter.webClient, core, log);
  chat =
    slackParts || imessage || linear
      ? await startChatHost({
          adapters: {
            ...(slackParts ? { slack: slackParts.adapter } : {}),
            ...(imessage ? { imessage: imessage.adapter } : {}),
            ...(linear ? { linear: linear.adapter } : {}),
          },
          deliver: {
            ...(slackParts ? { slack: slackParts.deliver } : {}),
            ...(imessage ? { imessage: imessage.deliver } : {}),
            ...(linear ? { linear: linear.deliver } : {}),
          },
          state: createChatState(db, {
            // A Slack envelope tried again may find the SDK's dedupe mark from a try that
            // never reached the core; the core's own inbox drops what it already has.
            reclaim: (key) =>
              currentSlackEnvelope()?.redispatch === true && isChatSdkDedupeKey(key),
          }),
          onError: (error) => log(`Chat message failed: ${String(error)}`),
          // A replayed stop carries Slack's time, so a replayed one can't stop a later run.
          onStop: (chatThreadKey, userId) =>
            core.stopRequested(chatThreadKey, userId, currentSlackEnvelope()?.eventTimeMs),
          onReaction: (reaction) => {
            agents?.observeSlack(reaction);
            return core.reacted(reaction);
          },
          log,
        })
      : undefined;
  const running = chat;
  const slack = running && slackParts?.connect(running);
  slackHost = slack;
  // Read once and dropped, so agents the bridge starts never inherit it.
  const toolsToken = process.env.T3_CHAT_BRIDGE_TOOLS_TOKEN || undefined;
  delete process.env.T3_CHAT_BRIDGE_TOOLS_TOKEN;
  const locate = async (threadId: string, environmentId: string) => {
    if (!Object.hasOwn(config.machines, environmentId)) throw new Error("Unknown chat machine.");
    return threads.locate(threadId, environmentId, store.bindingByThreadId(threadId) !== undefined);
  };
  const tools = await startToolServer(
    {
      bindingByChatKey: (chatKey) => store.bindingByChatKey(chatKey),
      slackLookup: slack ? { host: slack, store, localEnvironmentId, t3 } : undefined,
      workspaceRoots: (threadId) => threads.workspaceRoots(threadId),
      machineFile: (threadId) => {
        const environmentId = threads.environmentOf(threadId);
        if (environmentId === undefined) return undefined;
        const machine = config.machines[environmentId];
        // A thread on another machine never falls back to this machine's disk: the same path
        // here would be a different file.
        if (machine === undefined)
          return async () => {
            throw new MachineFileError(
              `This thread runs on a machine (${environmentId}) the bridge has no file address for, so it can't send its files. Ask whoever runs the bridge to add it to "machines".`,
            );
          };
        return (roots, file, maxBytes) => readMachineFile(machine, roots, file, maxBytes);
      },
      post: (message) => core.postFromAgent(message),
      postVisible: (binding, requested, message) =>
        postVisibleReply(store, threads, binding, requested, message, (out) =>
          core.postFromAgent(out),
        ),
      react: (reaction) => core.reactFromAgent(reaction),
      acknowledged: new Set(),
      setStatus: (chatThreadKey, status) => core.statusFromAgent(chatThreadKey, status),
      startSlack: !config.startTools
        ? undefined
        : (request) =>
            startSlackThread(
              {
                access: config,
                isMemberChannel:
                  config.slack.memberChannels === undefined || slackHost === undefined
                    ? undefined
                    : slackHost.isMemberChannel,
                platform: platforms.find((each) => each.id === "slack"),
                core,
                locate,
              },
              request,
            ),
      startLinear:
        linear === undefined || !config.startTools
          ? undefined
          : async (request) => {
              if (!linear.started.ready())
                throw new Error("Linear is still starting; try again shortly.");
              const settle = request.environmentId
                ? await locate(request.threadId, request.environmentId)
                : undefined;
              try {
                // Check everything before anything changes in Linear.
                const found = request.issue
                  ? await linear.parts.findIssue(request.issue)
                  : undefined;
                const refusal = await core.attachRefusal({
                  threadId: request.threadId,
                  chatThreadKey: found ? `linear:${found.issueId}` : undefined,
                  replace: request.replace,
                });
                if (refusal !== undefined) throw new Error(refusal);
                const issue = found ?? (await linear.parts.createIssue(request.newIssue!));
                await linear.parts.openSession(issue);
                await core.attach({
                  chatThreadKey: `linear:${issue.issueId}`,
                  channelId: issue.teamKey,
                  threadId: request.threadId,
                  createdByUserId: "",
                  note: (chatKey) => linear.parts.workNote(issue, chatKey),
                });
                return `${issue.identifier} (${issue.url}) now shows thread ${request.threadId}'s work in a Linear agent session, and its final message in each run posts there.`;
              } finally {
                settle?.(store.bindingByThreadId(request.threadId) !== undefined);
              }
            },
    },
    config.toolsPort,
    { host: config.toolsHost, token: toolsToken, mail: mail?.handle.bind(mail) },
  );
  if (agents) {
    const retry = () => void agents.retry().catch(() => log("Agent chat retry failed."));
    setInterval(retry, 10000).unref();
    retry();
  }
  const webhookRoutes: Array<WebhookRoute> = config.linear
    ? [
        {
          path: config.linear.webhookPath,
          // Linear names each delivery's type in a header, such as AgentSessionEvent.
          kind: (headers) => headers.get("linear-event") ?? undefined,
          // The adapter checks Linear's signature and timestamp, and refuses anything else.
          // Until Linear is up, 503 asks Linear to deliver again later.
          handle: linear
            ? (() => {
                // A signed "Send stop request" interrupts the issue's run and a signed new comment is
                // kept as context; everything else is the adapter's.
                const handle = handlingLinearEvents(
                  (request) => linear.adapter.handleWebhook(request),
                  {
                    secret: linear.webhookSecret,
                    log,
                    onComment: (comment) => linear.comment(comment),
                    onStop: async (stop) => {
                      const issueKey = `linear:${stop.issueId}`;
                      // The final word goes to the session the stop came from.
                      store.setMeta(
                        `linear_session:${issueKey}`,
                        `${issueKey}:s:${stop.sessionId}`,
                      );
                      const wasRunning = core.hasRunInFlight(issueKey);
                      await core.stopRequested(issueKey, stop.userId);
                      // Linear wants a final activity after a stop; a stopped run posts its own.
                      if (!wasRunning) {
                        await linear.platform
                          .post({ chatThreadKey: issueKey, text: "Nothing was running." })
                          .catch((error: unknown) =>
                            log(`Linear: answering a stop failed: ${String(error)}`),
                          );
                      }
                    },
                  },
                );
                return async (request: Request) =>
                  linear.started.ready()
                    ? handle(request)
                    : new Response("Linear is still starting.", { status: 503 });
              })()
            : async () => new Response("Linear isn't set up on this bridge yet.", { status: 503 }),
        },
      ]
    : [];
  const webhooks =
    config.linear === undefined
      ? undefined
      : await startWebhookServer(config.linear.webhookPort, webhookRoutes, log);
  // What a restart left in the inbox first, then what Slack sent while the bridge was down.
  await peer?.start(core);
  await core.resume();
  // Reads each machine's schedules in the background; startup never waits on a sleeping machine.
  scheduleWakes?.start();
  await slackParts?.ingress?.start();
  if (slack) await core.catchUp("slack", slack.missedEvents);
  log(
    `Connected channels: ${platforms.map((platform) => platform.name).join(", ")}. T3: ${config.t3Url}. Chat tools at http://${config.toolsHost.includes(":") ? `[${config.toolsHost}]` : config.toolsHost}:${config.toolsPort}/mcp`,
  );
  if (webhooks && config.linear) {
    log(`Linear webhook on http://127.0.0.1:${webhooks.port}${config.linear.webhookPath}.`);
  }
  if (config.imessage?.allowEveryone) {
    log(
      "WARNING: imessage.allowEveryone is on. Anyone who sends this Apple account an iMessage can start runs, with this bridge's T3 access.",
    );
  }
  if (slack && config.allowEveryone) {
    log(
      "WARNING: allowEveryone is on. Everyone permitted by the Slack membership policy can start runs, and each run has this bridge's T3 access (often full access on this machine, as the user T3 runs as).",
    );
  }

  const shutdown = async () => {
    log("Shutting down.");
    NodeFS.unwatchFile(configFile);
    await slackParts?.ingress?.close();
    core.stop();
    scheduleWakes?.stop();
    await peer?.close();
    tools.close();
    webhooks?.close();
    linear?.started.stop();
    await running?.shutdown().catch(() => {});
    await t3.close();
    await loadReads.close();
    store.setMeta(RUNNING_PID_KEY, "");
    db.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

const LINEAR_SECRET_NAMES = ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET", "LINEAR_WEBHOOK_SECRET"];

/**
 * Reads Linear's secrets and removes them from the environment, so nothing
 * else (the adapter's own auto-detection included) picks them up.
 */
function takeLinearSecrets():
  | { readonly clientId: string; readonly clientSecret: string; readonly webhookSecret: string }
  | undefined {
  const [clientId, clientSecret, webhookSecret] = LINEAR_SECRET_NAMES.map((name) => {
    const value = process.env[name];
    delete process.env[name];
    return value;
  });
  return clientId && clientSecret && webhookSecret
    ? { clientId, clientSecret, webhookSecret }
    : undefined;
}

/** The adapter's warnings and errors, without its debug lines, which carry payloads. */
function linearLogger(log: (line: string) => void) {
  const line =
    (level: string) =>
    (message: string, ...args: Array<unknown>) =>
      log(
        `linear ${level}: ${[message, ...args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg)))].join(" ").slice(0, 500)}`,
      );
  const logger = {
    debug: () => {},
    info: line("info"),
    warn: line("warn"),
    error: line("error"),
    child: () => logger,
  };
  return logger;
}

/**
 * `resend-slack <channel> <ts>`: saves one Slack message to the inbox again,
 * clearing what made the bridge drop it. Refuses while the bridge runs.
 */
async function resendSlack(channel: string | undefined, ts: string | undefined): Promise<void> {
  if (!channel || !ts || !/^\d+\.\d+$/.test(ts))
    throw new Error("Usage: t3-chat-bridge resend-slack <channel id> <message ts>");
  const botToken = requireEnv("SLACK_BOT_TOKEN");
  const db = openDatabase(NodePath.join(dir, "bridge.db"));
  const store = new BridgeStore(db);
  try {
    const running = runningBridge(store);
    if (running !== undefined)
      throw new Error(
        `The bridge is running (pid ${running}). Stop it, run resend-slack, then start it again: the start hands the message on.`,
      );
    // Read-only use of Slack: the adapter parses the message as a live delivery would.
    const slackParts = createSlackHost({
      botToken,
      transport: { kind: "outbound" },
      onEvent: async () => {
        throw new Error("resend-slack handles no live events.");
      },
      log: (level, line) => log(`slack ${level}: ${line}`),
    });
    const chat = await startChatHost({
      adapters: { slack: slackParts.adapter },
      deliver: {},
      state: createChatState(db),
      onError: (error) => log(`Chat message failed: ${String(error)}`),
      log,
    });
    try {
      const event = await resendSlackMessage({
        db,
        store,
        channel,
        ts,
        messageEvent: slackParts.connect(chat).messageEvent,
      });
      print(
        `Saved ${event.eventId} (${event.kind} in ${event.chatThreadKey}) to the inbox; the bridge's next start hands it on.`,
      );
    } finally {
      await chat.shutdown().catch(() => {});
    }
  } finally {
    db.close();
  }
}

/** Opens the bridge's database for a one-off command, refusing while a bridge runs on it. */
function stoppedStore(what: string): { db: ReturnType<typeof openDatabase>; store: BridgeStore } {
  const db = openDatabase(NodePath.join(dir, "bridge.db"));
  const store = new BridgeStore(db);
  const running = runningBridge(store);
  if (running !== undefined) {
    db.close();
    throw new Error(`The bridge is running (pid ${running}). Stop it before ${what}.`);
  }
  return { db, store };
}

function runMoveBindings(): void {
  const { db } = stoppedStore("move-bindings");
  try {
    const counts = moveBindings(
      db,
      values["dry-run"] === true,
      values["from-environment"],
      loadConfig(configFile).peer?.name,
    );
    print(
      `${values["dry-run"] ? "Would move" : "Moved"} ${counts.conversations} conversation(s) (${counts.seeds} chat thread(s), ${counts.withPeerChat} with a linked chat); left ${counts.skipped} on other platforms.`,
    );
  } finally {
    db.close();
  }
}

/** Reads the last messages of each moved conversation's old thread from the server that holds it. */
async function saveOldThreads(environmentId: string | undefined): Promise<void> {
  const config = loadConfig(configFile);
  const token = process.env.T3_TOKEN || savedToken(dir, config.t3Url);
  if (!token)
    throw new Error(`Not signed in to ${config.t3Url}. Run \`t3-chat-bridge login\` first.`);
  const { db } = stoppedStore("save-old-threads");
  const t3 = new T3Client(new URL(config.t3Url), token, environmentId);
  let saved = 0;
  let failed = 0;
  try {
    for (const threadId of oldThreadsToSave(db)) {
      try {
        const read = await t3.call<{ items?: ReadonlyArray<{ type?: string; text?: string }> }>(
          "t3_thread_read",
          { threadId, limit: 40, maxCharsPerItem: 3000 },
        );
        saveTail(db, threadId, tailText(read.items ?? []));
        saved++;
      } catch {
        failed++;
      }
      if ((saved + failed) % 50 === 0) print(`${saved} saved, ${failed} unreadable so far.`);
    }
    print(`Saved the last messages of ${saved} old thread(s); ${failed} could not be read.`);
  } finally {
    await t3.close().catch(() => {});
    db.close();
  }
}

async function main(): Promise<void> {
  const [command] = positionals;
  if (command === "start") return start();
  if (command === "held-sends") {
    const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "bridge.db"), { readOnly: true });
    try {
      print(JSON.stringify(new BridgeStore(db).heldSends(), null, 2));
    } finally {
      db.close();
    }
    return;
  }
  if (command === "move-bindings") return runMoveBindings();
  if (command === "save-old-threads") return saveOldThreads(values["from-environment"]);
  if (command === "import-moved") {
    const from = positionals[1];
    if (!from) throw new Error("Usage: t3-chat-bridge import-moved <old bridge.db> [--dry-run]");
    const { db } = stoppedStore("import-moved");
    try {
      const counts = importMoved(db, from, values["dry-run"] === true);
      print(
        `${values["dry-run"] ? "Would import" : "Imported"} ${counts.seeds} seed(s) and ${counts.histories} saved thread tail(s); left ${counts.kept} that already continue here.`,
      );
    } finally {
      db.close();
    }
    return;
  }
  if (command === "resend-slack") return resendSlack(positionals[1], positionals[2]);
  if (command === "login") {
    const t3Url = values["t3-url"] ?? loadConfig(configFile).t3Url;
    return login({ t3Url, dataDir: dir, callbackPort: Number(values["callback-port"]), print });
  }
  if (command === "manifest") {
    print(slackAppManifest(values.name));
    return;
  }
  print(
    "Usage: t3-chat-bridge <start | login | manifest | held-sends | move-bindings [--dry-run] [--from-environment ID] | save-old-threads [--from-environment ID] | import-moved <old bridge.db> [--dry-run] | resend-slack <channel> <ts>>. See apps/chat-bridge/README.md.",
  );
  process.exitCode = command === undefined ? 0 : 1;
}

main().catch((error: unknown) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
