import { useEffect, useLayoutEffect, useRef } from "react";

import { subscriptionInput } from "../gateway/subscription-input.js";
import type { Aggregate, JSONValue, MessageStructure } from "../types/common.js";
import type { ChannelIdentifier } from "../types/viewer.js";
import { useDooverClient } from "./context.js";

const useCommitEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export interface ChannelSubscriptionHandlers {
  onMessage?: (message: MessageStructure) => void;
  /**
   * Fires on server-side MessageUpdate events. `message` is the full updated
   * MessageStructure; `request_data` (optional) is the diff of what changed
   * in this specific update. Most consumers only need `message`.
   */
  onMessageUpdate?: (
    message: MessageStructure,
    request_data?: JSONValue,
  ) => void;
  onAggregate?: (aggregate: Aggregate) => void;
  /**
   * Reserved for future use. The composite gateway already routes by
   * `channel.agent_id`, so this option is a no-op in v1. Pass it for
   * forward-compatibility; it has no effect on the subscription.
   */
  sources?: string[];
}

/**
 * Attach live-update handlers to a channel for the lifetime of the host
 * component. Wraps `DooverDataProvider.subscribeToChannel` with ref-counted
 * subscribe/unsubscribe and handler refs so changes to the handler closures
 * don't re-trigger the underlying subscribe.
 *
 * Passing `undefined` (or an identifier without both fields) is a no-op.
 */
export function useChannelSubscription(
  identifier: ChannelIdentifier | undefined,
  handlers: ChannelSubscriptionHandlers,
) {
  const client = useDooverClient();
  const agentId = identifier?.agentId;
  const channelName = identifier?.channelName;
  const committed = useRef({ client, agentId, channelName, handlers });

  // React can render another channel before committing or abandoning a
  // transition. The active subscription must keep the last committed handlers.
  useCommitEffect(() => {
    committed.current = { client, agentId, channelName, handlers };
  });

  useEffect(() => {
    if (!agentId || !channelName) return;
    let active = true;
    function current() {
      const latest = committed.current;
      // A channel switch can commit before the old listener detaches.
      if (active && latest.client === client && latest.agentId === agentId && latest.channelName === channelName) {
        return latest.handlers;
      }
    }
    const gateway = client.gateway;
    const channel = subscriptionInput(gateway, { agent_id: agentId, name: channelName });
    const off = gateway.subscribeToChannel(channel, {
      onMessage: (msg) => current()?.onMessage?.(msg),
      onMessageUpdate: (msg, rd) => current()?.onMessageUpdate?.(msg, rd),
      onAggregate: (agg) => current()?.onAggregate?.(agg),
    });
    void client.gateway.connect();
    return () => {
      active = false;
      off();
    };
  }, [client, agentId, channelName]);
}
