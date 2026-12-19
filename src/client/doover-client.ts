import { sdkStamper } from "../gateway/subscription-input.js";
import { ServiceReachabilityMonitor, type ServiceReachabilitySource } from "./service-reachability.js";
import { browserNetworkStatus, type NetworkStatusSource } from "./network-status.js";
import { AgentsApi } from "../apis/agents-api.js";
import { AggregatesApi } from "../apis/aggregates-api.js";
import { AlarmsApi } from "../apis/alarms-api.js";
import { ChannelsApi } from "../apis/channels-api.js";
import { ConnectionsApi } from "../apis/connections-api.js";
import { MessagesApi } from "../apis/messages-api.js";
import { NotificationsApi } from "../apis/notifications-api.js";
import { OrganisationsApi } from "../apis/organisations-api.js";
import { PermissionsApi } from "../apis/permissions-api.js";
import { ProcessorsApi } from "../apis/processors-api.js";
import { SecretsApi } from "../apis/secrets-api.js";
import { TurnApi } from "../apis/turn-api.js";
import { UsersApi } from "../apis/users-api.js";
import { buildAuth } from "../auth/build-auth.js";
import type { DooverAuth } from "../auth/doover-auth.js";
import { GatewayClient } from "../gateway/gateway-client.js";
import { RestClient, type DooverClientConfig } from "../http/rest-client.js";
import type { DooverMfaRequiredError } from "../http/errors.js";
import { RpcDispatcher } from "../rpc/rpc-dispatcher.js";
import { DooverDataProvider } from "../viewer/doover-data-provider.js";
import { ALL_CAPABILITIES, type Capability } from "./capabilities.js";
import type {
  AgentsApiLike,
  AggregatesApiLike,
  AlarmsApiLike,
  ChannelsApiLike,
  ConnectionsApiLike,
  DataClient,
  DataClientStatus,
  AgentScope,
  GatewayClientLike,
  MessagesApiLike,
  NotificationsApiLike,
  PermissionsApiLike,
  ProcessorsApiLike,
  RpcDispatcherLike,
  TurnApiLike,
  UsersApiLike,
} from "./data-client.js";
import { ProvenanceStamper, wrapSubclient, type ClientIdentity } from "./provenance.js";
import { ClientStatusTracker } from "./status-tracker.js";
import { DooverStatsCollector, type DooverStatsSnapshot } from "./stats.js";

const ALL_CAPS_SET: ReadonlySet<Capability> = new Set(ALL_CAPABILITIES);

export class DooverClient implements DataClient {
  readonly networkStatus: NetworkStatusSource;
  readonly reachability: ServiceReachabilitySource | undefined;
  readonly auth: DooverAuth;
  readonly rest: RestClient;
  readonly viewer: DooverDataProvider;
  readonly users: UsersApiLike;
  readonly channels: ChannelsApiLike;
  readonly messages: MessagesApiLike;
  readonly aggregates: AggregatesApiLike;
  readonly alarms: AlarmsApiLike;
  readonly connections: ConnectionsApiLike;
  readonly notifications: NotificationsApiLike;
  readonly organisations: OrganisationsApi;
  readonly permissions: PermissionsApiLike;
  readonly processors: ProcessorsApiLike;
  readonly secrets: SecretsApi;
  readonly turn: TurnApiLike;
  readonly agents: AgentsApiLike;
  readonly gateway: GatewayClientLike;
  readonly rpc: RpcDispatcherLike;
  readonly stats: DooverStatsCollector;

  private readonly identity: ClientIdentity;
  private readonly statusTracker: ClientStatusTracker;
  /** Underlying concrete gateway (the public `gateway` is the same object,
   *  typed as the structural `GatewayClientLike`). */
  private readonly gatewayImpl: GatewayClient;
  /** Underlying concrete RPC dispatcher (the public `rpc` is the same object,
   *  typed as the structural `RpcDispatcherLike`). */
  private readonly rpcImpl: RpcDispatcher;

