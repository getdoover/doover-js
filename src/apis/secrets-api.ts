import type { RestClient } from "../http/rest-client.js";

export type SecretKind = "password" | "token" | "key" | "other";

export interface Secret {
  name: string;
  owner_id: string;
  description: string;
  kind: SecretKind;
  version: number;
  disabled: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateSecretInput {
  name: string;
  value: string;
  kind?: SecretKind;
  description?: string;
}

export interface UpdateSecretInput {
  description?: string;
  disabled?: boolean;
}

export interface SecretValue {
  agent_id: string;
  name: string;
  version: number;
  value: string;
}

/** A config value that points at a secret instead of holding it (schema format `doover-secret`). */
export interface SecretReference {
  $secret: { agent: string; name: string; version?: number };
}

export function isSecretReference(value: unknown): value is SecretReference {
  const ref = (value as { $secret?: unknown } | null)?.$secret as
    | { agent?: unknown; name?: unknown }
    | undefined;
  return typeof ref?.agent === "string" && typeof ref.name === "string";
}

/** Secret metadata lives on the control API; values are read from the data API (audit-logged). */
export class SecretsApi {
  constructor(
    private readonly rest: RestClient,
    private readonly controlApiUrl?: string,
  ) {}

  listSecrets(agentId: string): Promise<Secret[]> {
    return this.rest.get<Secret[]>(`/agents/${agentId}/secrets/`, undefined, this.controlApiUrl);
  }

  getSecret(agentId: string, name: string): Promise<Secret> {
    return this.rest.get<Secret>(
      `/agents/${agentId}/secrets/${encodeURIComponent(name)}/`,
      undefined,
      this.controlApiUrl,
    );
  }

  createSecret(agentId: string, input: CreateSecretInput): Promise<Secret> {
    return this.rest.post<Secret>(
      `/agents/${agentId}/secrets/`,
      { kind: "other", description: "", ...input },
      undefined,
      this.controlApiUrl,
    );
  }

  updateSecret(agentId: string, name: string, input: UpdateSecretInput): Promise<Secret> {
    return this.rest.patch<Secret>(
      `/agents/${agentId}/secrets/${encodeURIComponent(name)}/`,
      input,
      undefined,
      this.controlApiUrl,
    );
  }

  rotateSecret(agentId: string, name: string, value: string): Promise<Secret> {
    return this.rest.post<Secret>(
      `/agents/${agentId}/secrets/${encodeURIComponent(name)}/rotate/`,
      { value },
      undefined,
      this.controlApiUrl,
    );
  }

  readSecretValue(agentId: string, name: string, version?: number): Promise<SecretValue> {
    return this.rest.get<SecretValue>(
      `/agents/${agentId}/secrets/${encodeURIComponent(name)}`,
      version === undefined ? undefined : { version },
    );
  }
}
