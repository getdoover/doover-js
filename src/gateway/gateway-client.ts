import { registerGateway, claimInput, isSdkStamper } from "./subscription-input.js";
import type { DooverAuth } from "../auth/doover-auth.js";
import type { DooverStatsCollector } from "../client/stats.js";
import type { DooverClientConfig } from "../http/rest-client.js";
import { DooverGatewayError } from "../http/errors.js";
import { addTimestampToMessage } from "../utils/snowflake.js";
import { viewAsSession } from "../utils/view-as.js";
import type {
  GatewayInboundMessage,
  GatewayListenerMap,
  WebSocketSession,
} from "./types.js";
import type { Aggregate, ChannelRef, JSONValue, MessageStructure } from "../types/common.js";

export type GatewayProvenanceHook = <T>(
  value: T,
  ctx: { event: string; sessionId?: string },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => any;

type ListenerSet<K extends keyof GatewayListenerMap> = Set<GatewayListenerMap[K]>;

// A listener belongs in the index only if that exact function was installed
// in this event's Set. Wrappers, public references and global handlers keep
// their normal place in the live Set and require ordered dispatch.
class AggregateListeners<L extends object> extends Set<L> {
  private channelKeys = new WeakMap<L, string>();
  private readonly active = new Map<string, L>();
  private readonly inserted = new WeakMap<L, number>();
  // Changes on insertion and whenever an existing reference can escape.
  private order = 0;
  private indexed = false;

  mark(listener: L, key: string) {
    this.channelKeys.set(listener, key);
  }

  private index(listener: L) {
    this.inserted.set(listener, ++this.order);
    const key = this.channelKeys.get(listener);
    if (key !== undefined) this.active.set(key, listener);
  }

  override add(listener: L): this {
    if (this.indexed && !this.has(listener)) this.index(listener);
    return super.add(listener);
  }

  override delete(listener: L) {
    if (!super.delete(listener)) return false;
    const key = this.channelKeys.get(listener);
    if (key !== undefined && this.active.get(key) === listener) this.active.delete(key);
    return true;
  }

  // A diagnostic read or a transport wrapper may keep these objects and
  // change them in place. Existing listeners must use their original predicates.
  exposeChannels() {
    this.active.clear();
    this.channelKeys = new WeakMap();
    this.order++;
  }

  override clear() {
    super.clear();
    this.active.clear();
  }

  dispatch(key: string | undefined, invoke: (listener: L) => void) {
    // Subscribers are often attached in bulk before the first sync. Only
    // build an event index once we have a channel update to deliver.
    if (key === undefined) {
      this.forEach(invoke);
      return;
    }
    if (!this.indexed) {
      this.indexed = true;
      for (const listener of this) this.index(listener);
    }
    if (this.size !== this.active.size) {
      this.forEach(invoke);
      return;
    }
    const listener = this.active.get(key);
    if (!listener) return;
    const before = this.order;
    const position = this.inserted.get(listener)!;
    invoke(listener);
    if (this.order === before) return;
    // Set.forEach also visits additions and reinsertions. If the callback
    // exposed references, even an existing later listener may match now.
    this.forEach((current) => {
      if (this.inserted.get(current)! > position) invoke(current);
    });
  }
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;

/** Schemes a WebSocket can be opened on — it maps http(s) to ws(s) itself. */
const ALLOWED_WSS_PROTOCOLS = new Set(["ws:", "wss:", "http:", "https:"]);

export interface ChannelHandlers {
  onMessage?: (msg: MessageStructure) => void;
  onMessageUpdate?: (msg: MessageStructure, requestData?: JSONValue) => void;
  onAggregate?: (agg: Aggregate) => void;
}

interface ChannelRegistryEntry {
  handlers: Set<ChannelHandlers>;
  /** Bound listeners we attached to `this.on(...)` so we can remove them. */
  cleanup: Array<() => void>;
}

/**
 * Reject a `dataWssUrl` that cannot address a gateway.
 *
 * An empty or relative value is the dangerous case, because nothing rejects it
 * on its own: the WebSocket constructor resolves a relative URL against the
 * document and maps https to wss, so in a browser `new WebSocket("")` silently
 * points the gateway at whatever page is open. That page answers the upgrade
 * with its own HTML and a 200, the browser reports "the server did not accept
 * the WebSocket handshake", and the client retries against it forever — a loop
 * that looks like a server problem and never names the real cause. It reached
 * a kiosk panel that way, from a client built with `dataWssUrl: ""` because the
 * build it was bundled into defined no env for it.
 *
 * Absolute http(s) is allowed as well as ws(s), since the WebSocket
 * constructor maps those itself and existing configs rely on it.
 */
function assertAbsoluteWssUrl(url: string): void {
  if (typeof url !== "string" || url.trim() === "") {
    throw new Error(
      "dataWssUrl is empty, so a gateway connection would resolve against the " +
        "current page rather than a gateway; set it to an absolute ws(s):// URL",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      `dataWssUrl must be an absolute ws(s):// URL, not the relative value ${JSON.stringify(url)}`,
    );
  }

  if (!ALLOWED_WSS_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `dataWssUrl must be ws(s):// or http(s)://, not ${parsed.protocol}//`,
    );
  }
}


export class GatewayClient {
  private socket: WebSocket | null = null;
  private session: WebSocketSession | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  /** Set when the consumer explicitly disconnects — suppresses reconnect. */
  private explicitlyDisconnected = false;
  /** Guards against concurrent connect() callers creating duplicate sockets. */
  private opening = false;
  private listeners: {
    [K in keyof GatewayListenerMap]: K extends "channelSync" | "aggregateUpdate"
      ? AggregateListeners<GatewayListenerMap[K]>
      : ListenerSet<K>;
  } = {
    ready: new Set(),
    channelSync: new AggregateListeners<GatewayListenerMap["channelSync"]>(),
    messageCreate: new Set(),
    messageUpdate: new Set(),
    aggregateUpdate: new AggregateListeners<GatewayListenerMap["aggregateUpdate"]>(),
    alarmTrigger: new Set(),
    oneShotMessage: new Set(),
    channelSubscription: new Set(),
    channelUnsubscription: new Set(),
    wssError: new Set(),
    sessionCancelled: new Set(),
    open: new Set(),
    close: new Set(),
  };
  private subscriptions = new Map<string, { channel: ChannelRef; diff_only: boolean }>();
  private channelRegistry = new Map<string, ChannelRegistryEntry>();
  private readonly auth: DooverAuth | null;
  private stats: DooverStatsCollector | null = null;
  private provenanceHook: GatewayProvenanceHook | null = null;

  constructor(private readonly config: DooverClientConfig, auth?: DooverAuth) {
    this.auth = auth ?? null;
    if (new.target === GatewayClient) registerGateway(this, directRegistration);
    this.installLifecycleListeners();
  }

  /** Attach a stats collector. Call with `null` to detach. */
  setStats(stats: DooverStatsCollector | null): void {
    this.stats = stats;
  }

  /** Optional hook that stamps `__source` provenance onto emitted gateway
   *  payloads. `DooverClient` / `LocalAgentClient` set this; standalone
   *  `GatewayClient` users leave it null and get raw payloads. */
  setProvenanceHook(hook: GatewayProvenanceHook | null): void {
    this.provenanceHook = hook;
  }

  private stamp<T>(value: T, event: string): T {
    if (!this.provenanceHook) return value;
    return this.provenanceHook(value, {
      event,
      ...(this.session?.session_id ? { sessionId: this.session.session_id } : {}),
    });
  }

  async connect(): Promise<void> {
    this.explicitlyDisconnected = false;
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) {
      return;
    }
    // De-dupe concurrent callers. Without this, N simultaneous
    // `subscribeToChannel(...)` calls each await auth, then each create
    // their own socket — the last one wins `this.socket`, but the earlier
    // sockets' `onmessage` handlers still fire and try to send() through
    // `this.socket` (a newer, not-yet-open socket → throws). The flag is
    // cleared synchronously as soon as the new socket is assigned in
    // `openSocket`, so reconnects after close still work.
    if (this.opening) {
      return;
    }
    this.opening = true;
    try {
      await this.openSocket();
    } finally {
      this.opening = false;
    }
  }

  private async openSocket(): Promise<void> {
    // Before auth, before any socket: a URL that cannot address a gateway is a
    // configuration fault, and finding out now costs one error instead of an
    // endless handshake failure that reads like a broken server.
    assertAbsoluteWssUrl(this.config.dataWssUrl);

    if (this.auth) {
      await this.auth.ensureReady();
    }

    const hasFactory = !!this.config.webSocketFactory;
    const wsParams = this.auth
      ? await this.auth.prepareWebSocket(this.config.dataWssUrl, hasFactory)
      : { url: this.config.dataWssUrl };
    // A browser WebSocket can't send headers, so the session goes in the URL.
    const viewAs = viewAsSession();
    if (viewAs) {
      const url = new URL(wsParams.url);
      url.searchParams.set("view_as", viewAs);
      wsParams.url = url.toString();
    }

    let socket: WebSocket;
    if (this.config.webSocketFactory) {
      socket = this.config.webSocketFactory({
        url: wsParams.url,
        headers: wsParams.headers,
      });
    } else {
      const WebSocketImpl = this.config.webSocketImpl ?? WebSocket;
      socket = new WebSocketImpl(wsParams.url);
    }
    this.socket = socket;
    // Release the concurrency gate synchronously now that the new socket is
    // assigned — any subsequent connect() will see it via `this.socket`.
    this.opening = false;

    socket.onopen = () => this.emit("open");
    socket.onclose = (event) => {
      this.emit("close", event);
      this.scheduleReconnect();
    };
    socket.onerror = () => undefined;
    socket.onmessage = (event) => this.handleMessage(event.data);
  }

  disconnect(code?: number, reason?: string) {
    this.explicitlyDisconnected = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.socket?.close(code, reason);
    this.socket = null;
  }

  on<K extends keyof GatewayListenerMap>(eventName: K, listener: GatewayListenerMap[K]) {
    this.listeners[eventName].add(listener as never);
  }

  off<K extends keyof GatewayListenerMap>(eventName: K, listener: GatewayListenerMap[K]) {
    this.listeners[eventName].delete(listener as never);
  }

  subscribe(channel: ChannelRef, options?: { diff_only?: boolean }) {
    this.subscriptions.set(channelKey(channel), {
      channel,
      diff_only: options?.diff_only ?? false,
    });
    if (!this.isConnected()) {
      this.connectInBackground();
      return;
    }
    // isConnected() can run transport code. Check send just before it sees the channel.
    if (!originalMethod(this, "send")) this.exposeChannels();
    this.send({
      op: 12,
      d: {
        channel,
        organisation_id: this.config.organisationId ?? null,
        diff_only: options?.diff_only ?? false,
      },
    });
  }

  unsubscribe(channel: ChannelRef) {
    this.subscriptions.delete(channelKey(channel));
    if (!this.isConnected()) {
      return;
    }
    if (!originalMethod(this, "send")) this.exposeChannels();
    this.send({
      op: 13,
      d: {
        channel,
        organisation_id: this.config.organisationId ?? null,
      },
    });
  }

  /**
   * Attach channel-scoped handlers. Returns an idempotent unsubscribe fn.
   * The first handler for a channel triggers a wire-level subscribe; the
   * last detach triggers a wire-level unsubscribe.
   */
  subscribeToChannel(channel: ChannelRef, handlers: ChannelHandlers): () => void {
    const key = channelKey(channel);
    const privateChannel = claimInput(this, channel);
    let entry = this.channelRegistry.get(key);
    if (!entry) {
      entry = { handlers: new Set(), cleanup: [] };
      this.channelRegistry.set(key, entry);

      const matches = (c: ChannelRef) =>
        c.agent_id === channel.agent_id && c.name === channel.name;

      const onMsgCreate = (msg: MessageStructure) => {
        if (!matches(msg.channel)) return;
        entry!.handlers.forEach((h) => h.onMessage?.(msg));
      };
      const onMsgUpdate = (msg: MessageStructure, requestData?: JSONValue) => {
        if (!matches(msg.channel)) return;
        entry!.handlers.forEach((h) => h.onMessageUpdate?.(msg, requestData));
      };
      const onAggregate = (event: { channel: ChannelRef; aggregate: Aggregate }) => {
        if (!matches(event.channel)) return;
        entry!.handlers.forEach((h) => h.onAggregate?.(event.aggregate));
      };
      const onChannelSync = (event: { channel: ChannelRef; aggregate: Aggregate }) => {
        if (!matches(event.channel)) return;
        entry!.handlers.forEach((h) => h.onAggregate?.(event.aggregate));
      };

      if (privateChannel) {
        this.listeners.aggregateUpdate.mark(onAggregate, key);
        this.listeners.channelSync.mark(onChannelSync, key);
      }

      this.on("messageCreate", onMsgCreate);
      this.on("messageUpdate", onMsgUpdate);
      this.on("aggregateUpdate", onAggregate);
      this.on("channelSync", onChannelSync);
      entry.cleanup.push(
        () => this.off("messageCreate", onMsgCreate),
        () => this.off("messageUpdate", onMsgUpdate),
        () => this.off("aggregateUpdate", onAggregate),
        () => this.off("channelSync", onChannelSync),
      );

      if (!originalMethod(this, "subscribe")) this.exposeChannels();
      this.subscribe(channel);
    }

    entry.handlers.add(handlers);
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      entry!.handlers.delete(handlers);
      if (entry!.handlers.size === 0) {
        entry!.cleanup.forEach((fn) => fn());
        this.channelRegistry.delete(key);
        if (!originalMethod(this, "unsubscribe")) this.exposeChannels();
        this.unsubscribe(channel);
      }
    };
  }

  syncChannel(channel: ChannelRef) {
    if (!this.isConnected()) {
      this.connectInBackground();
      return;
    }
    this.send({
      op: 14,
      d: {
        channel,
        organisation_id: this.config.organisationId ?? null,
      },
    });
  }

  sendOneShotMessage(channel: ChannelRef, data: JSONValue) {
    if (!this.isConnected()) {
      this.connectInBackground();
      return;
    }
    this.send({
      op: 15,
      d: {
        channel,
        data,
      },
    });
  }

  getSession() {
    return this.session;
  }

  isConnected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** Number of channels the gateway is currently subscribed to. */
  getSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  /** Snapshot of currently subscribed channels (for debug/inspection). */
  getSubscriptions(): ChannelRef[] {
    if (this.subscriptions.size) this.exposeChannels();
    return [...this.subscriptions.values()].map((s) => s.channel);
  }

  private exposeChannels() {
    this.listeners.aggregateUpdate.exposeChannels();
    this.listeners.channelSync.exposeChannels();
  }

  /**
   * Force a fresh connection: close the current socket (without suppressing
   * reconnects) and immediately open a new one. Useful for a manual
   * "reconnect now" control in debug UIs.
   */
  async reconnect(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    // Drop the session so the new socket identifies fresh (op 10) rather
    // than attempting to resume a just-closed session (op 11) that the
    // server has already torn down.
    this.session = null;
    if (this.socket) {
      // Suppress the auto-reconnect path so we don't double-schedule.
      const prev = this.socket;
      prev.onclose = null;
      prev.close(1000, "manual reconnect");
      this.socket = null;
    }
    await this.connect();
  }

  private handleMessage(raw: string) {
    this.stats?.recordGatewayReceived();
    const message = JSON.parse(raw) as GatewayInboundMessage;
    if (message.op === 3) {
      this.session = null;
      this.emit("sessionCancelled");
      return;
    }
    if (message.op !== 0 || !message.t) {
      return;
    }

    switch (message.t) {
      case "Hello":
        this.identifyOrResume();
        break;
      case "Ready":
        this.reconnectAttempts = 0;
        this.session = message.d;
        this.emit("ready", message.d);
        this.resubscribeAll();
        break;
      case "ChannelSync":
        this.emitAggregate("channelSync", message.d);
        break;
      case "MessageCreate":
        this.emit("messageCreate", this.stamp(addTimestampToMessage(message.d), "messageCreate"));
        break;
      case "MessageUpdate":
        this.emit(
          "messageUpdate",
          this.stamp(addTimestampToMessage(message.d.message), "messageUpdate"),
          message.d.request_data,
        );
        break;
      case "AggregateUpdate":
        this.emitAggregate("aggregateUpdate", message.d);
        break;
      case "AlarmTrigger":
        this.emit("alarmTrigger", this.stamp(message.d, "alarmTrigger"));
        break;
      case "OneShotMessage":
        this.emit("oneShotMessage", this.stamp(message.d, "oneShotMessage"));
        break;
      case "ChannelSubscription":
        this.emit("channelSubscription", message.d);
        break;
      case "ChannelUnsubscription":
        this.emit("channelUnsubscription", message.d);
        break;
      case "WSSErrorEvent":
        this.emit("wssError", message.d);
        break;
      default:
        break;
    }
  }

  private identifyOrResume() {
    if (this.session) {
      this.send({
        op: 11,
        d: {
          session_id: this.session.session_id,
          session_token: this.session.session_token,
          default_connection: false,
        },
      });
      return;
    }
    this.send({
      op: 10,
      d: {
        default_connection: false,
        organisation_id: this.config.organisationId ?? null,
        sharing_mode: this.config.sharing ?? "internal",
      },
    });
  }

  private resubscribeAll() {
    for (const entry of this.subscriptions.values()) {
      // A Ready listener can install a wrapper before or during replay.
      if (!originalMethod(this, "subscribe")) this.exposeChannels();
      this.subscribe(entry.channel, { diff_only: entry.diff_only });
    }
  }

  private send(payload: Record<string, unknown>) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new DooverGatewayError("WebSocket is not connected");
    }
    this.socket.send(JSON.stringify(payload));
    this.stats?.recordGatewaySent();
  }

  // Hello/Ready can be followed by one full sync per attached channel.
  // Keep normal ordered dispatch for mutable references, custom stampers
  // and global listeners, which can interleave with scoped callbacks.
  private emitAggregate<K extends "channelSync" | "aggregateUpdate">(
    name: K,
    incoming: Parameters<GatewayListenerMap[K]>[0],
  ) {
    const standard = !this.provenanceHook || isSdkStamper(this.provenanceHook);
    const event = this.stamp(incoming, name);
    const channel = standard ? event?.channel : undefined;
    const key =
      typeof channel?.agent_id === "string" && typeof channel.name === "string"
        ? channelKey(channel)
        : undefined;
    this.listeners[name].dispatch(key, (listener) => {
      (listener as (e: typeof event) => void)(event);
    });
  }

  private emit<K extends keyof GatewayListenerMap>(
    eventName: K,
    ...args: Parameters<GatewayListenerMap[K]>
  ) {
    this.listeners[eventName].forEach((listener) => {
      (listener as (...innerArgs: Parameters<GatewayListenerMap[K]>) => void)(...args);
    });
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || this.explicitlyDisconnected) {
      return;
    }
    const delay = this.computeReconnectDelay();
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectInBackground();
    }, delay);
  }

  private connectInBackground() {
    void this.connect().catch((err: unknown) => {
      this.emit("wssError", {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** Exponential backoff with full-jitter, capped at RECONNECT_CAP_MS. */
  private computeReconnectDelay() {
    const exp = Math.min(
      RECONNECT_CAP_MS,
      RECONNECT_BASE_MS * 2 ** this.reconnectAttempts,
    );
    return Math.floor(Math.random() * exp);
  }

  private installLifecycleListeners() {
    if (this.config.disableBrowserLifecycleHooks) return;
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", this.handleOnline);
    }
  }

  private handleVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState !== "visible") return;
    this.tryImmediateReconnect();
  };

  private handleOnline = () => {
    this.tryImmediateReconnect();
  };

  /**
   * Called by lifecycle hooks when we have a strong signal that the network
   * or tab has come back — skip the backoff schedule and reconnect now.
   */
  private tryImmediateReconnect() {
    if (this.explicitlyDisconnected) return;
    if (this.isConnected()) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectInBackground();
  }
}

function channelKey(channel: ChannelRef) {
  return `${channel.agent_id}/${channel.name}`;
}

// Do not invoke a custom getter just to decide whether its registration
// may escape. A later wrapper can see that object again on Ready or release.
type WireMethod = "subscribe" | "unsubscribe" | "send" | "subscribeToChannel";
const proto = GatewayClient.prototype;
const originals = Object.getOwnPropertyDescriptors(proto);

function originalMethod(gateway: object, name: WireMethod) {
  return (
    Object.getPrototypeOf(gateway) === proto &&
    !Object.prototype.hasOwnProperty.call(gateway, name) &&
    Object.getOwnPropertyDescriptor(proto, name)?.value === originals[name]?.value
  );
}

function directRegistration(gateway: object) {
  return originalMethod(gateway, "subscribeToChannel");
}
