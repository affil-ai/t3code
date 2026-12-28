// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Slack modals expire without a close callback.
import * as NodeCrypto from "node:crypto";
import type { SlackAdapter } from "@chat-adapter/slack";
import type { Bridge } from "../bridge.ts";
import { MODELS } from "../modelCommand.ts";

/** The message shortcut's callback id in the manifest. */
export const SWITCH_MODEL_CALLBACK = "switch_model";
/** An app set up before the manifest had the shortcut may prefix its id, as `acme_switch_model`. */
const isSwitchModel = (callbackId: string | undefined) =>
  callbackId !== undefined && /^(?:[a-z0-9]+_)*switch_model$/.test(callbackId);
const choices = ["neon", "astra", "opus", "fable"];
const plain = (text: string) => ({ type: "plain_text" as const, text });

interface Interaction {
  type?: string;
  callback_id?: string;
  team?: { id?: string };
  user?: { id?: string };
  channel?: { id?: string };
  trigger_id?: string;
  message?: { ts?: string; thread_ts?: string };
  message_ts?: string;
  view?: {
    callback_id?: string;
    private_metadata?: string;
    state?: { values?: { model?: { pick?: { selected_option?: { value?: string } } } } };
  };
}

/** Only interactions `ingress.ts` checked against this installation reach this handler. */
export function modelShortcut(
  client: SlackAdapter["webClient"],
  bridge: Pick<Bridge, "modelPicker">,
  log: (line: string) => void,
) {
  const pending = new Map<
    string,
    {
      team: string;
      user: string;
      channel: string;
      thread_ts: string;
      select: (model: string) => Promise<string>;
    }
  >();
  const notice = async (channel: string, thread_ts: string, user: string, text: string) => {
    try {
      await client.chat.postEphemeral({ channel, thread_ts, user, text });
    } catch {
      log("Slack could not deliver the private model switch result.");
    }
  };
  return async (body: string): Promise<boolean> => {
    let payload: Interaction;
    try {
      payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "") as Interaction;
    } catch {
      return false;
    }
    const user = payload?.user?.id;
    const team = payload?.team?.id;
    if (!user || !team) return false;
    if (payload.type === "message_action" && isSwitchModel(payload.callback_id)) {
      const channel = payload.channel?.id;
      const message = payload.message?.ts ?? payload.message_ts;
      const thread_ts = payload.message?.thread_ts ?? message;
      const trigger_id = payload.trigger_id;
      if (
        !channel ||
        !/^[CDG][A-Z0-9]+$/.test(channel) ||
        !thread_ts ||
        !/^\d+\.\d+$/.test(thread_ts) ||
        !trigger_id ||
        (payload.message_ts && message !== payload.message_ts)
      )
        return true;
      // Slack's trigger lasts three seconds. Only consult local state before views.open.
      const select = bridge.modelPicker(`slack:${channel}:${thread_ts}`, user);
      const nonce = NodeCrypto.randomUUID();
      if (select) {
        pending.set(nonce, { team, user, channel, thread_ts, select });
        setTimeout(() => pending.delete(nonce), 10 * 60_000).unref();
      }
      try {
        await client.views.open({
          trigger_id,
          view: {
            type: "modal",
            callback_id: SWITCH_MODEL_CALLBACK,
            title: plain("Switch model"),
            close: plain(select ? "Cancel" : "Close"),
            ...(select ? { private_metadata: nonce, submit: plain("Switch") } : {}),
            blocks: select
              ? [
                  {
                    type: "input",
                    block_id: "model",
                    label: plain("Model for this thread"),
                    element: {
                      type: "radio_buttons",
                      action_id: "pick",
                      options: choices.map((value) => ({
                        text: plain(MODELS[value]!.label),
                        value,
                      })),
                    },
                    hint: plain(
                      "Applies to the next message. Wait for the current turn to finish before switching.",
                    ),
                  },
                ]
              : [
                  {
                    type: "section",
                    text: plain(
                      "Choose a message in an active agent thread. Muted or unlinked threads cannot switch models.",
                    ),
                  },
                ],
          },
        });
      } catch {
        pending.delete(nonce);
        log("Slack could not open Switch model.");
        await notice(
          channel,
          thread_ts,
          user,
          "Couldn't open Switch model. Try again or send !neon, !astra, !opus or !fable in the thread.",
        );
      }
      return true;
    }
    const { view } = payload;
    if (payload.type !== "view_submission" || !view || !isSwitchModel(view.callback_id))
      return false;
    const nonce = view.private_metadata;
    const target = nonce && pending.get(nonce);
    const choice = view.state?.values?.model?.pick?.selected_option?.value;
    if (
      !target ||
      target.user !== user ||
      target.team !== team ||
      !choice ||
      !choices.includes(choice)
    )
      return true;
    // Consume before awaiting T3 so duplicate deliveries never reapply a switch.
    pending.delete(nonce);
    const result = await target.select(choice).catch(() => {
      log("Slack model switch could not be confirmed by T3.");
      return "Couldn't confirm the model change. Check the thread in T3 or try again.";
    });
    await notice(target.channel, target.thread_ts, user, result);
    return true;
  };
}
