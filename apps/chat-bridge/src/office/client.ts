// @effect-diagnostics globalFetch:off -- A plain Node client; it does not use Effect.
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";

import type { ReviewOutput } from "../bridge.ts";
import type { ModelSelection } from "../modelCommand.ts";
import type { SlackInboxRow, SlackRelaySource } from "../slack/relay.ts";

export type InboxEvent =
  | { id: string; kind: "message"; chatId: string; messageId: string; createdAt: number }
  | { id: string; kind: "stop"; chatId: string; memberId: string; createdAt: number };

export interface OfficeHistory {
  summary?: string;
  recent: Array<{ role: "user" | "assistant"; author?: string; text: string; at: number }>;
  oldThreadId?: string;
}

export type HistoryResult =
  | { kind: "ready"; history: OfficeHistory }
  | { kind: "later"; retryAfterMs: number };

export interface PreparedRequest {
  eventId: string;
  chatId: string;
  chatUrl: string;
  messageId: string;
  author: { memberId: string; name: string; email: string };
  text: string;
  files: Array<{
    attachmentId: string;
    filename: string;
    mimeType: string;
    byteSize: number;
    url: string;
  }>;
  modeKey: string;
  model?: string;
  /** The chat's own model. It wins over `model` and the bridge's default, and a follow-up switches the thread to it. */
  modelSelection?: {
    instanceId: string;
    model: string;
    options?: Array<{ id: string; value: string | boolean }>;
  };
  instructions: string;
  firstTurn: boolean;
  history?: OfficeHistory;
  slack?: { channelId: string; chatThreadKey?: string; rootText?: string; mirrorText?: string };
  sync?: boolean;
  /** `false`: the agent gets the message, but linked conversations don't, as a support email the Slack root already shows. */
  mirror?: boolean;
  /**
   * Only on a generic thread start's opening turn: Office sent this text, no person typed it.
   * Admitted to its Slack thread as an Office job is, and run like one: never a command, a model
   * switch, an answer or an approval, and never echoed.
   */
  automated?: true;
  /** The producer's own jobs only read the repository; never set for a person's request. */
  workspace?: "readOnly";
  article?: {
    convexUrl: string;
    token: string;
    runId: string;
    expiresAt: number;
    targetId?: string;
    snapshot?: unknown;
    instructions: string;
  };
}

export type Prepared =
  | { kind: "ready"; request: PreparedRequest }
  | { kind: "later"; retryAfterMs: number }
  | { kind: "skip"; reason: string };

/**
 * A Slack command as Office prepares it now. `attach` links an Office chat's thread to a
 * Slack thread; `dispatch` hands an Office job to a Slack thread's conversation as a request.
 * `skip`: it is no longer valid, such as revoked or superseded.
 */
export type PreparedSlackCommand =
  | { kind: "skip" }
  | {
      kind: "attach";
      chatId: string;
      channelId: string;
      threadTs: string;
      memberId: string;
      sync: boolean;
    }
  | {
      kind: "dispatch";
      channelId: string;
      threadTs: string;
      memberId: string;
      memberName: string;
      text: string;
      title: string;
      instructions: string;
      modelSelection?: PreparedRequest["modelSelection"];
      /** An automated review, offered only to a bridge that sent `supportsReviewOutput`. */
      reviewOutput?: ReviewOutput;
      /**
       * Only with `reviewOutput`: the Office chat of the same case's earlier mockup review,
       * linked to exactly this Slack thread. The review may run in their shared conversation.
       */
      legacyReviewChatId?: string;
      /** As `PreparedRequest.workspace`. */
      workspace?: "readOnly";
    };

