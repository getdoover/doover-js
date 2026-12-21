import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";

import type {
  CreateSecretInput,
  Secret,
  UpdateSecretInput,
} from "../apis/secrets-api.js";
import type { DataClient, SecretsApiLike } from "../client/data-client.js";
import { useDooverClient } from "./context.js";

export function agentSecretsQueryKey(agentId: string | undefined) {
  return ["doover", "agent", agentId ?? null, "secrets"] as const;
}

function secretsOf(client: DataClient): SecretsApiLike {
  if (!client.secrets) throw new Error("This Doover client does not support secrets.");
  return client.secrets;
}

/** Secret metadata for an agent (never the values). */
export function useAgentSecrets(
  agentId: string | undefined,
  options?: { enabled?: boolean; inherited?: boolean },
): UseQueryResult<Secret[]> {
  const client = useDooverClient();
  const inherited = options?.inherited ?? false;
  return useQuery({
    queryKey: [...agentSecretsQueryKey(agentId), { inherited }],
    enabled: (options?.enabled ?? true) && Boolean(agentId),
    queryFn: () => secretsOf(client).listSecrets(agentId as string, { inherited }),
  });
}

function useSecretMutation<V, R>(
  agentId: string | undefined,
  mutationFn: (secrets: SecretsApiLike, agentId: string, vars: V) => Promise<R>,
) {
  const client = useDooverClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (vars: V) => mutationFn(secretsOf(client), agentId as string, vars),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentSecretsQueryKey(agentId) });
    },
  });
}

export function useCreateSecret(agentId: string | undefined) {
  return useSecretMutation(agentId, (s, id, vars: CreateSecretInput) =>
    s.createSecret(id, vars),
  );
}

/** Change a secret's description. */
export function useUpdateSecret(agentId: string | undefined) {
  return useSecretMutation(
    agentId,
    (s, id, vars: { name: string } & UpdateSecretInput) => {
      const { name, ...input } = vars;
      return s.updateSecret(id, name, input);
    },
  );
}

/** Store a new value as the next version. */
export function useSetSecretValue(agentId: string | undefined) {
  return useSecretMutation(agentId, (s, id, vars: { name: string; value: string }) =>
    s.setSecretValue(id, vars.name, vars.value),
  );
}

export function useDeleteSecret(agentId: string | undefined) {
  return useSecretMutation(agentId, (s, id, name: string) => s.deleteSecret(id, name));
}
