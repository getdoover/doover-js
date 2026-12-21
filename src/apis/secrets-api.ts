import type { RestClient } from "../http/rest-client.js";

export type SecretKind = "password" | "token" | "key" | "other";

export interface Secret {
  agent_id: string;
  name: string;
  description: string | null;
  kind?: SecretKind;
  version: number;
  created_by: string;
  /** Unix ms. */
  created_at: number;
  updated_at: number;
}

export interface CreateSecretInput {
  name: string;
  value: string;
  description?: string;
}

export interface UpdateSecretInput {
  description?: string;
}

export interface SecretValue {
  agent_id: string;
  name: string;
  version: number;
  value: string;
}

/** A config value that points at a secret instead of holding it (schema format `doover-secret`). */
export interface SecretReference {
  $secret: { agent: string; name: string };
}

export function isSecretReference(value: unknown): value is SecretReference {
  const ref = (value as { $secret?: unknown } | null)?.$secret as
    | { agent?: unknown; name?: unknown }
    | undefined;
  return typeof ref?.agent === "string" && typeof ref.name === "string";
}

export class SecretsApi {
  constructor(private readonly rest: RestClient) {}

  /**
   * `inherited`: also the secrets of the groups above the agent, which it may
   * use but not read.
   */
  listSecrets(agentId: string, options?: { inherited?: boolean }): Promise<Secret[]> {
    return this.rest.get<Secret[]>(
      `/agents/${agentId}/secrets`,
      options?.inherited ? { inherited: true } : undefined,
    );
  }

  getSecret(agentId: string, name: string): Promise<Secret> {
    return this.rest.get<Secret>(secretPath(agentId, name));
  }

  createSecret(agentId: string, input: CreateSecretInput): Promise<Secret> {
    return this.rest.post<Secret>(`/agents/${agentId}/secrets`, input);
  }

  updateSecret(agentId: string, name: string, input: UpdateSecretInput): Promise<Secret> {
    return this.rest.patch<Secret>(secretPath(agentId, name), input);
  }

  deleteSecret(agentId: string, name: string): Promise<void> {
    return this.rest.delete<void>(secretPath(agentId, name));
  }

  /** Store a new value as the next version. */
  setSecretValue(agentId: string, name: string, value: string): Promise<Secret> {
    return this.rest.put<Secret>(`${secretPath(agentId, name)}/value`, { value });
  }

  /** Audit-logged on the server. */
  readSecretValue(agentId: string, name: string): Promise<SecretValue> {
    return this.rest.get<SecretValue>(`${secretPath(agentId, name)}/value`);
  }
}

function secretPath(agentId: string, name: string) {
  return `/agents/${agentId}/secrets/${encodeURIComponent(name)}`;
}