export interface OfficeMutations {
  requestCompaction: { args: { chatId: string }; result: unknown };
  /** `supportsReviewOutput`: this bridge keeps reviews out of Slack. Office skips them for others. */
  prepareSlackCommand: {
    args: { id: string; supportsReviewOutput: true };
    result: PreparedSlackCommand;
  };
  /** A `livePost` review's verdict: the first line of the final message of command `id`'s run. */
  reportLivePostResult: {
    args: { id: string; threadId: string; environmentId: string; firstLine: string };
    /** `retry`: Office can't take it yet, such as before it has the command's ack. */
    result: { status: "accepted" | "retry" | "ignored" };
  };
  /** `stored` names the T3 thread that took the command and the environment it runs in. */
  ackSlackCommand: {
    args:
      | { id: string; result: "stored"; threadId: string; environmentId: string }
      | { id: string; result: "rejected" };
    result: unknown;
  };
  prepare: { args: { eventId: string }; result: Prepared };
  ack: {
    args: { eventId: string; result: "stored" | "rejected"; errorMessage?: string };
    result: unknown;
  };
  post: {
    args: {
      chatId: string;
      eventId: string;
      kind: "answer" | "question" | "update";
      text: string;
      files?: Array<{ storageId: string; filename: string; mimeType: string }>;
    };
    result: unknown;
  };
  uploadUrl: { args: { chatId: string }; result: { url: string } };
  step: {
    args: { chatId: string; itemId: string; action: string; parameter: string; result: string };
    result: unknown;
  };
  plan: {
    args: {
      chatId: string;
      steps: Array<{ text: string; status: "pending" | "inProgress" | "completed" }>;
    };
    result: unknown;
  };
  state: {
    args: {
      chatId: string;
      state: "processing" | "suspended" | "active";
      text: string;
      /** Only with `active`: how the turn ended. */
      outcome?: "completed" | "failed" | "canceled";
    };
    result: unknown;
  };
  rename: { args: { chatId: string; title: string }; result: unknown };
  linkSlack: { args: { eventId: string; chatThreadKey: string }; result: unknown };
  bindThreadChannels: {
    args: { bindings: Array<import("./threadChannels.ts").ThreadChannelBinding> };
    result: unknown;
  };
  reportSlackReply: {
    args: import("./slackReplies.ts").SlackReplyReport;
    result: { status: import("./slackReplies.ts").SlackReplyStatus; linked: number };
  };
}

export interface OfficeApi {
  history(chatId: string): Promise<HistoryResult>;
  /**
   * The model a chat runs: the one chosen in Office, else the one its old T3 thread
   * ran. Null when it has neither.
   */
  chatModel(chatId: string): Promise<ModelSelection | null>;
  /** The oldest `INBOX_WINDOW` pending events, now and whenever they change. */
  subscribe(
    onInbox: (events: ReadonlyArray<InboxEvent>) => void,
    onError: (reason: string) => void,
  ): () => void;
  /** One read of what `subscribe` shows, apart from the subscription and its socket. */
  readInbox(): Promise<ReadonlyArray<InboxEvent>>;
  /** As `readInbox`, for `subscribeSlackCommands`. */
  readSlackCommands(): Promise<ReadonlyArray<string>>;
  /** Ids of the pending Slack commands, oldest first. */
  subscribeSlackCommands(
    onIds: (ids: ReadonlyArray<string>) => void,
    onError: (reason: string) => void,
  ): () => void;
  mutate<K extends keyof OfficeMutations>(
    name: K,
    args: OfficeMutations[K]["args"],
  ): Promise<OfficeMutations[K]["result"]>;
  close(): Promise<void>;
}

/** Office lists at most this many pending events, oldest first; newer ones wait unseen. */
export const INBOX_WINDOW = 100;
const READ_TIMEOUT_MS = 20_000;

const inboxQuery = makeFunctionReference<
  "query",
  { serviceToken: string; limit: number },
  { events: InboxEvent[] }
>("chatBridge:inbox");
const slackCommandsQuery = makeFunctionReference<
  "query",
  { serviceToken: string },
  { ids: Array<string> }
>("chatBridge:slackCommands");

/**
 * A Convex error as one loggable line: its message and, for a ConvexError, its data.
 * Convex doesn't echo arguments into errors; the token is stripped anyway.
 */
