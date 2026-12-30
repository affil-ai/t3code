/** Wire protocol v1: what a peer submits, what it is sent, and the check every submission passes. */
import type { PlanStep, RunStep } from "../activity.ts";
import type { ReviewOutput, SessionState, TurnOutcome } from "../bridge.ts";
import type { ModelSelection } from "../modelCommand.ts";
import type { OutboundKind } from "../platform.ts";

export interface PeerActor {
  readonly id: string;
  readonly name: string;
}

export interface PeerLink {
  readonly channelId: string;
  readonly threadTs: string;
  readonly sync: boolean;
}

/** A turn's file: its data, or the digest of data sent ahead to `/v1/file`. */
export type PeerFile = { readonly name: string; readonly mimeType?: string } & (
  | { readonly base64: string; readonly sha256?: never }
  | { readonly sha256: string; readonly base64?: never }
);

interface Envelope {
  /** The origin's event or command id with a prefix, such as `event:…`; it names the work for good. */
  readonly id: string;
  /** Epoch ms. Work not handed over by then is refused. */
  readonly expiresAt: number;
}

interface Renewable extends Envelope {
  /**
   * The id under which the same message or job expired. T3 is then asked under that one's request
   * id, so if an earlier try did arrive, it is recognized and not carried out twice.
   */
  readonly renews?: string;
}

export interface PeerTurn extends Renewable {
  readonly kind: "turn";
  readonly conversation: string;
  readonly messageId: string;
  readonly actor: PeerActor;
  readonly text: string;
  readonly instructions?: string;
  readonly title?: string;
  readonly historyNote?: string;
  readonly modelSelection?: ModelSelection;
  readonly automated?: true;
  readonly readOnly?: true;
  readonly mirror?: false;
  readonly slackMirrorText?: string;
  readonly files?: ReadonlyArray<PeerFile>;
  readonly link?: PeerLink;
}

export interface PeerStop extends Envelope {
  readonly kind: "stop";
  readonly conversation: string;
  readonly actorId: string;
}

export interface PeerLinkRequest extends Envelope {
  readonly kind: "link";
  readonly conversation: string;
  readonly actorId: string;
  readonly link: PeerLink;
}

export interface PeerJob extends Renewable {
  readonly kind: "job";
  readonly channelId: string;
  readonly threadTs: string;
  readonly actor: PeerActor;
  readonly text: string;
  readonly title?: string;
  readonly instructions?: string;
  readonly modelSelection?: ModelSelection;
  readonly readOnly?: true;
  /** Nothing the job writes reaches Slack; see `PeerReview`. */
  readonly privateResult?: ReviewOutput;
  /** Only with `privateResult`: the peer conversation already paired with this Slack thread. */
  readonly legacyConversation?: string;
}

/**
 * Starts the Slack thread a conversation will be linked to, by posting its first message. The
 * handoff names the thread; a turn or `link` then links it. A conversation starts only one.
 */
export interface PeerRootRequest extends Envelope {
  readonly kind: "root";
  readonly conversation: string;
  readonly channelId: string;
  readonly actorId: string;
  /** Markdown. */
  readonly text: string;
  /** A person knows an earlier start was `unconfirmed` and asks for another all the same. */
  readonly repost?: true;
}

export type PeerSubmission = PeerTurn | PeerStop | PeerLinkRequest | PeerJob | PeerRootRequest;
/** `missingFiles`: a file it names was never sent ahead, or is gone. Nothing was saved. */
export type SubmitStatus = "accepted" | "busy" | "expired" | "conflict" | "denied" | "missingFiles";
export type UploadStatus = "stored" | "busy" | "denied";

