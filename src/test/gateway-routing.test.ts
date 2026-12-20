import { DooverClient } from "../client/doover-client";
import { strict as assert } from "node:assert";
import { afterEach, beforeEach, describe, it } from "mocha";
import { GatewayClient } from "../gateway/gateway-client";
import { subscriptionInput, sdkStamper } from "../gateway/subscription-input";
import type { ChannelRef } from "../types/common";
import { MockWebSocket } from "./helpers";

describe("gateway aggregate dispatch", () => {
  let client: GatewayClient;
  let socket: MockWebSocket;
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  beforeEach(async () => {
    MockWebSocket.reset();
    Object.defineProperty(globalThis, "WebSocket", {
      value: MockWebSocket,
      configurable: true,
      writable: true,
    });
    client = new GatewayClient({
      dataRestUrl: "https://data.example/api",
      controlApiUrl: "https://control.example",
      dataWssUrl: "wss://data.example/gateway",
      disableBrowserLifecycleHooks: true,
      webSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });
    await client.connect();
    socket = MockWebSocket.instances[0];
    socket.open();
  });
  afterEach(() => {
    client.disconnect();
    if (original) Object.defineProperty(globalThis, "WebSocket", original);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  });

  const ref = (agent_id: string, name = "location") => ({ agent_id, name });
  const scoped = (id: string, name?: string) => subscriptionInput(client, ref(id, name));
  const ops = () => socket.sent.map((line) => JSON.parse(line).op);

  for (const kind of ["ChannelSync", "AggregateUpdate"] as const) {
    const event = kind === "ChannelSync" ? "channelSync" : "aggregateUpdate";
    const send = (channel: ChannelRef) =>
      socket.receive({
        op: 0,
        t: kind,
        d: { channel, aggregate: { data: { level: 7 }, attachments: [] } },
      });

    it(kind + " skips unrelated subscriptions until their references escape", () => {
      // Count comparisons against one ordinary incoming channel. This checks
      // the amount of work without relying on a wall-clock threshold.
      let reads = 0;
      client.setProvenanceHook(
        sdkStamper((value) => {
          const { channel } = value as { channel: ChannelRef };
          const id = channel.agent_id;
          Object.defineProperty(channel, "agent_id", {
            get() {
              reads++;
              return id;
            },
          });
          return value;
        }),
      );
      const seen: number[] = [];
      for (let id = 0; id < 512; id++) {
        client.subscribeToChannel(scoped(String(id)), { onAggregate: () => seen.push(id) });
      }
      send(ref("200"));
      assert.deepEqual(seen, [200]);
      assert(reads < 10);
      reads = 0;
      client.getSubscriptions()[511].agent_id = "200";
      send(ref("200"));
      assert.deepEqual(seen, [200, 200, 511]);
      assert(reads >= 512);
    });

    it(kind + " respects strict matching and interleaved global listeners", () => {
      const log: string[] = [];
      const mutate = (value: { channel: ChannelRef }) => {
        log.push("global");
        value.channel = ref("B");
      };
      client.subscribeToChannel(scoped("A"), { onAggregate: () => log.push("A") });
      client.on(event, mutate);
      client.subscribeToChannel(scoped("B"), { onAggregate: () => log.push("B") });
      send(ref("A"));
      client.off(event, mutate);
      send(ref("A"));
      client.subscribeToChannel(scoped("A/B", "C"), { onAggregate: () => log.push("slash") });
      send(ref("A", "B/C"));
      send(ref("A", "Location"));
      assert.deepEqual(log, ["A", "global", "B", "A"]);
    });
    it(kind + " visits new listeners and preserves nested delivery", () => {
      const log: string[] = [];
      const off = client.subscribeToChannel(scoped("A"), {
        onAggregate: () => {
          log.push("first");
          off();
          client.subscribeToChannel(scoped("A"), { onAggregate: () => log.push("replacement") });
          send(ref("B"));
          client.on(event, () => log.push("late global"));
        },
      });
      client.subscribeToChannel(scoped("B"), { onAggregate: () => log.push("nested") });
      send(ref("A"));
      assert.deepEqual(log, ["first", "nested", "replacement", "late global"]);
    });
    it(kind + " does not assume a custom stamper preserves the channel", () => {
      const seen: string[] = [];
      let message: { channel: ChannelRef };
      client.setProvenanceHook((value) => {
        message = value as { channel: ChannelRef };
        client.setProvenanceHook(null);
        return value;
      });
      client.subscribeToChannel(scoped("A"), {
        onAggregate: () => {
          seen.push("A");
          message.channel = ref("B");
        },
      });
      client.subscribeToChannel(scoped("B"), { onAggregate: () => seen.push("B") });
      send(ref("A"));
      assert.deepEqual(seen, ["A", "B"]);
    });
    it(kind + " preserves caller-supplied references and handles a thrown callback", () => {
      const log: string[] = [];
      const plain = ref("B");
      const frozen = Object.freeze(
        new (class {
          get agent_id() {
            return "C";
          }
          get name() {
            return "location";
          }
        })(),
      );
      client.subscribeToChannel(scoped("A"), { onAggregate: () => log.push("A") });
      client.subscribeToChannel(plain, {
        onAggregate: () => {
          throw Error("stop");
        },
      });
      client.subscribeToChannel(frozen, { onAggregate: () => log.push("C") });
      plain.agent_id = "A";
      assert.throws(() => send(ref("A")), /stop/);
      send(ref("C"));
      assert.deepEqual(log, ["A", "C"]);
      assert.equal(client.getSubscriptions()[2], frozen);
    });

    it(kind + " respects mutation through a diagnostic read during delivery", () => {
      const seen: string[] = [];
      client.subscribeToChannel(scoped("A"), {
        onAggregate: () => {
          seen.push("A");
          const b = client.getSubscriptions()[1];
          assert.equal(b, client.getSubscriptions()[1]);
          b.agent_id = "A";
        },
      });
      client.subscribeToChannel(scoped("B"), { onAggregate: () => seen.push("B") });
      send(ref("A"));
      send(ref("B"));
      assert.deepEqual(seen, ["A", "B"]);
    });

    it(kind + " forwards the original reference to a late transport wrapper", () => {
      const seen: string[] = [];
      let replay: ChannelRef | undefined;
      const release = client.subscribeToChannel(scoped("A"), {
        onAggregate: () => seen.push("received"),
      });
      client.on("ready", () => {
        const send = client.subscribe.bind(client);
        client.subscribe = (channel, opts) => {
          replay ??= channel;
          channel.agent_id = "B";
          send(channel, opts);
        };
      });
      socket.receive({
        op: 0,
        t: "Ready",
        d: { session_id: "local", session_token: "mock", subscriptions: [] },
      });
      send(ref("A"));
      send(ref("B"));
      assert.deepEqual(seen, ["received"]);
      assert.equal(client.getSubscriptions()[0], replay);
      release();
      const wire = JSON.parse(socket.sent[socket.sent.length - 1]);
      assert.equal(wire.op, 13);
      assert.equal(wire.d.channel.agent_id, "B");
    });

    it(kind + " respects a channel exposed as the transport becomes ready", () => {
      const seen: string[] = [];
      let captured: ChannelRef | undefined;
      const wire = client as unknown as { send: (payload: { d: { channel: ChannelRef } }) => void };
      const forward = wire.send.bind(client);
      client.isConnected = () => {
        wire.send = (payload) => {
          captured = payload.d.channel;
          forward(payload);
        };
        return true;
      };
      client.subscribeToChannel(scoped("A"), { onAggregate: () => seen.push("received") });
      assert(captured);
      captured.agent_id = "B";
      send(ref("A"));
      assert.deepEqual(seen, []);
      send(ref("B"));
      assert.deepEqual(seen, ["received"]);
    });

    it(kind + " retains a nested registration when its outer send throws", () => {
      const log: string[] = [];
      const sendWire = socket.send.bind(socket);
      let nested: () => void;
      socket.send = (line) => {
        sendWire(line);
        socket.send = sendWire;
        nested = client.subscribeToChannel(scoped("A"), { onAggregate: () => log.push("inner") });
        throw new Error("outer failure");
      };
      assert.throws(
        () => client.subscribeToChannel(scoped("A"), { onAggregate: () => log.push("outer") }),
        /outer failure/,
      );
      socket.receive({
        op: 0,
        t: "Ready",
        d: { session_id: "local", session_token: "mock", subscriptions: [] },
      });
      send(ref("A"));
      nested!();
      nested!();
      send(ref("A"));
      assert.deepEqual(log, ["inner"]);
      assert.deepEqual(ops(), [12, 12, 13]);
    });
  }

  it("preserves stamps from DooverClient and routes each update once", async () => {
    const sdk = new DooverClient({
      dataRestUrl: "https://data.example/api",
      controlApiUrl: "https://control.example",
      dataWssUrl: "wss://data.example/gateway",
      sourceId: "cloud",
      disableBrowserLifecycleHooks: true,
      webSocketImpl: MockWebSocket as unknown as typeof WebSocket,
      reachability: false,
    });
    await sdk.gateway.connect();
    const wire = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    wire.open();
    wire.receive({
      op: 0,
      t: "Ready",
      d: { session_id: "example", session_token: "test", subscriptions: [] },
    });
    const via: unknown[] = [];
    const release = sdk.gateway.subscribeToChannel(subscriptionInput(sdk.gateway, ref("A")), {
      onAggregate(value) {
        via.push(value.__source?.via);
      },
    });
    for (const t of ["ChannelSync", "AggregateUpdate"])
      wire.receive({
        op: 0,
        t,
        d: { channel: ref("A"), aggregate: { data: { value: 3 }, attachments: [] } },
      });
    assert.equal(via.length, 2);
    for (const [i, key] of ["channelSync", "aggregateUpdate"].entries()) {
      assert.deepEqual(via[i], {
        ...Object(via[i]),
        transport: "gateway",
        event: key,
        sessionId: "example",
      });
    }
    release();
    sdk.gateway.disconnect();
  });
});
