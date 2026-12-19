import type { ReachabilityOptions } from "../client/service-reachability.js";
import type { NetworkStatusSource } from "../client/network-status.js";
import type { AuthConfig } from "../auth/build-auth.js";
import type { DooverAuth } from "../auth/doover-auth.js";
import type { DooverStatsCollector } from "../client/stats.js";
import { DooverApiError, DooverMfaRequiredError, isMfaRequiredBody } from "./errors.js";
import { viewAsSession } from "../utils/view-as.js";

export interface DooverClientConfig extends AuthConfig {
  networkStatus?: NetworkStatusSource;
  /** Data API reachability checks while reachability is observed. Set false to disable. */
  reachability?: ReachabilityOptions | false;
  dataRestUrl: string;
  controlApiUrl: string;
  dataWssUrl: string;
  organisationId?: string | null;
  sharing?: "internal" | "external" | "none";
  impersonateUserStorageKey?: string;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
  webSocketFactory?: (options: {
    url: string;
    headers?: Record<string, string>;
  }) => WebSocket;
  /**
   * When true, disables the GatewayClient's browser lifecycle listeners
   * (visibilitychange, online). Defaults to false — hooks are on by default
   * in browsers and automatically skipped in non-browser environments.
   */
  disableBrowserLifecycleHooks?: boolean;
  /** Stable id for this client as a data source. Defaults to "cloud". Used in
   *  `__source` provenance and `DataClientStatus.clientId`. */
  sourceId?: string;
  /** Optional human label for this source (UI/debug). */
  sourceLabel?: string;
}

export interface RequestOptions {
  baseUrl?: string;
  path: string;
  method?: string;
  query?: QueryParams;
  body?: BodyInit | object | null;
  headers?: HeadersInit;
  omitSharingHeader?: boolean;
  omitOrganisationHeader?: boolean;
  /** Read a successful response as this, whatever its content type. */
  responseType?: "blob" | "text";
  signal?: AbortSignal;
}

type QueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Array<string | number | boolean>;

type QueryParams = Record<string, QueryValue> | object;

export class RestClient {
  readonly config: Required<
    Pick<
      DooverClientConfig,
      "dataRestUrl" | "controlApiUrl" | "dataWssUrl" | "sharing" | "impersonateUserStorageKey"
    >
  > &
    Pick<DooverClientConfig, "organisationId" | "fetchImpl" | "webSocketImpl" | "webSocketFactory">;

  readonly auth: DooverAuth | null;
  private stats: DooverStatsCollector | null = null;
  private readonly mfaRequiredListeners = new Set<(error: DooverMfaRequiredError) => void>();

  constructor(config: DooverClientConfig, auth?: DooverAuth, private readonly onTransportFailure?: () => void) {
    this.config = {
      ...config,
      sharing: config.sharing ?? "internal",
      organisationId: config.organisationId ?? null,
      impersonateUserStorageKey:
        config.impersonateUserStorageKey ?? "impersonate_user_id",
    };
    this.auth = auth ?? null;
  }

  /** Attach a stats collector. Call with `null` to detach. */
  setStats(stats: DooverStatsCollector | null): void {
    this.stats = stats;
  }

  /** Called whenever a request is refused because the organisation requires MFA. */
  onMfaRequired(listener: (error: DooverMfaRequiredError) => void): () => void {
    this.mfaRequiredListeners.add(listener);
    return () => {
      this.mfaRequiredListeners.delete(listener);
    };
  }

  async request<T>(options: RequestOptions): Promise<T> {
    const startedAt = this.stats?.recordRestStart() ?? null;
    try {
      const payload = await this.doRequest<T>(options);
      this.stats?.recordRestEnd(startedAt, true);
      return payload;
    } catch (err) {
      this.stats?.recordRestEnd(startedAt, false);
      throw err;
    }
  }

  private async doRequest<T>(options: RequestOptions): Promise<T> {
    await this.prepareAuth();
    const request = this.prepareRequest(options);
    let response = await this.sendRequest(request);
    let payload = await this.parseResponse(response, options.responseType);

    if (response.status === 401 && this.auth) {
      const recovered = await this.auth.handleUnauthorized();
      if (recovered) {
        await this.prepareAuth();
        const retryRequest = this.prepareRequest(options);
        response = await this.sendRequest(retryRequest);
        payload = await this.parseResponse(response, options.responseType);
      }
    }

    if (!response.ok) {
      const params = {
        status: response.status,
        body: payload,
        url: request.url,
        method: request.method,
        message:
          typeof payload === "object" &&
          payload !== null &&
          "message" in payload &&
          typeof (payload as { message?: unknown }).message === "string"
            ? (payload as { message: string }).message
            : undefined,
      };
      if (response.status === 403 && isMfaRequiredBody(payload)) {
        const error = new DooverMfaRequiredError(params);
        for (const listener of this.mfaRequiredListeners) listener(error);
        throw error;
      }
      throw new DooverApiError(params);
    }

    return payload as T;
  }

  private async prepareAuth(): Promise<void> {
    if (this.auth) {
      await this.auth.ensureReady();
    }
  }