export type PeerDelivery =
  | {
      readonly kind: "handoff";
      readonly id: string;
      readonly status: "stored" | "rejected";
      readonly threadId?: string;
      readonly environmentId?: string;
      readonly runId?: string;
      /** The thread a `root` started. */
      readonly slackThread?: { readonly channelId: string; readonly threadTs: string };
      readonly reason?: string;
      /**
       * `expired`: it may be submitted again under a new id; a turn or job then names this one
       * in `renews`.
       * `unconfirmed`: Slack never said whether it posted a `root`, so it isn't posted again.
       */
      readonly code?: "expired" | "unconfirmed";
    }
  | {
      readonly kind: "post";
      readonly conversation: string;
      readonly eventId: string;
      readonly text: string;
      readonly postKind: OutboundKind;
      readonly files?: ReadonlyArray<{ readonly name: string; readonly base64: string }>;
    }
  | {
      readonly kind: "state";
      readonly conversation: string;
      readonly state: SessionState;
      readonly text: string;
      readonly outcome?: TurnOutcome;
    }
  | { readonly kind: "step"; readonly conversation: string; readonly step: RunStep }
  | {
      readonly kind: "plan";
      readonly conversation: string;
      readonly steps: ReadonlyArray<PlanStep>;
    }
  | { readonly kind: "rename"; readonly conversation: string; readonly title: string }
  | { readonly kind: "end"; readonly conversation: string; readonly runId: string }
  | {
      readonly kind: "result";
      readonly id: string;
      readonly threadId: string;
      readonly environmentId: string;
      readonly firstLine: string;
    }
  | {
      readonly kind: "binding";
      readonly threadId: string;
      readonly environmentId: string;
      readonly channelId: string;
      readonly threadTs: string;
    }
  | {
      readonly kind: "published";
      readonly threadId: string;
      readonly environmentId: string;
      readonly channelId: string;
      readonly threadTs: string;
      readonly messageTs: string;
      readonly text: string;
    }
  | { readonly kind: "interaction" | "event"; readonly payload: string };

/** Names the field at fault, never its value. */
export class InvalidSubmission extends Error {}

type Check<T> = (value: unknown, path: string) => T;
type Fields = Readonly<Record<string, readonly [required: boolean, check: Check<unknown>]>>;

const invalid = (path: string): never => {
  throw new InvalidSubmission(`${path} is invalid`);
};

/** An object with exactly these fields: anything else, such as a thread id, refuses the whole. */
const object =
  <T>(fields: Fields): Check<T> =>
  (value, path) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(path);
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source))
      if (!Object.hasOwn(fields, key)) invalid(`${path} (an unknown field)`);
    const result: Record<string, unknown> = {};
    for (const [key, [required, check]] of Object.entries(fields)) {
      if (source[key] !== undefined) result[key] = check(source[key], `${path}.${key}`);
      else if (required) invalid(`${path}.${key}`);
    }
    return result as T;
  };

const pattern =
  (shape: RegExp): Check<string> =>
  (value, path) =>
    typeof value === "string" && shape.test(value) ? value : invalid(path);
const prose =
  (limit: number): Check<string> =>
  (value, path) =>
    typeof value === "string" && value.length <= limit ? value : invalid(path);
const only =
  <T extends string | boolean>(...allowed: ReadonlyArray<T>): Check<T> =>
  (value, path) =>
    allowed.includes(value as T) ? (value as T) : invalid(path);
const bool: Check<boolean> = (value, path) => (typeof value === "boolean" ? value : invalid(path));
const array =
  <T>(limit: number, each: Check<T>): Check<ReadonlyArray<T>> =>
  (value, path) =>
    Array.isArray(value) && value.length <= limit
      ? value.map((entry, index) => each(entry, `${path}[${index}]`))
      : invalid(path);
const time: Check<number> = (value, path) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid(path);
const base64: Check<string> = (value, path) =>
  typeof value === "string" && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)
    ? value
    : invalid(path);

const required = <T>(check: Check<T>) => [true, check] as const;
const optional = <T>(check: Check<T>) => [false, check] as const;

const MAX_FILES = 20;
/** One file sent ahead, and all files of a turn that names any. */
export const MAX_STAGED_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TURN_FILE_BYTES = 50 * 1024 * 1024;
/** Slack cuts a longer message. */
const ROOT_CHARS = 12_000;
const PROSE = 200_000;
const plain = pattern(/^[^\u0000-\u001f\u007f]{1,200}$/);
/** No colon, so a conversation can never name another platform's key. */
const conversation = pattern(/^[A-Za-z0-9_-]{1,100}$/);
const threadTs = pattern(/^\d{9,11}\.\d{1,6}$/);
const submissionId = pattern(/^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._:-]{1,200}$/);
const envelope = {
  id: required(submissionId),
  expiresAt: required(time),
};
const actor = object<PeerActor>({ id: required(plain), name: required(plain) });
// Direct messages parse here only so that an old link can be recognized; see `grants.ts`.
const link = object<PeerLink>({
  channelId: required(pattern(/^[CDG][A-Z0-9]{2,30}$/)),
  threadTs: required(threadTs),
  sync: required(bool),
});
const modelSelection = object<ModelSelection>({
  instanceId: required(plain),
  model: required(plain),
  options: optional(
    array(
      20,
      object<{ id: string; value: string | boolean }>({
        id: required(plain),
        value: required((value, path) => (typeof value === "boolean" ? value : plain(value, path))),
      }),
    ),
  ),
});

