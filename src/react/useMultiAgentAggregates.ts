import { useCallback, useEffect, useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";

import { subscriptionInput } from "../gateway/subscription-input.js";
import type { Aggregate, JSONValue, AgentAggregate } from "../types/common.js";
import { useDooverClient } from "./context.js";
import { channelAggregateQueryKey } from "./useChannelAggregate.js";

export function multiAgentAggregatesQueryKey(
  channelName: string,
  agentIds: string[],
  fields?: readonly string[],
  sources?: string[],
) {
  const sourceDim = sources && sources.length ? [...sources].sort().join(",") : "*";
  const base = [
    "doover",
    "channel",
    channelName,
    "aggregates",
    [...agentIds].sort().join(","),
    "src",
    sourceDim,
  ] as const;
  return fields && fields.length > 0
    ? ([...base, { fields: [...fields].sort() }] as const)
    : base;
}

export interface UseMultiAgentAggregatesOptions {
  /** If false, skip per-agent live subscriptions. Defaults true. */
  liveUpdates?: boolean;
  /**
   * Project the response to only the named top-level keys of each aggregate's
   * `data`. Forwarded as `field_name`. Useful for large aggregates (e.g.
   * `tag_values`) when you only need a handful of subtrees. Live updates that
   * arrive via the per-agent subscription are *not* projected — the gateway
   * pushes whatever it has, so consumers should still tolerate the full shape.
   */
  fields?: string[];
  /**
   * Restrict to these source ids on a `MultiplexClient`. Ignored for a plain
   * `DooverClient` or `LocalAgentClient`. When set, the query key is
   * source-dimensioned so data from different source subsets is cached
   * independently.
   */
  sources?: string[];
}

export interface UseMultiAgentAggregatesResult<TData> {
  /** Keyed by `agent_id` for O(1) lookup. */
  aggregatesByAgent: Record<string, Aggregate<TData>>;
  query: UseQueryResult<{ results: AgentAggregate<TData>[]; count: number }>;
}

/**
 * Batch-fetch aggregates for a channel across many agents, then keep each
 * agent's slot live via its own gateway subscription. Reconciles per-agent
 * `channelSync`/`aggregateUpdate` events into the batched query cache.
 */
export function useMultiAgentAggregates<
  TData = Record<string, JSONValue>,
>(
  channelName: string,
  agentIds: string[],
  options?: UseMultiAgentAggregatesOptions,
): UseMultiAgentAggregatesResult<TData> {
  const client = useDooverClient();
  const queryClient = useQueryClient();
  const liveUpdates = options?.liveUpdates ?? true;
  const sources = options?.sources;
  const fields = options?.fields;
  const key = multiAgentAggregatesQueryKey(channelName, agentIds, fields, sources);

  const query = useQuery<{ results: AgentAggregate<TData>[]; count: number }>({
    queryKey: key,
    enabled: agentIds.length > 0,
    staleTime: Infinity,
    queryFn: async () => {
      const params = {
        agent_id: agentIds,
        ...(fields && fields.length > 0 ? { field_name: fields } : {}),
      };
      // Pass `{ sources }` as a trailing bag only when set — cast through
      // `never` since the TypeScript overloads don't declare it.
      const sourcesArg = sources ? { sources } : undefined;
      const response = await (sourcesArg
        ? (client.agents.getMultiAgentAggregates as unknown as (...a: unknown[]) => Promise<{ results: AgentAggregate<TData>[]; count: number }>)(channelName, params, sourcesArg)
        : client.agents.getMultiAgentAggregates(channelName, params));
      // Seed the per-agent `channelAggregateQueryKey` cache so that
      // sibling `useChannelAggregate(id, channelName)` calls for any
      // of these agents get an instant cache hit rather than issuing
      // a second fetch for data we already have.
      for (const result of response.results) {
        const { agent_id, ...aggregate } = result;
        queryClient.setQueryData(
          channelAggregateQueryKey(agent_id, channelName, sources),
          aggregate as Aggregate<TData>,
        );
      }
      return response as unknown as {
        results: AgentAggregate<TData>[];
        count: number;
      };
    },
  });

  const patchAgentAggregate = useCallback(
    (agentId: string, aggregate: Aggregate<TData>) => {
      queryClient.setQueryData<{
        results: AgentAggregate<TData>[];
        count: number;
      }>(key, (current) => {
        if (!current) return current;
        const idx = current.results.findIndex((r) => r.agent_id === agentId);
        const next: AgentAggregate<TData> = {
          agent_id: agentId,
          ...aggregate,
        };
        const results =
          idx === -1
            ? [...current.results, next]
            : current.results.map((r, i) => (i === idx ? next : r));
        return { ...current, results };
      });
      // Mirror live updates into the per-agent cache so sibling
      // `useChannelAggregate` consumers see them too.
      queryClient.setQueryData(
        channelAggregateQueryKey(agentId, channelName, sources),
        aggregate,
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, channelName, agentIds.join(","), sources?.join(",")],
  );

  useEffect(() => {
    if (!liveUpdates || agentIds.length === 0) return;
    const offs = agentIds.map((agentId) => {
      const gateway = client.gateway;
      const channel = subscriptionInput(gateway, { agent_id: agentId, name: channelName });
      return gateway.subscribeToChannel(channel, {
        onAggregate: (agg) =>
          patchAgentAggregate(agentId, agg as Aggregate<TData>),
      });
    });
    void client.gateway.connect();
    return () => {
      for (const off of offs) off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, channelName, liveUpdates, agentIds.join(",")]);

  const aggregatesByAgent = useMemo(() => {
    const map: Record<string, Aggregate<TData>> = {};
    for (const entry of query.data?.results ?? []) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { agent_id, ...aggregate } = entry;
      map[agent_id] = aggregate as Aggregate<TData>;
    }
    return map;
  }, [query.data]);

  return { aggregatesByAgent, query };
}