export function describeConvexError(error: unknown, token: string): string {
  let text = error instanceof Error ? error.message : String(error);
  if (error instanceof ConvexError) text += ` (data: ${JSON.stringify(error.data)})`;
  if (token.length > 0) text = text.split(token).join("[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 300 ? `${text.slice(0, 300)}…` : text || "unknown error";
}

/** Convex owns socket reconnects. Neither its logger nor thrown errors may expose arguments. */
export class OfficeClient implements OfficeApi, SlackRelaySource {
  private readonly client: ConvexClient;
  /** `client.query` answers a subscribed query from the subscription; this one asks Office. */
  private readonly http: ConvexHttpClient;
  private readonly token: string;

  constructor(url: string, token: string) {
    this.token = token;
    this.client = new ConvexClient(url, { logger: false });
    this.http = new ConvexHttpClient(url, {
      logger: false,
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(READ_TIMEOUT_MS) }),
    });
  }

  subscribe(
    onInbox: (events: ReadonlyArray<InboxEvent>) => void,
    onError: (reason: string) => void,
  ): () => void {
    return this.client.onUpdate(
      inboxQuery,
      { serviceToken: this.token, limit: INBOX_WINDOW },
      (result) => onInbox(result.events),
      (error) => onError(describeConvexError(error, this.token)),
    );
  }

  async readInbox(): Promise<ReadonlyArray<InboxEvent>> {
    try {
      const args = { serviceToken: this.token, limit: INBOX_WINDOW };
      return (await this.http.query(inboxQuery, args)).events;
    } catch {
      throw new Error("Office inbox failed.");
    }
  }

  async readSlackCommands(): Promise<ReadonlyArray<string>> {
    try {
      return (await this.http.query(slackCommandsQuery, { serviceToken: this.token })).ids;
    } catch {
      throw new Error("Office slackCommands failed.");
    }
  }

  subscribeSlackCommands(
    onIds: (ids: ReadonlyArray<string>) => void,
    onError: (reason: string) => void,
  ): () => void {
    return this.client.onUpdate(
      slackCommandsQuery,
      { serviceToken: this.token },
      (result) => onIds(result.ids),
      (error) => onError(describeConvexError(error, this.token)),
    );
  }

  /** Slack requests Office verified and stored for the bridge, oldest first. */
  subscribeSlackInbox(
    onRows: (rows: ReadonlyArray<SlackInboxRow>) => void,
    onError: (reason: string) => void,
  ): () => void {
    return this.client.onUpdate(
      makeFunctionReference<
        "query",
        { serviceToken: string; limit?: number },
        Array<SlackInboxRow>
      >("chatBridge:slackInbox"),
      { serviceToken: this.token },
      (rows) => onRows(rows),
      (error) => onError(describeConvexError(error, this.token)),
    );
  }

  async peekSlackInbox(limit: number): Promise<ReadonlyArray<SlackInboxRow>> {
    try {
      return await this.client.query(
        makeFunctionReference<
          "query",
          { serviceToken: string; limit?: number },
          Array<SlackInboxRow>
        >("chatBridge:slackInbox"),
        { serviceToken: this.token, limit },
      );
    } catch {
      throw new Error("Office slackInbox failed.");
    }
  }

  async slackDelivered(ids: ReadonlyArray<string>): Promise<void> {
    try {
      await this.client.mutation(
        makeFunctionReference<"mutation", { serviceToken: string; ids: Array<string> }, unknown>(
          "chatBridge:slackDelivered",
        ),
        { serviceToken: this.token, ids: [...ids] },
      );
    } catch {
      throw new Error("Office slackDelivered failed.");
    }
  }

  async history(chatId: string): Promise<HistoryResult> {
    try {
      return await this.client.query(
        makeFunctionReference<"query", { serviceToken: string; chatId: string }, HistoryResult>(
          "chatBridge:history",
        ),
        { serviceToken: this.token, chatId },
      );
    } catch {
      throw new Error("Office history failed.");
    }
  }

  async chatModel(chatId: string): Promise<ModelSelection | null> {
    try {
      return await this.client.query(
        makeFunctionReference<
          "query",
          { serviceToken: string; chatId: string },
          ModelSelection | null
        >("chatBridge:chatModel"),
        { serviceToken: this.token, chatId },
      );
    } catch {
      throw new Error("Office chatModel failed.");
    }
  }

  async mutate<K extends keyof OfficeMutations>(
    name: K,
    args: OfficeMutations[K]["args"],
  ): Promise<OfficeMutations[K]["result"]> {
    try {
      return await this.client.mutation(
        makeFunctionReference<
          "mutation",
          Record<string, import("convex/values").Value>,
          OfficeMutations[K]["result"]
        >(`chatBridge:${name}`),
        { ...args, serviceToken: this.token },
      );
    } catch {
      throw new Error(`Office ${name} failed.`);
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}