const SUBMISSIONS: Readonly<Record<string, Check<PeerSubmission>>> = {
  turn: object<PeerTurn>({
    ...envelope,
    kind: required(only("turn")),
    conversation: required(conversation),
    renews: optional(submissionId),
    // Upstream request IDs can already be 200 characters before a producer adds its prefix.
    messageId: required(pattern(/^[^\u0000-\u001f\u007f]{1,512}$/)),
    actor: required(actor),
    text: required(prose(PROSE)),
    instructions: optional(prose(PROSE)),
    title: optional(prose(1000)),
    historyNote: optional(prose(PROSE)),
    modelSelection: optional(modelSelection),
    automated: optional(only(true)),
    readOnly: optional(only(true)),
    mirror: optional(only(false)),
    slackMirrorText: optional(prose(PROSE)),
    files: optional(
      array(
        MAX_FILES,
        object<PeerFile>({
          name: required(plain),
          mimeType: optional(pattern(/^[\w.+-]+\/[\w.+-]+(?:;[ -~]{0,100})?$/)),
          base64: optional(base64),
          sha256: optional(pattern(/^[0-9a-f]{64}$/)),
        }),
      ),
    ),
    link: optional(link),
  }),
  stop: object<PeerStop>({
    ...envelope,
    kind: required(only("stop")),
    conversation: required(conversation),
    actorId: required(plain),
  }),
  link: object<PeerLinkRequest>({
    ...envelope,
    kind: required(only("link")),
    conversation: required(conversation),
    actorId: required(plain),
    link: required(link),
  }),
  job: object<PeerJob>({
    ...envelope,
    kind: required(only("job")),
    renews: optional(submissionId),
    channelId: required(pattern(/^[CG][A-Z0-9]{2,30}$/)),
    threadTs: required(threadTs),
    actor: required(actor),
    text: required(prose(PROSE)),
    title: optional(prose(1000)),
    instructions: optional(prose(PROSE)),
    modelSelection: optional(modelSelection),
    readOnly: optional(only(true)),
    privateResult: optional(only<ReviewOutput>("summary", "livePost")),
    legacyConversation: optional(conversation),
  }),
  root: object<PeerRootRequest>({
    ...envelope,
    kind: required(only("root")),
    conversation: required(conversation),
    // Never a direct message.
    channelId: required(pattern(/^[CG][A-Z0-9]{2,30}$/)),
    actorId: required(plain),
    text: required(prose(ROOT_CHARS)),
    repost: optional(only(true)),
  }),
};

/** A file sent ahead of the turn that names it. */
export function parseUpload(raw: unknown): Uint8Array {
  const { base64: data } = object<{ base64: string }>({ base64: required(base64) })(raw, "file");
  const bytes = Buffer.from(data, "base64");
  if (bytes.byteLength > MAX_STAGED_FILE_BYTES) invalid("file.base64");
  return bytes;
}

/** The submission, rebuilt from known fields only. Throws `InvalidSubmission` for anything else. */
export function parseSubmission(raw: unknown): PeerSubmission {
  const kind =
    typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
  const check =
    typeof kind === "string" && Object.hasOwn(SUBMISSIONS, kind) ? SUBMISSIONS[kind] : undefined;
  if (check === undefined) return invalid("kind");
  const submission = check(raw, "submission");
  if (submission.kind === "job") {
    if (submission.text.trim() === "") invalid("submission.text");
    if (submission.legacyConversation !== undefined && submission.privateResult === undefined)
      invalid("submission.legacyConversation");
  }
  if (submission.kind === "root" && submission.text.trim() === "") invalid("submission.text");
  if (submission.kind === "turn")
    for (const [index, file] of (submission.files ?? []).entries())
      if ((file.base64 === undefined) === (file.sha256 === undefined))
        invalid(`submission.files[${index}]`);
  return submission;
}
