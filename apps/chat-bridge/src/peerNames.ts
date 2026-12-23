/** The names a peer's jobs are saved under. */

/** The event id prefix of a peer's jobs in Slack threads; no Slack event id has it. */
export const PEER_COMMAND_PREFIX = "peer-command:";

/** Where a review's run is kept; see `ReviewRun` in `bridge.ts`. */
export const peerReviewKey = (runId: string): string => `peer_review:${runId}`;

/** Where a message keeps the T3 retry key it was first sent with, when that isn't its own. */
export const requestIdKey = (eventId: string): string => `request_id:${eventId}`;

/** T3 retry keys are at most 256 characters. */
export const t3RequestId = (eventId: string): string => `chat-bridge:${eventId}`.slice(0, 256);