  constructor(config: DooverClientConfig) {
    this.networkStatus = config.networkStatus ?? browserNetworkStatus;
    this.auth = buildAuth({
      auth: config.auth,
      profile: config.profile,
      configManager: config.configManager,
      token: config.token,
      tokenExpires: config.tokenExpires,
      refreshToken: config.refreshToken,
      refreshTokenId: config.refreshTokenId,
      authServerUrl: config.authServerUrl,
      authServerClientId: config.authServerClientId,
      fetchImpl: config.fetchImpl,
    });

    this.identity = {
      id: config.sourceId ?? "cloud",
      kind: "cloud",
      ...(config.sourceLabel ? { label: config.sourceLabel } : {}),
      meta: {
        dataRestUrl: config.dataRestUrl,
        controlApiUrl: config.controlApiUrl,
        ...(config.organisationId ? { organisationId: config.organisationId } : {}),
      },
    };
    const stamper = new ProvenanceStamper(this.identity);

    const reachability = config.reachability === false ? undefined : new ServiceReachabilityMonitor(
      // Probe inside the API prefix: the bare prefix may route to a static CDN
      // fallback without CORS, even though every real API request succeeds.
      config.reachability?.probeUrl ?? `${config.dataRestUrl.replace(/\/+$/, "")}/`,
      this.networkStatus,
      config.fetchImpl ?? ((...args) => fetch(...args)),
    );
    this.reachability = reachability;
    this.rest = new RestClient(config, this.auth, () => reachability?.requestFailed());
    this.gatewayImpl = new GatewayClient(config, this.auth);
    this.gatewayImpl.setProvenanceHook(sdkStamper((value, ctx) => stamper.stampGatewayEvent(value, ctx)));
    this.gateway = this.gatewayImpl;
    this.viewer = new DooverDataProvider({
      rest: this.rest,
      gateway: this.gatewayImpl,
      controlApiUrl: config.controlApiUrl,
    });

    this.users = wrapSubclient(new UsersApi(this.rest, config.controlApiUrl), "users", stamper) as unknown as UsersApiLike;
    this.channels = wrapSubclient(new ChannelsApi(this.rest), "channels", stamper) as unknown as ChannelsApiLike;
    this.messages = wrapSubclient(new MessagesApi(this.rest), "messages", stamper) as unknown as MessagesApiLike;
    this.aggregates = wrapSubclient(new AggregatesApi(this.rest), "aggregates", stamper) as unknown as AggregatesApiLike;
    this.alarms = wrapSubclient(new AlarmsApi(this.rest), "alarms", stamper) as unknown as AlarmsApiLike;
    this.connections = wrapSubclient(new ConnectionsApi(this.rest), "connections", stamper) as unknown as ConnectionsApiLike;
    this.notifications = wrapSubclient(new NotificationsApi(this.rest), "notifications", stamper) as unknown as NotificationsApiLike;
    this.organisations = wrapSubclient(new OrganisationsApi(this.rest, config.controlApiUrl), "organisations", stamper) as OrganisationsApi;
    this.permissions = wrapSubclient(new PermissionsApi(this.rest), "permissions", stamper) as unknown as PermissionsApiLike;
    this.processors = wrapSubclient(new ProcessorsApi(this.rest), "processors", stamper) as unknown as ProcessorsApiLike;
    // Not wrapped: provenance would copy request args (secret values) onto results.
    this.secrets = new SecretsApi(this.rest, config.controlApiUrl);
    this.turn = wrapSubclient(new TurnApi(this.rest), "turn", stamper) as unknown as TurnApiLike;
    this.agents = wrapSubclient(new AgentsApi(this.rest, config.controlApiUrl), "agents", stamper) as unknown as AgentsApiLike;

    // RpcDispatcher needs the concrete MessagesApi (it calls postMessage internally);
    // give it an *unwrapped* one so stamping happens once at the public boundary.
    this.rpcImpl = new RpcDispatcher(this.gatewayImpl, new MessagesApi(this.rest));
    this.rpc = this.rpcImpl;

    this.stats = new DooverStatsCollector();
    this.rest.setStats(this.stats);
    this.gatewayImpl.setStats(this.stats);
    this.rpcImpl.setStats(this.stats);

    this.statusTracker = new ClientStatusTracker(
      this.identity.id,
      this.gateway,
      () => this.getKnownAgentScope(),
    );
  }

  enableStats(): void { this.stats.setEnabled(true); }
  disableStats(): void { this.stats.setEnabled(false); }
  getStats(): DooverStatsSnapshot { return this.stats.snapshot(); }

  /** Called whenever a request is refused because the organisation requires MFA. */
  onMfaRequired(listener: (error: DooverMfaRequiredError) => void): () => void {
    return this.rest.onMfaRequired(listener);
  }

  // --- DataClient: capabilities ---
  getCapabilities(): ReadonlySet<Capability> { return ALL_CAPS_SET; }
  supports(cap: Capability): boolean { return ALL_CAPS_SET.has(cap); }

  // --- DataClient: agent scope (cloud serves every agent) ---
  getAgentScope(): Promise<AgentScope> { return Promise.resolve({ mode: "all" }); }
  getKnownAgentScope(): AgentScope | "unknown" { return { mode: "all" }; }

  // --- DataClient: status ---
  isConnected(): boolean { return this.gateway.isConnected(); }
  getStatus(): DataClientStatus { return this.statusTracker.getStatus(); }
  onStatusChange(listener: (status: DataClientStatus) => void): () => void {
    return this.statusTracker.onChange(listener);
  }
}