  private prepareRequest(options: RequestOptions): {
    url: string;
    method: string;
    headers: Headers;
    body: BodyInit | undefined;
    credentials: RequestCredentials;
    signal?: AbortSignal;
  } {
    // fetch normalises GET, POST, PUT and DELETE but not PATCH, and a CORS
    // preflight compares methods case-sensitively; refine's custom calls
    // pass them lowercase.
    const method = (options.method ?? "GET").toUpperCase();
    const url = this.buildUrl(options.baseUrl ?? this.config.dataRestUrl, options.path, options.query);
    const headers = new Headers(options.headers);
    const body = this.normalizeBody(options.body, headers);

    if (!options.omitSharingHeader) {
      headers.set("X-Doover-Sharing", this.config.sharing);
    }
    if (
      this.config.organisationId &&
      !options.omitOrganisationHeader &&
      !headers.has("X-Doover-Organisation")
    ) {
      headers.set("X-Doover-Organisation", this.config.organisationId);
    }
    const impersonated = this.getImpersonatedUserId();
    if (impersonated) {
      headers.set("X-Doover-Assume", impersonated);
    }
    const viewAs = viewAsSession();
    if (viewAs) {
      headers.set("X-Doover-View-As", viewAs);
    }

    const credentials = this.auth
      ? this.auth.getFetchCredentials()
      : "include";

    return { url, method, headers, body, credentials, signal: options.signal };
  }

  private async sendRequest(request: {
    url: string;
    method: string;
    headers: Headers;
    body: BodyInit | undefined;
    credentials: RequestCredentials;
    signal?: AbortSignal;
  }): Promise<Response> {
    // Merge auth headers immediately before fetch so a retry can use refreshed
    // credentials without mutating the first request's Headers instance.
    if (this.auth) {
      const authHeaders = await this.auth.getHttpHeaders();
      for (const [key, value] of Object.entries(authHeaders)) {
        request.headers.set(key, value);
      }
    }

    const fetchImpl = this.config.fetchImpl ?? fetch;
    try {
      return await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        credentials: request.credentials,
        signal: request.signal,
      });
    } catch (error) {
      // Auth preparation, HTTP errors and JSON parsing are outside this boundary.
      this.onTransportFailure?.();
      throw error;
    }
  }

  get<T>(path: string, query?: RequestOptions["query"], baseUrl?: string) {
    return this.request<T>({ path, query, baseUrl });
  }

  post<T>(
    path: string,
    body?: RequestOptions["body"],
    query?: RequestOptions["query"],
    baseUrl?: string,
  ) {
    return this.request<T>({ path, body, query, method: "POST", baseUrl });
  }

  put<T>(
    path: string,
    body?: RequestOptions["body"],
    query?: RequestOptions["query"],
    baseUrl?: string,
  ) {
    return this.request<T>({ path, body, query, method: "PUT", baseUrl });
  }

  patch<T>(
    path: string,
    body?: RequestOptions["body"],
    query?: RequestOptions["query"],
    baseUrl?: string,
  ) {
    return this.request<T>({ path, body, query, method: "PATCH", baseUrl });
  }

  delete<T>(path: string, query?: RequestOptions["query"], baseUrl?: string) {
    return this.request<T>({ path, query, method: "DELETE", baseUrl });
  }

  private buildUrl(baseUrl: string, path: string, query?: RequestOptions["query"]) {
    const normalizedBase = baseUrl.replace(/\/+$/, "");
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    // A full URL as the path is used as it is.
    const finalUrl = /^https?:\/\//.test(path)
      ? new URL(path)
      : new URL(`${normalizedBase}${normalizedPath}`);
    if (query) {
      // Mutating URL.searchParams rewrites the URL on every append. Batch
      // the changes, leaving an existing query untouched if there are none.
      let params: URLSearchParams | undefined;
      const edit = () => (params ??= new URLSearchParams(finalUrl.search));
      for (const [key, value] of Object.entries(query as Record<string, QueryValue>)) {
        if (value === undefined || value === null) {
          continue;
        }
        if (Array.isArray(value)) {
          value.forEach((item) => edit().append(key, String(item)));
        } else {
          edit().set(key, String(value));
        }
      }
      if (params) {
        finalUrl.search = params.toString();
      }
    }
    return finalUrl.toString();
  }

  private normalizeBody(body: RequestOptions["body"], headers: Headers) {
    if (body === undefined || body === null) {
      return undefined;
    }
    if (
      typeof FormData !== "undefined" &&
      body instanceof FormData
    ) {
      return body;
    }
    if (typeof body === "string" || body instanceof Blob || ArrayBuffer.isView(body)) {
      return body as BodyInit;
    }
    headers.set("Content-Type", "application/json");
    return JSON.stringify(body);
  }

  private async parseResponse(response: Response, responseType?: RequestOptions["responseType"]) {
    if (response.status === 204) {
      return undefined;
    }
    if (response.ok && responseType) {
      return response[responseType]();
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return response.json();
    }
    if (
      contentType.includes("application/octet-stream") ||
      contentType.includes("application/pdf") ||
      contentType.startsWith("image/") ||
      contentType.startsWith("video/") ||
      contentType.startsWith("audio/")
    ) {
      return response.blob();
    }
    const text = await response.text();
    if (!text) {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  private getImpersonatedUserId() {
    if (typeof sessionStorage === "undefined") {
      return null;
    }
    return sessionStorage.getItem(this.config.impersonateUserStorageKey);
  }
}
